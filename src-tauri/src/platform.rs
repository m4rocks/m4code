//! Everything OS-specific lives here so the rest of the app stays portable.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::protocol::MachineKind;

/// Strips parent-terminal and nested-Claude environment variables so child shells and agents start clean.
pub fn prepare_child_env() {
    let from_claude_shell = std::env::var_os("CLAUDECODE").is_some();
    let exact = [
        "WT_SESSION", "WT_PROFILE_ID", "VTE_VERSION", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "CLAUDECODE",
        "CLAUDE_PID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_ENTRYPOINT",
    ];
    let prefixes = ["ITERM_", "KITTY_", "ALACRITTY_", "WEZTERM_", "CLAUDE_CODE_SESSION", "CLAUDE_CODE_MESSAGING", "CLAUDE_CODE_BRIDGE"];
    let doomed: Vec<std::ffi::OsString> = std::env::vars_os()
        .map(|(k, _)| k)
        .filter(|k| {
            let name = k.to_string_lossy();
            exact.contains(&&*name) || prefixes.iter().any(|p| name.starts_with(p)) || (from_claude_shell && name == "NO_COLOR")
        })
        .collect();
    for key in doomed {
        // SAFETY: called at startup before any worker thread is spawned.
        unsafe { std::env::remove_var(key) };
    }
    unsafe {
        std::env::set_var("TERM_PROGRAM", "m4code");
        std::env::set_var("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
        if std::env::var_os("COLORTERM").is_none() {
            std::env::set_var("COLORTERM", "truecolor");
        }
    }
}

/// Program + args for new terminals: `custom` if set, else the user's default interactive shell.
pub fn default_shell(custom: Option<&str>) -> (String, Vec<String>) {
    #[cfg(target_os = "windows")]
    {
        if let Some(program) = custom.filter(|s| !s.is_empty()) {
            return (program.into(), Vec::new());
        }
        // PowerShell first, as Windows Terminal and VS Code do: cmd.exe has no colors, no completion menu and no
        // syntax highlighting. PowerShell 7 when it is installed, else the Windows PowerShell every Windows ships.
        if let Some(powershell) = find_executable("pwsh").or_else(|| find_executable("powershell")) {
            return (powershell.to_string_lossy().into_owned(), vec!["-NoLogo".into()]);
        }
        let program = std::env::var("COMSPEC")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| find_executable("cmd").map(|p| p.to_string_lossy().into_owned()))
            .unwrap_or_else(|| "cmd.exe".into());
        (program, Vec::new())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let program = custom
            .map(String::from)
            .or_else(|| std::env::var("SHELL").ok())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "/bin/zsh".into());
        (program, vec!["-l".into()])
    }
}

/// `SHELL` when a desktop launch set it, otherwise the platform's usual login shell.
#[cfg(unix)]
fn login_shell() -> String {
    std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| {
        if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/bash" }.into()
    })
}

pub fn home_dir() -> Option<PathBuf> {
    directories::BaseDirs::new().map(|d| d.home_dir().to_path_buf())
}

/// PATH lookup (honors PATHEXT on Windows). On macOS and Linux a miss also looks in the login shell's PATH.
pub fn find_executable(name: &str) -> Option<PathBuf> {
    let found = which::which(name).ok();
    #[cfg(unix)]
    let found = {
        let in_login_path = || {
            let path = LOGIN_PATH.lock().ok()?.clone()?;
            which::which_in(name, Some(path), std::env::current_dir().ok()?).ok()
        };
        found.or_else(in_login_path).or_else(|| {
            read_login_path_once();
            in_login_path()
        })
    };
    found
}

/// The PATH of the user's login shell, as `reload_path` last read it. A desktop-launched app gets a minimal PATH, and
/// the environment of a running process is not changed here (`set_var` is unsafe beside other threads on Unix), so
/// `find_executable` looks here as well. Sessions already start through the login shell (`through_login_shell`).
#[cfg(unix)]
pub(crate) static LOGIN_PATH: std::sync::Mutex<Option<std::ffi::OsString>> = std::sync::Mutex::new(None);

/// The first caller reads the login shell's PATH and every other waits for that read, so a lookup that runs before the
/// startup read is done gets its answer instead of a miss. Tests skip it: they set `LOGIN_PATH` themselves, and a
/// real login shell would overwrite it.
#[cfg(unix)]
fn read_login_path_once() {
    static READ: std::sync::Once = std::sync::Once::new();
    if !cfg!(test) {
        READ.call_once(reload_path);
    }
}

