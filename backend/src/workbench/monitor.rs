// SPDX-License-Identifier: GPL-3.0-or-later
use base64::Engine;
use serde_json::{json, Value};
use std::{
    env,
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

fn metric(line: &str, key: &str) -> Option<u64> {
    line.split_ascii_whitespace()
        .find_map(|s| s.strip_prefix(key))?
        .parse()
        .ok()
}

fn telemetry() -> io::Result<Value> {
    let status: Value = serde_json::from_slice(&fs::read("/run/xr-lumen/status.json")?)?;
    let mut f = File::open("/run/xr-lumen/native-0.log")?;
    let end = f.metadata()?.len();
    let start = end.saturating_sub(196608);
    f.seek(SeekFrom::Start(start))?;
    let mut buf = Vec::new();
    f.take(end - start).read_to_end(&mut buf)?;
    let text = String::from_utf8_lossy(&buf);
    let mut frames = Vec::new();
    let mut ffr = Value::Null;
    for line in text.lines().filter(|s| s.starts_with("DIRECT_ATW ")) {
        if let (Some(available), Some(enabled)) =
            (metric(line, "ffr_available="), metric(line, "ffr_enabled="))
        {
            ffr = json!({"available": available == 1, "enabled": enabled == 1});
        }
        if metric(line, "gpu_valid=") != Some(1) {
            continue;
        }
        if let (Some(id), Some(t), Some(gpu)) = (
            metric(line, "completed_frame="),
            metric(line, "completed_ns="),
            metric(line, "completed_gpu_ns="),
        ) {
            if frames
                .last()
                .is_none_or(|&(prev, stamp, _)| id > prev && t > stamp)
            {
                frames.push((id, t, gpu));
            }
        }
    }
    if let Some((_, stamp, _)) = frames.last() {
        let mut ts = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut ts) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let now = ts.tv_sec as u64 * 1_000_000_000 + ts.tv_nsec as u64;
        if now.saturating_sub(*stamp) > 1_000_000_000 {
            frames.clear();
            ffr = Value::Null;
        }
    }
    let recent = &frames[frames.len().saturating_sub(60)..];
    let hz = recent
        .first()
        .zip(recent.last())
        .and_then(|(a, b)| (b.1 > a.1).then(|| (b.0 - a.0) as f64 * 1e9 / (b.1 - a.1) as f64));
    Ok(
        json!({"ffr":ffr, "mode":status["mode"], "phase":status["event"], "completed_hz":hz, "frames":recent.iter().map(|&(id,t,gpu)|json!({"frame":id,"completed_ns":t,"gpu_ms":gpu as f64/1e6})).collect::<Vec<_>>()}),
    )
}

pub fn read(body: &Value) -> io::Result<Value> {
    match body["action"].as_str() {
        Some("state") => telemetry(),
        Some("display") => {
            let runtime = env::var_os("XDG_RUNTIME_DIR")
                .ok_or_else(|| io::Error::other("Session inactive"))?;
            super::replay::optical_preview(&PathBuf::from(runtime).join("xr-monitor"))
        }
        Some("camera") => {
            let slot = body["camera"]
                .as_u64()
                .filter(|v| *v < 6)
                .ok_or_else(|| io::Error::other("Unknown camera"))?;
            let (width, height, rgb) = xr_debug_native::camera_snapshot(
                Path::new("/run/mix-camera-preview/frames.sock"),
                slot as usize,
            )?;
            Ok(
                json!({"width":width,"height":height,"rgb":base64::engine::general_purpose::STANDARD.encode(rgb)}),
            )
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Unknown monitor action",
        )),
    }
}
