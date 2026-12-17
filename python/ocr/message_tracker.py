"""Local, standard-library-only lifecycle tracking for OCR chat bubbles.

This module consumes text and normalized boxes; it never captures images, opens
files, calls a network/model/OSC endpoint, or identifies a person. ``track_id``
is only a short-lived visual-bubble association, NOT a player/speaker ID.

Typical use::

    tracker = MessageTracker()
    tracker.remember_self("An explicitly typed, sufficiently long message", now=0)
    tracker.update([Observation((.1, .1, .4, .2), "hello", .95)], now=0)
    events = tracker.update(
        [Observation((.12, .1, .42, .2), "hello", .95)], now=.5)

Every event is delivered, including self echoes; consumers choose how to display
``self_echo``. New messages use kind ``new`` or ``self_echo``. Later stable text
changes use kind ``revision`` with ``previous_text`` (and may also have
``self_echo=True``). Revisions describe OCR/visual content, never authorship.

Association is bounded by geometry and time, not a global text cache. Distinct
simultaneous boxes with identical text remain distinct. An exact stable text
change, including a digit, punctuation, or negation, creates a revision; fuzzy
text similarity is deliberately NOT used. Completely overlapping bubbles,
instantaneous teleports beyond the spatial gate, and replacement bubbles in
exactly the same place cannot be disambiguated without more sensor evidence.

Both public time-taking methods require finite, nonnegative monotonic seconds.
A backward/nonfinite time or invalid input raises before changing tracker state.
Repeated calls at the same time cannot increase stability observation counts.
Call ``update([], now)`` to age state even when no bubbles are visible. Expiry is
lazy on public calls, and both track and self-text stores have hard size bounds.
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
import math
from numbers import Real
from typing import Iterable, Literal
import unicodedata


Box = tuple[float, float, float, float]
EventKind = Literal["new", "revision", "self_echo"]


def _number(value: object, name: str, *, minimum: float = 0.0,
            maximum: float | None = None) -> float:
    if isinstance(value, bool) or not isinstance(value, Real):
        raise TypeError(f"{name} must be a real number (not bool)")
    try:
        result = float(value)
    except (OverflowError, ValueError) as exc:
        raise ValueError(f"{name} must be finite") from exc
    if not math.isfinite(result) or result < minimum:
        raise ValueError(f"{name} must be finite and >= {minimum}")
    if maximum is not None and result > maximum:
        raise ValueError(f"{name} must be <= {maximum}")
    return result


def _integer(value: object, name: str, minimum: int, maximum: int) -> None:
    if isinstance(value, bool) or not isinstance(value, int):
        raise TypeError(f"{name} must be an integer (not bool)")
    if not minimum <= value <= maximum:
        raise ValueError(f"{name} must be in [{minimum}, {maximum}]")


def _display_text(text: str) -> str:
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    return " ".join(unicodedata.normalize("NFC", text).split())


def normalize_text(text: str) -> str:
    """NFC + collapsed whitespace + casefold; retain punctuation/digits/negation.

    No spell correction, edit-distance equivalence, punctuation stripping, or
    confusable-letter/digit replacement is performed. Compatibility folding is
    deliberately avoided: e.g. ``10⁴`` must NOT become ``104``. Exact equality
    therefore also preserves full-width versus ASCII numeric representations.
    """
    return _display_text(text).casefold()


@dataclass(frozen=True)
class Observation:
    """One detected bubble, with nonempty-area normalized XYXY coordinates.

    Confidence must be in [0, 1]. Empty/whitespace text is valid but ignored by
    the tracker, as are observations below its configured confidence threshold.
    """

    box: Box
    text: str
    confidence: float

    def __post_init__(self) -> None:
        if not isinstance(self.box, (tuple, list)) or len(self.box) != 4:
            raise ValueError("box must contain four normalized XYXY coordinates")
        box = tuple(_number(v, f"box[{i}]", maximum=1.0)
                    for i, v in enumerate(self.box))
        if box[0] >= box[2] or box[1] >= box[3]:
            raise ValueError("box must have x1 < x2 and y1 < y2")
        if not isinstance(self.text, str):
            raise TypeError("text must be a string")
        object.__setattr__(self, "box", box)
        object.__setattr__(self, "confidence",
                           _number(self.confidence, "confidence", maximum=1.0))


@dataclass(frozen=True)
class TrackerConfig:
    """Conservative defaults. Stability cannot be weakened below 2 hits/0.5 s.

    ``self_min_chars`` counts Unicode alphanumeric characters in both original
    and normalized text (the smaller count), not whitespace or punctuation.
    Only explicit remembered sends at/before a candidate's first sighting can
    match; remembering text never retroactively reclassifies events.
    """

    stable_seconds: float = 0.5
    min_observations: int = 2
    max_observation_gap: float = 1.0
    track_ttl: float = 3.0
    min_confidence: float = 0.55
    max_center_distance: float = 0.30
    self_echo_ttl: float = 20.0
    self_min_chars: int = 16
    max_tracks: int = 64
    max_self_messages: int = 32
    max_observations: int = 128
    max_text_chars: int = 4096

    def __post_init__(self) -> None:
        for name, minimum, maximum in (
            ("stable_seconds", 0.5, None),
            ("max_observation_gap", 0.001, None),
            ("track_ttl", 0.5, None),
            ("min_confidence", 0.0, 1.0),
            ("max_center_distance", 0.001, math.sqrt(2.0)),
            ("self_echo_ttl", 0.001, None),
        ):
            object.__setattr__(self, name, _number(
                getattr(self, name), name, minimum=minimum, maximum=maximum))
        for name, minimum, maximum in (
            ("min_observations", 2, 1000),
            ("self_min_chars", 12, 65536),
            ("max_tracks", 1, 512),
            ("max_self_messages", 1, 4096),
            ("max_observations", 1, 1024),
            ("max_text_chars", 16, 65536),
        ):
            _integer(getattr(self, name), name, minimum, maximum)
        if self.track_ttl < self.max_observation_gap:
            raise ValueError("track_ttl must be >= max_observation_gap")
        if self.self_min_chars > self.max_text_chars:
            raise ValueError("self_min_chars must be <= max_text_chars")


@dataclass(frozen=True)
class MessageEvent:
    """Immutable stable content event, not an identity or speaker assertion.

    ``revision`` starts at 1 for each track. ``first_seen`` is the start of the
    current exact-text stability run; confidence is its mean distinct-time
    confidence. ``previous_text`` is populated only for kind ``revision``.
    """

    kind: EventKind
    track_id: int
    revision: int
    text: str
    previous_text: str | None
    box: Box
    confidence: float
    first_seen: float
    emitted_at: float
    observations: int
    self_echo: bool


@dataclass
class _Candidate:
    text: str
    normalized: str
    first_seen: float
    last_counted: float
    count: int
    confidence_sum: float


@dataclass
class _Track:
    track_id: int
    box: Box
    last_seen: float
    candidate: _Candidate
    committed_text: str | None = None
    committed_normalized: str | None = None
    revision: int = 0


@dataclass(frozen=True)
class _Prepared:
    observation: Observation
    text: str
    normalized: str


def _geometry(box: Box) -> tuple[float, float, float, float, float]:
    width, height = box[2] - box[0], box[3] - box[1]
    return ((box[0] + box[2]) / 2, (box[1] + box[3]) / 2,
            width, height, math.hypot(width, height))


def _association_cost(track: _Track, item: _Prepared,
                      max_distance: float) -> float:
    """Only spatially plausible edges are allowed; text is a small exact bonus."""
    old, new = track.box, item.observation.box
    ax, ay, aw, ah, ad = _geometry(old)
    bx, by, bw, bh, bd = _geometry(new)
    scale_ratio = max(aw / bw, bw / aw, ah / bh, bh / ah)
    if scale_ratio > 5.0:
        return 1000.0
    intersection = (max(0.0, min(old[2], new[2]) - max(old[0], new[0]))
                    * max(0.0, min(old[3], new[3]) - max(old[1], new[1])))
    # Avoid area underflow for valid but extremely small normalized boxes.
    union = aw * ah + bw * bh - intersection
    iou = intersection / union if union > 0.0 else 0.0
    distance = math.hypot(ax - bx, ay - by)
    gate = min(max_distance, 0.12 + 0.75 * max(ad, bd))
    exact = item.normalized in (track.candidate.normalized,
                               track.committed_normalized)
    # Text changes may be revisions, but lack of overlap needs stronger geometry.
    allowed_distance = gate if exact else 0.65 * gate
    if distance > allowed_distance and iou < 0.10:
        return 1000.0
    scale_penalty = math.log(scale_ratio) / math.log(5.0)
    return (0.55 * (1.0 - iou) + 0.35 * min(distance / gate, 1.0)
            + 0.10 * scale_penalty - (0.12 if exact else 0.0))


def _minimum_assignment(costs: list[list[float]]) -> list[tuple[int, int]]:
    """Rectangular Hungarian assignment (rows <= columns), with dummy columns.

    Global spatial assignment avoids an early greedy match stealing the only
    plausible observation of another nearby bubble. All state remains bounded.
    """
    rows = len(costs)
    if not rows:
        return []
    columns = len(costs[0])
    u, v = [0.0] * (rows + 1), [0.0] * (columns + 1)
    p, way = [0] * (columns + 1), [0] * (columns + 1)
    for row in range(1, rows + 1):
        p[0] = row
        current_column = 0
        minimum = [math.inf] * (columns + 1)
        used = [False] * (columns + 1)
        while True:
            used[current_column] = True
            current_row = p[current_column]
            delta, next_column = math.inf, 0
            for column in range(1, columns + 1):
                if used[column]:
                    continue
                reduced = (costs[current_row - 1][column - 1]
                           - u[current_row] - v[column])
                if reduced < minimum[column]:
                    minimum[column] = reduced
                    way[column] = current_column
                if minimum[column] < delta:
                    delta, next_column = minimum[column], column
            for column in range(columns + 1):
                if used[column]:
                    u[p[column]] += delta
                    v[column] -= delta
                else:
                    minimum[column] -= delta
            current_column = next_column
            if p[current_column] == 0:
                break
        while True:
            previous = way[current_column]
            p[current_column] = p[previous]
            current_column = previous
            if current_column == 0:
                break
    return [(p[column] - 1, column - 1)
            for column in range(1, columns + 1) if p[column]]


class MessageTracker:
    """Single-threaded, bounded visual-bubble tracker with exact-text stability.

    Invalid batches are rejected atomically. On capacity pressure, unseen pending
    tracks are evicted first, then least-recently-seen unmatched stable tracks;
    matched tracks are retained. Excess observations prefer higher confidence.
    Thus temporary loss of continuity is possible under overload, not silent
    global content deduplication. No history of emitted messages is retained.
    """

    def __init__(self, config: TrackerConfig | None = None) -> None:
        if config is not None and not isinstance(config, TrackerConfig):
            raise TypeError("config must be TrackerConfig or None")
        self.config = config if config is not None else TrackerConfig()
        self._tracks: dict[int, _Track] = {}
        self._self_texts: OrderedDict[str, float] = OrderedDict()
        self._last_now: float | None = None
        self._next_track_id = 1
        self._current_boxes: tuple[tuple[int, Box], ...] = ()

    @property
    def current_boxes(self) -> tuple[tuple[int, Box], ...]:
        """Boxes observed in the last successful update, not historical event boxes.

        An empty update clears this snapshot; remember_self does not rewrite it.
        These remain temporary visual associations, never player identities.
        """
        return self._current_boxes

    @property
    def active_track_count(self) -> int:
        return len(self._tracks)

    @property
    def remembered_self_count(self) -> int:
        return len(self._self_texts)

    def _validate_now(self, now: float) -> float:
        value = _number(now, "now")
        if self._last_now is not None and value < self._last_now:
            raise ValueError("now must not move backwards; use monotonic seconds")
        return value

    def _prepare_text(self, text: str) -> tuple[str, str]:
        if not isinstance(text, str):
            raise TypeError("text must be a string")
        if len(text) > self.config.max_text_chars:
            raise ValueError("text exceeds max_text_chars")
        display = _display_text(text)
        normalized = display.casefold()
        # NFC/casefold can expand characters; bound what is actually retained.
        if max(len(display), len(normalized)) > self.config.max_text_chars:
            raise ValueError("normalized text exceeds max_text_chars")
        return display, normalized

    def _advance(self, now: float) -> None:
        self._last_now = now
        expired = [key for key, track in self._tracks.items()
                   if now - track.last_seen > self.config.track_ttl]
        for key in expired:
            del self._tracks[key]
        while self._self_texts:
            text, sent_at = next(iter(self._self_texts.items()))
            if now - sent_at <= self.config.self_echo_ttl:
                break
            del self._self_texts[text]

    def remember_self(self, text: str, now: float) -> bool:
        """Register an explicitly typed send, NOT inferred authorship.

        Return False (without storing text) for fewer than ``self_min_chars``
        Unicode alphanumeric characters in either original or normalized text;
        casefold expansion cannot turn a short send into an eligible long one.
        Matching requires exact normalization, including punctuation, a recent
        send, and send time <= first sighting.
        A match is only a content-replay hint; another person may say the same
        long text. Events are marked, never discarded. This is not a player ID.
        """
        now = self._validate_now(now)
        _, normalized = self._prepare_text(text)
        self._advance(now)
        meaningful_chars = min(sum(character.isalnum() for character in text),
                               sum(character.isalnum() for character in normalized))
        if meaningful_chars < self.config.self_min_chars:
            return False
        self._self_texts.pop(normalized, None)
        self._self_texts[normalized] = now
        while len(self._self_texts) > self.config.max_self_messages:
            self._self_texts.popitem(last=False)
        return True

    def _is_self_echo(self, candidate: _Candidate, now: float) -> bool:
        sent_at = self._self_texts.get(candidate.normalized)
        return (sent_at is not None and sent_at <= candidate.first_seen
                and now - sent_at <= self.config.self_echo_ttl)

    def _observe(self, track: _Track, item: _Prepared,
                 now: float) -> MessageEvent | None:
        candidate = track.candidate
        if (candidate.normalized != item.normalized
                or now - track.last_seen > self.config.max_observation_gap):
            candidate = _Candidate(item.text, item.normalized, now, now,
                                   1, item.observation.confidence)
            track.candidate = candidate
        else:
            candidate.text = item.text
            if now > candidate.last_counted:
                candidate.count += 1
                candidate.confidence_sum += item.observation.confidence
                candidate.last_counted = now
        track.box = item.observation.box
        track.last_seen = now
        if (candidate.normalized == track.committed_normalized
                or candidate.count < self.config.min_observations
                or now - candidate.first_seen + 1e-9 < self.config.stable_seconds):
            return None
        previous = track.committed_text
        self_echo = self._is_self_echo(candidate, now)
        kind: EventKind = "revision" if previous is not None else (
            "self_echo" if self_echo else "new")
        track.revision += 1
        track.committed_text = candidate.text
        track.committed_normalized = candidate.normalized
        return MessageEvent(
            kind=kind, track_id=track.track_id, revision=track.revision,
            text=candidate.text, previous_text=previous, box=track.box,
            confidence=candidate.confidence_sum / candidate.count,
            first_seen=candidate.first_seen, emitted_at=now,
            observations=candidate.count, self_echo=self_echo,
        )

    def update(self, observations: Iterable[Observation],
               now: float) -> list[MessageEvent]:
        """Return only newly stable new/revision/self_echo events for this batch.

        Each iterable item must be an Observation. Oversize batches/text, invalid
        time, or invalid item types raise before expiry, counters, or history
        change. Inputs are bounded during iteration, including generators.
        """
        now = self._validate_now(now)
        prepared: list[_Prepared] = []
        for index, observation in enumerate(observations):
            if index >= self.config.max_observations:
                raise ValueError("batch exceeds max_observations")
            if not isinstance(observation, Observation):
                raise TypeError("observations must contain only Observation values")
            display, normalized = self._prepare_text(observation.text)
            if normalized and observation.confidence >= self.config.min_confidence:
                prepared.append(_Prepared(observation, display, normalized))
        self._advance(now)
        tracks = sorted(self._tracks.values(), key=lambda track: track.track_id)
        count = len(prepared)
        costs = [[_association_cost(track, item, self.config.max_center_distance)
                  for item in prepared] + [1.1] * len(tracks)
                 for track in tracks]
        matched_tracks: set[int] = set()
        matched_observations: set[int] = set()
        events: list[MessageEvent] = []
        for track_index, observation_index in _minimum_assignment(costs):
            if observation_index >= count or costs[track_index][observation_index] >= 1.1:
                continue
            track = tracks[track_index]
            matched_tracks.add(track.track_id)
            matched_observations.add(observation_index)
            event = self._observe(track, prepared[observation_index], now)
            if event is not None:
                events.append(event)
        unmatched = [item for index, item in enumerate(prepared)
                     if index not in matched_observations]
        unmatched.sort(key=lambda item: (-item.observation.confidence,
                                         item.observation.box, item.normalized))
        evictable = sorted(
            (track for track in tracks if track.track_id not in matched_tracks),
            key=lambda track: (track.committed_text is not None,
                               track.last_seen, track.track_id))
        needed = min(len(unmatched), self.config.max_tracks - len(matched_tracks))
        eviction_count = max(0, len(self._tracks) + needed - self.config.max_tracks)
        for track in evictable[:eviction_count]:
            del self._tracks[track.track_id]
        available = self.config.max_tracks - len(self._tracks)
        for item in unmatched[:available]:
            track_id = self._next_track_id
            self._next_track_id += 1
            self._tracks[track_id] = _Track(
                track_id=track_id, box=item.observation.box, last_seen=now,
                candidate=_Candidate(item.text, item.normalized, now, now,
                                     1, item.observation.confidence))
            matched_tracks.add(track_id)
        self._current_boxes = tuple((track_id, self._tracks[track_id].box)
                                    for track_id in sorted(matched_tracks))
        events.sort(key=lambda event: event.track_id)
        return events
