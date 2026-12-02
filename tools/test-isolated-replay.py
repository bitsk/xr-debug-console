#!/usr/bin/env python3
"""Exercise the actual Rust CLI and session-private input transport on a local Unix host."""
import argparse, base64, json, os, socket, subprocess, threading, time
from pathlib import Path
from tempfile import TemporaryDirectory


def run(binary, root):
    env = {**os.environ, "XDG_RUNTIME_DIR": str(root)}
    cli = [str(binary), "--debug-replay"]
    root.chmod(0o700)
    # Production transport exists. Even with a live server listening the driver
    # must reject this session and never connect to either production path.
    production = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    production.bind(str(root / "tracking.sock"))
    production.listen()
    check = subprocess.run(cli + ["serve"], env=env, capture_output=True, timeout=2)
    assert check.returncode != 0
    production.settimeout(0.05)
    try:
        production.accept()
        raise AssertionError("unexpected production connection")
    except TimeoutError:
        pass
    session = root / "xr-debug-replay"
    session.mkdir(mode=0o700)
    (session / "tracking.sock").symlink_to(root / "tracking.sock")
    assert (
        subprocess.run(
            cli + ["serve"], env=env, capture_output=True, timeout=2
        ).returncode
        != 0
    )
    try:
        production.accept()
        raise AssertionError("unexpected linked connection")
    except TimeoutError:
        pass
    (session / "tracking.sock").unlink()
    production.close()
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as ordinary:
        ordinary.bind(str(session / "tracking.sock"))
        ordinary.listen()
        p = subprocess.Popen(
            cli + ["serve"], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE
        )
        with ordinary.accept()[0] as peer:
            peer.send(b'{"type":"production tracking"}')
            peer.settimeout(2)
            assert (
                peer.recv(65536) == b""
            ), "virtual samples were sent to an unidentified receiver"
        assert p.wait(timeout=2) != 0
    (session / "tracking.sock").unlink()
    listeners = []
    samples = [[], []]
    for i, name in enumerate(["tracking.sock", "input.sock"]):
        server = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        server.bind(str(session / name))
        server.listen()
        listeners.append(server)
    daemon = subprocess.Popen(
        cli + ["serve"],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    def collect(server, rows):
        with server.accept()[0] as client:
            client.send(
                json.dumps(
                    {
                        "type": "IsolatedReplayEndpoint",
                        "stream": Path(server.getsockname()).name,
                        "authority": "virtual-only",
                    }
                ).encode()
            )
            while packet := client.recv(65536):
                rows.append(json.loads(packet))

    workers = [
        threading.Thread(target=collect, args=pair) for pair in zip(listeners, samples)
    ]
    for worker in workers:
        worker.start()

    def req(op, value=None, success=True):
        r = subprocess.run(
            cli + ["request", op],
            input=json.dumps(value or {}),
            capture_output=True,
            text=True,
            env=env,
            timeout=2,
        )
        assert (r.returncode == 0) == success, (op, r.stderr)
        return json.loads(r.stdout) if success else None

    try:
        for _ in range(70):
            if (session / "control.sock").is_socket():
                break
            time.sleep(0.01)
        # Optical fixture only: constant RGBA texels and a sparse inverse map.
        # The web-side client receives one sealed FD from the isolated driver.
        cap = session / "capture"
        cap.mkdir()
        with (cap / "inverse384").open("xb") as f:
            f.truncate(6 * 384 * 384 * 4)

        def render_preview():
            for _ in range(200):
                if (cap / "request").is_file():
                    break
                time.sleep(0.005)
            (cap / "request").unlink()
            (cap / "panel-1.rgba8").write_bytes(bytes([48, 98, 117, 255]) * 4)
            (cap / "panel-1.json").write_text(
                json.dumps(
                    {
                        "width": 2,
                        "height": 2,
                        "viewports": [[0, 0, 2, 2]],
                        "format": "RGBA8_SRGB",
                    }
                )
            )

        source = threading.Thread(target=render_preview)
        source.start()
        preview = req("preview")
        source.join()
        assert preview["width"] == 240 and preview["height"] == 230
        assert base64.b64decode(preview["rgb"]) == bytes([48, 98, 117]) * (240 * 230)
        req("trace-start")
        req(
            "pose",
            {
                "head": {"position": [0.1, 0.05, 0]},
                "hands": [{}, {"grip": True, "direction": [0, 0, -1]}],
            },
        )
        time.sleep(0.62)
        req("pose", {"unexpected_field": 123}, False)
        trace = req("trace-stop")
        assert trace["samples"] > 300, trace
        req("trace-play")
        time.sleep(0.24)
        stats = req("status")
        req("stop")
        assert daemon.wait(timeout=3) == 0
    finally:
        if daemon.poll() is None:
            daemon.terminate()
            daemon.wait()
        for server in listeners:
            server.close()
    for worker in workers:
        worker.join()
    head, hand = samples
    assert len(head) == len(hand) and len(head) > 500
    assert all(
        a["seq"] == b["seq"] and a["mono_ns"] == b["mono_ns"]
        for a, b in zip(head, hand)
    )
    assert all(
        a["seq"] < b["seq"] and a["mono_ns"] < b["mono_ns"]
        for a, b in zip(head, head[1:])
    )
    assert any(abs(h["value"]["position"][0] - 0.1) < 1e-6 for h in head)
    first = next(i for i, v in enumerate(hand) if v["value"][1]["grip"])
    assert any(
        not x["value"][1]["grip"]
        and x["mono_ns"] - hand[first]["mono_ns"] >= 480_000_000
        for x in hand[first + 1 :]
    )
    assert all(
        set(x["value"][0])
        == {"origin", "direction", "trigger", "grip", "menu", "stick"}
        for x in hand
    )
    out = {
        "optical_preview_matches_fixture": True,
        "production_accepted_connections": 0,
        "linked_endpoint_accepted_connections": 0,
        "unidentified_receiver_samples": 0,
        "head_samples": len(head),
        "hand_samples": len(hand),
        "observed_hz": (len(head) - 1)
        * 1e9
        / (head[-1]["mono_ns"] - head[0]["mono_ns"]),
        "missed_deadlines": stats["missed_ticks"],
        "backpressure_drops": stats["backpressure_drops"],
        "trace_samples": trace["samples"],
        "stale_manual_grip_released": True,
    }
    print(json.dumps(out))


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("binary", type=Path)
    ap.add_argument("--scratch", required=True, type=Path)
    a = ap.parse_args()
    with TemporaryDirectory(dir=a.scratch) as private:
        run(a.binary.resolve(), Path(private).resolve())
