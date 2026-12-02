// SPDX-License-Identifier: GPL-3.0-or-later
mod control;
mod credential;
mod device;
mod monitor;
mod dsh;
mod files;
pub mod replay;
mod terminal;
use crate::http::{self, Permit, Request};
use serde_json::json;
use std::{
    env, fs, io,
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::PathBuf,
    sync::{atomic::AtomicUsize, Arc},
};
use terminal::Terminal;

struct Server {
    token: String,
    connections: AtomicUsize,
    agent: AtomicUsize,
    terminal: Terminal,
}
pub(super) fn secret_matches(expected: &str, offered: &str) -> bool {
    expected.len() == offered.len()
        && expected
            .bytes()
            .zip(offered.bytes())
            .fold(0u8, |d, (a, b)| d | (a ^ b))
            == 0
}
fn asset(name: &str) -> Option<(&'static [u8], &'static str)> {
    Some(match name {
        "/" | "/workbench.html" => (
            &include_bytes!("../../../frontend/workbench.html")[..],
            "text/html; charset=utf-8",
        ),
        "/workbench.css" => (
            include_bytes!("../../../frontend/workbench.css"),
            "text/css; charset=utf-8",
        ),
        "/workbench.js" => (
            include_bytes!("../../../frontend/workbench.js"),
            "text/javascript",
        ),
        "/replay.js" => (
            include_bytes!("../../../frontend/replay.js"),
            "text/javascript",
        ),
        _ => return None,
    })
}
fn handle(server: &Server, mut stream: TcpStream) -> io::Result<()> {
    stream.set_read_timeout(Some(std::time::Duration::from_secs(3)))?;
    let mut input = io::BufReader::new(stream.try_clone()?);
    let (mut request, length) = match Request::read_headers(&mut input) {
        Ok(r) => r,
        Err(_) => {
            return http::json_reply(&mut stream, 400, &json!({"error":"Invalid request"}), false)
        }
    };
    let origin = match request.local_origin(stream.local_addr()?, &[]) {
        Ok(s) => s,
        Err(_) => {
            return http::json_reply(&mut stream, 403, &json!({"error":"Invalid host"}), false)
        }
    };
    if !request.same_origin(&origin) {
        return http::json_reply(
            &mut stream,
            403,
            &json!({"error":"Cross-origin request rejected"}),
            false,
        );
    }
    if request.method == "GET" {
        if let Some((data, kind)) = asset(&request.path) {
            return http::reply(&mut stream, 200, data, kind, false);
        }
        if request.path == "/terminal" {
            return server.terminal.websocket(stream, &request, &origin);
        }
    }
    let offered = request
        .headers
        .get("authorization")
        .and_then(|x| x.strip_prefix("Bearer "))
        .unwrap_or("");
    if !secret_matches(&server.token, offered) {
        return http::json_reply(
            &mut stream,
            401,
            &json!({"error":"Operator token required"}),
            false,
        );
    }
    if request.method != "POST" {
        return http::json_reply(&mut stream, 404, &json!({"error":"Unknown route"}), false);
    }
    if request.path == "/api/files/upload" {
        let header = request
            .headers
            .get("x-xr-file")
            .map(String::as_str)
            .unwrap_or("");
        return match files::upload(header, length, input) {
            Ok(v) => http::json_reply(&mut stream, 200, &v, false),
            Err(_) => http::json_reply(
                &mut stream,
                409,
                &json!({"error":"Upload rejected or incomplete"}),
                false,
            ),
        };
    }
    if request.read_body(&mut input, length).is_err() {
        return http::json_reply(
            &mut stream,
            400,
            &json!({"error":"Invalid request body"}),
            false,
        );
    }
    let body = match request.json() {
        Ok(v) => v,
        Err(_) => {
            return http::json_reply(&mut stream, 400, &json!({"error":"Invalid JSON"}), false)
        }
    };
    let result = match request.path.as_str() {
        "/api/connect" => {
            Ok(json!({"service":"xr-debug-server","terminal_enabled":server.terminal.enabled()}))
        }
        "/api/device" => device::handle(&body),
        "/api/monitor" => monitor::read(&body),
        "/api/settings" => control::settings(&body),
        "/api/desktop" => control::desktop(&body),
        "/api/synapse" => control::synapse(&body),
        "/api/session" => control::session(&body),
        "/api/files" => files::manage(&body),
        "/api/files/download" => {
            return match files::open_download(&body) {
                Ok(file) => files::download(&mut stream, file),
                Err(_) => http::json_reply(
                    &mut stream,
                    409,
                    &json!({"error":"Media or log file unavailable"}),
                    false,
                ),
            }
        }
        "/api/dsh" => {
            let Some(_permit) = Permit::take(&server.agent, 4) else {
                return http::json_reply(&mut stream, 429, &json!({"error":"Agent busy"}), false);
            };
            return match dsh::connect(&body) {
                Ok(peer) => dsh::stream(&mut stream, peer),
                Err(_) => http::json_reply(
                    &mut stream,
                    503,
                    &json!({"error":"Managed assistant unavailable"}),
                    false,
                ),
            };
        }
        "/api/terminal" => server.terminal.ticket(&body),
        path if path.starts_with("/api/replay/") => {
            replay::api(&path["/api/replay/".len()..], &body)
        }
        _ => return http::json_reply(&mut stream, 404, &json!({"error":"Unknown route"}), false),
    };
    match result {
        Ok(v) => http::json_reply(&mut stream, 200, &v, false),
        Err(e) => {
            let reason = match e.kind() {
                io::ErrorKind::InvalidInput => "Invalid action or value",
                io::ErrorKind::PermissionDenied => "Permission denied",
                _ => "Session endpoint unavailable or request rejected",
            };
            http::json_reply(&mut stream, 409, &json!({"error":reason}), false)
        }
    }
}
fn token(path: Option<&std::path::Path>) -> io::Result<String> {
    if let Some(path) = path { return credential::load(path); }
    let token = match env::var("XR_CONSOLE_TOKEN") {
        Ok(v) => {
            env::remove_var("XR_CONSOLE_TOKEN");
            v
        }
        Err(_) => fs::read_to_string(
            PathBuf::from(
                env::var_os("CREDENTIALS_DIRECTORY")
                    .ok_or_else(|| io::Error::other("Operator credential required"))?,
            )
            .join("operator.token"),
        )?,
    };
    validate_token(&token)
}
fn validate_token(token: &str) -> io::Result<String> {
    let token = token.trim();
    if !(32..=256).contains(&token.len()) || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(io::Error::other("Invalid operator credential"));
    }
    Ok(token.into())
}
pub fn run(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    if args == ["--pty-worker"] {
        return terminal::worker().map_err(Into::into);
    }
    let mut port = 8090;
    let mut listen = Ipv4Addr::LOCALHOST;
    let mut token_file = None;
    let mut debug_terminal = false;
    let mut it = args.iter();
    while let Some(k) = it.next() {
        match k.as_str() {
            "--listen" => listen = it.next().ok_or("missing IPv4 address")?.parse()?,
            "--token-file" => token_file = Some(PathBuf::from(it.next().ok_or("missing token file")?)),
            "--port" => port = it.next().ok_or("missing port")?.parse::<u16>()?,
            "--enable-terminal" => debug_terminal = true,
            "--help" => {
                println!("xr-debug-server --workbench [--listen IPv4] [--port PORT] [--token-file PATH] [--enable-terminal]");
                return Ok(());
            }
            _ => return Err("unknown workbench option".into()),
        }
    }
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0) } != 0 {
        return Err(io::Error::last_os_error().into());
    }
    if !(listen.is_loopback() || listen.is_private() || listen.is_unspecified()) { return Err("private IPv4 listener required".into()); }
    let server = Arc::new(Server {
        token: token(token_file.as_deref())?,
        connections: AtomicUsize::new(0),
        agent: AtomicUsize::new(0),
        terminal: Terminal::new(debug_terminal)?,
    });
    let listener = TcpListener::bind((listen, port))?;
    eprintln!(
        "XR workbench listening on IPv4 port {}",
        listener.local_addr()?.port()
    );
    for stream in listener.incoming() {
        let stream = stream?;
        if !matches!(stream.peer_addr()?.ip(), std::net::IpAddr::V4(ip) if ip.is_loopback() || ip.is_private()) {
            continue;
        }
        // The count is reserved in this thread before accepting another connection.
        use std::sync::atomic::Ordering;
        if server
            .connections
            .fetch_update(Ordering::AcqRel, Ordering::Relaxed, |n| {
                (n < 16).then_some(n + 1)
            })
            .is_err()
        {
            continue;
        }
        let state = server.clone();
        if let Err(error) = std::thread::Builder::new()
            .name("xr-console-peer".into())
            .spawn(move || {
                let _ = handle(&state, stream);
                let previous = state.connections.fetch_sub(1, Ordering::AcqRel);
                // Optical readback briefly allocates a full native panel in a worker
                // arena. Return those idle pages when the last request has finished.
                #[cfg(all(target_os = "linux", target_env = "gnu"))]
                if previous == 1 {
                    unsafe { libc::malloc_trim(0) };
                }
                #[cfg(not(all(target_os = "linux", target_env = "gnu")))]
                let _ = previous;
            })
        {
            server.connections.fetch_sub(1, Ordering::Release);
            return Err(error.into());
        }
    }
    Ok(())
}
