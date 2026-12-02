// SPDX-License-Identifier: GPL-3.0-or-later
use super::secret_matches;
use crate::http::{json_reply, Request};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use serde_json::{json, Value};
use std::{
    env,
    fs::{self, File},
    io::{self, Read, Write},
    net::TcpStream,
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::{net::UnixStream, process::CommandExt},
    },
    path::PathBuf,
    process::Command,
    sync::Mutex,
    time::{Duration, Instant},
};
use tungstenite::{
    protocol::{Role, WebSocket, WebSocketConfig},
    Message,
};
const SOCKET: &str = "/run/xr-debug-pty/console.sock";
fn deny() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "terminal unavailable")
}
fn credential() -> io::Result<String> {
    let dir = env::var_os("CREDENTIALS_DIRECTORY").ok_or_else(deny)?;
    let data = fs::read_to_string(PathBuf::from(dir).join("terminal.token"))?;
    let s = data.trim();
    if !(32..=256).contains(&s.len()) || !s.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(deny());
    }
    Ok(s.into())
}
pub struct Terminal {
    key: Option<String>,
    ticket: Mutex<Option<(String, Instant)>>,
}
impl Terminal {
    pub fn new(on: bool) -> io::Result<Self> {
        Ok(Self {
            key: if on { Some(credential()?) } else { None },
            ticket: Mutex::new(None),
        })
    }
    pub fn enabled(&self) -> bool {
        self.key.is_some()
    }
    pub fn ticket(&self, v: &Value) -> io::Result<Value> {
        if !secret_matches(
            self.key.as_deref().ok_or_else(deny)?,
            v["credential"].as_str().unwrap_or(""),
        ) {
            return Err(deny());
        }
        let mut b = [0u8; 32];
        File::open("/dev/urandom")?.read_exact(&mut b)?;
        let nonce = URL_SAFE_NO_PAD.encode(b);
        *self.ticket.lock().map_err(|_| deny())? =
            Some((nonce.clone(), Instant::now() + Duration::from_secs(15)));
        Ok(json!({"ticket":nonce}))
    }
    pub fn websocket(&self, mut stream: TcpStream, r: &Request, origin: &str) -> io::Result<()> {
        let rejected = |s: &mut TcpStream| {
            json_reply(
                s,
                403,
                &json!({"error":"Terminal authorization required"}),
                false,
            )
        };
        let Some(key) = &self.key else {
            return rejected(&mut stream);
        };
        let offered = r
            .headers
            .get("sec-websocket-protocol")
            .and_then(|v| v.strip_prefix("xr-pty."))
            .unwrap_or("");
        let wskey = r
            .headers
            .get("sec-websocket-key")
            .map(String::as_str)
            .unwrap_or("");
        if r.version != "HTTP/1.1"
            || r.headers.get("origin").map(String::as_str) != Some(origin)
            || !r.same_origin(origin)
            || !r
                .headers
                .get("upgrade")
                .is_some_and(|s| s.eq_ignore_ascii_case("websocket"))
            || !r.headers.get("connection").is_some_and(|s| {
                s.split(',')
                    .any(|k| k.trim().eq_ignore_ascii_case("upgrade"))
            })
            || r.headers.get("sec-websocket-version").map(String::as_str) != Some("13")
            || STANDARD.decode(wskey).map_or(true, |v| v.len() != 16)
        {
            return rejected(&mut stream);
        }
        {
            let mut slot = self.ticket.lock().map_err(|_| deny())?;
            if !slot.as_ref().is_some_and(|(nonce, until)| {
                *until > Instant::now() && secret_matches(nonce, offered)
            }) {
                return rejected(&mut stream);
            }
            slot.take();
        }
        let mut worker = match UnixStream::connect(SOCKET) {
            Ok(v) => v,
            Err(_) => {
                return json_reply(
                    &mut stream,
                    503,
                    &json!({"error":"Isolated PTY service unavailable"}),
                    false,
                )
            }
        };
        worker.set_write_timeout(Some(Duration::from_secs(3)))?;
        worker.write_all(&(key.len() as u16).to_be_bytes())?;
        worker.write_all(key.as_bytes())?;
        stream.set_write_timeout(Some(Duration::from_secs(3)))?;
        write!(stream,"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: xr-pty.{offered}\r\nSec-WebSocket-Accept: {}\r\n\r\n",tungstenite::handshake::derive_accept_key(wskey.as_bytes()))?;
        let mut ws = WebSocket::from_raw_socket(
            stream,
            Role::Server,
            Some(
                WebSocketConfig::default()
                    .max_message_size(Some(8192))
                    .max_frame_size(Some(8192)),
            ),
        );
        ws.get_mut()
            .set_read_timeout(Some(Duration::from_secs(2)))?;
        let mut buf = [0u8; 4096];
        loop {
            let (client, pty) = ready(ws.get_ref().as_raw_fd(), worker.as_raw_fd())?;
            if client {
                match ws.read() {
                    Ok(Message::Binary(b)) => worker.write_all(&b)?,
                    Ok(Message::Text(s)) => worker.write_all(s.as_bytes())?,
                    Ok(Message::Ping(_) | Message::Pong(_)) => {
                        ws.flush().map_err(io::Error::other)?
                    }
                    _ => break,
                }
            }
            if pty {
                let n = worker.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                ws.send(Message::Binary(buf[..n].to_vec().into()))
                    .map_err(io::Error::other)?;
            }
        }
        Ok(())
    }
}
fn ready(a: i32, b: i32) -> io::Result<(bool, bool)> {
    let mut fds = [a, b].map(|fd| libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    });
    loop {
        if unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) } >= 0 {
            return Ok((fds[0].revents != 0, fds[1].revents != 0));
        }
        let e = io::Error::last_os_error();
        if e.kind() != io::ErrorKind::Interrupted {
            return Err(e);
        }
    }
}
// Only the separately sandboxed socket-activated worker owns a PTY. The web process
// cannot start a shell or pass an executable, UID, command line or environment.
pub fn worker() -> io::Result<()> {
    if unsafe { libc::geteuid() } == 0
        || unsafe { libc::prctl(libc::PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) } != 1
    {
        return Err(deny());
    }
    let fd = unsafe { libc::fcntl(0, libc::F_DUPFD_CLOEXEC, 3) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut peer = unsafe { UnixStream::from_raw_fd(fd) };
    peer.set_read_timeout(Some(Duration::from_secs(3)))?;
    let mut len = [0; 2];
    peer.read_exact(&mut len)?;
    let n = usize::from(u16::from_be_bytes(len));
    if !(32..=256).contains(&n) {
        return Err(deny());
    }
    let mut bytes = vec![0; n];
    peer.read_exact(&mut bytes)?;
    if !secret_matches(
        &credential()?,
        std::str::from_utf8(&bytes).map_err(|_| deny())?,
    ) {
        return Err(deny());
    }
    peer.set_read_timeout(None)?;
    peer.set_write_timeout(Some(Duration::from_secs(3)))?;
    let mut master = -1;
    let mut slave = -1;
    let size = libc::winsize {
        ws_row: 24,
        ws_col: 92,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    if unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null(),
            &size,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    let mut pty = unsafe { File::from_raw_fd(master) };
    let tty = unsafe { File::from_raw_fd(slave) };
    if unsafe { libc::fcntl(master, libc::F_SETFD, libc::FD_CLOEXEC) } < 0
        || unsafe { libc::fcntl(slave, libc::F_SETFD, libc::FD_CLOEXEC) } < 0
    {
        return Err(io::Error::last_os_error());
    }
    let mut shell = Command::new("/bin/sh");
    shell
        .arg("-i")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", "/tmp")
        .env("TERM", "dumb")
        .current_dir("/tmp")
        .stdin(tty.try_clone()?)
        .stdout(tty.try_clone()?)
        .stderr(tty);
    unsafe {
        shell.pre_exec(|| {
            if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        })
    };
    let mut child = shell.spawn()?;
    let result = (|| -> io::Result<()> {
        let mut b = [0u8; 4096];
        loop {
            let (a, c) = ready(peer.as_raw_fd(), pty.as_raw_fd())?;
            if a {
                let n = peer.read(&mut b)?;
                if n == 0 {
                    break;
                }
                pty.write_all(&b[..n])?;
            }
            if c {
                let n = match pty.read(&mut b) {
                    Err(e) if e.raw_os_error() == Some(libc::EIO) => break,
                    other => other?,
                };
                if n == 0 {
                    break;
                }
                peer.write_all(&b[..n])?;
            }
        }
        Ok(())
    })();
    drop(pty);
    unsafe { libc::kill(-(child.id() as i32), libc::SIGHUP) };
    let _ = child.kill();
    let _ = child.wait();
    result
}
