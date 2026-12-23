//! `git.*`: what changed in a folder, the diffs of it, commits, branches, pushes and pull requests.
//!
//! A diff carries the text each side of a file holds (`FileDiff.old` and `.new`), so a client can lay the two out
//! itself. Binary files, and files too large to send, carry neither. Paths are relative to the repository root, so a
//! session working in a subfolder and a client at the root name a file the same way.

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

use super::{Host, blocking, folder, not_found, parse};
use crate::git::{commit, detect, worktree};
use crate::github::cli;
use crate::protocol::{Checkpoint, ErrorCode, FileDiff, GitFile, GitStatus, RpcError};

/// Above this, one side of a file is left out of a diff: a client shows the file itself instead.
const MAX_TEXT: usize = 1 << 21;

/// The most of a change that goes to a model, in the commit message.
const MAX_PROMPT: usize = 40_000;

const SYSTEM: &str = "You write git commit messages. Reply with the commit message only: no preamble, no code \
fences, no quotes. First line: imperative summary, at most 72 characters. If the change warrants it, add a blank \
line and a few short lines of explanation. Match the style of the recent commits when they are shown.";

/// The GraphQL id of a repository, which `createPullRequest` takes.
const REPOSITORY_ID: &str = "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id}}";

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "git.status" => {
            let cwd = cwd_of(host, params)?;
            let state = blocking(move || status(&cwd)).await?;
            Ok(serde_json::to_value(state)?)
        }
        "git.diff" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P {
                cwd: String,
                path: Option<String>,
                #[serde(default)]
                staged: bool,
                #[serde(default)]
                review: bool,
            }
            let P { cwd, path, staged, review } = parse(params)?;
            let only = path.as_deref().map(|path| if review { review_path(path).map(str::to_owned) } else { relative(path) }).transpose()?;
            let cwd = folder(host, &cwd)?;
            let files = blocking(move || {
                let tree = root(&cwd)?;
                if review {
                    return review_diff(&tree, only.as_deref());
                }
                let range = if staged { Range::Staged } else { Range::Unstaged };
                diffs(&tree, range, only.as_deref())
            })
            .await?;
            Ok(serde_json::to_value(files)?)
        }
        "git.checkpointDiff" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P {
                thread_id: String,
                ordinal: u32,
            }
            let P { thread_id, ordinal } = parse(params)?;
            let thread = host.db.thread(&thread_id).ok_or_else(|| not_found("thread"))?;
            let cwd = folder(host, &thread.cwd)?;
            let (before, after) = checkpoint_span(&host.db.checkpoints(&thread_id), ordinal)
                .ok_or_else(|| not_found("checkpoint"))?;
            let files = blocking(move || {
                let tree = root(&cwd)?;
                match after {
                    Some(after) => diffs(&tree, Range::Between(&before, &after), None),
                    None => diffs(&tree, Range::Since(&before), None),
                }
            })
            .await?;
            Ok(serde_json::to_value(files)?)
        }
        // What restoring a checkpoint would touch: every file that differs from it now, whoever changed it.
        "git.checkpointFiles" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P {
                thread_id: String,
                ordinal: u32,
            }
            let P { thread_id, ordinal } = parse(params)?;
            let thread = host.db.thread(&thread_id).ok_or_else(|| not_found("thread"))?;
            let cwd = folder(host, &thread.cwd)?;
            let checkpoint = host.db.checkpoints(&thread_id).into_iter().find(|c| c.ordinal == ordinal).ok_or_else(|| not_found("checkpoint"))?;
            let files = blocking(move || diffs(&root(&cwd)?, Range::Since(&checkpoint.git_ref), None)).await?;
            Ok(serde_json::to_value(files.into_iter().map(|file| file.path).collect::<Vec<_>>())?)
        }
        "git.generateMessage" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                paths: Option<Vec<String>>,
            }
            let P { cwd, paths } = parse(params)?;
            let paths = relatives(paths)?;
            let cwd = folder(host, &cwd)?;
            Ok(Value::String(generate_message(host, cwd, paths).await?))
        }
        "git.commit" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                message: String,
                push: bool,
                /// Only these files, relative to the checkout; everything that changed without it.
                paths: Option<Vec<String>>,
                reviewed: Option<Vec<FileDiff>>,
            }
            let P { cwd, message, push, paths, reviewed } = parse(params)?;
            let paths = if let Some(reviewed) = &reviewed {
                check_review_paths(paths.as_deref(), reviewed)?;
                paths
            } else {
                relatives(paths)?
            };
            let message = if host.settings().disable_agent_attribution { without_agent_credits(&message) } else { message };
            let message = message.trim().to_string();
            if message.is_empty() {
                return Err(RpcError::new(ErrorCode::BadRequest, "Write a commit message first."));
            }
            let cwd = folder(host, &cwd)?;
            let tree = blocking(move || root(&cwd)).await?;
            let summary = tokio::task::spawn_blocking(move || {
                if let Some(reviewed) = &reviewed {
                    check_review(&tree, reviewed)?;
                }
                commit_changes(&tree, &message, push, paths.as_deref(), reviewed.is_some()).map_err(git_failed)
            }).await.map_err(|error| git_failed(error.to_string()))??;
            Ok(Value::String(summary))
        }
        // Puts one file of the checkout in a state a diff showed it in, which is how a review undoes a change and takes
        // the undo back. `None` on either side is no file there.
        "git.putFile" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                path: String,
                expected: Option<String>,
                text: Option<String>,
            }
            let P { cwd, path, expected, text } = parse(params)?;
            let path = relative(&path)?;
            let cwd = folder(host, &cwd)?;
            let tree = blocking(move || root(&cwd)).await?;
            let host = host.clone();
            tokio::task::spawn_blocking(move || put_file(&host, &tree.join(path), expected.as_deref(), text.as_deref()))
                .await??;
            Ok(Value::Null)
        }
        "git.push" => {
            let cwd = cwd_of(host, params)?;
            let summary = blocking(move || push_branch(&root(&cwd)?)).await?;
            Ok(Value::String(summary))
        }
        "git.pull" => {
            let cwd = cwd_of(host, params)?;
            let summary = blocking(move || pull_branch(&root(&cwd)?)).await?;
            Ok(Value::String(summary))
        }
        "git.createPr" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P {
                cwd: String,
                title: String,
                body: String,
                #[serde(default)]
                draft: bool,
                thread_id: Option<String>,
            }
            let P { cwd, title, body, draft, thread_id } = parse(params)?;
            let title = title.trim().to_string();
            if title.is_empty() {
                return Err(RpcError::new(ErrorCode::BadRequest, "A pull request needs a title."));
            }
            let cwd = folder(host, &cwd)?;
            let body = if host.settings().disable_agent_attribution { without_agent_credits(&body) } else { body };
            let url = blocking(move || create_pr(&cwd, &title, &body, draft)).await?;
            // The thread shows the pull request it opened.
            if let Some(id) = thread_id.filter(|id| host.db.thread(id).is_some()) {
                host.db.update_thread_meta(&id, |meta| meta["pullRequestUrl"] = json!(url));
            }
            Ok(Value::String(url))
        }
        "git.branches" => {
            let cwd = cwd_of(host, params)?;
            let branches = blocking(move || commit::branches(&root(&cwd)?)).await?;
            Ok(json!({ "current": branches.current, "local": branches.local }))
        }
        "git.switch" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                branch: String,
                create: bool,
            }
            let P { cwd, branch, create } = parse(params)?;
            let branch = branch.trim().to_string();
            if branch.is_empty() {
                return Err(RpcError::new(ErrorCode::BadRequest, "Name a branch."));
            }
            // A name git would read as an option is a bad request, not a git failure.
            commit::check_branch_name(&branch).map_err(|why| RpcError::new(ErrorCode::BadRequest, why))?;
            let cwd = folder(host, &cwd)?;
            let summary = blocking(move || {
                let tree = root(&cwd)?;
                if create { commit::create_branch(&tree, &branch) } else { commit::switch_branch(&tree, &branch) }
            })
            .await?;
            Ok(Value::String(summary))
        }
        other => Err(super::unsupported(other)),
    }
}

