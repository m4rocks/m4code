//! Tracks GitHub items from live tools and the MCP helper, and keeps their titles and
//! states fresh via the user's `gh` CLI. Titles and states always come from GitHub, never from the model.

mod activity;
pub(super) use activity::observe;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::Host;
use crate::github::cli::{Gh, RepoRef};
use crate::github::model::State;
use crate::mcp::Attachment;
use crate::protocol::github::{AttachedGithub, GithubState};

/// How often the MCP attach folder is drained.
const PICKUP_TICK: Duration = Duration::from_millis(500);
/// Between full refreshes when every attached item already has a title and state.
const REFRESH_EVERY: Duration = Duration::from_secs(120);
/// Between retries while some item still has no answer from GitHub; doubles on each failed pass up to `REFRESH_EVERY`.
const RETRY_EVERY: Duration = Duration::from_secs(15);

type Ask = (String, PathBuf, Vec<(Option<String>, bool, u32)>);
type Answer = (String, Option<String>, bool, u32, String, GithubState);

fn retry_wait(failures: u32) -> Duration {
    RETRY_EVERY.saturating_mul(2u32.saturating_pow(failures.min(4))).min(REFRESH_EVERY)
}

fn wire_state(state: State) -> GithubState {
    match state {
        State::Open => GithubState::Open,
        State::Closed => GithubState::Closed,
        State::Merged => GithubState::Merged,
    }
}

pub fn start(host: Arc<Host>) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(PICKUP_TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last_sync: Option<Instant> = None;
        let mut failures: u32 = 0;
        let mut pending = 0;

        loop {
            let cleanup_finished = tokio::select! {
                _ = tick.tick() => false,
                _ = host.github_refresh.notified() => true,
            };
            let attached_now = drain_mcp_attachments(&host).await;

            // Skip spawning `gh` during fake-agent test/demo hosts.
            if std::env::var_os("M4CODE_ACP_SERVER").is_some() {
                continue;
            }
            let recheck = host.take_github_recheck();
            let tracked = host.db.threads_with_attached_github();
            let mut asks: Vec<Ask> = tracked
                .iter()
                .filter_map(|(id, cwd, items)| {
                    let path = PathBuf::from(cwd);
                    let refs: Vec<_> = items.iter().map(|a| (a.repo.clone(), a.pull, a.number)).collect();
                    (!refs.is_empty() && path.is_dir()).then_some((id.clone(), path, refs))
                })
                .collect();
            if asks.is_empty() {
                pending = 0;
                continue;
            }
            // A live tool can attach directly, even while the previous lookup is backing off.
            let unanswered = tracked.iter().flat_map(|(_, _, items)| items).filter(|a| a.state.is_none()).count();
            let wait = if unanswered > 0 { retry_wait(failures) } else { REFRESH_EVERY };
            let due = attached_now || unanswered > pending || last_sync.is_none_or(|t| t.elapsed() >= wait);
            pending = unanswered;
            if !due && !cleanup_finished && recheck.is_empty() {
                continue;
            }
            // Only a lookup started after cleanup can authorize archiving.
            let ready: Vec<_> = asks.iter()
                .filter(|(id, _, _)| host.db.github_cleanup(id).as_deref() == Some("ready"))
                .map(|(id, _, _)| id.clone()).collect();
            if due {
                last_sync = Some(Instant::now());
            } else {
                asks.retain(|(id, _, _)| ready.contains(id) || recheck.contains(id));
            }
            let answers = tokio::task::spawn_blocking(move || ask_github(asks)).await.unwrap_or_default();
            apply_answers(&host, answers, &ready);
            if !due { continue; }
            let still_unanswered = host
                .db
                .threads_with_attached_github()
                .iter()
                .any(|(_, cwd, items)| PathBuf::from(cwd).is_dir() && items.iter().any(|a| a.state.is_none()));
            failures = if still_unanswered { failures.saturating_add(1) } else { 0 };
        }
    });
}

const CLEANUP: &str = "All GitHub issues and pull requests attached to this session are closed or merged. \
    m4code will archive this session after your turn. Clean up temporary files and processes you created for this task. \
    Preserve user work and uncommitted changes. Do not push, delete branches or remove worktrees. Summarize any leftovers.";

fn apply_answers(host: &Arc<Host>, answers: Vec<Answer>, ready: &[String]) {
    let mut settled = HashMap::<_, Vec<_>>::new();
    for (id, repo, pull, number, title, state) in answers {
        host.set_github_status(&id, repo.as_deref(), pull, number, &title, state);
        if matches!(state, GithubState::Closed | GithubState::Merged) {
            settled.entry(id).or_default().push((repo, pull, number));
        }
    }
    if !host.settings().auto_archive_github {
        return;
    }
    for (id, checked) in settled {
        let items = host.db.attached_github(&id);
        if items.is_empty() || !items.iter().all(|a| checked.contains(&(a.repo.clone(), a.pull, a.number))) {
            continue;
        }
        if host.thread_is_viewed(&id) {
            host.defer_github_automation(&id);
            continue;
        }
        match host.db.github_cleanup(&id).as_deref() {
            // A busy or departing actor can decline a prompt. Retry on the next complete check
            // until an idle actor claims the turn, without queuing a stale instruction.
            phase @ (None | Some("pending")) if host.db.advance_cleanup(&id, phase, "pending") => {
                super::workers::send_prompt(host, &id, CLEANUP, crate::protocol::EntryOrigin::GithubCleanup);
            }
            Some("ready") if ready.contains(&id) && host.db.advance_cleanup(&id, Some("ready"), "done") => {
                super::rpc::publish_archive(host, &id, true);
            }
            _ => {}
        }
    }
}

