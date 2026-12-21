//! Git worktrees for sessions: listing a project's
//! working trees, moving a session between them, and removing them. Git's side is `git/worktree.rs`.
//!
//! A session moves the way a handoff does: its actor stops, the row takes the new folder, and the actor starts again
//! there, resuming the same harness session. A harness that bound its session to the old folder (a Claude transcript
//! that recorded a worktree of its own) starts a fresh one, seeded with the conversation, and so does any harness
//! that cannot reopen the session in the new folder.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

use super::Host;
use super::rpc::{HANDOFF_PATIENCE, HANDOFF_POLL, turn_ends};
use crate::git::worktree::{self, Base};
use crate::git::{GitInfo, detect};
use crate::harness::thread::Entry;
use crate::platform::path_key;
use crate::protocol::{
    ErrorCode, Event, RpcError, StoredWorktree, ThreadStatus, ThreadSummary, WorktreeBase, WorktreeInfo, WorktreeLeftovers, WorktreeList,
    WorktreeSession, WorktreeSwitch,
};

const BUSY: &str = "Wait until the session finishes, then switch.";
/// How long a session that was just stopped, and what it started, get to let go of a folder before removal fails.
const REMOVE_GRACE: Duration = Duration::from_secs(3);

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "worktrees.list" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
            }
            let P { cwd } = parse(params)?;
            let cwd = PathBuf::from(cwd);
            guard(host, &cwd)?;
            let threads = host.db.threads();
            let list = blocking(move || list(&cwd, &threads)).await?;
            Ok(serde_json::to_value(list)?)
        }
        "worktrees.inspect" => {
            let Folder { folder, main_checkout } = parse(params)?;
            guard(host, &folder)?;
            if let Some(main) = &main_checkout {
                guard(host, main)?;
            }
            let running = busy_in(host, &folder);
            let found = blocking(move || {
                let main = main_of(&folder, main_checkout.as_deref())?;
                let left = if folder.is_dir() { worktree::leftovers(&folder)? } else { worktree::Leftovers::default() };
                Ok(WorktreeLeftovers {
                    folder: folder.to_string_lossy().into_owned(),
                    files: left.files as u32,
                    unpushed: left.unpushed as u32,
                    created_by_m4code: worktree::created_by_m4code(&main, &folder),
                    running,
                })
            })
            .await?;
            Ok(serde_json::to_value(found)?)
        }
        "worktrees.remove" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P {
                folder: PathBuf,
                main_checkout: Option<PathBuf>,
                #[serde(default)]
                discard: bool,
            }
            let P { folder, main_checkout, discard } = parse(params)?;
            guard(host, &folder)?;
            if let Some(main) = &main_checkout {
                guard(host, main)?;
            }
            Ok(Value::String(remove(host, folder, main_checkout, if discard { Losing::Everything } else { Losing::NoChanges }).await?))
        }
        "worktrees.stored" => {
            let threads = host.db.threads();
            let found = blocking(move || Ok(stored(&threads))).await?;
            Ok(serde_json::to_value(found)?)
        }
        "worktrees.deleteUnlisted" => {
            let Folder { folder, .. } = parse(params)?;
            guard(host, &folder)?;
            vacate(host, &folder).await?;
            let message = blocking(move || worktree::delete_unlisted(&folder)).await?;
            Ok(Value::String(message))
        }
        "worktrees.switch" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P {
                thread_id: String,
                #[serde(default)]
                worktree: String,
                #[serde(default)]
                base: WorktreeBase,
                #[serde(default)]
                force: bool,
            }
            let P { thread_id, worktree, base, force } = parse(params)?;
            let done = switch(host, &thread_id, &worktree, base, force).await?;
            Ok(serde_json::to_value(done)?)
        }
        other => Err(super::workers::unsupported(other)),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Folder {
    folder: PathBuf,
    #[serde(default)]
    main_checkout: Option<PathBuf>,
}

