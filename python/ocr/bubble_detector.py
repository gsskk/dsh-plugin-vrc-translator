"""Experimental full-frame panel proposals, NOT a trained VRChat classifier.

No fixed ROI. Local appearance + text-like contrast only. World signs and
nameplates can still pass; downstream results must remain untrusted candidates.
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import os
import sys

ROOT = Path(__file__).resolve().parents[2]
OCR_DEPS = Path(os.environ.get("DSH_VRC_OCR_DEPS", str(ROOT / ".preview" / "ocr-deps")))


def image_modules():
    location = str(OCR_DEPS)
    if OCR_DEPS.is_dir() and location not in sys.path:
        sys.path.insert(0, location)
    import cv2
    import numpy as np
    cv2.setNumThreads(1)
    return cv2, np


@dataclass(frozen=True)
class Candidate:
    box: tuple[int, int, int, int]
    score: float
    source: str = "appearance"

    def normalized(self, width: int, height: int):
        x1, y1, x2, y2 = self.box
        return x1 / width, y1 / height, x2 / width, y2 / height


def overlap(a, b):
    area_a = max(0, a[2] - a[0]) * max(0, a[3] - a[1])
    area_b = max(0, b[2] - b[0]) * max(0, b[3] - b[1])
    intersection = max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))
    return intersection / max(1, area_a + area_b - intersection), intersection / max(1, min(area_a, area_b))


class BubbleDetector:
    """Bounded contour proposals on dark/edged panels with bright glyph structure.

    Deliberately conservative and replaceable: no confidence calibration, no
    claim that accepted panels are messages, no content-based nameplate blacklist.
    """

    def __init__(self, max_side=1280, max_candidates=8):
        if not 320 <= max_side <= 1920 or not 1 <= max_candidates <= 16:
            raise ValueError("Invalid detector budget")
        self.max_side, self.max_candidates = max_side, max_candidates

    def detect(self, rgb) -> list[Candidate]:
        cv2, np = image_modules()
        if not isinstance(rgb, np.ndarray) or rgb.dtype != np.uint8 or rgb.ndim != 3 or rgb.shape[2] != 3:
            raise ValueError("Expected uint8 RGB image")
        height, width = rgb.shape[:2]
        if min(height, width) < 24 or width * height > 40_000_000:
            return []
        scale = min(1.0, self.max_side / max(height, width))
        image = cv2.resize(rgb, (max(1, round(width * scale)), max(1, round(height * scale))), interpolation=cv2.INTER_AREA)
        gray = cv2.cvtColor(image, cv2.COLOR_RGB2GRAY)
        h, w = gray.shape
        kernel = np.ones((3, 3), np.uint8)
        masks = []
        for threshold in (85, 125, 165):
            dark = (gray < threshold).astype(np.uint8) * 255
            masks.append(cv2.morphologyEx(dark, cv2.MORPH_CLOSE, kernel))
        edges = cv2.Canny(gray, 45, 125)
        masks.append(cv2.morphologyEx(edges, cv2.MORPH_CLOSE, kernel))
        proposals = []
        contour_budget = 6000
        for mask in masks:
            contours, _ = cv2.findContours(mask, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
            for contour in sorted(contours, key=cv2.contourArea, reverse=True)[:1500]:
                contour_budget -= 1
                if contour_budget < 0:
                    break
                x, y, cw, ch = cv2.boundingRect(contour)
                area = cw * ch
                if (cw < 44 or ch < 16 or cw / ch < 1.35 or cw / ch > 22
                        or ch > h * 0.32 or cw > w * 0.92 or area > w * h * 0.20
                        or x <= 1 or y <= 1 or x + cw >= w - 1 or y + ch >= h - 1):
                    continue
                extent = cv2.contourArea(contour) / area
                if extent < 0.64:
                    continue
                perimeter = cv2.arcLength(contour, True)
                polygon = cv2.approxPolyDP(contour, 0.018 * perimeter, True)
                if not 4 <= len(polygon) <= 14:
                    continue
                margin = max(2, round(ch * 0.09))
                inner = gray[y + margin:y + ch - margin, x + margin:x + cw - margin]
                if inner.size < 100:
                    continue
                median = float(np.median(inner))
                ink = (inner > max(150, median + 36)).astype(np.uint8)
                ink_fraction = float(ink.mean())
                if not 0.008 <= ink_fraction <= 0.40:
                    continue
                count, _, stats, _ = cv2.connectedComponentsWithStats(ink, 8)
                glyph_area, glyph_count = 0, 0
                for component in stats[1:]:
                    gx, gy, gw, gh, ga = map(int, component)
                    if (2 <= ga <= inner.size * 0.14 and 2 <= gh <= inner.shape[0] * 0.90
                            and gw <= inner.shape[1] * 0.65):
                        glyph_area += ga
                        glyph_count += 1
                if glyph_count < 1 or glyph_area / inner.size < 0.006:
                    continue
                background = inner[ink == 0]
                spread = float(np.median(np.abs(background.astype(np.float32) - median))) if background.size else 255.0
                if spread > 46:
                    continue
                contrast = float(inner[ink != 0].mean()) - median
                if contrast < 38:
                    continue
                score = (0.30 * min(1.0, extent) + 0.25 * min(1.0, glyph_count / 6)
                         + 0.30 * min(1.0, contrast / 120) + 0.15 * max(0.0, 1 - spread / 46))
                if score < 0.55:
                    continue
                box = (max(0, round(x * width / w)), max(0, round(y * height / h)),
                       min(width, round((x + cw) * width / w)), min(height, round((y + ch) * height / h)))
                proposals.append(Candidate(box, round(score, 4)))
        accepted = []
        for proposal in sorted(proposals, key=lambda item: item.score, reverse=True):
            if any(overlap(proposal.box, old.box)[0] > 0.48 or overlap(proposal.box, old.box)[1] > 0.88 for old in accepted):
                continue
            accepted.append(proposal)
            if len(accepted) >= self.max_candidates:
                break
        return sorted(accepted, key=lambda item: (item.box[1], item.box[0]))
