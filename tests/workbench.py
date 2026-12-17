#!/usr/bin/env python3
"""Exercise the HTTP workbench with the actual settings broker, Synapse and headless WM."""
import argparse
import base64
from contextlib import ExitStack
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import time


def exercise(binaries, broker):
    with tempfile.TemporaryDirectory() as scratch, ExitStack() as children:
        root = Path(scratch)
        media, logs = root / "media", root / "logs"
        for directory in [media, logs]:
            directory.mkdir()
        token = secrets.token_hex(32)
        env = dict(
            os.environ,
            XDG_RUNTIME_DIR=scratch,
            XDG_DATA_HOME=str(root / "data"),
            XDG_CONFIG_HOME=str(root / "config"),
            XR_CONSOLE_TOKEN=token,
            XR_CONSOLE_MEDIA_DIR=str(media),
            XR_CONSOLE_LOG_DIR=str(logs),
            XR_SHELL_SOCKET=str(root / "scene"),
            XR_SETTINGS_SOCKET=str(root / "settings"),
            XROS_SYNAPSE_SOCKET=str(root / "synapse"),
            PATH=str(binaries) + os.pathsep + os.environ["PATH"],
        )

        def start(*argv):
            proc = subprocess.Popen(
                argv,
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )

            def finish():
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()

            children.callback(finish)
            return proc

        wm = start(binaries / "examples/cognitive_fixture", root / "scene")
        assert any(line.strip() == "ready" for line in wm.stdout)
        syn = start(binaries / "xr-synapse", "serve", root / "synapse")
        settings = start(broker, "--wm", root / "scene", "--socket", root / "settings")
        server = start(binaries / "xr-debug-server", "--offline", "--port", "0")
        banner = server.stderr.readline()
        port = int(banner.split()[-1])
        for _ in range(150):
            if (root / "settings").is_socket() and (root / "synapse").is_socket():
                break
            assert syn.poll() is None and settings.poll() is None
            time.sleep(0.02)

        def api(path, value, bearer=token, origin=None):
            client = http.client.HTTPConnection("127.0.0.1", port, timeout=32)
            try:
                headers = {
                    "Authorization": "Bearer " + bearer,
                    "Content-Type": "application/json",
                }
                if origin:
                    headers["Origin"] = origin
                client.request("POST", "/api/" + path, json.dumps(value), headers)
                res = client.getresponse()
                data = res.read()
                return res.status, (
                    json.loads(data)
                    if "json" in res.getheader("Content-Type")
                    else data
                )
            finally:
                client.close()

        def observation(path, headers=None):
            client = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                client.request("GET", path, headers=headers or {})
                response = client.getresponse()
                return response.status, response.read()
            finally:
                client.close()

        auth = {"Authorization": "Bearer " + token}
        for path in ["/api/state", "/api/hands", "/ws/state", "/frame.jpg", "/api/cameras/frames"]:
            assert observation(path)[0] == 401
        assert json.loads(observation("/api/state", auth)[1])["mode"] == "offline"
        assert observation("/frame.jpg", auth)[0] == 503
        assert observation("/workbench.html", auth)[0] == 404

        assert api("device", {"action": "microphone"}, "")[0] == 401
        assert api("device", {"action": "haptic", "hand": "unknown"})[0] == 409
        assert api("connect", {}, "")[0] == 401
        assert api("connect", {}, origin="https://untrusted.invalid")[0] == 403
        assert api("connect", {})[1]["terminal_enabled"] is False
        assert api("terminal", {"credential": token})[0] == 409
        assert api("replay/status", {})[0] in (403, 409)
        def agent(**value):
            return api("settings", {"action": "zhiwei", "value": value})[1]

        def task(**value):
            return api("settings", {"action": "zhiwei_task", "value": value})[1]

        assert not task(op="start", host="other", prompt="reject")["ok"]
        assert not task(op="start", engine="unknown", prompt="reject")["ok"]
        assert not task(op="start", engine="codex", prompt="unverified")["ok"]
        # The isolated runtime has no DSH socket. Failure must survive view changes.
        turn = task(op="start", prompt="offline")["result"]
        assert turn["engine"] == "dsh" and turn["host"] == "local"
        for _ in range(50):
            turn = task(op="read", id=turn["id"])["result"]
            if turn["status"] != "running":
                break
            time.sleep(0.02)
        assert turn["status"] == "failed" and turn["text"] is None
        assert task(op="list")["result"][0]["id"] == turn["id"]
        assert agent(op="status")["result"]["provider"] == "deepseek-official"
        assert not agent(op="save", provider="openai", model="deepseek-flash")["ok"]
        assert not agent(op="install", version="unchecked")["ok"]
        secret = secrets.token_hex(24)
        result = agent(op="save", provider="openai", model="gpt-4.1-mini", api_key=secret)
        assert result["ok"] and secret not in json.dumps(result)
        encrypted = root / "config/credstore.encrypted/openai.key"
        assert encrypted.stat().st_mode & 0o777 == 0o600 and secret.encode() not in encrypted.read_bytes()
        assert subprocess.check_output(["systemd-creds", "--user", "--name=openai.key",
                                        "decrypt", str(encrypted), "-"]) == secret.encode()
        assert agent(op="save", provider="openai", model="gpt-4.1")["ok"]
        state = agent(op="status")["result"]
        assert state["model"] == "gpt-4.1" and [p["id"] for p in state["providers"] if p["configured"]] == ["openai"]
        assert agent(op="clear", provider="openai")["ok"] and not encrypted.exists()
        current = api("settings", {"action": "state"})[1]["result"]
        assert current["presets"] and current["snapshot_events"] == []
        for action, value in [("preset", "xingye"), ("skin", "origami_sky_bird")]:
            assert api("settings", {"action": action, "value": value})[1]["ok"]
        current = api("settings", {"action": "state"})[1]["result"]
        assert (
            current["active_theme"] == "xingye"
            and current["skin"] == "origami_sky_bird"
        )
        scene = api("desktop", {"action": "state"})[1]
        assert scene["widget_outline"] == [] and isinstance(
            scene["stats"]["shm_commits"], int
        )
        assert (
            api("desktop", {"action": "window", "intent": {"intent": "unknown"}})[0]
            == 409
        )
        realms = api("synapse", {"op": "status"})[1]["realms"]
        assert len(realms) == 5 and all(entry["state"] is None for entry in realms)
        assert api("synapse", {"op": "request_gate"})[0] == 409
        content = b"spatial workbench media" * 65536
        item = {
            "action": "upload",
            "library": "media",
            "name": "capture.bin",
        }

        def upload(data):
            client = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
            headers = {
                "Authorization": "Bearer " + token,
                "Content-Type": "application/octet-stream",
                "X-XR-File": base64.b64encode(json.dumps(item).encode()).decode(),
            }
            try:
                client.request("POST", "/api/files/upload", data, headers)
                res = client.getresponse()
                return res.status, json.load(res)
            finally:
                client.close()

        # A disconnected upload must release its anonymous inode without publishing a partial file.
        partial = dict(item, name="incomplete.bin")
        client = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        client.putrequest("POST", "/api/files/upload")
        client.putheader("Authorization", "Bearer " + token)
        client.putheader(
            "X-XR-File", base64.b64encode(json.dumps(partial).encode()).decode()
        )
        client.putheader("Content-Length", "8192")
        client.endheaders()
        client.send(b"partial")
        client.close()
        assert not (media / partial["name"]).exists()
        assert upload(content) == (200, {"bytes": len(content)})
        assert upload(b"replacement")[0] == 409
        assert api("files/download", item) == (200, content)
        (media / "link.bin").symlink_to(root / "outside")
        (root / "outside").write_text("outside")
        os.link(root / "outside", media / "hardlink")
        for name in ["../outside", "link.bin", "hardlink", ".hidden"]:
            assert api("files/download", {"library": "media", "name": name})[0] == 409
        print(
            json.dumps(
                {
                    "settings": "live",
                    "synapse_realms": len(realms),
                    "window_snapshot": "live",
                    "unauthorized_and_foreign_origin_rejected": True,
                    "terminal_default": "closed",
                    "production_replay_rejected": True,
                    "file_roundtrip_sha256": hashlib.sha256(content).hexdigest(),
                    "stream_upload_and_download_bytes": len(content),
                    "incomplete_upload_unpublished": True,
                    "file_collision_traversal_and_links_rejected": True,
                }
            )
        )


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("release_dir", type=Path)
    p.add_argument("settingsd", type=Path)
    a = p.parse_args()
    exercise(a.release_dir.resolve(), a.settingsd.resolve())
