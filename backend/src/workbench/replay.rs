// SPDX-License-Identifier: GPL-3.0-or-later
use serde_json::{json, Value};
use std::{
    error::Error,
    fs::{self, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    os::{
        fd::AsFd,
        unix::fs::{OpenOptionsExt, PermissionsExt},
    },
    path::{Path, PathBuf},
};
use xr_component_ipc::{
    debug_replay::{self as wire, Controls, Sample, TICK_NS},
    SeqPacket,
};
#[path = "recording.rs"]
mod recording;
type Result<T> = std::result::Result<T, Box<dyn Error>>;
fn invalid(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg)
}
fn session() -> io::Result<PathBuf> {
    let run = PathBuf::from(
        std::env::var_os("XDG_RUNTIME_DIR").ok_or_else(|| invalid("no session runtime"))?,
    );
    wire::session_dir(&run, &run.join(wire::SESSION).join("scene.sock")).map_err(io::Error::other)
}
pub(super) fn now() -> u64 {
    let mut t = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut t) };
    t.tv_sec as u64 * 1_000_000_000 + t.tv_nsec as u64
}
fn until(ns: u64, playing: bool) -> io::Result<()> {
    // On a mobile SoC a deep-idle wake can arrive just after this 1.25 ms
    // deadline. The explicitly started driver alone uses a short final spin.
    let wake = ns.saturating_sub(if playing { 550_000 } else { 200_000 });
    let when = libc::timespec {
        tv_sec: (wake / 1_000_000_000) as _,
        tv_nsec: (wake % 1_000_000_000) as _,
    };
    loop {
        let err = unsafe {
            libc::clock_nanosleep(
                libc::CLOCK_MONOTONIC,
                libc::TIMER_ABSTIME,
                &when,
                std::ptr::null_mut(),
            )
        };
        if err == 0 {
            while now() < ns {
                std::hint::spin_loop();
            }
            return Ok(());
        }
        if err != libc::EINTR {
            return Err(io::Error::from_raw_os_error(err));
        }
    }
}
fn state(v: Value) -> io::Result<Controls> {
    let s: Controls = serde_json::from_value(v)?;
    if !s.valid() {
        return Err(invalid("invalid head, ray, or stick range"));
    }
    Ok(s)
}
struct Event {
    time_us: u64,
    state: Controls,
}
struct Playback {
    start: u64,
    cursor: usize,
    events: Vec<Event>,
    duration_us: u64,
}
fn script(v: Value) -> io::Result<Vec<Event>> {
    let rows = v
        .as_array()
        .ok_or_else(|| invalid("expected event array"))?;
    if !(1..=120_000).contains(&rows.len()) {
        return Err(invalid("invalid event count"));
    }
    let mut events = Vec::with_capacity(rows.len());
    let mut last = 0;
    for (i, r) in rows.iter().enumerate() {
        let at = r["time_us"]
            .as_u64()
            .ok_or_else(|| invalid("missing time_us"))?;
        if at < last || at > 150_000_000 || (i == 0 && at != 0) {
            return Err(invalid("unbounded or unordered replay timeline"));
        }
        events.push(Event {
            time_us: at,
            state: state(r["state"].clone())?,
        });
        last = at;
    }
    Ok(events)
}
struct Trace {
    start: u64,
    writer: io::BufWriter<fs::File>,
    samples: u64,
}
fn load_trace(path: &Path) -> Result<(Vec<Event>, u64)> {
    let reader = BufReader::new(fs::File::open(path)?);
    let mut events = Vec::new();
    let mut previous = None;
    let mut last = 0;
    for (n, line) in reader.take(64 * 1024 * 1024).lines().enumerate() {
        let line = line?;
        if n >= 120_000 || line.len() > 4096 {
            return Err(invalid("trace exceeds limits").into());
        }
        let row: Value = serde_json::from_str(&line)?;
        let us = row["time_us"]
            .as_u64()
            .ok_or_else(|| invalid("invalid trace time"))?;
        if (n == 0 && us != 0) || us < last || us > 150_000_000 {
            return Err(invalid("invalid trace time").into());
        }
        last = us;
        let s = state(row["state"].clone())?;
        if previous != Some(s) {
            events.push(Event {
                time_us: us,
                state: s,
            });
            previous = Some(s)
        }
    }
    if events.is_empty() {
        return Err(invalid("trace is empty").into());
    }
    Ok((events, last))
}
type Loaded = std::result::Result<(Vec<Event>, u64), String>;
struct Driver {
    loading: Option<std::sync::mpsc::Receiver<Loaded>>,
    last_error: Option<String>,
    current: Controls,
    manual_deadline: Option<u64>,
    play: Option<Playback>,
    trace: Option<Trace>,
    seq: u64,
    missed: u64,
    dropped: u64,
    peak_late_ns: u64,
    start: u64,
    stop: bool,
}
impl Driver {
    fn new() -> Self {
        Self {
            current: Controls::default(),
            loading: None,
            last_error: None,
            manual_deadline: None,
            play: None,
            trace: None,
            seq: 0,
            missed: 0,
            dropped: 0,
            peak_late_ns: 0,
            start: now(),
            stop: false,
        }
    }
    fn command(&mut self, kind: &str, args: Value, dir: &Path, t: u64) -> Result<Value> {
        match kind {
            "status" => {}
            "pose" => {
                self.current = state(args)?;
                self.loading = None;
                self.manual_deadline = Some(t + 500_000_000);
                self.play = None;
            }
            "play" => {
                let events = script(args["events"].clone())?;
                self.loading = None;
                let duration_us = events.last().unwrap().time_us;
                self.manual_deadline = None;
                self.play = Some(Playback {
                    events,
                    cursor: 0,
                    start: t,
                    duration_us,
                });
            }
            "trace-start" => {
                if self.trace.is_some() {
                    return Err(invalid("recording already active").into());
                }
                let file = OpenOptions::new()
                    .write(true)
                    .create(true)
                    .truncate(true)
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(dir.join("motion.trace.part"))?;
                self.trace = Some(Trace {
                    start: t,
                    writer: io::BufWriter::new(file),
                    samples: 0,
                });
            }
            "trace-stop" => {
                let mut tr = self
                    .trace
                    .take()
                    .ok_or_else(|| invalid("recording inactive"))?;
                tr.writer.flush()?;
                fs::rename(dir.join("motion.trace.part"), dir.join("motion.trace"))?;
                return Ok(json!({"samples":tr.samples}));
            }
            "trace-play" => {
                if self.trace.is_some() {
                    return Err(invalid("close the trace first").into());
                }
                if self.loading.is_some() {
                    return Err(invalid("trace loading").into());
                }
                let path = dir.join("motion.trace");
                if fs::metadata(&path)?.len() > 64 * 1024 * 1024 {
                    return Err(invalid("trace exceeds byte budget").into());
                }
                let (send, recv) = std::sync::mpsc::channel();
                std::thread::spawn(move || {
                    let loaded = background_worker()
                        .map_err(|e| e.to_string())
                        .and_then(|()| load_trace(&path).map_err(|e| e.to_string()));
                    let _ = send.send(loaded);
                });
                self.loading = Some(recv);
                self.last_error = None;
            }
            "stop" => {
                self.stop = true;
            }
            _ => return Err(invalid("unknown replay operation").into()),
        }
        Ok(
            json!({"isolated":true,"sample_rate_target":wire::RATE,"sequence":self.seq,"elapsed_ns":t-self.start,
            "missed_ticks":self.missed,"backpressure_drops":self.dropped,"peak_wake_lateness_ns":self.peak_late_ns,
            "recording":self.trace.is_some(),"playing":self.play.is_some(),"playback_start_ns":self.play.as_ref().map(|p|p.start),"loading_trace":self.loading.is_some(),"trace_error":self.last_error}),
        )
    }
    fn tick(&mut self, pose: &SeqPacket, hands: &SeqPacket, t: u64, dir: &Path) -> Result<()> {
        if let Some(job) = &self.loading {
            match job.try_recv() {
                Ok(Ok((events, duration_us))) => {
                    self.play = Some(Playback {
                        start: t,
                        cursor: 0,
                        events,
                        duration_us,
                    });
                    self.loading = None;
                    self.manual_deadline = None;
                }
                Ok(Err(e)) => {
                    self.last_error = Some(e);
                    self.loading = None;
                }
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    self.last_error = Some("trace reader stopped".into());
                    self.loading = None;
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => {}
            }
        }
        if let Some(p) = &mut self.play {
            let us = (t - p.start) / 1000;
            while p.cursor < p.events.len() && p.events[p.cursor].time_us <= us {
                self.current = p.events[p.cursor].state;
                p.cursor += 1;
            }
            if us >= p.duration_us {
                self.play = None;
            }
        }
        if self.manual_deadline.is_some_and(|expiry| t > expiry) {
            for h in &mut self.current.hands {
                h.trigger = false;
                h.grip = false;
                h.menu = false;
                h.stick = [0.; 2];
            }
            self.manual_deadline = None;
        }
        self.seq += 1;
        for (sock, data) in [
            (
                pose,
                serde_json::to_value(Sample {
                    seq: self.seq,
                    mono_ns: t,
                    value: self.current.head,
                })?,
            ),
            (
                hands,
                serde_json::to_value(Sample {
                    seq: self.seq,
                    mono_ns: t,
                    value: self.current.hands,
                })?,
            ),
        ] {
            if let Err(e) = sock.send_nowait(&data) {
                if e.downcast_ref::<io::Error>()
                    .is_some_and(|e| e.kind() == io::ErrorKind::WouldBlock)
                {
                    self.dropped += 1;
                } else {
                    return Err(e.into());
                }
            }
        }
        if let Some(tr) = &mut self.trace {
            let us = if tr.samples == 0 {
                tr.start = t;
                0
            } else {
                (t - tr.start) / 1000
            };
            serde_json::to_writer(
                &mut tr.writer,
                &json!({"time_us":us,"seq":self.seq,"state":self.current}),
            )?;
            tr.writer.write_all(b"\n")?;
            tr.samples += 1;
            if tr.samples >= 120_000 || us >= 149_900_000 {
                tr.writer.flush()?;
                fs::rename(dir.join("motion.trace.part"), dir.join("motion.trace"))?;
                self.trace = None;
            }
        }
        Ok(())
    }
}
// Keep optical readback, encoding and large file I/O off the 800 Hz input loop.
// This worker exists only while a request is in flight on this private session.
fn background_worker() -> io::Result<()> {
    // An input driver may be launched with FIFO policy and one pinned CPU.
    // Set the calling thread only; the optical encoder inherits this context.
    let priority = libc::sched_param { sched_priority: 0 };
    if unsafe { libc::sched_setscheduler(0, libc::SCHED_OTHER, &priority) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let size = std::mem::size_of::<libc::cpu_set_t>();
    let mut inherited: libc::cpu_set_t = unsafe { std::mem::zeroed() };
    if unsafe { libc::sched_getaffinity(0, size, &mut inherited) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::CPU_COUNT(&inherited) } != 1 {
        return Ok(());
    }
    let mut candidates: libc::cpu_set_t = unsafe { std::mem::zeroed() };
    for cpu in 0..libc::CPU_SETSIZE as usize {
        unsafe {
            if !libc::CPU_ISSET(cpu, &inherited) {
                libc::CPU_SET(cpu, &mut candidates);
            }
        }
    }
    // Linux intersects this mask with online CPUs and the worker's cpuset cgroup.
    if unsafe { libc::sched_setaffinity(0, size, &candidates) } != 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::EINVAL) {
            return Err(error);
        }
        // The cgroup has only the input CPU. Normal priority still protects the driver.
    }
    Ok(())
}

