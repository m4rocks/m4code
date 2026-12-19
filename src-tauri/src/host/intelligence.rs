//! Observations contain only measurements and routing metadata, never prompts or replies.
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

/// What a peer sync sends: the most recently changed rows, so feedback given on an old turn still travels.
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
    RpcError::new(ErrorCode::BadRequest, "Expected an m4code intelligence export.")
}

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
            "failed" | "rewound" => v.is_boolean(),
            "input"|"output"|"cached"|"written"|"durationMs"|"entry"|"context" => v.is_u64(),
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
            Ok(json!({
                "role": meta["autoRole"],
                "reason": meta["autoReason"],
                "hint": meta["autoHint"],
                "effortPinned": meta["manualEffortPinned"] == true,
                "effortReason": meta["autoEffortReason"],
            }))
        }
        "intelligence.unpinEffort" => {
            let id = p["id"].as_str().ok_or_else(invalid)?;
            if host.db.thread(id).is_none() {
                return Err(RpcError::new(ErrorCode::NotFound, "No such session."));
            }
            let mut meta = host.db.thread_meta(id);
            if let Some(obj) = meta.as_object_mut() {
                obj.remove("manualEffortPinned");
                obj.remove("autoEffortReason");
            }
            host.db.set_thread_meta(id, &meta);
            host.publish_row(id);
            Ok(json!(true))
        }
        "intelligence.forecast" => Ok(forecast(host)),
        "intelligence.roster" => { let (roster, suggested) = roster(host, &config(host)); Ok(json!({"roster": roster, "suggested": suggested})) }
        "intelligence.history" => Ok(json!(history(host, 10_000))),
        "intelligence.import" => Ok(json!(merge(host, serde_json::from_value(p["rows"].clone()).map_err(|_| invalid())?)?)),
        "intelligence.feedback" => {
            let meta = p["threadId"].as_str().map(|id| host.db.thread_meta(id)).unwrap_or_default();
            let entry = p["entry"].as_u64().unwrap_or_default();
            let id = p["id"].as_str().or_else(|| meta["observations"].as_object()?.iter()
                .filter_map(|(index,id)| Some((index.parse::<u64>().ok()?,id.as_str()?)))
                .filter(|(index,_)| *index <= entry).max_by_key(|(index,_)| *index).map(|(_,id)| id))
                .ok_or_else(|| RpcError::new(ErrorCode::BadRequest, "No Auto observation for this message."))?;
            let raw: String = host.db.lock().query_row("SELECT data FROM observations WHERE id=?", [id], |r| r.get(0)).map_err(|_| invalid())?;
            let mut row: Value = serde_json::from_str(&raw)?;
            row["updated"] = json!(now_ms());
            row["feedback"] = p["feedback"].clone();
            Ok(json!(merge(host, vec![row])?))
        }
        _ => Err(RpcError::new(ErrorCode::Unsupported, "Unknown intelligence method.")),
    }
}

pub(super) fn record(host: &Host, id: &str, entry: usize, start: i64, result: Option<&Value>, kind: &str) {
    let mut meta = host.db.thread_meta(id);
    let Some(role) = meta["autoRole"].as_str() else { return };
    let Some(thread) = host.db.thread(id) else { return };
    let at = now_ms();
    let mut row = json!({
        "id": uuid::Uuid::now_v7().to_string(), "at": at, "durationMs": (at-start).max(0),
        "role": role, "model": thread.model.unwrap_or_default(), "effort": thread.effort.unwrap_or_default(),
        "harness": thread.harness.key(), "kind": kind, "entry": entry, "reason": meta["autoReason"].as_str().unwrap_or("Continued session"),
        "failed": result.is_none_or(|v| v["stopReason"] != "end_turn")
    });
    if let Some(u) = result.and_then(|v| crate::harness::thread::TurnUsage::parse(&v["usage"])) {
        row["input"] = json!(u.input_tokens);
        row["output"] = json!(u.output_tokens);
        row["cached"] = json!(u.cached_read_tokens);
        row["written"] = json!(u.cached_write_tokens);
    }
    if kind == "turn" {
        if let Some(predicted) = meta["autoCost"].as_f64() { row["forecast"] = json!(predicted); }
        if let Some(context) = thread.context { row["context"] = json!(context.used); }
        meta["observations"][entry.to_string()] = row["id"].clone();
        host.db.set_thread_meta(id, &meta);
    }
    if let Err(e) = merge(host, vec![row]) {
        tracing::warn!("Could not record observation: {}", e.message);
    }
}

