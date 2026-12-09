//! `git.*`: what changed in a folder, the diffs of it, commits, branches, pushes and pull requests.
//!
//! A diff carries the text each side of a file holds (`FileDiff.old` and `.new`), so a client can lay the two out
//! itself. Binary files, and files too large to send, carry neither. Paths are relative to the repository root, so a
//! session working in a subfolder and a client at the root name a file the same way.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::Host;
use crate::git::{commit, detect, snapshot, worktree};
use crate::github::cli;
use crate::protocol::{Checkpoint, CreateThread, ErrorCode, FileDiff, GitFile, GitStatus, RpcError, ThreadSummary};

/// Above this, one side of a file is left out of a diff: a client shows the file itself instead.
const MAX_TEXT: usize = 1 << 21;

/// The most of a change that goes to a model, in the commit message and the review prompt.
const MAX_PROMPT: usize = 40_000;

const SYSTEM: &str = "You write git commit messages. Reply with the commit message only: no preamble, no code \
fences, no quotes. First line: imperative summary, at most 72 characters. If the change warrants it, add a blank \
line and a few short lines of explanation. Match the style of the recent commits when they are shown.";

/// The GraphQL id of a repository, which `createPullRequest` takes.
const REPOSITORY_ID: &str = "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id}}";

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "git.status" => {
            let Cwd { cwd } = parse::<Cwd>(params)?;
            let cwd = folder(host, &cwd)?;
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
            }
            let P { cwd, path, staged } = parse(params)?;
            let only = path.map(|path| relative(&path)).transpose()?;
            let cwd = folder(host, &cwd)?;
            let files = blocking(move || {
                let tree = root(&cwd)?;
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
        "git.generateMessage" => {
            let Cwd { cwd } = parse::<Cwd>(params)?;
            let cwd = folder(host, &cwd)?;
            Ok(Value::String(generate_message(host, cwd).await?))
        }
        "git.commit" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                message: String,
                push: bool,
            }
            let P { cwd, message, push } = parse(params)?;
            let message = message.trim().to_string();
            if message.is_empty() {
                return Err(RpcError::new(ErrorCode::BadRequest, "Write a commit message first."));
            }
            let cwd = folder(host, &cwd)?;
            let summary = blocking(move || {
                let tree = root(&cwd)?;
                commit_all(&tree, &message, push)
            })
            .await?;
            Ok(Value::String(summary))
        }
        "git.push" => {
            let Cwd { cwd } = parse::<Cwd>(params)?;
            let cwd = folder(host, &cwd)?;
            let summary = blocking(move || push_branch(&root(&cwd)?)).await?;
            Ok(Value::String(summary))
        }
        "git.pull" => {
            let Cwd { cwd } = parse::<Cwd>(params)?;
            let cwd = folder(host, &cwd)?;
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
                thread_id: Option<String>,
            }
            let P { cwd, title, body, thread_id } = parse(params)?;
            let title = title.trim().to_string();
            if title.is_empty() {
                return Err(RpcError::new(ErrorCode::BadRequest, "A pull request needs a title."));
            }
            let cwd = folder(host, &cwd)?;
            let url = blocking(move || create_pr(&cwd, &title, &body)).await?;
            // The thread shows the pull request it opened.
            if let Some(id) = thread_id.filter(|id| host.db.thread(id).is_some()) {
                let mut meta = host.db.thread_meta(&id);
                meta["pullRequestUrl"] = json!(url);
                host.db.set_thread_meta(&id, &meta);
            }
            Ok(Value::String(url))
        }
        "git.branches" => {
            let Cwd { cwd } = parse::<Cwd>(params)?;
            let cwd = folder(host, &cwd)?;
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

/// A reviewer session on everything `id` changed: a child thread that reads the diff and reports, never edits.
pub async fn start_reviewer(host: &Arc<Host>, id: &str) -> Result<ThreadSummary, RpcError> {
    let thread = host.db.thread(id).ok_or_else(|| not_found("thread"))?;
    let cwd = folder(host, &thread.cwd)?;
    let base = host.db.checkpoints(id).first().map(|c| c.git_ref.clone());
    let patch = blocking(move || review_patch(&cwd, base.as_deref())).await?;
    let create = CreateThread {
        cwd: thread.cwd.clone(),
        harness: Some(thread.harness),
        model: thread.model.clone(),
        effort: thread.effort.clone(),
        permission: thread.permission,
        prompt: Some(review_prompt(&patch)),
        attachments: Vec::new(),
        parent_id: Some(id.to_string()),
        side: true,
        worktree: false,
        origin: None,
    };
    crate::host::rpc::create_thread(host, create).await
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

#[derive(Deserialize)]
struct Cwd {
    cwd: String,
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))
}

