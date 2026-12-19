//! Usage windows, pace and spend (issue M5).
//!
//! The harnesses' own limit readings are the source: each adapter reads its provider's 5-hour and weekly windows
//! without spending tokens. Those readings are stored so a client draws them at once, and read again when they are
//! older than five minutes.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};

use super::Host;
use crate::harness::limits::Pool;
use crate::harness::Harness;
use crate::protocol::{ErrorCode, Event, Pace, RpcError, UsageWindow};
use crate::store::db::now_ms;

/// How old a stored reading may be before it is read again, for an adapter that names no interval of its own.
const STALE_MS: i64 = 2 * 60 * 1000;

/// How often the host looks for readings that are due, so the meters move without anyone pressing refresh.
const POLL: Duration = Duration::from_secs(15);

/// How long the harnesses get to answer before the stored readings are used instead.
const REFRESH_TIMEOUT: Duration = Duration::from_secs(20);

/// The two windows these harnesses report, in minutes.
const FIVE_HOUR_MINS: u32 = 5 * 60;
const WEEK_MINS: u32 = 7 * 24 * 60;

/// Spending within this many points of the window's elapsed share counts as on pace.
const DEADBAND: f32 = 5.0;

/// One adapter's reading of its provider's limits.
type Reader = fn(Option<&Path>) -> Result<Vec<Pool>, String>;

/// The windows `host.hello` reports: what was last read from the harnesses, with the pace of each window now.
pub fn windows(host: &Host) -> Vec<UsageWindow> {
    windows_at(host, now_ms())
}

fn windows_at(host: &Host, now: i64) -> Vec<UsageWindow> {
    let mut windows: Vec<UsageWindow> = host.db.usage_windows().into_iter()
        .filter_map(|row| Some(UsageWindow {
            harness: parse_harness(&row.harness)?,
            pace: pace(row.used_pct, row.resets_at, row.duration_mins, now),
            id: row.id,
            label: row.label,
            used_pct: row.used_pct,
            resets_at: row.resets_at,
            window_duration_mins: row.duration_mins,
            checked_at: row.checked_at,
        }))
        .collect();
    windows.sort_by(|left, right| (rank(left.harness), &left.id).cmp(&(rank(right.harness), &right.id)));
    windows
}

/// Reads every harness whose reading is due, now and then every `POLL`, and publishes what changed. Without it a
/// reading taken before the first session (Claude's comes from the sessions' own reports) would never be taken again.
pub fn start(host: Arc<Host>) {
    // The fake agent stands in for every harness, and their real CLIs must not run beside it.
    if std::env::var("M4CODE_ACP_SERVER").is_ok_and(|server| !server.is_empty()) {
        return;
    }
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(POLL);
        // Let startup model lookups and auth probes finish first instead of spawning every CLI simultaneously.
        tick.tick().await;
        loop {
            tick.tick().await;
            let due = stale(&host, now_ms());
            if !due.is_empty() {
                refresh(&host, due).await;
            }
        }
    });
}

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "usage.windows" => {
            // A client asking for a fresh reading (the footer's refresh) reads every harness, not only the stale ones.
            #[derive(Deserialize, Default)]
            struct P {
                #[serde(default)]
                force: bool,
            }
            let P { force } = serde_json::from_value(params).unwrap_or_default();
            let wanted = if force { readers(host) } else { stale(host, now_ms()) };
            if !wanted.is_empty() {
                refresh(host, wanted).await;
            }
            Ok(serde_json::to_value(windows(host))?)
        }
        other => Err(RpcError::new(ErrorCode::Unsupported, format!("{other} is not available yet."))),
    }
}

/// Spending against the share of the window that has passed. A window that has reset, or whose reading belongs to
/// another window, has no pace: nothing compares with it.
pub(super) fn pace(used_pct: Option<f32>, resets_at: Option<i64>, duration_mins: Option<u32>, now: i64) -> Pace {
    let (Some(used), Some(resets_at), Some(duration_mins)) = (used_pct, resets_at, duration_mins) else {
        return Pace::Unknown;
    };
    let length = i64::from(duration_mins) * 60_000;
    let starts_at = resets_at - length;
    if length <= 0 || now >= resets_at || now < starts_at {
        return Pace::Unknown;
    }
    let elapsed = ((now - starts_at) as f32 / length as f32 * 100.0).clamp(0.0, 100.0);
    let points = used - elapsed;
    if points.abs() <= DEADBAND {
        Pace::OnPace
    } else if points > 0.0 {
        Pace::Ahead { points }
    } else {
        Pace::Behind { points: -points }
    }
}

