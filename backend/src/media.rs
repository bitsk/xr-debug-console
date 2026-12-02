// SPDX-License-Identifier: GPL-3.0-or-later
#![recursion_limit = "256"]
#[path = "console/control.rs"]
mod control;
#[path = "console/http.rs"]
#[allow(dead_code)]
mod http;
#[path = "console/preview.rs"]
mod preview;
#[path = "console/screen.rs"]
mod screen;
#[path = "console/util.rs"]
#[allow(dead_code)]
mod util;

use serde_json::json;
use std::{
    ffi::CString,
    fs,
    io::{self, BufReader},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::net::{UnixListener, UnixStream},
    },
    path::{Path, PathBuf},
    sync::{atomic::AtomicUsize, Arc},
    time::{Duration, Instant},
};
use util::*;
use xr_debug_native::*;

const JPEG_CAPTURE: &str = "/usr/lib/aarch64-linux-gnu/xr/debug/capture";
const VIDEO_CAPTURE: &str = "/usr/lib/aarch64-linux-gnu/xr/debug/video/nv12-capture-gpu";
const CAMERA_TAP: &str = "/run/xr-debug-media-registry/frames.sock";

struct Media {
    camera: usize,
    preview: Arc<preview::Preview>,
    control: control::Control,
    screen: Arc<screen::Manager>,
    requests: AtomicUsize,
}

impl Media {
    fn camera(&self) -> *const Camera {
        self.camera as *const Camera
    }

    fn handle(&self, mut stream: UnixStream) -> io::Result<()> {
        stream.set_read_timeout(Some(Duration::from_secs(3)))?;
        stream.set_write_timeout(Some(Duration::from_secs(3)))?;
        let mut input = BufReader::new(&stream);
        let (mut r, length) = http::Request::read_headers(&mut input)?;
        r.read_body(&mut input, length)?;
        if let Some(route) = r.path.strip_prefix("/video").filter(|route| {
            matches!(*route, "/api/session" | "/api/stop") || route.starts_with("/api/session/")
        }) {
            let (status, value) = self
                .screen
                .api(&r.method, route, r.json()?)
                .unwrap_or_else(|error| (409, json!({"error":error})));
            return if status == 204 {
                http::reply(&mut stream, 204, &[], "application/json", false)
            } else {
                http::json_reply(&mut stream, status, &value, false)
            };
        }
        if let Some(route) = r
            .path
            .strip_prefix("/api/cameras/webrtc")
            .filter(|route| route.is_empty() || route.starts_with('/'))
        {
            return self.phase(stream, &r, route);
        }
        match (r.method.as_str(), r.path.as_str()) {
            ("GET", "/api/video-control") | ("POST", "/api/video-control") => {
                let state = if r.method == "POST" {
                    let body = r.json()?;
                    self.control.configure(
                        body["action"].as_str().unwrap_or(""),
                        body["limit"].as_u64(),
                    )
                } else {
                    self.control.status()
                };
                match state {
                    Ok(v) => http::json_reply(&mut stream, 200, &v, false),
                    Err(e) => {
                        http::json_reply(&mut stream, 409, &json!({"error":e.to_string()}), false)
                    }
                }
            }
            ("GET", "/api/cameras") => unsafe {
                media_result(mix_camera_status(self.camera(), stream.as_raw_fd()))
            },
            ("GET", "/api/cameras/frames") => {
                if self.control.state()?["enabled"] != true {
                    return http::json_reply(
                        &mut stream,
                        409,
                        &json!({"error":"all_video_manually_disabled"}),
                        false,
                    );
                }
                let after = r.query("after").unwrap_or("0").parse::<u64>();
                let mask = r.query("streams").unwrap_or("262143").parse::<u32>();
                match (after, mask) {
                    (Ok(after), Ok(mask)) if (1..1 << 18).contains(&mask) => unsafe {
                        media_result(mix_camera_frames(
                            self.camera(),
                            stream.as_raw_fd(),
                            after,
                            mask,
                        ))
                    },
                    _ => http::json_reply(
                        &mut stream,
                        400,
                        &json!({"error":"invalid_camera_cursor_or_mask"}),
                        false,
                    ),
                }
            }
            ("GET", "/frame.jpg") => {
                if self.control.state()?["enabled"] != true {
                    return http::json_reply(
                        &mut stream,
                        409,
                        &json!({"error":"all_video_manually_disabled"}),
                        false,
                    );
                }
                match self.preview.frame() {
                    Some(frame) => http::reply(&mut stream, 200, &frame, "image/jpeg", false),
                    None => http::json_reply(&mut stream, 503, &json!({"error":"no_frame"}), false),
                }
            }
            ("GET", "/api/preview") => {
                http::json_reply(&mut stream, 200, &self.preview.status(), false)
            }
            ("POST", "/api/preview") => match self.preview.configure(r.json()?) {
                Ok(v) => http::json_reply(&mut stream, 200, &v, false),
                Err(e) => {
                    http::json_reply(&mut stream, 400, &json!({"error":e.to_string()}), false)
                }
            },
            _ => http::json_reply(&mut stream, 404, &json!({"error":"not_found"}), false),
        }
    }

