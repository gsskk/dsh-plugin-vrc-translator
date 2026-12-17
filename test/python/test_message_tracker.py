"""Pure synthetic text/box tests; no screenshots, capture, network, model, or OSC.

Run with system Python 3.11, without creating bytecode files::

    py -3.11 -B -m unittest discover -s test/python -p test_message_tracker.py -v
"""

from dataclasses import FrozenInstanceError
import itertools
import math
import random
import unittest

import _paths
from message_tracker import (
    MessageTracker, Observation, TrackerConfig, _minimum_assignment, normalize_text,
)


LEFT = (0.10, 0.10, 0.35, 0.20)
RIGHT = (0.65, 0.60, 0.90, 0.70)
LONG_TEXT = "Please meet me by the north entrance at 8:30."


def obs(text="hello", box=LEFT, confidence=0.95):
    return Observation(box=box, text=text, confidence=confidence)


def stable(tracker, text="hello", box=LEFT, start=0.0):
    """Two actual observations, separated by the default stability duration."""
    initial = tracker.update([obs(text, box)], start)
    if initial:
        raise AssertionError("an initial observation must not emit")
    return tracker.update([obs(text, box)], start + 0.5)


class CurrentBoxesTests(unittest.TestCase):
    def test_movement_updates_box_even_without_new_event(self):
        tracker = MessageTracker()
        event = stable(tracker)[0]
        moved = (.15, .12, .40, .22)
        self.assertEqual(tracker.update([obs(box=moved)], 1.0), [])
        self.assertEqual(tracker.current_boxes, ((event.track_id, moved),))
        self.assertEqual(event.box, LEFT)

    def test_empty_frame_clears_only_current_snapshot(self):
        tracker = MessageTracker()
        stable(tracker)
        tracker.update([], .5)
        self.assertEqual(tracker.current_boxes, ())
        self.assertEqual(tracker.active_track_count, 1)

    def test_remember_and_invalid_update_preserve_snapshot(self):
        tracker = MessageTracker()
        tracker.update([obs()], 0)
        snapshot = tracker.current_boxes
        tracker.remember_self(LONG_TEXT, .1)
        self.assertEqual(tracker.current_boxes, snapshot)
        with self.assertRaises(TypeError):
            tracker.update([object()], .2)
        self.assertEqual(tracker.current_boxes, snapshot)
        with self.assertRaises(AttributeError):
            tracker.current_boxes = ()
        with self.assertRaises(TypeError):
            snapshot[0] = (1, RIGHT)