/// A folder a client named, refused when it is outside the folders this host works in (its projects, home and data
/// folder, where m4code keeps its worktrees). A folder that is gone is judged by its parent inside `allowed_path`.
fn guard(host: &Host, folder: &Path) -> Result<(), RpcError> {
    let path = std::path::absolute(folder).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("{}: {e}", folder.display())))?;
    if host.allowed_path(&path) {
        Ok(())
    } else {
        Err(RpcError::new(ErrorCode::Forbidden, format!("{} is outside the folders this host may work in.", path.display())))
    }
}

fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))
}

async fn blocking<T: Send + 'static>(job: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, RpcError> {
    tokio::task::spawn_blocking(job)
        .await
        .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
        .map_err(|e| RpcError::new(ErrorCode::Failed, e))
}

fn name_of(folder: &Path) -> String {
    folder.file_name().map_or_else(|| folder.to_string_lossy().into_owned(), |n| n.to_string_lossy().into_owned())
}

pub fn base_of(base: WorktreeBase) -> Base {
    match base {
        WorktreeBase::Main => Base::Main,
        WorktreeBase::Current => Base::Current,
    }
}

fn is_busy(status: ThreadStatus) -> bool {
    matches!(status, ThreadStatus::Working | ThreadStatus::Starting | ThreadStatus::NeedsYou)
}

/// Whether `cwd` is in the working tree `folder` of the repository, not in another one nested inside it.
fn same_folder(git: &GitInfo, cwd: &Path, folder: &Path) -> bool {
    git.folder_of(cwd).is_some_and(|f| path_key(f) == path_key(folder))
}

fn session_of(thread: &ThreadSummary) -> WorktreeSession {
    WorktreeSession { id: thread.id.clone(), title: thread.title.clone(), status: thread.status }
}

/// The sessions in the list (no subagents, nothing archived) whose folder is the working tree `folder`.
fn sessions_in(threads: &[ThreadSummary], folder: &Path, git: Option<&GitInfo>) -> Vec<WorktreeSession> {
    threads
        .iter()
        .filter(|t| t.parent_id.is_none() && t.archived_at.is_none())
        .filter(|t| match git {
            Some(git) => same_folder(git, Path::new(&t.cwd), folder),
            None => crate::platform::is_same_or_under(Path::new(&t.cwd), folder),
        })
        .map(session_of)
        .collect()
}

/// Sessions with a live agent in `folder`, busy or not.
fn live_in(host: &Host, folder: &Path) -> Vec<ThreadSummary> {
    host.db
        .threads()
        .into_iter()
        .filter(|t| host.running_session(&t.id).is_some())
        .filter(|t| crate::platform::is_same_or_under(Path::new(&t.cwd), folder))
        .collect()
}

/// A session mid-turn in `folder`, which has to finish, leave or stop before the folder can go. An idle agent (say,
/// of a session marked done) does not count: removal stops it.
fn busy_in(host: &Host, folder: &Path) -> Option<WorktreeSession> {
    live_in(host, folder).into_iter().filter(|t| is_busy(t.status)).max_by_key(|t| t.last_activity).map(|t| session_of(&t))
}

/// Make `folder` free to delete: refused while a session works there, else every idle agent in it is stopped.
async fn vacate(host: &Host, folder: &Path) -> Result<(), RpcError> {
    if let Some(session) = busy_in(host, folder) {
        return Err(RpcError::new(ErrorCode::Conflict, in_use(&session, folder)));
    }
    let idle: Vec<String> = live_in(host, folder).into_iter().map(|t| t.id).collect();
    if !host.stop_sessions(&idle, Duration::from_secs(5)).await {
        return Err(RpcError::new(ErrorCode::Conflict, "A session in this worktree did not stop. Try again in a moment."));
    }
    Ok(())
}

fn in_use(session: &WorktreeSession, folder: &Path) -> String {
    format!("“{}” is in {}. Switch it to another worktree, or stop it, first.", session.title, name_of(folder))
}

/// The repository's main checkout for `folder`: the one the client named, else what git says.
fn main_of(folder: &Path, named: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(main) = named {
        return Ok(main.to_path_buf());
    }
    let git = detect(folder).ok_or_else(|| format!("{} is not in a git repository.", folder.display()))?;
    Ok(git.main_checkout().to_path_buf())
}

// ---- listing -------------------------------------------------------------------------------------------------------

