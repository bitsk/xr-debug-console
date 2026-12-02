// SPDX-License-Identifier: GPL-3.0-or-later
mod controllers;
mod hands;
mod load;
mod telemetry;
use crate::http::{self, Permit, Request};
use crate::util;
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Write},
    net::TcpStream,
    os::unix::net::UnixStream,
    path::PathBuf,
    sync::{atomic::AtomicUsize, Arc, Once},
    time::Duration,
};

const MEDIA_SOCKET: &str = "/run/xr-debug-media/control.sock";

pub(crate) struct Instrument {
    telemetry: Arc<telemetry::Telemetry>,
    start: Once,
    viewers: AtomicUsize,
    frames: AtomicUsize,
    live: bool,
    image: Option<PathBuf>,
}

impl Instrument {
    pub fn new(
        live: bool,
        session: PathBuf,
        replay: Option<PathBuf>,
        image: Option<PathBuf>,
    ) -> Self {
        let telemetry = telemetry::Telemetry::new(live, replay, session);
        Self {
            telemetry,
            start: Once::new(),
            viewers: AtomicUsize::new(0),
            frames: AtomicUsize::new(0),
            live,
            image,
        }
    }

    fn snapshot(&self) -> Value {
        self.start.call_once(|| self.telemetry.start());
        let mut state = self.telemetry.snapshot();
        state["preview"] = json!({
            "profile": {"fps":5},
            "source": if self.live { "live-kms" } else if self.image.is_some() { "recorded-image" } else { "unavailable" }
        });
        state
    }

    pub fn route(&self, stream: TcpStream, request: &Request, origin: &str) -> io::Result<()> {
        let mut stream = stream;
        match (request.method.as_str(), request.path.as_str()) {
            ("GET", "/ws/state") => {
                let Some(_permit) = Permit::take(&self.viewers, 4) else {
                    return http::json_reply(
                        &mut stream,
                        429,
                        &json!({"error":"state_viewer_limit"}),
                        false,
                    );
                };
                http::websocket(stream, request, origin, || self.snapshot())
            }
            ("GET", "/api/state") => http::json_reply(&mut stream, 200, &self.snapshot(), false),
            ("GET", "/api/hands") => {
                http::json_reply(&mut stream, 200, &self.snapshot()["hand_tracking"], false)
            }
            ("GET", "/api/video-control") if !self.live => http::json_reply(
                &mut stream,
                200,
                &json!({"enabled":false, "limit":4, "leases":[], "offline":true}),
                false,
            ),
            ("GET", "/frame.jpg") if !self.live && self.image.is_some() => {
                let frame = fs::read(self.image.as_ref().unwrap())?;
                let kind = if frame.starts_with(b"\x89PNG\r\n\x1a\n") {
                    "image/png"
                } else if frame.starts_with(&[0xff, 0xd8]) {
                    "image/jpeg"
                } else {
                    return http::json_reply(
                        &mut stream,
                        409,
                        &json!({"error":"invalid_recorded_image"}),
                        false,
                    );
                };
                http::reply(&mut stream, 200, &frame, kind, false)
            }
            _ if is_media_route(request) && self.live => {
                let frame = matches!(request.path.as_str(), "/api/cameras/frames" | "/frame.jpg");
                let _permit = if frame {
                    let Some(permit) = Permit::take(&self.frames, 4) else {
                        return http::json_reply(
                            &mut stream,
                            429,
                            &json!({"error":"media_viewer_limit"}),
                            false,
                        );
                    };
                    Some(permit)
                } else {
                    None
                };
                let result = UnixStream::connect(MEDIA_SOCKET);
                match result {
                    Ok(mut media) => {
                        media.set_read_timeout(Some(Duration::from_secs(12)))?;
                        media.set_write_timeout(Some(Duration::from_secs(3)))?;
                        stream.set_write_timeout(Some(Duration::from_secs(3)))?;
                        write!(
                            media,
                            "{} {} HTTP/1.0\r\nContent-Length: {}\r\n\r\n",
                            request.method,
                            request.target,
                            request.body.len()
                        )?;
                        media.write_all(&request.body)?;
                        media.shutdown(std::net::Shutdown::Write)?;
                        io::copy(&mut media, &mut stream).map(|_| ())
                    }
                    Err(error) => {
                        eprintln!("xr-debug-server: media worker: {error}");
                        http::json_reply(
                            &mut stream,
                            503,
                            &json!({"error":"media_service_unavailable"}),
                            false,
                        )
                    }
                }
            }
            _ if is_media_route(request) => http::json_reply(
                &mut stream,
                503,
                &json!({"error":"live_media_disabled"}),
                false,
            ),
            _ => http::json_reply(&mut stream, 404, &json!({"error":"not_found"}), false),
        }
    }
}

pub(super) fn is_media_route(r: &Request) -> bool {
    matches!(
        r.path.as_str(),
        "/api/video-control"
            | "/api/preview"
            | "/frame.jpg"
            | "/api/cameras"
            | "/api/cameras/frames"
    ) || r.path == "/api/cameras/webrtc"
        || r.path.starts_with("/api/cameras/webrtc/")
        || matches!(r.path.as_str(), "/video/api/session" | "/video/api/stop")
        || r.path.starts_with("/video/api/session/")
}

pub(super) fn reader(args: &[String]) -> io::Result<()> {
    if let [kind, endpoint] = args {
        if matches!(kind.as_str(), "head" | "controller") && util::tracking_endpoint(kind, endpoint)
        {
            return telemetry::relay_reader(kind, endpoint);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        "observer arguments",
    ))
}