/// A worktree for a session, on a branch of its own, in the data folder's worktree store. Blocking.
pub async fn create_worktree(main: &Path, thread_id: &str) -> Result<PathBuf, String> {
    let main = main.to_path_buf();
    let short = short_id(thread_id);
    tokio::task::spawn_blocking(move || {
        let info = detect(&main).ok_or_else(|| format!("{} is not in a git repository, so it cannot have a worktree.", main.display()))?;
        let main_checkout = worktree::source(Some(&info)).map_err(|why| format!("A worktree can't be made: the folder {why}."))?;
        // libgit2 does not always call a repository without commits empty; git answers for certain.
        if git(main_checkout, &["rev-parse", "--verify", "-q", "HEAD"]).is_err() {
            return Err("A worktree can't be made: the folder has no commits yet.".into());
        }
        let folder = worktree::folder(main_checkout, &format!("m4code-{short}"));
        // A retried call finds the worktree it made the first time.
        if folder.exists() {
            return Ok(folder);
        }
        // From what the user has checked out: a session starts where they are, without a fetch in their way.
        git(main_checkout, &["worktree", "add", "--no-track", "-b", &format!("m4code/{short}"), "--", &folder.to_string_lossy(), "HEAD"])?;
        Ok(folder)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---- parameters ---------------------------------------------------------------------------------------------------

/// The folder a call that takes nothing but `cwd` names.
fn cwd_of(host: &Host, params: Value) -> Result<PathBuf, RpcError> {
    #[derive(Deserialize)]
    struct Cwd {
        cwd: String,
    }
    folder(host, &parse::<Cwd>(params)?.cwd)
}

/// A file or folder a client named inside the folder it named, never somewhere above it.
fn relative(path: &str) -> Result<String, RpcError> {
    let path = path.trim().trim_start_matches("./").trim_end_matches('/');
    let climbs = Path::new(path).components().any(|c| matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_)));
    if path.is_empty() || climbs {
        return Err(RpcError::new(ErrorCode::BadRequest, format!("{path} is not a path inside the folder.")));
    }
    Ok(path.to_string())
}

/// The files a commit is limited to, each checked as `relative` checks one.
fn relatives(paths: Option<Vec<String>>) -> Result<Option<Vec<String>>, RpcError> {
    paths.map(|paths| paths.iter().map(|path| relative(path)).collect()).transpose()
}

/// `args`, limited to `paths` when there are any to limit it to. `:(literal)`, so a file named with a `*` is that file
/// and not a pattern.
fn limited(args: &[&str], paths: Option<&[String]>) -> Vec<String> {
    let mut args: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
    if let Some(paths) = paths {
        args.push("--".into());
        args.extend(paths.iter().map(|path| format!(":(literal){path}")));
    }
    args
}

/// `git`, limited to `paths` as `limited` does it.
fn git_limited(cwd: &Path, args: &[&str], paths: Option<&[String]>) -> Result<String, String> {
    git(cwd, &limited(args, paths).iter().map(String::as_str).collect::<Vec<_>>())
}

fn git_failed(reason: String) -> RpcError {
    RpcError::new(ErrorCode::Failed, reason)
}

// ---- git ----------------------------------------------------------------------------------------------------------

fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    git_input(cwd, args, None)
}

fn git_input(cwd: &Path, args: &[&str], stdin: Option<&str>) -> Result<String, String> {
    let out = run(cwd, args, stdin)?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let stdout = String::from_utf8_lossy(&out.stdout);
    Err(format!("git {} failed: {}", args[0], if stderr.trim().is_empty() { stdout } else { stderr }.trim()))
}

fn git_bytes(cwd: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    git_bytes_in_review(cwd, args, None)
}

fn git_bytes_in_review(cwd: &Path, args: &[&str], scratch: Option<&Path>) -> Result<Vec<u8>, String> {
    let out = run_in_review(cwd, args, None, scratch)?;
    if out.status.success() {
        return Ok(out.stdout);
    }
    Err(format!("git {} failed: {}", args[0], String::from_utf8_lossy(&out.stderr).trim()))
}

fn run(cwd: &Path, args: &[&str], stdin: Option<&str>) -> Result<std::process::Output, String> {
    run_in_review(cwd, args, stdin, None)
}

fn run_in_review(cwd: &Path, args: &[&str], stdin: Option<&str>, scratch: Option<&Path>) -> Result<std::process::Output, String> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(scratch) = scratch {
        cmd.env("GIT_INDEX_FILE", scratch.join("index"));
        cmd.env("GIT_OBJECT_DIRECTORY", scratch.join("objects"));
    }
    // No terminal can answer a credential prompt: fail rather than hang.
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    crate::platform::no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("could not run git: {e}"))?;
    if let (Some(mut pipe), Some(text)) = (child.stdin.take(), stdin) {
        let _ = pipe.write_all(text.as_bytes());
    }
    child.wait_with_output().map_err(|e| e.to_string())
}

/// The working tree root holding `cwd`; every path git answers with is relative to it.
fn root(cwd: &Path) -> Result<PathBuf, String> {
    Ok(PathBuf::from(git(cwd, &["rev-parse", "--show-toplevel"])?.trim()))
}

/// The branch the checkout at `root` has out.
fn current_branch(root: &Path) -> Result<String, String> {
    let name = git(root, &["branch", "--show-current"])?.trim().to_string();
    if name.is_empty() {
        return Err("This checkout is not on a branch.".into());
    }
    Ok(name)
}

// ---- status -------------------------------------------------------------------------------------------------------

fn status(cwd: &Path) -> Result<GitStatus, String> {
    let root = root(cwd)?;
    let porcelain = git(&root, &["-c", "core.quotePath=false", "--no-optional-locks", "status", "--porcelain=v1", "-z", "--branch", "-uall"])?;
    let mut status = parse_status(&porcelain);
    // Line counts for the changed files; a repository without a commit has no HEAD to compare with.
    let counts = git(&root, &["-c", "core.quotePath=false", "diff", "--numstat", "-z", "HEAD"]).map_or_else(|_| HashMap::new(), |text| numstat(&text));
    for file in &mut status.files {
        match counts.get(&file.path) {
            Some((added, removed)) => (file.added, file.removed) = (*added, *removed),
            // A file git has never seen has no diff to count; its own lines are what the turn added.
            None if file.status == "??" => file.added = lines_in(&root.join(&file.path)),
            None => {}
        }
    }
    Ok(status)
}

/// `git status --porcelain=v1 -z --branch -uall`, as the status a client shows.
fn parse_status(porcelain: &str) -> GitStatus {
    let mut status = GitStatus::default();
    if let Some(header) = porcelain.split('\0').next().and_then(|entry| entry.strip_prefix("## ")) {
        (status.branch, status.upstream, status.ahead, status.behind) = parse_branch(header);
    }
    status.files = changed_files(porcelain)
        .into_iter()
        .map(|(code, path, _)| GitFile { path: path.to_string(), status: code.to_string(), added: 0, removed: 0 })
        .collect();
    status
}

/// Each file `git status --porcelain=v1 -z` lists: its two letters, its path, and the file a rename or copy came from.
fn changed_files(porcelain: &str) -> Vec<(&str, &str, Option<&str>)> {
    let mut files = Vec::new();
    let mut entries = porcelain.split('\0').filter(|entry| !entry.is_empty() && !entry.starts_with("## "));
    while let Some(entry) = entries.next() {
        let (Some(code), Some(path)) = (entry.get(..2), entry.get(3..)) else { continue };
        // Either letter can say it: the second one does for a file added with `--intent-to-add`.
        let from = code.contains(['R', 'C']).then(|| entries.next()).flatten();
        files.push((code, path, from));
    }
    files
}

