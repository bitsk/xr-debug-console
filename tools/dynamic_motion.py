#!/usr/bin/env python3
"""Run the 800 Hz neck-pivot benchmark inside an already isolated replay desktop."""
import argparse
import json
import math
import os
from pathlib import Path
import subprocess
import tempfile
import time

RATE = 800
RADIUS = 0.10
# (angular waypoints in degrees, speed for each leg in degrees/second)
SCENES = {
    "S1_backside_yaw": ([150, 210, 150, 210, 150], [60, 60, 120, 120]),
    "S2_enter_windows_60dps": ([150, -60], [60]),
    "S3_sweep_windows_120dps": ([-90, 90, 0], [120, 120]),
    "S4_front_reading_motion": ([0, -18, 18, -18, 18, -18, 0], [45] * 6),
}


def pose(angle):
    yaw = math.radians(angle)
    # Forward is -Z. The neck pivot stays at (0, 0, +RADIUS) in tracking space.
    centre = [-RADIUS * math.sin(yaw), 0, RADIUS * (1 - math.cos(yaw))]
    hands = []
    # Hands remain in front of the seated wearer, with the two rays at rest.
    for side in (-1, 1):
        lateral, forward = side * 0.23, -0.42
        hands.append({"origin": [round(centre[0] + lateral * math.cos(yaw) + forward * math.sin(yaw), 6),
                                 -0.24, round(centre[2] - lateral * math.sin(yaw) + forward * math.cos(yaw), 6)],
                      "direction": [round(-math.sin(yaw), 6), 0, round(-math.cos(yaw), 6)]})
    return {"head": {"angles": [angle, 0, 0], "position": centre}, "hands": hands}


def request(op, payload=None):
    return json.loads(subprocess.check_output(
        ["xr-debug-server", "--debug-replay", "request", op],
        input=json.dumps(payload or {}).encode(), timeout=3))


def trajectory():
    rows, spans = [], {}
    def append(angle):
        rows.append({"time_us": len(rows) * (1000000 // RATE), "state": pose(angle)})
    for name, (points, speeds) in SCENES.items():
        for _ in range(RATE):
            append(points[0])
        start = len(rows)
        for a, b, speed in zip(points, points[1:], speeds):
            count = round(abs(b - a) / speed * RATE)
            for i in range(count):
                append(a + (b - a) * i / count)
        if name.startswith("S3"):
            for _ in range(RATE // 4):
                append(points[-1])
        spans[name] = [start / RATE, len(rows) / RATE]
        for _ in range(RATE // 2):
            append(points[-1])
    append(0)
    return rows, spans


def run(output):
    directory = Path(os.environ["XDG_RUNTIME_DIR"]) / "xr-debug-replay"
    scene = json.loads(subprocess.check_output(
        ["xr-shellctl", "--socket", directory / "scene.sock"]))["payload"]
    windows = [w for w in scene["windows"] if w["mapped"] and not w["minimized"]]
    if len(windows) != 2 or any(w["app_id"] != "pluma" for w in windows):
        raise ValueError("two mapped Pluma windows required")
    status = request("status")
    if not status["isolated"] or status["playing"] or status["recording"] or status["loading_trace"]:
        raise ValueError("private replay driver must be idle")
    rows, spans = trajectory()
    # The replay API reserves one trace filename. Never replace a user's recording.
    path = directory / "motion.trace"
    with tempfile.NamedTemporaryFile(mode="w", dir=directory) as tmp:
        for row in rows:
            tmp.write(json.dumps(row, separators=(",", ":")) + "\n")
        tmp.flush()
        os.link(tmp.name, path)
        try:
            request("trace-play")
            while True:
                state = request("status")
                if state["trace_error"]:
                    raise RuntimeError(state["trace_error"])
                if state["playing"]:
                    break
                if not state["loading_trace"]:
                    raise RuntimeError("playback did not start")
            onset = state["playback_start_ns"]
            time.sleep(len(rows) / RATE + 0.1)
            end = request("status")
            if end["playing"] or end["trace_error"]:
                raise RuntimeError("playback did not complete")
            output.write_text(json.dumps(dict(
                onset_bounds_ns=[onset, onset], segments_seconds=spans,
                samples=len(rows), replay_target_hz=RATE, neck_radius_m=RADIUS, synthetic_controllers=2,
                measured_interval_ns=end["elapsed_ns"]-state["elapsed_ns"],
                actual_sequence_delta=end["sequence"]-state["sequence"],
                missed_ticks_delta=end["missed_ticks"]-state["missed_ticks"],
                backpressure_delta=end["backpressure_drops"]-state["backpressure_drops"],
                window_poses=[w["position_m"] for w in windows],
                endpoints=sorted(c["endpoint"] for c in scene["components"]
                                 if c["endpoint"] in ("dock", "system_ui"))), indent=2))
        finally:
            if os.path.samefile(tmp.name, path):
                path.unlink()
            request("pose", pose(0))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    run(parser.parse_args().output)