/// Populate the login shell's PATH at most once per process, so probing missing executables does not spawn a shell
/// repeatedly. Explicit refreshes still call [`reload_path`].
pub fn ensure_login_path() {
    #[cfg(unix)]
    read_login_path_once();
    #[cfg(not(unix))]
    {
        static READ: std::sync::Once = std::sync::Once::new();
        if !cfg!(test) {
            READ.call_once(reload_path);
        }
    }
}

/// Start `command` with the login shell's PATH. A program may need others from the same folders, like `tsc` and `npx`
/// needing `node` from nvm, which a desktop launch's minimal PATH lacks, even when the program itself is on the minimal
/// PATH. Waits for the first read of that PATH, so call it off the UI thread. Windows programs inherit the PATH
/// `reload_path` sets for this process.
pub fn with_login_path(command: &mut Command) {
    #[cfg(unix)]
    read_login_path_once();
    #[cfg(unix)]
    if let Some(path) = LOGIN_PATH.lock().ok().and_then(|path| path.clone()) {
        command.env("PATH", path);
    }
    #[cfg(not(unix))]
    let _ = command;
}

/// [`with_login_path`] for an async caller: the first read of that PATH blocks.
pub async fn on_login_path(mut command: Command) -> Result<Command, String> {
    tokio::task::spawn_blocking(move || {
        with_login_path(&mut command);
        command
    })
    .await
    .map_err(|e| e.to_string())
}

/// Look for the PATH again, for a tool installed since m4code started or one that only the shell's startup files
/// put on the PATH. Windows reads the system and user PATH from the registry and uses it for this process and the
/// programs it starts. macOS and Linux ask the login shell (blocking, up to a few seconds). Call it off the UI thread.
pub fn reload_path() {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        let system = registry_path(HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment");
        let user = registry_path(HKEY_CURRENT_USER, "Environment");
        // Without either value the PATH stays as it is.
        if system.is_none() && user.is_none() {
            return;
        }
        let registry: Vec<PathBuf> = [system, user].into_iter().flatten().flat_map(|text| std::env::split_paths(&text).collect::<Vec<_>>()).collect();
        let current = std::env::var_os("PATH").unwrap_or_default();
        let path = rebuilt_path(&registry, &current);
        // `set_var` panics on a NUL, and a panic here would poison the `Once` that every PATH lookup waits on.
        if path.encode_wide().any(|unit| unit == 0) {
            tracing::warn!("the registry PATH holds a NUL; keeping the current PATH");
            return;
        }
        // SAFETY: on Windows `set_var` is safe to call from any thread (std's documentation says so).
        unsafe { std::env::set_var("PATH", path) };
    }
    #[cfg(unix)]
    {
        if let Some(text) = login_shell_path() {
            let shell_dirs: Vec<PathBuf> = std::env::split_paths(&text).collect();
            let current = std::env::var_os("PATH").unwrap_or_default();
            if let Ok(mut slot) = LOGIN_PATH.lock() {
                *slot = Some(rebuilt_path(&shell_dirs, &current));
            }
        }
    }
}

/// Ask the user's login shell for its PATH. Interactive (`-i`) so `.zshrc` runs too, which is where nvm and friends
/// add theirs. A bash login shell reads `.bashrc` only when its profile sources it, as the usual Linux skeleton
/// does, and that file stops unless the shell is interactive.
#[cfg(unix)]
fn login_shell_path() -> Option<std::ffi::OsString> {
    path_from_shell(std::ffi::OsStr::new(&login_shell()), &print_path_script(), std::time::Duration::from_secs(5))
}

#[cfg(any(unix, test))]
const PATH_BEGIN: &str = "<<m4code-path";
#[cfg(any(unix, test))]
const PATH_END: &str = "m4code-path>>";

#[cfg(unix)]
fn print_path_script() -> String {
    format!("printf '%s%s%s' '{PATH_BEGIN}' \"$PATH\" '{PATH_END}'")
}

/// Run `script` in `shell` as a login shell and return the PATH it printed.
#[cfg(unix)]
fn path_from_shell(shell: &OsStr, script: &str, wait: std::time::Duration) -> Option<std::ffi::OsString> {
    use std::io::Read;
    let mut command = Command::new(shell);
    command.args(["-l", "-i", "-c", script]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    without_terminal(&mut command);
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        let _ = sender.send(text);
    });
    let output = receiver.recv_timeout(wait);
    // Killing a shell that already ended is harmless, and it must not be left running if it did not.
    let _ = child.kill();
    let _ = child.wait();
    path_between_markers(&output.ok()?).map(std::ffi::OsString::from)
}

