//! Replicas never become actors. Only the owner writes a session, and only an explicit
//! continuation creates a new local thread. Block uploads are invisible until the manifest commits.
use std::collections::HashMap;
use std::sync::Arc;

use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::protocol::replica::{CloseChange, ConversationCheckpoint, Replica};
use crate::protocol::{Entry, ErrorCode, Event, RpcError, ThreadStatus, ThreadSummary, PROTOCOL_VERSION, ensure_protocol_version};
use crate::store::db::{Db, Stamp, now_ms};
use super::Host;

const BLOCK: usize = 256 * 1024;
const MAX_BLOCKS: usize = 256;

fn conflict(message: &str) -> RpcError {
    RpcError::new(ErrorCode::Conflict, message)
}

fn linked(db: &Connection, owner: &str) -> rusqlite::Result<bool> {
    db.query_row("SELECT EXISTS(SELECT 1 FROM peers WHERE host_id=?1)", [owner], |r| r.get(0))
}

fn digest(data: &str) -> String {
    format!("{:x}", Sha256::digest(data.as_bytes()))
}

fn stage_block(db: &Connection, hash: &str, data: &str) -> rusqlite::Result<usize> {
    db.execute(
        "INSERT INTO session_blocks VALUES(?1,?2,?3) ON CONFLICT(hash) DO UPDATE SET touched=excluded.touched WHERE touched>0",
        params![hash, data, now_ms()],
    )
}

fn put_block(db: &Connection, hash: &str, data: &str, enforce_cap: bool) -> Result<(), RpcError> {
    if data.len() > BLOCK || digest(data) != hash {
        return Err(conflict("Invalid conversation block."));
    }
    // Uncommitted uploads expire, and staging is bounded even when a sender never submits a manifest.
    db.execute("DELETE FROM session_blocks WHERE touched>0 AND touched<?1", [now_ms()-3_600_000])?;
    if enforce_cap
        && db.query_row("SELECT COUNT(*) FROM session_blocks WHERE touched>0", [], |r| r.get::<_, usize>(0))? >= MAX_BLOCKS * 4
    {
        return Err(conflict("Too many unfinished conversation transfers."));
    }
    stage_block(db, hash, data)?;
    Ok(())
}

fn block(db: &Connection, hash: &str) -> Result<String, RpcError> {
    Ok(db.query_row("SELECT data FROM session_blocks WHERE hash=?1", [hash], |r| r.get(0))?)
}

fn checkout(path: &str) -> (Option<String>, Option<String>, Option<bool>) {
    let Ok(repo) = git2::Repository::discover(path) else { return (None, None, None) };
    let head = repo.head().ok();
    let branch = head.as_ref().and_then(|h| h.shorthand().ok()).map(str::to_owned);
    let commit = head.and_then(|h| h.target()).map(|oid| oid.to_string());
    // Untracked files count as dirty too: a handoff leaves them behind, so they must warn exactly like uncommitted
    // tracked changes. Ignored files stay out, the way `git status` leaves them out.
    let mut opts = git2::StatusOptions::new();
    opts.include_untracked(true).recurse_untracked_dirs(true);
    let dirty = repo.statuses(Some(&mut opts)).ok().map(|s| !s.is_empty());
    (branch, commit, dirty)
}

fn busy(row: &ThreadSummary) -> bool {
    matches!(row.status, ThreadStatus::Starting | ThreadStatus::Working | ThreadStatus::NeedsYou)
}

// Capture only settled history. Recheck the revision after reading git, without holding the store lock across I/O
// or across the full serialization of large transcripts.
fn capture(host: &Host, id: &str, version: i64) -> Result<ConversationCheckpoint, RpcError> {
    let row = host.db.thread(id).ok_or_else(|| conflict("The source session is gone."))?;
    if busy(&row) { return Err(conflict("Wait for the current turn to finish.")); }
    let (branch, head, dirty) = checkout(&row.cwd);
    let mut data = String::from("[");
    let mut next_pos: i64 = 0;
    loop {
        let batch: Vec<(i64, String, Option<i64>, Option<String>)> = {
            let db = host.db.lock();
            let (content, status): (i64, String) = db.query_row(
                "SELECT content,status FROM session_versions JOIN threads USING(id) WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            if content != version || matches!(status.as_str(), "working" | "starting" | "needsYou") {
                return Err(conflict("The conversation changed. Sync again."));
            }
            let mut stmt = db.prepare(
                "SELECT position,item,created_at,origin FROM thread_items WHERE thread_id=?1 AND position>=?2 ORDER BY position LIMIT 200",
            )?;
            let mut items = stmt.query(params![id, next_pos])?;
            let mut chunk = Vec::new();
            while let Some(item) = items.next()? {
                chunk.push((item.get(0)?, item.get(1)?, item.get(2)?, item.get(3)?));
            }
            chunk
        };
        if batch.is_empty() { break; }
        for (pos, item, created_at, origin) in batch {
            next_pos = pos + 1;
            if data.len() > 1 { data.push(','); }
            data.push_str(&format!(
                "[{},{},{}]",
                item,
                created_at.map_or_else(|| "null".into(), |at| at.to_string()),
                origin.as_deref().unwrap_or("null")
            ));
            if data.len() > BLOCK * MAX_BLOCKS { return Err(conflict("Conversation exceeds the offline storage limit.")); }
        }
    }
    data.push(']');
    let mut rest = data.as_str();
    let mut blocks = Vec::new();
    while !rest.is_empty() {
        let mut end = rest.len().min(BLOCK);
        while !rest.is_char_boundary(end) { end -= 1; }
        let (part, tail) = rest.split_at(end);
        let hash = digest(part);
        stage_block(&host.db.lock(), &hash, part)?;
        blocks.push(hash);
        rest = tail;
    }
    let cp = ConversationCheckpoint { version, saved_at: now_ms(), branch, head, dirty, blocks, chunks: None };
    let mut db = host.db.lock();
    let tx = db.transaction()?;
    if tx.execute("UPDATE session_versions SET checkpoint=?2 WHERE id=?1 AND content=?3 AND deleted=0",
        params![id, serde_json::to_string(&cp)?, version])? == 0 { return Err(conflict("Conversation changed during capture.")); }
    commit_blocks(&tx, &cp)?;
    tx.commit()?;
    Ok(cp)
}

