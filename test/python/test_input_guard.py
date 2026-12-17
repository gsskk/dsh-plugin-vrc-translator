"""Pure/fake-native tests. Never bind user32 or read real keyboard state."""
import unittest
from unittest.mock import patch

import _paths
import input_guard as guard


HWND = 12345
EMPTY = {"y": False, "escape": False, "enter": False}


class FakeNative:
    def __init__(self, foreground=HWND, states=None, focus_sequence=None):
        self.foreground = foreground
        self.states = states or {}
        self.focus_sequence = list(focus_sequence or [])
        self.foreground_calls = 0
        self.reads = []

    def get_foreground_window(self):
        self.foreground_calls += 1
        if self.focus_sequence:
            return self.focus_sequence.pop(0)
        return self.foreground

    def get_async_key_state(self, vk):
        if vk not in (0x59, 0x1B, 0x0D):
            raise AssertionError(f"Attempted non-control key read: {vk}")
        self.reads.append(vk)
        return self.states.get(vk, 0)


class InputGuardTests(unittest.TestCase):
    def active(self):
        instance = guard.InputGuard(enabled=True)
        instance.update(True)  # Baseline, not a key press.
        return instance

    def pause(self):
        instance = self.active()
        self.assertTrue(instance.update(True, y=True).paused)
        return instance

    def test_default_disabled_unknown_and_no_pause(self):
        instance = guard.InputGuard()
        self.assertFalse(instance.state.enabled)
        self.assertFalse(instance.state.paused)
        self.assertFalse(instance.state.blocks_ocr)
        self.assertEqual(instance.state.reason, "disabled")
        state = instance.update(True, y=True, escape=True, enter=True)
        self.assertFalse(state.paused)
        self.assertFalse(state.foreground)
        self.assertFalse(state.changed)

    def test_first_foreground_sample_is_unknown(self):
        instance = guard.InputGuard(enabled=True)
        self.assertEqual(instance.state.reason, "unknown")
        state = instance.update(True)
        self.assertTrue(state.foreground)
        self.assertEqual(state.reason, "unknown")
        self.assertFalse(state.paused)
        self.assertIn("未知", state.message)
        self.assertFalse(instance.update(True).changed)

    def test_y_rising_edge_pauses_only_once(self):
        instance = self.active()
        state = instance.update(True, y=True)
        self.assertTrue(state.paused)
        self.assertTrue(state.blocks_ocr)
        self.assertTrue(state.changed)
        self.assertEqual(state.reason, "y_pressed")
        self.assertFalse(instance.update(True, y=True).changed)
        self.assertTrue(instance.update(True, y=False).paused)
        self.assertFalse(instance.state.changed)

    def test_y_held_at_enable_requires_release_and_repress(self):
        instance = guard.InputGuard()
        instance.set_enabled(True)
        self.assertFalse(instance.update(True, y=True).paused)
        self.assertFalse(instance.update(True, y=True).paused)
        self.assertFalse(instance.update(True, y=False).paused)
        self.assertTrue(instance.update(True, y=True).paused)

    def test_y_does_not_toggle_paused_off(self):
        instance = self.pause()
        instance.update(True)
        state = instance.update(True, y=True)
        self.assertTrue(state.paused)
        self.assertEqual(state.reason, "y_pressed")

    def test_enter_never_resumes_including_ime_confirmation(self):
        instance = self.pause()
        instance.update(True)
        state = instance.update(True, enter=True)
        self.assertTrue(state.paused)
        self.assertTrue(state.blocks_ocr)
        self.assertTrue(state.changed)
        self.assertEqual(state.reason, "enter_ignored")
        self.assertIn("输入法", state.message)
        self.assertFalse(instance.update(True, enter=True).changed)
        instance.update(True)
        self.assertTrue(instance.update(True, enter=True).paused)

    def test_enter_without_pause_does_not_claim_closed(self):
        instance = self.active()
        state = instance.update(True, enter=True)
        self.assertFalse(state.paused)
        self.assertFalse(state.changed)
        self.assertEqual(state.reason, "unknown")

    def test_escape_rising_edge_resumes(self):
        instance = self.pause()
        instance.update(True)
        state = instance.update(True, escape=True)
        self.assertFalse(state.paused)
        self.assertFalse(state.blocks_ocr)
        self.assertEqual(state.reason, "escape_pressed")
        self.assertTrue(state.changed)
        self.assertFalse(instance.update(True, escape=True).changed)

    def test_held_escape_does_not_continuously_resume_new_y(self):
        instance = self.active()
        instance.update(True, escape=True)
        self.assertTrue(instance.update(True, y=True, escape=True).paused)
        self.assertTrue(instance.update(True, escape=True).paused)
        instance.update(True)
        self.assertFalse(instance.update(True, escape=True).paused)

    def test_simultaneous_y_and_escape_is_conservatively_paused(self):
        instance = self.active()
        state = instance.update(True, y=True, escape=True, enter=True)
        self.assertTrue(state.paused)
        self.assertEqual(state.reason, "y_pressed")

    def test_manual_resume_is_available_and_held_y_does_not_retrigger(self):
        instance = self.pause()
        state = instance.manual_resume()
        self.assertFalse(state.paused)
        self.assertTrue(state.changed)
        self.assertEqual(state.reason, "manual_resume")
        self.assertFalse(instance.update(True, y=True).paused)
        instance.update(True)
        self.assertTrue(instance.update(True, y=True).paused)

    def test_focus_loss_preserves_pause_and_ignores_background_escape(self):
        instance = self.pause()
        state = instance.update(False, escape=True, enter=True)
        self.assertTrue(state.paused)
        self.assertFalse(state.foreground)
        self.assertEqual(state.reason, "focus_lost")
        self.assertFalse(instance.update(False, y=True, escape=True).changed)
        self.assertTrue(instance.update(True, escape=True).paused)  # New baseline.
        self.assertEqual(instance.state.reason, "unknown")
        instance.update(True)
        self.assertFalse(instance.update(True, escape=True).paused)

    def test_focus_acquisition_with_y_already_held_does_not_trigger(self):
        instance = self.active()
        instance.update(False, y=True)
        self.assertFalse(instance.update(True, y=True).paused)
        self.assertFalse(instance.update(True, y=True).changed)
        instance.update(True)
        self.assertTrue(instance.update(True, y=True).paused)

    def test_reacquire_no_key_clears_previous_edges(self):
        instance = self.pause()
        instance.manual_resume()
        instance.update(False)
        instance.update(True)
        self.assertTrue(instance.update(True, y=True).paused)

    def test_manual_resume_can_clear_pause_while_background(self):
        instance = self.pause()
        instance.update(False)
        state = instance.manual_resume()
        self.assertFalse(state.paused)
        self.assertFalse(state.foreground)
        self.assertEqual(state.reason, "manual_resume")

    def test_disabling_and_reenabling_preserves_latch_but_resets_edges(self):
        instance = self.pause()
        state = instance.set_enabled(False)
        self.assertTrue(state.paused)
        self.assertFalse(state.blocks_ocr)
        self.assertFalse(state.foreground)
        self.assertFalse(instance.set_enabled(False).changed)
        instance.update(True, escape=True)
        self.assertTrue(instance.state.paused)
        instance.set_enabled(True)
        self.assertTrue(instance.update(True, escape=True).paused)
        instance.update(True)
        self.assertFalse(instance.update(True, escape=True).paused)

    def test_idempotent_enable_does_not_reset_foreground_baseline(self):
        instance = self.active()
        self.assertFalse(instance.set_enabled(True).changed)
        self.assertTrue(instance.update(True, y=True).paused)

    def test_state_is_immutable(self):
        instance = self.active()
        with self.assertRaises(AttributeError):
            instance.state.paused = True

    def test_paused_property_is_read_only_and_matches_state(self):
        instance = self.active()
        self.assertFalse(instance.paused)
        instance.update(True, y=True)
        self.assertTrue(instance.paused)
        self.assertEqual(instance.paused, instance.state.paused)
        with self.assertRaises(AttributeError):
            instance.paused = False
        instance.manual_resume()
        self.assertFalse(instance.paused)

    def test_non_boolean_inputs_are_rejected_without_state_change(self):
        instance = self.active()
        before = instance.state
        for kwargs in ({"foreground": 1}, {"foreground": True, "y": "Y"},
                       {"foreground": True, "escape": 1}, {"foreground": True, "enter": None}):
            with self.assertRaises(TypeError):
                instance.update(**kwargs)
            self.assertEqual(instance.state, before)
        with self.assertRaises(TypeError):
            instance.set_enabled(1)
        with self.assertRaises(TypeError):
            guard.InputGuard(enabled="yes")