/// Attribute a weekly delta only when a single local run spans the readings.
/// Other clients may spend against the same account, so this is always an estimate.
pub(super) fn observe_windows(host: &Host, harness: Harness, before: &[crate::store::db::StoredWindow]) {
    if config(host)["enabled"] != true { return; }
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
pub(super) mod backlog;

use crate::harness::Harness;
use crate::protocol::ThreadStatus;

#[derive(Debug)]
pub(super) struct Decision {
    pub role: String,
    pub harness: Harness,
    pub model: String,
    pub effort: Option<String>,
    pub instructions: String,
    pub reason: String,
    pub cost: f64,
}

/// Auto and its recommended options are on until the user turns them off. Protect reserve stays opt-in: with no
/// usage reading it refuses work, which would block anyone whose harness reports no limits.
pub(super) fn config(host: &Host) -> Value {
    with_defaults(host.db.setting("environment", "client").unwrap_or_default()["intelligence"].take())
}

fn with_defaults(saved: Value) -> Value {
    let mut c = json!({"enabled": true, "delegation": true, "background": true, "strict": false,
        "effortScaling": true, "scout": true,
        "strategy": "Auto", "reserve": 15, "concurrency": 1});
    if let (Some(base), Value::Object(saved)) = (c.as_object_mut(), saved) { base.extend(saved); }
    c
}

/// The work Auto tells apart is Think, Build, Review and Quick; each roster entry is tagged with the roles it may
/// take. A role from before the roster, mapped onto the four that remain, so old sessions and observations still count.
pub(super) fn normalize(role: &str) -> Option<&'static str> {
    Some(match role {
        "Think" | "Brainstormer" | "Architect" | "Advisor" | "Debugger" | "Researcher" | "Premium" => "Think",
        "Build" | "Engineer" | "Designer" | "Standard" => "Build",
        "Review" | "Reviewer" => "Review",
        "Quick" | "Quick tasks" | "Fast" => "Quick",
        _ => return None,
    })
}

/// Names that mark a small, fast model. Such a model is suggested for quick work only.
fn fast(id: &str) -> bool {
    let id = id.to_lowercase();
    ["haiku", "mini", "flash", "fast", "lite", "nano", "small"].iter().any(|m| id.contains(m))
}

/// The user's roster, or, while they have none, a short one suggested for them: their favorite models when they have
/// starred any, otherwise each agent's first main model and first small one.
pub(super) fn roster(host: &Host, c: &Value) -> (Vec<Value>, bool) {
    if let Some(saved) = c["roster"].as_array().filter(|r| !r.is_empty()) { return (saved.clone(), false); }
    let infos = host.harnesses();
    let available: Vec<(&str, &str)> = infos.iter().filter(|h| h.enabled && h.problem.is_none())
        .flat_map(|h| h.models.iter().map(|m| (h.harness.key(), m.id.as_str()))).collect();
    let client = host.db.setting("environment", "client").unwrap_or_default();
    let favorites: Vec<(&str, &str)> = client["favoriteModels"].as_array().into_iter().flatten()
        .filter_map(|k| k.as_str()?.split_once(':'))
        .filter_map(|(h, m)| available.iter().copied().find(|&(ah, am)| ah == h && am == m)).collect();
    let picks = if favorites.is_empty() {
        let mut picks = Vec::new();
        for h in infos.iter().filter(|h| h.enabled && h.problem.is_none()) {
            let key = h.harness.key();
            picks.extend(h.models.iter().find(|m| !fast(&m.id)).map(|m| (key, m.id.as_str())));
            picks.extend(h.models.iter().find(|m| fast(&m.id)).map(|m| (key, m.id.as_str())));
        }
        picks
    } else { favorites };
    let suggested = picks.into_iter().map(|(harness, model)| json!({
        "harness": harness, "model": model, "effort": "",
        "roles": if fast(model) { json!(["Quick"]) } else { json!(["Think", "Build", "Review"]) },
    })).collect();
    (suggested, true)
}

/// The role to reassess with at a task boundary, if the boundary asks for a different one. The active agent's
/// `suggest_role` hint counts once; otherwise only explicit words in the user's message do.
pub(super) fn phase_shift(host: &Host, id: &str, previous: &str, text: &str) -> Option<String> {
    let mut meta = host.db.thread_meta(id);
    let hint = meta.as_object_mut().and_then(|o| o.remove("autoHint"));
    if hint.is_some() { host.db.set_thread_meta(id, &meta); }
    let role = hint.as_ref().and_then(|h| h["role"].as_str()).and_then(normalize).or_else(|| policy::signal(text))?;
    (Some(role) != normalize(previous)).then(|| role.to_owned())
}

/// Whether the last `count` recorded Auto turns for `id` all failed or were rewound.
fn recent_struggles(host: &Host, id: &str, count: usize) -> bool {
    let meta = host.db.thread_meta(id);
    let Some(map) = meta["observations"].as_object() else { return false };
    let mut recent: Vec<(usize, &str)> = map.iter().filter_map(|(i, key)| Some((i.parse().ok()?, key.as_str()?))).collect();
    recent.sort_unstable_by_key(|(index, _)| std::cmp::Reverse(*index));
    recent.len() >= count && recent.iter().take(count).all(|(_, key)| {
        host.db.lock().query_row("SELECT data FROM observations WHERE id=?", [key], |r| r.get::<_, String>(0)).ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .is_some_and(|row| row["failed"] == true || row["rewound"] == true)
    })
}

