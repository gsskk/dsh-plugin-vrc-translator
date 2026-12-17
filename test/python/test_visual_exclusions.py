"""Synthetic RGB arrays only: no capture, real screenshots, I/O or networking.

These fixtures exercise evidence gates, not real-world VRChat accuracy or any
player/speaker identity. Passing them is NOT a promise that every crop matches.
"""
import gc
import unittest
import weakref
from unittest.mock import patch

import _paths
from bubble_detector import image_modules
from visual_exclusions import MAX_FEATURES, MAX_SIDE, VisualExclusions

cv2, np = image_modules()


def panel(seed=17, text="WORLD", size=(480, 280)):
    """Distinctive, deterministic texture spread over a sign, plus shared text."""
    width, height = size
    rng = np.random.default_rng(seed)
    image = np.full((height, width, 3), (28, 36, 46), dtype=np.uint8)
    cv2.rectangle(image, (5, 5), (width - 6, height - 6), (130, 180, 205), 2)
    for y in range(20, height - 24, 35):
        for x in range(18, width - 24, 34):
            # Independently varying shapes avoid using a shared border/layout as
            # the distinguishing evidence. No random noise image is read/stored.
            points = rng.integers(-10, 12, (3, 2), dtype=np.int32) + (x, y)
            color = tuple(int(value) for value in rng.integers(75, 240, 3))
            cv2.polylines(image, [points.astype(np.int32)], True, color, 2)
            if rng.random() < .5:
                cv2.circle(image, (x + 10, y + 6), int(rng.integers(2, 6)), color, 1)
    cv2.rectangle(image, (130, 94), (350, 157), (20, 20, 25), -1)
    cv2.putText(image, text, (140, 138), cv2.FONT_HERSHEY_SIMPLEX,
                1.05, (245, 245, 245), 2, cv2.LINE_AA)
    return image


def positioned(image, x, y):
    canvas = np.full((400, 640, 3), 57, dtype=np.uint8)
    height, width = image.shape[:2]
    canvas[y:y + height, x:x + width] = image
    return canvas


