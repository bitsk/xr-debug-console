#!/usr/bin/env python3
"""Drive a 30-second demonstration using the private desktop and installed tools."""
from pathlib import Path
import math, os, time, json, socket, subprocess as sp
import argparse
import tempfile
from dynamic_motion import pose, RATE
from concurrent.futures import ThreadPoolExecutor

base = Path(os.environ["XDG_RUNTIME_DIR"])
d = base / "xr-debug-replay"
scene = d / "scene.sock"
assert d.is_dir() and scene.is_socket() and (d / "control.sock").is_socket()
debug = "xr-debug-server"
shell = "xr-shellctl"
for endpoint in ("XR_SETTINGS_SOCKET", "XR_DSH_SOCKET"):
    if not Path(os.environ[endpoint]).resolve().is_relative_to(d.resolve()):
        raise ValueError("Each service must belong to the replay desktop")


def req(op, v=None):
    s = sp.run(
        [debug, "--debug-replay", "request", op],
        input=json.dumps(v or {}),
        text=True,
        capture_output=True,
        timeout=2,
    )
    if s.returncode:
        raise RuntimeError(op + " " + s.stderr)
    return json.loads(s.stdout)


def wm(op=None, v=None):
    a = [shell, "--socket", scene]
    if op:
        a += ["--request", op, "--payload", json.dumps(v)]
    return json.loads(sp.check_output(a, timeout=3))["payload"]


def settings(op, v=None):
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as s:
        s.settimeout(5)
        s.connect(os.environ.get("XR_SETTINGS_SOCKET", str(d / "settings.sock")))
        s.send(json.dumps({"action": op, "value": v}).encode())
        j = json.loads(s.recv(65536))
        assert j["ok"], j
    return j


def normalize(vec):
    n = math.sqrt(sum(v * v for v in vec))
    return [v / n for v in vec]


def controls(t=0, **kw):
    h = {
        "origin": [0, 0, 0],
        "direction": [0, 0, -1],
        "menu": False,
        "trigger": False,
        "grip": False,
        "stick": [0, 0],
    }
    h.update(kw)
    return {
        "time_us": int(t * 1e6),
        "state": {
            "head": {"position": [0, 0, 0], "angles": [0, 0, 0]},
            "hands": [{"origin": [-0.12, -0.08, 0], "direction": [0, 0, -1]}, h],
        },
    }


def mark(s, detail):
    print(
        json.dumps(
            {"at": round(time.monotonic() - start, 3), "action": s, "result": detail},
            ensure_ascii=False,
        ),
        flush=True,
    )


def wait(t):
    time.sleep(max(0, start + t - time.monotonic()))


def dsh_controls():
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
        peer.settimeout(90)
        peer.connect(os.environ["XR_DSH_SOCKET"])
        peer.sendall(
            (
                json.dumps(
                    {
                        "prompt": "请在当前桌面调用 xros_show_controls 显示 A2XRUI 快捷控制面板，再调用 xros_companion_presence 设置 working，进度 66，完成后简短确认。"
                    }
                )
                + "\n"
            ).encode()
        )
        peer.shutdown(socket.SHUT_WR)
        tools = []
        calls = {}
        with peer.makefile("rb") as lines:
            for line in lines:
                event = json.loads(line)
                if event.get("type") == "tool_call":
                    calls[event.get("callId")] = event.get("tool")
                if event.get("type") == "tool_result":
                    result = event.get("result", {})
                    if isinstance(result, str):
                        try:
                            result = json.loads(result)
                        except ValueError:
                            result = {}
                    tools.append(
                        {
                            "tool": calls.get(event.get("callId")),
                            "status": event.get("status"),
                            "applied": result.get("applied")
                            if isinstance(result, dict)
                            else None,
                        }
                    )
        return tools


def minimize(w):
    wm(
        "WindowIntent",
        {
            "intent": "minimize",
            "window_server_generation": str(w["window_server_generation"]),
            "surface_id": str(w["surface_id"]),
        },
    )


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument(
    "--timeline",
    type=Path,
    help="write time-relative 6DoF JSON events for browser or CLI replay",
)
args = parser.parse_args()
pool = ThreadPoolExecutor(max_workers=1)
start = time.monotonic()
mark("initial", req("status"))
wm("SetAetherPreset", "qingkong")
wm("CompanionSkin", {"skin": "optical_crystal_core"})
win = next((w for w in wm()["windows"] if w["focused"]), None)
assert win, "two actual GTK windows required"
original = win["position_m"]
axis = normalize(original)
move = normalize([original[0] + 0.21, original[1] + 0.045, original[2]])
button = normalize([0.112, -0.122, -0.856])
seq = [
    controls(0),
    controls(7, direction=axis),
    controls(8, direction=axis, grip=True),
]
for i in range(1, 13):
    seq.append(
        controls(
            8.5 + i * 0.14,
            origin=[0.16 * i / 12, 0.06 * i / 12, 0],
            direction=normalize(
                [axis[k] + (move[k] - axis[k]) * i / 12 for k in range(3)]
            ),
            grip=True,
        )
    )
