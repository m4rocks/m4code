//! Starting m4code with the computer, the two machine-local switches under Settings → General → System:
//! - at sign-in, the app starts with `--hidden`: the host runs and the window waits behind the tray icon;
//! - before sign-in, the system starts `m4code --host` at boot, so sessions and paired devices keep working
//!   unattended. A window opened later attaches to that host (lifetime rule 5).
//!
//! The setting is what the user chose; this module makes the system match it. A debug build registers under its own
//! names, so it never replaces what the installed app registered (`datadir::DEV`).

#[cfg(any(not(target_os = "macos"), test))]
use std::path::Path;
use std::path::PathBuf;

/// The flag the sign-in entry starts the app with: no window, only the tray.
pub const HIDDEN_FLAG: &str = "--hidden";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Start {
    /// The app, in the tray, when the user signs in.
    Login,
    /// The host alone, at boot, before anyone signs in.
    Boot,
}

impl Start {
    /// The settings key that holds this switch.
    pub fn from_setting(path: &str) -> Option<Self> {
        match path {
            "start_on_login" => Some(Self::Login),
            "start_before_login" => Some(Self::Boot),
            _ => None,
        }
    }
}

/// The name each registration goes by.
#[cfg(any(not(target_os = "macos"), test))]
const NAME: &str = if crate::datadir::DEV { "m4code Dev" } else { "m4code" };

/// Register or remove `start`. Idempotent: turning on rewrites the entry with this binary's current path. Starting
/// before sign-in can ask for administrator rights on Windows, so this can block until the user answers.
pub fn set(start: Start, on: bool) -> Result<(), String> {
    let exe = exe().map_err(|e| format!("Could not find m4code's own program: {e}"))?;
    match start {
        Start::Login => os::login(on, &exe),
        Start::Boot => os::boot(on, &exe),
    }
}

/// What to register: the AppImage itself rather than the copy it mounted, which is gone after the next boot.
fn exe() -> std::io::Result<PathBuf> {
    #[cfg(all(unix, not(target_os = "macos")))]
    if let Some(image) = std::env::var_os("APPIMAGE") {
        return Ok(PathBuf::from(image));
    }
    crate::platform::own_exe()
}

#[cfg(any(windows, test))]
fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// A Task Scheduler task that starts the host at boot as `user` without a password (S4U), with no time limit, on
/// battery too, and again a minute after a crash.
#[cfg(any(windows, test))]
fn boot_task_xml(user: &str, exe: &Path) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Starts the {name} host when the computer starts, before anyone signs in.</Description></RegistrationInfo>
  <Triggers><BootTrigger><Enabled>true</Enabled></BootTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>{user}</UserId><LogonType>S4U</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
    <RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Author"><Exec><Command>{exe}</Command><Arguments>--host</Arguments></Exec></Actions>
</Task>
"#,
        name = xml_escape(NAME),
        user = xml_escape(user),
        exe = xml_escape(&exe.to_string_lossy()),
    )
}

/// The program path quoted for a desktop entry's `Exec` line and a systemd `ExecStart`. The two escape `$`, `%`, `\\`
/// and quotes differently, so a path holding one of those is refused rather than escaped for one and broken for the other.
#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn exec_quote(exe: &Path) -> Result<String, String> {
    let path = exe.to_string_lossy();
    if path.contains(['"', '`', '$', '\\', '%']) {
        return Err(format!("m4code cannot register itself from {path}: move it to a folder without quotes, $, % or \\ in its path."));
    }
    Ok(format!("\"{path}\""))
}