    fn phase(&self, mut stream: UnixStream, r: &http::Request, route: &str) -> io::Result<()> {
        let body = r.json()?;
        let reservation = if r.method == "POST" && route.is_empty() {
            let phase = body["phase"].as_u64().filter(|p| *p < 3);
            let fps = body["fps"].as_u64().unwrap_or(30);
            let bitrate = body["bitrate"].as_u64().unwrap_or(2_000_000);
            let Some(phase) = phase.filter(|_| {
                [15, 25, 30].contains(&fps) && (500_000..=8_000_000).contains(&bitrate)
            }) else {
                return http::json_reply(
                    &mut stream,
                    400,
                    &json!({"error":"invalid_phase_fps_or_bitrate"}),
                    false,
                );
            };
            match self
                .control
                .reserve(&format!("phase-{phase}"), 640, 480, fps)
            {
                Ok(reservation) => Some(reservation),
                Err(error) => {
                    return http::json_reply(
                        &mut stream,
                        409,
                        &json!({"error":error.to_string()}),
                        false,
                    )
                }
            }
        } else {
            None
        };
        let method = CString::new(r.method.as_str())?;
        let path = CString::new(route)?;
        let body = CString::new(body.to_string())?;
        let (lease, generation) = reservation
            .as_ref()
            .map_or((-1, 0), |(_, lease, generation)| {
                (lease.as_raw_fd(), *generation)
            });
        unsafe {
            media_result(mix_camera_video(
                self.camera(),
                stream.as_raw_fd(),
                method.as_ptr(),
                path.as_ptr(),
                body.as_ptr(),
                lease,
                generation,
            ))
        }
    }
}

fn media_result(result: i32) -> io::Result<()> {
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::other("media response interrupted"))
    }
}

fn installed_capture(path: &str) -> io::Result<PathBuf> {
    if !trusted(Path::new(path), 0, false) {
        return Err(io::Error::other(format!(
            "Missing or untrusted capture helper {path}"
        )));
    }
    Ok(PathBuf::from(path))
}

fn run() -> io::Result<()> {
    if unsafe { libc::geteuid() } != 0
        || std::env::consts::ARCH != "aarch64"
        || text("/etc/a081-rootfs-id") != "a081-openkylin-3.0-arm64"
        || fs::read("/proc/device-tree/model")? != b"iQIYI Qiyu MIX (A081)\0"
    {
        return Err(io::Error::other(
            "Media worker requires the MIX system service",
        ));
    }
    if std::env::var("LISTEN_PID")
        .ok()
        .and_then(|pid| pid.parse().ok())
        != Some(std::process::id())
        || std::env::var("LISTEN_FDS").as_deref() != Ok("1")
    {
        return Err(io::Error::other("Missing systemd Unix socket"));
    }
    let listener = unsafe { UnixListener::from_raw_fd(3) };
    listener.set_nonblocking(true)?;
    // Capture helpers must never inherit the systemd activation socket.
    if unsafe { libc::fcntl(listener.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } != 0 {
        return Err(io::Error::last_os_error());
    }
    unsafe {
        libc::signal(libc::SIGTERM, shutdown as *const () as usize);
        libc::signal(libc::SIGINT, shutdown as *const () as usize);
    }
    let control = control::Control::new(true)?;
    let jpeg = installed_capture(JPEG_CAPTURE)?;
    let capture = installed_capture(VIDEO_CAPTURE)?;
    let tap = CString::new(CAMERA_TAP)?;
    let camera = unsafe { mix_camera_create(tap.as_ptr(), true) };
    if camera.is_null() {
        return Err(io::Error::other("Camera tap initialization"));
    }
    let media = Media {
        camera: camera as usize,
        preview: preview::Preview::new(jpeg, control.clone()),
        screen: screen::Manager::new(control.clone(), capture),
        control,
        requests: AtomicUsize::new(0),
    };
    media.preview.start();
    let result = std::thread::scope(|scope| {
        let camera_reader = scope.spawn(|| unsafe { mix_camera_run(media.camera()) });
        let camera_video = scope.spawn(|| unsafe { mix_camera_video_run(media.camera()) });
        let mut last = Instant::now();
        let result = (|| {
            while !stopped() {
                match listener.accept() {
                    Ok((stream, _)) => {
                        last = Instant::now();
                        let Some(permit) = http::Permit::take(&media.requests, 12) else {
                            continue;
                        };
                        let state = &media;
                        std::thread::Builder::new().spawn_scoped(scope, move || {
                            let _permit = permit;
                            if let Err(e) = state.handle(stream) {
                                eprintln!("xr-debug-media: {e}");
                            }
                        })?;
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        if media.requests.load(std::sync::atomic::Ordering::Acquire) > 0 {
                            last = Instant::now();
                        } else if last.elapsed() >= Duration::from_secs(12) {
                            break;
                        }
                        readable(listener.as_raw_fd(), 250);
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) => return Err(e),
                }
            }
            Ok(())
        })();
        unsafe { mix_camera_stop(media.camera()) };
        shutdown(0);
        camera_reader.join().expect("camera reader");
        camera_video.join().expect("camera WebRTC");
        result
    });
    media.screen.close();
    result
}

fn main() {
    if let Err(error) = run() {
        eprintln!("xr-debug-media: {error}");
        std::process::exit(1);
    }
}
