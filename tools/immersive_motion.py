"""Exercise the isolated Direct OpenXR socket and both menu transitions on MIX."""
import json
import math
import os
from pathlib import Path
import subprocess
import time

from dynamic_motion import capture, pose, request, shell, trajectory


def wait_for(description, read, timeout=12):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = read()
        if value:
            return value
        time.sleep(.04)
    raise TimeoutError(description)


def layout(directory):
    result = []
    while True:
        page = shell(directory, "GetLayout", {"offset": len(result)})
        result.extend(page["items"])
        if len(result) >= page["total"]:
            return result


def menu():
    hands = pose(0)
    hands["hands"][1]["menu"] = True
    request("pose", hands)
    time.sleep(.12)
    request("pose", pose(0))


def capture_panel(directory, output, name):
    source = directory / "capture"
    previous = set(source.glob("panel-*.json"))
    ticket = source / "request"
    with ticket.open("x") as f:
        f.write("scan\n")
    packet = wait_for(name, lambda: next(iter(set(source.glob("panel-*.json")) - previous), None))
    # Metadata follows the raw pixels. Wait until the JSON write is complete.
    wait_for("readback metadata", lambda: packet.read_bytes().endswith(b"\n"))
    metadata = json.loads(packet.read_bytes())
    pixels = packet.with_suffix(".rgba8")
    if len(metadata["viewports"]) != 2 or pixels.stat().st_size != metadata["width"] * metadata["height"] * 4:
        raise ValueError("incomplete stereo readback")
    pixels.rename(output / (name + ".rgba8"))
    packet.rename(output / (name + ".json"))
    return metadata["frame"]


def run_cinema(output, directory):
    runtime = directory.parent
    if runtime.name != "xr-isolated-runtime" or not (directory / "capture").is_dir():
        raise ValueError("dedicated OpenXR runtime and private Direct capture directory required")
    if shell(directory)["opaque_session"] is not None:
        raise ValueError("isolated desktop already has an immersive client")
    before = layout(directory)
    dock = next(c["component_id"] for c in shell(directory)["components"] if c["endpoint"] == "dock")
    dock_visible = lambda items: any(i["id"].startswith(f"node:{dock}:") for i in items)
    if not dock_visible(before):
        raise ValueError("Dock must be visible at entry")
    eyes = output.parent / "eyes"
    eyes.mkdir(mode=0o700)
    env = os.environ | {"XR_OPENXR_RUNTIME_DIR": str(runtime)}
    request("pose", pose(0))
    def playing():
        result = subprocess.run(["xr-cinema", "ctl", '{"op":"status"}'], env=env,
                                capture_output=True, timeout=3)
        if result.returncode:
            return None
        state = json.loads(result.stdout)["state"]
        if state["decoded_frames"] and not (state.get("decoder") or {}).get("hardware"):
            raise RuntimeError("cinema did not select the hardware video decoder")
        return state if state["ready"] and state["decoded_frames"] > 0 else None

    frames = {}
    with (eyes / "cinema.log").open("w") as log:
        app = subprocess.Popen(["xr-cinema", "--demo=flat2d"], env=env, stdout=log, stderr=log)
        try:
            wait_for("opaque projection", lambda: shell(directory)["opaque_session"])
            wait_for("hidden desktop", lambda: not layout(directory))
            frames["cinema"] = capture_panel(directory, eyes, "cinema")
            first = wait_for("decoded video", playing)
            rows, spans = trajectory({"cinema": ([0, -12, 12, -12, 12, 0], [15] * 5)})
            capture(output, directory, [], "cinema", rows, spans)
            last = playing()
            if not last or any(last[key] <= first[key] for key in ("decoded_frames", "submitted_frames")):
                raise ValueError("video decoding or OpenXR submissions stalled")
            menu()
            wait_for("system overlay", lambda: shell(directory)["system_overlay"] and layout(directory))
            frames["overlay"] = capture_panel(directory, eyes, "overlay")
            menu()
            wait_for("pure cinema again", lambda: not shell(directory)["system_overlay"] and not layout(directory))
            menu()
            target = wait_for("exit button", lambda: next((n for n in layout(directory)
                              if n["id"].endswith(":exit-immersive")), None))
            hand = pose(0)
            delta = [p-o for p, o in zip(target["position_m"], hand["hands"][1]["origin"])]
            hand["hands"][1]["direction"] = [x / math.hypot(*delta) for x in delta]
            for pressed in (False, True, False):
                hand["hands"][1]["trigger"] = pressed
                request("pose", hand)
                time.sleep(.12)
            if app.wait(timeout=10) != 0:
                raise RuntimeError("cinema did not exit cleanly")
            wait_for("restored Dock", lambda: shell(directory)["opaque_session"] is None and dock_visible(layout(directory)))
            frames["desktop"] = capture_panel(directory, eyes, "desktop")
            data = json.loads(output.read_bytes())
            data["stereo_readback_frames"] = frames
            data["playback"] = {key: last[key] - first[key] for key in ("decoded_frames", "submitted_frames")}
            data["video_size"] = last["video_size"]
            output.write_text(json.dumps(data, indent=2))
        finally:
            if app.poll() is None:
                subprocess.run(["xr-cinema", "ctl", '{"op":"quit"}'], env=env, timeout=3, check=False)
                try:
                    app.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    app.kill()
                    app.wait()
            request("pose", pose(0))
