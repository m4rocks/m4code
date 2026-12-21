//! Auto effort, agent suggestions and the observations they learn from. Observations hold only measurements and
//! settings, never prompts or replies.
use super::Host;
use crate::protocol::{ErrorCode, RpcError};
use crate::store::db::now_ms;
use serde_json::{Value, json};
use rusqlite::params;

pub(super) fn history(host: &Host, limit: usize) -> Vec<Value> {
    rows(host, "SELECT data FROM observations ORDER BY at DESC, id LIMIT ?", limit)
}

/// Rows per peer sync: an observation is a few hundred bytes, so this stays well under the 2 MB body limit.
pub(super) const SYNC_ROWS: usize = 2_000;

/// What a peer sync sends: the most recently changed rows.
pub(super) fn changed(host: &Host, limit: usize) -> Vec<Value> {
    rows(host, "SELECT data FROM observations ORDER BY updated DESC, id LIMIT ?", limit)
}

fn rows(host: &Host, sql: &str, limit: usize) -> Vec<Value> {
    let db = host.db.lock();
    let Ok(mut q) = db.prepare(sql) else { return vec![] };
    let Ok(rows) = q.query_map([limit], |r| r.get::<_, String>(0)) else { return vec![] };
    rows.flatten().filter_map(|s| serde_json::from_str(&s).ok()).collect()
}

fn invalid() -> RpcError {
    RpcError::new(ErrorCode::BadRequest, "Malformed intelligence request.")
}

// Historical ratings remain valid in stored observations and peer sync.
const FEEDBACK: &[&str] = &["Helpful", "Too shallow", "Too verbose", "Missed the point"];

/// Whether a row is a well-formed observation: known keys only, each of the right type and size.
fn valid(row: &Value) -> bool {
    let (Some(id), Some(at)) = (row["id"].as_str(), row["at"].as_i64()) else { return false };
    let updated = row.get("updated").map_or(Some(at), Value::as_i64);
    uuid::Uuid::parse_str(id).is_ok() && at >= 0 && updated.is_some_and(|u| u >= at && u <= now_ms() + 300_000)
        && ["role","model","harness","effort","reason"].iter().all(|k| row[k].as_str().is_some_and(|s| s.len() <= 512))
        && row["feedback"].as_str().is_none_or(|s| FEEDBACK.contains(&s))
        && row.as_object().is_some_and(|obj| obj.iter().all(|(key,v)| match key.as_str() {
            "role"|"model"|"harness"|"effort"|"reason"|"id"|"at"|"updated" => true,
            "kind"|"feedback" => v.as_str().is_some_and(|s| s.len() <= 64),
            "failed" | "rewound" | "bust" => v.is_boolean(),
            "input"|"output"|"cached"|"written"|"durationMs"|"entry"|"context"|"gap" => v.is_u64(),
            "quota"|"forecast" => v.as_f64().is_some_and(|n| (0.0..=100.0).contains(&n)),
            _ => false,
        }))
}

/// An import: every row must be valid, or nothing is written.
pub(super) fn merge(host: &Host, rows: Vec<Value>) -> Result<bool, RpcError> {
    if rows.len() > 10_000 || !rows.iter().all(valid) { return Err(invalid()); }
    write(host, &rows)
}

/// A peer's batch: a bad or clock-skewed row is skipped on its own instead of costing the whole batch.
pub(super) fn merge_peer(host: &Host, rows: Vec<Value>) -> bool {
    let good: Vec<Value> = rows.into_iter().take(10_000).filter(valid).collect();
    write(host, &good).unwrap_or_else(|e| { tracing::warn!("Could not merge peer observations: {}", e.message); false })
}

fn write(host: &Host, rows: &[Value]) -> Result<bool, RpcError> {
    let mut db = host.db.lock();
    let tx = db.transaction().map_err(RpcError::from)?;
    let mut changed = false;
    for row in rows {
        let at = row["at"].as_i64().unwrap_or_default();
        changed |= tx.execute("INSERT INTO observations VALUES (?1,?2,?3,?4)
            ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated=excluded.updated
            WHERE excluded.updated > observations.updated OR (excluded.updated = observations.updated AND excluded.data > observations.data)",
            params![row["id"].as_str(), at, row["updated"].as_i64().unwrap_or(at), row.to_string()]).map_err(RpcError::from)? > 0;
    }
    tx.commit().map_err(RpcError::from)?;
    Ok(changed)
}

pub(super) fn call(host: &Host, method: &str, p: Value) -> Result<Value, RpcError> {
    match method {
        "intelligence.session" => {
            let meta = host.db.thread_meta(p["id"].as_str().ok_or_else(invalid)?);
            Ok(json!({"autoEffort": meta["autoEffort"] == true, "level": meta["autoLevel"], "hint": meta["autoHint"], "advisor": meta["advisorModel"]}))
        }
        // `model` is `{ harness, id }`, or null to follow the `advisor_model` setting.
        "intelligence.advisor" => {
            let id = p["id"].as_str().ok_or_else(invalid)?;
            let model = match &p["model"] {
                Value::Null => Value::Null,
                model => json!(serde_json::from_value::<crate::store::TextGenerationModel>(model.clone()).map_err(|_| invalid())?),
            };
            let mut meta = host.db.thread_meta(id);
            meta["advisorModel"] = model;
            host.db.set_thread_meta(id, &meta);
            Ok(json!(true))
        }
        "intelligence.autoEffort" => {
            let id = p["id"].as_str().ok_or_else(invalid)?;
            let mut meta = host.db.thread_meta(id);
            meta["autoEffort"] = json!(p["on"] == true);
            host.db.set_thread_meta(id, &meta);
            Ok(json!(true))
        }
        "intelligence.nudge" => Ok(nudge(host, p["id"].as_str(), p["harness"].as_str()).unwrap_or(Value::Null)),
        _ => Err(RpcError::new(ErrorCode::Unsupported, "Unknown intelligence method.")),
    }
}

