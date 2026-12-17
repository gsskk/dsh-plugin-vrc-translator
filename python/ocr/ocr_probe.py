"""Local-only experimental dynamic panel OCR. No LLM, OSC or image uploads.

The detector proposes panels by appearance, NOT by player/message identity.
Preview is memory-only; no screenshot, transcript or video is saved by this tool.
"""
from __future__ import annotations

import argparse
from collections import OrderedDict
from dataclasses import dataclass
import json
import queue
import sys
import threading
import time

from bubble_detector import BubbleDetector, image_modules
from capture_probe import Capture, Windows, capture_dependencies, parse_hwnd, pick_target
from local_ocr import LocalOCR, TextResult, verify_models
from input_guard import InputGuard, WindowsControlKeys
from visual_exclusions import VisualExclusions
from message_tracker import MessageTracker, Observation, TrackerConfig, normalize_text


@dataclass(frozen=True)
class ReadCandidate:
    box: tuple
    appearance_score: float
    result: TextResult
    ignored: bool = False


@dataclass(frozen=True)
class IgnoreRequest:
    text: str
    crop: object | None = None


class ProcessingInterrupted(Exception):
    """Cooperative boundary only; does not claim to preempt native inference."""


@dataclass(frozen=True)
class Report:
    image: object
    candidates: tuple
    history: tuple
    processed: int
    ocr_calls: int
    cache_hits: int
    active_tracks: int
    event_count: int
    revision_count: int
    self_echo_count: int
    ignored_text_count: int
    elapsed_ms: float
    finished_at: float
    current_boxes: tuple = ()
    visual_exclusion_count: int = 0


class Processor:
    """Serial processing; latest capture only, bounded crops/cache/event history."""

    def __init__(self, detector=None, engine=None):
        self.detector = detector if detector is not None else BubbleDetector(max_candidates=6)
        self.engine = engine if engine is not None else LocalOCR()
        self.tracker = MessageTracker(TrackerConfig(min_confidence=0.75, max_observation_gap=2.5, track_ttl=5.0))
        self.history = OrderedDict()
        self.ignored_texts = OrderedDict()
        self.visual_exclusions = VisualExclusions()
        self.processed = self.event_count = self.revision_count = self.self_echo_count = 0

    def ignore_text(self, text):
        if not isinstance(text, str) or not text.strip() or len(text) > 4000:
            raise ValueError("忽略内容必须为1至4000字符。")
        key = normalize_text(text)
        if len(key) > 4096:
            raise ValueError("规范化文本过长。")
        self.ignored_texts[key] = True
        self.ignored_texts.move_to_end(key)
        while len(self.ignored_texts) > 64:
            self.ignored_texts.popitem(last=False)
        self.history = OrderedDict((track, event) for track, event in self.history.items()
                                   if normalize_text(event.text) != key)

    def add_visual_exclusion(self, image):
        _, np = image_modules()
        return self.visual_exclusions.add(np.asarray(image.convert("RGB")), time.monotonic())

    def process(self, image, interrupted=lambda: False):
        _, np = image_modules()
        started = time.monotonic()
        if interrupted():
            raise ProcessingInterrupted()
        rgb = np.asarray(image.convert("RGB"))
        height, width = rgb.shape[:2]
        candidates, observations = [], []
        for candidate in self.detector.detect(rgb):
            if interrupted():
                raise ProcessingInterrupted()
            x1, y1, x2, y2 = candidate.box
            # Small inset avoids feeding the decorative border to OCR.
            inset = max(1, min(4, round((y2 - y1) * 0.04)))
            crop = rgb[y1 + inset:y2 - inset, x1 + inset:x2 - inset]
            if self.visual_exclusions.matches(crop, time.monotonic()):
                candidates.append(ReadCandidate(candidate.box, candidate.score, TextResult("", 0, 0, 0), True))
                continue
            result = self.engine.read(crop)
            if interrupted():
                raise ProcessingInterrupted()
            ignored = bool(result.text) and normalize_text(result.text) in self.ignored_texts
            candidates.append(ReadCandidate(candidate.box, candidate.score, result, ignored))
            if result.text and result.confidence >= 0.75 and not ignored:
                observations.append(Observation(candidate.normalized(width, height), result.text, min(1.0, result.confidence)))
        if interrupted():
            raise ProcessingInterrupted()
        now = time.monotonic()
        events = self.tracker.update(observations, now)
        for event in events:
            self.event_count += 1
            self.revision_count += event.kind == "revision"
            self.self_echo_count += event.self_echo
            # A revision updates its row instead of pretending it is another turn.
            self.history[event.track_id] = event
            self.history.move_to_end(event.track_id)
        while len(self.history) > 100:
            self.history.popitem(last=False)
        self.processed += 1
        return Report(image, tuple(candidates), tuple(self.history.values()), self.processed,
                      self.engine.calls, self.engine.cache_hits, self.tracker.active_track_count,
                      self.event_count, self.revision_count, self.self_echo_count, len(self.ignored_texts),
                      round((now - started) * 1000, 2), now, self.tracker.current_boxes, self.visual_exclusions.count)

    def remember_self(self, text):
        return self.tracker.remember_self(text, time.monotonic())

    def close(self):
        self.history.clear()
        self.ignored_texts.clear()
        self.visual_exclusions.clear()
        self.engine.close()


