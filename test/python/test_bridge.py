"""Pure fake-native bridge tests: never capture images or read real control keys."""
from dataclasses import dataclass, replace
import io
import json
import queue
import sys
import threading
import types
import unittest
from unittest.mock import Mock, patch

import _paths
import bridge
from input_guard import InputGuard


@dataclass(frozen=True)
class Target:
    hwnd: int = 101
    pid: int = 202
    title: str = "VRChat"
    executable: str = r"C:\Games\VRChat.exe"
    width: int = 1280
    height: int = 720
    minimized: bool = False


class Clock:
    def __init__(self):
        self.now = 0.0
    def __call__(self):
        return self.now


class FakeWindows:
    def __init__(self, targets=None):
        self.targets = targets if targets is not None else [Target()]
        self.error = None
    def list_targets(self):
        if self.error:
            raise RuntimeError(self.error)
        return self.targets
    def inspect(self, hwnd):
        if self.error:
            raise RuntimeError(self.error)
        return next((item for item in self.targets if item.hwnd == hwnd), None)
    def validate(self, expected):
        current = self.inspect(expected.hwnd)
        if current is None or current.pid != expected.pid or current.minimized:
            raise RuntimeError("secret window path")
        return current


class FakeThread:
    def __init__(self):
        self.alive = False
        self.hang = False
        self.joined = []
    def is_alive(self):
        return self.alive
    def join(self, timeout):
        self.joined.append(timeout)
        if not self.hang:
            self.alive = False


class FakeWorker:
    def __init__(self, windows=None, target=None, *, draw_border=False):
        self.windows, self.target = windows, target
        self.draw_border = draw_border
        self.failure = None
        self.thread = FakeThread()
        self.capture = types.SimpleNamespace(control=object())
        self.lock = threading.Lock()
        self.report = None
        self.own_texts = queue.Queue(maxsize=8)
        self.paused = False
        self.stopped = 0
        self.started = 0
        self.start_error = None
    def start(self):
        self.started += 1
        if self.start_error:
            raise RuntimeError(self.start_error)
        self.thread.alive = True
    def stop(self):
        self.stopped += 1
    def set_paused(self, value):
        self.paused = value
        if value:
            self.report = None
    def latest(self):
        return self.report


class Keys:
    def __init__(self):
        self.enabled = True
        self.values = (True, dict(y=False, escape=False, enter=False))
        self.samples = 0
        self.error = None
    def set_enabled(self, value):
        self.enabled = value
    def sample(self):
        self.samples += 1
        if self.error:
            raise RuntimeError(self.error)
        return self.values


def command(kind, request_id="q1", **kwargs):
    return json.dumps(dict(v=1, id=request_id, type=kind, **kwargs)).encode("utf-8") + b"\n"


def event(track=1, revision=1, text="Hello, can you join later?", confidence=.99, self_echo=False):
    return types.SimpleNamespace(track_id=track, revision=revision, text=text,
                                 confidence=confidence, self_echo=self_echo)


class Fixture(unittest.TestCase):
    def setUp(self):
        self.output = []
        self.windows = FakeWindows()
        self.clock = Clock()
        self.workers = []
        self.keys = Keys()
        self.worker_factory = Mock(side_effect=self.new_worker)
        self.guard_factory = Mock(side_effect=lambda: InputGuard(enabled=True))
        self.keys_factory = Mock(return_value=self.keys)
        self.bridge = bridge.Bridge(self.output.append, windows_factory=lambda: self.windows,
                                    worker_factory=self.worker_factory,
                                    guard_factory=self.guard_factory, keys_factory=self.keys_factory,
                                    clock=self.clock)
    def new_worker(self, windows, target, *, draw_border=False):
        worker = FakeWorker(windows, target, draw_border=draw_border)
        self.workers.append(worker)
        return worker
    def start(self, run="run-A", guard=False, **kwargs):
        self.bridge.handle(command("start", runId=run, hwnd=101, pid=202, inputGuard=guard, **kwargs))
        return self.workers[-1] if self.workers else None
    def replies(self):
        return [item for item in self.output if item["type"] == "reply"]
    def statuses(self):
        return [item for item in self.output if item["type"] == "status"]
    def candidates(self):
        return [item for item in self.output if item["type"] == "candidate"]
    def tearDown(self):
        if self.bridge.worker is not None:
            self.bridge.worker.thread.hang = False
        self.bridge.close(emit=False)


