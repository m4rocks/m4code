//! Per-turn snapshots under `refs/m4code/<session>/` using a temporary index so the user's index and HEAD stay untouched.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use super::commit::git_with;

/// Snapshots kept per session, newest first.
const KEPT: usize = 100;

fn prefix(session: &str) -> String {
    format!("refs/m4code/{}", crate::datadir::safe_file_stem(session))
}

/// Save the working tree of the repository at `cwd` as a snapshot of `session`, returning the commit id.
pub fn take(cwd: &Path, session: &str) -> Result<String, String> {
    let root = root(cwd)?;
    let cwd = root.as_path();
    let index = TempIndex::new();
    let env: &[(&str, &OsStr)] = &[
        ("GIT_INDEX_FILE", index.path()),
        ("GIT_AUTHOR_NAME", OsStr::new("m4code")),
        ("GIT_AUTHOR_EMAIL", OsStr::new("m4code@localhost")),
        ("GIT_COMMITTER_NAME", OsStr::new("m4code")),
        ("GIT_COMMITTER_EMAIL", OsStr::new("m4code@localhost")),
    ];
    let run = |args: &[&str]| git_with(cwd, args, None, env);
    let head = run(&["rev-parse", "--verify", "-q", "HEAD"]).ok().map(|h| h.trim().to_string());
    if let Some(head) = &head {
        run(&["read-tree", head])?;
    }
    run(&["add", "-A", "."])?;
    let tree = run(&["write-tree"])?.trim().to_string();
    let mut args = vec!["commit-tree", &tree, "-m", "m4code snapshot"];
    if let Some(head) = &head {
        args.extend(["-p", head]);
    }
    let commit = run(&args)?.trim().to_string();
    let name = format!("{}/{}", prefix(session), now_millis());
    run(&["update-ref", &name, &commit])?;
    forget_old(cwd, session);
    Ok(commit)
}

fn forget_old(root: &Path, session: &str) {
    let Ok(refs) = git_with(root, &["for-each-ref", "--sort=-refname", "--format=%(refname)", &prefix(session)], None, &[]) else { return };
    for name in refs.lines().skip(KEPT) {
        let _ = git_with(root, &["update-ref", "-d", name], None, &[]);
    }
}

/// Delete every snapshot of `session`, as it is deleted. Older versions kept each one under a name of its own,
/// `<session>-<turn>`.
pub fn forget(cwd: &Path, session: &str) {
    let Ok(root) = root(cwd) else { return };
    let prefix = prefix(session);
    let Ok(refs) = git_with(&root, &["for-each-ref", "--format=delete %(refname)", &prefix, &format!("{prefix}-*/*")], None, &[]) else { return };
    if !refs.trim().is_empty() {
        let _ = git_with(&root, &["update-ref", "--stdin"], Some(&refs), &[]);
    }
}

struct TempIndex(PathBuf);

impl TempIndex {
    fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Self(std::env::temp_dir().join(format!("m4code-index-{}-{n}", std::process::id())))
    }

    fn path(&self) -> &OsStr {
        self.0.as_os_str()
    }
}

impl Drop for TempIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let _ = std::fs::remove_file(self.0.with_extension("lock"));
    }
}

fn now_millis() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis())
}

fn root(cwd: &Path) -> Result<PathBuf, String> {
    Ok(PathBuf::from(git_with(cwd, &["rev-parse", "--show-toplevel"], None, &[])?.trim()))
}

