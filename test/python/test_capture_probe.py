"""Pure unit tests. Never open windows, acquire frames, or contact a model."""
import argparse
import contextlib
from dataclasses import replace
import io
import sys
import threading
import types
import unittest
from unittest.mock import patch

import _paths
import capture_probe as probe


TARGET = probe.Target(100, 200, "VRChat", "VRChat.exe", 1280, 720, False)


class FakeWindows:
    def __init__(self, targets):
        self.targets = targets

    def list_targets(self):
        return self.targets

    def validate(self, target):
        if target.minimized:
            raise probe.ProbeError("minimized")
        return target


class FakeImage:
    @staticmethod
    def fromarray(array, mode):
        return array


class FakeBackend:
    last = None
    options = None

    def __init__(self, **kwargs):
        FakeBackend.last = self
        FakeBackend.options = kwargs
        self.handlers = {}
        self.stopped = False

    def event(self, callback):
        self.handlers[callback.__name__] = callback
        return callback

    def start_free_threaded(self):
        return self

    def stop(self):
        self.stopped = True


class FakePixels:
    def __getitem__(self, _):
        return self

    def copy(self):
        return "detached RGB data"


class CaptureTests(unittest.TestCase):
    def test_executable_not_title_is_filter(self):
        self.assertTrue(probe.is_vrchat(r"C:\Games\VRChat.exe"))
        self.assertTrue(probe.is_vrchat(r"D:\Steam\VRCHAT.EXE"))
        for value in ("VRChat.exe.bak", "VRChatHelper.exe", "chrome.exe", "VRChat"):
            self.assertFalse(probe.is_vrchat(value))

    def test_parse_hwnd(self):
        self.assertEqual(probe.parse_hwnd("0xff"), 255)
        self.assertEqual(probe.parse_hwnd("100"), 100)
        for value in ("0", "-1", "garbage", "1.5"):
            with self.assertRaises(argparse.ArgumentTypeError):
                probe.parse_hwnd(value)

    def test_no_target_is_not_monitor_fallback(self):
        with self.assertRaises(probe.ProbeError):
            probe.pick_target(FakeWindows([]), None)
        with self.assertRaises(probe.ProbeError):
            probe.capture_options(0)

    def test_ambiguous_target_requires_selection(self):
        windows = FakeWindows([TARGET, replace(TARGET, hwnd=101)])
        with self.assertRaises(probe.ProbeError):
            probe.pick_target(windows, None)
        self.assertEqual(probe.pick_target(windows, 101).hwnd, 101)
        with self.assertRaises(probe.ProbeError):
            probe.pick_target(windows, 999)

    def test_minimized_target_rejected(self):
        with self.assertRaises(probe.ProbeError):
            probe.pick_target(FakeWindows([replace(TARGET, minimized=True)]), None)

    def test_native_revalidation_rejects_reused_handle(self):
        native = object.__new__(probe.Windows)
        native.inspect = lambda _: replace(TARGET, pid=999)
        with self.assertRaises(probe.ProbeError):
            native.validate(TARGET)
        native.inspect = lambda _: None
        with self.assertRaises(probe.ProbeError):
            native.validate(TARGET)

    def test_native_revalidation_rejects_minimized_or_empty(self):
        native = object.__new__(probe.Windows)
        for current in (replace(TARGET, minimized=True), replace(TARGET, width=0)):
            native.inspect = lambda _, current=current: current
            with self.assertRaises(probe.ProbeError):
                native.validate(TARGET)

    def test_capture_always_targets_hwnd(self):
        session = probe.Capture(FakeWindows([TARGET]), TARGET, FakeBackend, FakeImage)
        session.start()
        self.assertEqual(FakeBackend.options["window_hwnd"], TARGET.hwnd)
        self.assertIsNone(FakeBackend.options["monitor_index"])
        self.assertIsNone(FakeBackend.options["window_name"])
        self.assertFalse(FakeBackend.options["secondary_window"])
        self.assertIs(FakeBackend.options["draw_border"], False)
        session.stop()
        session.stop()  # Idempotent, no second native stop.
        self.assertTrue(FakeBackend.last.stopped)

    def test_capture_border_requires_explicit_opt_in(self):
        for kwargs in ({}, {"draw_border": False}, {"draw_border": True}):
            with self.subTest(kwargs=kwargs):
                expected = kwargs.get("draw_border", False)
                self.assertIs(probe.capture_options(TARGET.hwnd, **kwargs)["draw_border"], expected)
                session = probe.Capture(FakeWindows([TARGET]), TARGET, FakeBackend, FakeImage, **kwargs)
                try:
                    session.start()
                    self.assertIs(FakeBackend.options["draw_border"], expected)
                finally:
                    session.stop()

    def test_capture_rejects_non_boolean_border_option(self):
        for value in (None, 0, 1, "false", [], {}):
            with self.subTest(value=value), self.assertRaises(probe.ProbeError):
                probe.capture_options(TARGET.hwnd, draw_border=value)

    def test_borderless_constructor_failure_never_retries_with_border(self):
        backend = unittest.mock.Mock(side_effect=RuntimeError("borderless unsupported"))
        session = probe.Capture(FakeWindows([TARGET]), TARGET, backend, FakeImage)
        try:
            with self.assertRaisesRegex(RuntimeError, "borderless unsupported"):
                session.start()
            backend.assert_called_once_with(**probe.capture_options(TARGET.hwnd, draw_border=False))
            self.assertIsNone(session.backend)
        finally:
            session.stop()

    def test_borderless_start_failure_never_retries_with_border(self):
        backend = unittest.mock.Mock()
        backend.return_value.start_free_threaded.side_effect = RuntimeError("borderless unsupported")
        session = probe.Capture(FakeWindows([TARGET]), TARGET, backend, FakeImage)
        try:
            with self.assertRaisesRegex(RuntimeError, "borderless unsupported"):
                session.start()
            backend.assert_called_once_with(**probe.capture_options(TARGET.hwnd, draw_border=False))
            backend.return_value.start_free_threaded.assert_called_once_with()
        finally:
            session.stop()

    def test_preview_queue_is_bounded_and_detached(self):
        session = probe.Capture(FakeWindows([TARGET]), TARGET, FakeBackend, FakeImage, interval=0)
        session.start()
        control = types.SimpleNamespace(stop=lambda: None)
        frame = types.SimpleNamespace(width=1280, height=720, frame_buffer=FakePixels())
        for _ in range(20):
            FakeBackend.last.handlers["on_frame_arrived"](frame, control)
        self.assertEqual(session.frames.qsize(), 1)
        image, _ = session.take_latest()
        self.assertEqual(image, "detached RGB data")
        self.assertIsNone(session.take_latest())
        session.stop()

    def test_stop_releases_queued_image_and_callbacks(self):
        session = probe.Capture(FakeWindows([TARGET]), TARGET, FakeBackend, FakeImage)
        session.start()
        session.frames.put((object(), 1.0))
        backend = FakeBackend.last
        session.stop()
        self.assertIsNone(session.backend)
        self.assertIsNone(session.control)
        self.assertIsNone(backend.frame_handler)
        self.assertIsNone(backend.closed_handler)
        self.assertIsNone(session.take_latest())

    def test_preview_destroys_window_on_interrupt(self):
        class Widget:
            def __init__(self, *args, **kwargs):
                pass
            def __setitem__(self, key, value):
                pass
            def __getattr__(self, name):
                return lambda *args, **kwargs: None
        root = unittest.mock.Mock()
        root.mainloop.side_effect = KeyboardInterrupt()
        tk = types.ModuleType("tkinter")
        tk.Tk = lambda: root
        tk.StringVar = Widget
        tk.Canvas = Widget
        tk.TclError = RuntimeError
        tk.ttk = types.SimpleNamespace(Frame=Widget, Combobox=Widget, Label=Widget, Button=Widget)
        with patch.dict(sys.modules, {"tkinter": tk}), self.assertRaises(KeyboardInterrupt):
            probe.preview(FakeWindows([]))
        root.destroy.assert_called_once()

    def test_capture_stops_on_window_change(self):
        windows = FakeWindows([TARGET])
        session = probe.Capture(windows, TARGET, FakeBackend, FakeImage, interval=0)
        session.start()
        windows.validate = lambda _: (_ for _ in ()).throw(probe.ProbeError("target changed"))
        stopped = []
        control = types.SimpleNamespace(stop=lambda: stopped.append(True))
        frame = types.SimpleNamespace(width=10, height=10, frame_buffer=FakePixels())
        FakeBackend.last.handlers["on_frame_arrived"](frame, control)
        self.assertTrue(session.closed.is_set())
        self.assertEqual(session.failure, "target changed")
        self.assertEqual(stopped, [True])
        self.assertIsNone(session.take_latest())
        session.stop()

    def test_external_stop_rejects_frame_before_copy(self):
        signal = threading.Event()
        session = probe.Capture(FakeWindows([TARGET]), TARGET, FakeBackend, FakeImage, stop_signal=signal)
        session.start()
        signal.set()
        stopped = []
        FakeBackend.last.handlers["on_frame_arrived"](None, types.SimpleNamespace(stop=lambda: stopped.append(True)))
        self.assertTrue(stopped)
        self.assertTrue(session.closed.is_set())
        self.assertIsNone(session.take_latest())
        session.stop()

    def test_pause_skips_copy_without_closing_session(self):
        signal = threading.Event()
        session = probe.Capture(FakeWindows([TARGET]), TARGET, FakeBackend, FakeImage, interval=0, pause_signal=signal)
        session.start()
        signal.set()
        stopped = []
        control = types.SimpleNamespace(stop=lambda: stopped.append(True))
        FakeBackend.last.handlers["on_frame_arrived"](None, control)
        self.assertFalse(stopped)
        self.assertFalse(session.closed.is_set())
        self.assertIsNone(session.take_latest())
        signal.clear()
        frame = types.SimpleNamespace(width=1280, height=720, frame_buffer=FakePixels())
        FakeBackend.last.handlers["on_frame_arrived"](frame, control)
        self.assertIsNotNone(session.take_latest())
        session.stop()

    def test_capture_rejects_oversized_frame(self):
        session = probe.Capture(FakeWindows([TARGET]), TARGET, FakeBackend, FakeImage)
        session.start()
        stopped = []
        frame = types.SimpleNamespace(width=100000, height=100000, frame_buffer=None)
        FakeBackend.last.handlers["on_frame_arrived"](frame, types.SimpleNamespace(stop=lambda: stopped.append(True)))
        self.assertTrue(session.failure)
        self.assertTrue(stopped)
        self.assertIsNone(session.take_latest())
        session.stop()

    def test_list_does_not_load_capture_dependencies(self):
        output = io.StringIO()
        with patch.object(probe, "Windows", return_value=FakeWindows([TARGET])), \
             patch.object(probe, "capture_dependencies", side_effect=AssertionError("must not load")), \
             contextlib.redirect_stdout(output):
            self.assertEqual(probe.main(["list", "--json"]), 0)
        self.assertIn('"hwnd": 100', output.getvalue())


if __name__ == "__main__":
    unittest.main()
