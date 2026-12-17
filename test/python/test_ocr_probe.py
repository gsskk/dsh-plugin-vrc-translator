"""Pipeline tests use generated images/fake OCR; never capture a desktop."""
from dataclasses import replace
import json
import unittest
from unittest.mock import Mock, patch

import _paths
from bubble_detector import Candidate, image_modules
from local_ocr import TextResult
from ocr_probe import Processor, ProcessingInterrupted, Worker, current_crop, summary

image_modules()
from PIL import Image


class FakeEngine:
    def __init__(self, text="Hello world", confidence=.99):
        self.text, self.confidence = text, confidence
        self.calls = self.cache_hits = 0
        self.closed = False
    def read(self, image):
        self.calls += 1
        return TextResult(self.text, self.confidence, 1, 1.0)
    def close(self):
        self.closed = True


class FakeDetector:
    def __init__(self):
        self.boxes = [Candidate((100, 100, 400, 180), .9)]
    def detect(self, image):
        return self.boxes


class ProcessorTests(unittest.TestCase):
    def setUp(self):
        self.detector, self.engine = FakeDetector(), FakeEngine()
        self.processor = Processor(self.detector, self.engine)
        self.image = Image.new("RGB", (1280, 720), (50, 50, 50))
    def tearDown(self):
        self.processor.close()
    def at(self, value):
        with patch("ocr_probe.time.monotonic", return_value=value):
            return self.processor.process(self.image)

    def test_stability_and_no_repeated_events(self):
        self.assertEqual(self.at(0).event_count, 0)
        stable = self.at(.6)
        self.assertEqual(stable.event_count, 1)
        self.assertEqual(len(stable.history), 1)
        self.detector.boxes = [Candidate((180, 110, 500, 200), .9)]
        moved = self.at(1.2)
        self.assertEqual(moved.event_count, 1)
        self.assertEqual(moved.active_tracks, 1)

    def test_revision_updates_row_not_new_turn(self):
        self.at(0)
        self.at(.6)
        self.engine.text = "Hello world, not tonight"
        self.at(1.2)
        revised = self.at(1.8)
        self.assertEqual(revised.event_count, 2)
        self.assertEqual(revised.revision_count, 1)
        self.assertEqual(len(revised.history), 1)
        self.assertEqual(revised.history[0].revision, 2)
        self.assertEqual(revised.history[0].previous_text, "Hello world")

    def test_low_confidence_visible_but_not_emitted(self):
        self.engine.confidence = .5
        self.at(0)
        report = self.at(.6)
        self.assertEqual(len(report.candidates), 1)
        self.assertEqual(report.event_count, 0)

    def test_identical_text_two_panels_remains_two(self):
        self.detector.boxes.append(Candidate((700, 400, 1000, 480), .9))
        self.at(0)
        report = self.at(.6)
        self.assertEqual(report.event_count, 2)
        self.assertEqual(len(report.history), 2)

    def test_self_echo_only_explicit_recent_long_text(self):
        self.engine.text = "This is a sufficiently long message I submitted."
        with patch("ocr_probe.time.monotonic", return_value=0):
            self.assertTrue(self.processor.remember_self(self.engine.text))
        self.at(.1)
        report = self.at(.7)
        self.assertEqual(report.self_echo_count, 1)
        self.assertTrue(report.history[0].self_echo)

    def test_empty_detection_ages_tracks(self):
        self.at(0)
        self.at(.6)
        self.detector.boxes = []
        report = self.at(7)
        self.assertEqual(report.active_tracks, 0)
        self.assertEqual(len(report.history), 1)

    def test_summary_contains_no_chat_or_image(self):
        self.at(0)
        report = self.at(.6)
        payload = json.dumps(summary(report))
        self.assertNotIn(self.engine.text, payload)
        for name in ("llm_calls", "osc_sends", "saved_images", "uploaded_images", "saved_transcripts"):
            self.assertEqual(summary(report)[name], 0)

    def test_exclusion_crop_uses_current_moved_box_not_old_event(self):
        self.image.paste((255, 0, 0), (100, 100, 400, 180))
        self.at(0)
        old = self.at(.6)
        track = old.history[0].track_id
        self.detector.boxes = [Candidate((200, 110, 500, 190), .9)]
        self.image.paste((0, 255, 0), (200, 110, 500, 190))
        moved = self.at(1.2)
        self.assertEqual(moved.event_count, 1)
        self.assertEqual(moved.history[0].box, old.history[0].box)
        crop = current_crop(moved, track)
        self.assertEqual(crop.getpixel((0, 0)), (0, 255, 0))
        self.detector.boxes = []
        self.assertIsNone(current_crop(self.at(1.8), track))

    def test_visual_exclusion_skips_ocr_before_text_is_read(self):
        from bubble_detector import image_modules
        _, np = image_modules()
        pixels = np.random.default_rng(42).integers(0, 256, (80, 300, 3), dtype=np.uint8)
        self.image.paste(Image.fromarray(pixels), (100, 100))
        self.at(0)
        report = self.at(.6)
        sample = current_crop(report, report.history[0].track_id)
        with patch("ocr_probe.time.monotonic", return_value=.8):
            self.assertTrue(self.processor.add_visual_exclusion(sample))
        calls = self.engine.calls
        self.engine.text = "Different partial OCR length cannot affect visual match"
        excluded = self.at(1.2)
        self.assertTrue(excluded.candidates[0].ignored)
        self.assertEqual(self.engine.calls, calls)
        self.assertEqual(excluded.visual_exclusion_count, 1)
        self.processor.close()
        self.assertEqual(self.processor.visual_exclusions.count, 0)

    def test_cancel_before_work_does_not_read(self):
        with self.assertRaises(ProcessingInterrupted):
            self.processor.process(self.image, interrupted=lambda: True)
        self.assertEqual(self.engine.calls, 0)
        self.assertEqual(self.processor.tracker.active_track_count, 0)

    def test_cancel_during_ocr_skips_later_candidates_and_commit(self):
        self.detector.boxes.append(Candidate((700, 400, 1000, 480), .9))
        interrupted = []
        original = self.engine.read
        def read(image):
            result = original(image)
            interrupted.append(True)
            return result
        self.engine.read = read
        with self.assertRaises(ProcessingInterrupted):
            self.processor.process(self.image, interrupted=lambda: bool(interrupted))
        self.assertEqual(self.engine.calls, 1)
        self.assertEqual(self.processor.tracker.active_track_count, 0)
        self.assertEqual(self.processor.event_count, 0)

    def test_ignore_text_is_explicit_bounded_and_no_new_events(self):
        self.at(0)
        self.at(.6)
        self.processor.ignore_text(self.engine.text)
        self.assertEqual(len(self.processor.history), 0)
        report = self.at(1.2)
        self.assertTrue(report.candidates[0].ignored)
        self.assertEqual(report.event_count, 1)
        self.assertFalse(report.history)
        for index in range(80):
            self.processor.ignore_text(f"World sign {index}")
        self.assertEqual(len(self.processor.ignored_texts), 64)

    def test_worker_stop_requests_capture_shutdown_without_waiting_for_ocr(self):
        from unittest.mock import Mock
        worker = Worker(None, None)
        worker.capture = Mock()
        worker.stop()
        worker.capture.request_stop.assert_called_once()
        self.assertTrue(worker.cancel.is_set())

    def test_worker_pause_clears_preview_and_resumes_explicitly(self):
        worker = Worker(None, None)
        worker.report = object()
        worker.set_paused(True)
        self.assertTrue(worker.interrupted())
        self.assertIsNone(worker.latest())
        worker.set_paused(False)
        self.assertFalse(worker.interrupted())

    def test_close_clears_local_history_and_engine(self):
        self.at(0)
        self.at(.6)
        self.processor.close()
        self.assertFalse(self.processor.history)
        self.assertTrue(self.engine.closed)


