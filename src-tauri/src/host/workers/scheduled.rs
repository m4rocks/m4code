//! `scheduled.*`: prompts that start sessions at a set time or on a repeat (CONTRACT.md), and the host's periodic
//! jobs: waking snoozed threads, firing schedules, recovering from a usage limit, and the hourly cleanup.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::harness::Harness;
use crate::host::session::Command;
use crate::host::{Host, rpc};
use crate::protocol::{CreateThread, ErrorCode, LimitPolicy, NotifyKind, QueuedMessage, RpcError, Scheduled, ThreadStatus};
use crate::store::db::now_ms;

/// How often the host looks at snoozes, schedules and threads that ran out of usage.
const TICK: Duration = Duration::from_secs(30);
/// How often unreferenced files and old ledger events are swept.
const SWEEP: Duration = Duration::from_secs(3600);
/// A file nothing references goes after a day, so an attachment still being written keeps it.
const BLOB_RETENTION: Duration = Duration::from_secs(24 * 60 * 60);
/// The ledger keeps a month.
const EVENT_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// The furthest ahead a schedule may ask to run.
const MAX_LEAD_MS: i64 = 366 * 24 * 60 * 60 * 1000;
/// What a resumed or handed-off thread is sent to carry on with its turn.
const CONTINUE: &str = "Continue where you left off.";

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "scheduled.list" => Ok(serde_json::to_value(host.db.scheduled())?),
        "scheduled.save" => {
            let mut task: Scheduled = parse(params)?;
            save(host, &mut task)?;
            Ok(Value::Null)
        }
        "scheduled.delete" => {
            #[derive(Deserialize)]
            struct P {
                id: String,
            }
            host.db.delete_scheduled(&parse::<P>(params)?.id);
            Ok(Value::Null)
        }
        other => Err(super::unsupported(other)),
    }
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))
}

/// Store a schedule, checking it first: the client sends the whole row, so this is the only gate it passes.
fn save(host: &Host, task: &mut Scheduled) -> Result<(), RpcError> {
    if task.id.trim().is_empty() {
        task.id = uuid::Uuid::now_v7().to_string();
    }
    // A run inside an existing thread happens in that thread's folder, whatever the client sent.
    if let Some(thread) = task.thread_id.as_deref().and_then(|id| host.db.thread(id)) {
        task.cwd = thread.cwd.clone();
    }
    validate(host, task)?;
    host.db.save_scheduled(task);
    Ok(())
}

fn validate(host: &Host, task: &Scheduled) -> Result<(), RpcError> {
    if task.prompt.trim().is_empty() {
        return Err(RpcError::new(ErrorCode::BadRequest, "A schedule needs a prompt."));
    }
    if task.every_mins == Some(0) {
        return Err(RpcError::new(ErrorCode::BadRequest, "A repeat needs at least a minute between runs."));
    }
    if let Some(id) = task.thread_id.as_deref()
        && host.db.thread(id).is_none()
    {
        return Err(RpcError::new(ErrorCode::NotFound, "No such thread."));
    }
    let path = std::path::absolute(&task.cwd)
        .map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("{} is not a folder: {e}", task.cwd)))?;
    if !path.is_dir() {
        return Err(RpcError::new(ErrorCode::NotFound, format!("{} is not a folder.", path.display())));
    }
    if !host.allowed_path(&path) {
        return Err(RpcError::new(ErrorCode::Forbidden, format!("This host may not run in {}.", path.display())));
    }
    let now = now_ms();
    if task.next_at <= 0 || task.next_at > now + MAX_LEAD_MS {
        return Err(RpcError::new(ErrorCode::BadRequest, "A schedule needs a run time within the next year."));
    }
    Ok(())
}

/// The run after the one at `next_at`: one interval later, skipping the runs the host was not running for, so a
/// repeat does not fire a burst of catch-up turns after a restart.
fn next_run(next_at: i64, every_mins: Option<u32>, now: i64) -> Option<i64> {
    let step = i64::from(every_mins?) * 60_000;
    if step <= 0 {
        return None;
    }
    let mut next = next_at + step;
    if next <= now {
        next += ((now - next) / step + 1) * step;
    }
    Some(next)
}

/// Apply the limit policy (one setting for every session) after a thread hit a usage limit: pause, resume when the
/// window resets, or hand off.
pub fn apply_limit_policy(host: &Arc<Host>, id: &str) {
    if host.db.thread(id).is_none() {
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
                if let Err(why) = rpc::handoff(&host, &id, harness, model).await {
                    tracing::warn!(thread = %id, "handoff after a limit failed: {}", why.message);
                    return;
                }
                send_prompt(&host, &id, CONTINUE);
            });
        }
    }
}

/// Start the host's periodic jobs: snooze wake, schedule, limit recovery, attachment sweep, event pruning.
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
                    fire_due(&host).await;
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

async fn fire_due(host: &Arc<Host>) {
    let now = now_ms();
    for task in host.db.scheduled() {
        if task.paused || task.next_at > now {
            continue;
        }
        fire(host, task).await;
    }
}

async fn fire(host: &Arc<Host>, mut task: Scheduled) {
    let fired = now_ms();
    if let Err(why) = deliver(host, &task).await {
        // A one-off that cannot run would stay due for ever, so it stops and says why; a repeat waits for its next run.
        task.paused = task.every_mins.is_none();
        if let Some(next) = next_run(task.next_at, task.every_mins, fired) {
            task.next_at = next;
        }
        host.db.save_scheduled(&task);
        host.notify(task.thread_id.as_deref(), "A scheduled prompt did not run", &why.message, NotifyKind::Failed);
        return;
    }
    match next_run(task.next_at, task.every_mins, fired) {
        Some(next) => {
            task.next_at = next;
            task.last_fired_at = Some(fired);
            host.db.save_scheduled(&task);
        }
        // A one-off has nothing left to run.
        None => host.db.delete_scheduled(&task.id),
    }
}