/// Whether the session's last two Auto turns both failed or were rewound: a stall, which drops the preference for
/// staying on the current model so the next message can escalate.
pub(super) fn stalled(host: &Host, id: &str) -> bool {
    recent_struggles(host, id, 2)
}

/// A rewind undoes the turns from `from` on: their observations count against the choice that made them.
pub(super) fn rewound(host: &Host, id: &str, from: usize) {
    let mut meta = host.db.thread_meta(id);
    let Some(map) = meta["observations"].as_object_mut() else { return };
    let gone: Vec<String> = map.iter().filter(|(index, _)| index.parse::<usize>().is_ok_and(|i| i >= from))
        .filter_map(|(_, key)| key.as_str().map(str::to_owned)).collect();
    if gone.is_empty() { return; }
    map.retain(|index, _| index.parse::<usize>().is_ok_and(|i| i < from));
    host.db.set_thread_meta(id, &meta);
    for key in gone {
        let Ok(raw) = host.db.lock().query_row("SELECT data FROM observations WHERE id=?", [&key], |r| r.get::<_, String>(0)) else { continue };
        let Ok(mut row) = serde_json::from_str::<Value>(&raw) else { continue };
        row["rewound"] = json!(true);
        row["updated"] = json!(now_ms());
        let _ = merge(host, vec![row]);
    }
}

pub(super) fn can_spend(host: &Host, id: &str) -> bool {
    let c = config(host);
    if c["strict"] != true || c["enabled"] != true { return true; }
    let meta = host.db.thread_meta(id);
    let Some(role) = meta["autoRole"].as_str() else { return true };
    let Some(thread) = host.db.thread(id) else { return false };
    select(host, role, "", false, None, Some(&thread)).is_ok_and(|d| d.harness == thread.harness
        && Some(d.model) == thread.model && (d.effort.is_none() || d.effort == thread.effort))
}

pub(super) fn hint(host: &Host, id: &str, args: &Value) -> Result<String, String> {
    let mut meta = host.db.thread_meta(id);
    if meta["autoRole"].is_null() { return Err("This is a manual session.".into()); }
    let Some(role) = normalize(args["role"].as_str().unwrap_or_default()) else { return Err("Unknown role. Use Think, Build, Review or Quick.".into()) };
    let Some(complexity @ ("low"|"medium"|"high")) = args["complexity"].as_str() else { return Err("Unknown complexity.".into()); };
    meta["autoHint"] = json!({"role":role, "complexity":complexity});
    host.db.set_thread_meta(id, &meta);
    Ok("Suggestion recorded. Continue the current session; Auto reconsiders at the user's next message.".into())
}

fn forecast(host: &Host) -> Value {
    let now = now_ms();
    let times: Vec<_> = history(host, 2000).into_iter().filter_map(|row| row["at"].as_i64()).collect();
    let threads = host.db.threads();
    Value::Array(host.db.usage_windows().iter().map(|w| {
        let held: f64 = threads.iter().filter(|t| t.harness.key() == w.harness && matches!(t.status, ThreadStatus::Starting | ThreadStatus::Working | ThreadStatus::NeedsYou))
            .map(|t| host.db.thread_meta(&t.id)["autoCost"].as_f64().unwrap_or(1.0)).sum::<f64>().max(0.0);
        let turns = w.resets_at.filter(|&end| end > now && !times.is_empty()).map(|end| policy::demand(now,end,&times).ceil());
        json!({"harness":w.harness,"id":w.id,"held":held,"turns":turns,"samples":times.len(),"stale":now-w.checked_at>600_000})
    }).collect())
}

fn estimate(rows: &[Value], key: &str, model: &str, effort: &str, role: &str) -> (f64, usize, f64) {
    let mut measured = Vec::new();
    let mut penalty = 0.0;
    let mut count = 0;
    for row in rows.iter().filter(|v| v["harness"] == key && v["model"] == model && v["effort"] == effort
        && v["role"].as_str().and_then(normalize) == Some(role) && v["kind"] == "turn").take(50) {
        count += 1;
        if let Some(q) = row["quota"].as_f64() { measured.push(q); }
        if row["failed"] == true || row["rewound"] == true { penalty += 1.0; }
        if let Some(f) = row["feedback"].as_str() { penalty += if f == "Helpful" { -1.0 } else { 1.0 }; }
    }
    measured.sort_by(f64::total_cmp);
    (measured.get(measured.len()*3/4).copied().unwrap_or(1.0).max(0.1), measured.len(), penalty / f64::from(count + 5))
}

