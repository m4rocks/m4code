//! Branch listing, switching, creation, and git CLI helpers.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub(super) fn has_origin(cwd: &Path) -> bool {
    git(cwd, &["remote", "get-url", "origin"], None).is_ok()
}

/// A branch that a working tree has checked out.
#[derive(Debug, PartialEq)]
pub struct Held {
    pub branch: String,
    pub tree: String,
    pub folder: PathBuf,
}

#[derive(Debug, Default)]
pub struct BranchList {
    pub names: Vec<String>,
    pub current: Option<String>,
    pub elsewhere: Vec<Held>,
    pub local: Vec<String>,
    pub default: Option<String>,
    pub worktree_paths: Vec<PathBuf>,
}

pub fn branches(cwd: &Path) -> Result<BranchList, String> {
    let refs = git(cwd, &["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads", "refs/remotes/origin"], None)?;
    let current = Some(git(cwd, &["branch", "--show-current"], None)?.trim().to_string()).filter(|s| !s.is_empty());
    let worktrees = git(cwd, &["worktree", "list", "--porcelain", "-z"], None)?;
    let worktree_paths = worktrees.split('\0').filter_map(|line| line.strip_prefix("worktree ")).map(PathBuf::from).collect();
    let elsewhere = checked_out(&worktrees).into_iter().filter(|h| current.as_ref() != Some(&h.branch)).collect();
    let local = refs.lines().filter_map(|r| r.strip_prefix("refs/heads/")).map(str::to_string).collect();
    let default = git(cwd, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], None).ok().map(|s| s.trim().trim_start_matches("origin/").to_string());
    let mut seen = std::collections::HashSet::new();
    let names = refs
        .lines()
        .filter_map(|r| r.strip_prefix("refs/heads/").or_else(|| r.strip_prefix("refs/remotes/origin/")))
        .filter(|n| *n != "HEAD" && seen.insert(n.to_string()))
        .map(str::to_string)
        .collect();
    Ok(BranchList { names, current, elsewhere, local, default, worktree_paths })
}

fn checked_out(porcelain: &str) -> Vec<Held> {
    let mut found = vec![];
    for (i, block) in porcelain.split("\0\0").enumerate() {
        let path = block.split('\0').find_map(|l| l.strip_prefix("worktree "));
        let branch = block.split('\0').find_map(|l| l.strip_prefix("branch refs/heads/"));
        if let (Some(path), Some(branch)) = (path, branch) {
            let name = if i == 0 { "main checkout".to_string() } else { path.rsplit(['/', '\\']).next().unwrap_or(path).to_string() };
            found.push(Held { branch: branch.to_string(), tree: name, folder: PathBuf::from(path) });
        }
    }
    found
}

/// Validates a branch name against git ref rules and rejects leading dashes so names cannot act as CLI flags.
pub fn check_branch_name(name: &str) -> Result<(), String> {
    let forbidden = |c: char| c.is_whitespace() || c.is_control() || "~^:?*[\\".contains(c);
    let unusable_part = |part: &str| part.starts_with('.') || part.ends_with('.') || part.ends_with(".lock");
    let bad = name.is_empty()
        || name.starts_with('-')
        || matches!(name, "@" | "HEAD")
        || name.contains("..")
        || name.contains("@{")
        || name.contains(forbidden)
        || name.split('/').any(|part| part.is_empty() || unusable_part(part));
    if bad {
        return Err(format!("“{name}” is not a valid branch name."));
    }
    Ok(())
}

pub fn switch_branch(cwd: &Path, name: &str) -> Result<String, String> {
    check_branch_name(name)?;
    git(cwd, &["switch", "--", name], None)?;
    Ok(format!("Switched to {name}"))
}

pub fn create_branch(cwd: &Path, name: &str) -> Result<String, String> {
    check_branch_name(name)?;
    if !has_origin(cwd) {
        git(cwd, &["switch", "-c", name], None)?;
        return Ok(format!("Created {name}"));
    }
    git(cwd, &["fetch", "origin"], None)?;
    let base = origin_default_branch(cwd)?;
    git(cwd, &["switch", "--no-track", "-c", name, &base], None)?;
    Ok(format!("Created {name} from {base}"))
}

pub(super) fn origin_default_branch(cwd: &Path) -> Result<String, String> {
    if let Ok(r) = git(cwd, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], None) {
        return Ok(r.trim().to_string());
    }
    let out = git(cwd, &["ls-remote", "--symref", "origin", "HEAD"], None)?;
    out.lines()
        .find_map(|l| l.strip_prefix("ref: refs/heads/")?.split_once('\t').map(|(b, _)| format!("origin/{b}")))
        .ok_or_else(|| "could not find origin's default branch".into())
}

pub(super) fn git(cwd: &Path, args: &[&str], stdin: Option<&str>) -> Result<String, String> {
    git_with(cwd, args, stdin, &[])
}

pub(super) fn git_with(cwd: &Path, args: &[&str], stdin: Option<&str>, env: &[(&str, &std::ffi::OsStr)]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.envs(env.iter().copied());
    cmd.args(args).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    crate::platform::no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("could not run git: {e}"))?;
    if let (Some(mut pipe), Some(text)) = (child.stdin.take(), stdin) {
        let _ = pipe.write_all(text.as_bytes());
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        let err = String::from_utf8_lossy(&out.stderr);
        let out = String::from_utf8_lossy(&out.stdout);
        Err(format!("git {} failed: {}", args[0], if err.trim().is_empty() { out } else { err }.trim()))
    }
}

pub fn prune_worktrees(main_checkout: &Path) -> Result<(), String> {
    git(main_checkout, &["worktree", "prune"], None).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branch_name_rules_match_git_and_reject_options() {
        let names = [
            "main", "feat/x.y_z-1", "release/1.0", "a@b", "é", "A-1", "", "-x", "--orphan=x", "a b", "a\tb", "a..b",
            "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b", "a/", "a.", ".a", "a//b", "a/.b", "x.lock", "a.lock/b",
            "a@", "HEAD",
        ];
        let tmp = tempfile::tempdir().unwrap();
        for name in names {
            let git_says = git(tmp.path(), &["check-ref-format", "--branch", name], None).is_ok();
            assert_eq!(check_branch_name(name).is_ok(), git_says, "{name}");
        }
    }
}