/// A harness's stored windows as the runway tracker reads them, so a nudge needs no reader of its own: the poll that
/// fills the footer fills this too.
pub fn stored_limits(host: &Host, harness: crate::harness::Harness) -> crate::store::UsageLimits {
    let mut limits = crate::store::UsageLimits::default();
    for row in host.db.usage_windows().into_iter().filter(|row| row.harness == harness.key()) {
        let limit = crate::store::RateLimit { utilization: row.used_pct.map(|pct| pct / 100.0), resets_at: row.resets_at, seen_at: row.checked_at };
        match row.id.as_str() {
            "five_hour" => limits.five_hour = Some(limit),
            "seven_day" => limits.seven_day = Some(limit),
            _ => {}
        }
    }
    limits
}

/// The enabled harnesses with a usage reader, in the footer's order.
fn readers(host: &Host) -> Vec<Harness> {
    host.settings()
        .enabled_harnesses_list()
        .into_iter()
        .filter(|harness| harness.adapter().usage.is_some())
        .collect()
}

/// The harnesses that are due a reading: those an adapter can read, whose stored windows are older than the adapter's
/// own interval, and whose last try is too, so a harness that answers with nothing is not asked on every poll.
fn stale(host: &Host, now: i64) -> Vec<Harness> {
    let stored = host.db.usage_windows();
    readers(host)
        .into_iter()
        .filter(|harness| {
            let checked = stored.iter().filter(|row| row.harness == harness.key()).map(|row| row.checked_at).max();
            let attempted = host.db.setting("usage", harness.key()).and_then(|value| value.as_i64());
            let after = interval_ms(*harness);
            [checked, attempted].into_iter().flatten().all(|at| now - at > after)
        })
        .collect()
}

/// How long one harness's reading stays good: its adapter's own interval, or two minutes.
fn interval_ms(harness: Harness) -> i64 {
    harness
        .adapter()
        .usage
        .as_ref()
        .and_then(|usage| usage.every)
        .map_or(STALE_MS, |every| i64::try_from(every.as_millis()).unwrap_or(STALE_MS))
}

/// Harnesses with a usage refresh currently running, so overlapping turn completions or polls skip duplicates.
fn refreshing_usage() -> &'static std::sync::Mutex<std::collections::HashSet<Harness>> {
    use std::collections::HashSet;
    use std::sync::{Mutex, OnceLock};
    static SET: OnceLock<Mutex<HashSet<Harness>>> = OnceLock::new();
    SET.get_or_init(|| Mutex::new(HashSet::new()))
}

struct UsageFlight(Harness);

impl Drop for UsageFlight {
    fn drop(&mut self) {
        refreshing_usage().lock().unwrap().remove(&self.0);
    }
}

/// Refreshes one harness's usage reading in the background right after a turn finishes (when its adapter asks for it).
pub fn refresh_after_turn(host: Arc<Host>, harness: Harness) {
    if std::env::var("M4CODE_ACP_SERVER").is_ok_and(|server| !server.is_empty()) {
        return;
    }
    if !harness.adapter().usage.as_ref().is_some_and(|usage| usage.after_turn) {
        return;
    }
    tokio::spawn(async move {
        refresh(&host, vec![harness]).await;
    });
}