/// The branch header: `main...origin/main [ahead 1, behind 2]`, or `No commits yet on main`, or `HEAD (no branch)`.
fn parse_branch(header: &str) -> (Option<String>, Option<String>, u32, u32) {
    if header.starts_with("HEAD (") {
        return (None, None, 0, 0);
    }
    let (names, counts) = header.split_once(" [").map_or((header, ""), |(names, counts)| (names, counts.trim_end_matches(']')));
    let (branch, upstream) = names.split_once("...").map_or((names, None), |(branch, upstream)| (branch, Some(upstream)));
    // "No commits yet on main": the branch is what follows the last " on ".
    let branch = branch.rsplit(" on ").next().unwrap_or(branch).trim().to_string();
    let count = |word: &str| counts.split(", ").find_map(|part| part.strip_prefix(word)?.trim().parse().ok()).unwrap_or(0);
    let gone = counts.split(", ").any(|part| part.trim() == "gone");
    let upstream = upstream.map(str::to_string).filter(|_| !gone);
    (Some(branch).filter(|name| !name.is_empty()), upstream, count("ahead "), count("behind "))
}

/// `git diff --numstat -z`: `added<TAB>removed<TAB>path`, and for a rename an empty path, the old one, the new one.
fn numstat(text: &str) -> HashMap<String, (u32, u32)> {
    let mut counts = HashMap::new();
    let mut parts = text.split('\0').filter(|part| !part.is_empty());
    while let Some(part) = parts.next() {
        let mut fields = part.splitn(3, '\t');
        let (Some(added), Some(removed), Some(path)) = (fields.next(), fields.next(), fields.next()) else { continue };
        let path = if path.is_empty() { parts.next(); parts.next() } else { Some(path) };
        // A binary file's counts are "-", which reads as nothing.
        let count = |n: &str| n.parse().unwrap_or(0);
        if let Some(path) = path {
            counts.insert(path.to_string(), (count(added), count(removed)));
        }
    }
    counts
}

/// How many lines a file git has never seen holds; 0 when it cannot be read as text.
fn lines_in(path: &Path) -> u32 {
    // The size first: this runs over every new file for a status, and one may be a database or a video.
    if !std::fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_TEXT as u64) {
        return 0;
    }
    match std::fs::read(path) {
        Ok(bytes) if bytes.len() <= MAX_TEXT && !bytes.contains(&0) => {
            let newlines = bytes.iter().filter(|byte| **byte == b'\n').count();
            (newlines + usize::from(bytes.last().is_some_and(|byte| *byte != b'\n'))) as u32
        }
        _ => 0,
    }
}

// ---- diffs --------------------------------------------------------------------------------------------------------

/// What a diff compares.
#[derive(Clone, Copy)]
enum Range<'a> {
    /// The index against HEAD.
    Staged,
    /// The working tree against the index, files git has never seen included.
    Unstaged,
    /// The working tree against a commit, files git has never seen included.
    Since(&'a str),
    /// Two commits.
    Between(&'a str, &'a str),
}

/// One side of a file's change: where its text is read from.
#[derive(Clone, Copy)]
enum From<'a> {
    Commit(&'a str),
    Index,
    Worktree,
}

/// What one side of a file's change holds.
enum Side {
    /// Not there on this side: the file was added or deleted.
    Missing,
    /// Binary, or too large to send.
    Binary,
    Text(String),
}