#[cfg(windows)]
mod os {
    use std::path::Path;
    use std::process::Command;

    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_CANCELLED, ERROR_FILE_NOT_FOUND, GetLastError};
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, REG_SZ, RegDeleteKeyValueW, RegSetKeyValueW};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, INFINITE, WaitForSingleObject};
    use windows_sys::Win32::UI::Shell::{SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW};

    use super::{HIDDEN_FLAG, NAME};

    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(Some(0)).collect()
    }

    fn os_error(code: u32) -> String {
        std::io::Error::from_raw_os_error(code as i32).to_string()
    }

    /// The current user's `Run` entry: no administrator rights needed, and Task Manager's Startup page can switch it off.
    pub fn login(on: bool, exe: &Path) -> Result<(), String> {
        let (key, name) = (wide(RUN_KEY), wide(NAME));
        let status = if on {
            let command = wide(&format!("\"{}\" {HIDDEN_FLAG}", exe.display()));
            unsafe {
                RegSetKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), REG_SZ, command.as_ptr().cast(), (command.len() * 2) as u32)
            }
        } else {
            match unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr()) } {
                ERROR_FILE_NOT_FOUND => 0,
                status => status,
            }
        };
        if status == 0 { Ok(()) } else { Err(os_error(status)) }
    }

    /// A boot-triggered task. Windows lets only an administrator register one, so `schtasks` runs elevated when the
    /// plain attempt is refused, and the user answers one UAC prompt.
    pub fn boot(on: bool, exe: &Path) -> Result<(), String> {
        let task = format!("{NAME} host");
        if !on {
            if !task_exists(&task) {
                return Ok(());
            }
            return schtasks(&["/delete", "/tn", &task, "/f"]);
        }
        let user = match (std::env::var("USERDOMAIN"), std::env::var("USERNAME")) {
            (Ok(domain), Ok(name)) => format!("{domain}\\{name}"),
            (_, Ok(name)) => name,
            _ => return Err("Could not tell which user to start m4code as.".into()),
        };
        // `schtasks /xml` reads UTF-16 with a byte order mark.
        let xml = super::boot_task_xml(&user, exe);
        let bytes: Vec<u8> = [0xFEFFu16].into_iter().chain(xml.encode_utf16()).flat_map(u16::to_le_bytes).collect();
        let file = std::env::temp_dir().join(format!("m4code-boot-{}.xml", uuid::Uuid::new_v4()));
        std::fs::write(&file, bytes).map_err(|e| e.to_string())?;
        let result = schtasks(&["/create", "/tn", &task, "/xml", &file.to_string_lossy(), "/f"]);
        let _ = std::fs::remove_file(&file);
        result
    }

    fn task_exists(task: &str) -> bool {
        let mut query = Command::new("schtasks");
        query.args(["/query", "/tn", task]);
        crate::platform::no_window(&mut query);
        query.output().is_ok_and(|out| out.status.success())
    }

    /// Run `schtasks`, and again as administrator if Windows refuses it.
    fn schtasks(args: &[&str]) -> Result<(), String> {
        let mut plain = Command::new("schtasks");
        plain.args(args);
        crate::platform::no_window(&mut plain);
        if plain.output().is_ok_and(|out| out.status.success()) {
            return Ok(());
        }
        let params = args.iter().map(|a| format!("\"{a}\"")).collect::<Vec<_>>().join(" ");
        let (verb, file, params) = (wide("runas"), wide("schtasks.exe"), wide(&params));
        let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
        info.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOCLOSEPROCESS;
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.lpParameters = params.as_ptr();
        info.nShow = 0; // SW_HIDE
        if unsafe { ShellExecuteExW(&mut info) } == 0 {
            return Err(match unsafe { GetLastError() } {
                ERROR_CANCELLED => "Windows needs administrator approval for this, and it was declined.".into(),
                code => os_error(code),
            });
        }
        let mut code = 1u32;
        unsafe {
            WaitForSingleObject(info.hProcess, INFINITE);
            GetExitCodeProcess(info.hProcess, &mut code);
            CloseHandle(info.hProcess);
        }
        if code == 0 { Ok(()) } else { Err(format!("The Task Scheduler refused the change (schtasks exited with {code}).")) }
    }
}

#[cfg(target_os = "macos")]
mod os {
    use std::path::{Path, PathBuf};

    use super::HIDDEN_FLAG;

