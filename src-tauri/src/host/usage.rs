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
use crate::protocol::{ErrorCode, Event, Pace, RpcError, SpendDay, UsageWindow};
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

/// The oldest `usage.spend` looks back for, in days.
const MAX_SPEND_DAYS: u32 = 365;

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
        "usage.spend" => {
            #[derive(Deserialize)]
            struct P {
                days: u32,
            }
            let P { days } = serde_json::from_value(params)
                .map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))?;
            if days == 0 {
                return Err(RpcError::new(ErrorCode::BadRequest, "Ask for at least one day of spending."));
            }
            Ok(serde_json::to_value(spend(host, days.min(MAX_SPEND_DAYS)))?)
        }
        other => Err(RpcError::new(ErrorCode::Unsupported, format!("{other} is not available yet."))),
    }
}

/// Cost and tokens per local day and harness, newest first.
fn spend(host: &Host, days: u32) -> Vec<SpendDay> {
    let mut spend: Vec<SpendDay> = host.db.spend(days).into_iter()
        .filter_map(|(day, harness, input_tokens, output_tokens, cached_tokens, cost_usd)| Some(SpendDay {
            harness: parse_harness(&harness)?,
            day,
            input_tokens,
            output_tokens,
            cached_tokens,
            cost_usd,
        }))
        .collect();
    spend.sort_by(|left, right| right.day.cmp(&left.day).then(rank(left.harness).cmp(&rank(right.harness))));
    spend
}