/// Drains `<data>/attach/*.jsonl` written by the MCP helper and applies GitHub attach/detach operations to SQLite.
/// Returns true if any new GitHub attachment was added (so metadata sync triggers promptly).
pub(crate) async fn drain_mcp_attachments(host: &Arc<Host>) -> bool {
    let dir = crate::mcp::attach_dir(&host.data);
    let incoming = tokio::task::spawn_blocking(move || crate::mcp::read_attached_in(&dir)).await.unwrap_or_default();
    if incoming.is_empty() {
        return false;
    }
    let threads = host.db.threads();
    let mut added_github = false;
    for (stem, item) in incoming {
        let Some(thread) = threads.iter().find(|t| crate::datadir::safe_file_stem(&t.id) == stem) else {
            continue;
        };
        match item {
            Attachment::Github(a) => {
                let wire = AttachedGithub {
                    repo: a.repo,
                    pull: a.pull,
                    number: a.number,
                    title: None,
                    state: None,
                };
                if host.attach_github(&thread.id, &wire) {
                    added_github = true;
                }
            }
            Attachment::Detach { repo, pull, number } => {
                host.detach_github(&thread.id, repo.as_deref(), pull, number);
            }
            Attachment::Link(other) => {
                host.link_sessions(&thread.id, &other);
            }
            Attachment::Unlink(other) => {
                host.unlink_sessions(&thread.id, &other);
            }
        }
    }
    added_github
}