/// Records a finished turn. `gap` is how long the session sat idle before it, and `bust` marks a turn whose cache was
/// lost for a known reason (a compaction, a rewind, a model or effort change), so it never counts as an expiry.
pub(super) fn record(host: &Host, id: &str, entry: usize, start: i64, result: Option<&Value>, kind: &str) {
    let c = config(host);
    if c["autoEffort"] != true && c["suggestions"] != true { return; }
    let mut meta = host.db.thread_meta(id);
    let Some(thread) = host.db.thread(id) else { return };
    let at = now_ms();
    let level = if meta["autoEffort"] == true { meta["autoLevel"].as_str().unwrap_or("Normal") } else { "Manual" };
    let mut row = json!({
        "id": uuid::Uuid::now_v7().to_string(), "at": at, "durationMs": (at-start).max(0),
        "role": level, "model": thread.model.clone().unwrap_or_default(), "effort": thread.effort.clone().unwrap_or_default(),
        "harness": thread.harness.key(), "kind": kind, "entry": entry, "reason": "",
        "failed": result.is_none_or(|v| v["stopReason"] != "end_turn")
    });
    if kind == "turn" && let Some(worker) = meta["asymmetricKind"].as_str() {
        row["role"] = json!(worker);
        row["kind"] = json!(worker);
    }
    if let Some(u) = result.and_then(|v| crate::harness::thread::TurnUsage::parse(&v["usage"])) {
        row["input"] = json!(u.input_tokens);
        row["output"] = json!(u.output_tokens);
        if result.and_then(|v| crate::harness::thread::TurnUsage::cache_reads(&v["usage"])).is_some() {
            row["cached"] = json!(u.cached_read_tokens);
        }
        row["written"] = json!(u.cached_write_tokens);
    }
    match kind {
        "turn" => {
            if let Some(last) = meta["lastTurnEnd"].as_i64() { row["gap"] = json!((start - last).max(0)); }
            if meta.as_object_mut().and_then(|o| o.remove("cacheBust")).is_some() { row["bust"] = json!(true); }
            if let Some(context) = thread.context { row["context"] = json!(context.used); }
            meta["observations"][entry.to_string()] = row["id"].clone();
            meta["lastTurnEnd"] = json!(at);
            // The last few turns, kept apart from the entry map so a rewind (which drops entries) still counts.
            let mut recent: Vec<Value> = meta["recent"].as_array().cloned().unwrap_or_default();
            recent.push(row["id"].clone());
            let skip = recent.len().saturating_sub(4);
            meta["recent"] = Value::Array(recent.split_off(skip));
        }
        // A compaction rewrites the conversation: whatever comes next starts cold.
        "compact" => { meta["cacheBust"] = json!("compaction"); meta["lastTurnEnd"] = json!(at); }
        _ => {}
    }
    host.db.set_thread_meta(id, &meta);
    if let Err(e) = merge(host, vec![row]) {
        tracing::warn!("Could not record observation: {}", e.message);
    }
}

/// Attribute a weekly delta only when a single local run spans the readings.
/// Other clients may spend against the same account, so this is always an estimate.
pub(super) fn observe_windows(host: &Host, harness: Harness, before: &[crate::store::db::StoredWindow]) {
    let windows = host.db.usage_windows();
    for w in windows.iter().filter(|w| w.harness == harness.key() && w.id.ends_with("seven_day")) {
        let Some(old) = before.iter().find(|r| r.harness == w.harness && r.id == w.id && r.resets_at.is_some() && r.resets_at == w.resets_at) else { continue };
        let (Some(a), Some(b)) = (old.used_pct, w.used_pct) else { continue };
        if b <= a || w.checked_at - old.checked_at > 900_000 { continue; }
        let run = host.db.lock().query_row(
            "SELECT thread_id, entry_index FROM runs WHERE harness=?1 AND (ended_at IS NULL OR ended_at>?2) AND started_at<=?3
             GROUP BY harness HAVING count(*)=1 AND min(started_at)>=?2 AND max(ended_at)<=?3",
            params![harness.key(), old.checked_at, w.checked_at], |r| Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?)));
        let Ok((id, entry)) = run else { continue };
        let meta = host.db.thread_meta(&id);
        let Some(key) = meta["observations"][entry.to_string()].as_str() else { continue };
        let Ok(raw) = host.db.lock().query_row("SELECT data FROM observations WHERE id=?", [key], |r| r.get::<_,String>(0)) else { continue };
        let Ok(mut row) = serde_json::from_str::<Value>(&raw) else { continue };
        if !row["quota"].is_null() || !super::usage::model_windows(&windows, harness, row["model"].as_str()).iter().any(|r| r.id == w.id) { continue; }
        row["quota"] = json!(b-a);
        row["updated"] = json!(now_ms());
        let _ = merge(host, vec![row]);
    }
}

pub(super) mod asymmetric;
pub(super) mod policy;

/// Context size above which an expired prompt cache offers a one-click fresh session pivot.
pub(super) const COLD_PIVOT_TOKENS: u64 = 50_000;


use crate::harness::Harness;
use crate::harness::defaults::Effort;
use crate::protocol::ThreadSummary;

/// Auto effort and agent suggestions start on. The reserve is only a warning: the share of a window below which
/// m4code suggests another agent.
pub(super) fn config(host: &Host) -> Value {
    with_defaults(host.db.setting("environment", "client").unwrap_or_default()["intelligence"].take())
}

fn with_defaults(saved: Value) -> Value {
    let mut c = json!({"autoEffort": true, "suggestions": true, "reserve": 15});
    if let (Some(base), Value::Object(saved)) = (c.as_object_mut(), saved) { base.extend(saved); }
    c
}

