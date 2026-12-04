//! Platform-independent host identifiers, session keys, host paths, and Git remote normalization.

use serde::{Deserialize, Serialize};

/// Stable identifier for a host machine (UUID created once and stored in its data folder).
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct HostId(pub String);

impl HostId {
    pub const LOCAL: &'static str = "local";

    pub fn local() -> Self {
        Self(Self::LOCAL.into())
    }

    pub fn is_local(&self) -> bool {
        self.0 == Self::LOCAL
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl From<&str> for HostId {
    fn from(s: &str) -> Self {
        Self(s.to_string())
    }
}

impl From<String> for HostId {
    fn from(s: String) -> Self {
        Self(s)
    }
}

impl std::fmt::Display for HostId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Identifies a session across multiple connected hosts.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct SessionKey {
    pub host: HostId,
    pub id: String,
}

impl SessionKey {
    pub fn new(host: impl Into<HostId>, id: impl Into<String>) -> Self {
        Self { host: host.into(), id: id.into() }
    }

    pub fn local(id: impl Into<String>) -> Self {
        Self { host: HostId::local(), id: id.into() }
    }
}

/// Path separator convention on a host machine.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PathStyle {
    #[default]
    Posix,
    Windows,
}

impl PathStyle {
    pub fn current() -> Self {
        if cfg!(windows) { Self::Windows } else { Self::Posix }
    }

    pub fn sep(self) -> char {
        match self {
            Self::Posix => '/',
            Self::Windows => '\\',
        }
    }
}

/// A path string as formatted by its owning host. Clients never parse it with `std::path::Path` because wasm and
/// cross-OS clients may have different separator rules.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct HostPath(pub String);

impl HostPath {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    fn trim_trailing_seps(&self, style: PathStyle) -> &str {
        match style {
            PathStyle::Posix => {
                let trimmed = self.0.trim_end_matches('/');
                if trimmed.is_empty() && !self.0.is_empty() { "/" } else { trimmed }
            }
            PathStyle::Windows => {
                let trimmed = self.0.trim_end_matches(['\\', '/']);
                if trimmed.len() == 2 && trimmed.ends_with(':') {
                    &self.0[..self.0.len().min(3)]
                } else {
                    trimmed
                }
            }
        }
    }

    pub fn file_name(&self, style: PathStyle) -> Option<&str> {
        let trimmed = self.trim_trailing_seps(style);
        if trimmed.is_empty() || trimmed == "/" {
            return None;
        }
        let name = match style {
            PathStyle::Posix => trimmed.rsplit('/').next(),
            PathStyle::Windows => trimmed.rsplit(['\\', '/']).next(),
        }?;
        if name.is_empty() || (style == PathStyle::Windows && name.ends_with(':')) {
            None
        } else {
            Some(name)
        }
    }

    pub fn parent(&self, style: PathStyle) -> Option<Self> {
        let trimmed = self.trim_trailing_seps(style);
        let idx = match style {
            PathStyle::Posix => trimmed.rfind('/'),
            PathStyle::Windows => trimmed.rfind(['\\', '/']),
        }?;
        if idx == 0 && style == PathStyle::Posix {
            return (trimmed != "/").then(|| Self("/".into()));
        }
        let prefix = &trimmed[..idx];
        if style == PathStyle::Windows && prefix.len() == 2 && prefix.ends_with(':') {
            return Some(Self(format!("{prefix}\\")));
        }
        (!prefix.is_empty()).then(|| Self(prefix.to_string()))
    }