class VisualExclusionsTests(unittest.TestCase):
    def setUp(self):
        self.crop = panel()
        self.exclusions = VisualExclusions()

    def remember(self, crop=None, now=0):
        self.assertTrue(self.exclusions.add(self.crop if crop is None else crop, now))

    def test_identical_crop_matches_without_modifying_input(self):
        before = self.crop.copy()
        self.remember()
        self.assertTrue(self.exclusions.matches(self.crop, now=1))
        np.testing.assert_array_equal(self.crop, before)
        self.assertEqual(self.exclusions.count, 1)

    def test_translation_inside_crop_not_fixed_roi(self):
        self.remember(positioned(self.crop, 12, 16))
        self.assertTrue(self.exclusions.matches(positioned(self.crop, 140, 100), 1))

    def test_moderate_scaling_up_and_down(self):
        self.remember()
        for index, factor in enumerate((.75, 1.3), start=1):
            with self.subTest(factor=factor):
                transformed = cv2.resize(self.crop, None, fx=factor, fy=factor,
                                         interpolation=cv2.INTER_LINEAR)
                self.assertTrue(self.exclusions.matches(transformed, index))

    def test_partial_crop_both_directions(self):
        partial = self.crop[15:260, 70:455].copy()
        self.remember()
        self.assertTrue(self.exclusions.matches(partial, 1))
        self.exclusions.clear()
        self.remember(partial)
        self.assertTrue(self.exclusions.matches(self.crop, 1))

    def test_mild_projective_view_change(self):
        self.remember()
        transform = np.array([[1, .02, 0], [.01, 1, 0], [.00002, .00003, 1]],
                             dtype=np.float64)
        transformed = cv2.warpPerspective(self.crop, transform, (480, 280))
        self.assertTrue(self.exclusions.matches(transformed, 1))

    def test_different_visual_signs_even_with_identical_short_word(self):
        self.remember()
        for timestamp, seed in enumerate((19, 93, 251, 764), start=1):
            with self.subTest(seed=seed):
                self.assertFalse(self.exclusions.matches(panel(seed, "WORLD"), timestamp))

    def test_different_text_and_texture_not_global_text_or_hash_cache(self):
        self.remember()
        self.assertFalse(self.exclusions.matches(panel(913, "HELLO"), 1))
        self.assertFalse(self.exclusions.matches(panel(214, "WORLD 2"), 2))

    def test_one_shared_text_patch_not_enough_spatial_evidence(self):
        self.remember()
        other = panel(901)
        other[80:175, 115:365] = self.crop[80:175, 115:365]
        self.assertFalse(self.exclusions.matches(other, 1))

    def test_small_shared_texture_is_not_whole_object_evidence(self):
        self.remember()
        other = panel(101)
        other[12:100, 12:120] = self.crop[12:100, 12:120]
        self.assertFalse(self.exclusions.matches(other, 1))

    def test_mirrored_or_unrelated_rearranged_sign_is_not_excluded(self):
        self.remember()
        self.assertFalse(self.exclusions.matches(self.crop[:, ::-1].copy(), 1))
        scrambled = np.roll(self.crop, self.crop.shape[1] // 2, axis=1)
        self.assertFalse(self.exclusions.matches(scrambled, 2))

    def test_blank_gradient_and_low_texture_rejected(self):
        blank = np.full_like(self.crop, 60)
        gradient = np.tile(np.arange(240, dtype=np.uint8), (140, 1))
        gradient = np.repeat(gradient[:, :, None], 3, axis=2)
        outline = blank.copy()
        cv2.rectangle(outline, (8, 8), (470, 270), (220, 220, 220), 1)
        for image in (blank, gradient, outline):
            with self.subTest(shape=image.shape):
                self.assertFalse(self.exclusions.add(image, 0))
                self.assertEqual(self.exclusions.count, 0)
        self.remember()
        self.assertFalse(self.exclusions.matches(blank, 1))

    def test_capacity_fifo_only_successful_add_evicts(self):
        self.remember()
        other = panel(352)
        for timestamp in range(1, 16):
            self.assertTrue(self.exclusions.add(other, timestamp))
        self.assertEqual(self.exclusions.count, 16)
        self.assertFalse(self.exclusions.add(np.zeros_like(other), 16))
        self.assertTrue(self.exclusions.matches(self.crop, 16))
        self.assertTrue(self.exclusions.add(other, 17))
        self.assertEqual(self.exclusions.count, 16)
        self.assertFalse(self.exclusions.matches(self.crop, 18))
        self.assertTrue(self.exclusions.matches(other, 18))

    def test_ttl_exact_boundary_matches_do_not_extend_selection(self):
        self.remember(now=10)
        self.assertTrue(self.exclusions.matches(self.crop, 309.999))
        self.assertEqual(self.exclusions.count, 1)
        self.assertFalse(self.exclusions.matches(self.crop, 310))
        self.assertEqual(self.exclusions.count, 0)

    def test_rejected_add_also_expires_old_samples(self):
        self.remember()
        self.assertFalse(self.exclusions.add(np.zeros_like(self.crop), 300))
        self.assertEqual(self.exclusions.count, 0)

    def test_clear_erases_features_and_resets_clock(self):
        self.remember(now=100)
        self.exclusions.clear()
        self.assertEqual(self.exclusions.count, 0)
        self.assertFalse(self.exclusions.matches(self.crop, 0))
        self.remember(now=0)

    def test_invalid_times_raise_without_advancing_or_expiring_state(self):
        self.remember(now=10)
        for timestamp in (True, None, "11", -1, float("nan"), float("inf"), 9):
            for method in (self.exclusions.add, self.exclusions.matches):
                with self.subTest(timestamp=timestamp, method=method.__name__):
                    with self.assertRaises(ValueError):
                        method(self.crop, timestamp)
                    self.assertEqual(self.exclusions.count, 1)
        self.assertTrue(self.exclusions.matches(self.crop, 10))

    def test_invalid_image_layout_raises_without_expiring_state(self):
        self.remember()
        for image in (None, [], self.crop[:, :, 0], self.crop.astype(float),
                      np.zeros((70, 80, 4), dtype=np.uint8)):
            for method in (self.exclusions.add, self.exclusions.matches):
                with self.subTest(method=method.__name__):
                    with self.assertRaises(ValueError):
                        method(image, 999)
                    self.assertEqual(self.exclusions.count, 1)
        self.assertTrue(self.exclusions.matches(self.crop, 0))

    def test_pixel_size_and_feature_budgets(self):
        # Reject >4M before doing any ORB work; empty/small crops fail closed.
        with patch.object(self.exclusions, "_orb") as orb:
            for image in (np.zeros((2000, 2001, 3), dtype=np.uint8),
                          np.zeros((0, 80, 3), dtype=np.uint8),
                          np.zeros((31, 100, 3), dtype=np.uint8)):
                self.assertFalse(self.exclusions.add(image, 0))
            orb.detectAndCompute.assert_not_called()
        large = cv2.resize(self.crop, (1440, 840), interpolation=cv2.INTER_NEAREST)
        self.remember(large)
        stored = self.exclusions._samples[0].features
        self.assertLessEqual(max(stored.width, stored.height), MAX_SIDE)
        self.assertLessEqual(len(stored.points), MAX_FEATURES)
        self.assertEqual(stored.descriptors.shape, (len(stored.points), 32))

    def test_hard_feature_cap_even_if_backend_exceeds_request(self):
        # OpenCV implementations may retain tied scores: the storage/matching
        # budget must not depend solely on the backend honoring nfeatures.
        points = [cv2.KeyPoint(float(x), float(y), 7)
                  for y in range(20, 270, 12) for x in range(20, 470, 12)]
        descriptors = np.zeros((len(points), 32), dtype=np.uint8)
        with patch.object(self.exclusions, "_orb") as orb:
            orb.detectAndCompute.return_value = (points, descriptors)
            self.remember()
        stored = self.exclusions._samples[0].features
        self.assertEqual(len(stored.points), MAX_FEATURES)
        self.assertEqual(len(stored.descriptors), MAX_FEATURES)
        np.testing.assert_array_equal(stored.points[-1], points[MAX_FEATURES - 1].pt)

    def test_only_features_retained_no_crop_reference(self):
        image = self.crop.copy()
        reference = weakref.ref(image)
        self.remember(image)
        del image
        gc.collect()
        self.assertIsNone(reference())
        stored = self.exclusions._samples[0].features
        self.assertEqual(stored.points.shape[1], 2)
        self.assertEqual(stored.descriptors.dtype, np.uint8)
        self.assertFalse(hasattr(stored, "image"))
        self.crop[:] = 0
        self.assertTrue(self.exclusions.matches(panel(), 1))


if __name__ == "__main__":
    unittest.main()
