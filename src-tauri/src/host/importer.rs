//! One-shot import of the legacy app's `state.json`: its projects, its agent sessions as threads, and the conversation
//! the legacy app kept per session in `threads/<id>.json`. The source is only ever read: nothing is moved, rewritten
//! or deleted, and a second run takes only what is new.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value, json};

use super::Host;
use crate::harness::thread::Entry;
use crate::harness::Harness;
use crate::protocol::{ErrorCode, Event, RpcError, ThreadStatus, ThreadSummary};
use crate::store::{SessionKind, SessionRecord};
use crate::platform::{is_same_or_under, path_key};

/// Settings row that remembers which legacy sessions were taken, so a thread the user deleted stays deleted.
const SCOPE: &str = "importer";
const KEY: &str = "legacy";

pub async fn call(host: &Arc<Host>, method: &str, _params: Value) -> Result<Value, RpcError> {
    match method {
        "importer.preview" => {
            let Some(path) = legacy_state() else {
                return Ok(json!({ "projects": 0, "threads": 0, "path": Value::Null }));
            };
            let plan = scan(host, path.clone(), false).await?;
            Ok(json!({ "projects": plan.projects.len(), "threads": plan.threads.len(), "path": path.to_string_lossy() }))
        }
        "importer.run" => {
            let Some(path) = legacy_state() else {
                return Err(RpcError::new(ErrorCode::NotFound, "There is no earlier m4code state file to import from."));
            };
            let plan = scan(host, path.clone(), true).await?;
            let projects = plan.projects.len();
            let threads = apply(host, plan, &path)?;
            Ok(json!({ "projects": projects, "threads": threads }))
        }
        other => Err(RpcError::new(ErrorCode::Unsupported, format!("Unknown method {other}."))),
    }
}

/// The legacy app's `state.json`, when this machine has one.
fn legacy_state() -> Option<PathBuf> {
    crate::store::Store::legacy_path().filter(|path| path.is_file())
}

#[derive(Debug, Default)]
struct Plan {
    projects: Vec<PlanProject>,
    threads: Vec<PlanThread>,
}

#[derive(Debug)]
struct PlanProject {
    path: PathBuf,
    name: String,
}

#[derive(Debug)]
struct PlanThread {
    /// The legacy session's own id, kept so a second run recognises it.
    id: String,
    title: String,
    cwd: PathBuf,
    harness: Harness,
    model: Option<String>,
    effort: Option<String>,
    created_at: i64,
    last_activity: i64,
    pinned_at: Option<i64>,
    archived_at: Option<i64>,
    snoozed_until: Option<i64>,
    /// The harness's own session id, when the legacy app had one: reopening it replays the real transcript.
    session_id: Option<String>,
    entries: Vec<Entry>,
}

async fn scan(host: &Arc<Host>, path: PathBuf, entries: bool) -> Result<Plan, RpcError> {
    let reading = {
        let host = host.clone();
        tokio::task::spawn_blocking(move || plan_at(&host, &path, entries))
    };
    reading.await.map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
        .map_err(|e| RpcError::new(ErrorCode::Failed, e))
}