/// The working trees of the repository holding `cwd`, the main checkout first. Blocking.
pub fn list(cwd: &Path, threads: &[ThreadSummary]) -> Result<WorktreeList, String> {
    let git = detect(cwd).ok_or_else(|| format!("{} is not in a git repository.", cwd.display()))?;
    let main = git.main_checkout().to_path_buf();
    let here = git.folder_of(cwd).map(path_key);
    let mut worktrees: Vec<WorktreeInfo> = worktree::folders(&git)
        .into_iter()
        .map(|folder| WorktreeInfo {
            folder: folder.to_string_lossy().into_owned(),
            label: worktree::label(&git, folder).unwrap_or_else(|| name_of(folder)),
            branch: git.branch_in(folder).map(str::to_string),
            main: git.is_main(folder),
            current: here.as_deref() == Some(path_key(folder).as_str()),
            missing: !folder.is_dir(),
            created_by_m4code: worktree::created_by_m4code(&main, folder),
            sessions: sessions_in(threads, folder, Some(&git)),
        })
        .collect();
    // Git still lists a worktree whose folder was deleted; `detect` skips it, so it is added from git's own listing.
    if let Ok(branches) = crate::git::commit::branches(&main) {
        for path in branches.worktree_paths {
            if worktrees.iter().any(|w| path_key(Path::new(&w.folder)) == path_key(&path)) {
                continue;
            }
            let branch = branches.elsewhere.iter().find(|held| path_key(&held.folder) == path_key(&path)).map(|held| held.branch.clone());
            worktrees.push(WorktreeInfo {
                folder: path.to_string_lossy().into_owned(),
                label: name_of(&path),
                branch,
                main: false,
                current: false,
                missing: !path.is_dir(),
                created_by_m4code: worktree::in_store(&main, &path),
                sessions: sessions_in(threads, &path, None),
            });
        }
    }
    let cannot_create = worktree::source(Some(&git)).err().map(|why| format!("A worktree can't be made: the project {why}."));
    let suggested_name = worktree::generate_name(uuid::Uuid::new_v4().as_u128(), worktree::name_taken(&main));
    Ok(WorktreeList { main_checkout: main.to_string_lossy().into_owned(), worktrees, cannot_create, suggested_name })
}

/// Every worktree folder in m4code's data folder, for Settings. Blocking.
fn stored(threads: &[ThreadSummary]) -> Vec<StoredWorktree> {
    worktree::stored()
        .into_iter()
        .map(|found| {
            let branch = found.main_checkout.as_ref().and_then(|_| detect(&found.folder)).and_then(|git| git.branch);
            StoredWorktree {
                name: name_of(&found.folder),
                sessions: sessions_in(threads, &found.folder, None),
                folder: found.folder.to_string_lossy().into_owned(),
                main_checkout: found.main_checkout.map(|main| main.to_string_lossy().into_owned()),
                branch,
            }
        })
        .collect()
}

// ---- switching -----------------------------------------------------------------------------------------------------

/// Where a session is going, worked out before anything changes.
struct Plan {
    git: GitInfo,
    from: PathBuf,
    target: worktree::Target,
}

/// Resolve `wanted` for a session in `cwd`: a folder the repository lists, `main`, an existing worktree's name, a new
/// name, or nothing for a new worktree with a made-up name. Blocking.
fn plan(cwd: &Path, wanted: &str) -> Result<Plan, String> {
    let git = detect(cwd).ok_or("This session's folder is not in a git repository, so it has no worktrees.")?;
    let from = git.folder_of(cwd).unwrap_or(cwd).to_path_buf();
    let wanted = wanted.trim();
    let listed = worktree::folders(&git).into_iter().find(|folder| !wanted.is_empty() && path_key(folder) == path_key(Path::new(wanted)));
    let target = match listed {
        Some(folder) if path_key(folder) == path_key(&from) => return Err("This session is already in that worktree.".into()),
        Some(folder) => worktree::Target { folder: folder.to_path_buf(), new: false },
        None if wanted.is_empty() => {
            let main = worktree::source(Some(&git)).map_err(|why| format!("A new worktree can't be made: the project {why}."))?;
            let name = worktree::generate_name(uuid::Uuid::new_v4().as_u128(), worktree::name_taken(main));
            worktree::Target { folder: worktree::folder(main, &name), new: true }
        }
        None => worktree::resolve(&git, cwd, wanted)?,
    };
    Ok(Plan { git, from, target })
}