class WindowsControlKeysTests(unittest.TestCase):
    def test_disabled_does_not_even_query_foreground_or_create_native(self):
        fake = FakeNative()
        instance = guard.WindowsControlKeys(HWND, native=fake)
        self.assertEqual(instance.sample(), (False, EMPTY))
        self.assertEqual(fake.reads, [])
        self.assertEqual(fake.foreground_calls, 0)
        with patch.object(guard, "_Win32ControlNative", side_effect=AssertionError("must stay lazy")):
            self.assertEqual(guard.WindowsControlKeys(HWND).sample(), (False, EMPTY))

    def test_background_reads_no_keys(self):
        for hwnd in (0, HWND + 1):
            with self.subTest(hwnd=hwnd):
                fake = FakeNative(foreground=hwnd, states={0x59: 0x8000})
                result = guard.WindowsControlKeys(HWND, enabled=True, native=fake).sample()
                self.assertEqual(result, (False, EMPTY))
                self.assertEqual(fake.reads, [])
                self.assertEqual(fake.foreground_calls, 1)

    def test_only_three_whitelisted_keys_read_in_foreground(self):
        fake = FakeNative(states={0x59: -32768, 0x1B: 0, 0x0D: 0x8001, 0x41: 0x8000})
        result = guard.WindowsControlKeys(HWND, enabled=True, native=fake).sample()
        self.assertEqual(result, (True, {"y": True, "escape": False, "enter": True}))
        self.assertEqual(fake.reads, [0x59, 0x1B, 0x0D])
        self.assertEqual(fake.foreground_calls, 4)

    def test_low_pressed_bit_is_not_a_held_key(self):
        fake = FakeNative(states={0x59: 1, 0x1B: 1, 0x0D: 1})
        self.assertEqual(guard.WindowsControlKeys(HWND, enabled=True, native=fake).sample(), (True, EMPTY))

    def test_focus_loss_during_batch_stops_reads_and_discards_partial_sample(self):
        fake = FakeNative(states={0x59: 0x8000}, focus_sequence=[HWND, HWND + 1])
        self.assertEqual(guard.WindowsControlKeys(HWND, enabled=True, native=fake).sample(), (False, EMPTY))
        self.assertEqual(fake.reads, [0x59])

    def test_focus_loss_after_last_key_discards_entire_sample(self):
        fake = FakeNative(states={0x59: 0x8000}, focus_sequence=[HWND, HWND, HWND, 0])
        self.assertEqual(guard.WindowsControlKeys(HWND, enabled=True, native=fake).sample(), (False, EMPTY))
        self.assertEqual(fake.reads, [0x59, 0x1B, 0x0D])

    def test_checkbox_setter_does_not_read_native_and_disable_stops_sampling(self):
        fake = FakeNative()
        instance = guard.WindowsControlKeys(HWND, native=fake)
        instance.set_enabled(True)
        self.assertEqual(fake.foreground_calls, 0)
        instance.sample()
        calls, reads = fake.foreground_calls, list(fake.reads)
        instance.set_enabled(False)
        self.assertEqual(instance.sample(), (False, EMPTY))
        self.assertEqual(fake.foreground_calls, calls)
        self.assertEqual(fake.reads, reads)

    def test_native_binding_is_lazy_and_can_be_faked(self):
        fake = FakeNative()
        with patch.object(guard, "_Win32ControlNative", return_value=fake) as factory:
            instance = guard.WindowsControlKeys(HWND)
            factory.assert_not_called()
            instance.set_enabled(True)
            factory.assert_not_called()
            self.assertEqual(instance.sample(), (True, EMPTY))
            self.assertEqual(instance.sample(), (True, EMPTY))
            factory.assert_called_once_with()

    def test_returned_key_dictionary_is_fresh(self):
        instance = guard.WindowsControlKeys(HWND)
        _, keys = instance.sample()
        keys["y"] = True
        keys["a"] = True
        self.assertEqual(instance.sample(), (False, EMPTY))

    def test_native_errors_propagate_not_silently_claim_safe(self):
        fake = FakeNative()
        fake.get_foreground_window = lambda: (_ for _ in ()).throw(OSError("native failed"))
        with self.assertRaises(OSError):
            guard.WindowsControlKeys(HWND, enabled=True, native=fake).sample()

    def test_native_wrapper_rejects_other_keys_without_native_call(self):
        class User32:
            def GetAsyncKeyState(self, vk):
                raise AssertionError("must reject before calling any real API")
        native = object.__new__(guard._Win32ControlNative)
        native._user32 = User32()
        for vk in (0x41, 0, 255, True, "Y"):
            with self.assertRaises(ValueError):
                native.get_async_key_state(vk)

    def test_invalid_configuration_is_rejected(self):
        for hwnd in (0, -1, True, "12345", None):
            with self.assertRaises(ValueError):
                guard.WindowsControlKeys(hwnd)
        with self.assertRaises(TypeError):
            guard.WindowsControlKeys(HWND, enabled=1)
        with self.assertRaises(TypeError):
            guard.WindowsControlKeys(HWND).set_enabled("yes")

    def test_fake_sampler_to_guard_lifecycle(self):
        fake = FakeNative()
        keys = guard.WindowsControlKeys(HWND, native=fake)
        logic = guard.InputGuard()
        keys.set_enabled(True)
        logic.set_enabled(True)
        foreground, states = keys.sample()
        self.assertFalse(logic.update(foreground, **states).paused)
        fake.states = {0x59: 0x8000}
        foreground, states = keys.sample()
        self.assertTrue(logic.update(foreground, **states).paused)
        fake.foreground = HWND + 1
        fake.states = {0x1B: 0x8000}
        reads = len(fake.reads)
        foreground, states = keys.sample()
        self.assertTrue(logic.update(foreground, **states).paused)
        self.assertEqual(len(fake.reads), reads)
        fake.foreground = HWND
        foreground, states = keys.sample()
        self.assertTrue(logic.update(foreground, **states).paused)  # Held Escape is baseline.
        fake.states = {}
        foreground, states = keys.sample()
        logic.update(foreground, **states)
        fake.states = {0x1B: 0x8000}
        foreground, states = keys.sample()
        self.assertFalse(logic.update(foreground, **states).paused)


if __name__ == "__main__":
    unittest.main()
