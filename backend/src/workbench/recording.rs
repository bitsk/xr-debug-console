// SPDX-License-Identifier: GPL-3.0-or-later
//! Calibrated RGB left eye from completed pre-present fences. All work is on demand.
use super::{invalid, now, Result};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Read, Seek, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const WIDTH: usize = 960;
const HEIGHT: usize = 916;
const DIM: usize = 384;
const FPS: u64 = 10;

struct Tap {
    at: u32,
    fx: u8,
    fy: u8,
}
struct Map {
    taps: Vec<[Tap; 3]>,
    stride: usize,
    rows: usize,
    bgr: bool,
}
fn numbers<const N: usize>(v: &Value) -> Result<[usize; N]> {
    let a = v.as_array().ok_or("missing viewport")?;
    let mut out = [0; N];
    if a.len() != N {
        return Err("invalid viewport".into());
    }
    for (n, v) in out.iter_mut().zip(a) {
        *n = v.as_u64().ok_or("invalid dimension")?.try_into()?;
    }
    Ok(out)
}
impl Map {
    fn load(dir: &Path, meta: &Value, width: usize, height: usize) -> Result<Self> {
        let data = fs::read(dir.join("inverse384"))?;
        if data.len() != 6 * DIM * DIM * 4 {
            return Err("calibration size mismatch".into());
        }
        let stride = meta["width"].as_u64().ok_or("no panel width")? as usize;
        let rows = meta["height"].as_u64().ok_or("no panel height")? as usize;
        let [vx, vy, vw, vh] = numbers(&meta["viewports"][0])?;
        if stride > 8192
            || rows > 8192
            || vw < 2
            || vh < 2
            || vx.checked_add(vw).is_none_or(|x| x > stride)
            || vy.checked_add(vh).is_none_or(|y| y > rows)
        {
            return Err("invalid native viewport".into());
        }
        let bgr = match meta["format"].as_str() {
            Some("RGBA8_SRGB") => false,
            Some("BGRA8_SRGB") => true,
            _ => return Err("unsupported panel format".into()),
        };
        let mut taps = Vec::with_capacity(width * height);
        let knot = |n: usize, extent: usize| {
            let f =
                (((n as f32 + 0.5) * DIM as f32 / extent as f32) - 0.5).clamp(0., (DIM - 1) as f32);
            (f as usize, (f as usize + 1).min(DIM - 1), f.fract())
        };
        for y in 0..height {
            let (y0, y1, fy) = knot(y, height);
            for x in 0..width {
                let (x0, x1, fx) = knot(x, width);
                taps.push(std::array::from_fn(|channel| {
                    let coord = |axis: usize| {
                        let load = |xx, yy| {
                            let i: usize = ((channel * DIM + yy) * DIM + xx) * 4 + axis * 2;
                            u16::from_le_bytes([data[i], data[i + 1]]) as f32 / 65535.
                        };
                        let top = load(x0, y0) * (1. - fx) + load(x1, y0) * fx;
                        let bottom = load(x0, y1) * (1. - fx) + load(x1, y1) * fx;
                        top * (1. - fy) + bottom * fy
                    };
                    let sx = (coord(0) * vw as f32 - 0.5).clamp(0., (vw - 1) as f32);
                    let sy = (coord(1) * vh as f32 - 0.5).clamp(0., (vh - 1) as f32);
                    // A last-texel endpoint is represented by the upper tap at weight 255.
                    let ix = (sx as usize).min(vw - 2);
                    let iy = (sy as usize).min(vh - 2);
                    Tap {
                        at: ((vy + iy) * stride + vx + ix) as u32,
                        fx: ((sx - ix as f32) * 255.).round() as u8,
                        fy: ((sy - iy as f32) * 255.).round() as u8,
                    }
                }));
            }
        }
        Ok(Self {
            taps,
            stride,
            rows,
            bgr,
        })
    }
    fn apply(&self, panel: &[u8], out: &mut [u8]) -> Result<()> {
        if panel.len() != self.stride * self.rows * 4 || out.len() != self.taps.len() * 3 {
            return Err("truncated panel".into());
        }
        for (rgb, taps) in out.chunks_exact_mut(3).zip(&self.taps) {
            for (c, tap) in taps.iter().enumerate() {
                let idx = tap.at as usize * 4 + if self.bgr { 2 - c } else { c };
                let row = self.stride * 4;
                let fx = tap.fx as u32;
                let fy = tap.fy as u32;
                let mix = |i| panel[i] as u32 * (255 - fx) + panel[i + 4] as u32 * fx;
                rgb[c] = ((mix(idx) * (255 - fy) + mix(idx + row) * fy + 32512) / 65025) as u8;
            }
        }
        Ok(())
    }
}
fn capture_id(path: &Path) -> Option<u64> {
    (path.extension()?.to_str()? == "json").then_some(())?;
    path.file_stem()?
        .to_str()?
        .strip_prefix("panel-")?
        .parse()
        .ok()
}
fn last(dir: &Path) -> Result<u64> {
    Ok(fs::read_dir(dir)?
        .filter_map(|e| capture_id(&e.ok()?.path()))
        .max()
        .unwrap_or(0))
}
struct Encoder(Child);
impl Drop for Encoder {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn encoder(path: &Path, codec: &str, hud: bool) -> Result<Encoder> {
    let mut c = Command::new("ffmpeg");
    c.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-n",
        "-f",
        "rawvideo",
        "-pixel_format",
        "rgb24",
        "-video_size",
        "960x916",
        "-framerate",
        "10",
        "-i",
        "pipe:0",
        "-an",
    ]);
    let mut filters = Vec::new();
    if hud {
        filters.push(r"drawtext=text='XR  %{pts\:hms}   %{n}':fontcolor=white:fontsize=17:box=1:boxcolor=black@0.55:x=12:y=12");
    }
    if codec == "venus" {
        // The V4L2 output layout on SM8250 aligns NV12 stride to 128 and height
        // to 32. Supply those rows explicitly before signalling the visible crop.
        filters.push("pad=1024:928:0:0");
    }
    if !filters.is_empty() {
        c.args(["-vf", &filters.join(",")]);
    }
    match codec {
        "venus" => {
            c.args([
                "-pix_fmt",
                "nv12",
                "-c:v",
                "h264_v4l2m2m",
                "-b:v",
                "4500k",
                "-bsf:v",
                "h264_metadata=crop_right=64:crop_bottom=12",
                "-f",
                "h264",
            ]);
        }
        "software" => {
            c.args([
                "-pix_fmt", "yuv420p", "-c:v", "libx264", "-threads", "2", "-preset", "veryfast",
                "-crf", "19",
            ]);
        }
        _ => return Err("select venus or software".into()),
    }
    if codec == "software" {
        c.args(["-movflags", "+faststart"]);
    }
    Ok(Encoder(c.arg(path).stdin(Stdio::piped()).spawn()?))
}
#[derive(Default)]
struct Frame {
    id: u64,
    latch: u64,
    index: u64,
}
fn timing(path: &Path, frames: &[Frame]) -> Result<HashMap<u64, u64>> {
    let mut times = HashMap::new();
    for line in BufReader::new(File::open(path)?).lines() {
        let line = line?;
        let keys = if line.starts_with("DIRECT_ATW ") {
            ["gpu_valid=", "completed_frame=", "completed_gpu_ns="]
        } else if line.starts_with("A081_COMP_TIMING ") {
            // This is the native completion record. DIRECT_ATW can advance by
            // two completed buffers when a capture stalls the next scan.
            ["gpu_duration_valid=", "frame=", "gpu_duration_ns="]
        } else {
            continue;
        };
        let get = |key: &str| {
            line.split_ascii_whitespace()
                .find_map(|s| s.strip_prefix(key))
                .and_then(|v| v.parse::<u64>().ok())
        };
        if get(keys[0]) != Some(1) {
            continue;
        }
        if let (Some(id), Some(ns)) = (get(keys[1]), get(keys[2])) {
            if frames.binary_search_by_key(&id, |f| f.id).is_ok() {
                times.insert(id, ns);
            }
        }
    }
    Ok(times)
}
fn report(
    out: &Path,
    frames: &[Frame],
    times: HashMap<u64, u64>,
    codec: &str,
    seconds: u64,
    first: u64,
) -> Result<()> {
    let rows:Vec<_>=frames.iter().map(|f|json!({"frame":f.id,"latch_offset_ns":f.latch as i128-first as i128,"video_frame":f.index,
        "gpu_ns":times.get(&f.id)})).collect();
    fs::write(
        out.join("capture.json"),
        serde_json::to_vec_pretty(
            &json!({"format":"xr-optical-recording/1","eye":0,"output":[WIDTH,HEIGHT],"fps":FPS,"duration_s":seconds,"encoder":codec,"unique_source_frames":frames.len(),"encoded_frames":seconds*FPS,"source":"fenced pre-present panel, per-channel calibrated inverse optics","frames":rows}),
        )?,
    )?;
    let mut html = File::create(out.join("performance.html"))?;
    write!(html,"<!doctype html><html lang=zh><meta charset=utf-8><title>XR 录制帧耗时</title><h1>XR 录制帧耗时</h1><video controls src='demo.mp4' width='640'></video><p>{} 秒，{} 个真实源帧。缺少 GPU 完成时间的帧以空格标记。</p><table><thead><tr><th>视频帧<th>扫描帧<th>GPU ms<tbody>",seconds,frames.len())?;
    for f in frames {
        let gpu = times
            .get(&f.id)
            .map(|n| format!("{:.3}", *n as f64 / 1e6))
            .unwrap_or_default();
        write!(html, "<tr><td>{}<td>{}<td>{}", f.index, f.id, gpu)?;
    }
    write!(html, "</table></html>")?;
    Ok(())
}
// Lock the private directory inode. The kernel releases it on forced exit.
fn capture_lock(cap: &Path) -> io::Result<File> {
    let guard = File::open(cap)?;
    if unsafe { libc::flock(guard.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(guard)
}
fn remove_partial(out: &Path) {
    for name in ["recording.mp4", "capture.json", "performance.html"] {
        let _ = fs::remove_file(out.join(name));
    }
    let _ = fs::remove_dir(out);
}
fn run(cap: &Path, log: &Path, out: &Path, codec: &str, seconds: u64, hud: bool) -> Result<()> {
    if !(1..=120).contains(&seconds) {
        return Err("recording duration must be 1..120 seconds".into());
    }
    let _guard = capture_lock(cap)?;
    fs::create_dir(out)?;
    let pending = out.join("recording.mp4");
    let request = cap.join("request");
    let result = (|| -> Result<()> {
        let mut prev = last(cap)?;
        let elementary = out.join("video.h264");
        let mut enc = encoder(
            if codec == "venus" {
                &elementary
            } else {
                &pending
            },
            codec,
            hud,
        )?;
        let mut sink = enc.0.stdin.take().ok_or("encoder stdin missing")?;
        let mut map = None;
        let mut rgb = vec![0u8; WIDTH * HEIGHT * 3];
        let mut frames = Vec::new();
        let mut first = 0;
        let mut index = 0;
        let total = seconds * FPS;
        let mut requested = false;
        let wait = Instant::now();
        while index < total {
            if !requested && !request.exists() {
                arm(cap)?;
                requested = true;
            }
            let id = last(cap)?;
            if id > prev {
                let m = cap.join(format!("panel-{id}.json"));
                let raw = m.with_extension("rgba8");
                let Ok(j) = serde_json::from_slice::<Value>(&fs::read(&m)?) else {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                };
                let latch = j["latch_ns"]
                    .as_u64()
                    .ok_or("frame lacks a monotonic latch")?;
                if j["frame"].as_u64() != Some(id) {
                    return Err("capture id mismatch".into());
                }
                if first == 0 {
                    first = latch;
                }
                let next = (latch.saturating_sub(first) * FPS / 1_000_000_000).min(total);
                while index < next {
                    sink.write_all(&rgb)?;
                    index += 1;
                }
                if index < total {
                    if map.is_none() {
                        map = Some(Map::load(cap, &j, WIDTH, HEIGHT)?);
                    }
                    map.as_ref().unwrap().apply(&fs::read(&raw)?, &mut rgb)?;
                    frames.push(Frame { id, latch, index });
                    sink.write_all(&rgb)?;
                    index += 1;
                }
                fs::remove_file(raw)?;
                fs::remove_file(m)?;
                prev = id;
                requested = false;
                if index < total {
                    let target = first + index * 1_000_000_000 / FPS;
                    let delay = target.saturating_sub(now());
                    thread::sleep(Duration::from_nanos(delay.min(100_000_000)));
                }
            } else {
                if wait.elapsed() > Duration::from_secs(seconds + 9) {
                    return Err("timed out waiting for completed panel capture".into());
                }
                thread::sleep(Duration::from_millis(4));
            }
        }
        drop(sink);
        if !enc.0.wait()?.success() {
            return Err("H.264 encoder failed".into());
        }
        if codec == "venus" {
            // Venus emits codec headers in a separate buffer. Parse complete
            // access units before MP4 muxing to avoid a spurious first sample.
            let status = Command::new("ffmpeg")
                .args([
                    "-hide_banner",
                    "-v",
                    "error",
                    "-nostdin",
                    "-n",
                    "-framerate",
                    "10",
                    "-f",
                    "h264",
                    "-i",
                ])
                .arg(&elementary)
                .args(["-c:v", "copy", "-movflags", "+faststart"])
                .arg(&pending)
                .status()?;
            if !status.success() {
                return Err("failed to mux Venus access units".into());
            }
            fs::remove_file(elementary)?;
        }
        let times = timing(log, &frames)?;
        report(out, &frames, times, codec, seconds, first)?;
        fs::rename(&pending, out.join("demo.mp4"))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(request);
        remove_partial(out);
    }
    result
}

/// Make the capture request visible to the render loop as one complete line.
fn arm(dir: &Path) -> Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let tmp = dir.join(format!(".request-{}", std::process::id()));
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    let r = (|| -> Result<()> {
        f.write_all(b"warp 0")?;
        fs::hard_link(&tmp, dir.join("request"))?;
        Ok(())
    })();
    fs::remove_file(tmp)?;
    r
}
const PREVIEW_WIDTH: usize = 240;
const PREVIEW_HEIGHT: usize = 230;
const FRAME_SEALS: i32 =
    libc::F_SEAL_SEAL | libc::F_SEAL_GROW | libc::F_SEAL_SHRINK | libc::F_SEAL_WRITE;
pub(super) fn preview_frame(dir: &Path) -> Result<(Value, File)> {
    let cap = dir.join("capture");
    let _guard = capture_lock(&cap)?;
    let result = (|| -> Result<(Value, File)> {
        let prev = last(&cap)?;
        arm(&cap)?;
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let id = last(&cap)?;
            if id > prev {
                let m = cap.join(format!("panel-{id}.json"));
                if let Ok(j) = serde_json::from_slice::<Value>(&fs::read(&m)?) {
                    let raw = m.with_extension("rgba8");
                    let mut rgb = vec![0; PREVIEW_WIDTH * PREVIEW_HEIGHT * 3];
                    Map::load(&cap, &j, PREVIEW_WIDTH, PREVIEW_HEIGHT)?
                        .apply(&fs::read(&raw)?, &mut rgb)?;
                    fs::remove_file(raw)?;
                    fs::remove_file(m)?;
                    let fd = unsafe {
                        libc::memfd_create(
                            c"xr-optical-preview".as_ptr(),
                            libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING,
                        )
                    };
                    if fd < 0 {
                        return Err(io::Error::last_os_error().into());
                    }
                    let mut file = unsafe { File::from_raw_fd(fd) };
                    file.write_all(&rgb)?;
                    file.rewind()?;
                    if unsafe { libc::fcntl(fd, libc::F_ADD_SEALS, FRAME_SEALS) } < 0 {
                        return Err(io::Error::last_os_error().into());
                    }
                    return Ok((
                        json!({"frame":id,"width":PREVIEW_WIDTH,"height":PREVIEW_HEIGHT}),
                        file,
                    ));
                }
            }
            if Instant::now() > deadline {
                return Err("isolated preview timed out".into());
            }
            thread::sleep(Duration::from_millis(8));
        }
    })();
    if result.is_err() {
        let _ = fs::remove_file(cap.join("request"));
    }
    result
}

pub(super) fn display_preview(mut packet: xr_component_ipc::Packet) -> io::Result<Value> {
    use base64::Engine;
    let mut meta = packet.message["ok"].clone();
    if packet.fds.len() != 1
        || meta["width"] != PREVIEW_WIDTH
        || meta["height"] != PREVIEW_HEIGHT
        || !meta["frame"].is_u64()
    {
        return Err(invalid("invalid preview metadata"));
    }
    let mut file = File::from(packet.fds.pop().unwrap());
    let seals = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GET_SEALS) };
    let len = PREVIEW_WIDTH * PREVIEW_HEIGHT * 3;
    if seals < 0 || seals & FRAME_SEALS != FRAME_SEALS || file.metadata()?.len() != len as u64 {
        return Err(invalid("invalid optical buffer"));
    }
    let mut rgb = vec![0; len];
    file.read_exact(&mut rgb)?;
    meta["rgb"] = base64::engine::general_purpose::STANDARD.encode(rgb).into();
    Ok(meta)
}
pub(super) fn cli(args: &[String]) -> Result<()> {
    if !(4..=6).contains(&args.len()) {
        return Err(
            "record CAPTURE_DIR DIRECT_LOG NEW_OUTPUT_DIR venus|software [SECONDS] [--hud]".into(),
        );
    }
    run(
        Path::new(&args[0]),
        Path::new(&args[1]),
        Path::new(&args[2]),
        &args[3],
        args.get(4).map(|s| s.parse()).transpose()?.unwrap_or(30),
        args.get(5).is_some_and(|s| s == "--hud"),
    )
}
pub(super) fn start(dir: &Path) -> io::Result<Value> {
    let out = PathBuf::from(
        std::env::var_os("XROS_REPLAY_MEDIA_DIR")
            .ok_or_else(|| invalid("replay media directory was not configured"))?,
    )
    .join("xr-demo");
    let cap = dir.join("capture");
    let log = dir.join("direct.log");
    if !cap.join("inverse384").is_file() || !log.is_file() || out.exists() {
        return Err(invalid("capture, log or unused media slot unavailable"));
    }
    let codec = std::env::var("XROS_REPLAY_ENCODER").unwrap_or_else(|_| "venus".into());
    let executable = std::env::current_exe()?;
    let parent = std::process::id();
    let (started, result) = std::sync::mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut command = Command::new(executable);
        command
            .args(["--debug-replay", "record"])
            .arg(&cap)
            .arg(log)
            .arg(&out)
            .arg(codec);
        command.process_group(0);
        unsafe {
            command.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                    return Err(io::Error::last_os_error());
                }
                if libc::getppid() as u32 != parent {
                    return Err(io::Error::new(io::ErrorKind::Interrupted, "replay ended"));
                }
                Ok(())
            });
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                let _ = started.send(Err(error));
                return;
            }
        };
        let pid = child.id();
        let _ = started.send(Ok(pid));
        let deadline = Instant::now() + Duration::from_secs(50);
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(100));
        }
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
        let _ = child.wait();
    });
    let pid = result
        .recv_timeout(Duration::from_secs(3))
        .map_err(|_| invalid("recorder startup timed out"))??;
    Ok(json!({"recorder_pid":pid,"media":"xr-demo/demo.mp4","report":"xr-demo/performance.html"}))
}
