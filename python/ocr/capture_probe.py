"""Opt-in VRChat-only WGC capture probe; no OCR, network, audio or OSC.

The preview is memory-only. Only the explicit snapshot command writes a frame.
Native capture and image dependencies are imported lazily, after target validation.
"""
from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
from dataclasses import asdict, dataclass
import json
import os
from pathlib import Path, PureWindowsPath
import queue
import sys
import threading
import time

ROOT = Path(__file__).resolve().parents[2]
CAPTURE_DEPS = Path(os.environ.get("DSH_VRC_CAPTURE_DEPS", str(ROOT / ".preview" / "capture-deps")))
DEFAULT_TIMEOUT = 10.0
MAX_PIXELS = 40_000_000


class ProbeError(RuntimeError):
    pass


@dataclass(frozen=True)
class Target:
    hwnd: int
    pid: int
    title: str
    executable: str
    width: int
    height: int
    minimized: bool

    @property
    def label(self) -> str:
        state = " [最小化]" if self.minimized else ""
        return f"{self.title} · PID {self.pid} · {self.width}×{self.height}{state}"


def is_vrchat(executable: str) -> bool:
    return PureWindowsPath(executable).name.casefold() == "vrchat.exe"


def parse_hwnd(value: str) -> int:
    try:
        number = int(value, 16 if value.lower().startswith("0x") else 10)
        if number <= 0:
            raise ValueError()
        return number
    except ValueError:
        raise argparse.ArgumentTypeError("HWND 必须是正整数或 0x 开头的十六进制数。") from None


class Windows:
    """Enumerate windows via read-only process metadata, never process memory."""

    def __init__(self):
        if sys.platform != "win32":
            raise ProbeError("本工具只支持 Windows 10 1903+ / Windows 11。")
        self.user = ctypes.WinDLL("user32", use_last_error=True)
        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        self.callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        self.user.EnumWindows.argtypes = [self.callback_type, wintypes.LPARAM]
        self.user.EnumWindows.restype = wintypes.BOOL
        for name in ("IsWindow", "IsWindowVisible", "IsIconic"):
            fn = getattr(self.user, name)
            fn.argtypes = [wintypes.HWND]
            fn.restype = wintypes.BOOL
        self.user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        self.user.GetWindowThreadProcessId.restype = wintypes.DWORD
        self.user.GetWindowTextLengthW.argtypes = [wintypes.HWND]
        self.user.GetWindowTextLengthW.restype = ctypes.c_int
        self.user.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        self.user.GetWindowTextW.restype = ctypes.c_int
        self.user.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
        self.user.GetClientRect.restype = wintypes.BOOL
        self.kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        self.kernel.OpenProcess.restype = wintypes.HANDLE
        self.kernel.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
        self.kernel.QueryFullProcessImageNameW.restype = wintypes.BOOL
        self.kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        self.kernel.CloseHandle.restype = wintypes.BOOL
        try:
            self.user.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
            self.user.SetProcessDpiAwarenessContext.restype = wintypes.BOOL
            self.user.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))  # PER_MONITOR_AWARE_V2
        except AttributeError:
            pass

    def inspect(self, hwnd: int) -> Target | None:
        if not self.user.IsWindow(hwnd) or not self.user.IsWindowVisible(hwnd):
            return None
        pid = wintypes.DWORD()
        if not self.user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid)):
            return None
        process = self.kernel.OpenProcess(0x1000, False, pid.value)  # QUERY_LIMITED_INFORMATION only
        if not process:
            return None
        try:
            size = wintypes.DWORD(32768)
            executable = ctypes.create_unicode_buffer(size.value)
            if not self.kernel.QueryFullProcessImageNameW(process, 0, executable, ctypes.byref(size)):
                return None
            if not is_vrchat(executable.value):
                return None
        finally:
            self.kernel.CloseHandle(process)
        length = min(self.user.GetWindowTextLengthW(hwnd), 4095)
        title = ctypes.create_unicode_buffer(length + 1)
        self.user.GetWindowTextW(hwnd, title, len(title))
        rect = wintypes.RECT()
        if not self.user.GetClientRect(hwnd, ctypes.byref(rect)):
            return None
        return Target(hwnd, pid.value, title.value or "VRChat", "VRChat.exe",
                      max(0, rect.right - rect.left), max(0, rect.bottom - rect.top),
                      bool(self.user.IsIconic(hwnd)))

    def list_targets(self) -> list[Target]:
        targets = []

        @self.callback_type
        def visit(hwnd, _):
            item = self.inspect(int(hwnd))
            if item is not None:
                targets.append(item)
            return True

        if not self.user.EnumWindows(visit, 0):
            raise ProbeError(f"无法枚举窗口，Windows 错误 {ctypes.get_last_error()}。")
        return sorted(targets, key=lambda item: (item.minimized, -(item.width * item.height), item.hwnd))

    def validate(self, expected: Target) -> Target:
        current = self.inspect(expected.hwnd)
        if current is None or current.pid != expected.pid:
            raise ProbeError("所选 VRChat 窗口已关闭或身份改变，请重新选择；不会改采其他窗口。")
        if current.minimized:
            raise ProbeError("VRChat 窗口已最小化。请展开窗口，再重新开始采集。")
        if current.width <= 0 or current.height <= 0:
            raise ProbeError("所选 VRChat 窗口没有有效画面尺寸。")
        return current


