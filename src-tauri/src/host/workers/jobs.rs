//! The host's periodic jobs: waking snoozed threads, recovering from a usage limit, the attachment sweep and the
//! event pruning.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use crate::harness::Harness;
use crate::host::session::Command;
use crate::host::{Host, rpc};
use crate::protocol::{EntryOrigin, LimitPolicy, NotifyKind, QueuedMessage, ThreadStatus};
use crate::store::db::now_ms;

/// How often the host looks at snoozes and threads that ran out of usage.
const TICK: Duration = Duration::from_secs(30);
/// How often unreferenced files and old ledger events are swept.
const SWEEP: Duration = Duration::from_secs(3600);
/// A file nothing references goes after a day, so an attachment still being written keeps it.
const BLOB_RETENTION: Duration = Duration::from_secs(24 * 60 * 60);
/// The ledger keeps a month.
const EVENT_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// What a resumed or handed-off thread is sent to carry on with its turn.
const CONTINUE: &str = "Continue where you left off.";

/// Apply the limit policy (one setting for every session) after a thread hit a usage limit: pause, resume when the
/// window resets, or hand off. Subagents report back to their parent instead of handing off or resuming on their own.
pub fn apply_limit_policy(host: &Arc<Host>, id: &str) {
    let Some(thread) = host.db.thread(id) else {
        return;
    };
    if thread.parent_id.is_some() && !thread.side {
        return;
    }
    match host.settings().limit_policy {
        LimitPolicy::Pause => {}
        LimitPolicy::AutoResume => host.notify(
            Some(id),
            "Waiting for the usage window",
            "The turn carries on by itself once the usage window resets.",
            NotifyKind::Limited,
        ),
        LimitPolicy::Handoff { harness, model } => {
            let host = host.clone();
            let id = id.to_string();
            tokio::spawn(async move {
                if let Err(why) = rpc::handoff(&host, &id, harness, model, None).await {
                    tracing::warn!(thread = %id, "handoff after a limit failed: {}", why.message);
                    return;
                }
                send_prompt(&host, &id, CONTINUE, EntryOrigin::LimitHandoff { harness: harness.name().to_string() });
            });
        }
    }
}

/// Start the host's periodic jobs: snooze wake, limit recovery, attachment sweep, event pruning.
pub fn start(host: Arc<Host>) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut sweep = tokio::time::interval(SWEEP);
        sweep.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = tick.tick() => {
                    wake_snoozed(&host);
                    resume_limited(&host);
                }
                _ = sweep.tick() => cleanup(&host).await,
            }
        }
    });
}

/// End the snoozes that passed, with the same write `threads.triage` "unsnooze" makes, so the thread reappears.
fn wake_snoozed(host: &Host) {
    let now = now_ms();
    for thread in host.db.threads() {
        if thread.snoozed_until.is_some_and(|until| until <= now) {
            host.db.set_stamp(&thread.id, crate::store::db::Stamp::Snoozed, None);
            host.publish_row(&thread.id);
        }
    }
}

/// The `message.send` path: hand the prompt to the thread's session, which starts the agent when none runs. `origin`
/// tells the chat that m4code sent it, not the user.
fn send_prompt(host: &Arc<Host>, id: &str, text: &str, origin: EntryOrigin) {
    let message = QueuedMessage {
        id: uuid::Uuid::now_v7().to_string(),
        text: text.to_string(),
        attachments: vec![],
        created_at: now_ms(),
        origin: Some(origin),
    };
    host.session(id).send(Command::Send(message, false));
}

/// Continue the threads whose policy is to resume once their usage window reset.
fn resume_limited(host: &Arc<Host>) {
    if !matches!(host.settings().limit_policy, LimitPolicy::AutoResume) {
        return;
    }
    for thread in host.db.threads() {
        if thread.status != ThreadStatus::Limited || (thread.parent_id.is_some() && !thread.side) {
            continue;
        }
        if !window_reset_passed(host, thread.harness) {
            continue;
        }
        send_prompt(host, &thread.id, CONTINUE, EntryOrigin::LimitResume);
        leave_limited(host, &thread.id);
        host.notify(Some(&thread.id), "Carrying on", "The usage window reset, so the turn continues.", NotifyKind::Info);
    }
}

/// Whether the harness's usage window that ran out has reset. With no reading of it stored, nothing is resumed:
/// a prompt sent into a window that is still empty only fails again.
fn window_reset_passed(host: &Host, harness: Harness) -> bool {
    let key = harness.key();
    let now = now_ms();
    let windows: Vec<_> = host.db.usage_windows().into_iter().filter(|row| row.harness == key).collect();
    !windows.is_empty() && windows.iter().all(|row| row.resets_at.is_some_and(|resets_at| resets_at <= now))
}

/// Clear the status the session set when the window ran out, so the next tick does not send the prompt again.
fn leave_limited(host: &Host, id: &str) {
    if host.db.set_status(id, ThreadStatus::Idle, None, false) {
        host.publish_row(id);
    }
}

/// Delete the blobs nothing refers to and age out the ledger. Both are filesystem and table walks, so off the reactor.
async fn cleanup(host: &Arc<Host>) {
    let host = host.clone();
    let _ = tokio::task::spawn_blocking(move || {
        // The store drops the pending rows that expired and answers with every hash still referenced.
        let referenced: HashSet<String> = host.db.sweep_attachments().into_iter().collect();
        let cutoff = SystemTime::now().checked_sub(BLOB_RETENTION);
        for entry in std::fs::read_dir(host.data.join("blobs")).into_iter().flatten().filter_map(Result::ok) {
            if referenced.contains(&entry.file_name().to_string_lossy().into_owned()) {
                continue;
            }
            let old = entry.metadata().and_then(|meta| meta.modified()).is_ok_and(|written| Some(written) < cutoff);
            if old {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        // Thread rows are small and permanent, so they outlive the events that describe how they got there.
        let _ = host.db.lock().execute(
            "DELETE FROM events WHERE at < ?1 AND kind != 'thread.created'",
            [now_ms() - EVENT_RETENTION_MS],
        );
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_snooze_that_passed_ends_on_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let mut thread = crate::host::new_thread("/tmp", None, Harness::Claude);
        thread.snoozed_until = Some(now_ms() - 1_000);
        host.db.insert_thread(&thread).unwrap();
        host.db.update_thread(&thread);
        wake_snoozed(&host);
        assert_eq!(host.db.thread(&thread.id).unwrap().snoozed_until, None);
    }
}
