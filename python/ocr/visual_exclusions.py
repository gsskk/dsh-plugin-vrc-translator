"""Bounded, memory-only negative visual examples explicitly selected by a user.

An exclusion is evidence for the *same visible object*, never a player/speaker
identity. There is no OCR/text comparison, hash blacklist, fixed screen ROI,
capture, image/file persistence, network, model, or OSC access here. Callers pass
RGB crops they already hold; only ORB descriptors, points and crop dimensions
are retained. Different crops, large distance changes, textureless signs and
occlusion may not match. Prefer a missed exclusion to hiding unrelated content.

    exclusions = VisualExclusions()
    accepted = exclusions.add(selected_rgb_crop, now=time.monotonic())
    excluded = exclusions.matches(candidate_rgb_crop, now=time.monotonic())

Pass one nondecreasing, finite, nonnegative monotonic clock to both methods.
TTL is measured from explicit add, NOT refreshed by matches. Expiry is lazy on
add/matches; count reports the store at the last supplied time. clear() also
resets the clock baseline. Instances are intended for one caller/thread.
"""
from __future__ import annotations

from dataclasses import dataclass
import math
from numbers import Real

from bubble_detector import image_modules


MAX_SAMPLES = 16
TTL_SECONDS = 300.0
MAX_PIXELS = 4_000_000
MAX_SIDE = 640
MAX_FEATURES = 500
MIN_FEATURES = 40
MIN_INLIERS = 28
RATIO_THRESHOLD = 0.70
MAX_HAMMING_DISTANCE = 56
RANSAC_PIXELS = 3.0
MIN_INLIER_RATIO = 0.80
MIN_OVERLAP_SUPPORT = 0.35
GUIDED_PIXELS = 4.0
GUIDED_HAMMING_DISTANCE = 64


@dataclass(frozen=True)
class _Features:
    points: object
    descriptors: object
    width: int
    height: int


@dataclass(frozen=True)
class _Sample:
    features: _Features
    added_at: float