class StabilityTests(unittest.TestCase):
    def test_new_needs_two_distinct_observations_and_half_second(self):
        tracker = MessageTracker()
        self.assertEqual(tracker.update([obs()], 0), [])
        self.assertEqual(tracker.update([obs()], 0.25), [])
        self.assertEqual(tracker.update([obs()], 0.499), [])
        events = tracker.update([obs()], 0.5)
        self.assertEqual(len(events), 1)
        event = events[0]
        self.assertEqual((event.kind, event.text, event.revision), ("new", "hello", 1))
        self.assertIsNone(event.previous_text)
        self.assertEqual(event.observations, 4)
        self.assertEqual((event.first_seen, event.emitted_at), (0, 0.5))
        self.assertAlmostEqual(event.confidence, 0.95)
        self.assertFalse(event.self_echo)

    def test_one_sighting_and_elapsed_time_alone_never_emit(self):
        tracker = MessageTracker()
        tracker.update([obs()], 0)
        self.assertEqual(tracker.update([], 0.6), [])
        self.assertEqual(tracker.active_track_count, 1)

    def test_repeated_timestamp_does_not_count_as_another_sighting(self):
        tracker = MessageTracker(TrackerConfig(min_observations=3))
        tracker.update([obs()], 0)
        for _ in range(5):
            self.assertEqual(tracker.update([obs()], 0.5), [])
        event = tracker.update([obs()], 0.6)[0]
        self.assertEqual(event.observations, 3)

    def test_unstable_ocr_restarts_exact_candidate_timer(self):
        tracker = MessageTracker()
        tracker.update([obs("Please meet at gate 10")], 0)
        self.assertEqual(tracker.update([obs("Please meet at gate 1O")], 0.3), [])
        self.assertEqual(tracker.update([obs("Please meet at gate 10")], 0.6), [])
        self.assertEqual(tracker.update([obs("Please meet at gate 10")], 1.0), [])
        event = tracker.update([obs("Please meet at gate 10")], 1.1)[0]
        self.assertEqual(event.kind, "new")
        self.assertEqual(event.first_seen, 0.6)

    def test_long_gap_does_not_turn_stale_candidate_into_stable_text(self):
        tracker = MessageTracker()
        tracker.update([obs()], 0)
        self.assertEqual(tracker.update([obs()], 1.5), [])
        event = tracker.update([obs()], 2.0)[0]
        self.assertEqual(event.first_seen, 1.5)
        self.assertEqual(event.observations, 2)

    def test_low_confidence_does_not_create_or_confirm_candidate(self):
        tracker = MessageTracker()
        self.assertEqual(tracker.update([obs(confidence=0.2)], 0), [])
        self.assertEqual(tracker.active_track_count, 0)
        tracker.update([obs()], 0.5)
        self.assertEqual(tracker.update([obs(confidence=0.2)], 1.0), [])
        event = tracker.update([obs(confidence=0.85)], 1.1)[0]
        self.assertAlmostEqual(event.confidence, 0.90)
        self.assertEqual(event.observations, 2)

    def test_empty_text_ignored_and_does_not_keep_track_alive(self):
        tracker = MessageTracker()
        self.assertEqual(tracker.update([obs(" \n\t")], 0), [])
        self.assertEqual(tracker.active_track_count, 0)
        stable(tracker)
        self.assertEqual(tracker.update([obs("")], 4), [])
        self.assertEqual(tracker.active_track_count, 0)

    def test_events_are_immutable_values(self):
        event = stable(MessageTracker())[0]
        with self.assertRaises(FrozenInstanceError):
            event.text = "mutated"