/// Whether `thread` is a large idle session whose estimated prompt cache has expired.
pub(super) fn is_cold_pivot(host: &Host, thread: &crate::protocol::ThreadSummary, now: i64) -> bool {
    host.is_cache_cold(&thread.id, now)
        && thread.context.as_ref().is_some_and(|c| c.used >= policy::COLD_PIVOT_TOKENS)
}

/// Dynamically choose per-turn thinking effort on a warm Auto session without changing models or busting cache.
/// Skips harnesses whose effort writes invalidate cache or mutate global CLI defaults (`!live_effort_safe`, e.g.
/// Claude Code and Mistral Vibe) and respects manual slider pins (`manualEffortPinned`).
pub(super) fn scale_turn_effort(
    host: &Host,
    thread: &crate::protocol::ThreadSummary,
    prompt: &str,
    is_retry: bool,
) -> Option<(String, String)> {
    let c = config(host);
    if c["enabled"] != true || c["effortScaling"] != true {
        return None;
    }
    if !thread.harness.adapter().live_effort_safe {
        return None;
    }
    let meta = host.db.thread_meta(&thread.id);
    if meta["autoRole"].is_null() || meta["manualEffortPinned"] == true {
        return None;
    }
    let model_id = thread.model.as_deref()?;
    let infos = host.harnesses();
    let info = infos.iter().find(|h| h.harness == thread.harness)?;
    let model = info.models.iter().find(|m| m.id == model_id)?;
    let efforts = model.efforts.as_ref()?;
    let supported: Vec<&str> = efforts.iter().map(|e| e.name()).collect();
    let base = meta["autoBaseEffort"].as_str().or(thread.effort.as_deref());
    let stepped_up = is_retry || recent_struggles(host, &thread.id, 1);
    let (target, why) = policy::scale_effort(prompt, base, &supported, stepped_up)?;
    Some((target, why.to_owned()))
}

pub(super) fn route(host: &Host, requested: &str, prompt: &str, allow_reserve: bool, targets: Option<&[String]>) -> Result<Decision, RpcError> {
    select(host, requested, prompt, allow_reserve, targets, None)
}