fn capture_request(peer: SeqPacket, dir: PathBuf, preview: bool) {
    if background_worker().is_err() {
        let _ = peer.send_nowait(&json!({"error":"Unable to isolate optical worker scheduling"}));
        return;
    }
    let result = if preview {
        recording::preview_frame(&dir).map(|(meta, file)| (meta, Some(file)))
    } else {
        recording::start(&dir)
            .map(|meta| (meta, None))
            .map_err(Into::into)
    };
    match result {
        Ok((meta, file)) => {
            let fd = file.as_ref().map(AsFd::as_fd);
            let _ = peer.send(&json!({"ok":meta}), fd.as_slice());
        }
        Err(_) => {
            let _ = peer.send_nowait(&json!({"error":"Optical capture unavailable"}));
        }
    }
}

fn serve() -> Result<()> {
    let dir = session()?;
    let head = wire::connect_private(&dir, "tracking.sock")?;
    let hands = wire::connect_private(&dir, "input.sock")?;
    if head.peer_pid()? != hands.peer_pid()? {
        return Err(invalid("both replay streams must belong to one isolated renderer").into());
    }
    let path = dir.join("control.sock");
    let control = SeqPacket::listen(&path)?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
    let result = (|| -> Result<()> {
        let mut drv = Driver::new();
        let mut next = drv.start;
        let mut pending = None;
        let mut capture: Option<std::thread::JoinHandle<()>> = None;
        while !drv.stop {
            until(next, drv.play.is_some())?;
            let t = now();
            let late = t.saturating_sub(next);
            drv.peak_late_ns = drv.peak_late_ns.max(late);
            drv.missed += late / TICK_NS;
            next += (1 + late / TICK_NS) * TICK_NS;
            if pending.is_none() {
                if let Some(socket) = control.accept()? {
                    if wire::identify_control(&socket).is_ok() {
                        pending = Some((socket, t));
                    }
                }
            }
            if let Some((sock, opened)) = pending.take() {
                if t - opened <= 200_000_000 {
                    if !sock.ready(0)? {
                        pending = Some((sock, opened));
                    } else if let Ok(Some(packet)) = sock.recv(0) {
                        let req = packet.message;
                        let op = req["op"].as_str().unwrap_or("");
                        if matches!(op, "record" | "preview") {
                            if capture.as_ref().is_some_and(|job| !job.is_finished()) {
                                let _ = sock.send_nowait(&json!({"error":"Capture busy"}));
                            } else {
                                let session = dir.clone();
                                let preview = op == "preview";
                                capture = Some(std::thread::spawn(move || {
                                    capture_request(sock, session, preview)
                                }));
                            }
                        } else {
                            let reply = match drv.command(op, req["args"].clone(), &dir, t) {
                                Ok(v) => json!({"ok":v}),
                                Err(e) => json!({"error":e.to_string()}),
                            };
                            let _ = sock.send_nowait(&reply);
                        }
                    }
                }
            }
            drv.tick(&head, &hands, now(), &dir)?;
        }
        println!("{}", drv.command("status", Value::Null, &dir, now())?);
        Ok(())
    })();
    let _ = fs::remove_file(path);
    result
}
/// Only the optical readback is shared with a physical desktop.
pub(super) fn optical_preview(dir: &Path) -> io::Result<Value> {
    use std::io::Read;
    use base64::Engine;
    let (mut meta, file) = recording::preview_frame(dir).map_err(|e| io::Error::other(e.to_string()))?;
    let mut rgb = Vec::new();
    file.take(240*230*3).read_to_end(&mut rgb)?;
    meta["rgb"] = base64::engine::general_purpose::STANDARD.encode(rgb).into();
    Ok(meta)
}
pub fn api(path: &str, body: &Value) -> io::Result<Value> {
    let op = path
        .strip_prefix("/api/replay/")
        .unwrap_or(path)
        .trim_start_matches('/');
    if !matches!(
        op,
        "status"
            | "pose"
            | "play"
            | "trace-start"
            | "trace-stop"
            | "trace-play"
            | "stop"
            | "record"
            | "preview"
    ) {
        return Err(invalid("unknown replay operation"));
    }
    let dir = session()?;
    let sock = wire::connect_private(&dir, "control.sock").map_err(io::Error::other)?;
    sock.send(&json!({"op":op,"args":body}), &[])
        .map_err(io::Error::other)?;
    let packet = sock
        .recv(if op == "preview" { 5000 } else { 1000 })
        .map_err(io::Error::other)?
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "replay busy"))?;
    if let Some(e) = packet.message["error"].as_str() {
        return Err(invalid(e));
    }
    if op == "preview" {
        recording::display_preview(packet)
    } else if packet.fds.is_empty() {
        Ok(packet.message["ok"].clone())
    } else {
        Err(invalid("unexpected replay descriptors"))
    }
}
pub fn cli(args: &[String]) -> Result<()> {
    match args.first().map(String::as_str) {
        Some("serve") if args.len() == 1 => serve(),
        Some("record") => recording::cli(&args[1..]),
        Some("request") if args.len() == 2 => {
            let mut buf = Vec::new();
            io::stdin().take(64001).read_to_end(&mut buf)?;
            if buf.len() > 64000 {
                return Err(invalid("request too large").into());
            }
            let args_value = if buf.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&buf)?
            };
            println!("{}", api(&args[1], &args_value)?);
            Ok(())
        }
        _ => Err(invalid("use serve, request OP (JSON on stdin), or record").into()),
    }
}

