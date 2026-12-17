"""Expose the local OCR runtime to direct and unittest-discovered tests."""
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
OCR = ROOT / "python" / "ocr"

if str(OCR) not in sys.path:
    sys.path.insert(0, str(OCR))
