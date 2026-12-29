"""On-demand interval statistics from k6 emissions and one-second queue scrapes."""

import json
import math
from collections import Counter
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from threading import Lock
from typing import Any, TypeGuard

from edgelab.web.runs import read_document
from edgelab.web.tail import JsonlTail


@dataclass
class _Depth:
    """Online population moments, retaining no individual samples."""

    count: int = 0
    mean: float = 0
    m2: float = 0

    def add(self, value: float) -> None:
        self.count += 1
        delta = value - self.mean
        self.mean += delta / self.count
        self.m2 += delta * (value - self.mean)


def _number(value: object) -> TypeGuard[float | int]:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and 0 <= value < 1e15
    )


def _seconds(value: object) -> float | None:
    if isinstance(value, str):
        try:
            stamp = datetime.fromisoformat(value)
            if stamp.tzinfo:
                return stamp.timestamp()
        except (ValueError, OverflowError, OSError):
            pass
    elif _number(value):
        return value
    return None


class Timeline:
    """Follow only the files of the selected repetition, independently of polling."""

    def __init__(self, path: Path) -> None:
        """Defer reading the large files until the operator opens the charts."""
        self.path = path
        self._lock = Lock()
        self.generator = JsonlTail(path / "generator.jsonl")
        self.sent: Counter[tuple[int, str, str]] = Counter()
        self.readers: dict[str, JsonlTail] = {}
        self.depths: dict[str, dict[tuple[int, str], _Depth]] = {}

    def read(self, manifest: dict, now: float) -> dict[str, Any]:
        """Return sparse rows, leaving gaps where there was no measurement."""
        anchor = _seconds(manifest.get("anchor"))
        period = manifest.get("period_seconds")
        if anchor is None or not _number(period) or period == 0:
            return {"period": None, "load": [], "queues": [], "behind": False}
        schedule = (manifest.get("parameters") or {}).get("logicalSchedule") or {}
        mono = _seconds(schedule.get("anchorMonotonicSeconds"))
        count = schedule.get("epochCount") or len(
            read_document(self.path / "trace.json", []).get("windows") or []
        )
        with self._lock:
            self._emissions(anchor, period, count)
            behind = self.generator.behind
            for file in sorted(self.path.glob("queue-samples-*.jsonl")):
                node = file.stem.removeprefix("queue-samples-")
                if node not in manifest.get("nodes", []) or file.is_symlink():
                    continue
                behind |= self._queue(file, node, anchor, mono, period, count)
            elapsed = now - anchor
            return {
                "behind": behind,
                "period": period,
                "elapsed": elapsed
                if elapsed >= 0 and (not count or elapsed < count * period)
                else None,
                "load": [[*key, n] for key, n in sorted(self.sent.items())],
                "queues": [
                    [i, node, fn, q.count, q.mean, math.sqrt(q.m2 / q.count)]
                    for node, values in self.depths.items()
                    for (i, fn), q in sorted(values.items())
                ],
            }

    def _emissions(self, anchor: float, period: float, count: int) -> None:
        rows = self.generator.read()
        if self.generator.restarted:
            self.sent.clear()
        for envelope in rows:
            try:
                row = json.loads(envelope["msg"])
                if (
                    row["event"] != "emitted"
                    or row["epoch"] < 0
                    or row.get("phase") == "warmup"
                ):
                    continue
                origin, fn = row["origin"], row["function"]
                at = _seconds(row["emittedAt"])
            except (KeyError, ValueError, TypeError):
                continue
            if at is None or not all(isinstance(k, str) and k for k in (origin, fn)):
                continue
            epoch = math.floor((at - anchor) / period)
            if epoch >= 0 and (not count or epoch < count):
                self.sent[epoch, origin, fn] += 1

    def _queue(
        self,
        file: Path,
        node: str,
        anchor: float,
        mono: float | None,
        period: float,
        count: int,
    ) -> bool:
        if node not in self.readers:
            self.readers[node] = JsonlTail(file, chunk_bytes=1024 * 1024)
            self.depths[node] = {}
        reader = self.readers[node]
        samples = reader.read()
        depth = self.depths[node]
        if reader.restarted:
            depth.clear()
        for sample in samples:
            if sample.get("measurementComplete") is False:
                continue
            started = _seconds(sample.get("startedMonotonicSeconds"))
            if mono is not None and started is not None:
                elapsed = started - mono
            else:
                wall = _seconds(sample.get("atUtc"))
                if wall is None:
                    continue
                elapsed = wall - anchor
            epoch = math.floor(elapsed / period)
            if epoch < 0 or (count and epoch >= count):
                continue
            for metric in sample.get("samples") or []:
                if (
                    not isinstance(metric, dict)
                    or metric.get("name") != "sync_queue_depth"
                ):
                    continue
                value, labels = metric.get("value"), metric.get("labels") or {}
                if not _number(value) or not isinstance(labels, dict):
                    continue
                fn = labels.get("function", "")
                if isinstance(fn, str):
                    depth.setdefault((epoch, fn), _Depth()).add(value)
        return reader.behind
