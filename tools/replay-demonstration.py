#!/usr/bin/env python3
"""Drive a 30-second demonstration using the private desktop and installed tools."""
from pathlib import Path
import math, os, time, json, socket, subprocess as sp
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
                json.dumps({"prompt": "请显示 A2XRUI 快捷控制面板。使用 xros_show_controls 工具。"})
                + "\n"
            ).encode()
        )
        peer.shutdown(socket.SHUT_WR)
        tools = []
        with peer.makefile("rb") as lines:
            for line in lines:
                event = json.loads(line)
                if event.get("type") == "tool_result":
                    tools.append(
                        {"tool": event.get("tool"), "error": bool(event.get("isError"))}
                    )
        return tools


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
button = normalize([0.122, -0.208, -0.986])
seq = [
    controls(0),
    controls(9, direction=axis),
    controls(9.25, direction=axis, grip=True),
]
for i in range(1, 13):
    seq.append(
        controls(
            9.3 + i * 0.09,
            direction=normalize(
                [axis[k] + (move[k] - axis[k]) * i / 12 for k in range(3)]
            ),
            grip=True,
        )
    )
seq += [
    controls(10.6, direction=move),
    controls(11),
    controls(24, menu=True),
    controls(24.35),
    controls(26, direction=button),
    controls(26.4, direction=button, trigger=True),
    controls(26.75, direction=button),
    controls(28),
]
mark("motion-script", req("play", {"events": seq}))
wait(3)
mark("bird", wm("CompanionSkin", {"skin": "origami_sky_bird"}))
wait(5)
mark("liuxia", wm("SetAetherPreset", "liuxia"))
wait(8)
mark("porcelain", wm("CompanionSkin", {"skin": "porcelain_spirit"}))
wait(11.6)
new = next(
    w["position_m"] for w in wm()["windows"] if w["surface_id"] == win["surface_id"]
)
mark("drag", {"moved_m": math.dist(original, new), "before": original, "after": new})
wait(12)
mark("xingye", wm("SetAetherPreset", "xingye"))
wait(14)
setting_panel = sp.Popen(
    [
        "xr-settings",
        "--wm",
        scene,
        "--settings",
        os.environ.get("XR_SETTINGS_SOCKET", str(d / "settings.sock")),
    ]
)
wait(16)
try:
    mark("settings-convergence", settings("convergence", False))
except Exception as e:
    mark("settings-failed", str(e))
wait(18)
setting_panel.terminate()
setting_panel.wait(timeout=3)
wait(19)
intent = pool.submit(dsh_controls)
mark("dsh-text-request", "xros_show_controls")
wait(22)
agent = sp.Popen(
    ["xr-agxrui-bridge", "agent", scene], stdin=sp.PIPE, stdout=sp.PIPE, text=True
)
agent.stdin.write(
    json.dumps(
        {
            "type": "AG_XRUI_COMPANION_PRESENCE",
            "payload": {"state": "working", "progress_percent": 66},
        }
    )
    + "\n"
)
agent.stdin.flush()
mark("working", agent.stdout.readline().strip())
wait(28)
mark("rehearsal-ledger", wm("GetSpatialSettings", {})["snapshot_events"])
wait(30)
agent.terminate()
agent.wait(timeout=3)
mark("final", req("status"))
# Preserve actual cloud completion time; the recording duration stays at 30 seconds.
mark("dsh-results", intent.result(timeout=95))
pool.shutdown()