class Worker:
    def __init__(self, windows, target, *, draw_border=False):
        self.windows, self.target = windows, target
        self.draw_border = draw_border
        self.cancel = threading.Event()
        self.paused = threading.Event()
        self.lock = threading.Lock()
        self.capture = None
        self.report = None
        self.failure = None
        self.note = "正在初始化本地 OCR……"
        self.own_texts = queue.Queue(maxsize=8)
        self.ignore_texts = queue.Queue(maxsize=8)
        self.thread = threading.Thread(target=self.run, name="local-vrc-ocr", daemon=True)

    def start(self):
        self.thread.start()

    def stop(self):
        self.cancel.set()
        with self.lock:
            if self.capture is not None:
                self.capture.request_stop()

    def set_paused(self, value):
        if value:
            self.paused.set()
            with self.lock:
                self.report = None
        else:
            self.paused.clear()

    def interrupted(self):
        return self.cancel.is_set() or self.paused.is_set()

    def latest(self):
        with self.lock:
            return self.report

    def run(self):
        processor = capture = None
        try:
            self.windows.validate(self.target)
            # Import OCR/image stack before the capture helper's isolated path.
            processor = Processor()
            processor.engine.warmup()  # Generated text only, not a game image.
            if self.cancel.is_set():
                return
            capture_class, image_class = capture_dependencies()
            capture = Capture(self.windows, self.target, capture_class, image_class, interval=0.5,
                              stop_signal=self.cancel, pause_signal=self.paused,
                              draw_border=self.draw_border)
            with self.lock:
                self.capture = capture
            if self.cancel.is_set():
                return
            capture.start()
            self.note = "本地识别中；场景文字误报尚未解决。所有框需人工判断，不自动翻译。"
            started = time.monotonic()
            was_paused = False
            while not self.cancel.is_set():
                self.windows.validate(self.target)
                if capture.failure:
                    raise RuntimeError(capture.failure)
                if capture.closed.is_set():
                    if self.cancel.is_set():
                        break
                    raise RuntimeError("VRChat 捕获目标已关闭。")
                if self.paused.is_set():
                    capture.take_latest()  # Drop pending imagery; never resume with a queued draft.
                    was_paused = True
                    self.cancel.wait(0.05)
                    continue
                if was_paused:
                    capture.take_latest()
                    started = time.monotonic()
                    was_paused = False
                try:
                    ignored = self.ignore_texts.get_nowait()
                    processor.ignore_text(ignored.text)
                    accepted = ignored.crop is not None and processor.add_visual_exclusion(ignored.crop)
                    self.note = ("已添加本地视觉排除样本＋精确文字规则；部分裁剪／缩放可能匹配，样本5分钟过期。停止后清除。"
                                 if accepted else "只添加了精确文字规则：当前视觉样本不够清晰或已不在画面。裁剪变化时仍可能出现；不会扩大模糊文字过滤。")
                except queue.Empty:
                    pass
                try:
                    own_text = self.own_texts.get_nowait()
                    accepted = processor.remember_self(own_text)
                    self.note = "已临时登记长句用于内容回流提示，20秒过期；不代表识别出自己。" if accepted else "未登记：短句不能仅凭相同内容判定为自己。"
                except queue.Empty:
                    pass
                latest = capture.take_latest()
                if latest is not None:
                    image, captured_at = latest
                    if time.monotonic() - captured_at <= 3.0:
                        try:
                            report = processor.process(image, interrupted=self.interrupted)
                        except ProcessingInterrupted:
                            continue
                        if not self.interrupted():
                            with self.lock:
                                if not self.interrupted():
                                    self.report = report
                reference = max(capture.last_frame_at or started, started)
                if time.monotonic() - reference > 10:
                    raise RuntimeError("连续10秒没有新捕获帧，已停止；不会重用旧画面。")
                self.cancel.wait(0.05)
        except Exception as error:
            self.failure = str(error)
        finally:
            if capture is not None:
                try:
                    capture.stop()
                except Exception as error:
                    self.failure = self.failure or str(error)
            with self.lock:
                self.capture = None
            if processor is not None:
                processor.close()
            for pending in (self.own_texts, self.ignore_texts):
                while True:
                    try:
                        pending.get_nowait()
                    except queue.Empty:
                        break


