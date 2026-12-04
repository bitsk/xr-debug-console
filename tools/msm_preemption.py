#!/usr/bin/env python3
"""Join private DRM/MSM hardware execution intervals with the isolated replay and timed GPU worker."""
import argparse
import gzip
import json
import math
import re
import statistics
from pathlib import Path

EVENT = re.compile(r" (\d+)\.(\d+): (msm_gpu_\w+): (.+)")
SUBMIT = re.compile(r"id=(\d+) pid=(\d+) ring=(\d+)")
FLUSH = re.compile(r" ticks=(\d+)")
RETIRED = re.compile(r" elapsed=(\d+) ns .*start=(\d+) end=(\d+)")


def percentiles(values, divisor=1):
    ordered = sorted(v / divisor for v in values)
    return {"count": len(ordered), **{
        name: round(ordered[math.ceil(len(ordered) * q) - 1], 5) if ordered else None
        for name, q in (("p50", .50), ("p95", .95), ("p99", .99), ("max", 1.0))
    }}


def read_msm(trace, vblanks=None):
    jobs, switches, acks = {}, [], []
    with gzip.open(trace, "rt") as lines:
        for line in lines:
            if "entries-in-buffer/entries-written" in line:
                kept, written = re.search(r": (\d+)/(\d+)", line).groups()
                if kept != written:
                    raise ValueError("lost trace events")
            if vblanks is not None and "drm_vblank_event: " in line:
                tick = re.search(r"crtc=0, seq=(\d+), time=(\d+)", line)
                if tick:
                    seq, ts = map(int, tick.groups())
                    vblanks[seq] = ts
            match = EVENT.search(line)
            if not match:
                continue
            seconds, fraction, kind, fields = match.groups()
            ns = int(seconds) * 10**9 + int(fraction.ljust(9, "0"))
            if kind == "msm_gpu_preemption_trigger":
                src, dst = map(int, re.search(r"preempting (\d+) -> (\d+)", fields).groups())
                switches.append((ns, src, dst))
            elif kind == "msm_gpu_preemption_irq":
                acks.append((ns, int(re.search(r"preempted to (\d+)", fields)[1])))
            elif kind in ("msm_gpu_submit", "msm_gpu_submit_flush", "msm_gpu_submit_retired"):
                job_id, tid, ring = map(int, SUBMIT.search(fields).groups())
                job = jobs.setdefault(job_id, {"tid": tid, "ring": ring})
                if kind == "msm_gpu_submit":
                    job["queued_ns"] = ns
                elif kind == "msm_gpu_submit_flush":
                    job.update(flush_ns=ns, flush_ticks=int(FLUSH.search(fields)[1]),
                               seqno=int(re.search(r"ring=\d+:(\d+)", fields)[1]))
                else:
                    elapsed, start, end = map(int, RETIRED.search(fields).groups())
                    job.update(retire_ns=ns, elapsed_ns=elapsed, start=start, end=end)
    return [j for j in jobs.values() if j.get("end", 0) > j.get("start", 0) and "flush_ns" in j], switches, acks