/// Every file `range` changes in the repository at `root`, and the text each side holds.
fn diffs(root: &Path, range: Range<'_>, only: Option<&str>) -> Result<Vec<FileDiff>, String> {
    let base = ["-c", "core.quotePath=false", "diff", "--name-status", "-z", "--no-color", "--no-ext-diff"];
    let mut args: Vec<String> = base.iter().map(|arg| (*arg).to_string()).collect();
    let (from, to, untracked) = match range {
        Range::Staged => {
            args.push("--cached".into());
            (From::Commit("HEAD"), From::Index, false)
        }
        Range::Unstaged => (From::Index, From::Worktree, true),
        Range::Since(rev) => {
            args.push(rev.to_string());
            (From::Commit(rev), From::Worktree, true)
        }
        Range::Between(before, after) => {
            args.extend([before.to_string(), after.to_string()]);
            (From::Commit(before), From::Commit(after), false)
        }
    };
    let only = only.map(|only| [only.to_string()]);
    let only = only.as_ref().map(|only| only.as_slice());
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let listing = git_limited(root, &args, only)?;
    let mut files: Vec<FileDiff> = parse_name_status(&listing)
        .into_iter()
        .map(|(old_path, path)| {
            let old = side(root, from, old_path.as_deref().unwrap_or(&path));
            let new = side(root, to, &path);
            file_diff(path, old_path, old, new)
        })
        .collect();
    if untracked {
        // A checkpoint holds the untracked files of its time, which git lists as deleted since its index never had them.
        // Those are in `files` already, and read the same on both sides when nothing touched them.
        let mut known = std::collections::HashSet::new();
        let new_files: std::collections::BTreeSet<String> = untracked_files(root, only)?.into_iter().collect();
        files.retain(|file| {
            known.insert(file.path.clone());
            // Git stores a CRLF file with LF where it is set to, so the endings alone are no change.
            !new_files.contains(&file.path) || if file.binary { !same_blob(root, from, &file.path) } else { !same_text(file.old.as_deref(), file.new.as_deref()) }
        });
        for path in new_files.into_iter().filter(|path| !known.contains(path)) {
            let new = side(root, From::Worktree, &path);
            files.push(file_diff(path, None, Side::Missing, new));
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

/// Preview what Git would put in a commit, with its normal filters and rename detection. Keep the
/// user's index intact, including entries for force-added ignored files and sparse checkouts.
fn review_diff(root: &Path, only: Option<&str>) -> Result<Vec<FileDiff>, String> {
    let temp = tempfile::tempdir().map_err(|error| format!("Could not create a temporary Git review directory: {error}"))?;
    let index = temp.path().join("index");
    let source = git(root, &["rev-parse", "--path-format=absolute", "--git-path", "index"])?;
    match std::fs::copy(source.trim_end_matches(['\r', '\n']), &index) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("Could not copy the Git index: {error}")),
    }
    // Read existing objects from the repository, but discard all blobs created during the preview.
    let objects = git(root, &["rev-parse", "--path-format=absolute", "--git-path", "objects"])?;
    let objects = objects.trim_end_matches(['\r', '\n']);
    if objects.contains(['\r', '\n']) {
        return Err("The Git object directory cannot be used for a review because its path contains a line break.".into());
    }
    let info = temp.path().join("objects/info");
    std::fs::create_dir_all(&info).map_err(|error| error.to_string())?;
    std::fs::write(info.join("alternates"), format!("{objects}\n")).map_err(|error| error.to_string())?;
    let run = |args: &[&str]| git_bytes_in_review(root, args, Some(temp.path()));
    run(&["add", "-A"])?;
    // With no HEAD, Git compares the index to the empty tree.
    let listing = run(&["diff", "--cached", "--raw", "-z", "--no-abbrev", "--find-renames", "--no-ext-diff", "--ignore-submodules=none"])?;
    let listing = std::str::from_utf8(&listing).map_err(|_| "The review contains a path that is not UTF-8.")?;
    let mut fields = listing.split_terminator('\0');
    let mut files = Vec::new();
    while let Some(header) = fields.next() {
        let invalid = || "Git returned an invalid review entry.".to_string();
        let header = header.strip_prefix(':').ok_or_else(invalid)?;
        let parts: Vec<_> = header.split_whitespace().collect();
        let [old_mode, new_mode, old_id, new_id, status] = parts.as_slice() else {
            return Err(invalid());
        };
        let first = fields.next().ok_or_else(invalid)?;
        let (old_path, path) = if status.starts_with('R') {
            (Some(first), fields.next().ok_or_else(invalid)?)
        } else {
            (None, first)
        };
        if only.is_some_and(|only| {
            let matches = |name: &str| name == only || name.strip_prefix(only).is_some_and(|tail| tail.starts_with('/'));
            !matches(path) && !old_path.is_some_and(matches)
        }) {
            continue;
        }
        // FileDiff describes text and absence, with no way to confirm a type or mode change.
        let supported = matches!((*old_mode, *new_mode),
            ("100644", "100644") | ("100755", "100755") | ("000000", "100644") | ("100644", "000000"))
            && !(old_path.is_some() && root.join(first).symlink_metadata().is_ok())
            && !(*new_mode == "000000" && root.join(path).symlink_metadata().is_ok());
        let read = |mode: &str, id: &str| {
            if mode == "000000" {
                Ok(Side::Missing)
            } else {
                run(&["cat-file", "blob", id]).map(read_text)
            }
        };
        let (old, new) = if supported {
            (read(old_mode, old_id)?, read(new_mode, new_id)?)
        } else {
            (Side::Binary, Side::Binary)
        };
        files.push(file_diff(path.into(), old_path.map(str::to_owned), old, new));
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

/// Reviewed paths use Git's exact spelling. Normalizing here could select a different file.
fn review_path(path: &str) -> Result<&str, RpcError> {
    if path.contains('\0')
        || (cfg!(windows) && path.contains('\\'))
        || path.split('/').any(|part| matches!(part, "" | "." | "..")
            || !matches!(Path::new(part).components().next(), Some(Component::Normal(_))))
    {
        return Err(RpcError::new(ErrorCode::BadRequest, "Use exact file paths relative to the checkout for a review."));
    }
    Ok(path)
}

fn check_review_paths(paths: Option<&[String]>, reviewed: &[FileDiff]) -> Result<(), RpcError> {
    let invalid = || RpcError::new(ErrorCode::BadRequest, "The commit paths must match the reviewed files, including both names of each rename.");
    let Some(paths) = paths.filter(|paths| !paths.is_empty()) else {
        return Err(invalid());
    };
    let mut expected = HashSet::new();
    for file in reviewed {
        for path in std::iter::once(file.path.as_str()).chain(file.old_path.as_deref()) {
            if !expected.insert(review_path(path)?) {
                return Err(invalid());
            }
        }
    }
    let actual = paths.iter().map(|path| review_path(path)).collect::<Result<HashSet<_>, _>>()?;
    if actual.len() != paths.len() || actual != expected {
        return Err(invalid());
    }
    Ok(())
}

fn check_review(root: &Path, reviewed: &[FileDiff]) -> Result<(), RpcError> {
    let latest = review_diff(root, None).map_err(git_failed)?;
    let by_path: HashMap<_, _> = latest.iter().map(|file| (file.path.as_str(), file)).collect();
    let changed_paths: Vec<_> = latest.iter().flat_map(|file| std::iter::once(file.path.as_str()).chain(file.old_path.as_deref())).collect();
    for file in reviewed {
        let stale = || RpcError::new(ErrorCode::Conflict, format!("{} changed since the review. Reload it before committing.", file.path));
        let current = by_path.get(file.path.as_str()).ok_or_else(stale)?;
        if file.old_path != current.old_path || file.old != current.old || file.new != current.new {
            return Err(stale());
        }
        // Even a literal Git pathspec matches a folder's descendants. This can happen when
        // replacing a folder with a file or the reverse.
        let has_descendants = std::iter::once(file.path.as_str()).chain(file.old_path.as_deref()).any(|path|
            changed_paths.iter().any(|other| other.strip_prefix(path).is_some_and(|tail| tail.starts_with('/'))));
        if file.binary || current.binary || has_descendants {
            return Err(RpcError::new(ErrorCode::BadRequest, format!("{} has a change that cannot be verified from a text review.", file.path)));
        }
    }
    Ok(())
}

/// `git diff --name-status -z`: the status letter, then the path; a rename or copy names the old path first.
fn parse_name_status(listing: &str) -> Vec<(Option<String>, String)> {
    let mut files = Vec::new();
    let mut entries = listing.split('\0').filter(|entry| !entry.is_empty());
    while let Some(entry) = entries.next() {
        let Some(path) = entries.next() else { break };
        if matches!(entry.chars().next(), Some('R' | 'C')) {
            let new = entries.next().unwrap_or_default();
            files.push((Some(path.to_string()), new.to_string()));
        } else {
            files.push((None, path.to_string()));
        }
    }
    files
}

/// Files git has never seen, which a diff against the working tree shows as new.
fn untracked_files(root: &Path, only: Option<&[String]>) -> Result<Vec<String>, String> {
    let listing = git_limited(root, &["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"], only)?;
    Ok(listing.split('\0').filter(|path| !path.is_empty()).map(str::to_string).collect())
}

/// The text one side of `path` holds.
fn side(root: &Path, from: From<'_>, path: &str) -> Side {
    match from {
        From::Worktree => worktree_side(&root.join(path)),
        From::Commit(rev) => blob(root, &format!("{rev}:{path}")),
        From::Index => blob(root, &format!(":{path}")),
    }
}

fn lf(text: &str) -> String {
    text.replace("\r\n", "\n")
}

fn all_crlf(text: &str) -> bool {
    text.contains('\n') && text.matches("\r\n").count() == text.matches('\n').count()
}

/// Whether two texts are the same but for their line endings.
fn same_text(a: Option<&str>, b: Option<&str>) -> bool {
    a == b || a.map(lf) == b.map(lf)
}

/// Whether the working tree still holds what `from` has at `path`, for a file whose text is not read.
fn same_blob(root: &Path, from: From<'_>, path: &str) -> bool {
    let From::Commit(rev) = from else { return false };
    let was = git(root, &["rev-parse", "--verify", "-q", &format!("{rev}:{path}")]);
    let is = git(root, &["hash-object", "--", path]);
    matches!((was, is), (Ok(was), Ok(is)) if was.trim() == is.trim())
}

/// A file as git would store it: a link is the path it points to, never what that path holds.
fn worktree_side(path: &Path) -> Side {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_symlink() => {
            std::fs::read_link(path).map_or(Side::Missing, |target| Side::Text(target.to_string_lossy().into_owned()))
        }
        Ok(meta) if meta.is_file() && meta.len() > MAX_TEXT as u64 => Side::Binary,
        Ok(meta) if meta.is_file() => std::fs::read(path).map_or(Side::Missing, read_text),
        _ => Side::Missing,
    }
}

fn blob(root: &Path, spec: &str) -> Side {
    match git_bytes(root, &["cat-file", "blob", spec]) {
        Ok(bytes) => read_text(bytes),
        // Git says nothing is there on that side; a file added or deleted reads the same way.
        Err(_) => Side::Missing,
    }
}

fn read_text(bytes: Vec<u8>) -> Side {
    if bytes.len() > MAX_TEXT || bytes.contains(&0) {
        return Side::Binary;
    }
    String::from_utf8(bytes).map_or(Side::Binary, Side::Text)
}

fn file_diff(path: String, old_path: Option<String>, old: Side, new: Side) -> FileDiff {
    let binary = matches!(old, Side::Binary) || matches!(new, Side::Binary);
    FileDiff { path, old_path, old: text_of(binary, old), new: text_of(binary, new), binary }
}

/// A side's text, unless either side is binary: a client shows those two files themselves.
fn text_of(binary: bool, side: Side) -> Option<String> {
    match side {
        Side::Text(text) if !binary => Some(text),
        _ => None,
    }
}

/// The snapshot a turn started from and the one the next turn started from. The latest turn has no next one: its
/// changes are still in the working tree.
fn checkpoint_span(checkpoints: &[Checkpoint], ordinal: u32) -> Option<(String, Option<String>)> {
    let at = checkpoints.iter().position(|checkpoint| checkpoint.ordinal == ordinal)?;
    let next = checkpoints.get(at + 1);
    Some((checkpoints[at].git_ref.clone(), next.map(|checkpoint| checkpoint.git_ref.clone())))
}

// ---- commits, pushes and pull requests ----------------------------------------------------------------------------

/// Strip recognizable agent credits while keeping human trailers and examples in Markdown code blocks.
fn without_agent_credits(text: &str) -> String {
    let mut fence = None;
    let mut output = String::new();
    for raw in text.split_inclusive('\n') {
        let line = raw.trim();
        if !raw.starts_with("    ") && !raw.starts_with('\t') {
            if let Some((ch, width)) = fence {
                if line.len() >= width && line.chars().all(|c| c == ch) {
                    fence = None;
                }
            } else if line.starts_with("```") || line.starts_with("~~~") {
                let ch = line.chars().next().unwrap();
                fence = Some((ch, line.chars().take_while(|c| *c == ch).count()));
            } else if agent_credit(line) {
                continue;
            }
        }
        output.push_str(raw);
    }
    if output.len() != text.len() {
        output.truncate(output.trim_end().len());
    }
    output
}

fn agent_credit(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    let line = lower.strip_prefix("- ").or_else(|| lower.strip_prefix("* ")).unwrap_or(&lower);
    if let Some(author) = line.strip_prefix("co-authored-by:")
        && let Some((name, email)) = author.trim().strip_suffix('>').and_then(|s| s.rsplit_once('<'))
    {
        return matches!(email, "noreply@anthropic.com" | "claude@anthropic.com" | "noreply@openai.com"
            | "codex@openai.com" | "cursoragent@cursor.com" | "copilot@github.com" | "noreply@opencode.ai"
            | "opencode@opencode.ai" | "antigravity@google.com" | "vibe@mistral.ai")
            || (matches!(name.trim(), "github copilot" | "copilot") && email == "noreply@github.com")
            || email.strip_suffix("+copilot@users.noreply.github.com").is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()));
    }
    let footer = line.trim_start_matches('🤖').trim_start();
    let Some(tool) = footer.strip_prefix("generated with ").or_else(|| footer.strip_prefix("generated by ")) else {
        return false;
    };
    let tool = tool.trim_end_matches(['.', '!']);
    let name = tool.strip_prefix('[').and_then(|s| s.strip_suffix(')')).and_then(|s| s.split_once("](https://"))
        .map_or(tool, |(label, _)| label);
    matches!(name, "claude" | "claude code" | "codex" | "openai codex" | "cursor" | "copilot" | "github copilot"
        | "opencode" | "grok" | "antigravity" | "google antigravity" | "vibe" | "mistral vibe")
}

