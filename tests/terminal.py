#!/usr/bin/env python3
"""Exercise the isolated PTY worker, a rejected credential and disconnect cleanup."""
import argparse
import os
from pathlib import Path
import secrets
import socket
import struct
import subprocess
import tempfile


def check(exe):
    if os.getuid() == 0:
        raise RuntimeError("run as an ordinary user")
    with tempfile.TemporaryDirectory() as temporary:
        key = secrets.token_bytes(32).hex().encode()
        fd = os.memfd_create("fixture-operator", os.MFD_CLOEXEC)
        try:
            os.write(fd, key)
            (Path(temporary) / "terminal.token").symlink_to(f"/proc/self/fd/{fd}")
            for authorized in (False, True):
                client, worker = socket.socketpair()
                client.settimeout(5)
                with client, worker:
                    proc = subprocess.Popen(
                        [
                            "setpriv",
                            "--no-new-privs",
                            str(exe),
                            "--workbench",
                            "--pty-worker",
                        ],
                        stdin=worker,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        env={**os.environ, "CREDENTIALS_DIRECTORY": temporary},
                        pass_fds=(fd,),
                    )
                    try:
                        worker.close()
                        offered = key if authorized else b"0" * 32
                        client.sendall(struct.pack(">H", len(offered)) + offered)
                        if not authorized:
                            assert proc.wait(timeout=4) != 0
                            continue
                        client.sendall(b"""printf 'PTYRESULT=%d\\n' "$((7*9))"\n""")
                        output = b""
                        while b"PTYRESULT=63" not in output:
                            more = client.recv(4096)
                            assert more and len(output) < 65536
                            output += more
                        client.close()
                        assert proc.wait(timeout=4) == 0
                    finally:
                        if proc.poll() is None:
                            proc.kill()
                        proc.wait()
        finally:
            os.close(fd)
    print(
        "PTY worker rejected wrong credential, produced command output, closed on disconnect"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    check(parser.parse_args().executable.resolve())