/// Start `command` in a session of its own, without a controlling terminal.
#[cfg(unix)]
fn without_terminal(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    // SAFETY: `setsid` is async-signal-safe, so it may run between fork and exec.
    unsafe {
        command.pre_exec(|| if libc::setsid() == -1 { Err(std::io::Error::last_os_error()) } else { Ok(()) });
    }
}

/// The text between the markers, ignoring whatever the shell's startup files printed around them.
#[cfg(any(unix, test))]
fn path_between_markers(output: &str) -> Option<&str> {
    let after = output.split_once(PATH_BEGIN)?.1;
    Some(after.split_once(PATH_END)?.0)
}

/// The registry's directories first, then whatever this process had that the registry lacks (for example folders a
/// launcher added for m4code alone). Each directory appears once.
#[cfg(any(windows, unix, test))]
fn rebuilt_path(registry: &[PathBuf], current: &OsStr) -> std::ffi::OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    for dir in registry.iter().cloned().chain(std::env::split_paths(current)) {
        if !dir.as_os_str().is_empty() && !dirs.iter().any(|seen| path_key(seen) == path_key(&dir)) {
            dirs.push(dir);
        }
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| current.to_owned())
}

/// The `Path` value under a registry key, with `%VARIABLES%` already expanded.
#[cfg(target_os = "windows")]
fn registry_path(root: windows_sys::Win32::System::Registry::HKEY, subkey: &str) -> Option<String> {
    use windows_sys::Win32::System::Registry::{RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RegGetValueW};
    let subkey: Vec<u16> = subkey.encode_utf16().chain(Some(0)).collect();
    let name: Vec<u16> = "Path".encode_utf16().chain(Some(0)).collect();
    let kinds = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ;
    let mut bytes = 0u32;
    // SAFETY: both calls get NUL-terminated names and a buffer of the size they report.
    unsafe {
        if RegGetValueW(root, subkey.as_ptr(), name.as_ptr(), kinds, std::ptr::null_mut(), std::ptr::null_mut(), &mut bytes) != 0 {
            return None;
        }
        let mut text = vec![0u16; (bytes as usize).div_ceil(2)];
        bytes = (text.len() * 2) as u32;
        if RegGetValueW(root, subkey.as_ptr(), name.as_ptr(), kinds, std::ptr::null_mut(), text.as_mut_ptr().cast(), &mut bytes) != 0 {
            return None;
        }
        // End at the first NUL, not at the reported size: for a `REG_EXPAND_SZ` value that size can be the
        // unexpanded one, longer than the expanded text, and a NUL left in the PATH makes `set_var` panic.
        text.truncate((bytes as usize / 2).min(text.len()));
        let end = text.iter().position(|&unit| unit == 0).unwrap_or(text.len());
        text.truncate(end);
        Some(String::from_utf16_lossy(&text))
    }
}

/// This program's path, for the helpers m4code starts as itself (`--mcp-title`, `--acp`). When the running binary is
/// replaced on disk, by a rebuild or an update, Linux reports its path with " (deleted)" on the end, which no child can
/// start: Claude Code then starts without m4code's tools and instructions. The file now at the original path is the
/// replacement, and it is the one to start.
pub fn own_exe() -> std::io::Result<PathBuf> {
    std::env::current_exe().map(without_deleted_mark)
}

fn without_deleted_mark(exe: PathBuf) -> PathBuf {
    match exe.to_str().and_then(|path| path.strip_suffix(" (deleted)")) {
        Some(original) if !exe.exists() => PathBuf::from(original),
        _ => exe,
    }
}

/// Create a directory link at `dst` pointing to `src`: a junction on Windows (no admin rights or Developer Mode
/// required) and a symlink on Unix.
pub fn link_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        junction::create(src, dst)
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(src, dst)
    }
}

/// Remove a directory link at `path` without touching what it points to.
/// Windows removes even dangling directory junctions with `RemoveDirectory`; querying the target with
/// `is_dir` would misclassify a dangling junction as a file. Unix removes any symlink as a file.
pub fn remove_dir_link(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        let kind = std::fs::symlink_metadata(path)?.file_type();
        if kind.is_symlink_dir() || kind.is_dir() {
            std::fs::remove_dir(path)
        } else {
            std::fs::remove_file(path)
        }
    }
    #[cfg(unix)]
    {
        std::fs::remove_file(path)
    }
}

