"""Generated images only. These tests do NOT establish VRChat accuracy."""
import unittest

import _paths
from bubble_detector import BubbleDetector, image_modules, overlap

cv2, np = image_modules()


def scene(boxes=(), size=(1280, 720), text="Hello world"):
    width, height = size
    image = np.full((height, width, 3), (150, 175, 190), dtype=np.uint8)
    for x1, y1, x2, y2 in boxes:
        cv2.rectangle(image, (x1, y1), (x2, y2), (28, 38, 48), -1)
        cv2.rectangle(image, (x1, y1), (x2, y2), (110, 200, 220), 2)
        cv2.putText(image, text, (x1 + 14, y1 + min(40, y2 - y1 - 10)), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (245, 245, 245), 2)
    return image


class DetectorTests(unittest.TestCase):
    def test_no_text_no_candidate(self):
        self.assertEqual(BubbleDetector().detect(scene()), [])

    def test_dark_rectangle_without_text_rejected(self):
        image = scene()
        cv2.rectangle(image, (200, 150), (500, 250), (25, 25, 25), -1)
        self.assertEqual(BubbleDetector().detect(image), [])

    def test_text_without_panel_is_not_a_bubble(self):
        image = scene()
        cv2.putText(image, "World label", (250, 250), cv2.FONT_HERSHEY_SIMPLEX, 1, (255, 255, 255), 2)
        self.assertEqual(BubbleDetector().detect(image), [])

    def test_panel_detected_at_different_positions(self):
        detector = BubbleDetector()
        for box in [(100, 100, 420, 170), (750, 400, 1070, 470), (420, 240, 740, 310)]:
            result = detector.detect(scene([box]))
            self.assertTrue(any(overlap(item.box, box)[0] > 0.85 for item in result), (box, result))

    def test_two_panels_not_collapsed(self):
        boxes = [(100, 100, 420, 170), (750, 400, 1070, 470)]
        result = BubbleDetector().detect(scene(boxes))
        self.assertEqual(len(result), 2)

    def test_resize_coordinates_return_to_original_frame(self):
        box = (300, 300, 950, 440)
        image = scene([box], size=(2560, 1440))
        result = BubbleDetector().detect(image)
        self.assertTrue(any(overlap(item.box, box)[0] > 0.85 for item in result), result)
        for item in result:
            normalized = item.normalized(2560, 1440)
            self.assertTrue(all(0 <= value <= 1 for value in normalized))

    def test_candidate_count_bounded(self):
        image = scene([(x, y, x + 200, y + 55) for y in (50, 200, 350, 500) for x in (50, 370, 690, 1010)])
        self.assertLessEqual(len(BubbleDetector(max_candidates=3).detect(image)), 3)

    def test_invalid_inputs(self):
        with self.assertRaises(ValueError):
            BubbleDetector().detect(np.zeros((100, 100), dtype=np.uint8))
        with self.assertRaises(ValueError):
            BubbleDetector(max_candidates=0)


if __name__ == "__main__":
    unittest.main()