/// How much thinking a task needs, read from the user's words: never from a plain follow-up.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Level { Light, Normal, Hard }

impl Level {
    pub(super) fn of(text: &str) -> Option<Self> {
        policy::signal(text).map(|role| match role {
            "Think" | "Review" => Self::Hard,
            "Quick" => Self::Light,
            _ => Self::Normal,
        })
    }
    fn parse(name: &str) -> Option<Self> {
        match name.to_ascii_lowercase().as_str() { "light" => Some(Self::Light), "normal" => Some(Self::Normal), "hard" => Some(Self::Hard), _ => None }
    }
    fn label(self) -> &'static str {
        match self { Self::Light => "Light", Self::Normal => "Normal", Self::Hard => "Hard" }
    }
}

/// The efforts a model accepts, lowest first.
fn efforts(host: &Host, harness: Harness, model: Option<&str>) -> Vec<Effort> {
    let infos = host.harnesses();
    let Some(info) = infos.iter().find(|h| h.harness == harness) else { return vec![] };
    let listed = model.and_then(|m| info.models.iter().find(|x| x.id == m)).and_then(|m| m.efforts.clone()).unwrap_or_else(|| info.efforts.clone());
    Effort::ALL.into_iter().filter(|e| listed.contains(e)).collect()
}

/// `wanted` if the model takes it, else the closest effort it does take: the next one up, short of Max, or the next
/// one down. A model whose efforts are unknown keeps `wanted`. A default effort the model lacks (Medium on a model
/// that offers only Low, High and Max) would otherwise fail the session's first request.
pub(super) fn fit_effort(host: &Host, harness: Harness, model: Option<&str>, wanted: Option<String>) -> Option<String> {
    fitted(&efforts(host, harness, model), wanted)
}

fn fitted(levels: &[Effort], wanted: Option<String>) -> Option<String> {
    let Some(want) = Effort::ALL.into_iter().find(|e| Some(e.name()) == wanted.as_deref()) else { return wanted };
    if levels.is_empty() || levels.contains(&want) {
        return wanted;
    }
    let rank = |e: &Effort| Effort::ALL.iter().position(|x| x == e).unwrap_or(0);
    let up = levels.iter().filter(|e| rank(e) > rank(&want) && **e != Effort::Max).min_by_key(|e| rank(e));
    let down = levels.iter().filter(|e| rank(e) < rank(&want)).max_by_key(|e| rank(e));
    up.or(down).or(levels.first()).map(|e| e.name().to_owned())
}

/// The catalog's name for a model id: Claude lists aliases such as `opus` with the model they stand for ("Opus 5.5").
fn model_name(host: &Host, harness: Harness, model: &str) -> Option<String> {
    host.harnesses().iter().find(|h| h.harness == harness)?.models.iter().find(|m| m.id == model).map(|m| m.name.clone())
}

/// The effort for a level on a model. `None` keeps the harness's own default. Max is never chosen: it is the user's to pick.
fn effort_for(level: Level, levels: &[Effort], default: Option<Effort>) -> Option<Effort> {
    let usable: Vec<Effort> = levels.iter().copied().filter(|e| *e != Effort::Max).collect();
    match level {
        _ if usable.is_empty() => None,
        Level::Light => Some(if usable.contains(&Effort::Low) { Effort::Low } else { usable[0] }),
        Level::Normal => default.filter(|d| levels.contains(d)),
        Level::Hard => Some(if usable.contains(&Effort::High) { Effort::High } else { *usable.last().unwrap() }),
    }
}

/// One step above `current`, short of Max.
fn step_up(current: Option<&str>, levels: &[Effort]) -> Option<Effort> {
    let usable: Vec<Effort> = levels.iter().copied().filter(|e| *e != Effort::Max).collect();
    let at = current.and_then(|c| usable.iter().position(|e| e.name() == c));
    match at {
        Some(i) => usable.get(i + 1).copied(),
        None => effort_for(Level::Hard, levels, None),
    }
}

/// Models that keep their cache when the effort changes mid-session (Claude Code's prompt caching notes: Fable 5.1
/// and later, and the 5.5 family). Everywhere else a change rereads the whole conversation. An alias is judged by the
/// model the catalog names for it, since `opus` moves to each new release.
fn effort_keeps_cache(host: &Host, harness: Harness, model: Option<&str>) -> bool {
    if harness != Harness::Claude { return false; }
    let Some(model) = model else { return false };
    let keeps = |s: &str| {
        let s = s.to_ascii_lowercase().replace([' ', '.'], "-");
        ["opus-5-5", "sonnet-5-5", "haiku-5-5"].iter().any(|m| s.contains(m)) || s.contains("fable")
    };
    keeps(model) || model_name(host, harness, model).is_some_and(|name| keeps(&name))
}

/// The effort a new Auto session starts with: the level its first message asks for, or the user's own effort.
pub(super) fn first_effort(host: &Host, harness: Harness, model: Option<&str>, prompt: &str) -> (Level, Option<String>) {
    let level = Level::of(prompt).unwrap_or(Level::Normal);
    let default = host.settings().new_session.effort;
    (level, effort_for(level, &efforts(host, harness, model), default).map(|e| e.name().to_owned()))
}

pub(super) fn start_auto(host: &Host, id: &str, level: Level) {
    let mut meta = host.db.thread_meta(id);
    meta["autoEffort"] = json!(true);
    meta["autoLevel"] = json!(level.label());
    host.db.set_thread_meta(id, &meta);
}

/// Whether the session's cache is most likely gone: lost for a known reason, or idle past its lifetime.
fn cold(host: &Host, thread: &ThreadSummary) -> bool {
    let meta = host.db.thread_meta(&thread.id);
    if !meta["cacheBust"].is_null() { return true; }
    match host.live_state(&thread.id).cache_expired {
        Some(expired) => expired,
        // No running session to ask (closed, or the host restarted): go by the last turn and the known lifetime.
        None => meta["lastTurnEnd"].as_i64()
            .zip(crate::harness::compaction::cache_minutes(thread.harness, &Value::Null).or_else(|| measured_minutes(host, thread)))
            .is_some_and(|(last, minutes)| now_ms() - last > minutes * 60_000),
    }
}