class SpatialLifecycleTests(unittest.TestCase):
    def test_movement_and_scaling_keep_same_track_without_duplicates(self):
        tracker = MessageTracker()
        tracker.update([obs("hi", (0.10, 0.10, 0.25, 0.15))], 0)
        events = tracker.update([obs("hi", (0.16, 0.13, 0.39, 0.21))], 0.5)
        self.assertEqual(len(events), 1)
        track_id = events[0].track_id
        self.assertEqual(tracker.update([obs("hi", (0.28, 0.18, 0.61, 0.30))], 0.8), [])
        self.assertEqual(tracker.update([obs("hi", (0.40, 0.22, 0.68, 0.32))], 1.3), [])
        self.assertEqual(tracker.active_track_count, 1)
        # Confirm continuity by checking the next real content revision.
        tracker.update([obs("hi!", (0.40, 0.22, 0.68, 0.32))], 1.4)
        revision = tracker.update([obs("hi!", (0.41, 0.22, 0.69, 0.32))], 1.9)[0]
        self.assertEqual(revision.track_id, track_id)
        self.assertEqual(revision.kind, "revision")

    def test_two_identical_short_bubbles_are_not_globally_deduplicated(self):
        tracker = MessageTracker()
        tracker.update([obs("ok", LEFT), obs("ok", RIGHT)], 0)
        # Input order is intentionally reversed on the next frame.
        events = tracker.update([obs("ok", RIGHT), obs("ok", LEFT)], 0.5)
        self.assertEqual(len(events), 2)
        self.assertEqual({event.text for event in events}, {"ok"})
        self.assertEqual(len({event.track_id for event in events}), 2)
        self.assertEqual({event.box for event in events}, {LEFT, RIGHT})
        self.assertEqual(tracker.update([obs("ok", RIGHT), obs("ok", LEFT)], 1), [])

    def test_second_same_text_bubble_appearing_later_still_emits(self):
        tracker = MessageTracker()
        first_id = stable(tracker, "yes")[0].track_id
        tracker.update([obs("yes", LEFT), obs("yes", RIGHT)], 0.8)
        events = tracker.update([obs("yes", RIGHT), obs("yes", LEFT)], 1.3)
        self.assertEqual(len(events), 1)
        self.assertNotEqual(events[0].track_id, first_id)
        self.assertEqual(events[0].box, RIGHT)

    def test_short_occlusion_reappearance_associates_without_new_event(self):
        tracker = MessageTracker()
        event = stable(tracker)[0]
        tracker.update([], 0.8)
        tracker.update([], 1.4)
        moved = (0.18, 0.12, 0.45, 0.23)
        self.assertEqual(tracker.update([obs(box=moved)], 2.0), [])
        self.assertEqual(tracker.active_track_count, 1)
        tracker.update([obs("hello again", moved)], 2.1)
        revision = tracker.update([obs("hello again", moved)], 2.6)[0]
        self.assertEqual(revision.track_id, event.track_id)

    def test_long_absence_allows_same_words_as_a_new_message(self):
        tracker = MessageTracker()
        first = stable(tracker, "ok")[0]
        events = stable(tracker, "ok", start=4.0)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].kind, "new")
        self.assertNotEqual(events[0].track_id, first.track_id)

    def test_expiry_is_measured_from_last_sighting_not_first_message(self):
        tracker = MessageTracker()
        event = stable(tracker)[0]
        for moment in (1.0, 2.0, 3.0, 4.0):
            self.assertEqual(tracker.update([obs()], moment), [])
        self.assertEqual(tracker.update([obs()], 6.9), [])
        tracker.update([obs("hello! message changed")], 7.0)
        revision = tracker.update([obs("hello! message changed")], 7.5)[0]
        self.assertEqual(revision.track_id, event.track_id)

    def test_far_reappearance_is_not_joined_only_because_text_matches(self):
        tracker = MessageTracker()
        first = stable(tracker, "ok", LEFT)[0]
        second = stable(tracker, "ok", RIGHT, start=0.6)[0]
        self.assertNotEqual(first.track_id, second.track_id)
        self.assertEqual(second.kind, "new")

    def test_nearby_tracks_use_global_one_to_one_assignment(self):
        tracker = MessageTracker()
        # On the second frame, the first observation is a little closer to the
        # right track, but is the ONLY admissible observation for the left one.
        left = (0.0, 0.2, 0.1, 0.25)
        right = (0.2, 0.2, 0.3, 0.25)
        tracker.update([obs("same", left), obs("same", right)], 0)
        middle = (0.11, 0.2, 0.21, 0.25)
        far_right = (0.36, 0.2, 0.46, 0.25)
        events = tracker.update([obs("same", middle), obs("same", far_right)], 0.5)
        self.assertEqual(len(events), 2)
        self.assertEqual(tracker.active_track_count, 2)