pub fn capture(cwd: &Path, snapshot: &str) -> Result<String, String> {
    let root = root(cwd)?;
    let index = TempIndex::new();
    let env: &[(&str, &OsStr)] = &[("GIT_INDEX_FILE", index.path())];
    let root = root.as_path();
    git_with(root, &["read-tree", snapshot], None, env)?;
    git_with(root, &["add", "-A", "--intent-to-add", "."], None, env)?;
    git_with(root, &["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "--binary", "-U3", snapshot], None, env)
}

#[derive(Debug, PartialEq)]
struct FilePatch {
    old: Option<PathBuf>,
    new: Option<PathBuf>,
    text: String,
}

impl FilePatch {
    fn path(&self) -> &Path {
        self.new.as_deref().or(self.old.as_deref()).expect("parse_file_patches keeps only patches with a path")
    }
}

fn header_path(text: &str, prefix: char) -> Option<(String, &str)> {
    let Some(quoted) = text.strip_prefix('"') else {
        let path = text.strip_prefix(prefix)?.strip_prefix('/')?;
        return Some((path.to_string(), ""));
    };
    let bytes = quoted.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    loop {
        match *bytes.get(i)? {
            b'"' => break,
            b'\\' => {
                let e = *bytes.get(i + 1)?;
                i += 2;
                match e {
                    b'n' => out.push(b'\n'),
                    b't' => out.push(b'\t'),
                    b'r' => out.push(b'\r'),
                    b'a' => out.push(7),
                    b'b' => out.push(8),
                    b'f' => out.push(12),
                    b'v' => out.push(11),
                    b'0'..=b'3' => {
                        let (d2, d3) = (*bytes.get(i)?, *bytes.get(i + 1)?);
                        if !(b'0'..=b'7').contains(&d2) || !(b'0'..=b'7').contains(&d3) {
                            return None;
                        }
                        i += 2;
                        out.push(((e - b'0') << 6) | ((d2 - b'0') << 3) | (d3 - b'0'));
                    }
                    other => out.push(other),
                }
            }
            other => {
                out.push(other);
                i += 1;
            }
        }
    }
    let path = String::from_utf8(out).ok()?;
    let path = path.strip_prefix(prefix)?.strip_prefix('/')?.to_string();
    Some((path, &quoted[i + 1..]))
}

fn side_path(value: &str, prefix: char) -> Option<Option<PathBuf>> {
    let value = value.trim_end_matches('\t');
    if value == "/dev/null" {
        return Some(None);
    }
    header_path(value, prefix).map(|(path, _)| Some(PathBuf::from(path)))
}

fn parse_file_patches(patch: &str) -> Result<Vec<FilePatch>, String> {
    let mut out: Vec<FilePatch> = Vec::new();
    let mut in_header = false;
    // Not `lines`, which drops the carriage returns a CRLF file's patch needs to apply.
    for line in patch.split_inclusive('\n').map(|line| line.strip_suffix('\n').unwrap_or(line)) {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            in_header = true;
            let (old, new) = if rest.starts_with('"') {
                match header_path(rest, 'a') {
                    Some((old, after)) => (Some(old), header_path(after.trim_start(), 'b').map(|(new, _)| new)),
                    None => (None, None),
                }
            } else {
                // Without renames both halves name the same path, which may itself hold " b/".
                let same = rest.starts_with("a/").then(|| rest.len().saturating_sub(5) / 2 + 2).and_then(|end| Some((rest.get(2..end)?, rest.get(end..)?.strip_prefix(" b/")?)))
                    .filter(|(old, new)| old == new);
                match same.or_else(|| rest.strip_prefix("a/")?.rsplit_once(" b/")) {
                    Some((old, new)) => (Some(old.to_string()), Some(new.to_string())),
                    None => (None, None),
                }
            };
            out.push(FilePatch { old: old.map(PathBuf::from), new: new.map(PathBuf::from), text: String::new() });
        } else if in_header && let Some(file) = out.last_mut() {
            if line.starts_with("@@") {
                in_header = false;
            } else if let Some(value) = line.strip_prefix("--- ") {
                file.old = side_path(value, 'a').ok_or_else(|| format!("Cannot read the path in `{line}`."))?;
            } else if let Some(value) = line.strip_prefix("+++ ") {
                file.new = side_path(value, 'b').ok_or_else(|| format!("Cannot read the path in `{line}`."))?;
            }
        }
        if let Some(file) = out.last_mut() {
            file.text.push_str(line);
            file.text.push('\n');
        }
    }
    if let Some(file) = out.iter().find(|f| f.old.is_none() && f.new.is_none()) {
        return Err(format!("Cannot tell which file this part of the checkpoint changes: {}", file.text.lines().next().unwrap_or_default()));
    }
    Ok(out)
}

fn restore_file_from_snapshot(root: &Path, before: &str, path: &Path) -> Result<(), String> {
    let git_path = path.to_string_lossy().replace('\\', "/");
    let spec = format!("{before}:{git_path}");
    if git_with(root, &["cat-file", "-e", &spec], None, &[]).is_ok() {
        let index = TempIndex::new();
        let env: &[(&str, &OsStr)] = &[("GIT_INDEX_FILE", index.path())];
        git_with(root, &["read-tree", before], None, env)?;
        git_with(root, &["checkout-index", "-f", "--", &git_path], None, env)?;
    } else {
        let full = root.join(path);
        if full.exists() {
            std::fs::remove_file(&full).map_err(|error| error.to_string())?;
        }
        let mut parent = full.parent();
        while let Some(dir) = parent {
            if dir == root || std::fs::remove_dir(dir).is_err() {
                break;
            }
            parent = dir.parent();
        }
    }
    Ok(())
}

/// Restore files touched by a turn: reverse-apply cleanly where possible, falling back to snapshot checkout on conflicts.
pub fn restore(cwd: &Path, before: &str, patch: &str) -> Result<Vec<PathBuf>, String> {
    if patch.trim().is_empty() {
        return Ok(Vec::new());
    }
    let root = root(cwd)?;
    let root = root.as_path();
    let Err(apply_err) = git_with(root, &["apply", "--reverse", "--whitespace=nowarn", "-"], Some(patch), &[]) else {
        return Ok(Vec::new());
    };
    let rev = format!("{before}^{{commit}}");
    if git_with(root, &["cat-file", "-e", &rev], None, &[]).is_err() {
        return Err(apply_err);
    }
    let file_patches = parse_file_patches(patch)?;
    if file_patches.is_empty() {
        return Err(apply_err);
    }
    let mut fallback_files = Vec::new();
    for file in file_patches {
        if git_with(root, &["apply", "--reverse", "--whitespace=nowarn", "-"], Some(&file.text), &[]).is_ok() {
            continue;
        }
        restore_file_from_snapshot(root, before, file.path())?;
        fallback_files.push(file.path().to_path_buf());
    }
    Ok(fallback_files)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_patch_keeps_carriage_returns_and_reads_paths_that_look_like_two() {
        let patch = "diff --git a/foo b/bar.bin b/foo b/bar.bin\nBinary files differ\ndiff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\r\n+two\r\n";
        let files = parse_file_patches(patch).unwrap();
        assert_eq!(files[0].new.as_deref(), Some(Path::new("foo b/bar.bin")));
        assert_eq!(files.iter().map(|f| f.text.as_str()).collect::<String>(), patch);
    }


    #[test]
    fn snapshot_and_restore_leave_user_index_alone_and_revert_files() {
        let tmp = tempfile::tempdir().unwrap();
        let r = tmp.path();
        git_with(r, &["init", "-q", "-b", "main"], None, &[]).unwrap();
        std::fs::write(r.join("a.txt"), "one\n").unwrap();
        git_with(r, &["add", "a.txt"], None, &[]).unwrap();
        git_with(r, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], None, &[]).unwrap();
        let before = take(r, "s1").unwrap();
        std::fs::write(r.join("a.txt"), "two\n").unwrap();
        std::fs::write(r.join("new.txt"), "hi\n").unwrap();
        let patch = capture(r, &before).unwrap();
        restore(r, &before, &patch).unwrap();
        assert_eq!(std::fs::read_to_string(r.join("a.txt")).unwrap().trim(), "one");
        assert!(!r.join("new.txt").exists());
    }
}