pub(super) fn select(host: &Host, requested: &str, prompt: &str, allow_reserve: bool, targets: Option<&[String]>, current: Option<&crate::protocol::ThreadSummary>) -> Result<Decision, RpcError> {
    let c = config(host);
    let fail = |msg: &str| RpcError::new(ErrorCode::BadRequest, msg.to_owned());
    if c["enabled"] != true { return Err(fail("Enable Auto in Intelligence settings first.")); }
    let role = if requested == "Auto" { policy::classify(prompt) } else { normalize(requested).ok_or_else(|| fail("Unknown role. Use Think, Build, Review or Quick."))? };
    let (all, suggested) = roster(host, &c);
    // The models tagged for this work, in roster order; with none tagged, any model on the roster may take it.
    let tagged: Vec<&Value> = all.iter().filter(|e| e["roles"].as_array().is_some_and(|r| r.iter().any(|v| v == role))).collect();
    let choices = if tagged.is_empty() { all.iter().collect() } else { tagged };
    if choices.is_empty() { return Err(fail("Add a model to the Auto roster in Intelligence settings.")); }
    let infos = host.harnesses();
    let windows = host.db.usage_windows();
    let rows = history(host, 2000);
    let now = now_ms();
    let times: Vec<_> = rows.iter().filter_map(|row| row["at"].as_i64()).collect();
    let threads = host.db.threads();
    let stall = current.is_some_and(|t| stalled(host, &t.id));
    let cold = current.is_some_and(|t| is_cold_pivot(host, t, now));
    let mut best = None;
    let mut highest = f64::NEG_INFINITY;
    let mut protected = false;
    for (rank, item) in choices.iter().enumerate() {
        let Some(info) = infos.iter().find(|h| h.enabled && h.problem.is_none() && item["harness"] == h.harness.key()) else { continue };
        let key = info.harness.key();
        if let Some(permission) = current.and_then(|t| t.permission)
            && !info.permissions.contains(&permission) { continue; }
        if targets.is_some_and(|list| !list.iter().any(|k| k == key)) { continue; }
        let Some(model) = info.models.iter().find(|m| item["model"] == m.id) else { continue };
        let effort = item["effort"].as_str().unwrap_or_default();
        if !effort.is_empty() && !model.efforts.as_ref().is_some_and(|levels| levels.iter().any(|e| e.name() == effort)) { continue; }
        let (cost, samples, penalty) = estimate(&rows, key, &model.id, effort, role);
        // Every running Auto session holds its estimate, this one included while its turn is in flight: a follow-up
        // queued behind it spends on top of it.
        let reserved: f64 = threads.iter().filter(|t| t.harness == info.harness && matches!(t.status, ThreadStatus::Starting | ThreadStatus::Working | ThreadStatus::NeedsYou))
            .map(|t| host.db.thread_meta(&t.id)["autoCost"].as_f64().unwrap_or(1.0)).sum::<f64>().max(0.0);
        let mut available = 100.0_f64;
        let mut demand = 1.0_f64;
        let mut known = false;
        let mut uncertain = false;
        for w in super::usage::model_windows(&windows, info.harness, Some(&model.id)) {
            let (Some(used), Some(end)) = (w.used_pct, w.resets_at) else { uncertain = true; continue };
            if end <= now { uncertain = true; continue; }
            known = true;
            uncertain |= now - w.checked_at > 600_000;
            available = available.min(100.0 - f64::from(used) - reserved);
            demand = demand.max(policy::demand(now,end,&times));
        }
        if known && available <= 0.0 { continue; }
        let reserve = c["reserve"].as_f64().unwrap_or(15.0).clamp(0.0,100.0);
        if c["strict"] == true && !allow_reserve && (!known || uncertain || available-cost < reserve) {
            protected = true;
            continue;
        }
        let strategy = c["strategy"].as_str().unwrap_or("Auto");
        let floor = if c["strict"] == true && !allow_reserve { reserve } else { 0.0 };
        // Compare against baseline role effort (not a temporary per-turn step-down) so scaling never forfeits the stay bonus.
        let base_effort = current.and_then(|t| host.db.thread_meta(&t.id)["autoBaseEffort"].as_str().map(str::to_owned));
        let same = current.is_some_and(|t| t.harness == info.harness && t.model.as_ref() == Some(&model.id)
            && (effort.is_empty() || base_effort.as_deref().or(t.effort.as_deref()) == Some(effort)));
        let transfer = current.and_then(|t| t.context.as_ref()).map_or(0.0, |ctx| (ctx.used as f64 / 10_000.0).min(40.0));
        // Continuity wins while the prompt cache is warm; once cold or stalled, the stay bonus drops.
        let value = policy::score(strategy,rank,if known { available } else { 50.0 },floor,cost,demand)
            + match (same, stall, cold) { (true, false, false) => 25.0 + transfer, (true, false, true) => 0.0, (true, true, _) => -30.0, _ => 0.0 }
            - penalty - if available-cost < reserve { 25.0 } else { 0.0 };
        if !value.is_finite() || value <= highest { continue; }
        highest = value;
        let status = if !known { "Capacity uncertain: no usage reading".to_owned() }
            else if uncertain { "Capacity uncertain: usage reading is stale or incomplete".to_owned() }
            else if reserved > 0.05 { format!("{available:.0}% free after {reserved:.1} points reserved for running sessions") }
            else { format!("{available:.0}% free") };
        best = Some(Decision {
            role: role.into(), harness: info.harness, model: model.id.clone(),
            effort: (!effort.is_empty()).then(|| effort.into()), cost,
            instructions: String::new(),
            reason: format!("{role} · {} {} of {} · {status} · {}", if suggested { "suggested model" } else { "roster pick" }, rank + 1, choices.len(),
                if samples == 0 { "cost not measured yet".to_owned() } else { format!("cost from {samples} measured turns") }),
        });
    }
    best.ok_or_else(|| fail(if protected { "Reserve protected. Override once to proceed with uncertain or low capacity." }
        else { "No available model and effort for this role. Check Intelligence settings and usage." }))
}

pub(super) fn assign(host: &Host, id: &str, d: &Decision) {
    let mut meta = host.db.thread_meta(id);
    meta["autoRole"] = json!(d.role);
    meta["autoReason"] = json!(d.reason);
    meta["autoCost"] = json!(d.cost);
    meta["autoInstructions"] = json!(d.instructions);
    if let Some(effort) = &d.effort {
        meta["autoBaseEffort"] = json!(effort);
    }
    host.db.set_thread_meta(id, &meta);
}


