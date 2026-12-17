"""Opt-in, headless NDJSON bridge for the local VRChat OCR worker.

Only the explicit start command imports the OCR stack. Images remain inside the
worker. This module has no network, GUI, LLM, OSC, screenshot or transcript writer.
The executable entry point gives protocol output its own pipe and discards other
stdout/stderr output, including native-library diagnostics which may be sensitive.
"""
from __future__ import annotations

import json
import math
import os
from pathlib import PureWindowsPath
import queue
import re
import sys
import threading
import time

VERSION = 1
MAX_LINE_BYTES = 64 * 1024
MAX_PENDING_COMMANDS = 32
MAX_WINDOWS = 32
MAX_TITLE_CHARS = 256
MAX_TRACKS = 4096
MAX_EVENTS = 8192
MAX_RUNS = 64
MAX_SAFE_INTEGER = 2**53 - 1
WATCHDOG_SECONDS = 30.0
STOP_WAIT_SECONDS = 1.25
TOKEN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]*$")
_BASE = {"v", "id", "type"}
_FIELDS = {
    "list": _BASE,
    "start": _BASE | {"runId", "hwnd", "pid", "inputGuard"},
    "pause": _BASE | {"runId"},
    "resume": _BASE | {"runId"},
    "remember": _BASE | {"runId", "text"},
    "stop": _BASE | {"runId"},
    "ping": _BASE,
}
_OPTIONAL_FIELDS = {"start": {"drawBorder"}}
ERRORS = {
    "bad-request": "命令格式无效。",
    "line-too-large": "命令超过64KiB限制。",
    "target-unavailable": "所选VRChat窗口不可用或身份已改变。",
    "run-mismatch": "命令不属于当前识别运行。",
    "not-running": "当前没有运行中的识别。",
    "already-running": "已有识别运行，请先停止。",
    "run-id-reused": "运行标识已使用，请创建新运行。",
    "restart-required": "本进程运行次数达到上限，请重新启动辅助进程。",
    "start-failed": "本地识别无法启动，请检查本地依赖和窗口状态。",
    "stop-timeout": "原生识别尚未退出，已请求停止；需由宿主结束辅助进程。",
    "remember-full": "自身文本登记队列已满，请稍后重试。",
    "worker-failed": "本地识别发生错误，采集已请求停止。",
    "guard-failed": "输入保护检查失败，采集已请求停止。",
    "candidate-invalid": "识别结果格式无效，已请求停止。",
    "capacity": "本次识别记录达到上限，请重新开启识别。",
    "bridge-closed": "辅助进程正在退出。",
    "internal": "本地识别操作失败。",
}


class ProtocolError(ValueError):
    def __init__(self, code="bad-request", request_id="invalid"):
        super().__init__(ERRORS[code])
        self.code, self.request_id = code, request_id


def _token(value, limit):
    return type(value) is str and 1 <= len(value) <= limit and TOKEN.fullmatch(value) is not None


def _integer(value, maximum=MAX_SAFE_INTEGER):
    return type(value) is int and 0 < value <= maximum


