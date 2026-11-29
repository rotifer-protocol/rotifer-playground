#!/usr/bin/env python3
"""TRIAL ONLY (T-252 clock investigation), never merged.

Two checks, run side by side for DURATION seconds:
  1. A tight loop reading CLOCK_REALTIME and CLOCK_MONOTONIC every ~1 ms:
     logs every backward step of either clock, and every jump of
     realtime - monotonic (a step of the wall clock) over 20 ms.
  2. A `date +%s%3N` subprocess every ~50 ms, bracketed by this process's
     own CLOCK_REALTIME reads just before and after: logs every reading
     outside [before - 1, after + 1].
One JSON line per event on stdout, then a summary line.
"""
import json, subprocess, sys, threading, time

DURATION = float(sys.argv[1]) if len(sys.argv) > 1 else 120.0
lock = threading.Lock()
counts = {"realtime_back": 0, "monotonic_back": 0, "wall_step": 0, "date_outside": 0, "date_reads": 0, "loop_reads": 0}


def emit(kind, **kw):
    with lock:
        counts[kind] += 1
        print(json.dumps({"kind": kind, "wallMs": time.clock_gettime_ns(time.CLOCK_REALTIME) // 1_000_000, **kw}), flush=True)


def loop():
    end = time.monotonic() + DURATION
    pr = time.clock_gettime_ns(time.CLOCK_REALTIME)
    pm = time.clock_gettime_ns(time.CLOCK_MONOTONIC)
    off = pr - pm
    while time.monotonic() < end:
        r = time.clock_gettime_ns(time.CLOCK_REALTIME)
        m = time.clock_gettime_ns(time.CLOCK_MONOTONIC)
        counts["loop_reads"] += 1
        if r < pr:
            emit("realtime_back", byMs=(r - pr) / 1e6)
        if m < pm:
            emit("monotonic_back", byMs=(m - pm) / 1e6)
        if abs((r - m) - off) > 20_000_000:
            emit("wall_step", byMs=((r - m) - off) / 1e6)
            off = r - m
        pr, pm = r, m
        time.sleep(0.001)


def dates():
    end = time.monotonic() + DURATION
    while time.monotonic() < end:
        before = time.clock_gettime_ns(time.CLOCK_REALTIME) // 1_000_000
        out = subprocess.run(["date", "+%s%3N"], capture_output=True, text=True).stdout.strip()
        after = time.clock_gettime_ns(time.CLOCK_REALTIME) // 1_000_000
        counts["date_reads"] += 1
        if out.isdigit():
            d = int(out)
            if d < before - 1 or d > after + 1:
                emit("date_outside", beforeMs=before, dateMs=d, afterMs=after, aheadMs=d - after if d > after else d - before)
        time.sleep(0.05)


threads = [threading.Thread(target=loop), threading.Thread(target=dates)]
for t in threads:
    t.start()
for t in threads:
    t.join()
print(json.dumps({"kind": "summary", **counts}), flush=True)
