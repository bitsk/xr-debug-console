// SPDX-License-Identifier: GPL-3.0-or-later
#![recursion_limit = "256"]
#[path = "console/http.rs"]
mod http;
#[cfg(feature = "webrtc")]
#[path = "console/main.rs"]
mod instrument;
#[cfg(feature = "webrtc")]
#[path = "console/util.rs"]
mod util;
mod workbench;

fn main() {
    let mut args: Vec<_> = std::env::args().collect();
    let executable = args.remove(0);
    if std::path::Path::new(&executable).file_name()
        == Some(std::ffi::OsStr::new("xr-debug-replay"))
    {
        args.insert(0, "--debug-replay".into());
    }
    let result = match args.first().map(String::as_str) {
        Some("--debug-replay") => workbench::replay::cli(&args[1..]),
        Some("--workbench") | None => workbench::run(args.get(1..).unwrap_or(&[])),
        #[cfg(feature = "webrtc")]
        _ => instrument::run(),
        #[cfg(not(feature = "webrtc"))]
        _ => Err("use --workbench or --debug-replay".into()),
    };
    if let Err(error) = result {
        eprintln!("xr-debug-server: {error}");
        std::process::exit(1);
    }
}