def current_crop(report, track_id):
    """Use the latest observed track box, never the old stable-event location."""
    box = dict(report.current_boxes).get(track_id)
    if box is None:
        return None
    width, height = report.image.size
    pixels = (round(box[0] * width), round(box[1] * height),
              round(box[2] * width), round(box[3] * height))
    x1, y1, x2, y2 = pixels
    if not (0 <= x1 < x2 <= width and 0 <= y1 < y2 <= height):
        return None
    inset = max(1, min(4, round((y2 - y1) * 0.04)))
    image = report.image.crop((x1 + inset, y1 + inset, x2 - inset, y2 - inset))
    image.thumbnail((640, 640))
    return image


def summary(report):
    return dict(processed_frames=report.processed, current_candidates=len(report.candidates),
                recognized_candidates=sum(bool(item.result.text) for item in report.candidates),
                stable_candidate_events=report.event_count, revisions=report.revision_count,
                possible_self_echoes=report.self_echo_count, active_visual_tracks=report.active_tracks,
                ignored_text_rules=report.ignored_text_count, visual_exclusion_samples=report.visual_exclusion_count,
                ocr_calls=report.ocr_calls, exact_crop_cache_hits=report.cache_hits,
                last_processing_ms=report.elapsed_ms, llm_calls=0, osc_sends=0,
                saved_images=0, uploaded_images=0, saved_transcripts=0,
                detector="experimental-appearance-not-trained-vrchat-classifier")


def probe(windows, args):
    target = pick_target(windows, args.hwnd)
    worker = Worker(windows, target)
    worker.start()
    try:
        deadline = time.monotonic() + args.seconds
        while time.monotonic() < deadline and worker.thread.is_alive():
            if worker.failure:
                raise RuntimeError(worker.failure)
            worker.cancel.wait(0.1)
    finally:
        worker.stop()
        worker.thread.join(10)
    if worker.thread.is_alive():
        raise RuntimeError("本地识别线程没有按时退出，请关闭本进程。")
    if worker.failure:
        raise RuntimeError(worker.failure)
    report = worker.latest()
    if report is None:
        raise RuntimeError("验证期间未处理到画面。没有退回整屏识别。")
    # Deliberately do not print game text or image data into the agent transcript.
    print(json.dumps(summary(report), ensure_ascii=False))
    with worker.lock:
        worker.report = None