def capture_dependencies():
    if CAPTURE_DEPS.is_dir():
        sys.path.insert(0, str(CAPTURE_DEPS))
    try:
        from windows_capture import WindowsCapture
        from PIL import Image
    except ImportError as error:
        raise ProbeError("缺少本地采集依赖，请在插件设置中初始化 OCR 环境；不会自动下载或安装。") from error
    import inspect
    if "window_hwnd" not in inspect.signature(WindowsCapture).parameters:
        raise ProbeError("采集库版本不支持 HWND 绑定，拒绝退回标题匹配或整屏采集。")
    return WindowsCapture, Image


def capture_options(hwnd: int, draw_border: bool = False) -> dict:
    # Never allow the library's default monitor selection to become a fallback.
    if hwnd <= 0:
        raise ProbeError("必须明确选择 VRChat 窗口。")
    if type(draw_border) is not bool:
        raise ProbeError("捕获边框选项必须是布尔值。")
    # Unsupported borderless capture must fail, never silently retry with a border.
    return dict(window_hwnd=hwnd, window_name=None, monitor_index=None,
                cursor_capture=False, draw_border=draw_border, secondary_window=False,
                minimum_update_interval=None, dirty_region=None)


class Capture:
    def __init__(self, windows: Windows, target: Target, capture_class, image_class, interval=0.5,
                 stop_signal=None, pause_signal=None, *, draw_border=False):
        self.windows, self.target = windows, target
        self.capture_class, self.image_class = capture_class, image_class
        self.interval = interval
        self.draw_border = draw_border
        self.stop_signal, self.pause_signal = stop_signal, pause_signal
        self.frames = queue.Queue(maxsize=1)
        self.failure = None
        self.closed = threading.Event()
        self.last_frame_at = None
        self.last_processed = float("-inf")
        self.control = None
        self.backend = None

    def start(self):
        self.windows.validate(self.target)
        backend = self.capture_class(**capture_options(self.target.hwnd, self.draw_border))
        self.backend = backend  # Retain callback owners until capture has stopped.

        @backend.event
        def on_frame_arrived(frame, control):
            if self.closed.is_set() or (self.stop_signal is not None and self.stop_signal.is_set()):
                self.closed.set()
                control.stop()
                return
            if self.pause_signal is not None and self.pause_signal.is_set():
                return
            now = time.monotonic()
            if now - self.last_processed < self.interval:
                return
            self.last_processed = now
            try:
                self.windows.validate(self.target)
                width, height = int(frame.width), int(frame.height)
                if width <= 0 or height <= 0 or width * height > MAX_PIXELS:
                    raise ProbeError("捕获帧尺寸无效或过大，已停止。")
                # Native frames may be zero-copy: detach before the callback returns.
                rgb = frame.frame_buffer[:, :, :3][:, :, ::-1].copy()
                image = self.image_class.fromarray(rgb, "RGB")
                self.last_frame_at = now
                try:
                    self.frames.get_nowait()
                except queue.Empty:
                    pass
                self.frames.put_nowait((image, now))
            except Exception as error:
                self.failure = str(error)
                self.closed.set()
                control.stop()

        @backend.event
        def on_closed():
            self.closed.set()

        self.control = backend.start_free_threaded()

    def take_latest(self):
        try:
            return self.frames.get_nowait()
        except queue.Empty:
            return None

    def request_stop(self):
        """Nonblocking: reject more copies; next native callback requests shutdown."""
        self.closed.set()

    def stop(self):
        self.request_stop()
        if self.control is not None:
            # Keep the control reachable if native shutdown raises, so callers can retry.
            self.control.stop()
            self.control = None
        # Native shutdown has finished: release the last full-size frame and callbacks.
        backend, self.backend = self.backend, None
        if backend is not None:
            backend.frame_handler = None
            backend.closed_handler = None
        while True:
            try:
                self.frames.get_nowait()
            except queue.Empty:
                break