type Heads = HashMap<String, HashMap<String, (i64, i64)>>;

fn head(row: &Replica) -> (i64, i64) {
    (row.version, row.checkpoint.as_ref().map_or(0, |cp| cp.version))
}

fn inventory(host: &Host, known: Heads, peer: Option<&str>) -> Result<Value, RpcError> {
    let db = host.db.lock();
    let mut heads = Heads::new();
    let mut rows = Vec::new();
    let mut add = |heads: &mut Heads, row: Replica| {
        let versions = head(&row);
        heads.entry(row.host_id.clone()).or_default().insert(row.id.clone(), versions);
        if known.get(&row.host_id).and_then(|m| m.get(&row.id)) != Some(&versions) {
            rows.push(row);
        }
    };
    let sql = format!("SELECT {}, (SELECT name FROM projects WHERE projects.id=threads.project_id),json_extract(meta,'$.continuedFromReplica') FROM threads WHERE id=?1", Db::THREAD_COLUMNS);
    let mut summary = db.prepare(&sql)?;
    let mut stmt = db.prepare("SELECT id,version,guard,content,deleted,checkpoint,decision,floor FROM session_versions")?;
    let mut cursor = stmt.query([])?;
    while let Some(r) = cursor.next()? {
        let id: String = r.get(0)?;
        let version = r.get(1)?;
        let checkpoint: Option<ConversationCheckpoint> = r.get::<_, Option<String>>(5)?.map(|s| serde_json::from_str(&s)).transpose()?;
        let versions = (version, checkpoint.as_ref().map_or(0, |cp| cp.version));
        if known.get(&host.environment_id).and_then(|m| m.get(&id)) == Some(&versions) {
            heads.entry(host.environment_id.clone()).or_default().insert(id, versions);
            continue;
        }
        let (thread, project_name, parent) = if r.get::<_, bool>(4)? { (None, None, None) } else {
            summary.query_row([&id], |row| Ok((Some(Db::thread_row(row)?), row.get(25)?, row.get::<_, Option<String>>(26)?)))?
        };
        add(&mut heads, Replica {
            id, host_id: host.environment_id.clone(), host_name: host.host_name.clone(),
            version: r.get(1)?, guard: r.get(2)?, content_version: r.get(3)?, summary: thread, project_name,
            floor: r.get(7)?, continued_from: parent.and_then(|s| serde_json::from_str(&s).ok()),
            decision: r.get::<_, Option<String>>(6)?.map(|s| serde_json::from_str(&s)).transpose()?,
            checkpoint,
        });
    }
    if peer.is_none() {
        for data in db.prepare("SELECT data FROM session_replicas")?.query_map([], |r| r.get::<_, String>(0))? {
            add(&mut heads, serde_json::from_str(&data?)?);
        }
    }
    let mut changes = changes(&db)?;
    if let Some(peer) = peer { changes.retain(|edit| edit.host_id == peer); }
    drop(cursor);
    drop(stmt);
    drop(summary);
    drop(db);
    Ok(json!({ "heads": heads, "rows": rows, "changes": changes }))
}

fn changes(db: &Connection) -> Result<Vec<CloseChange>, RpcError> {
    let mut result = Vec::new();
    for data in db.prepare("SELECT data FROM close_changes")?.query_map([], |r| r.get::<_, String>(0))? {
        result.push(serde_json::from_str(&data?)?);
    }
    Ok(result)
}

fn cached(db: &Connection, owner: &str, id: &str) -> Result<Option<Replica>, RpcError> {
    let raw: Option<String> = db.query_row("SELECT data FROM session_replicas WHERE owner=?1 AND id=?2",
        params![owner, id], |r| r.get(0)).optional()?;
    Ok(raw.map(|s| serde_json::from_str(&s)).transpose()?)
}

fn commit_blocks(db: &Connection, cp: &ConversationCheckpoint) -> Result<(), RpcError> {
    if cp.chunks.is_some() || cp.blocks.len() > MAX_BLOCKS || cp.blocks.is_empty() {
        return Err(conflict("Invalid checkpoint."));
    }
    for hash in &cp.blocks {
        if db.execute("UPDATE session_blocks SET touched=0 WHERE hash=?1", [hash])? == 0 {
            return Err(conflict("Incomplete conversation. Sync again."));
        }
    }
    Ok(())
}