class ParseTests(unittest.TestCase):
    def test_valid_commands(self):
        for kind in ("list", "ping"):
            self.assertEqual(bridge.parse_command(command(kind))["type"], kind)
        for kind in ("pause", "resume", "stop"):
            self.assertEqual(bridge.parse_command(command(kind, runId="run-A"))["runId"], "run-A")
        self.assertTrue(bridge.parse_command(command("start", runId="run-A", hwnd=1, pid=2, inputGuard=True))["inputGuard"])
        self.assertEqual(bridge.parse_command(command("remember", runId="run-A", text="你好"))["text"], "你好")

    def test_start_border_option_is_optional_boolean_and_defaults_false(self):
        base = dict(runId="run-A", hwnd=1, pid=2, inputGuard=False)
        self.assertIs(bridge.parse_command(command("start", **base))["drawBorder"], False)
        for value in (False, True):
            with self.subTest(value=value):
                packet = bridge.parse_command(command("start", **base, drawBorder=value))
                self.assertIs(packet["drawBorder"], value)
        for value in (None, 0, 1, "false", [], {}):
            with self.subTest(value=value), self.assertRaises(bridge.ProtocolError):
                bridge.parse_command(command("start", **base, drawBorder=value))

    def test_invalid_json_top_level_duplicates_and_constants(self):
        for raw in (b"garbage", b"[]", b"null", b'"secret"', b'{"id":"a","id":"b"}',
                    b'{"v":NaN,"id":"a","type":"ping"}', b'\xff', b'{"v":1,', b""):
            with self.subTest(raw=raw), self.assertRaises(bridge.ProtocolError):
                bridge.parse_command(raw)

    def test_strict_fields_versions_ids_and_commands(self):
        for packet in (
            dict(v=True, id="a", type="ping"), dict(v=2, id="a", type="ping"),
            dict(v=1, id="a", type="unknown"), dict(v=1, id="a", type=[]),
            dict(v=1, id="a", type="ping", runId="run-A"), dict(v=1, id="", type="ping"),
            dict(v=1, id="x" * 65, type="ping"), dict(v=1, id=10, type="ping"),
            dict(v=1, id="a/path", type="ping"), dict(v=1, type="list"),
            dict(v=1, id="a", type="ping", drawBorder=False),
            dict(v=1, id="a", type="start", runId="run-A", hwnd=1, pid=2, drawBorder=False),
            dict(v=1, id="a", type="start", runId="run-A", hwnd=1, pid=2,
                 inputGuard=False, drawBorder=False, unknown=True),
        ):
            with self.subTest(packet=packet), self.assertRaises(bridge.ProtocolError):
                bridge.parse_command(json.dumps(packet).encode())

    def test_start_type_and_scope_validation(self):
        base = dict(v=1, id="a", type="start", runId="run-A", hwnd=1, pid=2, inputGuard=False)
        for name, bad in (("hwnd", True), ("hwnd", 0), ("hwnd", -1), ("hwnd", 2**53),
                          ("pid", 0), ("pid", 2**32), ("inputGuard", 1), ("inputGuard", None),
                          ("runId", ""), ("runId", "x" * 129), ("runId", "a\nb")):
            with self.subTest(name=name, bad=bad), self.assertRaises(bridge.ProtocolError):
                bridge.parse_command(json.dumps(dict(base, **{name: bad})).encode())

    def test_text_bounds_are_utf16_and_no_invalid_characters(self):
        for value in ("", " ", 1, "x" * 4001, "😀" * 2001, "a\x00b", "a\ud800"):
            with self.subTest(value_type=type(value)), self.assertRaises(bridge.ProtocolError):
                bridge.parse_command(command("remember", runId="run-A", text=value))
        self.assertEqual(len(bridge.parse_command(command("remember", runId="run-A", text="😀" * 2000))["text"]), 2000)

    def test_line_bound_and_safe_error_id(self):
        with self.assertRaises(bridge.ProtocolError) as error:
            bridge.parse_command(b"x" * (bridge.MAX_LINE_BYTES + 1))
        self.assertEqual(error.exception.code, "line-too-large")
        with self.assertRaises(bridge.ProtocolError) as error:
            bridge.parse_command(command("unknown", request_id="safe-id"))
        self.assertEqual(error.exception.request_id, "safe-id")


