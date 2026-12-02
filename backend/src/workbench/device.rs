// SPDX-License-Identifier: GPL-3.0-or-later
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    process::{Command, Stdio},
    sync::Mutex,
};

static HARDWARE_TEST: Mutex<()> = Mutex::new(());

fn timed(command: &str) -> Command {
    let mut child = Command::new("timeout");
    child.args(["--kill-after=1", "4", command]);
    child.stderr(Stdio::null());
    child
}

fn json_output(mut command: Command) -> io::Result<Value> {
    let output = command.output()?;
    if !output.status.success() {
        return Err(io::Error::other("Session service unavailable"));
    }
    Ok(serde_json::from_slice(&output.stdout)?)
}

pub fn handle(req: &Value) -> io::Result<Value> {
    if req["action"] == "voice" {
        let mut cmd = timed("xr-zhiwei");
        cmd.arg("--status");
        return json_output(cmd);
    }
    let _guard = HARDWARE_TEST
        .try_lock()
        .map_err(|_| io::Error::other("Self-test busy"))?;
    match req["action"].as_str() {
        Some("haptic") => {
            let hand = req["hand"]
                .as_str()
                .filter(|h| matches!(*h, "left" | "right"))
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Unknown controller"))?;
            // The workbench's mount sandbox maps only the operator UID. Run the
            // radio check as the same user in the session manager's namespace
            // so that it can authenticate the root-owned socket. Give each
            // request its own unit, exit status and stdout pipe.
            let id = std::fs::read_to_string("/proc/sys/kernel/random/uuid")?;
            let mut cmd = timed("systemd-run");
            cmd.args([
                "--user",
                "--quiet",
                "--wait",
                "--pipe",
                "--collect",
                "--service-type=exec",
                &format!("--unit=xr-controller-haptic-{hand}-{}", id.trim()),
                "--",
                "/usr/bin/xr-controller-haptic-check",
                hand,
            ]);
            json_output(cmd)
        }
        Some("microphone") => {
            let p = timed("pw-cat")
                .args([
                    "--record",
                    "--raw",
                    "--rate",
                    "48000",
                    "--format",
                    "s16",
                    "--channels",
                    "1",
                    "--sample-count",
                    "24000",
                    "-",
                ])
                .output()?;
            // pw-cat also returns 1 when its sample-count limit ends a complete capture.
            if !matches!(p.status.code(), Some(0 | 1)) || p.stdout.len() != 48_000 {
                return Err(io::Error::other("Incomplete microphone capture"));
            }
            let sum = p
                .stdout
                .chunks_exact(2)
                .map(|v| {
                    let x = f64::from(i16::from_le_bytes([v[0], v[1]])) / 32768.0;
                    x * x
                })
                .sum::<f64>();
            let rms = (sum / 24_000.).sqrt();
            Ok(json!({"samples":24000, "rms":rms}))
        }
        Some("speaker") => {
            let mut p = timed("pw-cat")
                .args([
                    "--playback",
                    "--raw",
                    "--rate",
                    "48000",
                    "--format",
                    "s16",
                    "--channels",
                    "1",
                    "-",
                ])
                .stdin(Stdio::piped())
                .spawn()?;
            let mut pcm = Vec::with_capacity(24000);
            for i in 0..12_000 {
                let envelope = i.min(11_999 - i).min(480) as f32 / 480.;
                let angle = i as f32 * (std::f32::consts::TAU * 660. / 48000.);
                pcm.extend_from_slice(&((angle.sin() * envelope * 2400.) as i16).to_le_bytes());
            }
            let result = p.stdin.take().unwrap().write_all(&pcm);
            let status = p.wait()?;
            result?;
            if !status.success() {
                return Err(io::Error::other("Playback failed"));
            }
            Ok(json!({"played_ms":250}))
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Unknown hardware test",
        )),
    }
}