fn plan_at(host: &Host, path: &Path, entries: bool) -> Result<Plan, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    let state: Value = serde_json::from_str(&text).map_err(|e| format!("{} is not the earlier m4code's state file: {e}", path.display()))?;
    let legacy_projects: Vec<crate::store::Project> = state["projects"].as_array().into_iter().flatten()
        .filter_map(|raw| serde_json::from_value(raw.clone()).ok())
        .collect();
    let known: Vec<String> = host.db.projects().iter().map(|project| path_key(Path::new(&project.path))).collect();
    let mut plan = Plan {
        projects: legacy_projects.iter()
            .filter(|project| !known.contains(&path_key(&project.path)))
            .map(|project| PlanProject { path: project.path.clone(), name: project.name.clone() })
            .collect(),
        threads: vec![],
    };
    let taken = imported_ids(host);
    for raw in state["sessions"].as_array().into_iter().flatten() {
        let Ok(record) = serde_json::from_value::<SessionRecord>(raw.clone()) else { continue };
        // Shell sessions were the legacy app's own terminals; subagent transcripts live in their parent's thread here.
        if record.kind != SessionKind::Agent || record.hidden {
            continue;
        }
        let Some(agent) = &record.agent else { continue };
        if agent.parent_session.is_some() || taken.iter().any(|id| id == &record.id) {
            continue;
        }
        let title = record.display_title().trim();
        let title = if title.is_empty() { "Imported session".to_string() } else { title.to_string() };
        plan.threads.push(PlanThread {
            id: record.id.clone(),
            title,
            cwd: record.cwd.clone(),
            harness: agent.harness,
            model: agent.chosen_model.clone().or_else(|| agent.model.clone()),
            effort: agent.chosen_effort.clone(),
            created_at: millis(record.created_at),
            last_activity: millis(record.last_active),
            pinned_at: stamp(raw, "pinned_at", "pinned"),
            archived_at: stamp(raw, "archived_at", "archived"),
            snoozed_until: stamp(raw, "snoozed_until", "snoozed"),
            session_id: Some(agent.session_id.clone()).filter(|id| !id.is_empty()),
            entries: if entries { conversation(path, &record.id) } else { vec![] },
        });
    }
    plan.threads.sort_by_key(|thread| thread.created_at);
    Ok(plan)
}

/// A legacy timestamp, which counted seconds, in the milliseconds everything here counts.
fn millis(time: i64) -> i64 {
    if time >= 1_000_000_000_000 { time } else { time * 1000 }
}

/// A triage stamp a later legacy build may have written (`pinned_at`, or just `pinned: true`).
fn stamp(raw: &Value, at: &str, flag: &str) -> Option<i64> {
    if let Some(time) = raw.get(at).and_then(Value::as_i64).filter(|time| *time > 0) {
        return Some(millis(time));
    }
    raw.get(flag).and_then(Value::as_bool).filter(|on| *on).map(|_| crate::store::db::now_ms())
}

/// The conversation the legacy app kept for a session, in the same entry format this app reads.
fn conversation(state_path: &Path, id: &str) -> Vec<Entry> {
    let Some(dir) = state_path.parent() else { return vec![] };
    let path = dir.join("threads").join(format!("{}.json", crate::datadir::safe_file_stem(id)));
    std::fs::read(path).ok().and_then(|text| serde_json::from_slice::<Vec<Entry>>(&text).ok()).unwrap_or_default()
}

/// The legacy sessions already imported.
fn imported_ids(host: &Host) -> Vec<String> {
    let record = host.db.setting(SCOPE, KEY).unwrap_or(Value::Null);
    record["threads"].as_array().into_iter().flatten()
        .filter_map(|id| id.as_str().map(String::from))
        .collect()
}

fn remember(host: &Host, id: &str, source: &Path) {
    let mut record = host.db.setting(SCOPE, KEY).unwrap_or_else(|| json!({ "threads": [] }));
    if !record["threads"].is_array() {
        record["threads"] = json!([]);
    }
    if let Some(ids) = record["threads"].as_array_mut() {
        ids.push(json!(id));
    }
    record["source"] = json!(source.to_string_lossy());
    host.db.set_setting(SCOPE, KEY, &record);
}