fn not_found(what: &str) -> RpcError {
    RpcError::new(ErrorCode::NotFound, format!("No such {what}."))
}

/// A folder a client may work in, as an absolute path.
fn folder(host: &Host, cwd: &str) -> Result<PathBuf, RpcError> {
    let path = std::path::absolute(cwd).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("{cwd}: {e}")))?;
    if !host.allowed_path(&path) {
        return Err(RpcError::new(ErrorCode::Forbidden, format!("{} is outside the folders this host may work in.", path.display())));
    }
    if !path.is_dir() {
        return Err(RpcError::new(ErrorCode::NotFound, format!("{} is not a folder.", path.display())));
    }
    Ok(path)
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

/// Blocking git or model work, off the runtime's threads.
async fn blocking<T: Send + 'static>(job: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, RpcError> {
    tokio::task::spawn_blocking(job)
        .await
        .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
        .map_err(|e| RpcError::new(ErrorCode::Failed, e))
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
    let out = run(cwd, args, None)?;
    if out.status.success() {
        return Ok(out.stdout);
    }
    Err(format!("git {} failed: {}", args[0], String::from_utf8_lossy(&out.stderr).trim()))
}

fn run(cwd: &Path, args: &[&str], stdin: Option<&str>) -> Result<std::process::Output, String> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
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
    let mut entries = porcelain.split('\0').filter(|entry| !entry.is_empty());
    while let Some(entry) = entries.next() {
        if let Some(header) = entry.strip_prefix("## ") {
            (status.branch, status.upstream, status.ahead, status.behind) = parse_branch(header);
            continue;
        }
        let (Some(code), Some(path)) = (entry.get(..2), entry.get(3..)) else { continue };
        // A rename or a copy names the file it came from next; the new name is the one to show.
        if matches!(code.chars().next(), Some('R' | 'C')) {
            entries.next();
        }
        status.files.push(GitFile { path: path.to_string(), status: code.to_string(), added: 0, removed: 0 });
    }
    status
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
            (From::Commit("HEAD"), From::Index, None)
        }
        Range::Unstaged => (From::Index, From::Worktree, Some(only)),
        Range::Since(rev) => {
            args.push(rev.to_string());
            (From::Commit(rev), From::Worktree, Some(only))
        }
        Range::Between(before, after) => {
            args.extend([before.to_string(), after.to_string()]);
            (From::Commit(before), From::Commit(after), None)
        }
    };
    if let Some(only) = only {
        args.extend(["--".to_string(), only.to_string()]);
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let listing = git(root, &args)?;
    let mut files: Vec<FileDiff> = parse_name_status(&listing)
        .into_iter()
        .map(|(old_path, path)| {
            let old = side(root, from, old_path.as_deref().unwrap_or(&path));
            let new = side(root, to, &path);
            file_diff(path, old_path, old, new)
        })
        .collect();
    if let Some(only) = untracked {
        for path in untracked_files(root, only)? {
            let new = side(root, From::Worktree, &path);
            files.push(file_diff(path, None, Side::Missing, new));
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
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
fn untracked_files(root: &Path, only: Option<&str>) -> Result<Vec<String>, String> {
    let mut args = vec!["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"];
    if let Some(only) = only {
        args.extend(["--", only]);
    }
    let listing = git(root, &args)?;
    Ok(listing.split('\0').filter(|path| !path.is_empty()).map(str::to_string).collect())
}

/// The text one side of `path` holds.
fn side(root: &Path, from: From<'_>, path: &str) -> Side {
    match from {
        From::Worktree => std::fs::read(root.join(path)).map_or(Side::Missing, read_text),
        From::Commit(rev) => blob(root, &format!("{rev}:{path}")),
        From::Index => blob(root, &format!(":{path}")),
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

fn commit_all(root: &Path, message: &str, push: bool) -> Result<String, String> {
    // Staging now would commit the conflict markers.
    if !git(root, &["diff", "--name-only", "--diff-filter=U"])?.trim().is_empty() {
        return Err("Resolve the merge conflicts first.".into());
    }
    git(root, &["add", "-A"])?;
    let staged = !git(root, &["diff", "--cached", "--name-only"])?.trim().is_empty();
    if staged {
        git_input(root, &["commit", "-F", "-"], Some(message))?;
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

fn create_pr(cwd: &Path, title: &str, body: &str) -> Result<String, String> {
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
    let vars = json!({ "repo": id, "base": base, "head": head, "title": title, "body": body, "draft": false });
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
async fn generate_message(host: &Arc<Host>, cwd: PathBuf) -> Result<String, RpcError> {
    let Some(model) = super::side_job_model(&host.settings()) else {
        return Err(RpcError::new(ErrorCode::Unsupported, "Choose a text generation model in Settings to write commit messages."));
    };
    let prompt = blocking(move || message_prompt(&cwd)).await?;
    let reply = crate::harness::text_generation::complete(&model, Vec::new(), SYSTEM, &prompt, tokio::time::sleep(Duration::from_secs(45)))
        .await
        .map_err(|e| RpcError::new(ErrorCode::Failed, e))?;
    cleaned(&reply).ok_or_else(|| RpcError::new(ErrorCode::Failed, "The model wrote no commit message."))
}

/// What the model needs for the message: what changed, and how this repository's messages read.
fn message_prompt(cwd: &Path) -> Result<String, String> {
    let root = root(cwd)?;
    let status = git(&root, &["-c", "core.quotePath=false", "status", "--porcelain", "-uall"])?;
    let recent = git(&root, &["log", "-8", "--format=%s"]).unwrap_or_default();
    let patch = git(&root, &["-c", "core.quotePath=false", "diff", "--no-color", "HEAD"]).unwrap_or_default();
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

// ---- the reviewer -------------------------------------------------------------------------------------------------

/// Everything the session changed: from the snapshot before its first turn to the working tree, new files too.
fn review_patch(cwd: &Path, base: Option<&str>) -> Result<String, String> {
    if let Some(base) = base {
        return snapshot::capture(cwd, base);
    }
    snapshot::capture(cwd, "HEAD").or_else(|_| git(cwd, &["-c", "core.quotePath=false", "status", "--porcelain", "-uall"]))
}

/// What the reviewer is told: the changes, and that it reports rather than edits.
fn review_prompt(patch: &str) -> String {
    let patch = shortened(patch);
    format!(
        "Review the changes this session made, below.\n\n{patch}\n\n\
         Read the files here for the context around each change. Check them for bugs, missed cases and anything \
         that will not work, and do not change anything. Reply with the findings that matter, most important \
         first, each naming its file and line; say plainly when there is nothing wrong."
    )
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

/// A branch and a folder name for a session, out of its id.
fn short_id(thread_id: &str) -> String {
    let short: String = thread_id.chars().filter(char::is_ascii_alphanumeric).take(8).collect::<String>().to_lowercase();
    if short.is_empty() { "session".into() } else { short }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A repository with an identity, and without CRLF rewriting, so the texts these tests compare are the ones on
    /// disk on every platform.
    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let setup = [
            &["init", "-q", "-b", "main"][..],
            &["config", "user.email", "t@t"],
            &["config", "user.name", "t"],
            &["config", "core.autocrlf", "false"],
        ];
        for args in setup {
            git(dir.path(), args).unwrap();
        }
        dir
    }

    fn commit_everything(dir: &Path, message: &str) {
        git(dir, &["add", "-A"]).unwrap();
        git(dir, &["commit", "-q", "-m", message]).unwrap();
    }

    #[test]
    fn pull_fast_forwards_and_says_when_there_was_nothing() {
        let origin = tempfile::tempdir().unwrap();
        git(origin.path(), &["init", "-q", "--bare", "-b", "main"]).unwrap();
        let ours = repo();
        std::fs::write(ours.path().join("a.txt"), "one").unwrap();
        commit_everything(ours.path(), "one");
        git(ours.path(), &["remote", "add", "origin", &origin.path().to_string_lossy()]).unwrap();
        git(ours.path(), &["push", "-q", "-u", "origin", "main"]).unwrap();
        let theirs = tempfile::tempdir().unwrap();
        git(theirs.path(), &["clone", "-q", &origin.path().to_string_lossy(), "."]).unwrap();
        for args in [&["config", "user.email", "t@t"][..], &["config", "user.name", "t"]] {
            git(theirs.path(), args).unwrap();
        }
        std::fs::write(theirs.path().join("b.txt"), "two").unwrap();
        commit_everything(theirs.path(), "two");
        git(theirs.path(), &["push", "-q"]).unwrap();

        assert_eq!(pull_branch(ours.path()).unwrap(), "Pulled main");
        assert!(ours.path().join("b.txt").exists());
        assert_eq!(pull_branch(ours.path()).unwrap(), "main is up to date");
    }

    #[test]
    fn porcelain_entries_become_the_files_a_client_shows() {
        let porcelain = "## main...origin/main [ahead 2, behind 1]\0 M a.txt\0R  b.txt\0a.txt\0?? d/x.txt\0";
        let status = parse_status(porcelain);
        assert_eq!(status.branch.as_deref(), Some("main"));
        assert_eq!(status.upstream.as_deref(), Some("origin/main"));
        assert_eq!((status.ahead, status.behind), (2, 1));
        let listed: Vec<(&str, &str)> = status.files.iter().map(|file| (file.path.as_str(), file.status.as_str())).collect();
        // The rename lists the name it went to, not the one it came from.
        assert_eq!(listed, [("a.txt", " M"), ("b.txt", "R "), ("d/x.txt", "??")]);
    }

    #[test]
    fn the_branch_header_reads_ahead_behind_and_gone_upstreams() {
        assert_eq!(parse_branch("main"), (Some("main".into()), None, 0, 0));
        assert_eq!(parse_branch("No commits yet on main"), (Some("main".into()), None, 0, 0));
        assert_eq!(parse_branch("HEAD (no branch)"), (None, None, 0, 0));
        assert_eq!(parse_branch("main...origin/main [gone]"), (Some("main".into()), None, 0, 0));
        assert_eq!(parse_branch("feat/x...origin/feat/x [ahead 2, behind 3]"), (Some("feat/x".into()), Some("origin/feat/x".into()), 2, 3));
    }

    #[test]
    fn numstat_counts_lines_and_keeps_a_renames_new_name() {
        // One literal per entry: `\00` would read as an octal escape rather than a NUL and a zero.
        let counts = numstat(concat!("3\t1\ta.txt\0", "-\t-\tbin.dat\0", "0\t0\t\0", "old.txt\0new.txt\0"));
        assert_eq!(counts["a.txt"], (3, 1), "a text file counts its lines");
        assert_eq!(counts["bin.dat"], (0, 0), "a binary file's dashes count as nothing");
        assert_eq!(counts["new.txt"], (0, 0));
        assert!(!counts.contains_key("old.txt"));
    }

    #[test]
    fn status_lists_changed_and_new_files_with_their_line_counts() {
        let dir = repo();
        let root = dir.path();
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        commit_everything(root, "one");
        std::fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("sub/new.txt"), "hello\nworld\n").unwrap();

        let status = status(root).unwrap();
        assert_eq!((status.branch.as_deref(), status.upstream.as_deref()), (Some("main"), None));
        assert_eq!((status.ahead, status.behind), (0, 0));
        let file = |path: &str| status.files.iter().find(|file| file.path == path).unwrap();
        assert_eq!((file("a.txt").status.as_str(), file("a.txt").added, file("a.txt").removed), (" M", 1, 0));
        // A file git has never seen is listed one by one, and its own lines are what it adds.
        assert_eq!((file("sub/new.txt").status.as_str(), file("sub/new.txt").added), ("??", 2));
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
        assert_eq!(files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(), ["a.txt", "bin.dat", "new.txt"]);
        let changed = &files[0];
        assert_eq!((changed.old.as_deref(), changed.new.as_deref()), (Some("one\n"), Some("one\ntwo\n")));
        assert!(!changed.binary && changed.old_path.is_none());
        assert!(files[1].binary && files[1].old.is_none() && files[1].new.is_none(), "a binary file carries no text");
        assert_eq!((files[2].old.as_deref(), files[2].new.as_deref()), (None, Some("hello\n")), "a new file has no earlier side");

        assert_eq!(diffs(root, Range::Unstaged, Some("a.txt")).unwrap().len(), 1, "a path narrows the diff to it");

        // Staged: HEAD is the earlier side and the index the later one.
        git(root, &["add", "-A"]).unwrap();
        let staged = diffs(root, Range::Staged, None).unwrap();
        assert_eq!(staged[0].old.as_deref(), Some("one\n"));
        assert_eq!(staged[0].new.as_deref(), Some("one\ntwo\n"));
        assert!(diffs(root, Range::Unstaged, None).unwrap().is_empty(), "nothing is left unstaged");
    }

    #[test]
    fn a_diff_between_two_snapshots_reads_each_one() {
        let dir = repo();
        let root = dir.path();
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        commit_everything(root, "one");
        let before = snapshot::take(root, "s-1").unwrap();
        std::fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
        let after = snapshot::take(root, "s-2").unwrap();

        let files = diffs(root, Range::Between(&before, &after), None).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!((files[0].old.as_deref(), files[0].new.as_deref()), (Some("one\n"), Some("one\ntwo\n")));
    }

    fn checkpoint(ordinal: u32, git_ref: &str) -> Checkpoint {
        Checkpoint { ordinal, git_ref: git_ref.into(), entry_index: 0, created_at: 0, prompt: String::new() }
    }

    #[test]
    fn a_turn_is_compared_with_the_next_turns_snapshot_or_with_the_working_tree() {
        let checkpoints = [checkpoint(1, "a"), checkpoint(2, "b"), checkpoint(4, "d")];
        assert_eq!(checkpoint_span(&checkpoints, 1), Some(("a".into(), Some("b".into()))));
        assert_eq!(checkpoint_span(&checkpoints, 2), Some(("b".into(), Some("d".into()))), "the next one in order, not ordinal + 1");
        assert_eq!(checkpoint_span(&checkpoints, 4), Some(("d".into(), None)), "the latest turn's changes are in the working tree");
        assert_eq!(checkpoint_span(&checkpoints, 3), None);
        assert_eq!(checkpoint_span(&[], 1), None);
    }

    #[test]
    fn paths_may_not_climb_out_of_the_folder_they_are_in() {
        assert_eq!(relative("src/a.rs").unwrap(), "src/a.rs");
        assert_eq!(relative("./src/").unwrap(), "src");
        for outside in ["../a", "src/../../a", "/etc/passwd", "", "  "] {
            assert!(relative(outside).is_err(), "{outside}");
        }
    }

    #[test]
    fn a_long_text_is_cut_on_a_character_boundary() {
        let text = "é".repeat(MAX_PROMPT);
        assert!(shortened(&text).len() <= MAX_PROMPT);
        assert!(text.starts_with(shortened(&text)));
        assert_eq!(shortened("short"), "short");
    }

    #[test]
    fn a_fenced_message_loses_its_fence() {
        assert_eq!(cleaned("```\nAdd the thing\n\nwhy\n```\n").as_deref(), Some("Add the thing\n\nwhy"));
        assert_eq!(cleaned("  Fix it \n").as_deref(), Some("Fix it"));
        assert_eq!(cleaned("```\n```"), None);
    }

    #[test]
    fn a_session_id_becomes_a_branch_and_folder_name() {
        assert_eq!(short_id("0192a4c8-1234-7abc-9def-0123456789ab"), "0192a4c8");
        assert_eq!(short_id("!"), "session");
    }

    #[tokio::test]
    async fn switching_to_a_name_that_reads_as_an_option_is_a_bad_request() {
        crate::datadir::use_throwaway_folders();
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().join("data")).unwrap();
        // A folder inside the host's data folder is one it may work in, so only the name is in question.
        let work = dir.path().join("data/work");
        std::fs::create_dir(&work).unwrap();
        let params = |branch: &str, create: bool| json!({ "cwd": work, "branch": branch, "create": create });

        for create in [false, true] {
            for name in ["--orphan=x", "--discard-changes", "-f"] {
                let error = call(&host, "git.switch", params(name, create)).await.unwrap_err();
                assert_eq!(error.code, ErrorCode::BadRequest, "{name}");
                assert_eq!(error.message, format!("“{name}” is not a valid branch name."));
            }
        }
        // A name git could take gets as far as git, which fails only because there is no repository here.
        let error = call(&host, "git.switch", params("main", false)).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Failed, "{}", error.message);
    }

    #[tokio::test]
    async fn a_session_gets_a_worktree_on_a_branch_of_its_own() {
        crate::datadir::use_throwaway_folders();
        let dir = repo();
        let root = dunce::canonicalize(dir.path()).unwrap();
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        commit_everything(&root, "one");

        let folder = create_worktree(&root, "0192a4c8-1234-7abc-9def-0123456789ab").await.unwrap();
        assert!(folder.is_dir(), "{}", folder.display());
        assert_eq!(folder.file_name().unwrap(), "m4code-0192a4c8");
        assert_eq!(git(&folder, &["branch", "--show-current"]).unwrap().trim(), "m4code/0192a4c8");
        assert!(folder.join("a.txt").is_file(), "the branch starts from what the user has checked out");
        // A retried call finds the worktree it made the first time.
        assert_eq!(create_worktree(&root, "0192a4c8-1234-7abc-9def-0123456789ab").await.unwrap(), folder);
    }

    #[tokio::test]
    async fn a_folder_without_commits_has_no_worktree_to_branch_from() {
        crate::datadir::use_throwaway_folders();
        let dir = repo();
        let error = create_worktree(dir.path(), "0192a4c8-1234-7abc-9def-0123456789ab").await.unwrap_err();
        assert_eq!(error, "A worktree can't be made: the folder has no commits yet.");
    }
}

