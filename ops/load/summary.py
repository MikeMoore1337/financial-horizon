"""Aggregate-only nearest-rank latency calculations reused from PR #101."""
import math


def percentile(values: list[float], percentile_rank: int) -> float | None:
    if not values:
        return None
    sorted_values = sorted(values)
    return round(sorted_values[max(0, math.ceil(len(values) * percentile_rank / 100) - 1)], 3)


def summarise(records: list[dict], elapsed: float) -> dict:
    durations = [r["ms"] for r in records]
    counts: dict[str, int] = {}
    for record in records:
        key = str(record["status"])
        counts[key] = counts.get(key, 0) + 1
    return {
        "requests": len(records), "status_counts": dict(sorted(counts.items())),
        "latency_ms": {"p50": percentile(durations, 50), "p95": percentile(durations, 95),
                       "p99": percentile(durations, 99)},
        "throughput_rps": round(len(records) / max(elapsed, 0.001), 3),
        "elapsed_seconds": round(elapsed, 3),
    }