class RevisionTests(unittest.TestCase):
    def test_long_sentence_revision_waits_and_reports_previous_text(self):
        tracker = MessageTracker()
        first = stable(tracker, LONG_TEXT)[0]
        corrected = "Please meet me by the south entrance at 8:30."
        self.assertEqual(tracker.update([obs(corrected)], 0.6), [])
        self.assertEqual(tracker.update([obs(corrected)], 1.0), [])
        revision = tracker.update([obs(corrected)], 1.1)[0]
        self.assertEqual(revision.kind, "revision")
        self.assertEqual(revision.track_id, first.track_id)
        self.assertEqual(revision.previous_text, LONG_TEXT)
        self.assertEqual(revision.text, corrected)
        self.assertEqual(revision.revision, 2)
        self.assertEqual(tracker.update([obs(corrected)], 1.8), [])
        # Event data has no player/speaker identity field.
        self.assertFalse(hasattr(revision, "player_id"))
        self.assertFalse(hasattr(revision, "speaker_id"))

    def test_key_numbers_negation_and_punctuation_are_real_revisions(self):
        changes = (
            ("Meet at room 10", "Meet at room 11"),
            ("I will go", "I will not go"),
            ("Pay 1.0 credits", "Pay 10 credits"),
            ("Temperature is -5", "Temperature is 5"),
            ("Gate l0 is open", "Gate 10 is open"),
            ("This is allowed", "This is not allowed"),
            ("The code is 10⁴", "The code is 104"),
            ("The code is １０", "The code is 10"),
        )
        for before, after in changes:
            with self.subTest(before=before, after=after):
                tracker = MessageTracker()
                first = stable(tracker, before)[0]
                self.assertEqual(tracker.update([obs(after)], 0.6), [])
                revision = tracker.update([obs(after)], 1.1)[0]
                self.assertEqual(revision.kind, "revision")
                self.assertEqual(revision.track_id, first.track_id)
                self.assertEqual(revision.previous_text, before)
                self.assertEqual(revision.text, after)

    def test_transient_bad_ocr_does_not_revise_a_committed_message(self):
        tracker = MessageTracker()
        stable(tracker, "Meet at gate 10")
        self.assertEqual(tracker.update([obs("Meet at gate 70")], 0.6), [])
        self.assertEqual(tracker.update([obs("Meet at gate 10")], 0.8), [])
        self.assertEqual(tracker.update([obs("Meet at gate 10")], 1.4), [])

    def test_return_to_old_words_after_stable_revision_is_another_revision(self):
        tracker = MessageTracker()
        stable(tracker, "I am ready")
        tracker.update([obs("I am not ready")], 0.6)
        second = tracker.update([obs("I am not ready")], 1.1)[0]
        tracker.update([obs("I am ready")], 1.2)
        third = tracker.update([obs("I am ready")], 1.7)[0]
        self.assertEqual((second.revision, third.revision), (2, 3))
        self.assertEqual(third.previous_text, "I am not ready")

    def test_case_and_whitespace_normalization_does_not_create_revision(self):
        tracker = MessageTracker()
        stable(tracker, "Hello WORLD!")
        self.assertEqual(tracker.update([obs("  hello\tworld!\n")], 0.6), [])
        self.assertEqual(tracker.update([obs("hello world!")], 1.1), [])


