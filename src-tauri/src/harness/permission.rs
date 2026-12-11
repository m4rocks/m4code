//! The three permission modes every harness shares, and how each adapter runs them.

use serde::{Deserialize, Serialize};

use super::Harness;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
pub enum Permission {
    #[serde(rename = "read-only", alias = "plan", alias = "ask", alias = "manual", alias = "dontAsk")]
    ReadOnly,
    #[serde(rename = "auto", alias = "acceptEdits")]
    Auto,
    #[serde(rename = "full-access", alias = "bypassPermissions")]
    FullAccess,
}

/// How an adapter runs one permission mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// The agent's own mode with this id.
    Native(&'static str),
    /// The agent's ordinary prompting mode with this id, with the host answering yes to every prompt while the user
    /// has picked this permission. For an agent with no mode that skips its prompts.
    HostApproved(&'static str),
    /// The harness cannot run this permission; the sentence says why.
    Unavailable(&'static str),
}

/// An adapter's table of the three permissions, keyed by name rather than by position.
#[derive(Clone, Copy, Debug)]
pub struct Modes {
    pub read_only: Mode,
    pub auto: Mode,
    pub full_access: Mode,
    /// Older or neighbouring native ids that sessions may still report, and the permission each stands for.
    pub aliases: &'static [(&'static str, Permission)],
}

impl Permission {
    pub const ALL: [Self; 3] = [Self::ReadOnly, Self::Auto, Self::FullAccess];

    pub fn label(self) -> &'static str {
        match self {
            Self::ReadOnly => "Read-only",
            Self::Auto => "Auto",
            Self::FullAccess => "Full Access",
        }
    }

    pub fn mode(self, harness: Harness) -> Mode {
        let modes = &harness.adapter().modes;
        match self {
            Self::ReadOnly => modes.read_only,
            Self::Auto => modes.auto,
            Self::FullAccess => modes.full_access,
        }
    }

    /// The agent mode a session runs in for this permission.
    pub fn native(self, harness: Harness) -> Option<&'static str> {
        match self.mode(harness) {
            Mode::Native(id) | Mode::HostApproved(id) => Some(id),
            Mode::Unavailable(_) => None,
        }
    }

    pub fn host_approved(self, harness: Harness) -> bool {
        matches!(self.mode(harness), Mode::HostApproved(_))
    }

    /// The permission a native mode id stands for. A mode the host has to approve for is only the fallback, so an id
    /// shared with a native mode (OpenCode's `build`) reads as the native one.
    pub fn of(harness: Harness, id: &str) -> Option<Self> {
        if matches!(id, "read_only" | "readOnly") {
            return Some(Self::ReadOnly);
        }
        harness.adapter().modes.aliases.iter().find(|(native, _)| *native == id).map(|(_, mode)| *mode)
            .or_else(|| Self::ALL.into_iter().find(|p| matches!(p.mode(harness), Mode::Native(n) if n == id)))
            .or_else(|| Self::ALL.into_iter().find(|p| p.native(harness) == Some(id)))
    }

    /// The native mode id to switch to, or why the harness cannot run this permission. `modes` is what the agent
    /// last reported; until it has, every mode the adapter maps counts.
    pub fn available(self, harness: Harness, modes: &[(String, String)]) -> Result<&'static str, String> {
        match self.mode(harness) {
            Mode::Unavailable(why) => Err(why.into()),
            Mode::Native(id) | Mode::HostApproved(id) => {
                if modes.is_empty() || modes.iter().any(|(mode, _)| mode == id) {
                    Ok(id)
                } else {
                    Err(format!("{} no longer reports its {id} mode.", harness.name()))
                }
            }
        }
    }
}

/// The permissions `harness` can run now.
pub fn offered(harness: Harness, modes: &[(String, String)]) -> Vec<Permission> {
    Permission::ALL.into_iter().filter(|p| p.available(harness, modes).is_ok()).collect()
}