class ControlTests(Fixture):
    def test_hello_exact_and_list_lazy_does_not_construct_worker_or_keys(self):
        self.bridge.hello()
        self.assertEqual(self.output, [{"v": 1, "type": "hello"}])
        self.bridge.handle(command("list"))
        self.worker_factory.assert_not_called()
        self.guard_factory.assert_not_called()
        self.keys_factory.assert_not_called()
        windows = self.replies()[-1]["result"]["windows"]
        self.assertEqual(windows, [dict(hwnd=101, pid=202, title="VRChat", width=1280, height=720, minimized=False)])
        self.assertNotIn("executable", windows[0])

    def test_list_filters_non_vrchat_and_bounds_titles_and_count(self):
        self.windows.targets = [replace(Target(), executable="chrome.exe")]
        self.windows.targets += [replace(Target(), hwnd=index + 1, title="a" * 2000) for index in range(100)]
        self.bridge.handle(command("list"))
        result = self.replies()[-1]["result"]["windows"]
        self.assertEqual(len(result), 32)
        self.assertTrue(all(len(item["title"]) == 256 for item in result))

    def test_start_is_explicit_and_runs_no_keys_without_consent(self):
        worker = self.start()
        self.assertEqual(worker.started, 1)
        self.assertEqual(self.replies()[-1]["result"], {"state": "starting"})
        self.assertEqual(self.statuses()[-1]["state"], "starting")
        self.bridge.tick()
        self.assertEqual(self.statuses()[-1]["state"], "running")
        self.keys_factory.assert_not_called()
        self.guard_factory.assert_not_called()

    def test_legacy_start_defaults_to_borderless_and_explicit_false_is_idempotent(self):
        worker = self.start()
        self.assertIs(worker.draw_border, False)
        self.worker_factory.assert_called_once_with(self.windows, self.windows.targets[0], draw_border=False)
        self.start(drawBorder=False)
        self.assertTrue(self.replies()[-1]["ok"])
        self.assertEqual(worker.started, 1)
        self.assertEqual(len(self.workers), 1)

    def test_explicit_border_opt_in_is_forwarded_and_idempotent(self):
        worker = self.start(drawBorder=True)
        self.assertIs(worker.draw_border, True)
        self.worker_factory.assert_called_once_with(self.windows, self.windows.targets[0], draw_border=True)
        self.start(drawBorder=True)
        self.assertTrue(self.replies()[-1]["ok"])
        self.assertEqual(worker.started, 1)

    def test_border_change_on_active_run_requires_restart(self):
        worker = self.start()
        self.start(drawBorder=True)
        self.assertEqual(self.replies()[-1]["error"]["code"], "already-running")
        self.assertEqual(worker.started, 1)
        self.assertIs(worker.draw_border, False)
        self.assertEqual(len(self.workers), 1)

    def test_default_factory_forwards_border_to_real_worker_constructor(self):
        constructor = Mock()
        with patch.dict(sys.modules, {"ocr_probe": types.SimpleNamespace(Worker=constructor)}):
            for kwargs in ({}, {"draw_border": False}, {"draw_border": True}):
                with self.subTest(kwargs=kwargs):
                    bridge._default_worker(self.windows, self.windows.targets[0], **kwargs)
                    constructor.assert_called_with(self.windows, self.windows.targets[0],
                                                   draw_border=kwargs.get("draw_border", False))

    def test_readiness_not_claimed_before_capture_exists(self):
        worker = self.start()
        worker.capture = None
        self.bridge.tick()
        self.assertEqual(self.statuses()[-1]["state"], "starting")
        worker.capture = types.SimpleNamespace(control=object())
        self.bridge.tick()
        self.assertEqual(self.statuses()[-1]["state"], "running")

    def test_strict_hwnd_pid_binding_and_non_vrchat_never_starts(self):
        for targets in ([], [replace(Target(), pid=999)], [replace(Target(), executable="browser.exe")],
                        [replace(Target(), minimized=True)], [replace(Target(), width=0)]):
            self.windows.targets = targets
            self.start()
            self.assertFalse(self.replies()[-1]["ok"])
            self.assertEqual(self.replies()[-1]["error"]["code"], "target-unavailable")
        self.worker_factory.assert_not_called()

    def test_same_active_start_idempotent_other_run_refused(self):
        worker = self.start()
        self.start()
        self.assertEqual(len(self.workers), 1)
        self.assertEqual(worker.started, 1)
        self.start("run-B")
        self.assertEqual(self.replies()[-1]["error"]["code"], "already-running")
        self.assertEqual(self.bridge.run_id, "run-A")

    def test_cross_run_commands_do_not_affect_active_worker(self):
        worker = self.start()
        for kind in ("pause", "resume", "remember", "stop"):
            kwargs = dict(runId="run-B")
            if kind == "remember":
                kwargs["text"] = "This is another run's text."
            self.bridge.handle(command(kind, **kwargs))
            self.assertEqual(self.replies()[-1]["error"]["code"], "run-mismatch")
        self.assertFalse(worker.paused)
        self.assertEqual(worker.stopped, 0)
        self.assertTrue(worker.own_texts.empty())

    def test_pause_resume_and_remember_are_scoped(self):
        worker = self.start()
        self.bridge.handle(command("pause", runId="run-A"))
        self.assertTrue(worker.paused)
        self.bridge.handle(command("resume", runId="run-A"))
        self.assertFalse(worker.paused)
        self.bridge.handle(command("remember", runId="run-A", text="I submitted this exact long text."))
        self.assertEqual(worker.own_texts.get_nowait(), "I submitted this exact long text.")
        self.assertEqual(self.replies()[-1]["result"], {"queued": True})

    def test_remember_queue_bounded_no_text_in_reply(self):
        worker = self.start()
        secret = "private text only for matching"
        for _ in range(9):
            self.bridge.handle(command("remember", runId="run-A", text=secret))
        self.assertEqual(self.replies()[-1]["error"]["code"], "remember-full")
        self.assertEqual(worker.own_texts.qsize(), 8)
        self.assertNotIn(secret, json.dumps(self.output))

    def test_stop_waits_for_cleanup_and_is_idempotent(self):
        worker = self.start()
        self.bridge.handle(command("stop", runId="run-A"))
        self.assertEqual(worker.thread.joined, [1.25])
        self.assertFalse(worker.thread.is_alive())
        self.assertIsNone(self.bridge.worker)
        self.assertEqual(self.replies()[-1]["result"], {"state": "stopped"})
        self.bridge.handle(command("stop", runId="run-A"))
        self.assertTrue(self.replies()[-1]["ok"])
        self.assertEqual(worker.stopped, 1)

    def test_hung_native_never_claims_clean_stop(self):
        worker = self.start()
        worker.thread.hang = True
        self.bridge.handle(command("stop", runId="run-A"))
        self.assertFalse(self.replies()[-1]["ok"])
        self.assertEqual(self.replies()[-1]["error"]["code"], "stop-timeout")
        self.assertTrue(worker.thread.is_alive())
        self.assertEqual(self.statuses()[-1]["state"], "error")
        self.assertNotIn("stopped", [item["state"] for item in self.statuses()])
        self.bridge.handle(command("resume", runId="run-A"))
        self.assertEqual(self.replies()[-1]["error"]["code"], "stop-timeout")

    def test_start_errors_are_safe_and_not_masked(self):
        self.worker_factory.side_effect = RuntimeError("C:/secret-key/private original text")
        self.start()
        self.assertEqual(self.replies()[-1]["error"]["code"], "start-failed")
        self.assertEqual(self.statuses()[-1]["state"], "error")
        self.assertNotIn("secret", json.dumps(self.output))
        self.assertIsNone(self.bridge.worker)

    def test_async_native_failure_stops_and_redacts_exception(self):
        worker = self.start()
        worker.failure = "C:/secret-file contains OCR words"
        self.bridge.tick()
        self.assertEqual(self.statuses()[-1]["state"], "error")
        self.assertEqual(worker.stopped, 1)
        self.assertIsNone(self.bridge.worker)
        self.assertNotIn("secret-file", json.dumps(self.output))

    def test_window_identity_changed_while_running_stops(self):
        worker = self.start()
        self.windows.targets = [replace(Target(), pid=999)]
        self.bridge.tick()
        self.assertEqual(worker.stopped, 1)
        self.assertEqual(self.statuses()[-1]["state"], "error")

    def test_only_ping_renews_watchdog(self):
        worker = self.start()
        self.clock.now = 20
        self.bridge.handle(command("list"))
        self.bridge.handle(command("pause", runId="run-A"))
        self.assertEqual(self.bridge.last_ping, 0)
        self.clock.now = 29
        self.bridge.handle(command("ping"))
        self.assertEqual(self.bridge.last_ping, 29)
        self.clock.now = 58.9
        self.bridge.tick()
        self.assertFalse(self.bridge.terminated)
        self.clock.now = 59
        self.bridge.tick()
        self.assertTrue(self.bridge.terminated)
        self.assertEqual(worker.stopped, 1)
        self.assertEqual(self.statuses()[-1]["state"], "stopped")

    def test_invalid_ping_does_not_renew_watchdog(self):
        self.start()
        self.clock.now = 20
        self.bridge.handle(command("ping", extra="bad"))
        self.assertEqual(self.bridge.last_ping, 0)
        self.clock.now = 30
        self.bridge.tick()
        self.assertTrue(self.bridge.terminated)

    def test_used_run_ids_not_recycled(self):
        self.start()
        self.bridge.handle(command("stop", runId="run-A"))
        self.start()
        self.assertEqual(self.replies()[-1]["error"]["code"], "run-id-reused")
        self.assertEqual(len(self.workers), 1)

    def test_run_count_bound(self):
        with patch.object(bridge, "MAX_RUNS", 1):
            self.start()
            self.bridge.handle(command("stop", runId="run-A"))
            self.start("run-B")
        self.assertEqual(self.replies()[-1]["error"]["code"], "restart-required")