def preview(windows):
    import tkinter as tk
    from tkinter import ttk
    image_modules()
    from PIL import Image, ImageDraw, ImageTk

    root = tk.Tk()
    root.title("VRChat 动态候选 OCR · 实验验证（仅本地）")
    root.geometry("1120x850")
    root.minsize(760, 600)
    state = tk.StringVar(value="先关闭 VRChat 聊天输入框，再点击开始。无需框选；可能误识别名牌、菜单或场景文字。")
    metrics = tk.StringVar(value="模型调用 0 · OSC 发送 0 · 不保存截图或文字")
    input_enabled = tk.BooleanVar(value=False)
    guard_status = tk.StringVar(value="输入保护未勾选，不读取控制键；也可随时手动暂停。")
    guard = InputGuard()
    key_reader = None
    manual_paused = False
    toolbar = ttk.Frame(root, padding=8)
    toolbar.pack(fill="x")
    selection = ttk.Combobox(toolbar, state="readonly", width=68)
    selection.pack(side="left", fill="x", expand=True)
    canvas = tk.Canvas(root, background="#16191e", highlightthickness=0, height=420)
    canvas.pack(fill="both", expand=True, padx=8, pady=6)
    ttk.Label(root, text="绿色：OCR分数达标的候选；橙色：文字不足或分数较低。均不代表已确认聊天。", padding=4).pack(fill="x")
    table = ttk.Treeview(root, columns=("track", "status", "text"), show="headings", height=7)
    table.heading("track", text="视觉轨迹／版本（非玩家）")
    table.heading("status", text="状态")
    table.heading("text", text="稳定候选（需人工判别，不自动翻译；修订更新同一行）")
    table.column("track", width=165, stretch=False)
    table.column("status", width=150, stretch=False)
    table.column("text", width=720)
    table.pack(fill="x", padx=8)
    filter_row = ttk.Frame(root, padding=5)
    filter_row.pack(fill="x")
    controls = ttk.Frame(root, padding=5)
    controls.pack(fill="x")
    ttk.Label(root, textvariable=guard_status, wraplength=1080, padding=4).pack(fill="x")
    own_row = ttk.Frame(root, padding=8)
    own_row.pack(fill="x")
    ttk.Label(own_row, text="可选：登记刚提交的自身长句，用于测试回流提示").pack(side="left")
    own_entry = ttk.Entry(own_row)
    own_entry.pack(side="left", fill="x", expand=True, padx=8)
    ttk.Label(root, textvariable=metrics, padding=4).pack(fill="x")
    ttk.Label(root, textvariable=state, wraplength=1080, padding=8).pack(fill="x")
    choices, worker = [], None
    photo = None
    last_report = None
    displayed_size = None

    def clear_display():
        nonlocal photo, last_report, displayed_size
        photo = last_report = displayed_size = None
        canvas.delete("all")
        children = table.get_children()
        if children:
            table.delete(*children)

    def refresh():
        nonlocal choices
        try:
            choices = windows.list_targets()
            selection["values"] = [target.label for target in choices]
            if choices:
                selection.current(0)
                state.set("已找到 VRChat。点击开始才采集；请准备可见的聊天气泡。")
            else:
                selection.set("")
                state.set("没有找到 VRChat；请打开桌面模式、展开窗口后刷新。")
        except Exception as error:
            state.set(str(error))

    def start():
        nonlocal worker, guard, key_reader, manual_paused
        index = selection.current()
        if worker is not None or index < 0 or index >= len(choices):
            return
        try:
            windows.validate(choices[index])
            clear_display()
            manual_paused = False
            guard = InputGuard(enabled=bool(input_enabled.get()))
            key_reader = WindowsControlKeys(choices[index].hwnd, enabled=bool(input_enabled.get()))
            guard_status.set(guard.state.message)
            worker = Worker(windows, choices[index])
            worker.start()
            selection.configure(state="disabled")
            start_button.configure(state="disabled")
            refresh_button.configure(state="disabled")
            state.set("初始化本地模型中……不联网、不调用翻译模型。")
        except Exception as error:
            worker = None
            state.set(str(error))

    def stop():
        if key_reader is not None:
            key_reader.set_enabled(False)
        if worker is not None:
            worker.stop()
            state.set("正在停止采集与本地识别；已请求停止复制帧，当前原生推理需等待返回。")
        clear_display()
        own_entry.delete(0, "end")

    def toggle_guard():
        enabled = bool(input_enabled.get())
        guard.set_enabled(enabled)
        if key_reader is not None:
            key_reader.set_enabled(enabled)
        if worker is not None:
            worker.set_paused(manual_paused or guard.state.blocks_ocr)
        guard_status.set(guard.state.message)

    def pause():
        nonlocal manual_paused
        manual_paused = True
        if worker is not None:
            worker.set_paused(True)
        clear_display()
        guard_status.set("已手动暂停；关闭游戏中的聊天输入框后，再点击继续。")

    def resume():
        nonlocal manual_paused
        manual_paused = False
        guard.manual_resume()
        if worker is not None:
            worker.set_paused(False)
        guard_status.set("已手动继续。请确认 VRChat 聊天输入框已关闭；这不是自动 UI 识别。")

    def ignore_selected():
        if worker is None or worker.cancel.is_set() or last_report is None:
            state.set("请先选择一条稳定候选。")
            return
        selected = table.selection()
        if not selected:
            state.set("请在下方列表选中场景文字，再点击本次忽略。")
            return
        track = int(selected[0])
        event = next((event for event in last_report.history if event.track_id == track), None)
        if event is None:
            return
        sample = current_crop(last_report, track)
        from tkinter import messagebox
        if not messagebox.askyesno("本次忽略候选", "将添加精确文字规则，并尝试从当前对象提取本地视觉排除样本。\n不使用模糊文字匹配；移动／缩放／裁剪变化不保证都能识别。\n这不是玩家身份识别：别人说同样的话也可能被文字规则忽略。\n仅在内存保存特征，停止后清除。是否继续？", parent=root):
            return
        try:
            worker.ignore_texts.put_nowait(IgnoreRequest(event.text, sample))
            table.delete(selected[0])
            state.set("已请求本次忽略；请看视觉样本数量及反馈。特征不足时只保留精确文字规则，不代表检测器已学会场景。")
        except queue.Full:
            state.set("请求过多，请稍后再试。")

    def remember():
        if worker is None or worker.cancel.is_set():
            state.set("请先开始识别。")
            return
        text = own_entry.get().strip()
        if not text or len(text) > 4000:
            state.set("请输入不超过4000字符的自身长句。短句不参与内容回流判断。")
            return
        try:
            worker.own_texts.put_nowait(text)
            own_entry.delete(0, "end")
            state.set("登记请求已交给本地识别线程。仅临时匹配内容，不识别身份。")
        except queue.Full:
            state.set("登记请求过多，请稍后再试。")

    def paint(report):
        nonlocal photo, displayed_size
        image = report.image.copy()
        draw = ImageDraw.Draw(image)
        for index, item in enumerate(report.candidates, 1):
            accepted = bool(item.result.text) and item.result.confidence >= .75
            color = "#888888" if item.ignored else ("#35df8b" if accepted else "#ffbe55")
            draw.rectangle(item.box, outline=color, width=max(2, image.width // 700))
            draw.text((item.box[0] + 3, max(0, item.box[1] - 16)), f"candidate {index}", fill=color)
        available = max(1, canvas.winfo_width()), max(1, canvas.winfo_height())
        scale = min(available[0] / image.width, available[1] / image.height, 1)
        size = max(1, round(image.width * scale)), max(1, round(image.height * scale))
        image = image.resize(size, Image.Resampling.BILINEAR)
        photo = ImageTk.PhotoImage(image)
        canvas.delete("all")
        canvas.create_image(available[0] // 2, available[1] // 2, image=photo)
        displayed_size = available

    def show_history(report):
        selected = set(table.selection())
        scroll = table.yview()
        children = table.get_children()
        if children:
            table.delete(*children)
        for event in reversed(report.history):
            label = "疑似自身回流" if event.self_echo else ("文字修订" if event.kind == "revision" else "稳定候选")
            table.insert("", "end", iid=str(event.track_id), values=(f"{event.track_id} / v{event.revision}", label, event.text))
        remaining = selected.intersection(table.get_children())
        if remaining:
            table.selection_set(*remaining)
        if scroll:
            table.yview_moveto(scroll[0])

    def tick():
        nonlocal worker, last_report, manual_paused
        if worker is not None:
            if not worker.cancel.is_set() and key_reader is not None and input_enabled.get():
                try:
                    foreground, keys = key_reader.sample()
                    guarded = guard.update(foreground, **keys)
                    worker.set_paused(manual_paused or guarded.blocks_ocr)
                    if guarded.changed:
                        guard_status.set(guarded.message)
                except Exception as error:
                    manual_paused = True
                    worker.set_paused(True)
                    guard_status.set(f"控制键检查失败，已保守暂停：{error}")
            report = worker.latest()
            if worker.cancel.is_set() or worker.paused.is_set():
                clear_display()
            elif report is not None and report is not last_report:
                last_report = report
                paint(report)
                show_history(report)
                metrics.set(f"已处理 {report.processed} 帧 · 当前候选 {len(report.candidates)} · OCR {report.ocr_calls} 次 · 图像缓存 {report.cache_hits} 次 · 稳定事件 {report.event_count}（修订 {report.revision_count}） · 忽略 {report.ignored_text_count}／视觉样本 {report.visual_exclusion_count} · 本帧 {report.elapsed_ms:.0f} ms · LLM 0")
                state.set(worker.note)
            elif last_report is not None and displayed_size != (canvas.winfo_width(), canvas.winfo_height()):
                paint(last_report)
            if not worker.thread.is_alive():
                error = worker.failure
                with worker.lock:
                    worker.report = None
                worker = None
                if key_reader is not None:
                    key_reader.set_enabled(False)
                clear_display()
                selection.configure(state="readonly")
                start_button.configure(state="normal")
                refresh_button.configure(state="normal")
                state.set(f"已停止：{error}" if error else "已停止。截图、识别文字均未保存，临时结果已清除。")
        root.after(50, tick)

    refresh_button = ttk.Button(toolbar, text="刷新", command=refresh)
    refresh_button.pack(side="left", padx=5)
    start_button = ttk.Button(toolbar, text="开始（先关闭输入框）", command=start)
    start_button.pack(side="left", padx=5)
    ttk.Button(toolbar, text="停止", command=stop).pack(side="left", padx=5)
    ttk.Button(own_row, text="临时登记", command=remember).pack(side="left")
    ttk.Button(filter_row, text="实验排除所选候选", command=ignore_selected).pack(side="left", padx=5)
    ttk.Label(filter_row, text="场景误报尚未解决；视觉样本＋精确文字仅作辅助，停止后清除。").pack(side="left")
    ttk.Checkbutton(controls, text="输入保护：仅检测游戏前台 Y / Esc / Enter，不记录键入文字", variable=input_enabled, command=toggle_guard).pack(side="left")
    ttk.Button(controls, text="手动暂停", command=pause).pack(side="left", padx=5)
    ttk.Button(controls, text="继续（已关闭输入框）", command=resume).pack(side="left", padx=5)
    root.protocol("WM_DELETE_WINDOW", root.quit)
    refresh()
    root.after(100, tick)
    try:
        root.mainloop()
    finally:
        if key_reader is not None:
            key_reader.set_enabled(False)
        if worker is not None:
            worker.stop()
            worker.thread.join(10)
            with worker.lock:
                worker.report = None
            if worker.thread.is_alive():
                print("识别线程未在10秒内退出；已请求停止复制帧。原生推理不能被Python事件强制中断。", file=sys.stderr)
        try:
            root.destroy()
        except tk.TclError:
            pass


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("preview", help="动态候选和OCR本地预览，不自动启动采集")
    sub.add_parser("check", help="只校验本地模型，不打开窗口、不采集")
    check = sub.add_parser("probe", help="限时验证，只打印数量和性能，不打印游戏文字")
    check.add_argument("--hwnd", type=parse_hwnd)
    check.add_argument("--seconds", type=float, default=8)
    args = parser.parse_args(argv)
    try:
        if args.command == "check":
            verify_models()
            print("本地模型 SHA256 校验通过；未采集画面。")
        else:
            if args.command == "probe" and not 1 <= args.seconds <= 120:
                raise ValueError("测试时长必须为1至120秒。")
            windows = Windows()
            if args.command == "preview":
                preview(windows)
            else:
                probe(windows, args)
        return 0
    except KeyboardInterrupt:
        return 130
    except Exception as error:
        print(f"本地 OCR 验证失败：{error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