/// The folder a new session in `cwd` starts in for `wanted` (as `plan` reads it), made from `base` when it is new.
/// Blocking.
pub fn start_in(cwd: &Path, wanted: &str, base: Base) -> Result<PathBuf, String> {
    let plan = plan(cwd, wanted)?;
    if plan.target.new {
        worktree::add(plan.git.main_checkout(), &plan.target.folder, base).map_err(|why| format!("Couldn't make the worktree: {}", why.trim()))?;
    }
    Ok(plan.target.folder)
}

/// Move session `id` into the worktree `wanted` names (see `plan`). Without `force`, a session that would leave
/// uncommitted files behind answers `Uncommitted` and nothing moves.
pub async fn switch(host: &Arc<Host>, id: &str, wanted: &str, base: WorktreeBase, force: bool) -> Result<WorktreeSwitch, RpcError> {
    let thread = host.db.thread(id).ok_or_else(|| RpcError::new(ErrorCode::NotFound, "No such thread."))?;
    if is_busy(thread.status) {
        return Err(RpcError::new(ErrorCode::Conflict, BUSY));
    }
    let cwd = PathBuf::from(&thread.cwd);
    let wanted = wanted.to_string();
    let plan = blocking(move || plan(&cwd, &wanted)).await?;
    let from = plan.from.clone();
    let uncommitted = blocking(move || Ok(worktree::uncommitted(&from).unwrap_or(0))).await?;
    if uncommitted > 0 && !force {
        return Ok(WorktreeSwitch::Uncommitted { files: uncommitted as u32, from: label_of(&plan.git, &plan.from) });
    }
    let Plan { git, from, target } = plan;
    let main = git.main_checkout().to_path_buf();
    if target.new {
        let (main, folder) = (main.clone(), target.folder.clone());
        blocking(move || worktree::add(&main, &folder, base_of(base)).map_err(|why| format!("Couldn't make the worktree: {}", why.trim()))).await?;
    }
    // A harness that wrote a worktree of its own into its session cannot resume it elsewhere.
    let hooks = &thread.harness.adapter().worktree;
    let session_id = host.db.session_id(id);
    let (inspect, can_resume) = (hooks.inspect, hooks.can_resume);
    let can_resume = match session_id.clone() {
        Some(session) => blocking(move || Ok(inspect(&session).1.is_none_or(|transcript| can_resume(&transcript).unwrap_or(false)))).await?,
        None => true,
    };
    // A turn may have started while the checks or worktree creation ran; a busy session keeps its folder.
    if host.db.thread(id).is_some_and(|t| is_busy(t.status)) {
        return Err(RpcError::new(ErrorCode::Conflict, BUSY));
    }
    let was_running = host.running_session(id).is_some();
    if !host.stop_session(id, Duration::from_secs(5)).await {
        return Err(RpcError::new(ErrorCode::Conflict, "The running session did not stop. Try again in a moment."));
    }
    let folder = target.folder.to_string_lossy().into_owned();
    let is_main = path_key(&target.folder) == path_key(&main);
    host.db.set_folder(id, &folder, (!is_main).then_some(folder.as_str()));
    if !can_resume && session_id.is_some() {
        host.db.set_session_id(id, None);
        let seed = !host.db.entries(id).is_empty();
        host.db.update_thread_meta(id, |meta| meta["seedHistory"] = json!(seed));
    }
    let label = if is_main { "main checkout".to_string() } else { name_of(&target.folder) };
    let target_folder = target.folder.clone();
    let branch = blocking(move || Ok(detect(&target_folder).and_then(|git| git.branch))).await?;
    let made = if target.new { "a new worktree" } else { "worktree" };
    let notice = match (is_main, branch) {
        (true, _) => format!("Moved from {} back to the main checkout.", label_of(&git, &from)),
        (false, Some(branch)) => format!("Moved into {made} {label}, on branch {branch}."),
        (false, None) => format!("Moved into {made} {label}."),
    };
    // The boundary keeps the earlier entries' relative paths on the folder they were written in.
    add_entries(host, id, vec![Entry::WorkspaceBoundary(from), Entry::notice(notice, false)]);
    host.publish_row(id);
    if was_running {
        host.session(id);
    }
    Ok(WorktreeSwitch::Switched { folder, label })
}

