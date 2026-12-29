"""Planned traffic per interval, and request outcomes as they arrive."""

import json
import math
import re
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, TypeGuard
from urllib.parse import urlsplit

# The report takes megabytes; the counts are near its start, at its first level.
COUNT = re.compile(r'^  "(planned|emitted|completed|errors|censored)": (\d+)', re.M)
COUNT_BYTES = 1024 * 1024


def planned(
    epoch: dict[str, Any], flow_quantum: float, *, cloud: str = "cloud"
) -> dict[str, Any]:
    """Return what one interval's plans send where, in requests per second."""
    rates: Counter[tuple[str, str, str]] = Counter()
    nodes = {}
    for node, prepared in epoch.get("nodes", {}).items():
        result = prepared.get("result") or {}
        nodes[node] = {
            "status": result.get("status"),
            "usable": prepared.get("executionUsable"),
            "reason": result.get("reason"),
        }
        if prepared.get("executionUsable") is False:
            continue
        for function, plan in (
            (result.get("plan") or {}).get("functions") or {}
        ).items():
            rates[node, node, function] += plan.get("localRate") or 0
            rates[node, cloud, function] += plan.get("cloudRate") or 0
            for assigned in plan.get("outbound") or []:
                target = node, assigned["sellerId"], function
                rates[target] += assigned["quantity"] * flow_quantum
    return {
        "epoch": epoch.get("epoch"),
        "links": [
            {"source": source, "target": target, "function": function, "rate": rate}
            for (source, target, function), rate in sorted(rates.items())
            if rate > 0
        ],
        "nodes": nodes,
    }


def final_counts(run: Path) -> dict[str, int] | None:
    """Return the counts settled by the evidence, once the report exists."""
    try:
        with (run / "report.json").open() as stream:
            found = COUNT.findall(stream.read(COUNT_BYTES))
    except (OSError, ValueError):
        return None
    return {name: int(value) for name, value in found} or None


def _address(url: str) -> str:
    return urlsplit(url).netloc


WINDOW = 10


class _Second:
    """Aggregate one second without retaining individual request records."""

    def __init__(self) -> None:
        self.counts: Counter[tuple[str, str]] = Counter()
        self.routes: Counter[tuple[str, str]] = Counter()
        self.latencies: dict[str, Counter[int]] = defaultdict(Counter)
        self.unplaced = 0


def _timestamp(value: object) -> TypeGuard[float | int]:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and 0 <= value < 1e11
    )


def _p95(samples: Counter[int]) -> int | None:
    remaining = math.ceil(samples.total() * 0.95)
    for ms, count in sorted(samples.items()):
        remaining -= count
        if remaining <= 0:
            return ms
    return None


class Requests:
    """Count the load generator's rows; provisional until the evidence exists."""

    def __init__(self) -> None:
        """Start with nothing sent."""
        self._counts: Counter[str] = Counter()
        self._warmup: Counter[str] = Counter()
        self._targets: Counter[str] = Counter()
        self._names: dict[str, str] = {}
        self.skipped = 0
        self._seconds: dict[int, _Second] = {}
        self._last = -1

    def add(self, rows: list[dict[str, Any]]) -> None:
        """Count new rows, each an event wrapped in a log line of k6."""
        for envelope in rows:
            try:
                row = json.loads(envelope["msg"])
                event = row["event"]
            except (KeyError, TypeError, ValueError):
                continue
            if event not in {"emitted", "result"}:
                continue
            try:
                warmup = row["epoch"] < 0
                if event == "emitted":
                    self._names[_address(row["url"])] = row["origin"]
            except (KeyError, TypeError, ValueError):
                self.skipped += 1
                continue
            counts = self._warmup if warmup else self._counts
            counts["sent" if event == "emitted" else "answered"] += 1
            if warmup:
                continue
            succeeded = (
                row.get("statusCode") == 200
                and str(row.get("responseStatus")).lower() == "success"
            )
            self._observe(row, succeeded)
            if event == "emitted":
                continue
            counts["succeeded" if succeeded else "failed"] += 1
            if row.get("offloadedTarget"):
                self._targets[_address(row["offloadedTarget"])] += 1

    def _observe(self, row: dict, succeeded: bool) -> None:
        origin = row.get("origin")
        emitted = row["event"] == "emitted"
        start = row.get("emittedAt")
        at = start if emitted else row.get("finishedAt")
        if not isinstance(origin, str) or not origin or not _timestamp(at):
            return
        second = int(at)
        if second > self._last:
            self._last = second
            self._seconds = {
                k: v for k, v in self._seconds.items() if k > second - WINDOW
            }
        if second <= self._last - WINDOW:
            return
        if second not in self._seconds:
            self._seconds[second] = _Second()
        bucket = self._seconds[second]
        if emitted:
            bucket.counts[origin, "sent"] += 1
            return
        bucket.counts[origin, "answered"] += 1
        if _timestamp(start) and start <= at:
            bucket.latencies[origin][round((at - start) * 1000)] += 1
        target = row.get("executionNode")
        if not succeeded:
            bucket.counts[origin, "failed"] += 1
        elif isinstance(target, str) and target:
            bucket.routes[origin, target] += 1
        else:
            bucket.unplaced += 1

    def window(self) -> dict[str, Any] | None:
        """Show the last ten generator seconds, independently of polling speed."""
        if not self._seconds:
            return None
        counts: Counter[tuple[str, str]] = Counter()
        routes: Counter[tuple[str, str]] = Counter()
        latency: dict[str, Counter[int]] = defaultdict(Counter)
        for bucket in self._seconds.values():
            counts.update(bucket.counts)
            routes.update(bucket.routes)
            for name, values in bucket.latencies.items():
                latency[name].update(values)
        return {
            "seconds": WINDOW,
            "at": self._last,
            "nodes": {
                name: {
                    "sent": counts[name, "sent"],
                    "answered": counts[name, "answered"],
                    "failed": counts[name, "failed"],
                    "p95Ms": _p95(latency[name]),
                }
                for name in sorted({node for node, _ in counts})
            },
            "links": [
                {"source": src, "target": dst, "count": n}
                for (src, dst), n in sorted(routes.items())
            ],
            "unplaced": sum(b.unplaced for b in self._seconds.values()),
        }

    def totals(self) -> dict[str, Any]:
        """Return the counts so far; warm-up stays apart."""
        forwarded: Counter[str] = Counter()
        for address, count in self._targets.items():
            forwarded[self._names.get(address, "unknown")] += count
        names = ("sent", "answered", "succeeded", "failed")
        return {
            **{name: self._counts[name] for name in names},
            "waiting": self._counts["sent"] - self._counts["answered"],
            "forwarded": dict(sorted(forwarded.items())),
            "warmup": {name: self._warmup[name] for name in names[:2]},
        }