class VisualExclusions:
    """At most 16 feature-only samples, expiring 300 seconds after selection.

    Invalid image layout/type or invalid/backward time raises ValueError without
    changing state. Empty, oversized (>4M pixels), too small, or insufficiently
    textured crops return False. Larger valid crops are downsampled to max edge
    640 before ORB (at most 500 features). FIFO eviction only occurs on successful
    add. There is deliberately no text-only fallback when visual evidence fails.
    """

    def __init__(self):
        self._cv2, self._np = image_modules()
        self._orb = self._cv2.ORB_create(
            nfeatures=MAX_FEATURES, scaleFactor=1.2, nlevels=8,
            edgeThreshold=12, patchSize=31, fastThreshold=12)
        self._matcher = self._cv2.BFMatcher(self._cv2.NORM_HAMMING)
        self._samples: list[_Sample] = []
        self._last_now: float | None = None

    @property
    def count(self) -> int:
        """Number retained after the last add/matches time (no hidden clock)."""
        return len(self._samples)

    def clear(self) -> None:
        """Forget every feature sample and reset the monotonic-clock baseline."""
        self._samples.clear()
        self._last_now = None

    def _validate(self, rgb_crop, now) -> float:
        np = self._np
        if (not isinstance(rgb_crop, np.ndarray) or rgb_crop.dtype != np.uint8
                or rgb_crop.ndim != 3 or rgb_crop.shape[2] != 3):
            raise ValueError("Expected a uint8 RGB crop")
        if isinstance(now, bool) or not isinstance(now, Real):
            raise ValueError("now must be finite nonnegative monotonic seconds")
        try:
            timestamp = float(now)
        except (ValueError, OverflowError) as exc:
            raise ValueError("now must be finite nonnegative monotonic seconds") from exc
        if (not math.isfinite(timestamp) or timestamp < 0
                or (self._last_now is not None and timestamp < self._last_now)):
            raise ValueError("now must be finite nonnegative and nondecreasing")
        return timestamp

    def _advance(self, now: float) -> None:
        self._last_now = now
        self._samples = [sample for sample in self._samples
                         if now - sample.added_at < TTL_SECONDS]

    def _extract(self, rgb_crop) -> _Features | None:
        cv2, np = self._cv2, self._np
        height, width = rgb_crop.shape[:2]
        if min(height, width) < 32 or width * height > MAX_PIXELS:
            return None
        scale = min(1.0, MAX_SIDE / max(height, width))
        if scale < 1:
            rgb_crop = cv2.resize(
                rgb_crop, (max(1, round(width * scale)),
                           max(1, round(height * scale))),
                interpolation=cv2.INTER_AREA)
        gray = cv2.cvtColor(rgb_crop, cv2.COLOR_RGB2GRAY)
        height, width = gray.shape
        keypoints, descriptors = self._orb.detectAndCompute(gray, None)
        if descriptors is None or len(keypoints) < MIN_FEATURES:
            return None
        # Enforce our own hard cap even if an OpenCV build retains tied scores
        # beyond nfeatures. Keep point/descriptor rows aligned.
        keypoints = keypoints[:MAX_FEATURES]
        descriptors = descriptors[:MAX_FEATURES]
        # Copies ensure no caller-owned crop storage survives a public call.
        points = np.array([point.pt for point in keypoints], dtype=np.float32)
        if not self._spread(points, width, height, min_area=0.12):
            return None
        return _Features(points, descriptors.copy(), width, height)

    def _spread(self, points, width: int, height: int,
                *, min_area: float = 0.18) -> bool:
        """Require 2D support, not a few coincident glyphs or a border line."""
        cv2, np = self._cv2, self._np
        if len(points) < 4:
            return False
        span = np.ptp(points, axis=0)
        if span[0] < width * 0.50 or span[1] < height * 0.35:
            return False
        hull_area = cv2.contourArea(cv2.convexHull(points))
        if hull_area < width * height * min_area:
            return False
        # Anchor this grid to the evidence extent, NOT screen/crop positions:
        # translating an otherwise identical panel must not change occupancy.
        local = (points - points.min(axis=0)) / np.maximum(span, 1)
        cells = np.minimum((local * (4, 3)).astype(int), (3, 2))
        return len({(int(x), int(y)) for x, y in cells}) >= 6

    def add(self, rgb_crop, now: float) -> bool:
        """Retain an explicit negative example, or False for weak/bounded input."""
        timestamp = self._validate(rgb_crop, now)
        features = self._extract(rgb_crop)
        self._advance(timestamp)
        if features is None:
            return False
        self._samples.append(_Sample(features, timestamp))
        del self._samples[:-MAX_SAMPLES]
        return True

    def matches(self, rgb_crop, now: float) -> bool:
        """True only for strong descriptor AND spatially verified evidence."""
        timestamp = self._validate(rgb_crop, now)
        self._advance(timestamp)
        if not self._samples:
            return False
        features = self._extract(rgb_crop)
        if features is None:
            return False
        return any(self._same_object(sample.features, features)
                   for sample in self._samples)

    def _ratio_matches(self, source, target) -> dict[int, int]:
        result = {}
        for neighbors in self._matcher.knnMatch(source, target, k=2):
            if len(neighbors) != 2:
                continue
            first, second = neighbors
            if (first.distance <= MAX_HAMMING_DISTANCE
                    and first.distance < RATIO_THRESHOLD * second.distance):
                result[first.queryIdx] = first.trainIdx
        return result

    def _same_object(self, source: _Features, target: _Features) -> bool:
        cv2, np = self._cv2, self._np
        forward = self._ratio_matches(source.descriptors, target.descriptors)
        if len(forward) < MIN_INLIERS:
            return False
        backward = self._ratio_matches(target.descriptors, source.descriptors)
        pairs = [(i, j) for i, j in forward.items() if backward.get(j) == i]
        if len(pairs) < MIN_INLIERS:
            return False
        source_indices, target_indices = np.array(pairs, dtype=int).T
        src = source.points[source_indices]
        dst = target.points[target_indices]
        homography, mask = cv2.findHomography(
            src, dst, cv2.RANSAC, RANSAC_PIXELS,
            maxIters=2000, confidence=0.995)
        if homography is None or mask is None or not np.isfinite(homography).all():
            return False
        inliers = mask.ravel().astype(bool)
        count = int(inliers.sum())
        if count < MIN_INLIERS or count / len(pairs) < MIN_INLIER_RATIO:
            return False
        if (not self._spread(src[inliers], source.width, source.height)
                or not self._spread(dst[inliers], target.width, target.height)):
            return False
        try:
            inverse = np.linalg.inv(homography)
        except np.linalg.LinAlgError:
            return False
        # Require a plausible, nonmirrored, moderate transform across the crop,
        # not merely an unstable fit extrapolated from one short shared word.
        if (not self._plausible(homography, source.width, source.height)
                or not self._plausible(inverse, target.width, target.height)):
            return False
        projected = cv2.perspectiveTransform(src[inliers][None], homography)[0]
        returned = cv2.perspectiveTransform(dst[inliers][None], inverse)[0]
        if (np.quantile(np.linalg.norm(projected - dst[inliers], axis=1), .9) > 3
                or np.quantile(np.linalg.norm(returned - src[inliers], axis=1), .9) > 3):
            return False
        # Ratio tests deliberately discard ambiguous repeated features, which
        # also drops legitimate ORB scale-level duplicates. Only AFTER the strict
        # independent RANSAC evidence above, count additional mutual descriptor
        # matches within a tight bidirectional geometric gate. Both crops must
        # explain >=35% of features inside their common view; unmatched regions
        # outside it allow partial crops. No second homography is fitted here.
        mapped = cv2.perspectiveTransform(source.points[None], homography)[0]
        returned = cv2.perspectiveTransform(target.points[None], inverse)[0]
        forward_error = np.linalg.norm(mapped[:, None] - target.points[None, :], axis=2)
        backward_error = np.linalg.norm(source.points[:, None] - returned[None, :], axis=2)
        gate = ((forward_error <= GUIDED_PIXELS)
                & (backward_error <= GUIDED_PIXELS)).astype(np.uint8)
        guided_forward = {
            match.queryIdx: match.trainIdx
            for match in self._matcher.match(source.descriptors, target.descriptors, mask=gate)
            if match.distance <= GUIDED_HAMMING_DISTANCE}
        guided_backward = {
            match.queryIdx: match.trainIdx
            for match in self._matcher.match(target.descriptors, source.descriptors,
                                             mask=gate.T.copy())
            if match.distance <= GUIDED_HAMMING_DISTANCE}
        support = sum(guided_backward.get(j) == i for i, j in guided_forward.items())
        for own, other, projected_points in ((source, target, mapped),
                                             (target, source, returned)):
            visible = ((projected_points[:, 0] >= 0) & (projected_points[:, 0] < other.width)
                       & (projected_points[:, 1] >= 0) & (projected_points[:, 1] < other.height))
            if support / max(1, int(visible.sum())) < MIN_OVERLAP_SUPPORT:
                return False
        return True

    def _plausible(self, transform, width: int, height: int) -> bool:
        cv2, np = self._cv2, self._np
        corners = np.array([[0, 0], [width, 0], [width, height], [0, height]],
                           dtype=np.float32)
        denominators = corners @ transform[2, :2] + transform[2, 2]
        if (not np.isfinite(denominators).all()
                or np.any(np.abs(denominators) < 1e-8)
                or not (np.all(denominators > 0) or np.all(denominators < 0))):
            return False
        mapped = cv2.perspectiveTransform(corners[None], transform)[0]
        if not np.isfinite(mapped).all() or not cv2.isContourConvex(mapped):
            return False
        if cv2.contourArea(mapped, oriented=True) <= 0:
            return False
        edges = np.linalg.norm(np.roll(mapped, -1, axis=0) - mapped, axis=1)
        scales = edges / (width, height, width, height)
        return bool(np.all(scales >= 0.4) and np.all(scales <= 2.5)
                    and scales.max() / scales.min() <= 1.6)
