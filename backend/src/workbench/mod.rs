// SPDX-License-Identifier: GPL-3.0-or-later
mod control;
mod credential;
mod device;
mod files;
pub(crate) mod monitor;
pub mod replay;
mod terminal;
use crate::http::{self, Request};
use crate::instrument::{self, Instrument};
use base64::Engine;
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
    terminal: Terminal,
    instrument: Instrument,
    hostnames: Vec<String>,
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
        "/" | "/index.html" => (
            include_bytes!("../../../frontend/index.html"),
            "text/html; charset=utf-8",
        ),
        "/style.css" => (
            include_bytes!("../../../frontend/style.css"),
            "text/css; charset=utf-8",
        ),
        "/app.js" => (
            include_bytes!("../../../frontend/app.js"),
            "text/javascript",
        ),
        "/cameras.js" => (
            include_bytes!("../../../frontend/cameras.js"),
            "text/javascript",
        ),
        "/dashboard.js" => (
            include_bytes!("../../../frontend/dashboard.js"),
            "text/javascript",
        ),
        "/phase-video.js" => (
            include_bytes!("../../../frontend/phase-video.js"),
            "text/javascript",
        ),
        "/management.js" => (
            include_bytes!("../../../frontend/management.js"),
            "text/javascript",
        ),
        "/replay.js" => (
            include_bytes!("../../../frontend/replay.js"),
            "text/javascript",
        ),
        "/performance.html" => (
            include_bytes!("../../../frontend/performance.html"),
            "text/html; charset=utf-8",
        ),
        "/performance.js" => (
            include_bytes!("../../../frontend/performance.js"),
            "text/javascript",
        ),
        "/performance.css" => (
            include_bytes!("../../../frontend/performance.css"),
            "text/css; charset=utf-8",
        ),
        "/video/" => (
            include_bytes!("../../../frontend/../video/web/index.html"),
            "text/html; charset=utf-8",
        ),
        "/video/app.js" => (
            include_bytes!("../../../frontend/../video/web/app.js"),
            "text/javascript",
        ),
        "/video/style.css" => (
            include_bytes!("../../../frontend/../video/web/style.css"),
            "text/css; charset=utf-8",
        ),
        _ => return None,
    })
}
fn handle(server: &Server, mut stream: TcpStream) -> io::Result<()> {
    stream.set_read_timeout(Some(std::time::Duration::from_secs(3)))?;
    stream.set_write_timeout(Some(std::time::Duration::from_secs(3)))?;
    let mut input = io::BufReader::new(stream.try_clone()?);
    let (mut request, length) = match Request::read_headers(&mut input) {
        Ok(r) => r,
        Err(_) => {
            return http::json_reply(&mut stream, 400, &json!({"error":"Invalid request"}), false)
        }
    };
    let origin = match request.local_origin(stream.local_addr()?, &server.hostnames) {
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
            return http::reply(&mut stream, 200, data, kind, request.path == "/video/");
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
    let authorized = if request.path == "/ws/state" {
        let protocols = request
            .headers
            .get("sec-websocket-protocol")
            .map(String::as_str)
            .unwrap_or("");
        let (mut state_protocol, mut operator) = (false, None);
        for protocol in protocols.split(',').map(str::trim) {
            if protocol == "xr-state" {
                state_protocol = true;
            } else if let Some(encoded) = protocol.strip_prefix("operator.") {
                operator = base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .decode(encoded)
                    .ok()
                    .and_then(|v| String::from_utf8(v).ok());
            }
        }
        state_protocol && operator.is_some_and(|token| secret_matches(&server.token, &token))
    } else {
        secret_matches(&server.token, offered)
    };
    if !authorized {
        return http::json_reply(
            &mut stream,
            401,
            &json!({"error":"Operator token required"}),
            false,
        );
    }
    if instrument::is_media_route(&request)
        || matches!(
            request.path.as_str(),
            "/ws/state" | "/api/state" | "/api/hands"
        )
    {
        if request.read_body(&mut input, length).is_err() {
            return http::json_reply(
                &mut stream,
                400,
                &json!({"error":"Invalid request body"}),
                false,
            );
        }
        return server.instrument.route(stream, &request, &origin);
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
    let local = stream.peer_addr()?.ip().is_loopback() && stream.local_addr()?.ip().is_loopback();
    if request.path == "/api/settings"
        && body["action"] == "zhiwei"
        && !local
        && (body["value"].get("api_key").is_some()
            || matches!(body["value"]["op"].as_str(), Some("clear" | "install" | "engines")))
    {
        return http::json_reply(
            &mut stream,
            403,
            &json!({"error":"请从本机或 SSH 转发连接管理密钥和安装更新"}),
            false,
        );
    }
    if request.path == "/api/settings"
        && body["action"] == "zhiwei_task"
        && !local
        && body["value"]["op"] == "start"
        && body["value"].get("engine").is_some_and(|v| v != "dsh")
    {
        return http::json_reply(
            &mut stream,
            403,
            &json!({"error":"辅助引擎需要本机或 SSH 转发连接"}),
            false,
        );
    }
    let result = match request.path.as_str() {
        "/api/connect" => Ok(
            json!({"service":"xr-debug-server","terminal_enabled":server.terminal.enabled(),"local_settings":local}),
        ),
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
    if let Some(path) = path {
        return credential::load(path);
    }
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
    let mut offline = false;
    let mut replay = None;
    let mut image = None;
    let mut session = PathBuf::from("/run/xr-lumen-tracking/session.json");
    let mut it = args.iter();
    while let Some(k) = it.next() {
        match k.as_str() {
            "--listen" => listen = it.next().ok_or("missing IPv4 address")?.parse()?,
            "--token-file" => {
                token_file = Some(PathBuf::from(it.next().ok_or("missing token file")?))
            }
            "--port" => port = it.next().ok_or("missing port")?.parse::<u16>()?,
            "--enable-terminal" => debug_terminal = true,
            "--offline" => offline = true,
            "--replay" => replay = Some(PathBuf::from(it.next().ok_or("missing replay path")?)),
            "--image" => image = Some(PathBuf::from(it.next().ok_or("missing image path")?)),
            "--session-file" => session = PathBuf::from(it.next().ok_or("missing session file")?),
            "--help" => {
                println!("xr-debug-server [--listen IPv4] [--port PORT] [--token-file PATH] [--enable-terminal] [--offline] [--session-file PATH] [--replay PATH] [--image PATH]");
                return Ok(());
            }
            _ => return Err("unknown server option".into()),
        }
    }
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0) } != 0 {
        return Err(io::Error::last_os_error().into());
    }
    if !(listen.is_loopback() || listen.is_private() || listen.is_unspecified()) {
        return Err("private IPv4 listener required".into());
    }
    let live = !offline && replay.is_none();
    if live && image.is_some() {
        return Err("historical image requires offline or replay mode".into());
    }
    let hostnames = fs::read_to_string("/etc/hostname").map_or_else(
        |_| vec![],
        |s| {
            let name = s.trim().to_ascii_lowercase();
            if !name.is_empty()
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
            {
                vec![format!("{name}.local"), name]
            } else {
                vec![]
            }
        },
    );
    let server = Arc::new(Server {
        token: token(token_file.as_deref())?,
        connections: AtomicUsize::new(0),
        terminal: Terminal::new(debug_terminal)?,
        hostnames,
        instrument: Instrument::new(live, session, replay, image),
    });
    let listener = TcpListener::bind((listen, port))?;
    eprintln!(
        "XR debug console listening on IPv4 port {}",
        listener.local_addr()?.port()
    );
    for stream in listener.incoming() {
        let stream = stream?;
        if !matches!(stream.peer_addr()?.ip(), std::net::IpAddr::V4(ip) if ip.is_loopback() || ip.is_private())
        {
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