/// The effort to switch to before this message, if any. Effort moves at a clear change of task, an agent's hint, or
/// after the last two turns failed or were undone; on most models it moves only while the cache is cold,
/// because changing it rereads the whole conversation.
pub(super) fn next_effort(host: &Host, thread: &ThreadSummary, text: &str) -> Option<String> {
    let mut meta = host.db.thread_meta(&thread.id);
    if config(host)["autoEffort"] != true || meta["autoEffort"] != true || text.trim_start().starts_with('/') { return None; }
    let hint = meta.as_object_mut().and_then(|o| o.remove("autoHint")).and_then(|h| h.as_str().and_then(Level::parse));
    if hint.is_some() { host.db.set_thread_meta(&thread.id, &meta); }
    let levels = efforts(host, thread.harness, thread.model.as_deref());
    let current = thread.effort.as_deref();
    let escalate = struggling(host, &thread.id);
    let (level, target) = if escalate {
        (Level::Hard, step_up(current, &levels))
    } else {
        let level = hint.or_else(|| Level::of(text))?;
        (level, effort_for(level, &levels, host.settings().new_session.effort))
    };
    let target = target.map(|e| e.name().to_owned());
    if target.is_none() || target.as_deref() == current { return None; }
    let keeps = effort_keeps_cache(host, thread.harness, thread.model.as_deref());
    if !(escalate || keeps || cold(host, thread)) { return None; }
    let mut meta = host.db.thread_meta(&thread.id);
    meta["autoLevel"] = json!(level.label());
    if !keeps { meta["cacheBust"] = json!("effort"); }
    host.db.set_thread_meta(&thread.id, &meta);
    target
}

/// The last two turns failed or were undone.
fn struggling(host: &Host, id: &str) -> bool {
    let rows = recent(host, id, 2);
    rows.len() == 2 && rows.iter().all(|r| r["failed"] == true || r["rewound"] == true)
}

/// The session's latest turn observations, newest first.
fn recent(host: &Host, id: &str, n: usize) -> Vec<Value> {
    let meta = host.db.thread_meta(id);
    let keys: Vec<String> = meta["recent"].as_array().into_iter().flatten().rev().take(n).filter_map(|v| v.as_str().map(str::to_owned)).collect();
    keys.iter().filter_map(|key| {
        host.db.lock().query_row("SELECT data FROM observations WHERE id=?", [key], |r| r.get::<_, String>(0)).ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
    }).collect()
}

/// A rewind undoes the turns from `from` on: their observations count against the setting that made them, and the
/// conversation that follows starts cold.
pub(super) fn rewound(host: &Host, id: &str, from: usize) {
    let mut meta = host.db.thread_meta(id);
    meta["cacheBust"] = json!("rewind");
    let gone: Vec<String> = meta["observations"].as_object().map(|map| map.iter()
        .filter(|(index, _)| index.parse::<usize>().is_ok_and(|i| i >= from))
        .filter_map(|(_, key)| key.as_str().map(str::to_owned)).collect()).unwrap_or_default();
    if let Some(map) = meta["observations"].as_object_mut() { map.retain(|index, _| index.parse::<usize>().is_ok_and(|i| i < from)); }
    host.db.set_thread_meta(id, &meta);
    for key in gone {
        let Ok(raw) = host.db.lock().query_row("SELECT data FROM observations WHERE id=?", [&key], |r| r.get::<_, String>(0)) else { continue };
        let Ok(mut row) = serde_json::from_str::<Value>(&raw) else { continue };
        row["rewound"] = json!(true);
        row["updated"] = json!(now_ms());
        let _ = merge(host, vec![row]);
    }
}

/// Supported effort string for an asymmetric worker on `harness`/`model`, respecting its advertised efforts.
pub(super) fn worker_effort(host: &Host, harness: Harness, model: Option<&str>, level: Level) -> Option<String> {
    effort_for(level, &efforts(host, harness, model), host.settings().new_session.effort)
        .map(|e| e.name().to_owned())
}

/// A change that rereads the whole conversation on the next turn: a model change, a manual effort change, a handoff.
pub(super) fn bust(host: &Host, id: &str, why: &str) {
    let mut meta = host.db.thread_meta(id);
    meta["cacheBust"] = json!(why);
    host.db.set_thread_meta(id, &meta);
}

/// The agent's `suggest_effort` hint, applied at the user's next message.
pub(super) fn hint(host: &Host, id: &str, args: &Value) -> Result<String, String> {
    let mut meta = host.db.thread_meta(id);
    if meta["autoEffort"] != true { return Err("Auto effort is off for this session.".into()); }
    let Some(level) = args["level"].as_str().and_then(Level::parse) else { return Err("Use light, normal or hard.".into()) };
    meta["autoHint"] = json!(level.label());
    host.db.set_thread_meta(id, &meta);
    Ok("Noted. m4code adjusts the effort at the user's next message if it can do so without losing the cache.".into())
}

