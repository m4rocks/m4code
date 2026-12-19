//! Explicitly approved, single-turn read-only jobs. The queue belongs to the device with the checkout.
use std::sync::Arc;
use super::{Host, Value, json, config, now_ms, route};
use crate::harness::permission::Permission;
use crate::protocol::{CreateThread, ErrorCode, RpcError, ThreadStatus};

fn queue(host: &Host) -> Vec<Value> {
    host.db.setting("intelligence", "backlog").and_then(|v| v.as_array().cloned()).unwrap_or_default()
}

pub(in crate::host) async fn update(host: &Host, p: Value) -> Result<Value, RpcError> {
    let _guard = host.routing.lock().await;
    let mut jobs = queue(host);
    if let Some(id) = p["remove"].as_str() {
        jobs.retain(|v| v["id"] != id);
    } else if let Some(task) = p["task"].as_str() {
        let task = task.trim();
        if task.is_empty() || task.len() > 4000 || jobs.len() >= 32 || !host.db.projects().iter().any(|v| p["project"] == v.id) {
            return Err(RpcError::new(ErrorCode::BadRequest, "Choose a project and a short task. The queue holds 32 tasks."));
        }
        jobs.push(json!({"id":uuid::Uuid::now_v7().to_string(),"project":p["project"],"task":task}));
    } else { return Ok(json!(jobs)); }
    host.db.set_setting("intelligence","backlog",&json!(jobs));
    Ok(json!(jobs))
}

fn active(status: ThreadStatus) -> bool {
    matches!(status, ThreadStatus::Starting | ThreadStatus::Working | ThreadStatus::NeedsYou)
}

pub(in crate::host) fn yield_to_user(host: &Host) {
    if let Some(id) = host.db.setting("intelligence","running").and_then(|v| v.as_str().map(str::to_owned))
        && let Some(actor) = host.running_session(&id)
        && host.db.thread(&id).is_some_and(|t| active(t.status))
    {
        actor.send(crate::host::session::Command::Interrupt);
    }
}

pub(in crate::host) async fn tick(host: &Arc<Host>) {
    let c = config(host);
    if c["enabled"] != true || c["background"] != true { return; }
    let Ok(_guard) = host.routing.try_lock() else { return };
    let mut jobs = queue(host);
    if jobs.is_empty() || host.db.threads().iter().any(|t| active(t.status)) { return; }
    let Some(project) = host.db.projects().into_iter().find(|p| p.trusted && jobs[0]["project"] == p.id) else { return };
    let allowed: Vec<_> = host.harnesses().iter().filter(|h| h.permissions.contains(&Permission::ReadOnly))
        .map(|h| h.harness.key().to_string()).collect();
    let Ok(d) = route(host, "Reviewer", "", false, Some(&allowed)) else { return };
    let windows = host.db.usage_windows();
    let pools = crate::host::usage::model_windows(&windows, d.harness, Some(&d.model));
    let now = now_ms();
    let reserve = c["reserve"].as_f64().unwrap_or(15.0).clamp(0.0,100.0);
    // Require fresh short and weekly readings, excess over pace and a reset within an hour.
    if !pools.iter().any(|w| w.id.ends_with("seven_day")) || !pools.iter().any(|w| w.id.ends_with("five_hour"))
        || !pools.iter().any(|w| w.resets_at.is_some_and(|t| t > now && t-now < 3_600_000)) { return; }
    for w in pools {
        let (Some(reset),Some(used),Some(minutes)) = (w.resets_at,w.used_pct,w.duration_mins) else { return };
        if reset <= now || minutes == 0 || now-w.checked_at > 300_000 { return; }
        let needed = 100.0 * (reset-now) as f64 / (f64::from(minutes)*60_000.0);
        if 100.0-f64::from(used) < needed + reserve + 2.0*d.cost { return; }
    }
    let job = jobs.remove(0);
    host.db.set_setting("intelligence","backlog",&json!(jobs));
    let prompt = format!("Read-only background review. Do not edit, delegate, publish, push or merge. Report evidence and relevant checks for this task.\n{}", job["task"].as_str().unwrap_or_default());
    let request = CreateThread {
        cwd: project.path, harness: Some(d.harness), model: Some(d.model.clone()), effort: d.effort.clone(),
        permission: Some(Permission::ReadOnly), worktree: true, prompt: Some(prompt), ..Default::default()
    };
    match crate::host::rpc::create_routed(host, request, false, Some(d)).await {
        Ok(t) => {
            host.db.set_setting("intelligence","running",&json!(t.id));
            if host.db.threads().iter().any(|other| other.id != t.id && active(other.status)) { yield_to_user(host); }
        }
        Err(e) => {
            tracing::warn!("Could not start background review: {}",e.message);
            jobs.insert(0, job);
            host.db.set_setting("intelligence","backlog",&json!(jobs));
        }
    }
}
