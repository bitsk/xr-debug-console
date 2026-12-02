// SPDX-License-Identifier: GPL-3.0-or-later
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    env,
    ffi::CString,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    net::TcpStream,
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::PathBuf,
};

fn bad() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "invalid library entry")
}
fn root(kind: &str) -> io::Result<File> {
    let home = PathBuf::from(env::var_os("HOME").ok_or_else(bad)?);
    let dir = match kind {
        "media" => env::var_os("XR_CONSOLE_MEDIA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("Videos")),
        "logs" => env::var_os("XR_CONSOLE_LOG_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/state/xr/logs")),
        _ => return Err(bad()),
    };
    if !dir.is_absolute() {
        return Err(bad());
    }
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(dir)
}
fn filename(name: &str) -> io::Result<CString> {
    if name.starts_with('.')
        || name.contains('/')
        || name.contains('\\')
        || name.is_empty()
        || name.len() > 180
        || name.chars().any(char::is_control)
    {
        return Err(bad());
    }
    CString::new(name).map_err(|_| bad())
}
fn label(req: &Value) -> io::Result<CString> {
    filename(req["name"].as_str().ok_or_else(bad)?)
}
fn subdir(parent: &File, name: &CString) -> io::Result<File> {
    let fd = unsafe {
        libc::openat(
            parent.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let dir = unsafe { File::from_raw_fd(fd) };
    if dir.metadata()?.uid() != unsafe { libc::geteuid() } {
        return Err(bad());
    }
    Ok(dir)
}
fn directory(req: &Value) -> io::Result<File> {
    let mut dir = root(req["library"].as_str().ok_or_else(bad)?)?;
    if let Some(parts) = req.get("directory") {
        let parts = parts.as_array().filter(|p| p.len() <= 6).ok_or_else(bad)?;
        for part in parts {
            dir = subdir(&dir, &filename(part.as_str().ok_or_else(bad)?)?)?;
        }
    }
    Ok(dir)
}
fn at(dir: &File, name: &CString, flags: i32) -> io::Result<File> {
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            0o600,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let f = unsafe { File::from_raw_fd(fd) };
    let stat = f.metadata()?;
    if !stat.is_file() || stat.nlink() != 1 || stat.uid() != unsafe { libc::geteuid() } {
        return Err(bad());
    }
    Ok(f)
}
pub fn manage(req: &Value) -> io::Result<Value> {
    let dir = directory(req)?;
    match req["action"].as_str() {
        Some("list") => {
            let mut entries = vec![];
            for item in fs::read_dir(format!("/proc/self/fd/{}", dir.as_raw_fd()))? {
                let entry = item?;
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if let Ok(n) = label(&json!({"name":name})) {
                    if subdir(&dir, &n).is_ok() {
                        entries.push(json!({"name":name,"directory":true}));
                    } else if let Ok(f) = at(&dir, &n, libc::O_RDONLY) {
                        entries.push(json!({"name":name,"bytes":f.metadata()?.len()}));
                    }
                }
                if entries.len() == 1024 {
                    break;
                }
            }
            entries.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
            Ok(json!({"entries":entries}))
        }
        Some("upload") => {
            let name = label(req)?;
            let raw = STANDARD
                .decode(req["data"].as_str().ok_or_else(bad)?)
                .map_err(|_| bad())?;
            if raw.len() > 128 * 1024 {
                return Err(bad());
            }
            // An anonymous inode becomes visible exactly once after the complete write.
            let dot = CString::new(".").unwrap();
            let fd = unsafe {
                libc::openat(
                    dir.as_raw_fd(),
                    dot.as_ptr(),
                    libc::O_TMPFILE | libc::O_WRONLY | libc::O_CLOEXEC,
                    0o600,
                )
            };
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            let mut f = unsafe { File::from_raw_fd(fd) };
            f.write_all(&raw)?;
            f.sync_data()?;
            let src = CString::new(format!("/proc/self/fd/{}", f.as_raw_fd())).unwrap();
            if unsafe {
                libc::linkat(
                    libc::AT_FDCWD,
                    src.as_ptr(),
                    dir.as_raw_fd(),
                    name.as_ptr(),
                    libc::AT_SYMLINK_FOLLOW,
                )
            } != 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(json!({"bytes":raw.len()}))
        }
        _ => Err(bad()),
    }
}
pub fn open_download(req: &Value) -> io::Result<File> {
    let dir = directory(req)?;
    let f = at(&dir, &label(req)?, libc::O_RDONLY)?;
    Ok(f)
}
pub fn download(stream: &mut TcpStream, f: File) -> io::Result<()> {
    let len = f.metadata()?.len();
    stream.set_write_timeout(Some(std::time::Duration::from_secs(10)))?;
    write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment\r\nContent-Length: {len}\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n")?;
    io::copy(&mut f.take(len), stream)?;
    Ok(())
}