/// The permissions `harness` cannot run now, each with the sentence the UI shows.
pub fn refused(harness: Harness, modes: &[(String, String)]) -> Vec<(Permission, String)> {
    Permission::ALL.into_iter().filter_map(|p| p.available(harness, modes).err().map(|why| (p, why))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn modes(ids: &[&str]) -> Vec<(String, String)> {
        ids.iter().map(|id| (id.to_string(), id.to_string())).collect()
    }

    #[test]
    fn every_harness_maps_each_permission_or_says_why_not() {
        for harness in Harness::registered() {
            for permission in Permission::ALL {
                match permission.mode(harness) {
                    Mode::Native(id) | Mode::HostApproved(id) => assert!(!id.is_empty(), "{harness:?} {permission:?}"),
                    Mode::Unavailable(why) => assert!(!why.trim().is_empty(), "{harness:?} {permission:?}"),
                }
            }
            // Only Full Access may lean on the host, and two permissions never share a native mode unless the host
            // tells them apart.
            for permission in [Permission::ReadOnly, Permission::Auto] {
                assert!(!permission.host_approved(harness), "{harness:?} {permission:?}");
            }
        }
    }

    #[test]
    fn each_harness_runs_the_three_permissions_in_these_modes() {
        let table = |h: Harness| Permission::ALL.map(|p| p.mode(h));
        use Mode::*;
        assert_eq!(table(Harness::Claude), [Native("plan"), Native("auto"), Native("bypassPermissions")]);
        assert_eq!(table(Harness::Codex), [Native("read-only"), Native("agent"), Native("agent-full-access")]);
        assert_eq!(table(Harness::Antigravity), [Native("plan"), Native("auto"), HostApproved("default")]);
        assert_eq!(table(Harness::OpenCode), [Native("plan"), Native("build"), HostApproved("build")]);
    }

    #[test]
    fn only_native_auto_modes_enable_auto() {
        let claude = modes(&["default", "acceptEdits", "auto", "plan", "dontAsk", "bypassPermissions"]);
        assert_eq!(offered(Harness::Claude, &claude), Permission::ALL);
        let without_auto = modes(&["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"]);
        assert_eq!(offered(Harness::Claude, &without_auto), [Permission::ReadOnly, Permission::FullAccess]);
        assert_eq!(refused(Harness::Claude, &without_auto), [(Permission::Auto, "Claude Code no longer reports its auto mode.".to_string())]);
        assert_eq!(offered(Harness::OpenCode, &modes(&["build", "plan"])), Permission::ALL);
        assert_eq!(offered(Harness::Antigravity, &modes(&["default", "accept-edits", "auto", "plan"])), Permission::ALL);
        assert_eq!(offered(Harness::Codex, &[]), Permission::ALL, "every mapped mode counts until the agent reports");
    }

    #[test]
    fn a_mode_id_reads_as_one_permission() {
        assert_eq!(Permission::of(Harness::Antigravity, "default"), Some(Permission::FullAccess));
        assert_eq!(Permission::of(Harness::Antigravity, "accept-edits"), Some(Permission::Auto));
        assert_eq!(Permission::of(Harness::OpenCode, "build"), Some(Permission::Auto), "the host-approved twin is the fallback");
        assert_eq!(Permission::of(Harness::Codex, "workspace-write"), Some(Permission::Auto));
        assert_eq!(Permission::of(Harness::Claude, "default"), Some(Permission::Auto));
        assert_eq!(Permission::of(Harness::Claude, "custom"), None);
    }

    #[test]
    fn previous_saved_permissions_still_load() {
        let load = |s: &str| serde_json::from_str::<Permission>(&format!("\"{s}\"")).unwrap();
        assert_eq!(load("manual"), Permission::ReadOnly);
        assert_eq!(load("dontAsk"), Permission::ReadOnly);
        assert_eq!(load("acceptEdits"), Permission::Auto);
        assert_eq!(load("plan"), Permission::ReadOnly);
        assert_eq!(load("bypassPermissions"), Permission::FullAccess);
        for p in Permission::ALL {
            assert_eq!(serde_json::from_str::<Permission>(&serde_json::to_string(&p).unwrap()).unwrap(), p);
        }
    }
}