    pub fn join(&self, style: PathStyle, segment: &str) -> Self {
        let segment = segment.trim_start_matches(['/', '\\']);
        if self.0.is_empty() {
            return Self(segment.to_string());
        }
        let base = self.trim_trailing_seps(style);
        let sep = style.sep();
        if base.ends_with(sep) || (style == PathStyle::Windows && base.ends_with('/')) {
            Self(format!("{base}{segment}"))
        } else {
            Self(format!("{base}{sep}{segment}"))
        }
    }
}

impl From<&str> for HostPath {
    fn from(s: &str) -> Self {
        Self(s.to_string())
    }
}

impl From<String> for HostPath {
    fn from(s: String) -> Self {
        Self(s)
    }
}

impl std::fmt::Display for HostPath {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Normalizes a Git remote URL into `host/owner/repo` so identical repositories on different machines merge into one
/// project in the sidebar.
///
/// Examples:
/// - `git@github.com:m4rocks/m4code.git` -> `Some("github.com/m4rocks/m4code")`
/// - `https://GitHub.com/m4rocks/m4code.git` -> `Some("github.com/m4rocks/m4code")`
/// - `ssh://git@github.com:22/m4rocks/m4code/` -> `Some("github.com/m4rocks/m4code")`
pub fn normalize_remote(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }

    let (host_part, path_part) = if let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .or_else(|| trimmed.strip_prefix("ssh://"))
        .or_else(|| trimmed.strip_prefix("git://"))
    {
        let without_user = rest.rsplit_once('@').map_or(rest, |(_, after)| after);
        let (host_port, path) = without_user.split_once('/')?;
        let host = host_port.split_once(':').map_or(host_port, |(h, _)| h);
        (host, path)
    } else if let Some((left, path)) = trimmed.split_once(':') {
        // SCP-like syntax: `git@github.com:owner/repo.git` (ignore Windows drive paths like `C:\repo`).
        if left.len() == 1 || left.contains('/') || left.contains('\\') {
            return None;
        }
        let host = left.rsplit_once('@').map_or(left, |(_, after)| after);
        (host, path)
    } else {
        return None;
    };

    let host = host_part.trim().to_ascii_lowercase();
    let path = path_part.trim().trim_start_matches('/').trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path).trim_end_matches('/');
    if host.is_empty() || path.is_empty() {
        return None;
    }
    Some(format!("{host}/{path}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_path_handles_posix_and_windows_on_any_platform() {
        let p = HostPath::from("/Users/m4/dev/m4code/");
        assert_eq!(p.file_name(PathStyle::Posix), Some("m4code"));
        assert_eq!(p.parent(PathStyle::Posix), Some(HostPath::from("/Users/m4/dev")));
        assert_eq!(p.join(PathStyle::Posix, "Cargo.toml"), HostPath::from("/Users/m4/dev/m4code/Cargo.toml"));

        let w = HostPath::from(r"C:\Users\m4\m4code\");
        assert_eq!(w.file_name(PathStyle::Windows), Some("m4code"));
        assert_eq!(w.parent(PathStyle::Windows), Some(HostPath::from(r"C:\Users\m4")));
        assert_eq!(w.join(PathStyle::Windows, "Cargo.toml"), HostPath::from(r"C:\Users\m4\m4code\Cargo.toml"));

        let root_w = HostPath::from(r"C:\repo");
        assert_eq!(root_w.parent(PathStyle::Windows), Some(HostPath::from(r"C:\")));
        assert_eq!(HostPath::from(r"C:\").file_name(PathStyle::Windows), None);
    }

    #[test]
    fn normalize_remote_merges_ssh_https_and_git_urls() {
        let cases = [
            ("git@github.com:m4rocks/m4code.git", Some("github.com/m4rocks/m4code")),
            ("https://github.com/m4rocks/m4code.git", Some("github.com/m4rocks/m4code")),
            ("https://GitHub.com/m4rocks/m4code/", Some("github.com/m4rocks/m4code")),
            ("ssh://git@github.com:22/m4rocks/m4code.git", Some("github.com/m4rocks/m4code")),
            ("git://github.com/m4rocks/m4code", Some("github.com/m4rocks/m4code")),
            ("https://user:pass@gitlab.com/org/sub/repo.git", Some("gitlab.com/org/sub/repo")),
            ("/local/path/repo", None),
            (r"C:\Users\m4\repo", None),
            ("", None),
        ];
        for (input, expected) in cases {
            assert_eq!(normalize_remote(input).as_deref(), expected, "input: {input}");
        }
    }
}