def report(prefix, worker_log, physical_frames=None):
    track = json.loads(prefix.with_suffix(".json").read_bytes())
    draws, tids, size = [], set(), None
    for line in worker_log.read_text().splitlines():
        if line.startswith("GPU_LONG_READY "):
            header = json.loads(line.partition(" ")[2])
            if size is not None:
                raise ValueError("worker restarted")
            tids = set(header["tids"])
            size = header["size"]
        elif line.startswith("GPU_LONG "):
            draws.append(json.loads(line.partition(" ")[2]))
    if not draws or not tids:
        raise ValueError("missing worker log or submitter identities")
    renderer = set(track["renderer_tids"])
    vblanks = {}
    flips = {}
    if physical_frames is not None:
        with gzip.open(physical_frames, "rt") as f:
            flips = {row["scene"]: row["present_by_physical_vblank"] for row in json.load(f)}
    jobs, triggers, acks = read_msm(prefix.with_suffix(".trace.gz"), vblanks)
    by_direct = [j for j in jobs if j["tid"] in renderer]
    by_worker = [j for j in jobs if j["tid"] in tids]
    if not by_direct or not by_worker:
        raise ValueError("missing renderer or interference submit/retire events")
    # The kernel reports the same hardware interval in ticks and nanoseconds.
    # Derive its scale from the observed device. Host deadlines and bounds use
    # CLOCK_MONOTONIC. Never subtract an absolute GPU tick from a host timestamp.
    ns_per_tick = statistics.median(j["elapsed_ns"] / (j["end"] - j["start"])
                                    for j in by_worker if j["elapsed_ns"])
    result = {}
    for name, (start, end) in track["segments_seconds"].items():
        lo = track["onset_bounds_ns"][1] + round(start * 1e9)
        hi = track["onset_bounds_ns"][0] + round(end * 1e9)
        sample = [d for d in draws if lo <= d["start_ns"] and d["finish_ns"] < hi]
        if not sample:
            raise ValueError("no completed GPU draw in " + name)
        scan = [j for j in by_direct if lo <= j["flush_ns"] < hi]
        bg = [j for j in by_worker if lo <= j["flush_ns"] < hi]
        if not scan or not bg:
            raise ValueError("no paired MSM submissions in " + name)
        sr = set(j["ring"] for j in scan)
        br = set(j["ring"] for j in bg)
        # A GL timer measures the draw. The kernel measures command buffers,
        # potentially including driver work. Report the two distributions separately.
        long_jobs = [j for j in bg if j["elapsed_ns"] >= 15_000_000]
        # Validate the hardware delta against each independent host-side
        # submit/retire interval before attempting cross-counter arithmetic.
        inconsistent = [j for j in scan+bg
                        if j["start"] < j["flush_ticks"] or
                        (j["end"] - j["flush_ticks"])*ns_per_tick >
                        j["retire_ns"] - j["flush_ns"] + 2000]
        # A6xx CP_ALWAYS_ON_CONTEXT and the MMIO flush counter may use different
        # epochs. Derive a separate lower bound entirely in monotonic time.
        # A release to the ring precedes execution. A later sequence on that
        # ring must wait at least until this flush plus the measured duration.
        # Subtract 2 us for the textual trace's microsecond timestamp precision.
        blocked = []
        delay_bounds = []
        for direct in scan:
            if "queued_ns" not in direct:
                continue
            start_ns = direct["queued_ns"]
            deadlines = [b["flush_ns"] + b["elapsed_ns"] - 2000 for b in long_jobs
                         if b["ring"] == direct["ring"] and b["flush_ns"] <= start_ns
                         and 0 < (direct["seqno"] - b["seqno"]) % 2**32 < 2**31]
            earliest = max(deadlines, default=start_ns)
            delay_bounds.append(max(0, earliest - start_ns))
            if earliest > start_ns:
                blocked.append((start_ns, earliest))
        residuals = []
        nested = 0
        for s in scan:
            covering = [b for b in long_jobs if b["start"] <= s["flush_ticks"] < b["end"]]
            if covering and not inconsistent:
                # Single outstanding worker draw. Choose its last closing fence if
                # the driver also emitted a housekeeping submit.
                stop = max(b["end"] for b in covering)
                residuals.append((stop-s["flush_ticks"]) * ns_per_tick)
            if any(b["ring"] != s["ring"] and b["start"] < s["start"] <= s["end"] < b["end"] for b in long_jobs):
                nested += 1
        direct_triggers = [(ns, src, dst) for ns, src, dst in triggers
                           if lo <= ns < hi and src != dst and src in br and dst in sr]
        direct_acks = [ns for ns, dst in acks if lo <= ns < hi and dst in sr]
        transitions = sorted((ns, "trigger", src, dst) for ns, src, dst in triggers)
        transitions.extend((ns, "irq", -1, dst) for ns, dst in acks)
        transitions.sort()
        switch_ns = [second[0]-first[0] for first, second in zip(transitions, transitions[1:])
                     if lo <= first[0] <= second[0] < hi and first[1] == "trigger"
                     and second[1] == "irq" and first[3] == second[3]
                     and first[2] in br and first[3] in sr and first[2] != first[3]]
        p = percentiles([d["gpu_ns"] for d in sample], 1e6)
        result[name] = dict(draw_gpu_ms=p, median_in_15_30_ms=15 <= p["p50"] <= 30,
                            in_range_draws=sum(15_000_000 <= d["gpu_ns"] <= 30_000_000 for d in sample),
                            draw_gpu_ms_per_s=round(1000*sum(d["gpu_ns"] for d in sample)/(hi-lo), 2),
                            worker_host_submit_to_finish_ms=percentiles([d["finish_ns"]-d["start_ns"] for d in sample], 1e6),
                            worker_rings=sorted(br), direct_rings=sorted(sr),
                            worker_submit_gpu_ms=percentiles([j["elapsed_ns"] for j in bg], 1e6),
                            proven_queued_behind_long_jobs=len(blocked),
                            direct_queue_delay_lower_bound_ms=percentiles(delay_bounds, 1e6),
                            direct_queue_to_flush_ms=percentiles([j["flush_ns"]-j["queued_ns"] for j in scan if "queued_ns" in j], 1e6),
                            counter_order_violations=len(inconsistent),
                            direct_flush_to_start_ms=None if inconsistent else percentiles([(j["start"]-j["flush_ticks"])*ns_per_tick for j in scan], 1e6),
                            residual_worker_ms_at_direct_flush=None if inconsistent else percentiles(residuals, 1e6),
                            worker_to_direct_triggers=len(direct_triggers), direct_irq=len(direct_acks),
                            confirmed_ring_switch_ms=percentiles(switch_ns, 1e6),
                            nested_cross_ring_direct_jobs=None if inconsistent else nested)
        if physical_frames is not None:
            seqs = sorted(k for k, ns in vblanks.items() if lo <= ns < hi)
            bits = flips[name]
            if not seqs or seqs[-1]-seqs[0]+1 != len(bits):
                raise ValueError("incompatible KMS frame interval in "+name)
            missing_ts = blocked_ticks = blocked_misses = 0
            for i, present in enumerate(bits):
                ns = vblanks.get(seqs[0] + i)
                if ns is None:
                    missing_ts += 1
                elif any(begin <= ns < end for begin, end in blocked):
                    blocked_ticks += 1
                    blocked_misses += not present
            result[name]["physical"] = dict(refreshes=len(bits), missed=bits.count(0),
                missing_hardware_vblank_timestamp=missing_ts,
                refreshes_during_proven_block=blocked_ticks, missed_during_proven_block=blocked_misses)
    return {"viewport_px": size, "segments": result}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("capture", type=Path)
    parser.add_argument("worker_log", type=Path)
    parser.add_argument("--physical-frames", type=Path, help="frames.gz from the same replay reducer")
    args = parser.parse_args()
    print(json.dumps(report(args.capture, args.worker_log, args.physical_frames), indent=2))