/// Spawn a GUI/helper process fully detached and without flashing a console window.
pub fn spawn_detached(program: &Path, args: &[&OsStr]) -> std::io::Result<()> {
    let mut cmd = Command::new(program);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        cmd.creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
    }
    let mut child = cmd.spawn()?;
    // Someone has to wait for it, or it stays a zombie until m4code ends.
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// Keep a helper process from flashing a console window (Windows only).
pub fn no_window(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(not(target_os = "windows"))]
    let _ = cmd;
}

/// Strip the Windows verbatim prefix (`\?\`) so paths compare and display normally.
pub fn clean_path(path: &Path) -> PathBuf {
    dunce::simplified(path).to_path_buf()
}

/// Canonical display form: no verbatim prefix, native separators, no trailing separator.
pub fn normalize(path: &Path) -> PathBuf {
    clean_path(path).components().collect()
}

/// Path equality / containment that ignores case and separators on Windows.
pub fn path_key(path: &Path) -> String {
    let s = clean_path(path).to_string_lossy().replace('\\', "/");
    let s = s.trim_end_matches('/').to_string();
    if cfg!(windows) { s.to_lowercase() } else { s }
}

pub fn is_same_or_under(child: &Path, parent: &Path) -> bool {
    let (c, p) = (path_key(child), path_key(parent));
    c == p || c.starts_with(&format!("{p}/"))
}

/// Whether a process with this id is running right now.
#[cfg(windows)]
pub fn process_running(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    // SAFETY: the handle is checked for null before use and closed after.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code = 0;
        let read = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        read != 0 && code == STILL_ACTIVE as u32
    }
}

/// Whether a process with this id is running right now.
#[cfg(unix)]
pub fn process_running(pid: u32) -> bool {
    // Signal 0 only checks; EPERM means the process exists but belongs to someone else.
    // SAFETY: `kill` with signal 0 sends nothing.
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, serde::Serialize, serde::Deserialize)]
pub enum Editor {
    VsCode,
    Zed,
}

impl Editor {
    pub const ALL: [Editor; 2] = [Editor::VsCode, Editor::Zed];

    pub fn label(self) -> &'static str {
        match self {
            Editor::VsCode => "Visual Studio Code",
            Editor::Zed => "Zed",
        }
    }

    /// What the "Open in …" rows call it, where the old app used the short name.
    pub fn short(self) -> &'static str {
        match self {
            Editor::VsCode => "VS Code",
            Editor::Zed => "Zed",
        }
    }

    /// Locate the editor's CLI launcher; PATH first, then well-known install locations.
    pub fn locate(self) -> Option<PathBuf> {
        let (names, extra): (&[&str], Vec<PathBuf>) = match self {
            Editor::VsCode => (&["code"], well_known(&[
                (r"%LOCALAPPDATA%\Programs\Microsoft VS Code\bin\code.cmd", ""),
                (r"%ProgramFiles%\Microsoft VS Code\bin\code.cmd", ""),
                ("", "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
                ("", "/usr/local/bin/code"),
            ])),
            Editor::Zed => (&["zed"], well_known(&[
                (r"%LOCALAPPDATA%\Programs\Zed\bin\zed.exe", ""),
                (r"%LOCALAPPDATA%\Programs\Zed\Zed.exe", ""),
                ("", "/Applications/Zed.app/Contents/MacOS/cli"),
                ("", "/usr/local/bin/zed"),
            ])),
        };
        names.iter().find_map(|n| find_executable(n)).or_else(|| extra.into_iter().find(|p| p.is_file()))
    }

    pub fn open(self, project: &Path) -> Result<(), String> {
        let exe = self.locate().ok_or_else(|| format!("{} was not found on this machine", self.label()))?;
        let is_script = exe.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
        let result = if is_script {
            spawn_detached(Path::new("cmd.exe"), &[OsStr::new("/c"), exe.as_os_str(), project.as_os_str()])
        } else {
            spawn_detached(&exe, &[project.as_os_str()])
        };
        result.map_err(|e| format!("Could not launch {}: {e}", self.label()))
    }
}