async fn deliver(host: &Arc<Host>, task: &Scheduled) -> Result<(), RpcError> {
    match task.thread_id.as_deref().filter(|id| host.db.thread(id).is_some()) {
        Some(thread_id) => {
            send_prompt(host, thread_id, &task.prompt);
            Ok(())
        }
        // A new thread, made the way `threads.create` makes one.
        None => {
            let create = CreateThread { cwd: task.cwd.clone(), prompt: Some(task.prompt.clone()), ..Default::default() };
            rpc::create_thread(host, create).await.map(|_| ())
        }
    }
}

/// The `message.send` path: hand the prompt to the thread's session, which starts the agent when none runs.
fn send_prompt(host: &Arc<Host>, id: &str, text: &str) {
    let message = QueuedMessage {
        id: uuid::Uuid::now_v7().to_string(),
        text: text.to_string(),
        attachments: vec![],
        created_at: now_ms(),
    };
    host.session(id).send(Command::Send(message, false));
}

/// Continue the threads whose policy is to resume once their usage window reset.
fn resume_limited(host: &Arc<Host>) {
    if !matches!(host.settings().limit_policy, LimitPolicy::AutoResume) {
        return;
    }
    for thread in host.db.threads() {
        if thread.status != ThreadStatus::Limited {
            continue;
        }
        if !window_reset_passed(host, thread.harness) {
            continue;
        }
        send_prompt(host, &thread.id, CONTINUE);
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
    use serde_json::json;

    fn host() -> (tempfile::TempDir, Arc<Host>) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        (dir, host)
    }

    fn schedule(host: &Host, prompt: &str) -> Scheduled {
        Scheduled {
            id: String::new(),
            thread_id: None,
            cwd: host.data.to_string_lossy().into_owned(),
            prompt: prompt.into(),
            every_mins: None,
            next_at: now_ms() + 60_000,
            last_fired_at: None,
            paused: false,
        }
    }

    #[test]
    fn a_repeat_keeps_its_cadence_and_skips_runs_the_host_slept_through() {
        assert_eq!(next_run(1_000, Some(5), 1_000), Some(301_000));
        assert_eq!(next_run(1_000, Some(5), 10_000_000), Some(10_201_000));
        assert_eq!(next_run(1_000, None, 1_000), None, "a one-off has no next run");
        assert_eq!(next_run(1_000, Some(0), 1_000), None, "no interval, no next run");
    }

    #[test]
    fn a_schedule_needs_a_prompt_a_folder_and_a_time() {
        let (dir, host) = host();
        assert_eq!(validate(&host, &schedule(&host, "   ")).unwrap_err().code, ErrorCode::BadRequest);

        let mut task = schedule(&host, "go");
        task.cwd = dir.path().join("gone").to_string_lossy().into_owned();
        assert_eq!(validate(&host, &task).unwrap_err().code, ErrorCode::NotFound);

        let mut task = schedule(&host, "go");
        task.every_mins = Some(0);
        assert_eq!(validate(&host, &task).unwrap_err().code, ErrorCode::BadRequest);

        let mut task = schedule(&host, "go");
        task.next_at = 0;
        assert_eq!(validate(&host, &task).unwrap_err().code, ErrorCode::BadRequest);

        let mut task = schedule(&host, "go");
        // A minute past the limit, so a millisecond ticking over between here and `validate` cannot decide the test.
        task.next_at = now_ms() + MAX_LEAD_MS + 60_000;
        assert_eq!(validate(&host, &task).unwrap_err().code, ErrorCode::BadRequest);

        let mut task = schedule(&host, "go");
        task.thread_id = Some("no-such-thread".into());
        assert_eq!(validate(&host, &task).unwrap_err().code, ErrorCode::NotFound);

        assert!(validate(&host, &schedule(&host, "go")).is_ok());
    }

    #[test]
    fn a_folder_outside_the_hosts_reach_is_refused() {
        let (_dir, host) = host();
        let outside = tempfile::tempdir().unwrap();
        let mut task = schedule(&host, "go");
        task.cwd = outside.path().to_string_lossy().into_owned();
        assert_eq!(validate(&host, &task).unwrap_err().code, ErrorCode::Forbidden);
    }

    #[tokio::test]
    async fn saving_a_schedule_stores_it_and_gives_a_new_one_an_id() {
        let (_dir, host) = host();
        let task = serde_json::to_value(schedule(&host, "summarize the repo")).unwrap();
        call(&host, "scheduled.save", task).await.unwrap();
        let listed = call(&host, "scheduled.list", Value::Null).await.unwrap();
        let rows: Vec<Scheduled> = serde_json::from_value(listed).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].id.is_empty(), "a new schedule is given an id");
        assert_eq!(rows[0].prompt, "summarize the repo");

        let id = rows[0].id.clone();
        call(&host, "scheduled.delete", json!({ "id": id })).await.unwrap();
        assert!(call(&host, "scheduled.list", Value::Null).await.unwrap().as_array().unwrap().is_empty());
    }

    #[test]
    fn a_snooze_that_passed_ends_on_its_own() {
        let (_dir, host) = host();
        let mut thread = crate::host::new_thread("/tmp", None, Harness::Claude);
        thread.snoozed_until = Some(now_ms() - 1_000);
        host.db.insert_thread(&thread).unwrap();
        host.db.update_thread(&thread);
        wake_snoozed(&host);
        assert_eq!(host.db.thread(&thread.id).unwrap().snoozed_until, None);
    }
}