class GuardTests(Fixture):
    def test_y_pauses_enter_does_not_resume_and_escape_resumes(self):
        worker = self.start(guard=True)
        self.bridge.tick()  # First sample is baseline, not an edge.
        self.keys.values = (True, dict(y=True, escape=False, enter=False))
        self.bridge.tick()
        self.assertTrue(worker.paused)
        self.keys.values = (True, dict(y=False, escape=False, enter=True))
        self.bridge.tick()
        self.assertTrue(worker.paused)
        self.keys.values = (True, dict(y=False, escape=True, enter=False))
        self.bridge.tick()
        self.assertFalse(worker.paused)

    def test_manual_pause_not_cleared_by_guard_tick_or_escape(self):
        worker = self.start(guard=True)
        self.bridge.tick()
        self.bridge.handle(command("pause", runId="run-A"))
        self.bridge.tick()
        self.assertTrue(worker.paused)
        self.keys.values = (True, dict(y=False, escape=True, enter=False))
        self.bridge.tick()
        self.assertTrue(worker.paused)
        self.bridge.handle(command("resume", runId="run-A"))
        self.bridge.tick()
        self.assertFalse(worker.paused)

    def test_manual_resume_clears_y_latch(self):
        worker = self.start(guard=True)
        self.bridge.tick()
        self.keys.values = (True, dict(y=True, escape=False, enter=False))
        self.bridge.tick()
        self.assertTrue(self.bridge.guard.state.paused)
        self.bridge.handle(command("resume", runId="run-A"))
        self.assertFalse(self.bridge.guard.state.paused)
        self.bridge.tick()  # Still-held Y does not immediately re-pause.
        self.assertFalse(worker.paused)

    def test_guard_exception_stops_instead_of_claiming_safe(self):
        worker = self.start(guard=True)
        self.keys.error = "secret native exception"
        self.bridge.tick()
        self.assertEqual(worker.stopped, 1)
        self.assertFalse(self.keys.enabled)
        self.assertEqual(self.statuses()[-1]["state"], "error")
        self.assertNotIn("secret", json.dumps(self.output))