#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn auto_and_its_recommended_options_start_on() {
        let c = with_defaults(Value::Null);
        assert_eq!((c["enabled"].clone(), c["delegation"].clone(), c["background"].clone(), c["strict"].clone()),
            (json!(true), json!(true), json!(true), json!(false)));
        let off = with_defaults(json!({"enabled": false, "reserve": 30}));
        assert_eq!((off["enabled"].clone(), off["reserve"].clone(), off["background"].clone()), (json!(false), json!(30), json!(true)));
    }

    const HOUR: i64 = 3_600_000;

    fn info(harness: &str, models: &[(&str, &[&str])]) -> Value {
        json!({
            "harness": harness, "name": harness, "enabled": true, "problem": null,
            "models": models.iter().map(|(id, efforts)| json!({"id": id, "name": id, "efforts": efforts})).collect::<Vec<_>>(),
            "efforts": [], "permissions": ["read-only", "auto"], "capabilities": [], "commands": [],
        })
    }

    fn host(intelligence: Value, infos: Vec<Value>) -> (tempfile::TempDir, Arc<Host>) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        host.db.set_setting("environment", "client", &json!({"intelligence": intelligence}));
        *host.harnesses.lock().unwrap() = serde_json::from_value(Value::Array(infos)).unwrap();
        (dir, host)
    }

    fn choice(harness: &str, model: &str, effort: &str) -> Value {
        json!({"harness": harness, "model": model, "effort": effort, "roles": ["Think", "Build", "Review"]})
    }

    fn reading(host: &Host, harness: &str, used: f32) {
        let now = now_ms();
        host.db.save_usage_window(harness, "five_hour", "5-hour", Some(used), Some(now + 3 * HOUR), Some(300));
        host.db.save_usage_window(harness, "seven_day", "7-day", Some(used), Some(now + 72 * HOUR), Some(10_080));
    }

    fn premium(roster: Vec<Value>) -> Value {
        json!({"enabled": true, "strategy": "Auto", "reserve": 15, "roster": roster})
    }

    #[test]
    fn one_subscription_reaches_the_first_model_tagged_for_thinking() {
        let (_dir, host) = host(premium(vec![choice("claude", "opus", "high"), choice("claude", "sonnet", "")]),
            vec![info("claude", &[("opus", &["low", "medium", "high"]), ("sonnet", &[])])]);
        reading(&host, "claude", 20.0);
        let d = route(&host, "Auto", "Get creative and brainstorm a plan to make m4code the best coding app", false, None).unwrap();
        assert_eq!((d.role.as_str(), d.model.as_str(), d.effort.as_deref()), ("Think", "opus", Some("high")));
        assert!(d.reason.contains("% free") && d.reason.contains("Think · roster pick 1 of 2"), "{}", d.reason);
    }

    #[test]
    fn strict_reserve_needs_an_override_and_missing_readings_are_uncertain() {
        let mut c = premium(vec![choice("claude", "opus", "")]);
        c["strict"] = json!(true);
        let (_dir, host) = host(c, vec![info("claude", &[("opus", &[])])]);
        // No reading at all: never treated as plenty.
        assert!(route(&host, "Think", "", false, None).unwrap_err().message.contains("Reserve protected"));
        assert!(route(&host, "Think", "", true, None).unwrap().reason.contains("Capacity uncertain"));
        reading(&host, "claude", 90.0);
        assert!(route(&host, "Think", "", false, None).unwrap_err().message.contains("Reserve protected"));
        assert_eq!(route(&host, "Think", "", true, None).unwrap().model, "opus");
        reading(&host, "claude", 10.0);
        assert_eq!(route(&host, "Think", "", false, None).unwrap().model, "opus");
    }

    #[test]
    fn running_sessions_hold_their_reservation() {
        let mut c = premium(vec![choice("claude", "opus", "")]);
        c["strict"] = json!(true);
        let (_dir, host) = host(c, vec![info("claude", &[("opus", &[])])]);
        reading(&host, "claude", 80.0);
        assert!(route(&host, "Think", "", false, None).is_ok());
        let mut busy = super::super::new_thread("/tmp", None, Harness::Claude);
        busy.status = ThreadStatus::Working;
        host.db.insert_thread(&busy).unwrap();
        let mut meta = host.db.thread_meta(&busy.id);
        meta["autoCost"] = json!(5.0);
        host.db.set_thread_meta(&busy.id, &meta);
        // 20 points left, 5 held by the running session, 1 for this turn: under the 15-point reserve.
        assert!(route(&host, "Think", "", false, None).unwrap_err().message.contains("Reserve protected"));
    }

    #[test]
    fn an_exhausted_subscription_is_bridged_by_another() {
        let (_dir, host) = host(premium(vec![choice("claude", "opus", ""), choice("codex", "gpt", "")]),
            vec![info("claude", &[("opus", &[])]), info("codex", &[("gpt", &[])])]);
        reading(&host, "claude", 100.0);
        reading(&host, "codex", 30.0);
        assert_eq!(route(&host, "Think", "", false, None).unwrap().harness, Harness::Codex);
        // A harness outside the eligible list (say, it cannot honor the permission) is never picked.
        reading(&host, "claude", 10.0);
        let only = vec!["codex".to_owned()];
        assert_eq!(route(&host, "Think", "", false, Some(&only)).unwrap().harness, Harness::Codex);
    }

    #[test]
    fn roles_pick_their_tagged_models_and_unsupported_efforts_are_skipped() {
        let quick = json!({"harness": "claude", "model": "haiku", "effort": "", "roles": ["Quick"]});
        let review = json!({"harness": "claude", "model": "sonnet", "effort": "max", "roles": ["Review"]});
        let review_high = json!({"harness": "claude", "model": "sonnet", "effort": "high", "roles": ["Review"]});
        let (_dir, host) = host(premium(vec![quick, review, review_high]), vec![info("claude", &[("haiku", &[]), ("sonnet", &["low", "high"])])]);
        reading(&host, "claude", 10.0);
        assert_eq!(route(&host, "Auto", "Fix a typo in the readme", false, None).unwrap().model, "haiku");
        assert_eq!(route(&host, "Review", "", false, None).unwrap().effort.as_deref(), Some("high"));
        // Nothing is tagged for thinking, so any model on the roster may take it rather than refusing.
        assert!(route(&host, "Think", "", false, None).is_ok());
        // An old role name still routes.
        assert_eq!(route(&host, "Reviewer", "", false, None).unwrap().role, "Review");
    }

    #[test]
    fn with_no_roster_a_short_one_is_suggested_and_small_models_take_quick_work() {
        let (_dir, host) = host(json!({}), vec![info("claude", &[("opus", &[]), ("sonnet", &[]), ("haiku", &[]), ("haiku-old", &[])])]);
        reading(&host, "claude", 10.0);
        let (list, suggested) = roster(&host, &config(&host));
        // One main model and one small model per agent, not the whole list.
        assert!(suggested);
        assert_eq!(list.iter().map(|e| e["model"].as_str().unwrap()).collect::<Vec<_>>(), ["opus", "haiku"]);
        assert_eq!(route(&host, "Auto", "Brainstorm a plan", false, None).unwrap().model, "opus");
        assert_eq!(route(&host, "Auto", "Fix a typo", false, None).unwrap().model, "haiku");
        // Starred models are the suggestion when there are any.
        host.db.set_setting("environment", "client", &json!({"favoriteModels": ["claude:sonnet", "claude:gone"]}));
        let (list, _) = roster(&host, &config(&host));
        assert_eq!(list.iter().map(|e| e["model"].as_str().unwrap()).collect::<Vec<_>>(), ["sonnet"]);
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
        let row = |at: i64| json!({"id": uuid::Uuid::now_v7().to_string(), "at": at, "updated": at, "role": "Engineer",
            "model": "claude-opus-5-5", "harness": "claude", "effort": "high", "kind": "turn", "failed": false, "entry": 12,
            "input": 123_456, "output": 4_567, "cached": 100_000, "written": 2_000, "durationMs": 54_321, "context": 150_000,
            "forecast": 1.25, "quota": 1.5, "feedback": "Helpful",
            "reason": "Task boundary · Auto strategy · choice 1 of 3 for Engineer · 57% free after 2.0 points reserved for running sessions · cost from 50 measured turns"});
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
    fn only_a_real_boundary_reassesses_and_a_hint_counts_once() {
        let (_dir, host) = host(json!({}), vec![]);
        let thread = super::super::new_thread("/tmp", None, Harness::Claude);
        host.db.insert_thread(&thread).unwrap();
        assert_eq!(phase_shift(&host, &thread.id, "Think", "What else?"), None);
        assert_eq!(phase_shift(&host, &thread.id, "Think", "Great, implement it").as_deref(), Some("Build"));
        assert_eq!(phase_shift(&host, &thread.id, "Build", "Implement the next step"), None);
        // A session from before the roster keeps its place: Engineer is Build.
        assert_eq!(phase_shift(&host, &thread.id, "Engineer", "Implement the next step"), None);
        let mut meta = host.db.thread_meta(&thread.id);
        meta["autoHint"] = json!({"role": "Debugger", "complexity": "high"});
        host.db.set_thread_meta(&thread.id, &meta);
        assert_eq!(phase_shift(&host, &thread.id, "Build", "ok").as_deref(), Some("Think"));
        assert_eq!(phase_shift(&host, &thread.id, "Build", "ok"), None);
    }

    #[test]
    fn a_stalled_session_escalates_instead_of_staying() {
        let (_dir, host) = host(premium(vec![choice("claude", "sonnet", ""), choice("claude", "opus", "")]),
            vec![info("claude", &[("sonnet", &[]), ("opus", &[])])]);
        reading(&host, "claude", 10.0);
        let mut thread = super::super::new_thread("/tmp", None, Harness::Claude);
        thread.model = Some("sonnet".into());
        host.db.insert_thread(&thread).unwrap();
        let mut meta = host.db.thread_meta(&thread.id);
        meta["autoRole"] = json!("Think");
        let mut map = serde_json::Map::new();
        for (entry, failed) in [(1, false), (3, true), (5, true)] {
            let id = uuid::Uuid::now_v7().to_string();
            merge(&host, vec![json!({"id": id, "at": entry, "updated": entry, "role": "Think", "model": "sonnet", "harness": "claude",
                "effort": "", "reason": "r", "kind": "turn", "failed": failed})]).unwrap();
            map.insert(entry.to_string(), json!(id));
        }
        meta["observations"] = Value::Object(map);
        host.db.set_thread_meta(&thread.id, &meta);
        assert!(stalled(&host, &thread.id));
        let thread = host.db.thread(&thread.id).unwrap();
        assert_eq!(select(&host, "Think", "", false, None, Some(&thread)).unwrap().model, "opus");
    }

    #[test]
    fn a_rewind_marks_the_undone_turns() {
        let (_dir, host) = host(json!({}), vec![]);
        let thread = super::super::new_thread("/tmp", None, Harness::Claude);
        host.db.insert_thread(&thread).unwrap();
        let (keep, undo) = (uuid::Uuid::now_v7().to_string(), uuid::Uuid::now_v7().to_string());
        for (id, at) in [(&keep, 1), (&undo, 2)] {
            merge(&host, vec![json!({"id": id, "at": at, "updated": at, "role": "Engineer", "model": "m", "harness": "claude",
                "effort": "", "reason": "r", "kind": "turn", "failed": false})]).unwrap();
        }
        let mut meta = host.db.thread_meta(&thread.id);
        meta["observations"] = json!({"1": keep, "5": undo});
        host.db.set_thread_meta(&thread.id, &meta);
        rewound(&host, &thread.id, 3);
        let rows = history(&host, 10);
        assert_eq!(rows.iter().find(|r| r["id"] == undo.as_str()).unwrap()["rewound"], true);
        assert!(rows.iter().find(|r| r["id"] == keep.as_str()).unwrap()["rewound"].is_null());
        assert!(host.db.thread_meta(&thread.id)["observations"]["5"].is_null());
    }

    #[test]
    fn cold_cache_drops_stay_bonus_and_effort_scaling_respects_pins_and_unsafe_harnesses() {
        let (_dir, host) = host(
            premium(vec![choice("codex", "gpt", ""), choice("claude", "opus", "")]),
            vec![
                info("codex", &[("gpt", &["low", "medium", "high"])]),
                info("claude", &[("opus", &["low", "medium", "high"])]),
                info("vibe", &[("devstral", &["low", "high"])]),
            ],
        );
        reading(&host, "codex", 10.0);
        reading(&host, "claude", 60.0);
        let mut thread = super::super::new_thread("/tmp", None, Harness::Claude);
        thread.model = Some("opus".into());
        thread.effort = Some("high".into());
        thread.context = Some(crate::protocol::ContextUse { used: 100_000, size: 200_000 });
        host.db.insert_thread(&thread).unwrap();
        let mut meta = host.db.thread_meta(&thread.id);
        meta["autoRole"] = json!("Think");
        meta["autoBaseEffort"] = json!("high");
        host.db.set_thread_meta(&thread.id, &meta);

        // Warm cache keeps Claude due to the stay + transfer bonus.
        host.set_cache_deadline(&thread.id, Some(now_ms() + 60_000));
        assert_eq!(select(&host, "Think", "", false, None, Some(&thread)).unwrap().harness, Harness::Claude);
        // Once cold, the stay bonus disappears and Auto can pivot to the better-budgeted top pick (Codex).
        host.set_cache_deadline(&thread.id, Some(now_ms() - 1_000));
        assert_eq!(select(&host, "Think", "", false, None, Some(&thread)).unwrap().harness, Harness::Codex);

        // Effort scaling works on live_effort_safe harnesses (Codex), respects manual pins, and skips Claude & Vibe.
        let mut codex_thread = super::super::new_thread("/tmp", None, Harness::Codex);
        codex_thread.model = Some("gpt".into());
        codex_thread.effort = Some("high".into());
        host.db.insert_thread(&codex_thread).unwrap();
        host.db.set_thread_meta(&codex_thread.id, &json!({"autoRole": "Think", "autoBaseEffort": "high"}));
        let (low, _) = scale_turn_effort(&host, &codex_thread, "Fix the typo and commit", false).unwrap();
        assert_eq!(low, "low");
        let mut pinned = host.db.thread_meta(&codex_thread.id);
        pinned["manualEffortPinned"] = json!(true);
        host.db.set_thread_meta(&codex_thread.id, &pinned);
        assert!(scale_turn_effort(&host, &codex_thread, "Fix the typo", false).is_none());
        call(&host, "intelligence.unpinEffort", json!({"id": codex_thread.id})).unwrap();
        assert_eq!(scale_turn_effort(&host, &codex_thread, "Fix the typo", false).unwrap().0, "low");

        // Claude (cache invalidation on effort change) and Mistral Vibe (mutates global defaults) are never auto-scaled.
        assert!(scale_turn_effort(&host, &thread, "Fix the typo", false).is_none());
        let mut vibe = super::super::new_thread("/tmp", None, Harness::Vibe);
        vibe.model = Some("devstral".into());
        vibe.effort = Some("high".into());
        host.db.insert_thread(&vibe).unwrap();
        host.db.set_thread_meta(&vibe.id, &json!({"autoRole": "Think", "autoBaseEffort": "high"}));
        assert!(scale_turn_effort(&host, &vibe, "Fix the typo", false).is_none());
    }
}