fn label_of(git: &GitInfo, folder: &Path) -> String {
    worktree::label(git, folder).unwrap_or_else(|| name_of(folder))
}

/// A line in the conversation: routed through the live actor when one is running so its entry list stays in sync.
fn add_notice(host: &Host, id: &str, text: String) {
    if let Some(session) = host.running_session(id) {
        session.send(super::session::Command::Notice(text));
        return;
    }
    add_entries(host, id, vec![Entry::notice(text, false)]);
}

/// Entries at the end of a stopped session's conversation.
fn add_entries(host: &Host, id: &str, added: Vec<Entry>) {
    let mut entries = host.db.entries(id);
    let start = entries.len();
    entries.extend(added);
    let len = entries.len();
    let changed: Vec<(usize, &Entry)> = entries.iter().enumerate().skip(start).collect();
    host.db.save_entries(id, &changed, len);
    for (index, entry) in entries.iter().enumerate().skip(start) {
        host.publish_thread(Event::Entry { thread_id: id.to_string(), index: index as u32, entry: entry.clone(), origin: None }, id);
    }
}

/// `switch_worktree`, the model's own tool: checked now, done once the turn that asked for it ends, since the switch
/// stops the agent and the tool's answer has to reach it first. Uncommitted files stay behind, as the model asked.
pub async fn switch_after_turn(host: &Arc<Host>, id: &str, wanted: &str, base: WorktreeBase) -> Result<String, String> {
    let thread = host.db.thread(id).ok_or("m4code doesn't know this session.")?;
    let (cwd, typed) = (PathBuf::from(&thread.cwd), wanted.to_string());
    let plan = tokio::task::spawn_blocking(move || plan(&cwd, &typed)).await.map_err(|e| e.to_string())??;
    let name = if path_key(&plan.target.folder) == path_key(plan.git.main_checkout()) { "the main checkout".to_string() } else { name_of(&plan.target.folder) };
    // An existing worktree goes by its folder, while a new one keeps the typed name so `switch` creates it.
    let target = if plan.target.new { wanted.trim().to_string() } else { plan.target.folder.to_string_lossy().into_owned() };
    let (host, id) = (host.clone(), id.to_string());
    // Nothing queued may start in the old folder between this turn and the switch.
    host.hold_queue(&id);
    tokio::spawn(async move {
        let status = || host.db.thread(&id).map(|thread| thread.status);
        let ended = turn_ends(HANDOFF_PATIENCE, HANDOFF_POLL, status).await;
        let outcome = if ended { Some(switch(&host, &id, &target, base, true).await) } else { None };
        match outcome {
            // The agent ended its turn only so the move could happen; it carries on in the new folder silently.
            Some(Ok(WorktreeSwitch::Switched { folder, label })) => {
                let text = format!("[m4code notice] This session now works in {label} ({folder}). Continue the task where you left off.");
                let message = crate::protocol::QueuedMessage { id: uuid::Uuid::now_v7().to_string(), text, attachments: vec![], created_at: crate::store::db::now_ms(), origin: None };
                if !host.session(&id).send(super::session::Command::Release(Some(message))) {
                    host.release_queue(&id);
                }
                return;
            }
            Some(Err(why)) => {
                add_notice(&host, &id, format!("Couldn't switch worktrees: {}", why.message));
                host.publish_row(&id);
            }
            Some(Ok(WorktreeSwitch::Uncommitted { .. })) | None => {}
        }
        if !host.running_session(&id).is_some_and(|session| session.send(super::session::Command::Release(None))) {
            host.release_queue(&id);
        }
    });
    let made = if plan.target.new { "makes the worktree and " } else { "" };
    Ok(format!(
        "m4code {made}moves this session to {name} as soon as your turn ends, so end your turn now: reply in one line and make no more tool calls. m4code then restarts you there with a message to continue, so you keep working on the task in the new folder."
    ))
}

