// SPDX-License-Identifier: GPL-3.0-or-later
use serde_json::{json, Value};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};
use xr_component_ipc::{Client, SeqPacket};
use xr_protocols::{message_capability, Role};

fn invalid(s: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, s)
}
pub fn runtime() -> io::Result<PathBuf> {
    let p = PathBuf::from(
        env::var_os("XDG_RUNTIME_DIR").ok_or_else(|| invalid("session runtime unavailable"))?,
    );
    if !p.is_absolute() {
        return Err(invalid("invalid session runtime"));
    }
    Ok(p)
}
pub fn endpoint(variable: &str, suffix: &str) -> io::Result<PathBuf> {
    Ok(match env::var_os(variable) {
        Some(p) => p.into(),
        None => runtime()?.join(suffix),
    })
}
fn response(socket: &SeqPacket, request: &Value, timeout: i32) -> io::Result<Value> {
    socket.send_nowait(request).map_err(io::Error::other)?;
    let packet = socket
        .recv(timeout)
        .map_err(io::Error::other)?
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "service timed out"))?;
    if !packet.fds.is_empty() {
        return Err(invalid("unexpected descriptors"));
    }
    Ok(packet.message)
}
pub fn settings(request: &Value) -> io::Result<Value> {
    let socket = SeqPacket::connect(&endpoint("XR_SETTINGS_SOCKET", "xr-settings/control.sock")?)
        .map_err(io::Error::other)?;
    response(&socket, request, 32000)
}
pub fn synapse(req: &Value) -> io::Result<Value> {
    let action = req["op"]
        .as_str()
        .ok_or_else(|| invalid("operation required"))?;
    let caps = match action {
        "status" => json!(["status"]),
        "schedule" if matches!(req["state"].as_str(), Some("active" | "frozen")) => {
            json!(["schedule"])
        }
        _ => return Err(invalid("unsupported schedule")),
    };
    let socket = SeqPacket::connect(&endpoint("XROS_SYNAPSE_SOCKET", "xr-synapse/control.sock")?)
        .map_err(io::Error::other)?;
    if response(
        &socket,
        &json!({"op":"hello","version":1,"capabilities":caps}),
        3000,
    )?["ok"]
        != true
    {
        return Err(invalid("Synapse handshake rejected"));
    }
    response(&socket, req, 4000)
}
static NEXT: AtomicU64 = AtomicU64::new(1);
pub fn wm(kind: &str, payload: Value) -> io::Result<Value> {
    let path = endpoint("XR_SHELL_SOCKET", "xr-desktop/shell.sock")?;
    let name = format!(
        "xr-workbench-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    );
    let mut c = Client::connect_capabilities(
        &path,
        &name,
        Role::ShellChrome,
        &["core.v1", message_capability(kind)],
        &[],
    )
    .map_err(io::Error::other)?;
    let id = c.send(kind, payload, &[]).map_err(io::Error::other)?;
    let until = Instant::now() + Duration::from_secs(5);
    while Instant::now() < until {
        if let Some(pkt) = c.recv(500).map_err(io::Error::other)? {
            if pkt.message["request_id"] == id {
                if !pkt.fds.is_empty() {
                    return Err(invalid("unexpected descriptors"));
                }
                if pkt.message["type"] == "Error" {
                    return Err(io::Error::other(
                        pkt.message["payload"]["code"]
                            .as_str()
                            .unwrap_or("WM rejected request")
                            .to_owned(),
                    ));
                }
                return Ok(pkt.message["payload"].clone());
            }
        }
    }
    Err(io::Error::new(io::ErrorKind::TimedOut, "WM timed out"))
}
pub fn desktop(req: &Value) -> io::Result<Value> {
    match req["action"].as_str() {
        Some("state") => wm("GetSnapshot", json!({"widget_outline":true})),
        Some("clipboard-read") => wm("GetClipboard", json!({})),
        Some("clipboard-write" | "text") => {
            let text = req["text"]
                .as_str()
                .filter(|x| x.len() <= 60000)
                .ok_or_else(|| invalid("invalid text"))?;
            if req["action"] == "text" {
                wm("TextCommit", json!({"text":text}))
            } else {
                wm(
                    "ClipboardSet",
                    json!({"text":text,"mime_type":"text/plain;charset=utf-8"}),
                )
            }
        }
        Some("window") => {
            let p = &req["intent"];
            if !matches!(
                p["intent"].as_str(),
                Some("focus" | "close" | "launch" | "move" | "layout" | "undo" | "orbit")
            ) {
                return Err(invalid("unexpected window action"));
            }
            wm("WindowIntent", p.clone())
        }
        _ => Err(invalid("unknown desktop action")),
    }
}
fn cgroup(relative: &str) -> Value {
    let Ok(membership) = fs::read_to_string("/proc/self/cgroup") else {
        return Value::Null;
    };
    let Some(here) = membership.lines().find_map(|s| s.strip_prefix("0::")) else {
        return Value::Null;
    };
    let path = Path::new("/sys/fs/cgroup").join(here.trim_start_matches('/'));
    let user = path.ancestors().find(|p| {
        p.file_name().is_some_and(|k| {
            k.to_string_lossy().starts_with("user@") && k.to_string_lossy().ends_with(".service")
        })
    });
    let path = if let Some(parent) = user {
        parent.join("xr.slice").join(relative)
    } else {
        Path::new("/sys/fs/cgroup/xr.slice").join(relative)
    };
    let memory = fs::read_to_string(path.join("memory.current"))
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok());
    let cpu = fs::read_to_string(path.join("cpu.stat"))
        .ok()
        .and_then(|s| {
            s.lines()
                .find_map(|l| l.strip_prefix("usage_usec ")?.parse::<u64>().ok())
        });
    json!({"present":path.exists(),"memory_bytes":memory,"cpu_usage_us":cpu})
}
fn services() -> Option<Vec<Value>> {
    let out = std::process::Command::new("systemctl")
        .args([
            "--user",
            "show",
            "--no-pager",
            "--property=Id,ActiveState,SubState",
            "xr-debug-console.service",
            "xr-settingsd.socket",
            "xr-agent-dsh.socket",
            "xr-agxrui-bridge.socket",
            "xr-cognitive.target",
        ])
        .env("SYSTEMD_BUS_TIMEOUT", "3s")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = std::str::from_utf8(&out.stdout).ok()?;
    Some(
        text.trim()
            .split("\n\n")
            .map(|block| {
                let mut unit = serde_json::Map::new();
                for line in block.lines() {
                    if let Some((k, v)) = line.split_once('=') {
                        if matches!(k, "Id" | "ActiveState" | "SubState") {
                            unit.insert(k.to_owned(), json!(v));
                        }
                    }
                }
                Value::Object(unit)
            })
            .collect(),
    )
}
pub fn session(req: &Value) -> io::Result<Value> {
    let path = endpoint("XR_SESSION_SOCKET", "xr-desktop/control.sock")?;
    if req["action"] == "switch" {
        if !matches!(
            req["mode"].as_str(),
            Some("desktop" | "direct" | "isolated")
        ) {
            return Err(invalid("unknown display mode"));
        }
        let socket = SeqPacket::connect(&path).map_err(io::Error::other)?;
        return response(
            &socket,
            &json!({"op":"switch_display","mode":req["mode"]}),
            90000,
        );
    }
    if req["action"] != "state" {
        return Err(invalid("unknown session action"));
    }
    let manager = SeqPacket::connect(&path)
        .ok()
        .and_then(|s| response(&s, &json!({"op":"status"}), 3000).ok());
    Ok(
        json!({"manager":manager,"services":services(),"xr-realtime.slice":cgroup("xr-realtime.slice"),"xr-cognitive.slice":cgroup("xr-cognitive.slice")}),
    )
}