fn store(db: &Connection, mut row: Replica) -> Result<(), RpcError> {
    if row.summary.as_ref().is_some_and(|s| s.id != row.id || s.parent_id.is_some()) {
        return Err(conflict("Invalid session summary."));
    }
    let old = cached(db, &row.host_id, &row.id)?;
    if let Some(previous) = old {
        if previous.summary.is_none() { return Ok(()); }
        let best = if head(&previous).1 > head(&row).1 { previous.checkpoint.clone() } else { row.checkpoint.take() };
        if row.version <= previous.version {
            if best.as_ref().is_none_or(|cp| previous.checkpoint.as_ref().is_some_and(|old|
                (cp.version, cp.saved_at) <= (old.version, old.saved_at))) { return Ok(()); }
            row = previous;
        }
        row.checkpoint = best;
    }
    row.checkpoint = row.checkpoint.filter(|cp| row.summary.is_some() && cp.version >= row.floor);
    if let Some(cp) = &row.checkpoint {
        if cp.version > row.content_version { return Err(conflict("Invalid checkpoint revision.")); }
        commit_blocks(db, cp)?;
    }
    db.execute("INSERT INTO session_replicas VALUES(?1,?2,?3,?4)
        ON CONFLICT(owner,id) DO UPDATE SET version=excluded.version,data=excluded.data",
        params![row.host_id, row.id, row.version, serde_json::to_string(&row)?])?;
    let pending: Option<String> = db.query_row("SELECT data FROM close_changes WHERE owner=?1 AND id=?2",
        params![row.host_id, row.id], |r| r.get(0)).optional()?;
    if let Some(data) = pending && !relevant(&row, &serde_json::from_str(&data)?) {
        db.execute("DELETE FROM close_changes WHERE owner=?1 AND id=?2", params![row.host_id, row.id])?;
    }
    Ok(())
}

fn relevant(row: &Replica, edit: &CloseChange) -> bool {
    row.summary.is_some() && edit.guard >= row.guard && row.decision.as_ref().is_none_or(|old| newer(edit, old))
}