class CandidateTests(Fixture):
    def test_incremental_same_version_once_revision_once(self):
        worker = self.start()
        worker.report = types.SimpleNamespace(history=(event(),), image=object())
        for _ in range(10):
            self.bridge.tick()
        self.assertEqual(len(self.candidates()), 1)
        worker.report = types.SimpleNamespace(history=(event(revision=2, text="Changed text"),))
        self.bridge.tick()
        self.bridge.tick()
        self.assertEqual([item["seq"] for item in self.candidates()], [1, 2])
        self.assertEqual([item["revision"] for item in self.candidates()], [1, 2])
        self.assertNotIn("image", self.candidates()[0])
        self.assertEqual(set(self.candidates()[0]), {"v", "type", "runId", "seq", "trackId", "revision", "text", "confidence", "selfEcho"})

    def test_two_equal_text_tracks_are_not_globally_deduplicated(self):
        worker = self.start()
        worker.report = types.SimpleNamespace(history=(event(track=1, text="OK"), event(track=2, text="OK")))
        self.bridge.tick()
        self.assertEqual(len(self.candidates()), 2)

    def test_stale_revision_not_reemitted(self):
        worker = self.start()
        worker.report = types.SimpleNamespace(history=(event(revision=3),))
        self.bridge.tick()
        worker.report = types.SimpleNamespace(history=(event(revision=2),))
        self.bridge.tick()
        self.assertEqual(len(self.candidates()), 1)

    def test_two_runs_and_seq_namespaces_do_not_mix(self):
        first = self.start()
        first.report = types.SimpleNamespace(history=(event(text="first run"),))
        self.bridge.tick()
        self.bridge.handle(command("stop", runId="run-A"))
        second = self.start("run-B")
        second.report = types.SimpleNamespace(history=(event(text="second run"),))
        self.bridge.tick()
        self.assertEqual([(item["runId"], item["seq"], item["text"]) for item in self.candidates()],
                         [("run-A", 1, "first run"), ("run-B", 1, "second run")])
        self.assertIsNone(first.report)

    def test_paused_report_not_published(self):
        worker = self.start()
        self.bridge.handle(command("pause", runId="run-A"))
        worker.report = types.SimpleNamespace(history=(event(text="input draft"),))
        self.bridge.tick()
        self.assertFalse(self.candidates())

    def test_self_echo_flag_transmitted_not_discarded(self):
        worker = self.start()
        worker.report = types.SimpleNamespace(history=(event(self_echo=True),))
        self.bridge.tick()
        self.assertTrue(self.candidates()[0]["selfEcho"])

    def test_invalid_candidate_stops_without_echoing_bad_text(self):
        worker = self.start()
        worker.report = types.SimpleNamespace(history=(event(confidence=float("nan"), text="secret candidate"),))
        self.bridge.tick()
        self.assertFalse(self.candidates())
        self.assertEqual(self.statuses()[-1]["state"], "error")
        self.assertNotIn("secret candidate", json.dumps(self.output))

    def test_candidate_bounds_stop_instead_of_unbounded_state(self):
        worker = self.start()
        with patch.object(bridge, "MAX_TRACKS", 1):
            worker.report = types.SimpleNamespace(history=(event(track=1),))
            self.bridge.tick()
            worker.report = types.SimpleNamespace(history=(event(track=2),))
            self.bridge.tick()
        self.assertEqual(len(self.candidates()), 1)
        self.assertEqual(self.statuses()[-1]["state"], "error")
        self.assertIsNone(self.bridge.worker)

    def test_event_count_bound(self):
        worker = self.start()
        with patch.object(bridge, "MAX_EVENTS", 1):
            worker.report = types.SimpleNamespace(history=(event(),))
            self.bridge.tick()
            worker.report = types.SimpleNamespace(history=(event(revision=2),))
            self.bridge.tick()
        self.assertEqual(len(self.candidates()), 1)
        self.assertEqual(self.statuses()[-1]["state"], "error")


