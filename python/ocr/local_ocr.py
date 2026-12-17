"""Offline OCR of candidate crops; explicit local models, CPU budget, no LLM."""
from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
import hashlib
from pathlib import Path
import sys
import time

from bubble_detector import OCR_DEPS, image_modules

MODELS = {
    "PP-OCRv6_det_small.onnx": "090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f",
    "PP-OCRv6_rec_small.onnx": "6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884",
}
NETWORK_BLOCKED = False


def block_python_network():
    """Fail closed if a Python dependency tries downloading during recognition."""
    global NETWORK_BLOCKED
    if NETWORK_BLOCKED:
        return

    def audit(event, args):
        if event in ("socket.connect", "socket.getaddrinfo", "urllib.Request"):
            raise RuntimeError("OCR 运行模式禁止网络请求；缺少本地模型时请重新安装依赖。")

    sys.addaudithook(audit)
    NETWORK_BLOCKED = True


def verify_models(directory=None):
    directory = Path(directory) if directory is not None else OCR_DEPS / "rapidocr" / "models"
    paths = {}
    for name, digest in MODELS.items():
        path = directory / name
        if not path.is_file():
            raise RuntimeError(f"缺少本地模型 {name}；不会自动下载。")
        with path.open("rb") as stream:
            actual = hashlib.file_digest(stream, "sha256").hexdigest()
        if actual != digest:
            raise RuntimeError(f"模型校验失败：{name}，已拒绝加载。")
        paths[name] = path
    return paths


@dataclass(frozen=True)
class TextResult:
    text: str
    confidence: float
    line_count: int
    elapsed_ms: float
    cached: bool = False


class LocalOCR:
    def __init__(self):
        self.cv2, self.np = image_modules()
        paths = verify_models()
        import onnxruntime as ort
        ort.disable_telemetry_events()
        block_python_network()
        from rapidocr import RapidOCR
        self.engine = RapidOCR(params={
            "Global.use_cls": False,
            "Global.text_score": 0.0,
            "Global.log_level": "error",
            "Global.max_side_len": 1280,
            "Det.model_path": str(paths["PP-OCRv6_det_small.onnx"]),
            "Rec.model_path": str(paths["PP-OCRv6_rec_small.onnx"]),
            "Det.limit_side_len": 480,
            "Det.limit_type": "max",
            "EngineConfig.onnxruntime.intra_op_num_threads": 2,
            "EngineConfig.onnxruntime.inter_op_num_threads": 1,
            "EngineConfig.onnxruntime.use_cuda": False,
            "EngineConfig.onnxruntime.use_dml": False,
        })
        self.cache = OrderedDict()
        self.calls = 0
        self.cache_hits = 0

    def read(self, rgb) -> TextResult:
        if rgb.dtype != self.np.uint8 or rgb.ndim != 3 or rgb.shape[2] != 3:
            raise ValueError("Expected RGB crop")
        height, width = rgb.shape[:2]
        if height < 10 or width < 20 or height * width > 4_000_000:
            return TextResult("", 0.0, 0, 0.0)
        # Exact full-resolution bytes only. Never reuse a fuzzy image match that
        # might erase a changed digit/negation. Model identity is fixed per instance.
        digest = (rgb.shape, hashlib.blake2s(rgb.tobytes()).digest())
        now = time.monotonic()
        cached = self.cache.get(digest)
        if cached is not None and now - cached[0] < 5:
            self.cache.move_to_end(digest)
            result = cached[1]
            self.cache_hits += 1
            return TextResult(result.text, result.confidence, result.line_count, 0.0, True)
        started = time.monotonic()
        scale = min(2.0, max(1.0, 70 / height))
        image = self.cv2.resize(rgb, (round(width * scale), round(height * scale)), interpolation=self.cv2.INTER_CUBIC) if scale > 1 else rgb
        bgr = self.cv2.cvtColor(image, self.cv2.COLOR_RGB2BGR)
        output = self.engine(bgr, use_cls=False)
        self.calls += 1
        rows = []
        if output.txts is not None and output.boxes is not None and output.scores is not None:
            for box, text, confidence in zip(output.boxes, output.txts, output.scores):
                text = str(text).strip()
                confidence = float(confidence)
                if not text or not self.np.isfinite(confidence):
                    continue
                x, y = float(box[:, 0].min()), float(box[:, 1].min())
                x2, y2 = float(box[:, 0].max()), float(box[:, 1].max())
                # OCR boxes must lie within the proposed panel crop.
                if x < -2 or y < -2 or x2 > image.shape[1] + 2 or y2 > image.shape[0] + 2:
                    continue
                rows.append((y, x, text, confidence))
        rows.sort(key=lambda row: (round(row[0] / max(6, image.shape[0] * 0.06)), row[1]))
        text = "\n".join(row[2] for row in rows)
        if len(text) > 4000:
            text, rows = "", []
        # Do not silently drop a weak line from a multi-line message. The minimum
        # score holds back the whole candidate in the temporal tracker.
        result = TextResult(text, min((row[3] for row in rows), default=0.0), len(rows),
                            round((time.monotonic() - started) * 1000, 2))
        self.cache[digest] = (now, result)
        self.cache.move_to_end(digest)
        while len(self.cache) > 64:
            self.cache.popitem(last=False)
        return result

    def warmup(self):
        image = self.np.full((80, 400, 3), 32, dtype=self.np.uint8)
        self.cv2.putText(image, "Local OCR ready", (12, 50), self.cv2.FONT_HERSHEY_SIMPLEX, 1.0, (255, 255, 255), 2)
        return self.read(image)

    def close(self):
        self.cache.clear()
        self.engine = None