/// `list_worktrees`, the model's own tool: one line per working tree of this session's repository.
pub async fn describe(host: &Arc<Host>, id: &str) -> Result<String, String> {
    let thread = host.db.thread(id).ok_or("m4code doesn't know this session.")?;
    let cwd = PathBuf::from(&thread.cwd);
    let threads = host.db.threads();
    let list = tokio::task::spawn_blocking(move || list(&cwd, &threads)).await.map_err(|e| e.to_string())??;
    let lines: Vec<String> = list
        .worktrees
        .iter()
        .map(|w| {
            let name = if w.main { "main".to_string() } else { w.label.clone() };
            let branch = w.branch.as_deref().map_or(String::new(), |b| format!(" · branch {b}"));
            let here = if w.current { " · this session is here" } else { "" };
            let missing = if w.missing { " · folder missing" } else { "" };
            let others = w.sessions.iter().filter(|s| s.id != id).count();
            let others = match others {
                0 => String::new(),
                1 => " · 1 other session".to_string(),
                n => format!(" · {n} other sessions"),
            };
            format!("- {name}{branch}{here}{missing}{others} · {}", w.folder)
        })
        .collect();
    let create = match &list.cannot_create {
        Some(why) => why.clone(),
        None => format!("Pass one of these names, `main`, or a new name such as {} to switch_worktree.", list.suggested_name),
    };
    Ok(format!("{}\n{create}", lines.join("\n")))
}

// ---- removing ------------------------------------------------------------------------------------------------------

/// What removing a worktree may delete along with it.
#[derive(Clone, Copy)]
enum Losing {
    /// Changed and new files, as the user chose.
    Everything,
    /// Nothing git knows to be new: it refuses instead.
    NoChanges,
    /// Nothing at all, as nobody was asked: looked at again once the sessions in it have stopped.
    Nothing { pull_merged: bool },
}

async fn remove(host: &Arc<Host>, folder: PathBuf, main_checkout: Option<PathBuf>, losing: Losing) -> Result<String, RpcError> {
    vacate(host, &folder).await?;
    let (dir, named) = (folder.clone(), main_checkout.clone());
    let (main, message) = blocking(move || {
        let main = main_of(&dir, named.as_deref())?;
        if !dir.is_dir() {
            // Git lists it, but the folder is gone: only git's record is left to drop.
            crate::git::commit::prune_worktrees(&main)?;
            return Ok((main, format!("Removed the missing worktree {}.", name_of(&dir))));
        }
        let discard = match losing {
            Losing::Everything => true,
            Losing::NoChanges => false,
            Losing::Nothing { pull_merged } => {
                if !worktree::merged(&main, &dir, pull_merged)? || !worktree::ignored_only_here(&main, &dir)?.is_empty() {
                    return Err("something in it changed.".to_string());
                }
                // Only files under `.claude/` can be left (`merged` checked), and those are the agent's, not the user's.
                worktree::leftovers(&dir)?.files > 0
            }
        };
        let message = worktree::remove(&main, &dir, discard, REMOVE_GRACE)?;
        Ok((main, message))
    })
    .await?;
    // Sessions that worked there go back to the main checkout, so they can still be opened.
    for thread in host.db.threads().into_iter().filter(|t| crate::platform::is_same_or_under(Path::new(&t.cwd), &folder)) {
        host.db.set_folder(&thread.id, &main.to_string_lossy(), None);
        host.publish_row(&thread.id);
    }
    Ok(message)
}

