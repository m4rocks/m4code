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
            tick.tick().await;
            let attached_now = drain_mcp_attachments(&host).await;

            // Skip spawning `gh` during fake-agent test/demo hosts.
            if std::env::var_os("M4CODE_ACP_SERVER").is_some() {
                continue;
            }
            let tracked = host.db.threads_with_attached_github();
            let asks: Vec<Ask> = tracked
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
            if !due {
                continue;
            }
            last_sync = Some(Instant::now());
            let answers = tokio::task::spawn_blocking(move || ask_github(asks)).await.unwrap_or_default();
            for (id, repo, pull, number, title, state) in answers {
                host.set_github_status(&id, repo.as_deref(), pull, number, &title, state);
            }
            let still_unanswered = host
                .db
                .threads_with_attached_github()
                .iter()
                .any(|(_, cwd, items)| PathBuf::from(cwd).is_dir() && items.iter().any(|a| a.state.is_none()));
            failures = if still_unanswered { failures.saturating_add(1) } else { 0 };
        }
    });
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