/// Require a repeatable boundary for this adapter and model. A lone miss can be an eviction,
/// and a hit after a longer pause contradicts the shorter expiry. Use the shorter of the two
/// longest observed hits, never the gap that already missed. No extra prompts are sent.
pub(super) fn measured_minutes(host: &Host, thread: &ThreadSummary) -> Option<i64> {
    let model = thread.model.as_deref().filter(|id| !id.is_empty())?;
    let mut hits = Vec::new();
    let mut misses = Vec::new();
    for row in history(host, 2_000) {
        if row["harness"] != thread.harness.key() || row["model"] != model || row["kind"] != "turn"
            || row["bust"] == true || row["failed"] != false || row["rewound"] == true
        {
            continue;
        }
        let (Some(gap), Some(input), Some(cached)) = (row["gap"].as_i64(), row["input"].as_u64(), row["cached"].as_u64()) else { continue };
        if input < 2_000 || !(0..=86_400_000).contains(&gap) { continue; }
        let ratio = cached as f64 / input as f64;
        if ratio >= 0.5 { hits.push(gap); }
        if ratio < 0.1 { misses.push(gap); }
    }
    hits.sort_unstable_by(|a, b| b.cmp(a));
    misses.sort_unstable();
    let warm = *hits.get(1)?;
    let cold = *misses.get(1)?;
    // Both hits and both misses must bracket the same narrow interval.
    (warm >= 60_000 && hits[0] < misses[0] && cold - warm <= (warm / 5).max(60_000))
        .then_some(warm / 60_000)
}

/// What is left of an agent's tightest usage window.
#[derive(Clone)]
struct Room { left: f64, label: String, reset: Option<i64>, ahead: f32 }

/// An agent's tightest usage window, from a reading less than an hour old.
fn headroom(host: &Host, harness: Harness, model: Option<&str>) -> Option<Room> {
    room_in(&host.db.usage_windows(), harness, model)
}

fn room_in(windows: &[crate::store::db::StoredWindow], harness: Harness, model: Option<&str>) -> Option<Room> {
    let now = now_ms();
    // The model matters where an agent keeps separate limits per model family.
    super::usage::model_windows(windows, harness, model).into_iter()
        .filter(|w| w.resets_at.is_none_or(|end| end > now) && now - w.checked_at < 3_600_000)
        .filter_map(|w| Some(Room {
            left: 100.0 - f64::from(w.used_pct?), label: w.label.clone(), reset: w.resets_at,
            ahead: match super::usage::pace(w.used_pct, w.resets_at, w.duration_mins, now) { crate::protocol::Pace::Ahead { points } => points, _ => 0.0 },
        }))
        .min_by(|a, b| a.left.total_cmp(&b.left))
}

fn until(reset: Option<i64>) -> String {
    let Some(end) = reset else { return "an unknown time".into() };
    let minutes = ((end - now_ms()) / 60_000).max(1);
    if minutes < 90 { format!("{minutes} min") } else if minutes < 48 * 60 { format!("{}h", minutes / 60) } else { format!("{}d", minutes / 1440) }
}

/// A model to suggest on another agent: one the user starred there, the new-session model if that agent is the
/// default one, or its first model.
fn model_on(host: &Host, harness: Harness) -> Option<String> {
    let client = host.db.setting("environment", "client").unwrap_or_default();
    let starred = client["favoriteModels"].as_array().into_iter().flatten().filter_map(Value::as_str)
        .filter_map(|k| k.split_once(':')).find(|(h, _)| *h == harness.key()).map(|(_, m)| m.to_owned());
    let settings = host.settings();
    let infos = host.harnesses();
    let info = infos.iter().find(|h| h.harness == harness)?;
    starred.filter(|m| info.models.iter().any(|x| &x.id == m))
        .or_else(|| (settings.harness == harness).then(|| settings.new_session.model.clone()).flatten())
        .or_else(|| info.models.first().map(|m| m.id.clone()))
}