/// A session just archived, with `remove_merged_worktrees` on: the worktree m4code made for it goes, without asking,
/// once no other open session is in it and nothing in it would be lost. That is: no changed files, no ignored ones that
/// exist nowhere else (an `.env.local`), and its commits are on the default branch, or a pull request attached to the session merged (a squash merge leaves no commits behind).
pub async fn remove_if_merged(host: &Arc<Host>, id: &str) {
    if !host.settings().remove_merged_worktrees {
        return;
    }
    let Some(thread) = host.db.thread(id) else { return };
    let cwd = PathBuf::from(&thread.cwd);
    let open_elsewhere = |folder: &Path| {
        host.db.threads().iter().any(|t| {
            t.id != id && t.parent_id.is_none() && t.archived_at.is_none() && crate::platform::is_same_or_under(Path::new(&t.cwd), folder)
        })
    };
    let pull_merged = host.db.attached_github(id).iter().any(|a| a.pull && a.repo.is_none() && a.state == Some(crate::protocol::github::GithubState::Merged));
    let found = blocking(move || {
        let Some(git) = detect(&cwd) else { return Ok(None) };
        let (main, folder) = (git.main_checkout().to_path_buf(), git.folder_of(&cwd).unwrap_or(&cwd).to_path_buf());
        if git.is_main(&folder) || !worktree::created_by_m4code(&main, &folder) || !worktree::merged(&main, &folder, pull_merged)? {
            return Ok(None);
        }
        let ignored = worktree::ignored_only_here(&main, &folder)?;
        Ok(Some((main, folder, ignored)))
    })
    .await;
    let Ok(Some((main, folder, ignored))) = found else { return };
    if open_elsewhere(&folder) || host.db.thread(id).is_none_or(|current| current.archived_at.is_none() || current.cwd != thread.cwd) {
        return;
    }
    if let Some(first) = ignored.first() {
        let more = if ignored.len() > 1 { format!(" and {} more", ignored.len() - 1) } else { String::new() };
        add_notice(host, id, format!("Archived with its changes merged. Kept the worktree {}: git ignores files in it that exist nowhere else ({first}{more}).", name_of(&folder)));
        host.publish_row(id);
        return;
    }
    let text = match remove(host, folder, Some(main), Losing::Nothing { pull_merged }).await {
        Ok(message) => format!("Archived with its changes merged. {message}"),
        Err(why) => format!("Couldn't remove the merged worktree: {}", why.message),
    };
    add_notice(host, id, text);
    host.publish_row(id);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git").args(args).current_dir(dir).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q", "-b", "main"]);
        git(root, &["config", "user.email", "t@t"]);
        git(root, &["config", "user.name", "t"]);
        std::fs::write(root.join("a.txt"), "a").unwrap();
        git(root, &["add", "."]);
        git(root, &["commit", "-q", "-m", "first"]);
        dir
    }

    #[tokio::test]
    async fn a_session_moves_into_a_new_worktree_asks_about_files_left_behind_and_comes_home() {
        crate::datadir::use_throwaway_folders();
        let dir = repo();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let data = tempfile::tempdir().unwrap();
        let host = Host::open(data.path().to_path_buf()).unwrap();
        let thread = ThreadSummary { id: "t".into(), cwd: root.to_string_lossy().into_owned(), title: "work".into(), ..Default::default() };
        host.db.insert_thread(&thread).unwrap();
        // The repository is a project, so the host works in it wherever the system keeps temporary folders.
        host.db.add_project(&root.to_string_lossy(), "repo", true).unwrap();

        // Into a new worktree, named by the user.
        let moved = switch(&host, "t", "fix-login", WorktreeBase::Current, false).await.unwrap();
        let WorktreeSwitch::Switched { folder, label } = moved else { panic!("{moved:?}") };
        assert_eq!(label, "fix-login");
        let folder = PathBuf::from(folder);
        assert!(folder.join("a.txt").is_file());
        let row = host.db.thread("t").unwrap();
        assert_eq!(path_key(Path::new(&row.cwd)), path_key(&folder));
        assert_eq!(row.worktree.as_deref().map(|w| path_key(Path::new(w))), Some(path_key(&folder)));
        let entries = host.db.entries("t");
        assert!(matches!(&entries[0], Entry::WorkspaceBoundary(old) if path_key(old) == path_key(&root)));
        assert!(matches!(&entries[1], Entry::Notice { text, .. } if text == "Moved into a new worktree fix-login, on branch fix-login."), "{entries:?}");

        // A file left uncommitted there makes the way home a question, and nothing moves until it is answered.
        std::fs::write(folder.join("b.txt"), "b").unwrap();
        let asked = switch(&host, "t", "main", WorktreeBase::Main, false).await.unwrap();
        assert!(matches!(&asked, WorktreeSwitch::Uncommitted { files: 1, from } if from == "fix-login"), "{asked:?}");
        assert_eq!(path_key(Path::new(&host.db.thread("t").unwrap().cwd)), path_key(&folder));
        let home = switch(&host, "t", "main", WorktreeBase::Main, true).await.unwrap();
        assert!(matches!(home, WorktreeSwitch::Switched { ref label, .. } if label == "main checkout"));
        let row = host.db.thread("t").unwrap();
        assert_eq!(path_key(Path::new(&row.cwd)), path_key(&root));
        assert_eq!(row.worktree, None);

        // The worktree can go now that no session is in it; its file goes with it.
        let main = Some(root.clone());
        let left = call(&host, "worktrees.inspect", json!({"folder": folder, "mainCheckout": main})).await.unwrap();
        assert_eq!((left["files"].as_u64(), left["createdByM4code"].as_bool()), (Some(1), Some(true)));
        let message = remove(&host, folder.clone(), main, Losing::Everything).await.unwrap();
        assert!(message.starts_with("Removed worktree fix-login"), "{message}");
        assert!(!folder.exists());
    }

    #[tokio::test]
    async fn archiving_keeps_a_merged_worktree_whose_ignored_files_exist_nowhere_else() {
        crate::datadir::use_throwaway_folders();
        let dir = repo();
        let root = dunce::canonicalize(dir.path()).unwrap();
        std::fs::write(root.join(".gitignore"), ".env*\nnode_modules/\n").unwrap();
        std::fs::write(root.join(".env"), "SHARED=1").unwrap();
        git(&root, &["add", ".gitignore"]);
        git(&root, &["commit", "-q", "-m", "ignore"]);
        let data = tempfile::tempdir().unwrap();
        let host = Host::open(data.path().to_path_buf()).unwrap();
        host.db.insert_thread(&ThreadSummary { id: "t".into(), cwd: root.to_string_lossy().into_owned(), ..Default::default() }).unwrap();
        host.db.add_project(&root.to_string_lossy(), "repo", true).unwrap();
        let WorktreeSwitch::Switched { folder, .. } = switch(&host, "t", "keeps-env", WorktreeBase::Current, false).await.unwrap() else { panic!() };
        let folder = PathBuf::from(folder);
        std::fs::create_dir(folder.join("node_modules")).unwrap();
        std::fs::write(folder.join("node_modules/a.js"), "").unwrap();
        std::fs::write(folder.join(".env"), "SHARED=1").unwrap();
        std::fs::write(folder.join(".env.local"), "SECRET=1").unwrap();
        host.db.set_stamp("t", crate::store::db::Stamp::Archived, Some(1));

        remove_if_merged(&host, "t").await;
        assert_eq!(std::fs::read_to_string(folder.join(".env.local")).unwrap(), "SECRET=1");
        let last = host.db.entries("t").pop().unwrap();
        assert!(matches!(&last, Entry::Notice { text, .. } if text.contains("Kept the worktree keeps-env") && text.contains("(.env.local)")), "{last:?}");

        // What an install makes again, and a copy of the main checkout's own file, hold nothing back.
        std::fs::remove_file(folder.join(".env.local")).unwrap();
        remove_if_merged(&host, "t").await;
        assert!(!folder.exists());
    }

    #[tokio::test]
    async fn a_busy_session_keeps_its_folder() {
        crate::datadir::use_throwaway_folders();
        let dir = repo();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let data = tempfile::tempdir().unwrap();
        let host = Host::open(data.path().to_path_buf()).unwrap();
        let thread = ThreadSummary { id: "t".into(), cwd: root.to_string_lossy().into_owned(), status: ThreadStatus::Working, ..Default::default() };
        host.db.insert_thread(&thread).unwrap();
        let error = switch(&host, "t", "", WorktreeBase::Main, true).await.unwrap_err();
        assert_eq!(error.message, BUSY);
    }
}
