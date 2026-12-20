//! One binary, four modes (issue §4): the desktop app (default), `--host` (no window), and the two helpers an agent
//! starts, `--acp` and `--mcp-title`. The mode is decided before anything initialises Tauri.

// Without a console window on Windows release builds; `--host` reattaches to its parent's console.
#![cfg_attr(all(not(debug_assertions), feature = "gui"), windows_subsystem = "windows")]

use m4code_lib::{harness, host, mcp};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some(flag) if flag == mcp::FLAG => std::process::exit(mcp::run()),
        Some(flag) if flag == harness::runner::FLAG => std::process::exit(harness::runner::run()),
        Some("--version") => println!("m4code {}", env!("CARGO_PKG_VERSION")),
        Some("--host") => std::process::exit(run_host(&args)),
        _ => run_gui(&args),
    }
}

fn run_host(args: &[String]) -> i32 {
    #[cfg(windows)]
    unsafe {
        windows_sys::Win32::System::Console::AttachConsole(windows_sys::Win32::System::Console::ATTACH_PARENT_PROCESS);
    }
    let options = match host::Options::from_args(args) {
        Ok(options) => options,
        Err(why) => {
            eprintln!("m4code: {why}");
            return 2;
        }
    };
    host::use_data_dir(&options.data);
    m4code_lib::logging::init(&options.data, "host");
    m4code_lib::platform::prepare_child_env();
    let runtime = tokio::runtime::Runtime::new().expect("tokio runtime");
    runtime.block_on(async move {
        match host::start(options).await {
            Ok(host::Launch::Started(started)) => {
                println!("m4code host listening on http://{}", started.addr);
                if let Some(remote) = started.host.pair_address() {
                    println!("Pair from another desktop or the hosted web app using {remote}.");
                }
                tokio::select! {
                    _ = started.server => {}
                    _ = started.host.wait_for_desktop_update() => {}
                    _ = tokio::signal::ctrl_c() => {
                        started.host.stop_all();
                        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                    }
                }
                0
            }
            Ok(host::Launch::Attach { url, .. }) => {
                eprintln!("m4code: another m4code already serves this data folder at {url}.");
                1
            }
            Err(why) => {
                eprintln!("m4code: {why}");
                1
            }
        }
    })
}

#[cfg(feature = "gui")]
fn run_gui(args: &[String]) {
    m4code_lib::shell::run(args);
}

#[cfg(not(feature = "gui"))]
fn run_gui(args: &[String]) {
    eprintln!("This m4code was built without the desktop window; starting the host instead.");
    std::process::exit(run_host(args));
}