/// `paths`, and the file each one that is a rename came from.
fn with_rename_sources(root: &Path, paths: &[String]) -> Result<Vec<String>, String> {
    let porcelain = git(root, &["-c", "core.quotePath=false", "--no-optional-locks", "status", "--porcelain=v1", "-z", "-uno"])?;
    let mut all = paths.to_vec();
    for (code, path, from) in changed_files(&porcelain) {
        if let Some(from) = from.filter(|from| code.contains('R') && !all.iter().any(|known| known == from))
            && paths.iter().any(|chosen| chosen == path)
        {
            all.push(from.to_string());
        }
    }
    Ok(all)
}

/// Commit everything that changed, or only `paths`, leaving whatever else was staged as it was. Blocking.
fn commit_changes(root: &Path, message: &str, push: bool, paths: Option<&[String]>, reviewed: bool) -> Result<String, String> {
    // Staging now would commit the conflict markers.
    if !git(root, &["diff", "--name-only", "--diff-filter=U"])?.trim().is_empty() {
        return Err("Resolve the merge conflicts first.".into());
    }
    // A status shows a rename under its new name alone, and committing only that would leave the old file's deletion.
    // A review names both, and commits exactly what it showed.
    let whole = paths.filter(|_| !reviewed).map(|paths| with_rename_sources(root, paths)).transpose()?;
    let paths = whole.as_deref().or(paths);
    let run = |args: &[&str], input: Option<&str>| {
        git_input(root, &limited(args, paths).iter().map(String::as_str).collect::<Vec<_>>(), input)
    };
    let staged = if paths.is_some_and(|paths| paths.is_empty()) {
        false
    } else {
        if let Some(paths) = paths {
            // Staged deletions (including the old name of a staged rename) no longer
            // match git add. They still belong in the pathspec passed to git commit.
            let stageable = run(&["ls-files", "-z", "--cached", "--others", "--exclude-standard"], None)?;
            let stageable: HashSet<_> = stageable.split_terminator('\0').collect();
            // A folder, or a repository inside this one, is listed by what it holds or with a slash at its end.
            let under = |path: &str| stageable.iter().any(|known| known.strip_prefix(path).is_some_and(|rest| rest.starts_with('/')));
            let to_add: Vec<_> = paths.iter().filter(|path| stageable.contains(path.as_str()) || under(path)).cloned().collect();
            if !to_add.is_empty() {
                let args = limited(&["add", "-A"], Some(&to_add));
                git_input(root, &args.iter().map(String::as_str).collect::<Vec<_>>(), None)?;
            }
        } else {
            run(&["add", "-A"], None)?;
        }
        !run(&["diff", "--cached", "--name-only"], None)?.trim().is_empty()
    };
    if staged {
        run(&["commit", "-F", "-"], Some(message))?;
    }
    let subject = message.lines().next().unwrap_or_default().to_string();
    match (staged, push) {
        (true, false) => Ok(format!("Committed: {subject}")),
        (false, false) => Ok("Nothing to commit".into()),
        (true, true) => {
            push_branch(root)?;
            Ok(format!("Committed and pushed: {subject}"))
        }
        (false, true) => {
            push_branch(root)?;
            Ok("Nothing to commit; pushed".into())
        }
    }
}

/// Blocking.
fn put_file(host: &Host, path: &Path, expected: Option<&str>, text: Option<&str>) -> Result<(), RpcError> {
    if std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_symlink()) {
        return Err(RpcError::new(ErrorCode::BadRequest, "Symbolic links cannot be reverted from a text diff."));
    }
    // Resolve parent directories before checking what the host may touch.
    let guarded = super::files::guarded(host, &path.to_string_lossy());
    let now = match &guarded {
        Ok(path) if path.is_file() => super::files::read_file(path)?["text"].as_str().map(String::from),
        _ => None,
    };
    if !same_text(now.as_deref(), expected) || (expected.is_none() && path.exists()) {
        return Err(RpcError::new(ErrorCode::Conflict, "This file has changed since the review was made. Reload it first."));
    }
    // A diff can show the file as git stores it, with LF, while the working tree has CRLF: it keeps the endings it has,
    // unless the endings are the change itself.
    let crlf = now.as_deref().is_some_and(all_crlf) && !same_text(expected, text);
    match (expected, text) {
        (_, Some(text)) => {
            let text = &if crlf { lf(text).replace('\n', "\r\n") } else { text.to_string() };
            if let Some(folder) = path.parent().filter(|folder| !folder.exists()) {
                // Its folder went with the file; the nearest one still there must be ours to write in.
                let standing = folder.ancestors().find(|folder| folder.exists()).unwrap_or(folder);
                super::files::guarded(host, &standing.to_string_lossy())?;
                std::fs::create_dir_all(folder).map_err(|e| RpcError::new(ErrorCode::Failed, format!("Could not make the folder: {e}")))?;
            }
            super::files::guarded(host, &path.to_string_lossy())?;
            // Replace the named entry, even if it became a link after the check.
            if expected.is_none() { super::files::create_with(path, text) } else { super::files::write_atomic(path, text) }
        }
        (Some(_), None) => {
            guarded?;
            std::fs::remove_file(path).map_err(|e| RpcError::new(ErrorCode::Failed, format!("Could not remove the file: {e}")))
        }
        (None, None) => Ok(()),
    }
}

/// Push the current branch, starting to track origin's when it does not yet.
fn push_branch(root: &Path) -> Result<String, String> {
    let branch = current_branch(root)?;
    let tracking = git(root, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).is_ok();
    if tracking {
        git(root, &["push"])?;
        Ok(format!("Pushed {branch}"))
    } else {
        git(root, &["push", "-u", "origin", "HEAD"])?;
        Ok(format!("Pushed {branch} to origin"))
    }
}

/// Fast-forward only: a pull never makes a merge commit the user did not ask for.
fn pull_branch(root: &Path) -> Result<String, String> {
    let branch = current_branch(root)?;
    let before = git(root, &["rev-parse", "HEAD"]).unwrap_or_default();
    git(root, &["pull", "--ff-only"])?;
    let after = git(root, &["rev-parse", "HEAD"]).unwrap_or_default();
    Ok(if before == after { format!("{branch} is up to date") } else { format!("Pulled {branch}") })
}