def pick_target(windows: Windows, hwnd: int | None) -> Target:
    targets = windows.list_targets()
    if hwnd is not None:
        target = next((item for item in targets if item.hwnd == hwnd), None)
        if target is None:
            raise ProbeError("指定 HWND 不是可访问的 VRChat 窗口；拒绝采集。")
        return windows.validate(target)
    if len(targets) != 1:
        raise ProbeError("未找到唯一的 VRChat 窗口。请先运行 list，然后用 --hwnd 明确选择。")
    return windows.validate(targets[0])


def snapshot(windows: Windows, args):
    target = pick_target(windows, args.hwnd)
    output = args.out.resolve()
    if output.suffix.casefold() != ".png":
        raise ProbeError("快照输出必须是 .png 文件。")
    if output.exists():
        raise ProbeError("输出文件已存在；为避免覆盖，换一个文件名。")
    capture_class, image_class = capture_dependencies()
    session = Capture(windows, target, capture_class, image_class)
    try:
        session.start()
        deadline = time.monotonic() + args.timeout
        image = None
        while time.monotonic() < deadline:
            if session.failure:
                raise ProbeError(session.failure)
            latest = session.take_latest()
            if latest:
                image, _ = latest
                break
            if session.closed.is_set():
                raise ProbeError("窗口采集已结束，尚未得到有效帧。")
            time.sleep(0.05)
        if image is None:
            raise ProbeError("等待捕获帧超时；没有改采桌面，也没有保存旧帧。")
    finally:
        session.stop()
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("xb") as stream:
        image.save(stream, format="PNG")
    print(json.dumps(dict(path=str(output), width=image.width, height=image.height,
                          target=asdict(target), transport="WGC/HWND"), ensure_ascii=False))


def probe(windows: Windows, args):
    """Bounded memory-only native check; emit dimensions/count, not image content."""
    target = pick_target(windows, args.hwnd)
    capture_class, image_class = capture_dependencies()
    session = Capture(windows, target, capture_class, image_class)
    frames = 0
    dimensions = set()
    try:
        session.start()
        deadline = time.monotonic() + args.seconds
        while time.monotonic() < deadline:
            if session.failure:
                raise ProbeError(session.failure)
            windows.validate(target)
            latest = session.take_latest()
            if latest:
                image, _ = latest
                frames += 1
                dimensions.add((image.width, image.height))
            if session.closed.is_set():
                raise ProbeError("捕获目标提前关闭。")
            time.sleep(0.1)
        if not frames:
            raise ProbeError("未获得捕获帧；没有改采桌面。")
    finally:
        session.stop()
    print(json.dumps(dict(target=asdict(target), frames=frames,
                          dimensions=sorted(dimensions), transport="WGC/HWND",
                          saved_images=0, uploaded_images=0), ensure_ascii=False))


