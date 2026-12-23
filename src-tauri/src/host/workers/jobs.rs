//! The host's periodic jobs: waking snoozed threads, recovering from a usage limit, the attachment sweep and the
//! event pruning.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};

use crate::host::{Host, rpc};
use crate::protocol::{EntryOrigin, ErrorCode, LimitPolicy, NotifyKind, QueuedMessage, RpcError, ThreadStatus};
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
    // A closed session is finished with, whatever its last turn ran into.
    if thread.is_subagent() || thread.closed_at.is_some() {
        return;
    }
    // Capture the exhausted window before the post-turn refresh rolls it forward.
    reset_deadline(host, &thread);
    match host.settings().limit_policy {
        // `resume_limited` carries the turn on once the window resets.
        LimitPolicy::Pause | LimitPolicy::AutoResume => {}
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
pub(crate) fn send_prompt(host: &Arc<Host>, id: &str, text: &str, origin: EntryOrigin) {
    let message = QueuedMessage {
        id: uuid::Uuid::now_v7().to_string(),
        text: text.to_string(),
        attachments: vec![],
        created_at: now_ms(),
        origin: Some(origin),
        handoff: None,
    };
    host.deliver(id, message, false);
}

/// Whether a limited session carries on by itself once its usage window resets: the setting says so for all, or the
/// user asked it for this one. The ask names the reset it was made for, so it never outlives that limit.
pub(crate) fn resumes(host: &Host, thread: &crate::protocol::ThreadSummary) -> bool {
    if thread.status != ThreadStatus::Limited || thread.is_subagent() {
        return false;
    }
    matches!(host.settings().limit_policy, LimitPolicy::AutoResume)
        || host.db.limit_reset(&thread.id).is_some_and(|at| host.db.thread_meta(&thread.id)[RESUME_AT].as_i64() == Some(at))
}

const RESUME_AT: &str = "resumeAtReset";

/// Carry a limited session on at its reset, or stop it doing so.
pub(crate) fn resume_at_reset(host: &Host, id: &str, on: bool) -> Result<(), RpcError> {
    let thread = host.db.thread(id).ok_or_else(|| RpcError::new(ErrorCode::NotFound, "That session does not exist."))?;
    if thread.status != ThreadStatus::Limited {
        return Err(RpcError::new(ErrorCode::BadRequest, "This session is not at a usage limit."));
    }
    let at = reset_deadline(host, &thread);
    if on && at.is_none() {
        return Err(RpcError::new(ErrorCode::BadRequest, "The agent has not said when this limit resets."));
    }
    host.db.update_thread_meta(id, |meta| meta[RESUME_AT] = if on { json!(at) } else { Value::Null });
    host.publish_row(id);
    Ok(())
}

/// Continue the threads that carry on once their usage window reset.
fn resume_limited(host: &Arc<Host>) {
    for thread in host.db.threads() {
        if thread.status != ThreadStatus::Limited || thread.is_subagent() {
            continue;
        }
        let known = host.db.limit_reset(&thread.id).is_some();
        let at = reset_deadline(host, &thread);
        // The row says when the limit resets as soon as the readings do.
        if !known && at.is_some() {
            host.publish_row(&thread.id);
        }
        if !at.is_some_and(|at| at <= now_ms()) || !resumes(host, &thread) || !host.db.claim_limit_resume(&thread.id) {
            continue;
        }
        host.publish_row(&thread.id);
        send_prompt(host, &thread.id, CONTINUE, EntryOrigin::LimitResume);

        host.notify(Some(&thread.id), "Carrying on", "The usage window reset, so the turn continues.", NotifyKind::Info);
    }
}

/// Keep the deadline even when usage refreshes before the next tick. A weekly allowance with
/// capacity left must not block a shorter window. Never reuse a reset from before this failure.
fn reset_deadline(host: &Host, thread: &crate::protocol::ThreadSummary) -> Option<i64> {
    if let Some(at) = host.db.limit_reset(&thread.id) {
        return Some(at);
    }
    let windows = host.db.usage_windows();
    let relevant = crate::host::usage::model_windows(&windows, thread.harness, thread.model.as_deref()).into_iter();
    let exhausted = relevant.clone().filter(|w| w.used_pct.is_some_and(|pct| pct >= 100.0))
        .filter_map(|w| w.resets_at).filter(|at| *at > thread.last_activity).max();
    let at = exhausted.or_else(|| {
        // A newly fetched window may already have rolled over while the host was asleep.
        relevant.filter_map(|w| {
            let start = w.resets_at? - i64::from(w.duration_mins?) * 60_000;
            (w.used_pct? < 100.0 && start > thread.last_activity && start <= w.checked_at).then_some(start)
        }).max()
    })?;
    host.db.remember_limit_reset(&thread.id, at);
    Some(at)
}

/// Delete the blobs nothing refers to and age out the ledger. Both are filesystem and table walks, so off the reactor.
async fn cleanup(host: &Arc<Host>) {
    let host = host.clone();
    let _ = tokio::task::spawn_blocking(move || {
        let blobs = host.blobs.lock().unwrap();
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
        drop(blobs);
        // Thread rows are small and permanent, so they outlive the events that describe how they got there.
        let _ = host.db.lock().execute(
            "DELETE FROM events WHERE at < ?1 AND kind != 'thread.created'",
            [now_ms() - EVENT_RETENTION_MS],
        );
        host.db.prune_receipts(now_ms() - EVENT_RETENTION_MS);
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::Harness;

    #[test]
    fn only_exhausted_windows_block_resume_and_refresh_cannot_erase_the_deadline() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let mut thread = crate::host::new_thread("/tmp", None, Harness::Claude);
        thread.status = ThreadStatus::Limited;
        thread.last_activity = now_ms() - 10_000;
        host.db.insert_thread(&thread).unwrap();
        let key = thread.harness.key();
        let reset = now_ms() - 1000;
        host.db.save_usage_window(key, "seven_day", "Weekly", Some(30.), Some(reset + 900_000), None);
        assert_eq!(reset_deadline(&host, &thread), None);
        host.db.save_usage_window(key, "five_hour", "5-hour", Some(100.), Some(reset), Some(300));
        assert_eq!(reset_deadline(&host, &thread), Some(reset));
        host.db.save_usage_window(key, "five_hour", "5-hour", Some(1.), Some(reset + 18_000_000), Some(300));
        assert_eq!(reset_deadline(&host, &thread), Some(reset));
        assert!(host.db.claim_limit_resume(&thread.id));
        assert!(!host.db.claim_limit_resume(&thread.id));
        assert_eq!(host.db.limit_reset(&thread.id), None);
    }

    #[test]
    fn unrelated_model_pools_cannot_resume_or_delay_a_session() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let mut thread = crate::host::new_thread("/tmp", None, Harness::Antigravity);
        thread.status = ThreadStatus::Limited;
        thread.model = Some("gemini-3-pro".into());
        host.db.insert_thread(&thread).unwrap();
        let key = thread.harness.key();
        let reset = now_ms() + 60_000;
        host.db.save_usage_window(key, "other-models-seven_day", "Other", Some(100.), Some(reset + 900_000), None);
        assert_eq!(reset_deadline(&host, &thread), None);
        host.db.save_usage_window(key, "gemini-models-five_hour", "Gemini", Some(100.), Some(reset), Some(300));
        assert_eq!(reset_deadline(&host, &thread), Some(reset));
    }

    #[tokio::test]
    async fn one_session_can_carry_on_at_its_reset_and_the_ask_ends_with_that_limit() {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        let limited = |id: &str| {
            let mut thread = crate::host::new_thread("/tmp", None, Harness::Claude);
            thread.id = id.into();
            thread.status = ThreadStatus::Limited;
            thread.last_activity = now_ms() - 10_000;
            host.db.insert_thread(&thread).unwrap();
        };
        let status = |id: &str| host.db.thread(id).unwrap().status;
        limited("asked");
        limited("left");
        assert!(resume_at_reset(&host, "asked", true).is_err(), "no reset is known yet");
        let reset = now_ms() + 600;
        host.db.save_usage_window("claude", "five_hour", "5-hour", Some(100.), Some(reset), Some(300));
        resume_at_reset(&host, "asked", true).unwrap();
        resume_at_reset(&host, "left", true).unwrap();
        resume_at_reset(&host, "left", false).unwrap();
        let row = |id: &str| host.decorate_summary(host.db.thread(id).unwrap());
        assert_eq!((row("asked").limit_resets_at, row("asked").resumes), (Some(reset), true));
        assert_eq!((row("left").limit_resets_at, row("left").resumes), (Some(reset), false));
        resume_limited(&host);
        assert_eq!(status("asked"), ThreadStatus::Limited, "not before the reset");
        tokio::time::sleep(Duration::from_millis(700)).await;
        resume_limited(&host);
        assert_ne!(status("asked"), ThreadStatus::Limited);
        assert_eq!(status("left"), ThreadStatus::Limited);

        // The next limit starts with nothing asked.
        host.db.set_status("asked", ThreadStatus::Limited, None, false);
        host.db.save_usage_window("claude", "five_hour", "5-hour", Some(100.), Some(now_ms() + 600_000), Some(300));
        resume_limited(&host);
        assert!(row("asked").limit_resets_at.is_some() && !row("asked").resumes);
    }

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