fn well_known(entries: &[(&str, &str)]) -> Vec<PathBuf> {
    entries
        .iter()
        .filter_map(|(win, unix)| {
            if cfg!(windows) && !win.is_empty() {
                Some(PathBuf::from(expand_env(win)))
            } else if !cfg!(windows) && !unix.is_empty() {
                Some(PathBuf::from(unix))
            } else {
                None
            }
        })
        .collect()
}

fn expand_env(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('%') {
            Some(end) => {
                out.push_str(&std::env::var(&after[..end]).unwrap_or_default());
                rest = &after[end + 1..];
            }
            None => {
                out.push_str(&rest[start..]);
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

/// This machine's name, for the host descriptor and device lists.
pub fn host_name() -> String {
    std::env::var("HOSTNAME").ok().filter(|h| !h.is_empty())
        .or_else(|| std::env::var("COMPUTERNAME").ok())
        .or_else(mac_computer_name)
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok().map(|h| h.trim().to_string()))
        .or_else(system_host_name)
        .filter(|h| !h.is_empty())
        .unwrap_or_else(|| "this computer".into())
}

/// The name set in System Settings ("Ana's MacBook Pro"), which is what a Mac's owner knows it by. A Mac has no
/// `/etc/hostname`, and an app started from Finder has no `$HOSTNAME`.
fn mac_computer_name() -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let output = std::process::Command::new("/usr/sbin/scutil").args(["--get", "ComputerName"]).output().ok()?;
    let name = String::from_utf8(output.stdout).ok()?.trim().to_string();
    (output.status.success() && !name.is_empty()).then_some(name)
}

#[cfg(unix)]
fn system_host_name() -> Option<String> {
    let mut buf = [0u8; 256];
    // SAFETY: the buffer outlives the call and its length is passed with it.
    if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } != 0 {
        return None;
    }
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    let name = String::from_utf8_lossy(&buf[..end]);
    Some(name.trim_end_matches(".local").to_string())
}

#[cfg(not(unix))]
fn system_host_name() -> Option<String> {
    None
}

/// Whether this computer is a laptop or a desktop, as its firmware or its built-in battery says. A battery alone is not
/// enough on Windows, where a desktop's UPS reports one.
#[cfg(windows)]
pub fn machine_kind() -> MachineKind {
    use windows_sys::Win32::System::Power::{POWER_PLATFORM_ROLE_V2, PlatformRoleMobile, PlatformRoleSlate, PowerDeterminePlatformRoleEx};
    // SAFETY: takes a version number and returns an enum.
    let role = unsafe { PowerDeterminePlatformRoleEx(POWER_PLATFORM_ROLE_V2) };
    if role == PlatformRoleMobile || role == PlatformRoleSlate { MachineKind::Laptop } else { MachineKind::Desktop }
}

#[cfg(target_os = "macos")]
pub fn machine_kind() -> MachineKind {
    // Newer model names ("Mac15,3") say nothing; only a MacBook has an internal battery.
    let battery = std::process::Command::new("/usr/bin/pmset").args(["-g", "batt"]).output();
    let internal = battery.is_ok_and(|output| String::from_utf8_lossy(&output.stdout).contains("InternalBattery"));
    if internal { MachineKind::Laptop } else { MachineKind::Desktop }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn machine_kind() -> MachineKind {
    let chassis = std::fs::read_to_string("/sys/class/dmi/id/chassis_type").unwrap_or_default();
    // SMBIOS: portable, laptop, notebook, sub notebook, tablet, convertible, detachable.
    if matches!(chassis.trim(), "8" | "9" | "10" | "14" | "30" | "31" | "32") { MachineKind::Laptop } else { MachineKind::Desktop }
}

/// The checked-out branch of the repository at `path`, read without running git.
pub fn git_branch(path: &Path) -> Option<String> {
    let repo = git2::Repository::discover(path).ok()?;
    let head = repo.head().ok()?;
    head.shorthand().ok().map(String::from).filter(|name| name != "HEAD")
}

/// Prevents automatic idle sleep while held so a running host and its sessions do not get suspended when the user
/// walks away or connects from another device. The display may still turn off normally.
pub struct WakeLock {
    #[cfg(windows)]
    release: Option<(std::sync::mpsc::Sender<()>, std::thread::JoinHandle<()>)>,
    #[cfg(not(windows))]
    child: Option<std::process::Child>,
}

impl WakeLock {
    /// Acquire a system wake lock for the lifetime of the returned guard. Returns `None` if the platform cannot
    /// provide one (logged, never fatal).
    pub fn prevent_sleep() -> Option<Self> {
        #[cfg(windows)]
        {
            use windows_sys::Win32::System::Power::{ES_CONTINUOUS, ES_SYSTEM_REQUIRED, SetThreadExecutionState};
            let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
            let (ready_tx, ready_rx) = std::sync::mpsc::channel::<bool>();
            // `SetThreadExecutionState` is per-thread, so one dedicated thread holds it for the host's lifetime.
            let handle = std::thread::Builder::new()
                .name("m4code-wake-lock".into())
                .spawn(move || {
                    let prev = unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) };
                    let _ = ready_tx.send(prev != 0);
                    if prev == 0 {
                        return;
                    }
                    let _ = stop_rx.recv();
                    unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
                })
                .ok()?;
            match ready_rx.recv() {
                Ok(true) => Some(Self { release: Some((stop_tx, handle)) }),
                _ => {
                    tracing::warn!("could not acquire Windows wake lock (SetThreadExecutionState failed)");
                    let _ = handle.join();
                    None
                }
            }
        }
        #[cfg(target_os = "macos")]
        {
            let pid = std::process::id().to_string();
            match Command::new("caffeinate")
                .args(["-i", "-w", &pid])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
            {
                Ok(child) => Some(Self { child: Some(child) }),
                Err(err) => {
                    tracing::warn!(%err, "could not acquire macOS wake lock (caffeinate)");
                    None
                }
            }
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            match Command::new("systemd-inhibit")
                .args(["--what=idle", "--who=m4code", "--why=m4code host is running", "--mode=block", "sleep", "infinity"])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
            {
                Ok(child) => Some(Self { child: Some(child) }),
                Err(err) => {
                    tracing::debug!(%err, "could not acquire Linux wake lock (systemd-inhibit)");
                    None
                }
            }
        }
    }
}