    /// A LaunchAgent launchd loads at the next sign-in. It is not loaded now: `RunAtLoad` would start a second app.
    pub fn login(on: bool, exe: &Path) -> Result<(), String> {
        let label = if crate::datadir::DEV { "rocks.m4.code.dev" } else { "rocks.m4.code" };
        let home = crate::platform::home_dir().ok_or("Could not find the home folder.")?;
        let path: PathBuf = home.join("Library/LaunchAgents").join(format!("{label}.plist"));
        if !on {
            return match std::fs::remove_file(&path) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
                _ => Ok(()),
            };
        }
        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{label}</string>
  <key>ProgramArguments</key><array><string>{exe}</string><string>{HIDDEN_FLAG}</string></array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
"#,
            exe = exe.to_string_lossy().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;"),
        );
        crate::datadir::write_atomic(&path, &plist).map_err(|e| e.to_string())
    }

    /// Before sign-in the login keychain is still locked, and the agents' own sign-ins live in it, so a host started
    /// then could run no session.
    pub fn boot(on: bool, _exe: &Path) -> Result<(), String> {
        if on {
            return Err("macOS keeps the agents' sign-ins locked until you sign in, so m4code cannot start before that.".into());
        }
        Ok(())
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod os {
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use super::{HIDDEN_FLAG, exec_quote};

    const SLUG: &str = if crate::datadir::DEV { "m4code-dev" } else { "m4code" };

    fn config_dir() -> Result<PathBuf, String> {
        directories::BaseDirs::new().map(|dirs| dirs.config_dir().to_path_buf()).ok_or_else(|| "Could not find the config folder.".into())
    }

    fn remove(path: &Path) -> Result<(), String> {
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        }
    }

    fn run(program: &str, args: &[&str]) -> Result<(), String> {
        let out = Command::new(program).args(args).output().map_err(|e| format!("{program}: {e}"))?;
        if out.status.success() {
            Ok(())
        } else {
            Err(format!("{program} {}: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim()))
        }
    }

    /// An XDG autostart entry, which every desktop that follows the spec starts at sign-in.
    pub fn login(on: bool, exe: &Path) -> Result<(), String> {
        let path = config_dir()?.join("autostart").join(format!("{SLUG}.desktop"));
        if !on {
            return remove(&path);
        }
        let entry = format!(
            "[Desktop Entry]\nType=Application\nName={name}\nExec={exe} {HIDDEN_FLAG}\nIcon=m4code\nX-GNOME-Autostart-enabled=true\n",
            name = super::NAME,
            exe = exec_quote(exe)?,
        );
        crate::datadir::write_atomic(&path, &entry).map_err(|e| e.to_string())
    }

    /// A systemd user service, with lingering on so the user's manager starts it at boot instead of at sign-in.
    /// Lingering stays on when this is turned off: other services may rely on it.
    pub fn boot(on: bool, exe: &Path) -> Result<(), String> {
        let unit = format!("{SLUG}-host.service");
        let path = config_dir()?.join("systemd/user").join(&unit);
        if !on {
            if path.exists() {
                let _ = run("systemctl", &["--user", "disable", &unit]);
            }
            remove(&path)?;
            return run("systemctl", &["--user", "daemon-reload"]);
        }
        let service = format!(
            "[Unit]\nDescription={name} host\n\n[Service]\nExecStart={exe} --host\n\n[Install]\nWantedBy=default.target\n",
            name = super::NAME,
            exe = exec_quote(exe)?,
        );
        crate::datadir::write_atomic(&path, &service).map_err(|e| e.to_string())?;
        run("systemctl", &["--user", "daemon-reload"])?;
        run("systemctl", &["--user", "enable", &unit])?;
        run("loginctl", &["enable-linger"])
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    #[test]
    fn the_two_switches_are_named_by_their_settings_keys() {
        assert_eq!(Start::from_setting("start_on_login"), Some(Start::Login));
        assert_eq!(Start::from_setting("start_before_login"), Some(Start::Boot));
        assert_eq!(Start::from_setting("close_to_tray"), None);
    }

    #[test]
    fn the_boot_task_escapes_the_user_and_path() {
        let xml = boot_task_xml("R&D\\ana", Path::new(r"C:\Apps <x>\m4code.exe"));
        assert!(xml.contains("<UserId>R&amp;D\\ana</UserId>"));
        assert!(xml.contains(r"<Command>C:\Apps &lt;x&gt;\m4code.exe</Command><Arguments>--host</Arguments>"));
        assert!(xml.contains("<LogonType>S4U</LogonType>"));
    }

    #[test]
    fn exec_paths_are_quoted_and_ones_with_specials_refused() {
        assert_eq!(exec_quote(Path::new("/opt/m4 code/m4code")).unwrap(), "\"/opt/m4 code/m4code\"");
        assert!(exec_quote(Path::new("/opt/$HOME/m4code")).is_err());
        assert!(exec_quote(Path::new("/opt/100%/m4code")).is_err());
    }
}