class SelfEchoTests(unittest.TestCase):
    def test_explicit_long_send_is_marked_but_event_is_not_discarded(self):
        tracker = MessageTracker()
        self.assertTrue(tracker.remember_self(LONG_TEXT, 0))
        events = stable(tracker, "  PLEASE meet me by the north entrance at 8:30.  ", start=0.1)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].kind, "self_echo")
        self.assertTrue(events[0].self_echo)

    def test_short_sends_never_filter_short_bubbles(self):
        tracker = MessageTracker()
        for text in ("ok", "yes", "你好", "!!!!!!!!!!!!!!!!!", "  "):
            self.assertFalse(tracker.remember_self(text, 0))
        self.assertEqual(tracker.remembered_self_count, 0)
        tracker.update([obs("ok", LEFT), obs("ok", RIGHT)], 0)
        events = tracker.update([obs("ok", LEFT), obs("ok", RIGHT)], 0.5)
        self.assertEqual([event.kind for event in events], ["new", "new"])
        self.assertTrue(all(not event.self_echo for event in events))

    def test_casefold_expansion_cannot_qualify_short_send_as_long(self):
        tracker = MessageTracker()
        self.assertEqual(len(normalize_text("ß" * 8)), 16)
        self.assertFalse(tracker.remember_self("ß" * 8, 0))
        self.assertEqual(tracker.remembered_self_count, 0)

    def test_similar_but_not_exact_long_text_is_not_a_self_echo(self):
        changes = (
            "Please meet me by the north entrance at 8:31.",
            "Please do not meet me by the north entrance at 8:30.",
            "Please meet me by the north entrance at 8:30!",
        )
        for text in changes:
            with self.subTest(text=text):
                tracker = MessageTracker()
                tracker.remember_self(LONG_TEXT, 0)
                event = stable(tracker, text, start=0.1)[0]
                self.assertEqual(event.kind, "new")
                self.assertFalse(event.self_echo)

    def test_unicode_long_self_text_uses_explicit_exact_normalization(self):
        tracker = MessageTracker()
        text = "这是我自己明确输入的一条足够长的中文消息，今晚八点集合。"
        self.assertTrue(tracker.remember_self(text, 0))
        self.assertEqual(stable(tracker, text, start=0.1)[0].kind, "self_echo")

    def test_expired_self_send_does_not_mark_later_equal_message(self):
        tracker = MessageTracker(TrackerConfig(self_echo_ttl=2.0))
        tracker.remember_self(LONG_TEXT, 0)
        event = stable(tracker, LONG_TEXT, start=3)[0]
        self.assertEqual(event.kind, "new")
        self.assertEqual(tracker.remembered_self_count, 0)

    def test_send_after_first_sighting_does_not_claim_earlier_bubble(self):
        tracker = MessageTracker()
        tracker.update([obs(LONG_TEXT)], 0)
        tracker.remember_self(LONG_TEXT, 0.2)
        event = tracker.update([obs(LONG_TEXT)], 0.5)[0]
        self.assertEqual(event.kind, "new")
        self.assertFalse(event.self_echo)

    def test_revision_to_self_text_stays_an_explicit_revision(self):
        tracker = MessageTracker()
        stable(tracker, "An earlier OCR text that was incorrect.")
        tracker.remember_self(LONG_TEXT, 0.6)
        tracker.update([obs(LONG_TEXT)], 0.7)
        event = tracker.update([obs(LONG_TEXT)], 1.2)[0]
        self.assertEqual(event.kind, "revision")
        self.assertTrue(event.self_echo)
        self.assertEqual(event.previous_text, "An earlier OCR text that was incorrect.")

    def test_no_inferred_self_echo_without_explicit_registration(self):
        event = stable(MessageTracker(), LONG_TEXT)[0]
        self.assertEqual(event.kind, "new")
        self.assertFalse(event.self_echo)

    def test_self_cache_is_bounded_and_refresh_is_not_evicted_as_oldest(self):
        tracker = MessageTracker(TrackerConfig(max_self_messages=2))
        texts = [f"Explicitly entered sufficiently long message number {i}." for i in range(3)]
        tracker.remember_self(texts[0], 0)
        tracker.remember_self(texts[1], 0.1)
        tracker.remember_self(texts[0], 0.2)
        tracker.remember_self(texts[2], 0.3)
        self.assertEqual(tracker.remembered_self_count, 2)
        events = stable(tracker, texts[1], start=0.4)
        self.assertEqual(events[0].kind, "new")

    def test_refresh_does_not_break_time_ordered_self_expiry(self):
        tracker = MessageTracker(TrackerConfig(self_echo_ttl=1.0))
        tracker.remember_self(LONG_TEXT, 0)
        other = "Another explicitly typed sufficiently long text."
        tracker.remember_self(other, 0.2)
        tracker.remember_self(LONG_TEXT, 0.5)
        tracker.update([], 1.3)
        self.assertEqual(tracker.remembered_self_count, 1)
        tracker.update([], 1.6)
        self.assertEqual(tracker.remembered_self_count, 0)