/// Spending against the share of the window that has passed. A window that has reset, or whose reading belongs to
/// another window, has no pace: nothing compares with it.
fn pace(used_pct: Option<f32>, resets_at: Option<i64>, duration_mins: Option<u32>, now: i64) -> Pace {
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
    let readers: Vec<(Harness, Reader, Option<PathBuf>)> = harnesses
        .into_iter()
        .filter_map(|harness| {
            let usage = harness.adapter().usage.as_ref()?;
            let executable = settings.executable_path(harness).map(Path::to_path_buf);
            Some((harness, usage.read, executable))
        })
        .collect();
    if readers.is_empty() {
        return;
    }
    let now = now_ms();
    for (harness, _, _) in &readers {
        host.db.set_setting("usage", harness.key(), &json!(now));
    }
    // Run each harness reader concurrently with its own timeout so one slow CLI cannot discard others.
    let mut tasks = tokio::task::JoinSet::new();
    for (harness, read, executable) in readers {
        tasks.spawn(async move {
            let handle = tokio::task::spawn_blocking(move || read(executable.as_deref()));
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
            Ok(pools) => {
                if store(host, harness, pools) {
                    any = true;
                }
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
    host.db.save_usage_window(
        harness.key(),
        kind,
        label,
        Some(used_pct),
        resets_at_secs.map(|seconds| seconds * 1000),
        Some(duration_mins),
    );
    host.publish(Event::Usage { windows: windows(host) });
}

/// One harness's reading, as a row per window so a client shows the last values while the next reading runs.
/// Returns true if at least one window had a utilization reading to store.
fn store(host: &Host, harness: Harness, pools: Vec<Pool>) -> bool {
    let split = pools.len() > 1;
    let mut stored = false;
    for pool in pools {
        let windows = [("five_hour", "5-hour", pool.usage.five_hour, FIVE_HOUR_MINS), ("seven_day", "7-day", pool.usage.seven_day, WEEK_MINS)];
        for (key, label, limit, duration_mins) in windows {
            let Some(limit) = limit else { continue };
            let Some(utilization) = limit.utilization else { continue };
            // An adapter that splits its limits by model group needs a row per group.
            let (id, label) = if split { (format!("{}-{key}", slug(&pool.name)), format!("{} {label}", pool.name)) } else { (key.to_string(), label.to_string()) };
            let used_pct = (utilization * 100.0).clamp(0.0, 100.0);
            host.db.save_usage_window(harness.key(), &id, &label, Some(used_pct), limit.resets_at.map(|seconds| seconds * 1000), Some(duration_mins));
            stored = true;
        }
    }
    stored
}

fn parse_harness(key: &str) -> Option<Harness> {
    Harness::ALL.into_iter().find(|harness| harness.key() == key)
}

/// A harness's fixed order, so the client's list does not move between readings.
fn rank(harness: Harness) -> usize {
    Harness::ALL.iter().position(|known| *known == harness).unwrap_or(usize::MAX)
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

    #[test]
    fn pace_compares_spending_with_the_share_of_the_window_that_passed() {
        // A five-hour window in its last quarter, so 75% of it has passed.
        let resets_at = NOW + 75 * 60_000;
        let duration = Some(FIVE_HOUR_MINS);
        assert_eq!(pace(Some(75.0), Some(resets_at), duration, NOW), Pace::OnPace);
        assert_eq!(pace(Some(70.0), Some(resets_at), duration, NOW), Pace::OnPace, "within five points is on pace");
        assert_eq!(pace(Some(80.0), Some(resets_at), duration, NOW), Pace::OnPace, "five points ahead is still on pace");
        assert_eq!(pace(Some(90.0), Some(resets_at), duration, NOW), Pace::Ahead { points: 15.0 });
        assert_eq!(pace(Some(60.0), Some(resets_at), duration, NOW), Pace::Behind { points: 15.0 });
    }

    #[test]
    fn a_window_without_a_pace_to_compare_has_none() {
        let resets_at = NOW + 75 * 60_000;
        assert_eq!(pace(None, Some(resets_at), Some(FIVE_HOUR_MINS), NOW), Pace::Unknown, "no reading");
        assert_eq!(pace(Some(50.0), None, Some(FIVE_HOUR_MINS), NOW), Pace::Unknown, "no reset time");
        assert_eq!(pace(Some(50.0), Some(resets_at), None, NOW), Pace::Unknown, "no window length");
        assert_eq!(pace(Some(50.0), Some(NOW), Some(FIVE_HOUR_MINS), NOW), Pace::Unknown, "the window has reset");
        // A window longer than the one the reading describes starts in the future: its share has not begun.
        let stale_reset = NOW + 10 * 60 * 60_000;
        assert_eq!(pace(Some(50.0), Some(stale_reset), Some(FIVE_HOUR_MINS), NOW), Pace::Unknown, "a reading from before this window");
    }

    #[tokio::test]
    async fn stored_windows_are_reported_with_their_pace() {
        let (host, _data) = host();
        let resets_at = NOW + 75 * 60_000;
        host.db.save_usage_window("claude", "five_hour", "5-hour", Some(90.0), Some(resets_at), Some(FIVE_HOUR_MINS));
        host.db.save_usage_window("claude", "seven_day", "7-day", Some(20.0), Some(NOW + 5 * 24 * 60 * 60_000), Some(WEEK_MINS));
        let windows = windows_at(&host, NOW);
        assert_eq!(windows.len(), 2);
        let five = &windows[0];
        assert_eq!((five.harness, five.id.as_str(), five.label.as_str()), (Harness::Claude, "five_hour", "5-hour"));
        assert_eq!(five.used_pct, Some(90.0));
        assert_eq!(five.resets_at, Some(resets_at), "reset times are milliseconds, like every other time on the wire");
        assert_eq!(five.pace, Pace::Ahead { points: 15.0 });
        assert!(matches!(windows[1].pace, Pace::Behind { .. }), "{:?}", windows[1].pace);
    }

    #[tokio::test]
    async fn spend_sums_tokens_and_cost_per_day_and_harness() {
        let (host, _data) = host();
        host.db.add_usage_sample("t1", "claude", Some("opus"), crate::store::db::Tokens { input: 100, output: 10, cached: 5 }, Some(0.25));
        host.db.add_usage_sample("t1", "claude", Some("opus"), crate::store::db::Tokens { input: 50, output: 5, cached: 0 }, Some(0.25));
        host.db.add_usage_sample("t1", "codex", None, crate::store::db::Tokens { input: 7, output: 3, cached: 2 }, None);
        let spend = spend(&host, 1);
        assert_eq!(spend.len(), 2, "one row per harness: {spend:?}");
        let claude = spend.iter().find(|day| day.harness == Harness::Claude).expect("claude");
        assert_eq!((claude.input_tokens, claude.output_tokens, claude.cached_tokens), (150, 15, 5));
        assert_eq!(claude.cost_usd, Some(0.5));
        let codex = spend.iter().find(|day| day.harness == Harness::Codex).expect("codex");
        assert_eq!((codex.input_tokens, codex.output_tokens), (7, 3));
        assert_eq!(codex.cost_usd, None, "an unreadable cost stays unknown");
        assert_eq!(claude.day, codex.day);
    }

    #[tokio::test]
    async fn a_harness_is_asked_again_only_after_its_own_interval() {
        let (host, _data) = host();
        let now = now_ms();
        // Nothing stored and nothing tried: every harness with a reader is due.
        let due = stale(&host, now);
        assert!(due.contains(&Harness::Codex), "{due:?}");
        assert!(!due.contains(&Harness::OpenCode), "no reader of its own");
        // A fresh reading, and a fresh try, keep it out.
        host.db.save_usage_window("codex", "five_hour", "5-hour", Some(10.0), Some(now + 60_000), Some(FIVE_HOUR_MINS));
        host.db.set_setting("usage", "codex", &json!(now));
        assert!(!stale(&host, now + 4 * 60_000).contains(&Harness::Codex), "a reading four minutes old is good enough");
        assert!(stale(&host, now + 6 * 60_000).contains(&Harness::Codex), "a reading six minutes old is not");
    }

    #[tokio::test]
    async fn claude_is_read_again_within_a_couple_of_minutes() {
        // Its reading is the sessions' own reports on disk, so a session started after the last try still shows soon.
        let (host, _data) = host();
        let now = now_ms();
        host.db.set_setting("usage", "claude", &json!(now));
        assert!(!stale(&host, now + 30_000).contains(&Harness::Claude));
        assert!(stale(&host, now + 2 * 60_000).contains(&Harness::Claude));
    }

    #[tokio::test]
    async fn a_method_this_area_does_not_have_is_unsupported() {
        let (host, _data) = host();
        assert_eq!(call(&host, "usage.forecast", json!({})).await.unwrap_err().code, ErrorCode::Unsupported);
    }

    #[tokio::test]
    async fn spend_needs_a_day_to_look_back() {
        let (host, _data) = host();
        assert_eq!(call(&host, "usage.spend", json!({ "days": 0 })).await.unwrap_err().code, ErrorCode::BadRequest);
        assert!(call(&host, "usage.spend", json!({ "days": 30 })).await.unwrap().is_array());
    }
}
