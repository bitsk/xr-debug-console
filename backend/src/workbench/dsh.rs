// SPDX-License-Identifier: GPL-3.0-or-later
use super::control::endpoint;
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    net::{Shutdown, TcpStream},
    os::{fd::AsRawFd, unix::net::UnixStream},
    time::Duration,
};

pub fn connect(request: &Value) -> io::Result<UnixStream> {
    let prompt = request["prompt"]
        .as_str()
        .filter(|p| !p.trim().is_empty() && p.len() <= 6144 && !p.contains('\0'))
        .ok_or_else(|| io::Error::other("invalid prompt"))?;
    let mut peer =
        UnixStream::connect(endpoint("XR_DSH_SOCKET", "xr-cognitive/xr-agent-dsh.sock")?)?;
    peer.set_read_timeout(Some(Duration::from_secs(180)))?;
    peer.set_write_timeout(Some(Duration::from_secs(5)))?;
    serde_json::to_writer(&peer, &json!({"prompt":prompt}))?;
    peer.write_all(b"\n")?;
    peer.shutdown(Shutdown::Write)?;
    Ok(peer)
}
pub fn stream(web: &mut TcpStream, peer: UnixStream) -> io::Result<()> {
    web.set_write_timeout(Some(Duration::from_secs(5)))?;
    write!(web,"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nCache-Control: no-store\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\n\r\n")?;
    let mut source = BufReader::new(peer);
    let mut line = Vec::new();
    loop {
        if source.buffer().is_empty() {
            let mut fds = [source.get_ref().as_raw_fd(), web.as_raw_fd()].map(|fd| libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            });
            let ready = unsafe { libc::poll(fds.as_mut_ptr(), 2, 180_000) };
            if ready < 0 {
                return Err(io::Error::last_os_error());
            }
            if ready == 0 || fds[1].revents != 0 {
                break;
            }
        }
        line.clear();
        if source.by_ref().take(131073).read_until(b'\n', &mut line)? == 0 {
            break;
        }
        if line.len() > 131072 {
            return Err(io::Error::other("oversized agent event"));
        }
        let Ok(ev) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        let display = match ev["type"].as_str() {
            Some("tool_call") => json!({"type":"tool_call","tool":ev["tool"],"id":ev["callId"]}),
            Some("tool_result") => {
                json!({"type":"tool_result","id":ev["callId"],"status":ev["status"]})
            }
            Some("final") => json!({"type":"final","text":ev["text"],"reason":ev["reason"]}),
            _ if ev["phase"] == "step_start" => json!({"type":"step_start"}),
            _ if ev["ok"] == false => {
                json!({"type":"error","error":"managed DSH request unavailable"})
            }
            _ => continue,
        };
        serde_json::to_writer(&mut *web, &display)?;
        web.write_all(b"\n")?;
        web.flush()?;
    }
    Ok(())
}
