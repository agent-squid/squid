"""Low-overhead Linux VM diagnostics independent of the server event loop."""
import logging
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path

log = logging.getLogger(__name__)
INTERVAL = 5


def _read(path):
    try:
        return path.read_text(encoding="ascii").splitlines()
    except OSError:
        return []


def _sample(proc):
    values = {}
    for name, keys in (
        ("vmstat", {"pgpgin", "pgpgout"}),
        ("meminfo", {"Dirty:", "Writeback:"}),
        ("stat", {"procs_blocked"}),
    ):
        for line in _read(proc / name):
            fields = line.split()
            if len(fields) >= 2 and fields[0] in keys and fields[1].isdigit():
                values[fields[0]] = int(fields[1])
    for line in _read(proc / "pressure/io"):
        fields = line.split()
        if fields and fields[0] in ("some", "full"):
            for field in fields[1:]:
                if field.startswith("total=") and field[6:].isdigit():
                    values[fields[0]] = int(field[6:])
    return values


def _report(previous, current, elapsed):
    metrics = {"interval_s": round(elapsed, 2)}
    warnings = []
    if elapsed >= 2 * INTERVAL:
        warnings.append("sample_gap")
    for key, label in (("pgpgin", "read_KiB_s"), ("pgpgout", "write_KiB_s"),
                       ("some", "some_pct"), ("full", "full_pct")):
        if key in previous and key in current and current[key] >= previous[key]:
            rate = (current[key] - previous[key]) / elapsed
            # PSI cumulative totals are microseconds of stalled wall time.
            metrics[label] = round(rate / 10000 if key in ("some", "full") else rate, 2)
    for key, label in (("Dirty:", "dirty_KiB"), ("Writeback:", "writeback_KiB"),
                       ("procs_blocked", "blocked")):
        if key in current:
            metrics[label] = current[key]
    if metrics.get("some_pct", 0) >= 20 or metrics.get("full_pct", 0) >= 5:
        warnings.append("io_pressure")
    if not current:
        warnings.append("counters_unavailable")
    log.log(logging.WARNING if warnings else logging.INFO, "vm_io %s %s",
            ",".join(warnings) or "sample", " ".join(f"{k}={v}" for k, v in metrics.items()))


def _monitor(stop, proc):
    previous = _sample(proc)
    last = time.monotonic()
    log.info("vm_io started interval_s=%d counters=%s", INTERVAL, sorted(previous))
    while not stop.wait(INTERVAL):
        current = _sample(proc)
        now = time.monotonic()
        _report(previous, current, now - last)
        previous, last = current, now


@contextmanager
def monitor_vm_io():
    if sys.platform != "linux":
        yield
        return
    stop = threading.Event()
    worker = threading.Thread(target=_monitor, args=(stop, Path("/proc")),
                              name="vm-io-monitor", daemon=True)
    worker.start()
    try:
        yield
    finally:
        stop.set()
        worker.join(timeout=0.2)