class WorkerTests(unittest.TestCase):
    def test_worker_forwards_border_option_to_capture_without_changing_default(self):
        for kwargs in ({}, {"draw_border": False}, {"draw_border": True}):
            with self.subTest(kwargs=kwargs):
                windows, target = Mock(), object()
                worker = Worker(windows, target, **kwargs)
                expected = kwargs.get("draw_border", False)
                self.assertIs(worker.draw_border, expected)
                processor, capture = Mock(), Mock()
                capture.start.side_effect = worker.cancel.set
                capture_class, image_class = object(), object()
                with patch("ocr_probe.Processor", return_value=processor), \
                     patch("ocr_probe.capture_dependencies", return_value=(capture_class, image_class)), \
                     patch("ocr_probe.Capture", return_value=capture) as factory:
                    worker.run()
                factory.assert_called_once_with(windows, target, capture_class, image_class, interval=0.5,
                                                stop_signal=worker.cancel, pause_signal=worker.paused,
                                                draw_border=expected)
                capture.start.assert_called_once_with()
                capture.stop.assert_called_once_with()
                processor.close.assert_called_once_with()
                self.assertIsNone(worker.failure)
                self.assertIsNone(worker.capture)

    def test_worker_keeps_borderless_start_error_without_retrying(self):
        worker = Worker(Mock(), object())
        processor, capture = Mock(), Mock()
        capture.start.side_effect = RuntimeError("borderless unsupported")
        with patch("ocr_probe.Processor", return_value=processor), \
             patch("ocr_probe.capture_dependencies", return_value=(object(), object())), \
             patch("ocr_probe.Capture", return_value=capture) as factory:
            worker.run()
        self.assertIs(factory.call_args.kwargs["draw_border"], False)
        factory.assert_called_once()
        capture.start.assert_called_once_with()
        capture.stop.assert_called_once_with()
        self.assertEqual(worker.failure, "borderless unsupported")


if __name__ == "__main__":
    unittest.main()