/// Write a plan into `state.sqlite`, publishing each new thread. Returns how many threads were written.
fn apply(host: &Arc<Host>, plan: Plan, source: &Path) -> Result<usize, RpcError> {
    for project in &plan.projects {
        host.db.add_project(&project.path.to_string_lossy(), &project.name, true).map_err(RpcError::from)?;
    }
    if !plan.projects.is_empty() {
        host.publish(Event::Projects { seq: host.next_seq(), projects: super::rpc::projects(host) });
    }
    let mut written = 0;
    for thread in plan.threads {
        if host.db.thread(&thread.id).is_some() {
            // Someone already made a thread with this id (a previous run, or a fork of it): leave it alone.
            remember(host, &thread.id, source);
            continue;
        }
        // Deepest project that holds the session's folder wins, the way `threads.create` picks one.
        let project_id = host.db.projects().into_iter()
            .filter(|project| is_same_or_under(&thread.cwd, Path::new(&project.path)))
            .max_by_key(|project| project.path.len())
            .map(|project| project.id);
        let summary = ThreadSummary {
            id: thread.id.clone(),
            project_id,
            cwd: thread.cwd.to_string_lossy().into_owned(),
            title: thread.title,
            harness: thread.harness,
            model: thread.model,
            effort: thread.effort,
            status: ThreadStatus::Closed,
            created_at: thread.created_at,
            last_activity: thread.last_activity,
            last_visited_at: Some(thread.last_activity),
            pinned_at: thread.pinned_at,
            archived_at: thread.archived_at,
            snoozed_until: thread.snoozed_until,
            ..Default::default()
        };
        host.db.insert_thread(&summary).map_err(RpcError::from)?;
        // `insert_thread` writes the columns a brand-new thread has; the triage stamps come with an update.
        host.db.update_thread(&summary);
        if !thread.entries.is_empty() {
            let changed: Vec<(usize, &Entry)> = thread.entries.iter().enumerate().collect();
            host.db.save_entries(&summary.id, &changed, thread.entries.len());
        }
        host.db.set_session_id(&summary.id, thread.session_id.as_deref());
        let mut meta = host.db.thread_meta(&summary.id);
        meta["legacyId"] = json!(summary.id);
        // Without the harness's own session id, the next prompt carries the imported transcript instead.
        meta["seedHistory"] = json!(thread.session_id.is_none() && !thread.entries.is_empty());
        host.db.set_thread_meta(&summary.id, &meta);
        remember(host, &summary.id, source);
        host.publish(Event::Thread { seq: host.next_seq(), thread: summary });
        written += 1;
    }
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn legacy_state(state: Value) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("state.json"), state.to_string()).unwrap();
        dir
    }

    fn session(id: &str, title: &str, kind: &str, extra: Value) -> Value {
        let mut value = json!({
            "id": id,
            "kind": kind,
            "title": title,
            "cwd": "/work/project",
            "created_at": 1_700_000_000,
            "last_active": 1_700_000_600,
            "claude": { "session_id": format!("harness-{id}"), "harness": "claude", "model": "opus" },
        });
        if let Some(claude) = value["claude"].as_object_mut() {
            claude.extend(extra.as_object().cloned().unwrap_or_default());
        }
        value
    }

    fn projects() -> Value {
        json!([{ "id": "p1", "name": "project", "path": "/work/project", "added_at": 1_700_000_000 }])
    }

    fn host() -> (tempfile::TempDir, Arc<Host>) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().join("data")).unwrap();
        (dir, host)
    }

    #[test]
    fn a_plan_takes_agent_sessions_and_leaves_the_rest() {
        let (_dirs, host) = host();
        let state = legacy_state(json!({
            "projects": projects(),
            "sessions": [
                session("s1", "Fix the build", "Claude", json!({})),
                session("s2", "old shell", "Shell", json!({})),
                json!({
                    "id": "s3", "kind": "Claude", "title": "hidden", "hidden": true,
                    "cwd": "/work/project", "created_at": 1_700_000_000, "last_active": 1_700_000_600,
                }),
                session("s4", "child", "Claude", json!({ "parent_session": "s1" })),
            ],
        }));
        let plan = plan_at(&host, &state.path().join("state.json"), true).unwrap();
        let ids: Vec<&str> = plan.threads.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["s1"]);
        assert_eq!(plan.projects.len(), 1);
        let thread = &plan.threads[0];
        assert_eq!(thread.title, "Fix the build");
        assert_eq!(thread.session_id.as_deref(), Some("harness-s1"));
        assert_eq!(thread.created_at, 1_700_000_000_000);
    }

    #[test]
    fn the_conversation_of_the_legacy_thread_file_comes_along() {
        let (_dirs, host) = host();
        let state = legacy_state(json!({ "projects": projects(), "sessions": [session("s1", "t", "Claude", json!({}))] }));
        std::fs::create_dir_all(state.path().join("threads")).unwrap();
        std::fs::write(state.path().join("threads").join("s1.json"), json!([{"User": "hi"}, {"Agent": "hello"}]).to_string()).unwrap();
        let plan = plan_at(&host, &state.path().join("state.json"), true).unwrap();
        assert_eq!(plan.threads[0].entries, [Entry::User("hi".into()), Entry::Agent("hello".into())]);
    }

    #[tokio::test]
    async fn a_run_maps_projects_threads_and_their_triage_and_skips_a_second_time() {
        let (_dirs, host) = host();
        let state = legacy_state(json!({
            "projects": projects(),
            "sessions": [
                session("s1", "Fix the build", "Claude", json!({})),
                json!({
                    "id": "s2", "kind": "Claude", "title": "t", "custom_title": "Named", "cwd": "/work/project/sub",
                    "created_at": 1_700_000_100, "last_active": 1_700_000_700, "pinned": true,
                    "claude": { "session_id": "", "harness": "codex" },
                }),
            ],
        }));
        std::fs::create_dir_all(state.path().join("threads")).unwrap();
        std::fs::write(state.path().join("threads").join("s1.json"), json!([{"User": "hi"}]).to_string()).unwrap();
        let plan = scan(&host, state.path().join("state.json"), true).await.unwrap();
        assert_eq!(apply(&host, plan, &state.path().join("state.json")).unwrap(), 2);

        let projects = host.db.projects();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].name, "project");
        let first = host.db.thread("s1").unwrap();
        assert_eq!(first.project_id.as_deref(), Some(projects[0].id.as_str()));
        assert_eq!(first.title, "Fix the build");
        assert_eq!(first.model.as_deref(), Some("opus"));
        assert_eq!(host.db.entries("s1"), [Entry::User("hi".into())]);
        assert_eq!(host.db.session_id("s1").as_deref(), Some("harness-s1"));
        assert_eq!(host.db.thread_meta("s1")["legacyId"], json!("s1"));
        let second = host.db.thread("s2").unwrap();
        assert_eq!(second.title, "Named");
        assert_eq!(second.harness, Harness::Codex);
        assert!(second.pinned_at.is_some());
        assert_eq!(host.db.session_id("s2"), None, "an empty session id imports as none");
        assert_eq!(host.db.thread_meta("s2")["seedHistory"], json!(false));

        // Nothing is left to do the second time, and nothing is overwritten.
        let again = scan(&host, state.path().join("state.json"), true).await.unwrap();
        assert_eq!(again.threads.len(), 0);
        assert_eq!(again.projects.len(), 0);
        assert_eq!(apply(&host, again, &state.path().join("state.json")).unwrap(), 0);
    }

    #[tokio::test]
    async fn a_deleted_import_is_not_brought_back() {
        let (_dirs, host) = host();
        let state = legacy_state(json!({ "projects": projects(), "sessions": [session("s1", "t", "Claude", json!({}))] }));
        let plan = scan(&host, state.path().join("state.json"), true).await.unwrap();
        assert_eq!(apply(&host, plan, &state.path().join("state.json")).unwrap(), 1);
        host.db.delete_thread("s1");
        let again = scan(&host, state.path().join("state.json"), true).await.unwrap();
        assert!(again.threads.is_empty());
    }

    #[test]
    fn a_missing_or_broken_state_file_is_reported() {
        let (_dirs, host) = host();
        let dir = tempfile::tempdir().unwrap();
        let missing = plan_at(&host, &dir.path().join("state.json"), false).unwrap_err();
        assert!(missing.contains("Could not read"), "{missing}");
        std::fs::write(dir.path().join("state.json"), "not json").unwrap();
        let broken = plan_at(&host, &dir.path().join("state.json"), false).unwrap_err();
        assert!(broken.contains("is not the earlier m4code's state file"), "{broken}");
    }
}
