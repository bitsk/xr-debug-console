// SPDX-License-Identifier: GPL-3.0-or-later
#![recursion_limit = "256"]
#[path = "console/http.rs"]
mod http;
#[path = "console/main.rs"]
mod instrument;
#[path = "console/util.rs"]
mod util;
mod workbench;

fn main() {
    let mut args = std::env::args();
    let executable = args.next().expect("executable name");
    let args: Vec<_> = args.collect();
    let invocation = std::path::Path::new(&executable)
        .file_name()
        .and_then(|p| p.to_str());
    let result = if invocation == Some("xr-debug-replay") {
        workbench::replay::cli(&args)
    } else {
        match args.first().map(String::as_str) {
            Some("--debug-replay") => workbench::replay::cli(&args[1..]),
            Some("--relay-reader") => instrument::reader(&args[1..]).map_err(Into::into),
            _ => workbench::run(&args),
        }
    };
    if let Err(error) = result {
        eprintln!("xr-debug-server: {error}");
        std::process::exit(1);
    }
}