impl Drop for WakeLock {
    fn drop(&mut self) {
        #[cfg(windows)]
        if let Some((tx, handle)) = self.release.take() {
            drop(tx);
            let _ = handle.join();
        }
        #[cfg(not(windows))]
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rebuilt_path_lists_the_registry_first_and_keeps_the_rest_once() {
        let dir = |name: &str| PathBuf::from(name);
        let current = std::env::join_paths(["extra", "shared", "extra"]).unwrap();
        let rebuilt = rebuilt_path(&[dir("fresh"), dir("shared"), dir("")], &current);
        let dirs: Vec<PathBuf> = std::env::split_paths(&rebuilt).collect();
        assert_eq!(dirs, vec![dir("fresh"), dir("shared"), dir("extra")]);
        if cfg!(windows) {
            let rebuilt = rebuilt_path(&[dir("C:/Tools/Bin")], std::ffi::OsStr::new("c:\\tools\\bin\\"));
            assert_eq!(std::env::split_paths(&rebuilt).count(), 1);
        }
    }

    #[test]
    fn a_shells_path_is_found_between_the_markers() {
        let output = format!("Welcome!\n{PATH_BEGIN}/usr/bin:/opt/tools{PATH_END}\nbye\n");
        assert_eq!(path_between_markers(&output), Some("/usr/bin:/opt/tools"));
        assert_eq!(path_between_markers(&format!("{PATH_BEGIN}{PATH_END}")), Some(""));
        assert_eq!(path_between_markers("no markers"), None);
        assert_eq!(path_between_markers(&format!("{PATH_BEGIN}/usr/bin")), None);
    }

    #[test]
    fn directory_links_can_be_removed_with_live_or_missing_targets() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("target");
        let link = tmp.path().join("link");
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("keep.txt"), "keep").unwrap();
        link_dir(&target, &link).unwrap();
        remove_dir_link(&link).unwrap();
        assert!(std::fs::symlink_metadata(&link).is_err());
        assert_eq!(std::fs::read_to_string(target.join("keep.txt")).unwrap(), "keep");
        std::fs::remove_dir_all(&target).unwrap();
        link_dir(&target, &link).unwrap();
        remove_dir_link(&link).unwrap();
        assert!(std::fs::symlink_metadata(link).is_err());
    }

    #[test]
    fn containment_ignores_separator_style_and_trailing_slash() {
        assert!(is_same_or_under(Path::new("C:/a/b/c"), Path::new("C:/a/b")));
        assert!(is_same_or_under(Path::new("C:/a/b"), Path::new("C:/a/b/")));
        assert!(!is_same_or_under(Path::new("C:/a/bc"), Path::new("C:/a/b")));
    }
}
