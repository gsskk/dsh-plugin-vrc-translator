"""Fake-only setup checks: no capture, real dependencies, subprocess or network."""
from __future__ import annotations

import builtins
import importlib.metadata
import importlib.util
import io
import json
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import patch

import _paths
import setup_check


class SetupCheckTests(unittest.TestCase):
    def test_import_is_inert_and_never_imports_window_worker_bridge(self):
        # Other test modules may already have imported capture_probe/bridge.
        # Trace this source module's own isolated load, not global suite state.
        imports = []
        original = builtins.__import__
        def traced(name, *args, **kwargs):
            imports.append(name)
            return original(name, *args, **kwargs)
        spec = importlib.util.spec_from_file_location("fresh_setup_check_test", setup_check.__file__)
        module = importlib.util.module_from_spec(spec)
        with patch.object(builtins, "__import__", side_effect=traced), \
             patch.object(sys, "addaudithook") as hook:
            spec.loader.exec_module(module)
        self.assertEqual(hook.call_count, 0)
        forbidden = {"capture_probe", "ocr_probe", "bridge", "input_guard", "windows_capture", "rapidocr"}
        self.assertFalse(forbidden.intersection(name.split(".")[0] for name in imports))

    def test_offline_guard_denies_network_subprocess_and_writes(self):
        for event, args in [
            ("socket.__new__", ()), ("socket.connect", ()), ("socket.getaddrinfo", ()),
            ("socket.gethostbyname", ()), ("socket.gethostbyaddr", ()), ("socket.getnameinfo", ()),
            ("urllib.Request", ()), ("subprocess.Popen", ()), ("os.system", ()),
            ("open", ("model.onnx", "wb", 0)), ("open", ("font.ttf", None, 0x201)),
            ("os.mkdir", ()), ("os.rename", ()), ("os.remove", ()),
        ]:
            with self.subTest(event=event):
                with self.assertRaises(setup_check.CheckError):
                    setup_check.offline_guard(event, args)
        setup_check.offline_guard("open", ("model.onnx", "rb", 0))
        setup_check.offline_guard("open", (setup_check.os.devnull, "wb", 0))
        setup_check.offline_guard("socket.gethostname", ())

    def test_identity_rejects_non_cpython_wrong_platform_32bit_and_versions(self):
        for parameters in [
            {"implementation": "PyPy"}, {"platform": "linux"}, {"bits": 4},
            {"version": (3, 10, 9)}, {"version": (3, 14, 0)},
        ]:
            with self.subTest(parameters=parameters):
                with patch.object(setup_check.platform, "python_implementation", return_value=parameters.get("implementation", "CPython")), \
                     patch.object(setup_check.sys, "platform", parameters.get("platform", "win32")), \
                     patch.object(setup_check.sys, "version_info", parameters.get("version", (3, 11, 9))), \
                     patch.object(setup_check.struct, "calcsize", return_value=parameters.get("bits", 8)):
                    with self.assertRaises(setup_check.CheckError):
                        setup_check.identity()

    def test_metadata_versions_are_scoped_to_explicit_runtime_not_global(self):
        primary, fallback = Path("capture-deps"), Path("ocr-deps")
        def distributions(path):
            location = path[0]
            versions = setup_check.CAPTURE if location == str(primary) else {"Pillow": "13.0.0"}
            return [types.SimpleNamespace(metadata={"Name": name}, version=version) for name, version in versions.items() if name != "Pillow" or location != str(primary)]
        with patch.object(importlib.metadata, "distributions", side_effect=distributions) as lookup:
            setup_check.check_versions(setup_check.CAPTURE, primary, fallback)
            self.assertEqual(lookup.call_args_list[0].kwargs, {"path": [str(primary)]})
            self.assertEqual(lookup.call_args_list[1].kwargs, {"path": [str(fallback)]})
        with patch.object(importlib.metadata, "distributions", return_value=[]):
            with self.assertRaises(setup_check.CheckError):
                setup_check.check_versions(setup_check.CAPTURE, primary)

    def run_main(self, mode="identity", *, identity=None, check=None):
        output = io.StringIO()
        details = identity or {"pythonPath": str(Path(sys.executable).resolve()), "version": [3, 11, 9], "bits": 64, "implementation": "CPython", "platform": "win32"}
        args = [mode] if mode == "identity" else [mode, str(Path("fake-runtime").resolve())]
        # Do not install a persistent process-wide audit hook in unit tests.
        with patch.object(setup_check.sys, "addaudithook") as hook, \
             patch.object(setup_check, "identity", return_value=details), \
             patch.object(setup_check, "dependency_check", side_effect=check) as dependencies, \
             patch.object(setup_check.platform, "win32_ver"), \
             patch.object(setup_check.platform, "processor"):
            result = setup_check.main(args, output=output)
        self.assertEqual(hook.call_count, 1)
        return result, json.loads(output.getvalue()), dependencies

    def test_identity_outputs_bounded_json_only(self):
        status, packet, dependencies = self.run_main()
        self.assertEqual(status, 0)
        self.assertEqual(packet["status"], "ok")
        self.assertEqual(packet["bits"], 64)
        dependencies.assert_not_called()

    def test_dependency_prints_and_private_exceptions_are_never_returned(self):
        def failing(*args):
            print("private stdout API key")
            print("private stderr API key", file=sys.stderr)
            raise RuntimeError("private paths OCR text")
        status, packet, _ = self.run_main("ocr", check=failing)
        self.assertEqual(status, 1)
        self.assertEqual(packet, {"v": 1, "mode": "ocr", "status": "failed"})

    def test_missing_or_hash_failure_reports_only_finite_status(self):
        for failure in ("dependencies", "models", "engine", "offline", "write-blocked"):
            status, packet, _ = self.run_main("ocr", check=setup_check.CheckError(failure))
            self.assertEqual(status, 1)
            self.assertEqual(packet["status"], failure)
            self.assertEqual(set(packet), {"v", "mode", "status"})

    def test_model_hashes_are_fixed_and_no_window_or_worker_entry_point(self):
        self.assertEqual(set(setup_check.MODEL_HASHES), {"PP-OCRv6_det_small.onnx", "PP-OCRv6_rec_small.onnx"})
        self.assertEqual(setup_check.MODEL_HASHES["PP-OCRv6_det_small.onnx"], "090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f")
        self.assertEqual(setup_check.MODEL_HASHES["PP-OCRv6_rec_small.onnx"], "6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884")
        self.assertFalse(hasattr(setup_check, "Windows"))
        self.assertFalse(hasattr(setup_check, "Worker"))

    def test_protocol_fd_is_reserved_before_native_stdout_stderr_are_silenced(self):
        protocol = object()
        with patch.object(setup_check.os, "dup", return_value=42) as duplicate, \
             patch.object(setup_check.os, "fdopen", return_value=protocol) as fdopen, \
             patch.object(setup_check.os, "open", return_value=99), \
             patch.object(setup_check.os, "dup2") as redirect, \
             patch.object(setup_check.os, "close") as close, \
             patch.object(setup_check.sys, "stdout") as stdout, \
             patch.object(setup_check.sys, "stderr") as stderr:
            stdout.fileno.return_value = 1
            stderr.fileno.return_value = 2
            self.assertIs(setup_check.isolated_protocol_output(), protocol)
        duplicate.assert_called_once_with(1)
        self.assertEqual([item.args for item in redirect.call_args_list], [(99, 1), (99, 2)])
        close.assert_called_once_with(99)
        self.assertEqual(fdopen.call_args.args[:2], (42, "w"))


if __name__ == "__main__":
    unittest.main()