seq += [
    controls(10.8, direction=move, origin=[0.16, 0.06, 0]),
    controls(11),
    controls(23.3, menu=True),
    controls(24.4),
    controls(26, direction=button),
    controls(26.3, direction=button, trigger=True),
    controls(27.5, direction=button),
    controls(28),
]
# The private trace reader streams this file off the real-time input thread.
# Cross the two windows and return to neutral before the grab begins.
turn = [(0., 0.), (1., 0.), (3., 120.), (6., -60.), (7., 0.)]
motion = []
for (t0, a), (t1, b) in zip(turn, turn[1:]):
    for step in range(round((t1-t0)*RATE)):
        t = t0 + step/RATE
        event = controls(t)
        event["state"]["head"] = pose(a+(b-a)*(t-t0)/(t1-t0))["head"]
        motion.append(event)
seq = motion + seq[1:]
if args.timeline:
    args.timeline.write_text(json.dumps({"events": seq}, separators=(",", ":")) + "\n")
trace = d / "motion.trace"
with tempfile.NamedTemporaryFile(mode="w", dir=d) as stream:
    for event in seq:
        stream.write(json.dumps(event, separators=(",", ":")) + "\n")
    stream.flush()
    os.link(stream.name, trace)
    try:
        mark("motion-script", req("trace-play"))
        for _ in range(100):
            status = req("status")
            if status["playing"]:
                break
            if status["trace_error"]:
                raise RuntimeError(status["trace_error"])
            time.sleep(.02)
        else:
            raise RuntimeError("turn trace did not start")
    finally:
        if os.path.samefile(stream.name, trace):
            trace.unlink()
start = time.monotonic()
wait(3)
mark("bird", wm("CompanionSkin", {"skin": "origami_sky_bird"}))
wait(5)
mark("liuxia", wm("SetAetherPreset", "liuxia"))
wait(8)
mark("porcelain", wm("CompanionSkin", {"skin": "porcelain_spirit"}))
# Cold broker discovery can take several seconds on the board. Start the
# native process while the compositor independently applies the scripted drag.
wait(8.5)
setting_panel = sp.Popen(
    [
        "xr-settings",
        "--wm",
        scene,
        "--settings",
        os.environ.get("XR_SETTINGS_SOCKET", str(d / "settings.sock")),
    ]
)
wait(11.6)
new = next(
    w["position_m"] for w in wm()["windows"] if w["surface_id"] == win["surface_id"]
)
mark("drag", {"moved_m": math.dist(original, new), "before": original, "after": new})
wait(12)
mark("xingye", wm("SetAetherPreset", "xingye"))
wait(13)
# Open angular space for the action sheet for the native settings panel and subsequent action sheet.
for window in wm()["windows"]:
    if window["mapped"] and not window["minimized"]:
        minimize(window)
wait(14)
wait(15.4)
settings_surface = next(c for c in wm()["components"] if c["endpoint"] == "xr-settings")
mark(
    "settings-mapped",
    {"running": setting_panel.poll() is None, "nodes": settings_surface["node_count"]},
)
assert (
    settings_surface["node_count"] > 0
), "native settings still waiting for its first scene"
wait(16)
try:
    mark("settings-convergence", settings("convergence", False))
except Exception as e:
    mark("settings-failed", str(e))
wait(17)
setting_panel.terminate()
setting_panel.wait(timeout=3)
wait(17.5)
intent = pool.submit(dsh_controls)
mark("dsh-text-request", ["xros_show_controls", "xros_companion_presence"])
for second in (19, 20, 21, 22, 23, 24, 25, 26):
    wait(second)
    current = wm("GetSpatialSettings", {})
    mark(
        "spatial-state",
        {
            k: current.get(k)
            for k in ("cognitive_widget_surfaces", "companion_presence")
        },
    )
wait(29)
mark("rehearsal-ledger", wm("GetSpatialSettings", {})["snapshot_events"])
wait(30)
mark("final", req("status"))
# Preserve actual cloud completion time; the recording duration stays at 30 seconds.
mark("dsh-results", intent.result(timeout=95))
pool.shutdown()
