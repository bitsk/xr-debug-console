#!/usr/bin/env python3
"""Run the 800 Hz neck-pivot benchmark inside an already isolated replay desktop."""
import argparse
import hashlib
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


def trajectory(scenes=SCENES, centre=(0., 0., 0.)):
    rows, spans = [], {}
    def append(angle):
        sample = pose(angle)
        for point in [sample["head"]["position"], *(h["origin"] for h in sample["hands"])]:
            for i in range(3):
                point[i] += centre[i]
        rows.append({"time_us": len(rows) * (1000000 // RATE), "state": sample})
    for name, (points, speeds) in scenes.items():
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


def shell(directory, kind="GetSnapshot", payload=None):
    cmd = ["xr-shellctl", "--socket", directory / "scene.sock", "--request", kind]
    if payload is not None:
        cmd += ["--payload", json.dumps(payload)]
    return json.loads(subprocess.check_output(cmd, timeout=5))["payload"]


def visible(directory):
    return [w for w in shell(directory)["windows"] if w["mapped"] and not w["minimized"]]


def prepare_large(directory, windows, scenario):
    count = 2 if scenario == "dual-rgb" else 1
    formats = ("NV12",) if scenario == "android-nv12" else ("XR24", "AR24", "XB24", "AB24")
    allowed = {int.from_bytes(f.encode(), "little") for f in formats}
    if len(windows) != count or any(w.get("dmabuf_fourcc") not in allowed for w in windows):
        raise ValueError(f"{scenario} requires {count} mapped {formats} DMA-BUF window(s)")
    if any(w["curved"] for w in windows):
        raise ValueError("full-field benchmark requires flat windows")
    # User-facing windows rotate inward when moved off axis. Overlap their
    # projected inner edges through the complete binocular head sweep.
    targets = []
    for index, w in enumerate(windows):
        offset = (index * 2 - 1) * .36 * w["size_m"][0] if count == 2 else 0.
        targets.append({"surface_id": w["surface_id"],
                        "window_server_generation": w["window_server_generation"],
                        "position_m": [offset, 0., -2.2]})
    shell(directory, "WindowIntent", {"intent": "layout", "windows": targets})


def full_field(directory, windows, rows, fov):
    # Intersect a binocular grid with the same flat frames exported by the WM.
    ids = {f"window:{w['window_server_generation']}:{w['surface_id']}" for w in windows}
    surfaces = []
    offset = 0
    while True:
        page = shell(directory, "GetLayout", {"offset": offset})
        surfaces.extend(s for s in page["items"] if s["id"] in ids)
        offset += len(page["items"])
        if offset >= page["total"]:
            break
    if len(surfaces) != len(windows):
        raise ValueError("large-window geometry is missing from the desktop")
    tx, ty = [math.tan(math.radians(v) / 2) for v in fov]
    def dot(a, b):
        return sum(x*y for x, y in zip(a, b))
    minimum_cover, minimum_share = 1., 1.
    # Check both yaw extrema and the seam at zero head rotation.
    samples = {row["state"]["head"]["angles"][0]: row["state"]["head"] for row in rows}
    for head in [samples[min(samples)], samples[0], samples[max(samples)]]:
        yaw = math.radians(head["angles"][0])
        c, s = math.cos(yaw), math.sin(yaw)
        for side in (-.032, .032):
            x, y, z = head["position"]
            origin = [x + c*side, y, z - s*side]
            counts = [0] * len(surfaces)
            for iy in range(17):
                for ix in range(17):
                    u, v = tx*(ix/8-1), ty*(iy/8-1)
                    ray = [c*u-s, v, -s*u-c]
                    best = None
                    for index, plane in enumerate(surfaces):
                        rel = [a-b for a,b in zip(plane["position_m"], origin)]
                        denom = dot(ray, plane["normal"])
                        if abs(denom) < 1e-8:
                            continue
                        t = dot(rel, plane["normal"]) / denom
                        hit = [t*a-b for a,b in zip(ray, rel)]
                        if t > 0 and all(abs(dot(hit, plane[axis])) < width/2 for axis,width in
                                         zip(("right","down"), plane["size_m"])):
                            if best is None or t < best[0]:
                                best = (t,index)
                    if best is not None:
                        counts[best[1]] += 1
            minimum_cover = min(minimum_cover, sum(counts)/289)
            minimum_share = min(minimum_share, min(counts)/289)
    if minimum_cover < .98 or minimum_share < .15:
        raise ValueError(f"insufficient full-field coverage {minimum_cover:.3f}, minimum window share {minimum_share:.3f}")
    return dict(grid=[17,17], horizontal_vertical_fov=fov, minimum_covered_fraction=minimum_cover,
                minimum_visible_window_fraction=minimum_share)


def wearer_entry(output, directory, windows):
    request("pose", pose(0))
    time.sleep(.4)
    if len(windows) != 3:
        raise ValueError("WearerEntryStress requires three mapped windows")
    targets = []
    for window, x, z in zip(sorted(windows, key=lambda w: w["surface_id"]),
                            (-.67, 0., .67), (-1.42, -1.54, -1.42)):
        targets.append(dict(surface_id=window["surface_id"],
                            window_server_generation=window["window_server_generation"],
                            position_m=[x, 0., z]))
    shell(directory, "WindowIntent", {"intent": "layout", "windows": targets})
    try:
        time.sleep(1)
        windows = visible(directory)
        rows, spans = trajectory({"WearerEntryStress": ([100, -50, 100, -50, 100], [150] * 4)})
        for row in rows:
            sample = row["state"]
            # Translate the neck pivot independently of the rotational neck arc.
            phase = (100 - sample["head"]["angles"][0]) / 150
            shift = .04 * (1 - math.cos(math.pi * phase)) / 2
            for point in [sample["head"]["position"], *(h["origin"] for h in sample["hands"])]:
                point[0] += shift
        layout = []
        while True:
            page = shell(directory, "GetLayout", {"offset": len(layout)})
            layout.extend(page["items"])
            if len(layout) >= page["total"]:
                break
            if not page["items"]:
                raise RuntimeError("truncated isolated layout")
        normals = [item["normal"] for item in layout if item["id"].startswith("window:")]
        controls = {kind: sum(item["id"].startswith(kind + ":") for item in layout)
                    for kind in ("grab", "orb", "close", "minimize", "curve")}
        if len(normals) != 3 or len({round(normal[0], 2) for normal in normals}) != 3:
            raise ValueError("three independently angled windows required")
        if controls["grab"] != 3 or controls["orb"] != 3 or not all(controls.values()):
            raise ValueError("window controls missing from isolated scene")
        curves = sorted({round(item["curve_radius_m"], 4) for item in layout
                         if "dock" in item["id"].lower() and item["curve_radius_m"] > 0})
        if not curves:
            raise ValueError("curved Dock missing from isolated scene")
        capture(output, directory, windows, "WearerEntryStress", rows, spans)
        result = json.loads(output.read_bytes())
        result["entry_geometry"] = dict(window_normals=normals, controls=controls,
                                        dock_curve_radii_m=curves, translation_m=.04,
                                        yaw_speed_deg_s=150)
        output.write_text(json.dumps(result, indent=2))

    finally:
        shell(directory, "WindowIntent", {"intent": "undo"})


def run(output, scenario, fov):
    directory = Path(os.environ["XDG_RUNTIME_DIR"]) / "xr-debug-replay"
    windows = visible(directory)
    status = request("status")
    if not status["isolated"] or status["playing"] or status["recording"] or status["loading_trace"]:
        raise ValueError("private replay driver must be idle")
    if scenario == "WearerEntryStress":
        return wearer_entry(output, directory, windows)
    if scenario == "cinema":
        from immersive_motion import run_cinema
        return run_cinema(output, directory)
    if scenario == "desktop":
        if len(windows) != 2 or any(w["app_id"] != "pluma" for w in windows):
            raise ValueError("two mapped Pluma windows required")
        return capture(output, directory, windows, scenario, *trajectory())
    if not fov or not all(0 < a < 180 for a in fov):
        raise ValueError("large-window capture requires the Direct device FOV")
    request("pose", pose(0))
    time.sleep(.25)
    prepare_large(directory, windows, scenario)
    try:
        time.sleep(1)
        windows = visible(directory)
        centre = [sum(w["position_m"][i] for w in windows) / len(windows) for i in range(3)]
        if len(windows) == 2:
            centre[0] = 0.  # Both inner edges are positioned about the centre ray.
        centre[2] += .18 * min(min(w["size_m"]) for w in windows)
        scenes = {scenario: ([0] + [-8, 8] * 24 + [0], [60] * 49)}
        rows, spans = trajectory(scenes, centre)
        field = full_field(directory, windows, rows, fov)
        capture(output, directory, windows, scenario, rows, spans)
        result = json.loads(output.read_bytes())
        result["window_coverage"] = field
        output.write_text(json.dumps(result, indent=2))
    finally:
        shell(directory, "WindowIntent", {"intent": "undo"})


def capture(output, directory, windows, scenario, rows, spans):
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
            # End forced native rendering before synchronous control-plane
            # queries. The private original still identifies the measured trace.
            if os.path.samefile(tmp.name, path):
                path.unlink()
            output.write_text(json.dumps(dict(
                onset_bounds_ns=[onset, onset], segments_seconds=spans,
                trace_sha256=hashlib.sha256(Path(tmp.name).read_bytes()).hexdigest(),
                samples=len(rows), replay_target_hz=RATE, neck_radius_m=RADIUS, synthetic_controllers=2,
                measured_interval_ns=end["elapsed_ns"]-state["elapsed_ns"],
                actual_sequence_delta=end["sequence"]-state["sequence"],
                missed_ticks_delta=end["missed_ticks"]-state["missed_ticks"],
                backpressure_delta=end["backpressure_drops"]-state["backpressure_drops"],
                scenario=scenario, window_poses=[w["position_m"] for w in windows],
                window_sizes=[w["size_m"] for w in windows],
                fourcc=[w.get("dmabuf_fourcc") for w in windows],
                endpoints=sorted(c["endpoint"] for c in shell(directory)["components"]
                                 if c["endpoint"] in ("dock", "system_ui"))), indent=2))
        finally:
            if path.exists() and os.path.samefile(tmp.name, path):
                path.unlink()
            request("pose", pose(0))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--scene", choices=("desktop","single-rgb","dual-rgb","android-nv12","cinema","WearerEntryStress"), default="desktop")
    parser.add_argument("--fov", nargs=2, type=float)
    args = parser.parse_args()
    run(args.output, args.scene, args.fov)
