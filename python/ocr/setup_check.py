"""Explicit offline setup probe. No capture/window/keyboard/bridge entry point.

Launched with -I -S -B: dependency roots are supplied as argv, never site-packages.
Only bounded JSON status reaches stdout; dependency prints/exceptions are discarded.
"""
from __future__ import annotations

import contextlib
import importlib
import importlib.metadata
import json
import os
from pathlib import Path
import platform
import struct
import sys

CAPTURE = {"windows-capture": "2.0.1", "numpy": "2.2.6", "opencv-python": "4.11.0.86", "Pillow": "13.0.0"}
OCR = {"rapidocr": "3.10.0", "onnxruntime": "1.31.1", "numpy": "2.2.6", "opencv-python-headless": "4.11.0.86", "Pillow": "13.0.0"}
MODEL_HASHES = {
    "PP-OCRv6_det_small.onnx": "090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f",
    "PP-OCRv6_rec_small.onnx": "6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884",
}


class CheckError(Exception):
    def __init__(self, status):
        self.status = status


class Discard:
    def write(self, value):
        return len(value)

    def flush(self):
        pass


def offline_guard(event, args):
    """Deny Python network, subprocess and writes before importing dependencies.

    This is a local integrity probe, not a sandbox for malicious native wheels.
    The initializer only obtains binary wheels from the official PyPI index.
    """
    if event in ("socket.__new__", "socket.connect", "socket.getaddrinfo", "socket.gethostbyname", "socket.gethostbyaddr", "socket.getnameinfo", "socket.sendto", "socket.bind", "urllib.Request", "subprocess.Popen", "os.system", "os.exec", "os.posix_spawn", "os.spawn"):
        raise CheckError("offline")
    if event == "open":
        path, mode, flags = args
        # ONNX/RapidOCR suppress diagnostic output through the null device.
        if isinstance(path, str) and path.casefold() == os.devnull.casefold():
            return
        if (isinstance(mode, str) and any(char in mode for char in "wax+")) or (isinstance(flags, int) and flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND)):
            raise CheckError("write-blocked")
    if event in ("os.mkdir", "os.remove", "os.rmdir", "os.rename", "os.link", "os.symlink", "os.chmod", "os.truncate"):
        raise CheckError("write-blocked")


def identity():
    version = list(sys.version_info[:3])
    if platform.python_implementation() != "CPython" or sys.platform != "win32" or version[0] != 3 or not 11 <= version[1] <= 13 or struct.calcsize("P") != 8:
        raise CheckError("unsupported-python")
    executable = Path(sys.executable)
    if not executable.is_absolute():
        raise CheckError("unsupported-python")
    return {"pythonPath": str(executable.resolve()), "version": version, "bits": 64, "implementation": "CPython", "platform": "win32"}


def canonical(name):
    return name.lower().replace("_", "-").replace(".", "-")


def check_versions(required, primary, pillow_fallback=None):
    locations = [primary]
    # Capture dependencies may share Pillow from the OCR directory.
    # This never falls back to the machine's global/user site-packages.
    distributions = {canonical(item.metadata["Name"]): item.version for item in importlib.metadata.distributions(path=[str(primary)])}
    if pillow_fallback is not None and canonical("Pillow") not in distributions:
        fallback = {canonical(item.metadata["Name"]): item.version for item in importlib.metadata.distributions(path=[str(pillow_fallback)])}
        if canonical("Pillow") in fallback:
            distributions[canonical("Pillow")] = fallback[canonical("Pillow")]
    for name, version in required.items():
        if distributions.get(canonical(name)) != version:
            raise CheckError("dependencies")


def dependency_check(mode, runtime_root):
    root = Path(runtime_root)
    if not root.is_absolute():
        raise CheckError("paths")
    root = root.resolve(strict=True)
    capture, ocr = root / "capture-deps", root / "ocr-deps"
    if not capture.is_dir() or not ocr.is_dir():
        raise CheckError("dependencies")
    first, second = (capture, ocr) if mode == "capture" else (ocr, capture)
    sys.path[:0] = [str(first), str(second)]
    os.environ["DSH_VRC_CAPTURE_DEPS"] = str(capture)
    os.environ["DSH_VRC_OCR_DEPS"] = str(ocr)
    check_versions(CAPTURE if mode == "capture" else OCR, first, ocr if mode == "capture" else None)
    modules = ["numpy", "cv2", "PIL", "windows_capture"] if mode == "capture" else ["numpy", "cv2", "PIL", "onnxruntime", "rapidocr"]
    for name in modules:
        imported = importlib.import_module(name)
        location = Path(imported.__file__).resolve()
        if not any(location.is_relative_to(directory.resolve()) for directory in (capture, ocr)):
            raise CheckError("dependencies")
    if mode == "ocr":
        # Helper source is explicitly trusted, never an arbitrary cwd module.
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import onnxruntime
        onnxruntime.disable_telemetry_events()
        import local_ocr
        if local_ocr.MODELS != MODEL_HASHES:
            raise CheckError("models")
        try:
            local_ocr.verify_models(ocr / "rapidocr" / "models")
        except Exception:
            raise CheckError("models") from None
        engine = None
        try:
            engine = local_ocr.LocalOCR()
            # In-memory generated pixels only, no screenshot, font download or UI.
            engine.warmup()
        except CheckError:
            raise
        except Exception:
            raise CheckError("engine") from None
        finally:
            if engine is not None:
                engine.close()
    return {}


def isolated_protocol_output():
    """Reserve stdout, then suppress Python AND native dependency diagnostics."""
    sys.stdout.flush()
    sys.stderr.flush()
    protocol = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="ascii", buffering=1, newline="\n")
    null_fd = os.open(os.devnull, os.O_WRONLY)
    try:
        os.dup2(null_fd, sys.stdout.fileno())
        os.dup2(null_fd, sys.stderr.fileno())
    finally:
        os.close(null_fd)
    return protocol


def main(argv=None, output=None):
    output = sys.stdout if output is None else output
    args = list(sys.argv[1:] if argv is None else argv)
    mode = args[0] if args else ""
    packet = {"v": 1, "mode": mode if mode in ("identity", "capture", "ocr") else "invalid", "status": "failed"}
    # platform.win32_ver() on CPython 3.11 may run `cmd /c ver`. Seed its
    # read-only result from CPython's native API instead; no descendant process.
    if sys.platform == "win32":
        windows = sys.getwindowsversion()
        native_version = (str(windows.major), f"{windows.major}.{windows.minor}.{windows.build}", windows.service_pack, "")
        platform.win32_ver = lambda *args, **kwargs: native_version
        platform.processor = lambda: "AMD64"
    sys.addaudithook(offline_guard)
    try:
        with contextlib.redirect_stdout(Discard()), contextlib.redirect_stderr(Discard()):
            if mode not in ("identity", "capture", "ocr") or len(args) != (1 if mode == "identity" else 2):
                raise CheckError("arguments")
            details = identity()
            if mode != "identity":
                dependency_check(mode, args[1])
                details = {}
        packet.update(details, status="ok")
    except CheckError as error:
        packet["status"] = error.status
    except BaseException:
        packet["status"] = "failed"
    output.write(json.dumps(packet, ensure_ascii=True, separators=(",", ":")) + "\n")
    output.flush()
    return 0 if packet["status"] == "ok" else 1


if __name__ == "__main__":
    with isolated_protocol_output() as protocol:
        raise SystemExit(main(output=protocol))