/// Runs off the async runtime. An item `gh` cannot answer for keeps whatever title/state it already had.
fn ask_github(asks: Vec<Ask>) -> Vec<Answer> {
    let Some(exe) = crate::github::cli::locate() else { return vec![] };
    let mut repos: HashMap<PathBuf, Option<(Gh, RepoRef)>> = HashMap::new();
    let mut answers = Vec::new();
    for (id, cwd, items) in asks {
        for (named, pull, number) in items {
            let status = match named.as_deref() {
                Some(slug) => {
                    let Some(repo) = RepoRef::on_github(slug) else { continue };
                    Gh::new(exe.clone(), cwd.clone()).item_status(&repo, number)
                }
                None => {
                    let found = repos.entry(cwd.clone()).or_insert_with(|| {
                        let gh = Gh::new(exe.clone(), cwd.clone());
                        gh.repo().ok().map(|repo| (gh, repo))
                    });
                    let Some((gh, repo)) = found else { continue };
                    gh.item_status(repo, number)
                }
            };
            if let Ok((title, state)) = status {
                answers.push((id.clone(), named, pull, number, title, wire_state(state)));
            }
        }
    }
    answers
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ThreadSummary;

    #[tokio::test]
    async fn archive_needs_open_then_closed_and_a_fresh_check_after_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let id = "linked";
        host.db.insert_thread(&ThreadSummary { id: id.into(), ..Default::default() }).unwrap();
        for (pull, number) in [(true, 1), (false, 2)] {
            host.attach_github(id, &AttachedGithub {
                repo: None, pull, number, title: None, state: Some(GithubState::Closed),
            });
        }
        let pr = (id.to_string(), None, true, 1, "Fix".into(), GithubState::Merged);
        let issue = (id.to_string(), None, false, 2, "Bug".into(), GithubState::Closed);
        let ready = [id.to_string()];
        // Attached already closed: never seen open, so neither cleanup nor archive starts.
        apply_answers(&host, vec![pr.clone(), issue.clone()], &[]);
        assert_eq!(host.db.github_cleanup(id), None);
        assert!(!host.db.advance_cleanup(id, None, "ready"));
        for (pull, number) in [(true, 1), (false, 2)] {
            host.set_github_status(id, None, pull, number, if pull { "Fix" } else { "Bug" }, GithubState::Open);
        }
        host.set_github_status(id, None, true, 1, "Fix", GithubState::Merged);
        host.set_github_status(id, None, false, 2, "Bug", GithubState::Closed);
        assert!(host.db.advance_cleanup(id, None, "ready"));
        apply_answers(&host, vec![pr.clone()], &ready);
        apply_answers(&host, vec![pr.clone(), issue.clone()], &[]);
        assert!(host.db.thread(id).unwrap().archived_at.is_none());
        host.set_github_status(id, None, false, 2, "Bug", GithubState::Open);
        assert!(host.db.github_cleanup(id).is_none());
        host.set_github_status(id, None, false, 2, "Bug", GithubState::Closed);
        assert!(host.db.advance_cleanup(id, None, "ready"));
        apply_answers(&host, vec![pr, issue], &ready);
        assert!(host.db.thread(id).unwrap().archived_at.is_some());
        super::super::rpc::set_archived(&host, id, false).unwrap();
        assert!(!host.db.advance_cleanup(id, None, "pending"));
    }

    #[tokio::test]
    async fn automatic_archive_waits_until_viewers_leave_the_session() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let id = "watched";
        host.db.insert_thread(&ThreadSummary { id: id.into(), ..Default::default() }).unwrap();
        host.attach_github(id, &AttachedGithub {
            repo: None, pull: true, number: 1, title: None, state: Some(GithubState::Open),
        });
        host.set_thread_viewing("laptop", id, true);
        host.set_thread_viewing("phone", id, true);
        let pr = (id.to_string(), None, true, 1, "Fix".into(), GithubState::Merged);

        // Closing the item while someone views it does not even start the cleanup turn.
        apply_answers(&host, vec![pr.clone()], &[]);
        assert_eq!(host.db.github_cleanup(id), None);
        assert!(host.take_github_recheck().is_empty());

        // After cleanup, a fresh check still waits for every viewer to leave before archiving.
        assert!(host.db.advance_cleanup(id, None, "ready"));
        let ready = [id.to_string()];
        host.set_thread_viewing("laptop", id, false);
        apply_answers(&host, vec![pr.clone()], &ready);
        assert!(host.db.thread(id).unwrap().archived_at.is_none());
        assert!(host.thread_is_viewed(id));
        assert!(host.take_github_recheck().is_empty());

        host.set_thread_viewing("phone", id, false);
        assert!(!host.thread_is_viewed(id));
        assert!(host.take_github_recheck().contains(id));
        apply_answers(&host, vec![pr], &ready);
        assert!(host.db.thread(id).unwrap().archived_at.is_some());
    }

    #[tokio::test]
    async fn an_open_item_closed_while_viewed_retries_when_the_viewer_leaves() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let id = "open-view";
        host.db.insert_thread(&ThreadSummary { id: id.into(), ..Default::default() }).unwrap();
        host.attach_github(id, &AttachedGithub {
            repo: None, pull: false, number: 2, title: None, state: Some(GithubState::Open),
        });
        host.set_thread_viewing("laptop", id, true);
        let issue = (id.to_string(), None, false, 2, "Bug".into(), GithubState::Closed);
        apply_answers(&host, vec![issue], &[]);
        assert_eq!(host.db.github_cleanup(id), None);
        host.set_thread_viewing("laptop", id, false);
        assert!(host.take_github_recheck().contains(id));
    }

    #[tokio::test]
    async fn drains_mcp_attach_and_detach_files_into_thread_state() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        host.db.insert_thread(&ThreadSummary { id: "t-1".into(), cwd: "/w".into(), title: "Test".into(), ..Default::default() }).unwrap();

        let attach_dir = crate::mcp::attach_dir(&host.data);
        std::fs::create_dir_all(&attach_dir).unwrap();
        std::fs::write(
            attach_dir.join("t-1.1.jsonl"),
            "{\"pull\":true,\"number\":183}\n{\"repo\":\"octo/repo\",\"pull\":false,\"number\":42}\n",
        )
        .unwrap();

        assert!(drain_mcp_attachments(&host).await);
        let items = host.live_state("t-1").attached_github;
        assert_eq!(items.len(), 2);
        assert!(items[0].pull);
        assert_eq!(items[0].number, 183);
        assert_eq!(items[1].repo.as_deref(), Some("octo/repo"));

        std::fs::write(attach_dir.join("t-1.2.jsonl"), "{\"detach\":{\"pull\":true,\"number\":183}}\n").unwrap();
        assert!(!drain_mcp_attachments(&host).await);
        let remaining = host.live_state("t-1").attached_github;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].number, 42);
    }

    #[tokio::test]
    async fn drains_mcp_link_and_unlink_files_symmetrically() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        host.db.insert_thread(&ThreadSummary { id: "t-1".into(), cwd: "/w".into(), title: "One".into(), ..Default::default() }).unwrap();
        host.db.insert_thread(&ThreadSummary { id: "t-2".into(), cwd: "/w".into(), title: "Two".into(), ..Default::default() }).unwrap();

        let attach_dir = crate::mcp::attach_dir(&host.data);
        std::fs::create_dir_all(&attach_dir).unwrap();
        std::fs::write(attach_dir.join("t-1.1.jsonl"), "{\"link\":\"t-2\"}\n").unwrap();

        assert!(!drain_mcp_attachments(&host).await);
        assert_eq!(host.live_state("t-1").linked_sessions, vec!["t-2"]);
        assert_eq!(host.live_state("t-2").linked_sessions, vec!["t-1"]);

        std::fs::write(attach_dir.join("t-2.2.jsonl"), "{\"unlink\":\"t-1\"}\n").unwrap();
        assert!(!drain_mcp_attachments(&host).await);
        assert!(host.live_state("t-1").linked_sessions.is_empty());
        assert!(host.live_state("t-2").linked_sessions.is_empty());
    }
}
