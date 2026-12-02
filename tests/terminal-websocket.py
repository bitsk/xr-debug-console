#!/usr/bin/env python3
"""Run the real WebSocket and PTY worker on loopback in a disposable mount namespace."""
import argparse
from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile


def inside(executable):
    import websocket

    if os.geteuid() == 0 or not any(
        line.split()[4] == "/run" and " - tmpfs " in line
        for line in Path("/proc/self/mountinfo").read_text().splitlines()
    ):
        raise RuntimeError("ordinary user and private /run required")
    directory = Path("/run/xr-debug-pty")
    directory.mkdir(mode=0o700, exist_ok=True)
    key, operator = secrets.token_hex(32), secrets.token_hex(32)
    with tempfile.TemporaryDirectory() as creds, closing(
        socket.socket(socket.AF_UNIX)
    ) as listener:
        fd = os.memfd_create("test-terminal-credential", os.MFD_CLOEXEC)
        os.write(fd, key.encode())
        (Path(creds) / "terminal.token").symlink_to(f"/proc/self/fd/{fd}")
        listener.bind(str(directory / "console.sock"))
        listener.listen(1)
        listener.settimeout(8)
        env = {
            **os.environ,
            "CREDENTIALS_DIRECTORY": creds,
            "XR_CONSOLE_TOKEN": operator,
        }
        server = subprocess.Popen(
            [executable, "--workbench", "--port", "0", "--enable-terminal"],
            env=env,
            pass_fds=(fd,),
            stderr=subprocess.PIPE,
            text=True,
        )
        child = None
        try:
            port = int(server.stderr.readline().split()[-1])

            def ticket(credential):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    conn.request(
                        "POST",
                        "/api/terminal",
                        json.dumps({"credential": credential}),
                        {
                            "Authorization": "Bearer " + operator,
                            "Content-Type": "application/json",
                        },
                    )
                    result = conn.getresponse()
                    return result.status, json.load(result)
                finally:
                    conn.close()

            assert ticket(operator)[0] == 409
            status, grant = ticket(key)
            assert status == 200
            protocol = "xr-pty." + grant["ticket"]
            url = f"ws://127.0.0.1:{port}/terminal"

            def connect(origin):
                return websocket.create_connection(
                    url, subprotocols=[protocol], origin=origin, timeout=5
                )

            origin = f"http://127.0.0.1:{port}"

            def rejected(origin):
                try:
                    connect(origin).close()
                except websocket.WebSocketBadStatusException as e:
                    assert e.status_code == 403
                else:
                    raise AssertionError("unauthorized terminal connection")

            rejected("https://foreign.invalid")
            ws = connect(origin)
            try:
                with listener.accept()[0] as peer:
                    child = subprocess.Popen(
                        [
                            "setpriv",
                            "--no-new-privs",
                            executable,
                            "--workbench",
                            "--pty-worker",
                        ],
                        stdin=peer,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        env={
                            "PATH": os.environ["PATH"],
                            "CREDENTIALS_DIRECTORY": creds,
                        },
                        pass_fds=(fd,),
                    )
                rejected(origin)
                ws.send("printf 'XRTERM=%d\\n' \"$((6*11))\"\n")
                data = b""
                while b"XRTERM=66" not in data and len(data) < 65536:
                    chunk = ws.recv()
                    assert isinstance(chunk, bytes) and chunk
                    data += chunk
                assert b"XRTERM=66" in data
            finally:
                ws.close(timeout=1)
            assert child.wait(timeout=5) == 0
            print(
                json.dumps(
                    {
                        "separate_operator_credential": True,
                        "foreign_origin_rejected": True,
                        "used_ticket_rejected": True,
                        "authenticated_websocket_pty": True,
                        "disconnect_reaped_worker": True,
                    }
                )
            )
        finally:
            server.terminate()
            server.wait(timeout=5)
            if child is not None and child.poll() is None:
                child.kill()
                child.wait()
            os.close(fd)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    parser.add_argument("--inside", action="store_true", help=argparse.SUPPRESS)
    a = parser.parse_args()
    if a.inside:
        inside(str(a.executable.resolve()))
    else:
        subprocess.run(
            [
                "bwrap",
                "--unshare-all",
                "--die-with-parent",
                "--ro-bind",
                "/",
                "/",
                "--proc",
                "/proc",
                "--dev",
                "/dev",
                "--tmpfs",
                "/tmp",
                "--tmpfs",
                "/run",
                "--",
                sys.executable,
                str(Path(__file__).resolve()),
                str(a.executable.resolve()),
                "--inside",
            ],
            check=True,
        )