fn create_pr(cwd: &Path, title: &str, body: &str, draft: bool) -> Result<String, String> {
    let exe = cli::locate().ok_or("The GitHub CLI (gh) is not installed.")?;
    let gh = cli::Gh::new(exe, cwd.to_path_buf());
    let repo = gh.repo().map_err(|e| e.msg)?;
    let root = root(cwd)?;
    // GitHub can only open a pull request for a branch it can see.
    if !pushed(&root)? {
        push_branch(&root)?;
    }
    let head = current_branch(&root)?;
    let base = base_branch(&gh, &repo)?;
    let found = gh.graphql(REPOSITORY_ID, json!({ "owner": repo.owner, "name": repo.name })).map_err(|e| e.msg)?;
    let id = found["repository"]["id"].as_str().ok_or("GitHub did not say which repository this is.")?.to_string();
    let vars = json!({ "repo": id, "base": base, "head": head, "title": title, "body": body, "draft": draft });
    let answer = gh.graphql(cli::M_CREATE_PR, vars).map_err(|e| e.msg)?;
    let number = answer["createPullRequest"]["pullRequest"]["number"]
        .as_u64()
        .ok_or("GitHub did not say which pull request it opened.")?;
    Ok(format!("{}/pull/{number}", repo.url))
}

/// Whether origin has every commit of the current branch.
fn pushed(root: &Path) -> Result<bool, String> {
    match git(root, &["rev-list", "--count", "@{u}..HEAD"]) {
        Ok(count) => Ok(count.trim() == "0"),
        // No upstream: origin has not got this branch yet.
        Err(_) => Ok(false),
    }
}

/// The branch a pull request from here goes into: origin's default.
fn base_branch(gh: &cli::Gh, repo: &cli::RepoRef) -> Result<String, String> {
    if let Ok(name) = git(&gh.cwd, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]) {
        let name = name.trim().trim_start_matches("origin/").to_string();
        if !name.is_empty() {
            return Ok(name);
        }
    }
    let answer = gh.rest("GET", &format!("repos/{}", repo.full()), None).map_err(|e| e.msg)?;
    answer["default_branch"].as_str().map(str::to_string).ok_or_else(|| "GitHub did not say which branch is the default.".into())
}

// ---- the side-job model -------------------------------------------------------------------------------------------

/// A commit message for what changed in `cwd`, written by the side-job model (D48).
async fn generate_message(host: &Arc<Host>, cwd: PathBuf, paths: Option<Vec<String>>) -> Result<String, RpcError> {
    let Some(model) = super::side_job_model(&host.settings()) else {
        return Err(RpcError::new(ErrorCode::Unsupported, "Choose a text generation model in Settings to write commit messages."));
    };
    let prompt = blocking(move || message_prompt(&cwd, paths.as_deref())).await?;
    let reply = crate::harness::text_generation::complete(&model, Vec::new(), SYSTEM, &prompt, tokio::time::sleep(Duration::from_secs(45)))
        .await?;
    let reply = if host.settings().disable_agent_attribution { without_agent_credits(&reply) } else { reply };
    cleaned(&reply).ok_or_else(|| RpcError::new(ErrorCode::Failed, "The model wrote no commit message."))
}

/// What the model needs for the message: what changed, and how this repository's messages read.
fn message_prompt(cwd: &Path, paths: Option<&[String]>) -> Result<String, String> {
    let root = root(cwd)?;
    let run = |args: &[&str]| git_limited(&root, args, paths);
    let status = run(&["-c", "core.quotePath=false", "status", "--porcelain", "-uall"])?;
    let recent = git(&root, &["log", "-8", "--format=%s"]).unwrap_or_default();
    let patch = run(&["-c", "core.quotePath=false", "diff", "--no-color", "HEAD"]).unwrap_or_default();
    let cut = shortened(&patch);
    let more = if cut.len() < patch.len() { "\n[The changes are cut here.]" } else { "" };
    Ok(format!(
        "Recent commit subjects:\n{recent}\n\nChanged files:\n{status}\n\nChanges:\n{cut}{more}\n\nWrite the commit message."
    ))
}

/// The reply without the code fence a model sometimes adds anyway.
fn cleaned(raw: &str) -> Option<String> {
    let mut text = raw.trim();
    if let Some(rest) = text.strip_prefix("```") {
        text = rest.split_once('\n').map_or("", |(_, body)| body).trim_end_matches("```").trim();
    }
    (!text.is_empty()).then(|| text.to_string())
}