#[cfg(test)]
mod scheduling_tests {
    use super::*;
    #[test]
    fn optical_worker_leaves_the_pinned_input_cpu() {
        std::thread::spawn(|| unsafe {
            let size = std::mem::size_of::<libc::cpu_set_t>();
            let mut initial: libc::cpu_set_t = std::mem::zeroed();
            assert_eq!(libc::sched_getaffinity(0, size, &mut initial), 0);
            let cpu = (0..libc::CPU_SETSIZE as usize)
                .find(|i| libc::CPU_ISSET(*i, &initial))
                .unwrap();
            let mut one: libc::cpu_set_t = std::mem::zeroed();
            libc::CPU_SET(cpu, &mut one);
            assert_eq!(libc::sched_setaffinity(0, size, &one), 0);
            assert_eq!(
                libc::sched_setscheduler(
                    0,
                    libc::SCHED_BATCH,
                    &libc::sched_param { sched_priority: 0 }
                ),
                0
            );
            background_worker().unwrap();
            assert_eq!(libc::sched_getscheduler(0), libc::SCHED_OTHER);
            let mut assigned: libc::cpu_set_t = std::mem::zeroed();
            assert_eq!(libc::sched_getaffinity(0, size, &mut assigned), 0);
            if libc::CPU_COUNT(&initial) > 1 {
                assert!(!libc::CPU_ISSET(cpu, &assigned));
            }
        })
        .join()
        .unwrap();
    }
}