def preview(windows: Windows):
    import tkinter as tk
    from tkinter import ttk

    root = tk.Tk()
    root.title("VRChat 窗口采集验证 · 本地预览")
    root.geometry("1000x720")
    root.minsize(640, 450)
    status = tk.StringVar(value="只采集 VRChat.exe。选择窗口并点击开始；默认不保存截图。")
    choices = []
    session = None
    photo = None
    source_image = None
    last_display_size = None
    modules = None
    started_at = None
    last_validation = 0.0
    toolbar = ttk.Frame(root, padding=10)
    toolbar.pack(fill="x")
    selection = ttk.Combobox(toolbar, state="readonly", width=65)
    selection.pack(side="left", fill="x", expand=True)
    canvas = tk.Canvas(root, background="#15171b", highlightthickness=0)
    canvas.pack(fill="both", expand=True, padx=10, pady=8)
    ttk.Label(root, textvariable=status, wraplength=950, padding=10).pack(fill="x")

    def clear_image():
        nonlocal photo, source_image, last_display_size
        source_image = photo = last_display_size = None
        canvas.delete("all")

    def stop(message="已停止。预览没有保存到磁盘。"):
        nonlocal session
        previous, session = session, None
        try:
            if previous is not None:
                previous.stop()
        except Exception as error:
            message = f"停止采集时发生错误：{error}"
        clear_image()
        start_button.configure(state="normal")
        refresh_button.configure(state="normal")
        selection.configure(state="readonly")
        status.set(message)

    def refresh():
        nonlocal choices
        try:
            choices = windows.list_targets()
            selection["values"] = [item.label for item in choices]
            if choices:
                selection.current(0)
                status.set("已发现 VRChat。确认选择后点击开始；此时尚未采集。")
            else:
                selection.set("")
                status.set("未发现 VRChat 窗口。请打开桌面模式并展开窗口，然后点击刷新。")
        except Exception as error:
            status.set(f"窗口枚举失败：{error}")

    def start():
        nonlocal session, modules, started_at, last_validation
        index = selection.current()
        if index < 0 or index >= len(choices):
            status.set("请先选择 VRChat 窗口。")
            return
        try:
            target = windows.validate(choices[index])
            if modules is None:
                capture_class, image_class = capture_dependencies()
                from PIL import ImageTk
                modules = capture_class, image_class, ImageTk
            session = Capture(windows, target, modules[0], modules[1])
            session.start()
            started_at = time.monotonic()
            last_validation = 0.0
            selection.configure(state="disabled")
            start_button.configure(state="disabled")
            refresh_button.configure(state="disabled")
            status.set("正在等待 VRChat 捕获帧……不采集声音，不调用模型，不发送 OSC。")
        except Exception as error:
            stop(f"无法开始采集：{error}")

    def paint():
        nonlocal photo, last_display_size
        if source_image is None or modules is None:
            return
        available = max(1, canvas.winfo_width()), max(1, canvas.winfo_height())
        scale = min(available[0] / source_image.width, available[1] / source_image.height, 1.0)
        size = max(1, int(source_image.width * scale)), max(1, int(source_image.height * scale))
        image = source_image.resize(size, modules[1].Resampling.BILINEAR)
        photo = modules[2].PhotoImage(image)
        canvas.delete("all")
        canvas.create_image(available[0] // 2, available[1] // 2, image=photo)
        last_display_size = available

    def tick():
        nonlocal source_image, last_validation
        try:
            if session is not None:
                now = time.monotonic()
                if session.failure:
                    stop(f"已停止：{session.failure}")
                elif session.closed.is_set():
                    stop("捕获目标已关闭，采集已停止。请重新选择窗口。")
                else:
                    if now - last_validation >= 0.5:
                        windows.validate(session.target)
                        last_validation = now
                    latest = session.take_latest()
                    if latest:
                        source_image, captured_at = latest
                        paint()
                        status.set(f"仅 VRChat 窗口 · {source_image.width}×{source_image.height} · PID {session.target.pid} · 本地内存预览 · 不保存、不上传")
                    reference = session.last_frame_at if session.last_frame_at is not None else started_at
                    if reference is not None and now - reference > DEFAULT_TIMEOUT:
                        stop("连续 10 秒未获得新捕获帧，已清除旧预览并停止。请检查窗口状态后重试。")
                    elif source_image is not None and last_display_size != (canvas.winfo_width(), canvas.winfo_height()):
                        paint()
        except Exception as error:
            stop(f"采集已停止：{error}")
        root.after(100, tick)

    refresh_button = ttk.Button(toolbar, text="刷新", command=refresh)
    refresh_button.pack(side="left", padx=5)
    start_button = ttk.Button(toolbar, text="开始", command=start)
    start_button.pack(side="left", padx=5)
    ttk.Button(toolbar, text="停止", command=stop).pack(side="left", padx=5)

    def close():
        root.quit()

    root.protocol("WM_DELETE_WINDOW", close)
    refresh()
    root.after(100, tick)
    try:
        root.mainloop()
    finally:
        # Also drain native capture on Ctrl+C or an unexpected GUI exception.
        stop()
        try:
            root.destroy()
        except tk.TclError:
            pass


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    listing = commands.add_parser("list", help="只枚举 VRChat 窗口，不采集")
    listing.add_argument("--json", action="store_true")
    commands.add_parser("preview", help="用户点击开始后才显示内存预览，不保存")
    check = commands.add_parser("probe", help="限时验证 WGC 帧，仅报告尺寸和帧数，不保存图像")
    check.add_argument("--hwnd", type=parse_hwnd)
    check.add_argument("--seconds", type=float, default=3.0)
    snap = commands.add_parser("snapshot", help="明确保存一张 VRChat 窗口 PNG")
    snap.add_argument("--hwnd", type=parse_hwnd)
    snap.add_argument("--out", type=Path, required=True)
    snap.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT)
    args = parser.parse_args(argv)
    try:
        if args.command == "snapshot" and not 0 < args.timeout <= 30:
            raise ProbeError("超时必须大于 0 且不超过 30 秒。")
        if args.command == "probe" and not 0 < args.seconds <= 30:
            raise ProbeError("验证时长必须大于 0 且不超过 30 秒。")
        windows = Windows()
        if args.command == "list":
            items = windows.list_targets()
            if args.json:
                print(json.dumps([asdict(item) for item in items], ensure_ascii=False))
            elif not items:
                print("未发现可访问的 VRChat 窗口。未采集任何画面。")
            else:
                for item in items:
                    print(f"0x{item.hwnd:x}\t{item.label}")
        elif args.command == "snapshot":
            snapshot(windows, args)
        elif args.command == "probe":
            probe(windows, args)
        else:
            preview(windows)
        return 0
    except KeyboardInterrupt:
        return 130
    except Exception as error:
        print(f"采集验证失败：{error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