/// The start of a long text, cut on a character boundary.
fn shortened(text: &str) -> &str {
    if text.len() <= MAX_PROMPT {
        return text;
    }
    let mut end = MAX_PROMPT;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// A branch and a folder name for a session, out of its id. A UUIDv7 starts with its timestamp, so the head alone
/// repeats for sessions made close together; the random tail keeps each session's worktree its own.
fn short_id(thread_id: &str) -> String {
    let chars: Vec<char> = thread_id.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_lowercase()).collect();
    if chars.is_empty() {
        return "session".into();
    }
    if chars.len() <= 16 {
        return chars.into_iter().collect();
    }
    let head: String = chars[..8].iter().collect();
    let tail: String = chars[chars.len() - 8..].iter().collect();
    format!("{head}-{tail}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for args in [&["init", "-q", "-b", "main"][..], &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one"]] {
            git(dir.path(), args).unwrap();
        }
        dir
    }

    #[cfg(unix)]
    #[test]
    fn a_diff_shows_where_a_link_points_and_never_reads_through_it() {
        let dir = plain_repo();
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.txt");
        std::fs::write(&secret, "secret").unwrap();
        std::os::unix::fs::symlink(&secret, dir.path().join("leak")).unwrap();
        let found = diffs(dir.path(), Range::Unstaged, None).unwrap();
        assert_eq!(found[0].new.as_deref(), secret.to_str());
    }

    #[test]
    fn a_checkpoint_lists_each_changed_untracked_file_once_and_untouched_ones_never() {
        let dir = plain_repo();
        for name in ["untouched.txt", "edited.txt"] {
            std::fs::write(dir.path().join(name), "one").unwrap();
        }
        std::fs::write(dir.path().join("untouched.bin"), [0, 1]).unwrap();
        let before = crate::git::snapshot::take(dir.path(), "s1").unwrap();
        std::fs::write(dir.path().join("edited.txt"), "two").unwrap();
        std::fs::write(dir.path().join("made.txt"), "new").unwrap();
        let found = diffs(dir.path(), Range::Since(&before), None).unwrap();
        let seen: Vec<_> = found.iter().map(|f| (f.path.as_str(), f.old.as_deref(), f.new.as_deref())).collect();
        assert_eq!(seen, [("edited.txt", Some("one"), Some("two")), ("made.txt", None, Some("new"))]);
    }


    #[test]
    fn a_crlf_checkout_of_an_lf_file_is_not_a_change_and_keeps_its_endings_when_reverted() {
        let dir = plain_repo();
        let root = dir.path();
        git(root, &["config", "core.autocrlf", "true"]).unwrap();
        let path = root.join("notes.txt");
        std::fs::write(&path, "one\r\ntwo\r\n").unwrap();
        let before = crate::git::snapshot::take(root, "s1").unwrap();
        assert!(diffs(root, Range::Since(&before), None).unwrap().is_empty());

        std::fs::write(&path, "one\r\nTWO\r\n").unwrap();
        let (_data, host) = crate::host::test_host();
        host.db.add_project(&root.to_string_lossy(), "p", true).unwrap();
        // The review shows both sides with LF, and its undo must still find the file and leave it CRLF.
        put_file(&host, &path, Some("one\nTWO\n"), Some("one\ntwo\n")).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "one\r\ntwo\r\n");
        assert!(put_file(&host, &path, Some("one\nTWO\n"), Some("x\n")).is_err(), "a file that moved on is refused");
        // Mixed endings are written as given, and a change of nothing but the endings goes through as asked.
        std::fs::write(&path, "a\r\nb\n").unwrap();
        put_file(&host, &path, Some("a\nb\n"), Some("a\nc\n")).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "a\nc\n");
        std::fs::write(&path, "a\r\n").unwrap();
        put_file(&host, &path, Some("a\r\n"), Some("a\n")).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "a\n");
    }

    #[test]
    fn worktree_names_differ_for_sessions_made_together() {
        let a = short_id("01a29953-7f58-74c9-b6b0-d301232fbc60");
        let b = short_id("01a29953-7f81-74bf-8a6f-06cad2fea81e");
        assert_ne!(a, b);
        assert_eq!(a, "01a29953-232fbc60");
        assert_eq!(short_id("abc"), "abc");
        assert_eq!(short_id("--"), "session");
    }

    #[test]
    fn credits_leave_human_coauthors_and_code_examples_alone() {
        let keep = "Fix login\n\n~~~text\nGenerated by Codex\n~~~\nCo-authored-by: Alex <noreply@github.com>";
        let input = format!("{keep}\nCo-Authored-By: Claude Opus <noreply@anthropic.com>\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nGenerated by OpenCode\nGenerated by Antigravity\nCo-Authored-By: Mistral Vibe <vibe@mistral.ai>\nGenerated by Mistral Vibe");
        assert_eq!(without_agent_credits(&input), keep);
        assert_eq!(without_agent_credits("Generated by the build.\r\n"), "Generated by the build.\r\n");
    }

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["config", "user.email", "t@t"],
            &["config", "user.name", "t"],
            &["config", "core.autocrlf", "false"],
        ] {
            git(dir.path(), args).unwrap();
        }
        dir
    }

    fn commit_everything(dir: &Path, message: &str) {
        git(dir, &["add", "-A"]).unwrap();
        git(dir, &["commit", "-q", "-m", message]).unwrap();
    }

    #[test]
    fn porcelain_entries_become_the_files_a_client_shows() {
        let porcelain = "## main...origin/main [ahead 2, behind 1]\0 M a.txt\0R  b.txt\0a.txt\0?? d/x.txt\0";
        let status = parse_status(porcelain);
        assert_eq!((status.branch.as_deref(), status.upstream.as_deref(), status.ahead, status.behind), (Some("main"), Some("origin/main"), 2, 1));
        let listed: Vec<(&str, &str)> = status.files.iter().map(|f| (f.path.as_str(), f.status.as_str())).collect();
        assert_eq!(listed, [("a.txt", " M"), ("b.txt", "R "), ("d/x.txt", "??")]);
    }

    #[test]
    fn a_rename_git_only_expects_to_add_is_one_file() {
        let status = parse_status("## main\0 R moved.txt\0orig.txt\0 M z.txt\0");
        let listed: Vec<(&str, &str)> = status.files.iter().map(|f| (f.path.as_str(), f.status.as_str())).collect();
        assert_eq!(listed, [("moved.txt", " R"), ("z.txt", " M")]);
    }

    #[test]
    fn a_commit_by_shown_name_takes_staged_deletions_and_whole_renames() {
        let dir = repo();
        let root = dir.path();
        for name in ["gone.txt", "old.txt", "other.txt"] {
            std::fs::write(root.join(name), format!("{name}\n")).unwrap();
        }
        commit_everything(root, "one");
        git(root, &["rm", "-q", "gone.txt"]).unwrap();
        git(root, &["mv", "old.txt", "new.txt"]).unwrap();
        git(root, &["mv", "other.txt", "kept.txt"]).unwrap();
        commit_changes(root, "Chosen", false, Some(&["gone.txt", "new.txt"].map(String::from)), false).unwrap();
        assert_eq!(git(root, &["show", "--format=", "--name-status", "HEAD"]).unwrap(), "D\tgone.txt\nR100\told.txt\tnew.txt\n");
        assert_eq!(git(root, &["status", "--porcelain"]).unwrap(), "R  other.txt -> kept.txt\n");
    }

    #[test]
    fn a_diff_of_one_file_does_not_read_its_name_as_a_pattern() {
        let dir = repo();
        let root = dir.path();
        for folder in ["[id]", "i"] {
            std::fs::create_dir(root.join(folder)).unwrap();
            std::fs::write(root.join(folder).join("tracked.txt"), "one\n").unwrap();
        }
        commit_everything(root, "one");
        for folder in ["[id]", "i"] {
            std::fs::write(root.join(folder).join("tracked.txt"), "two\n").unwrap();
            std::fs::write(root.join(folder).join("new.txt"), "new\n").unwrap();
        }
        for name in ["[id]/tracked.txt", "[id]/new.txt"] {
            let files = diffs(root, Range::Unstaged, Some(name)).unwrap();
            assert_eq!(files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), [name]);
        }
    }

    #[test]
    fn a_diff_carries_what_each_side_of_a_file_holds() {
        let dir = repo();
        let root = dir.path();
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        commit_everything(root, "one");
        std::fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(root.join("new.txt"), "hello\n").unwrap();
        std::fs::write(root.join("bin.dat"), [0u8, 1, 2]).unwrap();

        let files = diffs(root, Range::Unstaged, None).unwrap();
        assert_eq!(files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["a.txt", "bin.dat", "new.txt"]);
        assert_eq!((files[0].old.as_deref(), files[0].new.as_deref()), (Some("one\n"), Some("one\ntwo\n")));
        assert!(files[1].binary && files[1].old.is_none() && files[1].new.is_none());
        assert_eq!((files[2].old.as_deref(), files[2].new.as_deref()), (None, Some("hello\n")));

        git(root, &["add", "-A"]).unwrap();
        let staged = diffs(root, Range::Staged, None).unwrap();
        assert_eq!((staged[0].old.as_deref(), staged[0].new.as_deref()), (Some("one\n"), Some("one\ntwo\n")));
        assert!(diffs(root, Range::Unstaged, None).unwrap().is_empty());
    }

    #[test]
    fn a_commit_of_chosen_files_leaves_the_others_as_they_were() {
        let dir = repo();
        let root = dir.path();
        for name in ["a.txt", "b.txt", "gone.txt"] {
            std::fs::write(root.join(name), "one\n").unwrap();
        }
        commit_everything(root, "one");
        std::fs::write(root.join("a.txt"), "two\n").unwrap();
        std::fs::write(root.join("b.txt"), "two\n").unwrap();
        std::fs::write(root.join("new.txt"), "new\n").unwrap();
        std::fs::remove_file(root.join("gone.txt")).unwrap();
        git(root, &["add", "b.txt"]).unwrap();

        let paths = ["a.txt", "gone.txt", "new.txt"].map(String::from);
        let prompt = message_prompt(root, Some(&paths)).unwrap();
        assert!(prompt.contains("a.txt") && prompt.contains("new.txt") && !prompt.contains("b.txt"));
        assert_eq!(commit_changes(root, "Chosen", false, Some(&paths), false).unwrap(), "Committed: Chosen");
        let committed = git(root, &["show", "--name-only", "--format=", "HEAD"]).unwrap();
        assert_eq!(committed.lines().collect::<Vec<_>>(), ["a.txt", "gone.txt", "new.txt"]);
        // Staged before and not chosen: still staged, not committed.
        assert_eq!(git(root, &["status", "--porcelain"]).unwrap(), "M  b.txt\n");
        assert_eq!(commit_changes(root, "None", false, Some(&[]), false).unwrap(), "Nothing to commit");
        assert_eq!(commit_changes(root, "Rest", false, None, false).unwrap(), "Committed: Rest");
        assert!(git(root, &["status", "--porcelain"]).unwrap().is_empty());
    }

    #[tokio::test]
    async fn review_combines_staged_and_unstaged_edits_and_rejects_stale_sides() {
        crate::datadir::use_throwaway_folders();
        let data = tempfile::tempdir().unwrap();
        let host = Host::open(data.path().into()).unwrap();
        let dir = repo();
        let work = dir.path();
        host.db.add_project(&work.to_string_lossy(), "p", true).unwrap();
        let file = work.join("a.txt");
        std::fs::write(&file, "base\n").unwrap();
        commit_everything(work, "base");
        std::fs::write(&file, "base\nstaged\n").unwrap();
        git(work, &["add", "a.txt"]).unwrap();
        std::fs::write(&file, "base\nstaged\nunstaged\n").unwrap();
        std::fs::write(work.join("other.txt"), "leave this alone\n").unwrap();
        git(work, &["add", "other.txt"]).unwrap();

        let objects = git(work, &["count-objects"]).unwrap();
        let params = json!({ "cwd": work, "path": "a.txt", "review": true });
        let reviewed = call(&host, "git.diff", params).await.unwrap();
        assert_eq!(reviewed, json!([{
            "path": "a.txt", "oldPath": null, "old": "base\n", "new": "base\nstaged\nunstaged\n", "binary": false
        }]));
        assert_eq!(git(work, &["count-objects"]).unwrap(), objects);
        let commit = |reviewed: Value| json!({ "cwd": work, "paths": ["a.txt"], "message": "Review", "push": false, "reviewed": reviewed });
        let index = || git(work, &["diff", "--cached"]).unwrap();
        let before = index();
        for side in ["old", "new"] {
            let mut stale = reviewed.clone();
            stale[0][side] = json!("stale\n");
            let error = call(&host, "git.commit", commit(stale)).await.unwrap_err();
            assert_eq!(error.code, ErrorCode::Conflict);
            assert_eq!(index(), before);
            assert_eq!(git(work, &["log", "-1", "--format=%s"]).unwrap(), "base\n");
        }
        std::fs::write(&file, "changed after review\n").unwrap();
        assert_eq!(call(&host, "git.commit", commit(reviewed.clone())).await.unwrap_err().code, ErrorCode::Conflict);
        assert_eq!(index(), before);

        std::fs::write(&file, "base\nstaged\nunstaged\n").unwrap();
        call(&host, "git.commit", commit(reviewed)).await.unwrap();
        assert_eq!(git(work, &["show", "HEAD:a.txt"]).unwrap(), "base\nstaged\nunstaged\n");
        assert_eq!(git(work, &["status", "--porcelain"]).unwrap(), "A  other.txt\n");
    }

    #[test]
    fn an_unborn_review_lists_both_staged_and_untracked_files() {
        let dir = repo();
        let work = dir.path();
        std::fs::write(work.join("staged.txt"), "staged\n").unwrap();
        git(work, &["add", "staged.txt"]).unwrap();
        std::fs::write(work.join("untracked.txt"), "untracked\n").unwrap();
        let files = review_diff(work, None).unwrap();
        let sides: Vec<_> = files.iter().map(|file| (file.path.as_str(), file.old.as_deref(), file.new.as_deref())).collect();
        assert_eq!(sides, [("staged.txt", None, Some("staged\n")), ("untracked.txt", None, Some("untracked\n"))]);
        assert_eq!(git(work, &["status", "--porcelain"]).unwrap(), "A  staged.txt\n?? untracked.txt\n");
        let paths = ["untracked.txt".into()];
        check_review_paths(Some(&paths), &files[1..]).unwrap();
        check_review(work, &files[1..]).unwrap();
        commit_changes(work, "First", false, Some(&paths), true).unwrap();
        assert_eq!(git(work, &["show", "HEAD:untracked.txt"]).unwrap(), "untracked\n");
        assert_eq!(git(work, &["status", "--porcelain"]).unwrap(), "A  staged.txt\n");
    }

    #[test]
    fn reviewed_renames_require_both_names_and_binary_changes_are_refused() {
        let dir = repo();
        let work = dir.path();
        std::fs::write(work.join("old.txt"), "text\n").unwrap();
        commit_everything(work, "base");
        git(work, &["mv", "old.txt", "new.txt"]).unwrap();
        std::fs::write(work.join("binary.dat"), [0u8, 1]).unwrap();
        let files = review_diff(work, None).unwrap();
        assert!(files[0].binary);
        assert_eq!(check_review(work, &files[..1]).unwrap_err().code, ErrorCode::BadRequest);
        let renamed = &files[1..];
        assert_eq!(renamed[0].old_path.as_deref(), Some("old.txt"));
        let paths = ["new.txt".into(), "old.txt".into()];
        assert!(check_review_paths(None, renamed).is_err());
        assert!(check_review_paths(Some(&paths[..1]), renamed).is_err());
        assert!(check_review_paths(Some(&["new.txt".into(), "old.txt".into(), "binary.dat".into()]), renamed).is_err());
        assert!(check_review_paths(Some(&["new.txt".into(), "old.txt".into(), "old.txt".into()]), renamed).is_err());
        check_review_paths(Some(&paths), renamed).unwrap();
        check_review(work, renamed).unwrap();
        commit_changes(work, "Rename", false, Some(&paths), true).unwrap();
        assert_eq!(git(work, &["show", "--format=", "--name-status", "HEAD"]).unwrap(), "R100\told.txt\tnew.txt\n");
        assert_eq!(git(work, &["status", "--porcelain"]).unwrap(), "?? binary.dat\n");
    }

    #[test]
    fn a_reviewed_file_path_cannot_capture_changes_inside_a_directory() {
        let dir = repo();
        let work = dir.path();
        let path = work.join("name");
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("child"), "child\n").unwrap();
        commit_everything(work, "directory");
        std::fs::remove_file(path.join("child")).unwrap();
        std::fs::remove_dir(&path).unwrap();
        std::fs::write(&path, "file\n").unwrap();

        let files = review_diff(work, Some("name")).unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].path, "name");
        assert_eq!(files[1].path, "name/child");
        let selected = &files[..1];
        check_review_paths(Some(&["name".into()]), selected).unwrap();
        assert_eq!(check_review(work, selected).unwrap_err().code, ErrorCode::BadRequest);
        assert!(git(work, &["diff", "--cached"]).unwrap().is_empty());
    }

    #[tokio::test]
    async fn putting_a_file_back_refuses_one_that_changed_since() {
        crate::datadir::use_throwaway_folders();
        let data = tempfile::tempdir().unwrap();
        let host = Host::open(data.path().to_path_buf()).unwrap();
        let dir = repo();
        let root = dir.path();
        host.db.add_project(&root.to_string_lossy(), "p", true).unwrap();
        let file = root.join("src/a.txt");
        std::fs::create_dir(root.join("src")).unwrap();
        std::fs::write(&file, "after\n").unwrap();
        assert!(put_file(&host, &file, Some("other\n"), Some("before\n")).is_err());
        assert!(put_file(&host, &file, None, Some("before\n")).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "after\n");
        put_file(&host, &file, Some("after\n"), Some("before\n")).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "before\n");
        // A file the change added goes, and comes back with its folder.
        put_file(&host, &file, Some("before\n"), None).unwrap();
        assert!(!file.exists());
        std::fs::remove_dir(root.join("src")).unwrap();
        put_file(&host, &file, None, Some("after\n")).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "after\n");
        #[cfg(unix)]
        {
            let link = root.join("alias.txt");
            std::os::unix::fs::symlink(&file, &link).unwrap();
            for text in [None, Some("overwritten\n")] {
                let error = put_file(&host, &link, Some("after\n"), text).unwrap_err();
                assert_eq!(error.code, ErrorCode::BadRequest);
                assert!(link.is_symlink());
                assert_eq!(std::fs::read_to_string(&file).unwrap(), "after\n");
            }
            std::os::unix::fs::symlink("/etc", root.join("out")).unwrap();
            assert!(put_file(&host, &root.join("out/m4code-test"), None, Some("x")).is_err());
        }
    }

    #[test]
    fn paths_may_not_climb_out_of_the_folder_they_are_in() {
        assert_eq!(relative("src/a.rs").unwrap(), "src/a.rs");
        assert_eq!(relative("./src/").unwrap(), "src");
        for outside in ["../a", "src/../../a", "/etc/passwd", "", "  "] {
            assert!(relative(outside).is_err(), "{outside}");
        }
    }

    #[tokio::test]
    async fn switching_to_a_name_that_reads_as_an_option_is_a_bad_request() {
        crate::datadir::use_throwaway_folders();
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().join("data")).unwrap();
        let work = dir.path().join("data/work");
        std::fs::create_dir(&work).unwrap();
        let params = |branch: &str, create: bool| json!({ "cwd": work, "branch": branch, "create": create });

        for create in [false, true] {
            for name in ["--orphan=x", "--discard-changes", "-f"] {
                let error = call(&host, "git.switch", params(name, create)).await.unwrap_err();
                assert_eq!(error.code, ErrorCode::BadRequest, "{name}");
            }
        }
        let error = call(&host, "git.switch", params("main", false)).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Failed);
    }
}

