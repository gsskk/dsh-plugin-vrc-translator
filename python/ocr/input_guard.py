"""Opt-in control-key guard for OCR; not chat-box or game-UI detection.

No hooks, input injection, characters, threads, capture, storage or network.
GUI code must explicitly enable BOTH objects from an unchecked consent control,
then call sample()/update() on its existing tick. Neither class starts polling.
Initial UI state and state after focus changes are unknown: a menu-opened chat
box, a box already open before enabling, or a missed key cannot be detected.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import sys


# Deliberately fixed: no caller-supplied virtual-key list and no key-range scans.
_CONTROL_KEYS = (("y", 0x59), ("escape", 0x1B), ("enter", 0x0D))
_ALLOWED_VKS = frozenset(vk for _, vk in _CONTROL_KEYS)


def _require_bool(value: bool, name: str) -> None:
    if type(value) is not bool:
        raise TypeError(f"{name} must be bool")


@dataclass(frozen=True)
class GuardState:
    enabled: bool
    foreground: bool
    paused: bool
    reason: str
    changed: bool = field(default=False, compare=False)

    @property
    def blocks_ocr(self) -> bool:
        """Effective opt-in guard decision, not a claim the chat box is open."""
        return self.enabled and self.paused

    @property
    def message(self) -> str:
        if self.reason == "disabled":
            return "输入保护未启用；未读取控制按键。聊天编辑框状态未知。"
        if self.reason == "y_pressed":
            return "检测到 Y，已暂停 OCR；关闭编辑框后按 Escape，或点击手动恢复。"
        if self.reason == "enter_ignored":
            return "Enter 可能只是输入法确认，OCR 继续暂停；请按 Escape 或手动恢复。"
        if self.reason == "escape_pressed":
            return "检测到 Escape，已解除暂停；这不是完整 UI 检测，请确认编辑框已关闭。"
        if self.reason == "manual_resume":
            return "已手动解除暂停；请确认聊天编辑框已关闭。"
        if self.reason == "focus_lost":
            return "VRChat 不在前台；未读取按键，边沿已重置，既有暂停不会自动解除。"
        return ("聊天编辑框状态未知；OCR 仍暂停，可手动恢复。" if self.paused else
                "聊天编辑框状态未知；菜单打开或启用前已打开的编辑框不一定能检测。")


class InputGuard:
    """Pure, single-tick state machine; defaults disabled.

    The first foreground sample after enable/focus acquisition is a baseline,
    never a key edge. A Y held at that point must be released and pressed again.
    Focus loss/disable resets edges but preserves the pause latch. Disable makes
    blocks_ocr False; re-enable restores a still-latched pause. Only Escape's
    rising edge or manual_resume clears the latch; Enter never clears it.
    """

    def __init__(self, *, enabled: bool = False):
        _require_bool(enabled, "enabled")
        self._state = GuardState(enabled, False, False, "unknown" if enabled else "disabled")
        self._baseline = False
        self._previous = self._empty_keys()

    @staticmethod
    def _empty_keys() -> dict[str, bool]:
        return {name: False for name, _ in _CONTROL_KEYS}

    @property
    def state(self) -> GuardState:
        return self._state

    @property
    def paused(self) -> bool:
        """Read-only pause latch; use state.blocks_ocr for the enabled decision."""
        return self._state.paused

    def _commit(self, *, enabled: bool, foreground: bool, paused: bool, reason: str) -> GuardState:
        next_state = GuardState(enabled, foreground, paused, reason)
        self._state = GuardState(enabled, foreground, paused, reason, next_state != self._state)
        return self._state

    def _reset_edges(self) -> None:
        self._baseline = False
        self._previous = self._empty_keys()

    def set_enabled(self, enabled: bool) -> GuardState:
        """GUI checkbox boundary. Never invokes native APIs."""
        _require_bool(enabled, "enabled")
        current = self._state
        if enabled == current.enabled:
            return self._commit(enabled=current.enabled, foreground=current.foreground,
                                paused=current.paused, reason=current.reason)
        self._reset_edges()
        return self._commit(enabled=enabled, foreground=False, paused=current.paused,
                            reason="unknown" if enabled else "disabled")

    def update(self, foreground: bool, y: bool = False, escape: bool = False,
               enter: bool = False) -> GuardState:
        for name, value in (("foreground", foreground), ("y", y), ("escape", escape), ("enter", enter)):
            _require_bool(value, name)
        current = self._state
        if not current.enabled:
            self._reset_edges()
            return self._commit(enabled=False, foreground=False, paused=current.paused, reason="disabled")
        if not foreground:
            self._reset_edges()
            return self._commit(enabled=True, foreground=False, paused=current.paused, reason="focus_lost")
        keys = dict(y=y, escape=escape, enter=enter)
        if not self._baseline:
            self._baseline = True
            self._previous = keys
            return self._commit(enabled=True, foreground=True, paused=current.paused, reason="unknown")
        rising = {name: down and not self._previous[name] for name, down in keys.items()}
        self._previous = keys
        paused, reason = current.paused, current.reason
        # A simultaneous Y/Escape is ambiguous: pause wins, never resume.
        if rising["y"]:
            paused, reason = True, "y_pressed"
        elif rising["escape"]:
            paused, reason = False, "escape_pressed"
        elif rising["enter"] and paused:
            reason = "enter_ignored"
        return self._commit(enabled=True, foreground=True, paused=paused, reason=reason)

    def manual_resume(self) -> GuardState:
        """Explicit GUI action. Does not claim UI detection or synthesize a key."""
        current = self._state
        # Keep current edge state: held Y cannot re-trigger until released.
        return self._commit(enabled=current.enabled, foreground=current.foreground,
                            paused=False, reason="manual_resume")


class _Win32ControlNative:
    """Lazy binding only; no native access occurs on module import."""

    def __init__(self):
        if sys.platform != "win32":
            raise OSError("WindowsControlKeys requires Windows")
        import ctypes
        from ctypes import wintypes
        self._user32 = ctypes.WinDLL("user32", use_last_error=True)
        self._user32.GetForegroundWindow.argtypes = []
        self._user32.GetForegroundWindow.restype = wintypes.HWND
        self._user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
        self._user32.GetAsyncKeyState.restype = ctypes.c_short

    def get_foreground_window(self) -> int:
        return int(self._user32.GetForegroundWindow() or 0)

    def get_async_key_state(self, vk: int) -> int:
        if type(vk) is not int or vk not in _ALLOWED_VKS:
            raise ValueError("Only Y, Escape and Enter are permitted")
        return int(self._user32.GetAsyncKeyState(vk))


class WindowsControlKeys:
    """Optional, explicit tick sampler; defaults disabled, no resident thread.

    native may be a fake with get_foreground_window()/get_async_key_state(vk).
    Only the three fixed controls are read, only after a foreground-HWND check.
    A foreground recheck precedes each read and follows the batch; if it changes,
    discard the entire sample. Windows offers no atomic focus-plus-keys snapshot,
    so a focus switch between individual OS calls cannot be ruled out entirely.
    The high (currently-held) bit is used; the unreliable low 'pressed since last
    call' bit is ignored. Results contain no text, timestamps or key history.
    """

    def __init__(self, hwnd: int, *, enabled: bool = False, native=None):
        if type(hwnd) is not int or hwnd <= 0:
            raise ValueError("hwnd must be a positive integer")
        _require_bool(enabled, "enabled")
        self.hwnd = hwnd
        self.enabled = enabled
        self._native = native

    def set_enabled(self, enabled: bool) -> None:
        """Call only from explicit GUI consent. Does not read any native state."""
        _require_bool(enabled, "enabled")
        self.enabled = enabled

    def sample(self) -> tuple[bool, dict[str, bool]]:
        empty = {name: False for name, _ in _CONTROL_KEYS}
        if not self.enabled:
            # False here means inactive, not an observation of the foreground.
            return False, empty
        if self._native is None:
            self._native = _Win32ControlNative()
        keys = {}
        for name, vk in _CONTROL_KEYS:
            if self._native.get_foreground_window() != self.hwnd:
                return False, empty
            keys[name] = bool(self._native.get_async_key_state(vk) & 0x8000)
        if self._native.get_foreground_window() != self.hwnd:
            return False, empty
        return True, keys