class InputAndBoundTests(unittest.TestCase):
    def test_observation_validation_and_defensive_box_copy(self):
        invalid_boxes = (
            (0, 0, 0, 1), (0.5, 0, 0.4, 1), (0, 0, 1, 0),
            (-0.1, 0, 1, 1), (0, 0, 1.1, 1), (0, math.nan, 1, 1),
            (0, 0, math.inf, 1), (0, 0, 1), None,
        )
        for box in invalid_boxes:
            with self.subTest(box=box), self.assertRaises(ValueError):
                obs(box=box)
        for confidence in (-0.1, 1.1, math.nan, math.inf):
            with self.subTest(confidence=confidence), self.assertRaises(ValueError):
                obs(confidence=confidence)
        for value in (True, "0.5", None):
            with self.subTest(value=value), self.assertRaises(TypeError):
                obs(confidence=value)
        with self.assertRaises(TypeError):
            obs(box=(False, 0, 1, 1))
        with self.assertRaises(TypeError):
            obs(text=None)
        box = [0.0, 0.0, 1.0, 1.0]
        observation = obs(box=box)
        box[0] = 0.5
        self.assertEqual(observation.box, (0.0, 0.0, 1.0, 1.0))

    def test_invalid_config_cannot_weaken_stability_or_enable_short_self_filter(self):
        invalid = (
            {"stable_seconds": 0.1}, {"min_observations": 1},
            {"self_min_chars": 2}, {"min_confidence": math.nan},
            {"max_tracks": 0}, {"max_observations": 0},
            {"max_center_distance": 0}, {"track_ttl": 0.8},
            {"self_echo_ttl": math.inf}, {"max_text_chars": 15},
            {"self_min_chars": 100, "max_text_chars": 20},
        )
        for kwargs in invalid:
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                TrackerConfig(**kwargs)
        with self.assertRaises(TypeError):
            TrackerConfig(max_tracks=True)
        with self.assertRaises(TypeError):
            MessageTracker(config={})

    def test_invalid_time_and_backward_time_leave_pending_track_unchanged(self):
        for invalid in (math.nan, math.inf, -math.inf, -1.0, 0.0):
            with self.subTest(invalid=invalid):
                tracker = MessageTracker()
                tracker.update([obs()], 1)
                with self.assertRaises(ValueError):
                    tracker.update([obs("wrong text")], invalid)
                event = tracker.update([obs()], 1.5)[0]
                self.assertEqual((event.text, event.observations), ("hello", 2))
        for invalid in (None, True, "1.0"):
            with self.subTest(invalid=invalid), self.assertRaises(TypeError):
                MessageTracker().update([], invalid)

    def test_remember_self_and_update_share_one_monotonic_time_domain(self):
        tracker = MessageTracker()
        tracker.remember_self(LONG_TEXT, 2)
        with self.assertRaises(ValueError):
            tracker.update([], 1)
        with self.assertRaises(ValueError):
            tracker.remember_self(LONG_TEXT, 1.5)
        with self.assertRaises(ValueError):
            tracker.remember_self(LONG_TEXT, math.nan)
        self.assertEqual(tracker.remembered_self_count, 1)
        self.assertEqual(tracker.update([], 2), [])

    def test_invalid_batch_is_atomic_including_expiry_and_time_watermark(self):
        tracker = MessageTracker()
        tracker.update([obs()], 0)
        tracker.remember_self(LONG_TEXT, 0)
        with self.assertRaises(TypeError):
            tracker.update([obs("new but invalid batch"), object()], 100)
        self.assertEqual(tracker.active_track_count, 1)
        self.assertEqual(tracker.remembered_self_count, 1)
        event = tracker.update([obs()], 0.5)[0]
        self.assertEqual(event.text, "hello")

    def test_iterable_failure_does_not_partially_apply_batch(self):
        def broken():
            yield obs("wrong text")
            raise RuntimeError("input generator failed")
        tracker = MessageTracker()
        tracker.update([obs()], 0)
        with self.assertRaises(RuntimeError):
            tracker.update(broken(), 100)
        self.assertEqual(tracker.update([obs()], 0.5)[0].text, "hello")

    def test_unbounded_observation_generator_is_stopped_at_batch_limit(self):
        tracker = MessageTracker(TrackerConfig(max_observations=2))
        with self.assertRaises(ValueError):
            tracker.update(itertools.repeat(obs()), 0)
        self.assertEqual(tracker.active_track_count, 0)
        self.assertEqual(stable(tracker)[0].kind, "new")

    def test_text_bounds_apply_before_mutation_and_after_unicode_expansion(self):
        tracker = MessageTracker(TrackerConfig(max_text_chars=16))
        with self.assertRaises(ValueError):
            tracker.update([obs("x" * 17)], 100)
        with self.assertRaises(ValueError):
            tracker.remember_self("x" * 17, 100)
        # Casefold expands each sharp S into two characters.
        with self.assertRaises(ValueError):
            tracker.update([obs("ß" * 9)], 100)
        self.assertEqual(tracker.active_track_count, 0)
        self.assertEqual(stable(tracker, "hello")[0].kind, "new")

    def test_track_capacity_and_expiry_reclaim_all_state(self):
        tracker = MessageTracker(TrackerConfig(max_tracks=2))
        boxes = (LEFT, RIGHT, (0.1, 0.7, 0.3, 0.8))
        observations = [obs(f"message {i}", box) for i, box in enumerate(boxes)]
        tracker.update(observations, 0)
        self.assertEqual(tracker.active_track_count, 2)
        events = tracker.update(observations, 0.5)
        self.assertEqual(len(events), 2)
        self.assertEqual(tracker.active_track_count, 2)
        tracker.remember_self(LONG_TEXT, 0.5)
        tracker.update([], 100)
        self.assertEqual(tracker.active_track_count, 0)
        self.assertEqual(tracker.remembered_self_count, 0)

    def test_capacity_evicts_unmatched_tracks_but_preserves_current_match(self):
        tracker = MessageTracker(TrackerConfig(max_tracks=2))
        tracker.update([obs("left", LEFT), obs("right", RIGHT)], 0)
        initial = tracker.update([obs("left", LEFT), obs("right", RIGHT)], 0.5)
        left_id = next(event.track_id for event in initial if event.text == "left")
        third_box = (0.1, 0.75, 0.3, 0.85)
        tracker.update([obs("left", LEFT), obs("third", third_box)], 0.6)
        events = tracker.update([obs("left", LEFT), obs("third", third_box)], 1.1)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].text, "third")
        tracker.update([obs("left revised", LEFT)], 1.2)
        revision = tracker.update([obs("left revised", LEFT)], 1.7)[0]
        self.assertEqual(revision.track_id, left_id)

    def test_extremely_small_valid_boxes_do_not_divide_by_zero(self):
        box = (0.0, 0.0, 1e-200, 1e-200)
        tracker = MessageTracker()
        self.assertEqual(len(stable(tracker, box=box)), 1)

    def test_normalization_is_not_fuzzy_digit_or_negation_equivalence(self):
        self.assertEqual(normalize_text("  He\u0301LLO\nWorld! "), "héllo world!")
        for left, right in (("10", "1O"), ("-5", "5"), ("1.0", "10"),
                            ("go", "not go"), ("ok?", "ok!"),
                            ("10⁴", "104"), ("１０", "10")):
            self.assertNotEqual(normalize_text(left), normalize_text(right))
        with self.assertRaises(TypeError):
            normalize_text(None)


class AssignmentAlgorithmTests(unittest.TestCase):
    def test_global_assignment_matches_bruteforce_on_small_cost_matrices(self):
        # Deterministic exhaustive oracle for the pure-Python assignment helper.
        rng = random.Random(2026)
        for rows in range(1, 5):
            for _ in range(15):
                columns = rows + 1
                costs = [[rng.uniform(-0.2, 4.0) for _ in range(columns)]
                         for _ in range(rows)]
                matches = _minimum_assignment(costs)
                actual = sum(costs[row][column] for row, column in matches)
                expected = min(sum(costs[row][column] for row, column in enumerate(order))
                               for order in itertools.permutations(range(columns), rows))
                self.assertAlmostEqual(actual, expected)
                self.assertEqual(len(matches), rows)
                self.assertEqual(len({column for _, column in matches}), rows)
        self.assertEqual(_minimum_assignment([]), [])


if __name__ == "__main__":
    unittest.main()