class TransportTests(unittest.TestCase):
    def test_queued_writer_preserves_order_and_flushes_on_close(self):
        output = []
        queued = bridge.QueuedOutput(output.append)
        queued({"v": 1, "type": "hello"})
        queued({"v": 1, "type": "reply", "id": "one"})
        self.assertTrue(queued.close(.5))
        self.assertEqual([packet["type"] for packet in output], ["hello", "reply"])

    def test_blocked_writer_backpressure_is_bounded_not_main_thread_block(self):
        entered, release = threading.Event(), threading.Event()
        def blocked(_):
            entered.set()
            release.wait(1)
        queued = bridge.QueuedOutput(blocked, capacity=1)
        try:
            queued({"v": 1, "type": "hello"})
            self.assertTrue(entered.wait(.5))
            queued({"v": 1, "type": "reply"})
            with self.assertRaises(BrokenPipeError):
                queued({"v": 1, "type": "reply"})
            self.assertEqual(queued.queue.qsize(), 1)
        finally:
            release.set()
            self.assertTrue(queued.close(.5))

    def test_writer_exception_is_not_exposed_and_observed_while_idle(self):
        failed = threading.Event()
        def broken(_):
            failed.set()
            raise OSError("secret pipe path and OCR text")
        queued = bridge.QueuedOutput(broken)
        queued({"v": 1, "type": "hello"})
        self.assertTrue(failed.wait(.5))
        self.assertTrue(queued.close(.5))
        with self.assertRaises(BrokenPipeError) as error:
            queued.check()
        self.assertNotIn("secret", str(error.exception))

    def test_writer_utf8_one_packet_per_physical_line(self):
        sink = io.BytesIO()
        writer = bridge.JsonWriter(sink)
        writer(dict(v=1, type="candidate", text="你好\n第二行"))
        self.assertEqual(sink.getvalue().count(b"\n"), 1)
        self.assertEqual(json.loads(sink.getvalue())["text"], "你好\n第二行")
        self.assertIn("你好".encode(), sink.getvalue())

    def test_writer_rejects_nan_and_oversized_packet(self):
        writer = bridge.JsonWriter(io.BytesIO())
        with self.assertRaises(ValueError):
            writer(dict(value=float("nan")))
        with self.assertRaises(ValueError):
            writer(dict(text="x" * bridge.MAX_LINE_BYTES))

    def test_eof_stops_worker_and_no_ocr_stack_needed_for_list(self):
        output, workers = [], []
        def factory(windows, target, *, draw_border=False):
            worker = FakeWorker(windows, target, draw_border=draw_border)
            workers.append(worker)
            return worker
        stream = io.BytesIO(command("list") + command("start", runId="run-A", hwnd=101, pid=202, inputGuard=False))
        result = bridge.serve(stream, output.append, windows_factory=FakeWindows, worker_factory=factory)
        self.assertEqual(result, 0)
        self.assertEqual(output[0], {"v": 1, "type": "hello"})
        self.assertEqual(workers[0].stopped, 1)
        self.assertFalse(workers[0].thread.is_alive())
        self.assertEqual(output[-1]["state"], "stopped")

    def test_reader_drains_oversized_line_and_keeps_next_command(self):
        output = []
        stream = io.BytesIO(b"X" * (bridge.MAX_LINE_BYTES + 1) + b"\n" + command("ping", request_id="ping-2"))
        self.assertEqual(bridge.serve(stream, output.append), 0)
        replies = [packet for packet in output if packet["type"] == "reply"]
        self.assertEqual(replies[0]["error"]["code"], "line-too-large")
        self.assertEqual(replies[1]["id"], "ping-2")
        self.assertTrue(replies[1]["ok"])

    def test_oversized_line_ending_at_eof_stops(self):
        output = []
        self.assertEqual(bridge.serve(io.BytesIO(b"X" * (bridge.MAX_LINE_BYTES * 2)), output.append), 0)
        self.assertEqual(output[-1]["error"]["code"], "line-too-large")

    def test_reader_queue_hard_limit_and_eof_thread_exits(self):
        reader = bridge.CommandReader(io.BytesIO(command("ping")))
        self.assertEqual(reader.queue.maxsize, 32)
        reader.start()
        reader.thread.join(.5)
        self.assertFalse(reader.thread.is_alive())
        self.assertEqual(bridge.parse_command(reader.queue.get_nowait())["type"], "ping")
        self.assertIs(reader.queue.get_nowait(), bridge._EOF)
        reader.stop()

    def test_broken_protocol_pipe_before_reader_start_is_clean(self):
        def broken(_):
            raise BrokenPipeError()
        self.assertEqual(bridge.serve(io.BytesIO(), broken), 0)

    def test_main_handshake_with_fake_pipe_never_constructs_windows(self):
        sink = io.BytesIO()
        with patch.object(bridge, "_isolated_protocol_writer", return_value=bridge.JsonWriter(sink)), \
             patch.object(bridge.sys, "stdin", types.SimpleNamespace(buffer=io.BytesIO())):
            self.assertEqual(bridge.main(), 0)
        self.assertEqual([json.loads(line) for line in sink.getvalue().splitlines()], [{"v": 1, "type": "hello"}])

    def test_main_initial_output_failure_does_not_print_exception(self):
        from contextlib import redirect_stdout, redirect_stderr
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.object(bridge, "_isolated_protocol_writer", side_effect=OSError("secret path")), \
             redirect_stdout(stdout), redirect_stderr(stderr):
            self.assertEqual(bridge.main(), 1)
        self.assertFalse(stdout.getvalue())
        self.assertFalse(stderr.getvalue())

    def test_bad_input_errors_never_echo_input(self):
        output = []
        bridge.serve(io.BytesIO(b'not JSON secret-password C:/private/file\n'), output.append)
        serialized = json.dumps(output)
        self.assertNotIn("secret-password", serialized)
        self.assertNotIn("private/file", serialized)


if __name__ == "__main__":
    unittest.main()
