//! Register the tray app at sign-in, separately for dev and release builds.

#[cfg(any(all(unix, not(target_os = "macos")), test))]
use std::path::Path;
use std::path::PathBuf;

/// The flag the sign-in entry starts the app with: no window, only the tray.
pub const HIDDEN_FLAG: &str = "--hidden";

#[cfg(not(target_os = "macos"))]
const NAME: &str = if crate::datadir::DEV { "m4code Dev" } else { "m4code" };

pub fn set(on: bool) -> Result<(), String> {
    let exe = exe().map_err(|e| format!("Could not find m4code's own program: {e}"))?;
    os::login(on, &exe)
}

/// What to register: the AppImage itself rather than the copy it mounted, which is gone after the next boot.
fn exe() -> std::io::Result<PathBuf> {
    #[cfg(all(unix, not(target_os = "macos")))]
    if let Some(image) = std::env::var_os("APPIMAGE") {
        return Ok(PathBuf::from(image));
    }
    crate::platform::own_exe()
}

/// Quote the program path for the desktop entry, refusing special characters.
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

    use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, REG_SZ, RegDeleteKeyValueW, RegSetKeyValueW};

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
}

#[cfg(all(unix, not(target_os = "macos")))]
mod os {
    use std::path::{Path, PathBuf};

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
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    #[test]
    fn exec_paths_are_quoted_and_ones_with_specials_refused() {
        assert_eq!(exec_quote(Path::new("/opt/m4 code/m4code")).unwrap(), "\"/opt/m4 code/m4code\"");
        assert!(exec_quote(Path::new("/opt/$HOME/m4code")).is_err());
        assert!(exec_quote(Path::new("/opt/100%/m4code")).is_err());
    }
}
