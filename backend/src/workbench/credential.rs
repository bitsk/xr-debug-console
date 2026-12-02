// SPDX-License-Identifier: GPL-3.0-or-later
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};

fn read(path: &Path) -> io::Result<String> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let stat = file.metadata()?;
    if !stat.is_file()
        || stat.uid() != unsafe { libc::geteuid() }
        || stat.mode() & 0o777 != 0o600
        || stat.len() > 257
    {
        return Err(io::Error::other(
            "Operator token requires a private, owner-only regular file",
        ));
    }
    let mut data = String::new();
    file.take(258).read_to_string(&mut data)?;
    super::validate_token(&data)
}

pub fn load(path: &Path) -> io::Result<String> {
    match read(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        result => return result,
    }
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let permissions = fs::metadata(parent)?;
    if permissions.uid() != unsafe { libc::geteuid() } || permissions.mode() & 0o022 != 0 {
        return Err(io::Error::other("Unsafe operator configuration directory"));
    }
    let mut random = [0u8; 40];
    File::open("/dev/urandom")?.read_exact(&mut random)?;
    let hex = |bytes: &[u8]| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
    let tmp = parent.join(format!(".operator-{}", hex(&random[32..])));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    let result = (|| {
        writeln!(file, "{}", hex(&random[..32]))?;
        file.sync_all()?;
        match fs::hard_link(&tmp, path) {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
            result => result,
        }
    })();
    fs::remove_file(&tmp)?;
    result?;
    File::open(parent)?.sync_all()?;
    read(path)
}