/// Read the harnesses again and store what they say. Each harness runs in its own blocking task with its own timeout
/// so one slow or stuck CLI never blocks or discards another harness's reading.
async fn refresh(host: &Arc<Host>, harnesses: Vec<Harness>) {
    let settings = host.settings();
    let readers: Vec<(Harness, Reader, Option<PathBuf>, UsageFlight)> = harnesses
        .into_iter()
        .filter_map(|harness| {
            let usage = harness.adapter().usage.as_ref()?;
            if !refreshing_usage().lock().unwrap().insert(harness) {
                return None;
            }
            let executable = settings.executable_path(harness).map(Path::to_path_buf);
            Some((harness, usage.read, executable, UsageFlight(harness)))
        })
        .collect();
    if readers.is_empty() {
        return;
    }
    let now = now_ms();
    for (harness, _, _, _) in &readers {
        host.db.set_setting("usage", harness.key(), &json!(now));
    }
    // Run each harness reader concurrently with its own timeout so one slow CLI cannot discard others.
    let mut tasks = tokio::task::JoinSet::new();
    for (harness, read, executable, flight) in readers {
        tasks.spawn(async move {
            let handle = tokio::task::spawn_blocking(move || {
                // Keep `flight` inside the blocking task so a timeout cannot clear it while the CLI is still running.
                let _flight = flight;
                let _probe = match crate::harness::runner::probe_lock(harness).try_lock() {
                    Ok(guard) => guard,
                    Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
                    Err(std::sync::TryLockError::WouldBlock) => return Ok(None),
                };
                read(executable.as_deref()).map(Some)
            });
            match tokio::time::timeout(REFRESH_TIMEOUT, handle).await {
                Ok(Ok(result)) => (harness, result),
                Ok(Err(join_err)) => (harness, Err(format!("usage reader panicked: {join_err}"))),
                Err(_) => (harness, Err("usage reader timed out".into())),
            }
        });
    }
    let mut any = false;
    while let Some(joined) = tasks.join_next().await {
        let Ok((harness, result)) = joined else { continue };
        match result {
            Ok(Some(pools)) => {
                if store(host, harness, pools) {
                    any = true;
                }
            }
            Ok(None) => {
                tracing::debug!(harness = harness.key(), "skipped usage refresh while another probe holds the harness");
            }
            Err(why) => {
                tracing::warn!(harness = harness.key(), error = %why, "usage refresh failed");
            }
        }
    }
    if any {
        host.publish(Event::Usage { windows: windows(host) });
    }
}

/// Record a single rate-limit window pushed live by an adapter (such as Claude's `rate_limit_event`) and notify clients.
pub fn record_rate_limit(host: &Host, harness: Harness, kind: &str, utilization: f32, resets_at_secs: Option<i64>) {
    let (label, duration_mins) = match kind {
        "five_hour" => ("5-hour", FIVE_HOUR_MINS),
        "seven_day" => ("7-day", WEEK_MINS),
        _ => return,
    };
    let used_pct = (utilization * 100.0).clamp(0.0, 100.0);
    let before = host.db.usage_windows();
    host.db.save_usage_window(
        harness.key(),
        kind,
        label,
        Some(used_pct),
        resets_at_secs.map(|seconds| seconds * 1000),
        Some(duration_mins),
    );
    super::intelligence::observe_windows(host, harness, &before);
    host.publish(Event::Usage { windows: windows(host) });
}

/// One harness's reading, as a row per window so a client shows the last values while the next reading runs.
/// Returns true if at least one window had a utilization reading to store.
fn store(host: &Host, harness: Harness, pools: Vec<Pool>) -> bool {
    let split = pools.len() > 1;
    let mut rows = Vec::new();
    let checked_at = now_ms();
    for pool in pools {
        let windows = [("five_hour", "5-hour", pool.usage.five_hour, FIVE_HOUR_MINS), ("seven_day", "7-day", pool.usage.seven_day, WEEK_MINS)];
        for (key, label, limit, duration_mins) in windows {
            let Some(limit) = limit else { continue };
            let Some(utilization) = limit.utilization else { continue };
            // An adapter that splits its limits by model group needs a row per group.
            let (id, label) = if split { (format!("{}-{key}", slug(&pool.name)), format!("{} {label}", pool.name)) } else { (key.to_string(), label.to_string()) };
            let used_pct = (utilization * 100.0).clamp(0.0, 100.0);
            rows.push(crate::store::db::StoredWindow {
                harness: harness.key().into(), id, label, used_pct: Some(used_pct), checked_at,
                resets_at: limit.resets_at.map(|seconds| seconds * 1000), duration_mins: Some(duration_mins),
            });
        }
    }
    let before = host.db.usage_windows();
    if rows.is_empty() || host.db.replace_usage_windows(harness.key(), &rows).is_err() { return false; }
    super::intelligence::observe_windows(host, harness, &before);
    true
}