fn newer(a: &CloseChange, b: &CloseChange) -> bool {
    (a.guard, a.order, &a.op) > (b.guard, b.order, &b.op)
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Batch {
    rows: Vec<Replica>,
    changes: Vec<CloseChange>,
}

fn apply(host: &Arc<Host>, batch: Batch) -> Result<Value, RpcError> {
    let mut published = Vec::new();
    let mut stale = Vec::new();
    let mut db = host.db.lock();
    let tx = db.transaction()?;
    let mut unlinked = Vec::new();
    let mut attached = Vec::new();
    for row in batch.rows {
        if !linked(&tx, &row.host_id)? { unlinked.push(row.host_id); continue; }
        if let Some(parent) = &row.continued_from && parent.host_id == host.environment_id && row.summary.is_some()
            && cached(&tx, &row.host_id, &row.id)?.is_none()
            && tx.query_row("SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1)", [&parent.id], |r| r.get::<_, bool>(0))?
            && Db::link_in(&tx, &parent.id, &row.id)? > 0 {
            attached.push(parent.id.clone());
        }
        store(&tx, row)?;
    }
    for edit in batch.changes {
        let data = serde_json::to_string(&edit)?;
        if edit.host_id != host.environment_id {
            if !linked(&tx, &edit.host_id)? { unlinked.push(edit.host_id); continue; }
            let old: Option<String> = tx.query_row("SELECT data FROM close_changes WHERE owner=?1 AND id=?2",
                params![edit.host_id, edit.id], |r| r.get(0)).optional()?;
            if let Some(old) = old && !newer(&edit, &serde_json::from_str(&old)?) { continue; }
            if cached(&tx, &edit.host_id, &edit.id)?.is_some_and(|r| !relevant(&r, &edit)) { stale.push(edit.op); continue; }
            tx.execute("INSERT OR REPLACE INTO close_changes VALUES(?1,?2,?3)", params![edit.host_id, edit.id, data])?;
            continue;
        }
        let state: Option<(i64, Option<String>, i64, String)> = tx.query_row(
            "SELECT guard,decision,last_activity,status FROM session_versions JOIN threads USING(id) WHERE id=?1",
            [&edit.id], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?;
        let Some((guard, previous, activity, status)) = state else { stale.push(edit.op); continue };
        let previous = previous.map(|s| serde_json::from_str::<CloseChange>(&s)).transpose()?;
        if previous.as_ref().is_some_and(|p| !newer(&edit,p)) { continue; }
        if guard != edit.guard
            || activity > edit.last_activity || matches!(status.as_str(), "starting" | "working") {
            // If we rejected a matching-guard edit because the session is active or had newer activity,
            // advance guard so relays drop the stale edit instead of re-sending it in a loop.
            if guard == edit.guard {
                tx.execute("UPDATE session_versions SET version=version+1, guard=guard+1, decision=NULL WHERE id=?1", [&edit.id])?;
            }
            stale.push(edit.op);
            continue;
        }
        let closed = edit.closed_at.is_some();
        Db::set_stamp_in(&tx, &edit.id, Stamp::Closed, closed.then(now_ms))?;
        if closed {
            Db::set_stamp_in(&tx, &edit.id, Stamp::Snoozed, None)?;
        }
        // Keep the decision's base so an offline undo can supersede it even through another relay.
        // A local triage or new activity advances the guard and clears the decision.
        tx.execute("UPDATE session_versions SET decision=?2,guard=?3 WHERE id=?1", params![edit.id, data, guard])?;
        published.push((edit.id, closed));
    }
    tx.commit()?;
    drop(db);
    for (id, closed) in published { super::rpc::publish_close(host, &id, closed); }
    for id in attached { host.publish_attached_state(&id); }
    Ok(json!({ "stale": stale, "unlinked": unlinked }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Continue {
    host_id: String,
    id: String,
    version: i64,
    project_id: String,
    #[serde(default)]
    confirmed: bool,
}

/// Writes imported conversation history, a trailing notice, and seed metadata inside an existing DB transaction.
pub(super) fn seed_imported_history_in(
    tx: &Connection,
    thread_id: &str,
    entries: &[(Entry, Option<i64>, Option<crate::protocol::EntryOrigin>)],
    from_label: &str,
    notice: String,
    extra_meta: Option<(&str, Value)>,
    last_visited_at: Option<i64>,
) -> Result<(), RpcError> {
    let mut meta: Value = tx
        .query_row("SELECT meta FROM threads WHERE id=?1", [thread_id], |r| r.get::<_, String>(0))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if let Some(obj) = meta.as_object_mut() {
        obj.insert("seedHistory".into(), json!(!entries.is_empty()));
        obj.insert("seedFrom".into(), json!(format!("device {from_label}")));
        if let Some((k, v)) = extra_meta {
            obj.insert(k.into(), v);
        }
    }
    tx.execute(
        "UPDATE threads SET meta=?2, last_visited_at=COALESCE(?3, last_visited_at) WHERE id=?1",
        params![thread_id, meta.to_string(), last_visited_at],
    )?;
    for (index, (entry, at, origin)) in entries.iter().enumerate() {
        tx.execute(
            "INSERT INTO thread_items(thread_id,position,item,created_at,origin) VALUES(?1,?2,?3,?4,?5)",
            params![thread_id, index as i64, serde_json::to_string(entry)?, at, origin.as_ref().map(serde_json::to_string).transpose()?],
        )?;
    }
    let notice_entry = Entry::notice(notice, false);
    tx.execute(
        "INSERT INTO thread_items(thread_id,position,item,created_at) VALUES(?1,?2,?3,?4)",
        params![thread_id, entries.len() as i64, serde_json::to_string(&notice_entry)?, now_ms()],
    )?;
    Ok(())
}

fn existing_continuation(db: &Connection, request: &Continue, project_id: &str) -> Result<Option<String>, RpcError> {
    Ok(db.query_row(
        "SELECT thread FROM continuations WHERE owner=?1 AND source=?2 AND revision=?3 AND project=?4",
        params![request.host_id, request.id, request.version, project_id],
        |r| r.get(0),
    ).optional()?)
}

fn load_source(db: &Connection, request: &Continue) -> Result<(Replica, ThreadSummary, ConversationCheckpoint), RpcError> {
    let row = cached(db, &request.host_id, &request.id)?.ok_or_else(|| conflict("Sync this session first."))?;
    let source = row.summary.clone().ok_or_else(|| conflict("The source was deleted."))?;
    let cp = row.checkpoint.clone().filter(|cp| cp.version == request.version)
        .ok_or_else(|| conflict("The checkpoint changed. Try again."))?;
    Ok((row, source, cp))
}

fn resume(host: &Arc<Host>, request: Continue) -> Result<Value, RpcError> {
    let project = host.db.projects().into_iter().find(|p| p.id == request.project_id && p.trusted)
        .ok_or_else(|| conflict("Choose a trusted project on the destination."))?;
    let path = host.workspace(&project.path, false).map_err(|(code, message)| RpcError::new(code, message))?;
    let cwd = path.to_string_lossy().into_owned();
    let in_linked_worktree = crate::git::detect(&path).is_some_and(|git| !git.is_main(&git.root));
    let (_, head, dirty) = checkout(&cwd);
    let settings = host.settings();
    // Phase 1: check idempotency before checkpoint version, check warnings, and read blocks without holding the lock across JSON parsing.
    let (data, row_host_name, source_snapshot) = {
        let db = host.db.lock();
        if let Some(id) = existing_continuation(&db, &request, &project.id)? {
            drop(db);
            let thread = host.db.thread(&id).ok_or_else(|| conflict("The continuation was deleted."))?;
            return Ok(json!({ "thread": thread }));
        }
        let (row, source, cp) = load_source(&db, &request)?;
        let mut warnings = Vec::new();
        if cp.dirty == Some(true) { warnings.push("Changes on the source computer are not included."); }
        if dirty == Some(true) { warnings.push("The destination has uncommitted changes."); }
        if cp.head != head { warnings.push("The two checkouts are at different commits."); }
        if cp.head.is_none() && head.is_none() {
            warnings.push("Git could not verify that these projects match.");
        }
        if cp.version != row.content_version { warnings.push("Only an earlier conversation checkpoint is available."); }
        if !warnings.is_empty() && !request.confirmed {
            return Ok(json!({ "warning": format!("{} Continue in {}?", warnings.join(" "), cwd) }));
        }
        let mut data = String::new();
        for hash in &cp.blocks { data.push_str(&block(&db, hash)?); }
        (data, row.host_name, source)
    };
    let entries: Vec<(Entry, Option<i64>, Option<crate::protocol::EntryOrigin>)> = serde_json::from_str(&data)
        .map_err(|_| conflict("Update m4code on this desktop to continue this conversation."))?;
    // Phase 2: atomic insert with re-checked idempotency and replica state.
    let mut db = host.db.lock();
    let tx = db.transaction()?;
    if let Some(id) = existing_continuation(&tx, &request, &project.id)? {
        drop(tx);
        drop(db);
        let thread = host.db.thread(&id).ok_or_else(|| conflict("The continuation was deleted."))?;
        return Ok(json!({ "thread": thread }));
    }
    let (_, source, _) = load_source(&tx, &request)?;
    let harness = if settings.enabled_harnesses_list().contains(&source.harness) { source.harness } else { settings.harness };
    let (model, effort) = if harness == source.harness { (source.model, source.effort) } else { (None, None) };
    let mut thread = super::rpc::prepare_thread(
        &settings,
        &cwd,
        Some(project.id.clone()),
        super::rpc::ThreadOptions { harness, model, effort, permission: None, in_linked_worktree, parented: false },
    );
    thread.title = source_snapshot.title;
    Db::insert_thread_in(&tx, &thread)?;
    Db::link_in(&tx, &thread.id, &request.id)?;
    seed_imported_history_in(
        &tx,
        &thread.id,
        &entries,
        &row_host_name,
        format!("Continued from {} in {}.", row_host_name, project.name),
        Some(("continuedFromReplica", json!({"hostId": request.host_id, "id": request.id, "version": request.version}))),
        thread.last_visited_at,
    )?;
    tx.execute("INSERT INTO continuations VALUES(?1,?2,?3,?4,?5)",
        params![request.host_id, request.id, request.version, project.id, thread.id])?;
    tx.commit()?;
    drop(db);
    host.publish(Event::Thread { seq: host.next_seq(), thread: thread.clone() });
    Ok(json!({ "thread": thread }))
}

pub(super) fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    let id = params["id"].as_str().unwrap_or_default();
    let hash = params["hash"].as_str().unwrap_or_default();
    match method {
        "replicas.list" => inventory(host, serde_json::from_value(params["known"].clone())?, None),
        "replicas.snapshot" => Ok(serde_json::to_value(capture(host, id, params["version"].as_i64().unwrap_or_default())?)?),
        "replicas.block" => Ok(Value::String(block(&host.db.lock(), hash)?)),
        "replicas.missing" => {
            let hashes: Vec<String> = serde_json::from_value(params["blocks"].clone())?;
            let db = host.db.lock();
            let mut missing = Vec::new();
            for hash in hashes {
                if !db.query_row("SELECT EXISTS(SELECT 1 FROM session_blocks WHERE hash=?1)", [&hash], |r| r.get::<_, bool>(0))? {
                    missing.push(hash);
                }
            }
            Ok(json!(missing))
        }
        "replicas.upload" => {
            put_block(&host.db.lock(), hash, params["data"].as_str().unwrap_or_default(), true)?;
            Ok(Value::Null)
        }
        "replicas.apply" => apply(host, serde_json::from_value(params)?),
        "replicas.continue" => resume(host, serde_json::from_value(params)?),
        _ => Err(RpcError::new(ErrorCode::BadRequest, "Unknown replication method.")),
    }
}

pub(super) fn peer_read(host: &Arc<Host>, sender: &str, body: Value) -> Result<Value, RpcError> {
    ensure_protocol_version(&body)?;
    match body["method"].as_str() {
        Some("list") => inventory(host, serde_json::from_value(body["known"].clone())?, Some(sender)),
        Some("snapshot") => call(host, "replicas.snapshot", body),
        Some("block") => {
            let hash = body["hash"].as_str().unwrap_or_default();
            let data: String = host.db.lock().query_row(
                "SELECT b.data FROM session_blocks b WHERE b.hash=?1 AND EXISTS(\
                    SELECT 1 FROM session_versions sv, json_each(sv.checkpoint,'$.blocks') j \
                    WHERE sv.checkpoint IS NOT NULL AND j.value=b.hash)",
                [hash],
                |r| r.get(0),
            )?;
            Ok(Value::String(data))
        }
        _ => Err(conflict("Unknown session request.")),
    }
}

/// Runs `pull` in the background with a per-peer in-flight guard so linking and close pushes never block on transcript transfers.
pub(super) fn schedule_pull(host: &Arc<Host>, peer: crate::store::db::StoredPeer) {
    let peer_id = peer.host_id.clone();
    if !host.replica_pulls.lock().unwrap().insert(peer_id.clone()) {
        return;
    }
    let local = host.clone();
    tokio::spawn(async move {
        struct PullGuard {
            host: Arc<Host>,
            peer_id: String,
        }
        impl Drop for PullGuard {
            fn drop(&mut self) {
                self.host.replica_pulls.lock().unwrap().remove(&self.peer_id);
            }
        }
        let _guard = PullGuard { host: local.clone(), peer_id };
        let _ = tokio::task::spawn_blocking(move || pull(&local, &peer)).await;
    });
}

// The same exchange without a browser. Pull only the linked sender's own rows, pinning its
// identity to the authenticated connection. Discovery continues to work with older peers.
pub(super) fn pull(host: &Arc<Host>, peer: &crate::store::db::StoredPeer) -> Result<(), RpcError> {
    let fetch = |mut body: Value| {
        body["protocolVersion"] = json!(PROTOCOL_VERSION);
        super::peers::post_json::<Value>(&format!("{}/session-sync/v2", peer.address), Some(&peer.token), &body)
    };
    let mut known = Heads::new();
    {
        let db = host.db.lock();
        for data in db.prepare("SELECT data FROM session_replicas WHERE owner=?1")?.query_map([&peer.host_id], |r| r.get::<_, String>(0))? {
            let row: Replica = serde_json::from_str(&data?)?;
            let versions = head(&row);
            // Ask again for a manifest if a previous transfer didn't finish.
            if row.summary.as_ref().is_none_or(busy) || versions.1 == row.content_version {
                known.entry(peer.host_id.clone()).or_default().insert(row.id, versions);
            }
        }
    }
    let mut batch: Batch = serde_json::from_value(fetch(json!({"method":"list","known":known}))?)?;
    if host.db.peer(&peer.host_id).as_ref().is_none_or(|current| current.token != peer.token) { return Ok(()); }
    batch.changes.retain(|edit| edit.host_id == host.environment_id);
    batch.rows.retain(|row| row.host_id == peer.host_id);
    let mut snapshots = Vec::new();
    for row in &mut batch.rows {
        let checkpoint = row.checkpoint.take();
        if row.summary.as_ref().is_some_and(|s| !busy(s)) {
            snapshots.push((row.clone(), checkpoint));
        }
    }
    apply(host, batch)?;
    snapshots.sort_by_key(|(row, _)| std::cmp::Reverse(row.summary.as_ref().map(|s| s.last_activity)));
    let mut attempts = 0;
    for (mut row, cp) in snapshots {
        if host.db.peer(&peer.host_id).as_ref().is_none_or(|current| current.token != peer.token) { break; }
        let fail_key = (peer.host_id.clone(), row.id.clone());
        let content_version = row.content_version;
        if host.failed_pulls.lock().unwrap().get(&fail_key) == Some(&content_version) {
            continue;
        }
        attempts += 1;
        let transfer = || -> Result<(), RpcError> {
            let cp = match cp {
                Some(cp) if cp.version == content_version => cp,
                _ => serde_json::from_value(fetch(json!({"method":"snapshot","id":row.id,"version":content_version}))?)?,
            };
            for hash in &cp.blocks {
                if block(&host.db.lock(), hash).is_ok() { continue; }
                let data = fetch(json!({"method":"block","hash":hash}))?;
                put_block(&host.db.lock(), hash, data.as_str().unwrap_or_default(), false)?;
            }
            row.checkpoint = Some(cp);
            apply(host, Batch { rows: vec![row], ..Default::default() })?;
            Ok(())
        };
        match transfer() {
            Ok(()) => { host.failed_pulls.lock().unwrap().remove(&fail_key); }
            Err(err) if err.message.to_lowercase().contains("limit") => {
                host.failed_pulls.lock().unwrap().insert(fail_key, content_version);
            }
            Err(_) => {}
        }
        if attempts == 8 { break; }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::db::StoredPeer;

    fn desktop() -> (tempfile::TempDir, Arc<Host>) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().into()).unwrap();
        (dir, host)
    }

    fn link(a: &Host, b: &Host) {
        a.db.upsert_peer(&StoredPeer {
            host_id: b.environment_id.clone(), host_name: b.host_name.clone(),
            address: "http://127.0.0.1:1".into(), token: "test".into(), return_device_id: None,
            last_reached_at: None, last_error: None,
        });
    }

    fn session(host: &Host) -> ThreadSummary {
        let mut row = super::super::new_thread(host.data.to_str().unwrap(), None, crate::harness::Harness::Claude);
        row.status = ThreadStatus::Idle;
        host.db.insert_thread(&row).unwrap();
        host.db.save_entries(&row.id, &[(0, &Entry::User("original".into()))], 1);
        row
    }

    fn list(host: &Arc<Host>) -> Batch {
        serde_json::from_value(call(host, "replicas.list", json!({"known":{}})).unwrap()).unwrap()
    }

    fn close(row: &Replica) -> CloseChange {
        CloseChange { host_id: row.host_id.clone(), id: row.id.clone(), guard: row.guard, order: 1,
            op: "close".into(), closed_at: Some(12), last_activity: row.summary.as_ref().unwrap().last_activity }
    }

    #[tokio::test]
    async fn relay_survives_restarts_and_accepts_a_late_undo_once() {
        let (a_dir, a) = desktop();
        let (b_dir, b) = desktop();
        link(&b, &a);
        let source = session(&a);
        let row = list(&a).rows.remove(0);
        let edit = close(&row);
        drop(a);
        apply(&b, Batch { rows: vec![row], changes: vec![edit.clone()] }).unwrap();
        drop(b);
        let b = Host::open(b_dir.path().into()).unwrap();
        let phone = list(&b).changes;
        assert_eq!(phone.len(), 1);
        let a = Host::open(a_dir.path().into()).unwrap();
        for _ in 0..2 {
            let result = call(&a, "replicas.apply", json!({"changes":phone})).unwrap();
            assert_eq!(result["stale"], json!([]));
        }
        let closed = list(&a).rows.remove(0);
        assert!(closed.summary.as_ref().unwrap().closed_at.is_some());
        let undo = CloseChange { order: 2, op: "undo".into(), closed_at: None, ..edit.clone() };
        apply(&b, Batch { rows: vec![closed], changes: vec![undo] }).unwrap();
        let phone = list(&b).changes;
        assert_eq!(phone.len(), 1);
        call(&a, "replicas.apply", json!({"changes":phone})).unwrap();
        call(&a, "replicas.apply", json!({"changes":[edit]})).unwrap();
        assert!(a.db.thread(&source.id).unwrap().closed_at.is_none());
        apply(&b, list(&a)).unwrap();
        assert!(list(&b).changes.is_empty());
    }

    #[tokio::test]
    async fn overwriting_the_same_position_invalidates_a_close_and_tombstones_win() {
        let (_a_dir, a) = desktop();
        let (_b_dir, b) = desktop();
        link(&b, &a);
        let thread = session(&a);
        let row = list(&a).rows.remove(0);
        let edit = close(&row);
        a.db.save_entries(&thread.id, &[(0, &Entry::Agent("replacement".into()))], 1);
        let result = call(&a, "replicas.apply", json!({"changes":[edit]})).unwrap();
        assert_eq!(result["stale"], json!(["close"]));
        assert!(a.db.thread(&thread.id).unwrap().closed_at.is_none());
        a.db.delete_thread(&thread.id);
        apply(&b, list(&a)).unwrap();
        call(&b, "replicas.apply", json!({"rows":[row]})).unwrap();
        assert!(list(&b).rows[0].summary.is_none());
    }

    #[tokio::test]
    async fn missing_blocks_roll_back_and_a_retried_continuation_keeps_one_local_history() {
        let (_a_dir, a) = desktop();
        let (b_dir, b) = desktop();
        link(&b, &a);
        let control = session(&b);
        let edit = close(&list(&b).rows[0]);
        let source = session(&a);
        let text = "📱".repeat(BLOCK / 3);
        a.db.save_entries(&source.id, &[(1, &Entry::Agent(text.clone()))], 2);
        let version = list(&a).rows[0].content_version;
        let cp = capture(&a, &source.id, version).unwrap();
        assert!(cp.blocks.len() > 1);
        let batch = json!({"rows":list(&a).rows,"changes":[edit]});
        assert!(call(&b, "replicas.apply", batch.clone()).is_err());
        assert!(b.db.thread(&control.id).unwrap().closed_at.is_none());
        assert_eq!(list(&b).rows.len(), 1);
        for hash in cp.blocks {
            let data = block(&a.db.lock(), &hash).unwrap();
            call(&b, "replicas.upload", json!({"hash":hash,"data":data})).unwrap();
        }
        call(&b, "replicas.apply", batch).unwrap();
        let project = b.db.add_project(b_dir.path().to_str().unwrap(), "project", true).unwrap();
        let request = json!({"hostId":a.environment_id,"id":source.id,"version":version,"projectId":project,"confirmed":true});
        drop(a);
        let first = call(&b, "replicas.continue", request.clone()).unwrap();
        let second = call(&b, "replicas.continue", request.clone()).unwrap();
        assert_eq!(first, second);
        let id = first["thread"]["id"].as_str().unwrap();
        assert_ne!(id, source.id);
        assert_eq!(b.db.threads().len(), 2);
        assert_eq!(b.db.entries(id)[1], Entry::Agent(text));
        assert_eq!(b.db.thread_meta(id)["seedHistory"], true);
        assert!(b.db.thread(&control.id).unwrap().closed_at.is_some());
        assert_eq!(b.db.linked_sessions(id), vec![source.id]);
        b.db.delete_thread(id);
        let replacement = call(&b, "replicas.continue", request).unwrap();
        assert_ne!(replacement["thread"]["id"], id);
    }

    #[tokio::test]
    async fn a_newer_title_accepts_late_history_but_a_rewind_or_unlink_discards_it() {
        let (_a_dir, a) = desktop();
        let (_b_dir, b) = desktop();
        link(&b, &a);
        let source = session(&a);
        let version = list(&a).rows[0].content_version;
        let checkpoint = capture(&a, &source.id, version).unwrap();
        let hash = &checkpoint.blocks[0];
        let earlier = list(&a).rows.remove(0);
        let data = block(&a.db.lock(), hash).unwrap();
        a.db.set_title(&source.id, "newer title");
        let mut newer = list(&a).rows.remove(0);
        newer.checkpoint = None;
        call(&b, "replicas.apply", json!({"rows":[newer]})).unwrap();
        put_block(&b.db.lock(), hash, &data, true).unwrap();
        call(&b, "replicas.apply", json!({"rows":[earlier]})).unwrap();
        let merged = list(&b).rows.remove(0);
        assert!(merged.checkpoint.is_some());
        assert_eq!(merged.summary.unwrap().title, "newer title");
        a.db.save_entries(&source.id, &[], 0);
        assert!(block(&a.db.lock(), hash).is_err());
        apply(&b, list(&a)).unwrap();
        call(&b, "replicas.apply", json!({"rows":[earlier]})).unwrap();
        assert!(list(&b).rows[0].checkpoint.is_none());
        assert!(block(&b.db.lock(), hash).is_err());
        let next = capture(&a, &source.id, list(&a).rows[0].content_version).unwrap();
        let hash = &next.blocks[0];
        put_block(&b.db.lock(), hash, &block(&a.db.lock(), hash).unwrap(), true).unwrap();
        apply(&b, list(&a)).unwrap();
        b.db.remove_peer(&a.environment_id);
        assert!(block(&b.db.lock(), hash).is_err());
        assert!(list(&b).rows.is_empty());
    }

    #[tokio::test]
    async fn needs_you_accepts_offline_close_and_working_rejection_advances_guard() {
        let (_a_dir, a) = desktop();
        let (_b_dir, b) = desktop();
        link(&b, &a);
        let needs_you = session(&a);
        a.db.set_status(&needs_you.id, ThreadStatus::NeedsYou, None, false);
        let row = list(&a).rows.remove(0);
        let edit = close(&row);
        let res = call(&a, "replicas.apply", json!({"changes":[edit]})).unwrap();
        assert_eq!(res["stale"], json!([]));
        assert!(a.db.thread(&needs_you.id).unwrap().closed_at.is_some());

        let working = session(&a);
        a.db.set_status(&working.id, ThreadStatus::Working, None, false);
        let row = list(&a).rows.into_iter().find(|r| r.id == working.id).unwrap();
        let old_guard = row.guard;
        let edit = close(&row);
        let res = call(&a, "replicas.apply", json!({"changes":[edit]})).unwrap();
        assert_eq!(res["stale"], json!(["close"]));
        let updated = list(&a).rows.into_iter().find(|r| r.id == working.id).unwrap();
        assert!(updated.guard > old_guard);
        assert!(a.db.thread(&working.id).unwrap().closed_at.is_none());
    }

    #[tokio::test]
    async fn continuation_retry_succeeds_even_after_replica_advances_to_newer_checkpoint() {
        let (_a_dir, a) = desktop();
        let (b_dir, b) = desktop();
        link(&b, &a);
        let source = session(&a);
        let v1 = list(&a).rows[0].content_version;
        let cp1 = capture(&a, &source.id, v1).unwrap();
        for hash in &cp1.blocks {
            let data = block(&a.db.lock(), hash).unwrap();
            call(&b, "replicas.upload", json!({"hash":hash,"data":data})).unwrap();
        }
        apply(&b, list(&a)).unwrap();
        let project = b.db.add_project(b_dir.path().to_str().unwrap(), "project", true).unwrap();
        let req_v1 = json!({"hostId":a.environment_id,"id":source.id,"version":v1,"projectId":project,"confirmed":true});
        let first = call(&b, "replicas.continue", req_v1.clone()).unwrap();

        a.db.save_entries(&source.id, &[(1, &Entry::Agent("later".into()))], 2);
        let v2 = list(&a).rows[0].content_version;
        let cp2 = capture(&a, &source.id, v2).unwrap();
        for hash in &cp2.blocks {
            let data = block(&a.db.lock(), hash).unwrap();
            call(&b, "replicas.upload", json!({"hash":hash,"data":data})).unwrap();
        }
        apply(&b, list(&a)).unwrap();

        let retry = call(&b, "replicas.continue", req_v1).unwrap();
        assert_eq!(first["thread"]["id"], retry["thread"]["id"]);
    }

    #[tokio::test]
    async fn peer_block_read_serves_only_own_published_checkpoint_blocks() {
        let (_a_dir, a) = desktop();
        let (_b_dir, b) = desktop();
        link(&b, &a);
        let source = session(&a);
        let v = list(&a).rows[0].content_version;
        let cp = capture(&a, &source.id, v).unwrap();
        let own_hash = &cp.blocks[0];
        let own_data = block(&a.db.lock(), own_hash).unwrap();
        assert!(peer_read(&a, &b.environment_id, json!({"protocolVersion":PROTOCOL_VERSION,"method":"block","hash":own_hash})).is_ok());

        // Staged upload or replica block on B must NOT be readable by a peer via /session-sync.
        put_block(&b.db.lock(), own_hash, &own_data, true).unwrap();
        assert!(peer_read(&b, &a.environment_id, json!({"protocolVersion":PROTOCOL_VERSION,"method":"block","hash":own_hash})).is_err());
        apply(&b, list(&a)).unwrap();
        assert!(peer_read(&b, &a.environment_id, json!({"protocolVersion":PROTOCOL_VERSION,"method":"block","hash":own_hash})).is_err());
    }

    #[test]
    fn peer_read_rejects_a_legacy_version_before_reading() {
        let (_a_dir, a) = desktop();
        let error = peer_read(&a, "peer", json!({"method":"list","known":{}})).unwrap_err();
        assert_eq!(error.code, ErrorCode::Unsupported);
        assert_eq!(error.message, "Update m4code");
    }

    #[tokio::test]
    async fn fresh_session_continued_from_string_does_not_break_inventory() {
        let (_a_dir, a) = desktop();
        let source = session(&a);
        let fresh = session(&a);
        // Matches `fresh::mark_fresh`, which stores `continuedFrom` as a plain string id in thread meta.
        a.db.set_thread_meta(&fresh.id, &json!({ "continuedFrom": source.id }));
        let inv = list(&a);
        assert_eq!(inv.rows.len(), 2);
        let fresh_row = inv.rows.iter().find(|r| r.id == fresh.id).unwrap();
        assert!(fresh_row.continued_from.is_none());
    }

    #[test]
    fn untracked_files_count_as_dirty_but_ignored_ones_do_not() {
        let dir = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(dir.path()).unwrap();
        std::fs::write(dir.path().join("tracked.txt"), "one").unwrap();
        std::fs::write(dir.path().join(".gitignore"), "*.log\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(std::path::Path::new("tracked.txt")).unwrap();
        index.add_path(std::path::Path::new(".gitignore")).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let sig = git2::Signature::now("test", "test@example.com").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[]).unwrap();
        let path = dir.path().to_str().unwrap();
        assert_eq!(checkout(path).2, Some(false), "a clean checkout is not dirty");

        // A new file the handoff would silently drop.
        std::fs::write(dir.path().join("new.txt"), "two").unwrap();
        assert_eq!(checkout(path).2, Some(true), "an untracked file is dirty");

        // An ignored file is not a change worth warning about.
        std::fs::remove_file(dir.path().join("new.txt")).unwrap();
        std::fs::write(dir.path().join("debug.log"), "log").unwrap();
        assert_eq!(checkout(path).2, Some(false), "an ignored file is not dirty");

        // Tracked changes still count.
        std::fs::write(dir.path().join("tracked.txt"), "changed").unwrap();
        assert_eq!(checkout(path).2, Some(true), "a modified tracked file is dirty");
    }
}