def _text(value, maximum=4000):
    if type(value) is not str or not value.strip():
        return False
    try:
        if len(value.encode("utf-16-le")) // 2 > maximum:
            return False
    except UnicodeEncodeError:
        return False
    return not any((ord(ch) < 32 and ch not in "\n\r\t") or ord(ch) == 127 for ch in value)


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def parse_command(raw):
    """Strict UTF-8 JSON object; do not return/print rejected input or exceptions."""
    request_id = "invalid"
    try:
        if type(raw) is str:
            raw = raw.encode("utf-8", errors="strict")
        if type(raw) is not bytes:
            raise ValueError()
        if len(raw) > MAX_LINE_BYTES:
            raise ProtocolError("line-too-large")
        packet = json.loads(raw.decode("utf-8", errors="strict"),
                            object_pairs_hook=_unique_object,
                            parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
        if type(packet) is not dict:
            raise ValueError()
        if _token(packet.get("id"), 64):
            request_id = packet["id"]
        if request_id == "invalid" and packet.get("id") != "invalid":
            raise ValueError()
        kind = packet.get("type")
        if (type(packet.get("v")) is not int or packet["v"] != VERSION
                or type(kind) is not str or kind not in _FIELDS
                or set(packet) - _OPTIONAL_FIELDS.get(kind, set()) != _FIELDS[kind]):
            raise ValueError()
        if "runId" in packet and not _token(packet["runId"], 128):
            raise ValueError()
        if kind == "start":
            packet.setdefault("drawBorder", False)
            if (not _integer(packet["hwnd"])
                    or not _integer(packet["pid"], 2**32 - 1)
                    or type(packet["inputGuard"]) is not bool
                    or type(packet["drawBorder"]) is not bool):
                raise ValueError()
        if kind == "remember" and not _text(packet["text"]):
            raise ValueError()
        return packet
    except ProtocolError:
        raise
    except (ValueError, TypeError, UnicodeError, RecursionError):
        raise ProtocolError(request_id=request_id) from None


def _default_windows():
    from capture_probe import Windows
    return Windows()


def _default_worker(windows, target, *, draw_border=False):
    from ocr_probe import Worker
    return Worker(windows, target, draw_border=draw_border)


def _default_guard():
    from input_guard import InputGuard
    return InputGuard(enabled=True)


def _default_keys(hwnd):
    from input_guard import WindowsControlKeys
    return WindowsControlKeys(hwnd, enabled=True)


class JsonWriter:
    """One UTF-8 JSON object per line. The sink must be binary and local."""
    def __init__(self, sink):
        self.sink = sink

    def __call__(self, packet):
        data = json.dumps(packet, ensure_ascii=False, allow_nan=False,
                          separators=(",", ":")).encode("utf-8") + b"\n"
        if len(data) > MAX_LINE_BYTES:
            raise ValueError("protocol output limit")
        self.sink.write(data)
        self.sink.flush()


class QueuedOutput:
    """Bounded daemon writer: a blocked parent pipe cannot freeze the watchdog.

    Protocol packets retain FIFO order. Backpressure/failure stops the bridge
    rather than growing memory or blocking command/capture cleanup indefinitely.
    """
    def __init__(self, writer, capacity=64):
        self.writer = writer
        self.queue = queue.Queue(maxsize=capacity)
        self.closing = threading.Event()
        self.failed = threading.Event()
        self.thread = threading.Thread(target=self._write, name="ocr-bridge-stdout", daemon=True)
        self.thread.start()

    def check(self):
        if self.failed.is_set():
            raise BrokenPipeError("protocol output unavailable")

    def __call__(self, packet):
        self.check()
        if self.closing.is_set():
            raise BrokenPipeError("protocol output closed")
        try:
            self.queue.put_nowait(packet)
        except queue.Full:
            self.failed.set()
            raise BrokenPipeError("protocol output backpressure") from None

    def _write(self):
        try:
            while True:
                try:
                    packet = self.queue.get(timeout=.05)
                except queue.Empty:
                    if self.closing.is_set():
                        return
                    continue
                self.writer(packet)
        except Exception:
            # Never retain or echo the native/transport exception message.
            self.failed.set()
            while True:
                try:
                    self.queue.get_nowait()
                except queue.Empty:
                    break

    def close(self, timeout=.5):
        self.closing.set()
        self.thread.join(timeout)
        return not self.thread.is_alive()


class Bridge:
    """Single-threaded command/control loop; all native work stays in Worker.

    Factories are injectable so tests never enumerate real windows, load OCR,
    capture a frame, or read control keys. No exception text crosses the protocol.
    """
    def __init__(self, output, *, windows_factory=_default_windows,
                 worker_factory=_default_worker, guard_factory=_default_guard,
                 keys_factory=_default_keys, clock=time.monotonic,
                 stop_wait=STOP_WAIT_SECONDS):
        self.output = output
        self.windows_factory, self.worker_factory = windows_factory, worker_factory
        self.guard_factory, self.keys_factory = guard_factory, keys_factory
        self.clock, self.stop_wait = clock, stop_wait
        self.windows = None
        self.worker = None
        self.target = None
        self.run_id = None
        self.guard = self.keys = None
        self.input_guard = False
        self.draw_border = False
        self.manual_paused = False
        self.ready = False
        self.stopping = False
        self.state = None
        self.terminated = False
        self.cleanup_failed = False
        self.last_ping = self.clock()
        self.seq = 0
        self.seen = {}
        self.used_runs = set()

    def hello(self):
        self.output({"v": VERSION, "type": "hello"})

    def _reply(self, request_id, result):
        self.output({"v": VERSION, "type": "reply", "id": request_id,
                     "ok": True, "result": result})

    def reject(self, code="bad-request", request_id="invalid"):
        self.output({"v": VERSION, "type": "reply", "id": request_id,
                     "ok": False, "error": {"code": code, "message": ERRORS[code]}})

    def _status(self, state, message):
        if self.run_id is not None and state != self.state:
            self.state = state
            self.output({"v": VERSION, "type": "status", "runId": self.run_id,
                         "state": state, "message": message})

    def _windows(self):
        if self.windows is None:
            self.windows = self.windows_factory()
        return self.windows

    @staticmethod
    def _is_target(target):
        return (PureWindowsPath(str(getattr(target, "executable", ""))).name.casefold() == "vrchat.exe"
                and _integer(getattr(target, "hwnd", None))
                and _integer(getattr(target, "pid", None), 2**32 - 1))

    def _target(self, hwnd, pid):
        windows = self._windows()
        target = windows.inspect(hwnd)
        if (target is None or not self._is_target(target)
                or target.hwnd != hwnd or target.pid != pid):
            raise ProtocolError("target-unavailable")
        try:
            target = windows.validate(target)
        except Exception:
            raise ProtocolError("target-unavailable") from None
        if (not self._is_target(target) or target.hwnd != hwnd or target.pid != pid
                or target.minimized or target.width <= 0 or target.height <= 0):
            raise ProtocolError("target-unavailable")
        return target

    def _list(self):
        try:
            targets = self._windows().list_targets()
            result = []
            for target in targets:
                if not self._is_target(target):
                    continue
                title = str(target.title)[:MAX_TITLE_CHARS]
                title = "".join(ch for ch in title if ord(ch) >= 32 and not 0xD800 <= ord(ch) <= 0xDFFF)
                result.append({"hwnd": target.hwnd, "pid": target.pid, "title": title,
                               "width": max(0, min(int(target.width), 100000)),
                               "height": max(0, min(int(target.height), 100000)),
                               "minimized": bool(target.minimized)})
                if len(result) == MAX_WINDOWS:
                    break
            return {"windows": result}
        except Exception:
            raise ProtocolError("target-unavailable") from None

    def _disable_keys(self):
        if self.keys is not None:
            self.keys.set_enabled(False)
        self.keys = self.guard = None

    def _cleanup(self):
        """True only when the worker thread has actually exited."""
        self.stopping = True
        try:
            self._disable_keys()
        except Exception:
            self.keys = self.guard = None
        if self.worker is None:
            self.stopping = False
            return True
        worker = self.worker
        try:
            worker.stop()  # Existing worker requests no more frame copies immediately.
            if worker.thread.is_alive():
                worker.thread.join(self.stop_wait)
            if worker.thread.is_alive():
                self.cleanup_failed = True
                return False
        except Exception:
            self.cleanup_failed = True
            return False
        try:
            with worker.lock:
                worker.report = None
        except Exception:
            pass
        self.worker = self.target = None
        self.ready = False
        self.manual_paused = False
        self.seen.clear()
        self.stopping = False
        return True

    def _fail(self, code):
        self._status("error", ERRORS[code])
        if not self._cleanup():
            self.cleanup_failed = True
        # Do not overwrite an error with an apparent clean/stopped success.

    def _start(self, packet):
        run_id = packet["runId"]
        if self.worker is not None:
            if (not self.stopping and self.run_id == run_id and self.target is not None
                    and self.target.hwnd == packet["hwnd"] and self.target.pid == packet["pid"]
                    and self.input_guard == packet["inputGuard"]
                    and self.draw_border == packet["drawBorder"]):
                return {"state": self.state or "starting"}
            raise ProtocolError("already-running")
        if run_id in self.used_runs:
            raise ProtocolError("run-id-reused")
        if len(self.used_runs) >= MAX_RUNS:
            raise ProtocolError("restart-required")
        try:
            target = self._target(packet["hwnd"], packet["pid"])
        except ProtocolError:
            raise
        except Exception:
            raise ProtocolError("target-unavailable") from None
        self.run_id, self.target = run_id, target
        self.used_runs.add(run_id)
        self.seq = 0
        self.seen.clear()
        self.ready = self.manual_paused = self.stopping = False
        self.state = None
        self.input_guard = packet["inputGuard"]
        self.draw_border = packet["drawBorder"]
        self._status("starting", "正在启动本地识别。")
        try:
            if self.input_guard:
                self.guard = self.guard_factory()
                self.keys = self.keys_factory(target.hwnd)
            self.worker = self.worker_factory(self._windows(), target, draw_border=self.draw_border)
            self.worker.start()
            if self.worker.failure or not self.worker.thread.is_alive():
                raise RuntimeError()
        except Exception:
            self._fail("start-failed")
            raise ProtocolError("start-failed") from None
        return {"state": "starting"}

    def _scope(self, packet, *, allow_stopped=False):
        if self.run_id != packet["runId"]:
            raise ProtocolError("run-mismatch")
        if self.worker is None and not allow_stopped:
            raise ProtocolError("not-running")
        if self.stopping and packet["type"] != "stop":
            raise ProtocolError("stop-timeout")

    def _apply_pause(self):
        paused = self.manual_paused or (self.guard is not None and self.guard.state.blocks_ocr)
        self.worker.set_paused(bool(paused))
        if paused:
            self._status("paused", "识别已暂停；请关闭游戏聊天输入框后再继续。")
        elif self.ready:
            self._status("running", "本地识别运行中；候选仍需人工确认。")
        else:
            self._status("starting", "正在启动本地识别。")
        return bool(paused)

    def handle(self, raw):
        try:
            packet = parse_command(raw)
        except ProtocolError as error:
            self.reject(error.code, error.request_id)
            return
        request_id = packet["id"]
        if self.terminated:
            self.reject("bridge-closed", request_id)
            return
        try:
            kind = packet["type"]
            if kind == "ping":
                self.last_ping = self.clock()
                result = {}
            elif kind == "list":
                result = self._list()
            elif kind == "start":
                result = self._start(packet)
            else:
                self._scope(packet, allow_stopped=kind == "stop")
                if kind == "stop":
                    if not self._cleanup():
                        self._status("error", ERRORS["stop-timeout"])
                        raise ProtocolError("stop-timeout")
                    self._status("stopped", "识别已停止并清理。")
                    result = {"state": "stopped"}
                elif kind == "pause":
                    self.manual_paused = True
                    self._apply_pause()
                    result = {"state": "paused"}
                elif kind == "resume":
                    self.manual_paused = False
                    if self.guard is not None:
                        self.guard.manual_resume()
                    self._apply_pause()
                    result = {"state": self.state}
                else:  # remember
                    try:
                        self.worker.own_texts.put_nowait(packet["text"])
                    except queue.Full:
                        raise ProtocolError("remember-full") from None
                    result = {"queued": True}
            self._reply(request_id, result)
        except ProtocolError as error:
            self.reject(error.code, request_id)
        except (BrokenPipeError, ConnectionError):
            raise
        except Exception:
            self.reject("internal", request_id)

    def _ready(self, report):
        if report is not None:
            return True
        with self.worker.lock:
            capture = self.worker.capture
            return capture is not None and getattr(capture, "control", None) is not None

    def _candidates(self, report):
        history = report.history
        if not isinstance(history, (tuple, list)) or len(history) > 100:
            raise ProtocolError("candidate-invalid")
        for event in history:
            track, revision = event.track_id, event.revision
            confidence = event.confidence
            if (not _integer(track) or not _integer(revision)
                    or not _text(event.text)
                    or type(confidence) not in (int, float) or not math.isfinite(confidence)
                    or not 0 <= confidence <= 1 or type(event.self_echo) is not bool):
                raise ProtocolError("candidate-invalid")
            if revision <= self.seen.get(track, 0):
                continue
            if (track not in self.seen and len(self.seen) >= MAX_TRACKS) or self.seq >= MAX_EVENTS:
                raise ProtocolError("capacity")
            self.seen[track] = revision
            self.seq += 1
            self.output({"v": VERSION, "type": "candidate", "runId": self.run_id,
                         "seq": self.seq, "trackId": track, "revision": revision,
                         "text": event.text, "confidence": confidence,
                         "selfEcho": event.self_echo})

    def tick(self):
        if self.terminated:
            return
        if self.clock() - self.last_ping >= WATCHDOG_SECONDS:
            self.close("watchdog")
            return
        if self.worker is None or self.stopping:
            return
        try:
            if self.worker.failure or not self.worker.thread.is_alive():
                self._fail("worker-failed")
                return
            try:
                self._windows().validate(self.target)
            except Exception:
                self._fail("target-unavailable")
                return
            if self.input_guard:
                try:
                    foreground, keys = self.keys.sample()
                    self.guard.update(foreground, **keys)
                except Exception:
                    self._fail("guard-failed")
                    return
            report = self.worker.latest()
            self.ready = self.ready or self._ready(report)
            if self._apply_pause():
                return
            if report is not None:
                self._candidates(report)
        except ProtocolError as error:
            self._fail(error.code)
        except (BrokenPipeError, ConnectionError):
            raise
        except Exception:
            self._fail("worker-failed")

    def close(self, reason="eof", *, emit=True):
        self.terminated = True
        if emit:
            cleaned = self._cleanup()
            if cleaned:
                self._status("stopped", "宿主连接结束或心跳超时，识别已清理。")
            else:
                self._status("error", ERRORS["stop-timeout"])
        else:
            self._cleanup()


_EOF = object()
_TOO_LARGE = object()
_READ_FAILED = object()


class CommandReader:
    """One daemon reader, bounded queue and bounded physical line allocations."""
    def __init__(self, stream):
        self.stream = stream
        self.queue = queue.Queue(maxsize=MAX_PENDING_COMMANDS)
        self.cancel = threading.Event()
        self.thread = threading.Thread(target=self._read, name="ocr-bridge-stdin", daemon=True)

    def start(self):
        self.thread.start()

    def _put(self, item):
        while not self.cancel.is_set():
            try:
                self.queue.put(item, timeout=.1)
                return True
            except queue.Full:
                pass
        return False

    def _read(self):
        try:
            while not self.cancel.is_set():
                line = self.stream.readline(MAX_LINE_BYTES + 1)
                if not line:
                    self._put(_EOF)
                    return
                if len(line) > MAX_LINE_BYTES:
                    if not self._put(_TOO_LARGE):
                        return
                    # Drain the remainder without retaining it, preserving the next
                    # line's boundary. EOF here still terminates the bridge cleanly.
                    while line and not line.endswith(b"\n") and not self.cancel.is_set():
                        line = self.stream.readline(MAX_LINE_BYTES + 1)
                    if not line:
                        self._put(_EOF)
                        return
                elif not self._put(line):
                    return
        except Exception:
            self._put(_READ_FAILED)

    def stop(self):
        self.cancel.set()
        # A blocking OS pipe read cannot be forcibly canceled here. The thread is
        # daemonized; EOF exits naturally and a stopped process cannot be held up.


def serve(stream, output, *, bridge_factory=Bridge, reader_factory=CommandReader, **kwargs):
    bridge = bridge_factory(output, **kwargs)
    reader = reader_factory(stream)
    try:
        bridge.hello()
        reader.start()
        while not bridge.terminated:
            check_output = getattr(output, "check", None)
            if callable(check_output):
                check_output()
            bridge.tick()
            if bridge.terminated:
                break
            try:
                item = reader.queue.get(timeout=.05)
            except queue.Empty:
                continue
            if item is _EOF or item is _READ_FAILED:
                bridge.close("eof")
                break
            if item is _TOO_LARGE:
                bridge.reject("line-too-large")
            else:
                bridge.handle(item)
        return 2 if bridge.cleanup_failed else 0
    except (BrokenPipeError, ConnectionError):
        bridge.close("output-closed", emit=False)
        return 0
    finally:
        reader.stop()
        if not bridge.terminated:
            bridge.close("exit", emit=False)
        if reader.thread.ident is not None:
            reader.thread.join(.1)


def _isolated_protocol_writer():
    """Reserve the real stdout pipe, then silence Python AND native diagnostics."""
    protocol_fd = os.dup(sys.stdout.fileno())
    sink = os.fdopen(protocol_fd, "wb", buffering=0)
    null_fd = os.open(os.devnull, os.O_WRONLY)
    try:
        os.dup2(null_fd, sys.stdout.fileno())
        os.dup2(null_fd, sys.stderr.fileno())
    finally:
        os.close(null_fd)
    return JsonWriter(sink)


def main():
    output = None
    try:
        output = QueuedOutput(_isolated_protocol_writer())
        return serve(sys.stdin.buffer, output)
    except KeyboardInterrupt:
        return 130
    except Exception:
        # Neither untrusted text nor native exception/path data goes to stderr.
        return 1
    finally:
        if output is not None:
            try:
                output.close()
            except Exception:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