/// One suggestion to use another agent, when there is a clear reason: the current agent is low or spending too fast,
/// the session's cache is gone so switching is cheap, or another agent is about to reset with most of its window unused.
pub(super) fn nudge(host: &Host, id: Option<&str>, harness: Option<&str>) -> Option<Value> {
    let c = config(host);
    if c["suggestions"] != true { return None; }
    let thread = id.and_then(|id| host.db.thread(id));
    // Never in the middle of a turn, and never to a subagent: its parent chose its agent.
    use crate::protocol::ThreadStatus::{NeedsYou, Starting, Working};
    if thread.as_ref().is_some_and(|t| matches!(t.status, Working | Starting | NeedsYou) || t.is_subagent()) { return None; }
    let current = thread.as_ref().map(|t| t.harness).or_else(|| harness.and_then(|k| Harness::registered().find(|h| h.key() == k)))?;
    let current_model = thread.as_ref().and_then(|t| t.model.clone()).or_else(|| model_on(host, current));
    let Room { left, label, reset, ahead } = headroom(host, current, current_model.as_deref())?;
    let reserve = c["reserve"].as_f64().unwrap_or(15.0);
    let others: Vec<(Harness, Room)> = host.harnesses().iter()
        .filter(|h| h.enabled && h.problem.is_none() && h.harness != current && !h.models.is_empty())
        .filter_map(|h| Some((h.harness, headroom(host, h.harness, model_on(host, h.harness).as_deref())?))).collect();
    let (best, room) = others.iter().max_by(|a, b| a.1.left.total_cmp(&b.1.left)).cloned()?;
    let best_left = room.left;
    let best_label = &room.label;
    let (name, other) = (current.name(), best.name());
    let soon = others.iter().filter(|(h, r)| thread.is_none() && *h != current && r.left >= 50.0 && r.left > left
        && r.reset.is_some_and(|end| end - now_ms() < 90 * 60_000)).max_by(|a, b| a.1.left.total_cmp(&b.1.left)).cloned();
    let (kind, text, target) = if left <= reserve && best_left >= left + 20.0 {
        ("limit", format!("{name} has {left:.0}% of its {label} limit left (resets in {}). {other} has {best_left:.0}% of its {best_label} limit left.", until(reset)), best)
    } else if thread.as_ref().is_some_and(|t| cold(host, t)) && best_left >= left + 25.0 {
        ("cache", format!("This session's cache has most likely expired, so switching costs little now. {other} has {best_left:.0}% of its {best_label} limit left; {name} has {left:.0}% of its {label} limit left."), best)
    } else if ahead >= 15.0 && best_left >= left + 25.0 {
        ("pace", format!("At this pace {name} runs out before its {label} limit resets in {}. {other} has {best_left:.0}% of its {best_label} limit left.", until(reset)), best)
    } else if let Some((h, r)) = soon {
        ("unused", format!("{}'s {} limit resets in {} with {:.0}% unused.", h.name(), r.label, until(r.reset), r.left), h)
    } else {
        return None;
    };
    Some(json!({"kind": kind, "text": text, "harness": target.key(), "model": model_on(host, target)}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    const HOUR: i64 = 3_600_000;

    fn info(harness: &str, models: &[(&str, &[&str])]) -> Value {
        json!({
            "harness": harness, "name": harness, "enabled": true, "problem": null,
            "models": models.iter().map(|(id, efforts)| json!({"id": id, "name": id, "efforts": efforts})).collect::<Vec<_>>(),
            "efforts": [], "permissions": ["read-only", "auto"], "capabilities": [], "commands": [],
        })
    }

    fn host(client: Value, infos: Vec<Value>) -> (tempfile::TempDir, Arc<Host>) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        host.db.set_setting("environment", "client", &client);
        *host.harnesses.lock().unwrap() = serde_json::from_value(Value::Array(infos)).unwrap();
        (dir, host)
    }

    fn reading(host: &Host, harness: &str, used: f32, reset_in: i64) {
        let now = now_ms();
        host.db.save_usage_window(harness, "five_hour", "5-hour", Some(used), Some(now + reset_in), Some(300));
    }

    fn thread(host: &Host, harness: Harness, model: &str, effort: Option<&str>) -> ThreadSummary {
        let mut t = super::super::new_thread("/tmp", None, harness);
        t.model = Some(model.into());
        t.effort = effort.map(Into::into);
        host.db.insert_thread(&t).unwrap();
        start_auto(host, &t.id, Level::Normal);
        t
    }

    fn turn(host: &Host, t: &ThreadSummary, entry: usize, failed: bool) {
        let id = uuid::Uuid::now_v7().to_string();
        merge(host, vec![json!({"id": id, "at": entry, "updated": entry, "role": "Normal", "model": "m", "harness": "claude",
            "effort": "", "reason": "", "kind": "turn", "failed": failed})]).unwrap();
        let mut meta = host.db.thread_meta(&t.id);
        meta["observations"][entry.to_string()] = json!(id);
        let mut recent = meta["recent"].as_array().cloned().unwrap_or_default();
        recent.push(json!(id));
        meta["recent"] = Value::Array(recent);
        host.db.set_thread_meta(&t.id, &meta);
    }

    #[test]
    fn auto_effort_and_suggestions_start_on() {
        let c = with_defaults(Value::Null);
        assert_eq!((c["autoEffort"].clone(), c["suggestions"].clone(), c["reserve"].clone()), (json!(true), json!(true), json!(15)));
        assert_eq!(with_defaults(json!({"suggestions": false}))["suggestions"], false);
    }

    #[test]
    fn an_effort_the_model_lacks_moves_to_the_closest_it_has() {
        let flash = [Effort::Low, Effort::High, Effort::Max];
        assert_eq!(fitted(&flash, Some("medium".into())).as_deref(), Some("high"));
        assert_eq!(fitted(&flash, Some("xhigh".into())).as_deref(), Some("high"));
        assert_eq!(fitted(&flash, Some("low".into())).as_deref(), Some("low"));
        assert_eq!(fitted(&[], Some("medium".into())).as_deref(), Some("medium"), "unknown efforts keep the choice");
        assert_eq!(fitted(&[Effort::Max], Some("medium".into())).as_deref(), Some("max"));
        assert_eq!(fitted(&flash, None), None);
        assert_eq!(fitted(&flash, Some("minimal".into())).as_deref(), Some("minimal"), "a name m4code does not know passes through");
    }

    #[test]
        fn efforts_follow_the_task_and_never_reach_max() {
        let all = [Effort::Low, Effort::Medium, Effort::High, Effort::Xhigh, Effort::Max];
        assert_eq!(effort_for(Level::Light, &all, None), Some(Effort::Low));
        assert_eq!(effort_for(Level::Hard, &all, None), Some(Effort::High));
        assert_eq!(effort_for(Level::Normal, &all, Some(Effort::Medium)), Some(Effort::Medium));
        assert_eq!(effort_for(Level::Hard, &[], None), None);
        assert_eq!(step_up(Some("high"), &all), Some(Effort::Xhigh));
        assert_eq!(step_up(Some("xhigh"), &all), None);
    }

    #[test]
    fn a_new_session_starts_at_the_effort_its_first_message_asks_for() {
        let (_dir, host) = host(json!({}), vec![info("claude", &[("opus", &["low", "medium", "high", "max"])])]);
        assert_eq!(first_effort(&host, Harness::Claude, Some("opus"), "Brainstorm a plan for onboarding"), (Level::Hard, Some("high".into())));
        assert_eq!(first_effort(&host, Harness::Claude, Some("opus"), "Fix a typo in the readme").1.as_deref(), Some("low"));
    }

    #[test]
    fn effort_changes_only_when_the_cache_is_cold_or_the_session_struggles() {
        let (_dir, host) = host(json!({}), vec![info("codex", &[("gpt", &["low", "medium", "high"])])]);
        let t = thread(&host, Harness::Codex, "gpt", Some("medium"));
        // A warm cache on a model that rereads everything on an effort change: keep the effort.
        assert_eq!(next_effort(&host, &t, "Let's debug the crash"), None);
        assert_eq!(next_effort(&host, &t, "what else?"), None);
        bust(&host, &t.id, "compaction");
        assert_eq!(next_effort(&host, &t, "Let's debug the crash").as_deref(), Some("high"));
        // Historical ratings no longer raise effort.
        let t = thread(&host, Harness::Codex, "gpt", Some("low"));
        turn(&host, &t, 1, false);
        let mut row = recent(&host, &t.id, 1).remove(0);
        row["feedback"] = json!("Too shallow");
        row["updated"] = json!(now_ms() + 1);
        assert!(merge(&host, vec![row]).unwrap());
        assert_eq!(next_effort(&host, &t, "try again"), None);
        // Two failures in a row step up even with a warm cache.
        let t = thread(&host, Harness::Codex, "gpt", Some("low"));
        turn(&host, &t, 1, true);
        turn(&host, &t, 3, true);
        assert_eq!(next_effort(&host, &t, "try again").as_deref(), Some("medium"));
        // Two rewound turns count as struggling too, although a rewind drops them from the entry map.
        let t = thread(&host, Harness::Codex, "gpt", Some("low"));
        turn(&host, &t, 1, false);
        turn(&host, &t, 3, false);
        rewound(&host, &t.id, 0);
        let mut meta = host.db.thread_meta(&t.id);
        meta.as_object_mut().unwrap().remove("cacheBust");
        host.db.set_thread_meta(&t.id, &meta);
        assert!(struggling(&host, &t.id));
        // Off for the session: never touched.
        host.db.set_thread_meta(&t.id, &json!({}));
        assert_eq!(next_effort(&host, &t, "Let's debug the crash"), None);
    }

    #[test]
    fn a_claude_alias_keeps_the_cache_when_its_model_does() {
        let mut claude = info("claude", &[("opus", &["low", "medium", "high"]), ("sonnet", &["low", "medium", "high"])]);
        claude["models"][0]["name"] = json!("Opus 5.5");
        claude["models"][1]["name"] = json!("Sonnet 4.6");
        let (_dir, host) = host(json!({}), vec![claude]);
        assert!(effort_keeps_cache(&host, Harness::Claude, Some("opus")));
        assert!(effort_keeps_cache(&host, Harness::Claude, Some("claude-opus-5-5")));
        assert!(!effort_keeps_cache(&host, Harness::Claude, Some("sonnet")));
        assert!(!effort_keeps_cache(&host, Harness::Codex, Some("opus")));
        // A warm cache no longer holds the effort back on an alias of a model that keeps it.
        let t = thread(&host, Harness::Claude, "opus", Some("medium"));
        assert_eq!(next_effort(&host, &t, "Let's debug the crash").as_deref(), Some("high"));
    }

    #[test]
    fn closed_codex_sessions_use_the_known_thirty_minute_lifetime() {
        let (_dir, host) = host(json!({}), vec![]);
        let t = thread(&host, Harness::Codex, "gpt", None);
        for (minutes, expired) in [(29, false), (31, true)] {
            let mut meta = host.db.thread_meta(&t.id);
            meta["lastTurnEnd"] = json!(now_ms() - minutes * 60_000);
            host.db.set_thread_meta(&t.id, &meta);
            assert_eq!(cold(&host, &t), expired);
        }
    }

    #[test]
    fn a_closed_session_goes_cold_by_its_last_turn_and_the_known_lifetime() {
        let (_dir, host) = host(json!({}), vec![]);
        let t = thread(&host, Harness::OpenCode, "gpt", None);
        let mut meta = host.db.thread_meta(&t.id);
        meta["lastTurnEnd"] = json!(now_ms() - 20 * 60_000);
        host.db.set_thread_meta(&t.id, &meta);
        assert!(!cold(&host, &t), "no lifetime known: never guessed");
        let row = |gap: i64, cached: u64, bust: bool| json!({"id": uuid::Uuid::now_v7().to_string(), "at": 1, "updated": 1, "role": "Manual",
            "model": "gpt", "harness": "opencode", "effort": "", "reason": "", "kind": "turn", "failed": false,
            "gap": gap * 1000, "input": 10_000, "cached": cached, "bust": bust});
        merge(&host, vec![row(600, 9_000, false), row(620, 0, false)]).unwrap();
        assert_eq!(measured_minutes(&host, &t), None, "a single hit and miss prove too little");
        merge(&host, vec![row(610, 9_000, false), row(650, 0, false), row(400, 0, true)]).unwrap();
        assert_eq!(measured_minutes(&host, &t), Some(10));
        assert!(cold(&host, &t));
        assert_eq!(measured_minutes(&host, &thread(&host, Harness::OpenCode, "other", None)), None);
        merge(&host, vec![row(800, 9_000, false)]).unwrap();
        assert_eq!(measured_minutes(&host, &t), None, "later hits contradict the expiry");
    }

    #[test]
    fn suggestions_label_different_limiting_windows() {
        let (_dir, host) = host(json!({}),
            vec![info("codex", &[("gpt", &[])]), info("claude", &[("opus", &[])])]);
        reading(&host, "codex", 95.0, HOUR);
        reading(&host, "claude", 10.0, HOUR);
        host.db.save_usage_window("claude", "seven_day", "7-day", Some(70.0), Some(now_ms() + 24 * HOUR), Some(10080));
        let t = thread(&host, Harness::Codex, "gpt", None);
        let n = nudge(&host, Some(&t.id), None).unwrap();
        let text = n["text"].as_str().unwrap();
        assert!(text.contains("5% of its 5-hour limit left"), "{text}");
        assert!(text.contains("Claude Code has 30% of its 7-day limit left"), "{text}");
    }

    #[test]
    fn suggestions_need_a_clear_reason_and_another_agent_with_room() {
        let (_dir, host) = host(json!({"favoriteModels": ["codex:gpt-pro"]}),
            vec![info("claude", &[("opus", &[])]), info("codex", &[("gpt", &[]), ("gpt-pro", &[])])]);
        reading(&host, "claude", 50.0, 3 * HOUR);
        reading(&host, "codex", 40.0, 3 * HOUR);
        let t = thread(&host, Harness::Claude, "opus", None);
        assert!(nudge(&host, Some(&t.id), None).is_none(), "both agents are fine");
        reading(&host, "claude", 90.0, 2 * HOUR);
        let n = nudge(&host, Some(&t.id), None).unwrap();
        assert_eq!((n["kind"].as_str(), n["harness"].as_str(), n["model"].as_str()), (Some("limit"), Some("codex"), Some("gpt-pro")));
        reading(&host, "claude", 68.0, 2 * HOUR);
        assert!(nudge(&host, Some(&t.id), None).is_none());
        bust(&host, &t.id, "compaction");
        assert_eq!(nudge(&host, Some(&t.id), None).unwrap()["kind"], "cache");
        // A new session hears about a window that resets soon with most of it unused.
        reading(&host, "codex", 30.0, 30 * 60_000);
        assert_eq!(nudge(&host, None, Some("claude")).unwrap()["kind"], "unused");
        host.db.set_setting("environment", "client", &json!({"intelligence": {"suggestions": false}}));
        assert!(nudge(&host, Some(&t.id), None).is_none());
    }

    #[test]
    fn imports_are_validated_deduplicated_and_last_writer_wins() {
        let (_dir, host) = host(json!({}), vec![]);
        let id = uuid::Uuid::now_v7().to_string();
        let row = json!({"id": id, "at": 1, "updated": 1, "role": "<script>alert(1)</script>", "model": "m", "harness": "claude",
            "effort": "", "reason": "r", "kind": "turn", "failed": false});
        assert!(merge(&host, vec![row.clone()]).unwrap());
        assert!(!merge(&host, vec![row.clone()]).unwrap(), "a duplicate import changes nothing");
        let mut older = row.clone();
        older["feedback"] = json!("Helpful");
        assert!(!merge(&host, vec![older]).unwrap(), "an equal-time edit with smaller data loses");
        let mut newer = row.clone();
        newer["updated"] = json!(2);
        newer["feedback"] = json!("Too shallow");
        assert!(merge(&host, vec![newer]).unwrap());
        assert_eq!(history(&host, 10)[0]["feedback"], "Too shallow");
        for bad in [json!({"secret": "x"}), json!({"feedback": "Great"}), json!({"id": "not-a-uuid"}), json!({"quota": 140.0}), json!({"input": -1})] {
            let mut r = row.clone();
            for (k, v) in bad.as_object().unwrap() { r[k] = v.clone(); }
            assert!(merge(&host, vec![r]).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_peer_batch_skips_bad_rows_and_fits_the_body_limit() {
        let (_dir, host) = host(json!({}), vec![]);
        let row = |at: i64| json!({"id": uuid::Uuid::now_v7().to_string(), "at": at, "updated": at, "role": "Normal",
            "model": "claude-opus-5-5", "harness": "claude", "effort": "high", "kind": "turn", "failed": false, "entry": 12,
            "input": 123_456, "output": 4_567, "cached": 100_000, "written": 2_000, "durationMs": 54_321, "context": 150_000,
            "gap": 1_800_000, "bust": false, "forecast": 1.25, "quota": 1.5, "feedback": "Helpful", "reason": ""});
        let mut bad = row(5);
        bad["updated"] = json!("soon");
        assert!(merge_peer(&host, vec![row(1), bad, row(2)]));
        assert_eq!(history(&host, 10).len(), 2);
        for at in 3..=(SYNC_ROWS as i64 + 50) { merge(&host, vec![row(at)]).unwrap(); }
        let batch = changed(&host, SYNC_ROWS);
        assert_eq!(batch.len(), SYNC_ROWS);
        assert!(serde_json::to_vec(&batch).unwrap().len() < 1_500_000, "a sync batch must stay under the 2 MB body limit");
    }

    #[test]
    fn a_session_advisor_beats_the_setting_and_null_clears_it() {
        let (_dir, host) = host(json!({}), vec![]);
        let t = thread(&host, Harness::Claude, "m", None);
        let pick = |model: Value| call(&host, "intelligence.advisor", json!({"id": t.id, "model": model})).unwrap();
        assert_eq!(asymmetric::preferred_advisor(&host, &t.id), None);
        host.db.set_setting("environment", "settings", &json!({"advisor_model": {"harness": "codex", "id": "gpt-pro"}}));
        assert_eq!(asymmetric::preferred_advisor(&host, &t.id).as_deref(), Some("codex:gpt-pro"));
        pick(json!({"harness": "claude", "id": "opus"}));
        assert_eq!(asymmetric::preferred_advisor(&host, &t.id).as_deref(), Some("claude:opus"));
        assert_eq!(call(&host, "intelligence.session", json!({"id": t.id})).unwrap()["advisor"], json!({"harness": "claude", "id": "opus"}));
        pick(Value::Null);
        assert_eq!(asymmetric::preferred_advisor(&host, &t.id).as_deref(), Some("codex:gpt-pro"));
        assert!(call(&host, "intelligence.advisor", json!({"id": t.id, "model": {"harness": "nope", "id": "x"}})).is_err());
    }

    #[test]
    fn a_rewind_marks_the_undone_turns_and_busts_the_cache() {
        let (_dir, host) = host(json!({}), vec![]);
        let t = thread(&host, Harness::Claude, "m", None);
        turn(&host, &t, 1, false);
        turn(&host, &t, 5, false);
        rewound(&host, &t.id, 3);
        let rows = history(&host, 10);
        assert_eq!(rows.iter().filter(|r| r["rewound"] == true).count(), 1);
        let meta = host.db.thread_meta(&t.id);
        assert!(meta["observations"]["5"].is_null() && meta["cacheBust"] == "rewind");
    }
}