fn parse_harness(key: &str) -> Option<Harness> {
    Harness::ALL.into_iter().find(|harness| harness.key() == key)
}

/// A harness's fixed order, so the client's list does not move between readings.
fn rank(harness: Harness) -> usize {
    Harness::ALL.iter().position(|known| *known == harness).unwrap_or(usize::MAX)
}

/// Split readings use a group slug before the window key. Prefer the most specific
/// matching group, and never infer a reset from a different model's allowance.
pub(super) fn model_windows<'a>(windows: &'a [crate::store::db::StoredWindow], harness: Harness, model: Option<&str>) -> Vec<&'a crate::store::db::StoredWindow> {
    let model = slug(model.unwrap_or_default());
    let mut shared = Vec::new();
    let mut matched = Vec::new();
    let mut specificity = 0;
    for row in windows.iter().filter(|row| row.harness == harness.key()) {
        let group = row.id.rsplit_once('-').map_or("", |(group, _)| group.trim_end_matches("-models"));
        if group.is_empty() {
            shared.push(row);
            continue;
        }
        if !model.strip_prefix(group).is_some_and(|tail| tail.is_empty() || tail.starts_with('-')) {
            continue;
        }
        if group.len() > specificity {
            matched.clear();
            specificity = group.len();
        }
        if group.len() == specificity {
            matched.push(row);
        }
    }
    shared.extend(matched);
    shared
}

fn slug(name: &str) -> String {
    let slug: String = name.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' }).collect();
    slug.trim_matches('-').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_000 * 60_000;

    fn host() -> (Arc<Host>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        (host, dir)
    }

    #[tokio::test]
    async fn changing_model_groups_replaces_only_the_reporting_harness() {
        let (host, _dir) = host();
        let pool = |name: &str| Pool {
            name: name.into(),
            usage: crate::store::UsageLimits {
                five_hour: Some(crate::store::RateLimit { utilization: Some(0.5), ..Default::default() }),
                ..Default::default()
            },
        };
        assert!(store(&host, Harness::Claude, vec![pool("other")]));
        assert!(store(&host, Harness::Codex, vec![pool("a"), pool("b")]));
        assert_eq!(host.db.usage_windows().len(), 3);
        assert!(store(&host, Harness::Codex, vec![pool("a")]));
        assert!(!store(&host, Harness::Codex, vec![]));
        assert_eq!(host.db.usage_windows().len(), 2);
    }

    #[test]
    fn pace_compares_spending_with_the_share_of_the_window_that_passed() {
        let resets_at = NOW + 75 * 60_000;
        let duration = Some(FIVE_HOUR_MINS);
        assert_eq!(pace(Some(75.0), Some(resets_at), duration, NOW), Pace::OnPace);
        assert_eq!(pace(Some(90.0), Some(resets_at), duration, NOW), Pace::Ahead { points: 15.0 });
        assert_eq!(pace(Some(60.0), Some(resets_at), duration, NOW), Pace::Behind { points: 15.0 });
        assert_eq!(pace(None, Some(resets_at), duration, NOW), Pace::Unknown);
    }

    #[tokio::test]
    async fn a_harness_is_asked_again_only_after_its_own_interval() {
        let (host, _data) = host();
        let now = now_ms();
        let due = stale(&host, now);
        assert!(due.contains(&Harness::Codex) && !due.contains(&Harness::OpenCode));
        host.db.save_usage_window("codex", "five_hour", "5-hour", Some(10.0), Some(now + 60_000), Some(FIVE_HOUR_MINS));
        host.db.set_setting("usage", "codex", &json!(now));
        assert!(!stale(&host, now + 4 * 60_000).contains(&Harness::Codex));
        assert!(stale(&host, now + 6 * 60_000).contains(&Harness::Codex));
    }
}
