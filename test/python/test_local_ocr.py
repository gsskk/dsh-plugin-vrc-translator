"""Local generated crops/fake recognizer; no game screenshots or downloads."""
from collections import OrderedDict
import hashlib
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import patch

import _paths
from bubble_detector import image_modules
from local_ocr import LocalOCR, verify_models

cv2, np = image_modules()


def recognizer(lines):
    boxes, texts, scores = [], [], []
    for index, (text, score) in enumerate(lines):
        y = 5 + index * 25
        boxes.append([[5, y], [180, y], [180, y + 20], [5, y + 20]])
        texts.append(text)
        scores.append(score)
    return lambda *a, **k: types.SimpleNamespace(boxes=np.array(boxes), txts=texts, scores=scores)


def fake_ocr(lines):
    engine = object.__new__(LocalOCR)
    engine.cv2, engine.np = cv2, np
    engine.engine = recognizer(lines)
    engine.cache = OrderedDict()
    engine.calls = engine.cache_hits = 0
    return engine


class OCRTests(unittest.TestCase):
    def test_models_fail_closed_without_download(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(RuntimeError, "缺少本地模型"):
                verify_models(directory)

    def test_models_check_digest(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "test.onnx"
            path.write_bytes(b"fixture")
            with patch("local_ocr.MODELS", {"test.onnx": hashlib.sha256(b"fixture").hexdigest()}):
                self.assertEqual(verify_models(directory)["test.onnx"], path)
                path.write_bytes(b"corrupt")
                with self.assertRaisesRegex(RuntimeError, "校验失败"):
                    verify_models(directory)

    def test_same_exact_crop_cached(self):
        engine = fake_ocr([("Hello", .99)])
        image = np.zeros((100, 240, 3), dtype=np.uint8)
        first, second = engine.read(image), engine.read(image.copy())
        self.assertEqual(first.text, "Hello")
        self.assertTrue(second.cached)
        self.assertEqual(engine.calls, 1)
        self.assertEqual(engine.cache_hits, 1)

    def test_one_pixel_difference_does_not_reuse(self):
        engine = fake_ocr([("10", .99)])
        image = np.zeros((100, 240, 3), dtype=np.uint8)
        engine.read(image)
        image[50, 100] = 255
        self.assertFalse(engine.read(image).cached)
        self.assertEqual(engine.calls, 2)

    def test_low_confidence_line_not_silently_dropped(self):
        engine = fake_ocr([("I can join", .99), ("not tonight", .45)])
        result = engine.read(np.zeros((100, 240, 3), dtype=np.uint8))
        self.assertEqual(result.text, "I can join\nnot tonight")
        self.assertEqual(result.confidence, .45)
        self.assertEqual(result.line_count, 2)

    def test_invalid_or_oversize_crops(self):
        engine = fake_ocr([])
        self.assertFalse(engine.read(np.zeros((5, 100, 3), dtype=np.uint8)).text)
        with self.assertRaises(ValueError):
            engine.read(np.zeros((100, 100), dtype=np.uint8))

    def test_cache_bounded_and_released(self):
        engine = fake_ocr([("Hello", .99)])
        for index in range(80):
            engine.read(np.full((80, 240, 3), index, dtype=np.uint8))
        self.assertEqual(len(engine.cache), 64)
        engine.close()
        self.assertFalse(engine.cache)
        self.assertIsNone(engine.engine)


if __name__ == "__main__":
    unittest.main()
