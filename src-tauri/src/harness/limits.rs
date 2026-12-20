//! Usage limits shared by harnesses, saved as one reading per group of models, plus shared log/time helpers.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use crate::protocol::Pace;
use crate::store::UsageLimits;

/// One group of models that share limits, by the name the provider gives it.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Pool {
    pub name: String,
    pub usage: UsageLimits,
}

const HEAD_BYTES: u64 = 128 * 1024;
const TAIL_BYTES: u64 = 768 * 1024;

/// Read the head and tail chunks of a potentially large log file.
pub(crate) fn read_chunks(path: &Path) -> std::io::Result<(String, String, bool, i64, i64)> {
    let mut f = File::open(path)?;
    let meta = f.metadata()?;
    let len = meta.len();
    let modified = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs() as i64);
    let created = meta.created().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(modified, |d| d.as_secs() as i64);
    if len <= HEAD_BYTES + TAIL_BYTES {
        let mut buf = Vec::with_capacity(len as usize);
        f.read_to_end(&mut buf)?;
        let s = String::from_utf8_lossy(&buf).into_owned();
        return Ok((s, String::new(), true, created, modified));
    }
    let mut head = vec![0u8; HEAD_BYTES as usize];
    f.read_exact(&mut head)?;
    f.seek(SeekFrom::Start(len - TAIL_BYTES))?;
    let mut tail = vec![0u8; TAIL_BYTES as usize];
    f.read_exact(&mut tail)?;
    // Both chunks start/end mid-line: drop the partial leading line of the tail; head's last line fails to parse and is skipped.
    let tail = String::from_utf8_lossy(&tail).into_owned();
    let tail = tail.split_once('\n').map_or(String::new(), |(_, rest)| rest.to_string());
    Ok((String::from_utf8_lossy(&head).into_owned(), tail, false, created, modified))
}

/// Parse `2026-10-05T14:10:53.395Z` to unix seconds.
pub fn parse_rfc3339(s: &str) -> Option<i64> {
    time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339).ok().map(|d| d.unix_timestamp())
}

/// Spending within this many percentage points of the window's elapsed share counts as on pace.
pub const PACE_DEADBAND: f32 = 5.0;

/// Maximum age of a stored usage reading considered fresh enough for pace notices and model summaries.
pub const PACE_FRESH_MAX_AGE_MS: i64 = 60 * 60 * 1000;

/// Minimum share used before an early pace warning fires, avoiding noise in the first minutes of a window.
const PACE_EARLY_MIN_USED_PCT: f32 = 20.0;
/// Percentage points ahead of elapsed window time that triggers the early pace warning.
const PACE_EARLY_AHEAD_POINTS: f32 = 10.0;
/// Percentage points ahead that triggers one escalated reminder if pacing keeps accelerating.
const PACE_ESCALATE_AHEAD_POINTS: f32 = 25.0;
/// High-utilization threshold paired with a smaller ahead margin for an escalated reminder.
const PACE_ESCALATE_HIGH_USED_PCT: f32 = 70.0;
const PACE_ESCALATE_HIGH_AHEAD_POINTS: f32 = 15.0;

/// Elapsed share and classified pace for a single active usage window.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PaceReading {
    pub elapsed_pct: f32,
    pub pace: Pace,
}

/// Spending against the share of the window that has passed. Returns `None` when any input is missing,
/// the window has reset, or the reading belongs to another window.
pub fn compute_pace(used_pct: Option<f32>, resets_at: Option<i64>, duration_mins: Option<u32>, now: i64) -> Option<PaceReading> {
    let (Some(used), Some(resets_at), Some(duration_mins)) = (used_pct, resets_at, duration_mins) else {
        return None;
    };
    let length = i64::from(duration_mins) * 60_000;
    let starts_at = resets_at - length;
    if length <= 0 || now >= resets_at || now < starts_at {
        return None;
    }
    let elapsed_pct = ((now - starts_at) as f32 / length as f32 * 100.0).clamp(0.0, 100.0);
    let points = used - elapsed_pct;
    let pace = if points.abs() <= PACE_DEADBAND {
        Pace::OnPace
    } else if points > 0.0 {
        Pace::Ahead { points }
    } else {
        Pace::Behind { points: -points }
    };
    Some(PaceReading { elapsed_pct, pace })
}

/// Compact human-readable countdown to a window reset (e.g. `45m`, `3h 54m`, `2d 4h`).
pub fn format_reset_in(resets_at: Option<i64>, now: i64) -> Option<String> {
    let end = resets_at?;
    if end <= now {
        return None;
    }
    let minutes = ((end - now) / 60_000).max(1);
    if minutes < 60 {
        Some(format!("{minutes}m"))
    } else if minutes < 48 * 60 {
        let hours = minutes / 60;
        let rem = minutes % 60;
        if rem == 0 { Some(format!("{hours}h")) } else { Some(format!("{hours}h {rem}m")) }
    } else {
        let days = minutes / 1440;
        let rem_hours = (minutes % 1440) / 60;
        if rem_hours == 0 { Some(format!("{days}d")) } else { Some(format!("{days}d {rem_hours}h")) }
    }
}

/// Compact summary of one usage window for prompts and `list_models`.
pub fn format_window_summary(label: &str, used_pct: f32, resets_at: Option<i64>, duration_mins: Option<u32>, now: i64) -> String {
    let used = used_pct.round().clamp(0.0, 100.0) as u32;
    let mut parts = Vec::new();
    if let Some(reading) = compute_pace(Some(used_pct), resets_at, duration_mins, now) {
        let elapsed = reading.elapsed_pct.round().clamp(0.0, 100.0) as u32;
        match reading.pace {
            Pace::Ahead { points } => parts.push(format!("{elapsed}% elapsed, +{:.0} pts ahead", points.round())),
            Pace::Behind { points } => parts.push(format!("{elapsed}% elapsed, {:.0} pts behind", points.round())),
            Pace::OnPace => parts.push(format!("{elapsed}% elapsed, on pace")),
            Pace::Unknown => {}
        }
    }
    if let Some(until) = format_reset_in(resets_at, now) {
        parts.push(format!("resets in {until}"));
    }
    if parts.is_empty() {
        format!("{label}: {used}% used")
    } else {
        format!("{label}: {used}% used ({})", parts.join(", "))
    }
}

/// Snapshot of one active usage window fed into [`PaceTracker`].
#[derive(Clone, Debug, PartialEq)]
pub struct PaceWindowInput {
    pub id: String,
    pub label: String,
    pub used_pct: f32,
    pub resets_at: Option<i64>,
    pub duration_mins: Option<u32>,
    pub checked_at: i64,
}

/// Whether two `resets_at` timestamps (ms) belong to different quota windows.
fn reset_window_changed(prev: i64, next: i64) -> bool {
    (next - prev).abs() >= RESET_WINDOW_TOLERANCE_MS
}

/// Summary of another permitted subagent harness's usage/pace, included in pace notices so the agent
/// can decide whether to offload subtasks across harnesses.
#[derive(Clone, Debug, PartialEq)]
pub struct PeerHarnessUsage {
    pub harness_key: String,
    pub harness_name: String,
    pub summary: String,
    pub has_headroom: bool,
    pub known_usage: bool,
}

/// Proactive pace notice emitted before a session nears the 90% wall so the agent has time to conserve quota.
#[derive(Clone, Debug, PartialEq)]
pub struct PaceNudge {
    pub window_label: String,
    pub percent_used: u32,
    pub ahead_points: u32,
    pub escalated: bool,
    pub notice: String,
    pub message: String,
    commit: Vec<(String, i64, PaceAlertLevel)>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
enum PaceAlertLevel {
    #[default]
    None,
    Early,
    Escalated,
}

#[derive(Clone, Debug)]
struct PaceWindowState {
    resets_at: i64,
    level: PaceAlertLevel,
}

/// Tracks per-window spending pace so m4code can warn a session early when usage starts outpacing the clock,
/// escalate at most once per window if pacing deteriorates further, and re-arm on window reset.
#[derive(Clone, Debug, Default)]
pub struct PaceTracker {
    windows: HashMap<String, PaceWindowState>,
}

impl PaceTracker {
    /// Inspect fresh usage windows for the current session's harness/model and build a pace notice if any window
    /// crosses into an unnotified pace tier (`Early` or `Escalated`) below the 90% runway threshold.
    /// Does not consume the alert tier until [`Self::commit`] is called after delivery succeeds.
    pub fn evaluate(
        &mut self,
        current_harness_name: &str,
        current_windows: &[PaceWindowInput],
        peer_targets: &[PeerHarnessUsage],
        auto_effort: bool,
        now: i64,
    ) -> Option<PaceNudge> {
        let mut fresh: Vec<(&PaceWindowInput, i64, PaceReading, PaceAlertLevel)> = Vec::new();
        for window in current_windows {
            if window.resets_at.is_some_and(|r| r <= now) {
                self.windows.remove(&window.id);
                continue;
            }
            if now.saturating_sub(window.checked_at) >= PACE_FRESH_MAX_AGE_MS {
                continue;
            }
            let Some(reading) = compute_pace(Some(window.used_pct), window.resets_at, window.duration_mins, now) else {
                continue;
            };
            // `compute_pace` requires an active `resets_at > now`.
            let Some(resets_at) = window.resets_at else {
                continue;
            };
            let target = Self::classify(window.used_pct, reading.pace);
            let prev_level = match self.windows.get(&window.id) {
                Some(state) if !reset_window_changed(state.resets_at, resets_at) => state.level,
                _ => {
                    self.windows.remove(&window.id);
                    PaceAlertLevel::None
                }
            };
            if target > prev_level {
                fresh.push((window, resets_at, reading, target));
            }
        }

        // Pick the highest-severity window (and largest ahead margin on ties).
        let &(trigger_window, _, trigger_reading, trigger_level) = fresh.iter().max_by(|a, b| {
            let ahead = |r: PaceReading| match r.pace {
                Pace::Ahead { points } => points,
                _ => 0.0,
            };
            a.3.cmp(&b.3).then_with(|| ahead(a.2).total_cmp(&ahead(b.2)))
        })?;

        // Commit list advances every currently-triggered window in this snapshot together once delivery succeeds,
        // so sibling windows (e.g. 5h + 7d both ahead) don't fire back-to-back notices on consecutive ticks.
        let commit: Vec<(String, i64, PaceAlertLevel)> = fresh
            .iter()
            .map(|(window, resets_at, _, level)| (window.id.clone(), *resets_at, *level))
            .collect();

        let ahead_points = match trigger_reading.pace {
            Pace::Ahead { points } => points.round().max(1.0) as u32,
            _ => 0,
        };
        let percent_used = trigger_window.used_pct.round().clamp(0.0, 99.0) as u32;
        let escalated = trigger_level == PaceAlertLevel::Escalated;

        let notice = if escalated {
            format!(
                "Usage pacing is running high (+{ahead_points} pts on {}, {percent_used}% used) — reminded the agent.",
                trigger_window.label
            )
        } else {
            format!(
                "Usage pacing is ahead (+{ahead_points} pts on {}, {percent_used}% used) — told the agent.",
                trigger_window.label
            )
        };

        let current_summary = current_windows
            .iter()
            .filter(|w| w.resets_at.is_none_or(|r| r > now) && now.saturating_sub(w.checked_at) < PACE_FRESH_MAX_AGE_MS)
            .map(|w| format_window_summary(&w.label, w.used_pct, w.resets_at, w.duration_mins, now))
            .collect::<Vec<_>>()
            .join("; ");

        let mut message = format!(
            "[m4code usage notice] Your {current_harness_name} subscription is spending ahead of pace — {current_summary}."
        );

        let any_headroom = peer_targets.iter().any(|p| p.has_headroom);
        if !peer_targets.is_empty() {
            let mut peers: Vec<&PeerHarnessUsage> = peer_targets.iter().collect();
            peers.sort_by_key(|p| (!p.has_headroom, !p.known_usage));
            let lines = peers
                .into_iter()
                .map(|p| {
                    let tag = if p.has_headroom && p.known_usage {
                        "headroom"
                    } else if p.has_headroom {
                        "available"
                    } else if p.known_usage {
                        "low/ahead"
                    } else {
                        "usage unknown"
                    };
                    format!("- {} (`{}`) [{tag}]: {}", p.harness_name, p.harness_key, p.summary)
                })
                .collect::<Vec<_>>()
                .join("\n");
            message.push_str("\n\nOther permitted subagent harnesses:\n");
            message.push_str(&lines);
        }

        message.push_str(
            "\n\nKeep completing the user's task thoroughly — do not stop early, skip verification, or switch this session's model on your own. To stretch remaining quota and improve pacing:\n\
             - Prefer targeted LSP/symbol lookups, scout_context, and focused reads over broad file dumps or repeated retries."
        );
        if auto_effort {
            message.push_str("\n- Call `suggest_effort(light)` for routine follow-up steps.");
        }
        if any_headroom {
            message.push_str(
                "\n- Consider offloading self-contained research, implementation, or verification subtasks via `spawn_subagent` (or `scout_context` / `offload_fix`) to a permitted harness marked [headroom] or [available] above. Call `list_models` to see available models and live pace."
            );
        }

        Some(PaceNudge {
            window_label: trigger_window.label.clone(),
            percent_used,
            ahead_points,
            escalated,
            notice,
            message,
            commit,
        })
    }

    /// Record that `nudge` was actually delivered so the same pace tier will not fire again in this window.
    pub fn commit(&mut self, nudge: &PaceNudge) {
        for (id, resets_at, level) in &nudge.commit {
            let entry = self.windows.entry(id.clone()).or_insert(PaceWindowState {
                resets_at: *resets_at,
                level: PaceAlertLevel::None,
            });
            if reset_window_changed(entry.resets_at, *resets_at) {
                entry.resets_at = *resets_at;
                entry.level = *level;
            } else if *level > entry.level {
                entry.level = *level;
            }
        }
    }

    /// Convenience helper for tests and callers that evaluate and commit in one step.
    #[cfg(test)]
    pub fn observe(
        &mut self,
        current_harness_name: &str,
        current_windows: &[PaceWindowInput],
        peer_targets: &[PeerHarnessUsage],
        auto_effort: bool,
        now: i64,
    ) -> Option<PaceNudge> {
        let nudge = self.evaluate(current_harness_name, current_windows, peer_targets, auto_effort, now)?;
        self.commit(&nudge);
        Some(nudge)
    }

    fn classify(used_pct: f32, pace: Pace) -> PaceAlertLevel {
        if used_pct >= NUDGE_THRESHOLD * 100.0 {
            return PaceAlertLevel::None;
        }
        let Pace::Ahead { points } = pace else {
            return PaceAlertLevel::None;
        };
        if points >= PACE_ESCALATE_AHEAD_POINTS
            || (used_pct >= PACE_ESCALATE_HIGH_USED_PCT && points >= PACE_ESCALATE_HIGH_AHEAD_POINTS)
        {
            PaceAlertLevel::Escalated
        } else if used_pct >= PACE_EARLY_MIN_USED_PCT && points >= PACE_EARLY_AHEAD_POINTS {
            PaceAlertLevel::Early
        } else {
            PaceAlertLevel::None
        }
    }
}

/// Utilization threshold (90%) at which m4code nudges a working model about its remaining token runway.
pub const NUDGE_THRESHOLD: f32 = 0.90;

/// Drift tolerance when comparing `resets_at` timestamps for the same quota window.
/// Providers like Codex compute `resets_at` from remaining seconds, so consecutive readings
/// in the same 5-hour or 7-day window can jitter by ±1s (or a few seconds across sources).
/// In milliseconds, like the stored `resets_at` and the `now` the session passes in.
const RESET_WINDOW_TOLERANCE_MS: i64 = 5 * 60 * 1000;

/// One-time runway warning emitted when a working model approaches its usage limit.
#[derive(Clone, Debug, PartialEq)]
pub struct UsageNudge {
    pub window_label: &'static str,
    pub percent_used: u32,
    pub remaining_range: Option<(u64, u64)>,
    pub message: String,
}

#[derive(Clone, Debug, Default)]
struct WindowSample {
    resets_at: Option<i64>,
    start_util: f32,
    start_tokens: u64,
    nudged: bool,
}

/// Tracks per-window utilization and cumulative token burn so m4code can estimate remaining token runway
/// and nudge the model once per window before auto-handoff cuts in.
#[derive(Clone, Debug, Default)]
pub struct RunwayTracker {
    five_hour: Option<WindowSample>,
    seven_day: Option<WindowSample>,
}

impl RunwayTracker {
    /// Observe the latest limits for a session with `cumulative_tokens`. Returns a one-shot nudge when a window
    /// crosses `NUDGE_THRESHOLD` (90%–99%) while the model is working.
    pub fn observe(
        &mut self,
        usage: &UsageLimits,
        cumulative_tokens: u64,
        auto_handoff: bool,
        now: i64,
    ) -> Option<UsageNudge> {
        if let Some(limit) = usage.five_hour.as_ref()
            && let Some(nudge) = Self::observe_window(&mut self.five_hour, "5-hour", limit, cumulative_tokens, auto_handoff, now)
        {
            return Some(nudge);
        }
        if let Some(limit) = usage.seven_day.as_ref()
            && let Some(nudge) = Self::observe_window(&mut self.seven_day, "7-day", limit, cumulative_tokens, auto_handoff, now)
        {
            return Some(nudge);
        }
        None
    }

    fn slot_for<'a>(slot: &'a mut Option<WindowSample>, limit: &crate::store::RateLimit, tokens: u64) -> &'a mut WindowSample {
        let util = limit.utilization.unwrap_or(0.0);
        let reset_changed = slot.as_ref().is_some_and(|s| match (s.resets_at, limit.resets_at) {
            (Some(prev), Some(next)) => reset_window_changed(prev, next),
            _ => util + 0.10 < s.start_util,
        });
        if slot.is_none() || reset_changed {
            *slot = Some(WindowSample { resets_at: limit.resets_at, start_util: util, start_tokens: tokens, nudged: false });
        } else if let Some(sample) = slot.as_mut()
            && sample.resets_at.is_none()
            && limit.resets_at.is_some()
        {
            sample.resets_at = limit.resets_at;
        }
        slot.as_mut().unwrap()
    }

    fn observe_window(
        slot: &mut Option<WindowSample>,
        label: &'static str,
        limit: &crate::store::RateLimit,
        cumulative_tokens: u64,
        auto_handoff: bool,
        now: i64,
    ) -> Option<UsageNudge> {
        if limit.resets_at.is_some_and(|r| r <= now) {
            *slot = None;
            return None;
        }
        let util = limit.utilization?;
        let sample = Self::slot_for(slot, limit, cumulative_tokens);
        if util < NUDGE_THRESHOLD || util >= 1.0 || sample.nudged {
            return None;
        }
        sample.nudged = true;
        let percent_used = (util * 100.0).round().clamp(90.0, 99.0) as u32;
        let remaining_range = estimate_remaining_range(util, sample.start_util, cumulative_tokens.saturating_sub(sample.start_tokens), cumulative_tokens);
        let rate_clause = match remaining_range {
            Some((lo, hi)) => format!("; at your current rate you will hit the limit in roughly {}–{} tokens", format_token_count(lo), format_token_count(hi)),
            None => String::new(),
        };
        let handoff_clause = if auto_handoff {
            " Auto-handoff will happen then, so wrap up your current step cleanly without leaving anything half-finished—you don't need to interrupt or switch models yourself."
        } else {
            " Wrap up your current step cleanly so nothing is left half-finished before the cutoff."
        };
        let message = format!(
            "[m4code usage notice] You are approaching your {label} usage limit ({percent_used}% used{rate_clause}).{handoff_clause}"
        );
        Some(UsageNudge { window_label: label, percent_used, remaining_range, message })
    }
}

fn estimate_remaining_range(util: f32, start_util: f32, delta_tokens: u64, total_tokens: u64) -> Option<(u64, u64)> {
    let remaining_util = (1.0 - util).max(0.005) as f64;
    let delta_util = (util - start_util) as f64;
    let est = if delta_util >= 0.01 && delta_tokens >= 1_000 {
        (remaining_util / delta_util) * delta_tokens as f64
    } else if total_tokens >= 10_000 && util > 0.05 {
        (remaining_util / util as f64) * total_tokens as f64
    } else {
        return None;
    };
    let lo = round_tokens((est * 0.8) as u64);
    let hi = round_tokens((est * 1.2) as u64).max(lo + 10_000);
    Some((lo, hi))
}

fn round_tokens(n: u64) -> u64 {
    if n >= 1_000_000 {
        ((n + 50_000) / 100_000) * 100_000
    } else if n >= 100_000 {
        ((n + 25_000) / 50_000) * 50_000
    } else if n >= 10_000 {
        ((n + 5_000) / 10_000) * 10_000
    } else {
        ((n + 500) / 1_000).max(1) * 1_000
    }
}

fn format_token_count(n: u64) -> String {
    if n >= 1_000_000 {
        let m = n as f64 / 1_000_000.0;
        if (m.fract() - 0.0).abs() < 0.05 { format!("{:.0}M", m) } else { format!("{:.1}M", m) }
    } else {
        format!("{}k", n / 1_000)
    }
}

/// The provider's own words, when an error or a short standalone reply says the usage or rate limit was hit, with the
/// wrapper the agent put around them taken off ("Internal error: ", a warning sign). Claude Code reports the same
/// limit as "You've hit your usage limit", "You've hit your 5-hour limit" or "Claude AI usage limit reached",
/// Antigravity as "Individual quota reached", sometimes as an error and sometimes as the turn's only answer, and
/// OpenCode as a provider's HTTP 429 failure.
pub fn usage_limit_message(text: &str) -> Option<String> {
    let mut message = text.trim();
    loop {
        let before = message;
        message = message.trim_start_matches(|c: char| !c.is_alphanumeric()).trim_start();
        // Codex wraps the limit in the task that hit it when `/compact` runs out.
        for prefix in ["internal error:", "api error:", "error running remote compact task:", "error:"] {
            if message.len() >= prefix.len()
                && message.is_char_boundary(prefix.len())
                && message[..prefix.len()].eq_ignore_ascii_case(prefix)
            {
                message = &message[prefix.len()..];
            }
        }
        if message == before {
            break;
        }
    }
    if message.is_empty() || message.len() > 320 {
        return None;
    }
    let lower = message.to_lowercase().replace('\u{2019}', "'");
    let rate_limited_429 = lower.starts_with("429 ")
        && ["rate_limit", "rate limit", "quota", "usage limit", "too many requests"].iter().any(|part| lower.contains(part));
    let provider_limit_body = lower.starts_with("provider request failed with http ")
        && ["usage limit", "usagelimit", "quota", "rate limit", "rate_limit"].iter().any(|part| lower.contains(part));
    let limited = (lower.starts_with("you've hit your") && lower.contains("limit"))
        || (lower.starts_with("you've reached your") && lower.contains("limit"))
        || lower.starts_with("usage limit reached")
        || (lower.starts_with("5-hour ")
            && lower.contains("usage limit")
            && ["reached", "exhausted", "exceeded"].iter().any(|part| lower.contains(part)))
        || lower.starts_with("claude ai usage limit reached")
        || lower.starts_with("individual quota reached")
        || lower.starts_with("quota reached")
        || lower.starts_with("quota limit reached")
        || lower.starts_with("quota exhausted")
        || lower.starts_with("quota exceeded")
        || lower.starts_with("rate limit exceeded")
        || lower.starts_with("rate_limit_error")
        || lower.starts_with("429 too many requests")
        || lower == "429"
        || lower.starts_with("request rejected (429)")
        || lower.starts_with("http 429")
        || lower.starts_with("provider request failed with http 429")
        || provider_limit_body
        || rate_limited_429;
    limited.then(|| message.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc3339() {
        assert_eq!(parse_rfc3339("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_rfc3339("2026-10-05T14:10:53.395Z"), Some(1791209453));
        assert_eq!(parse_rfc3339("nope"), None);
    }

    #[test]
    fn runway_tracker_estimates_remaining_tokens_and_nudges_once_per_window() {
        use crate::store::RateLimit;
        let mut tracker = RunwayTracker::default();
        let at = |util, reset| UsageLimits {
            five_hour: Some(RateLimit { utilization: Some(util), resets_at: Some(reset), seen_at: 100 }),
            seven_day: None,
        };
        // Baseline at 80% with 100k tokens burned so far: below threshold.
        let hour = 3_600_000;
        assert!(tracker.observe(&at(0.80, 5 * hour), 100_000, true, hour).is_none());
        // Jump to 92% after burning 360k more tokens (12% = 360k -> 8% left ≈ 240k -> 200k–300k).
        let nudge = tracker.observe(&at(0.92, 5 * hour), 460_000, true, 2 * hour).expect("should nudge at 92%");
        assert_eq!(nudge.window_label, "5-hour");
        assert_eq!(nudge.percent_used, 92);
        assert_eq!(nudge.remaining_range, Some((200_000, 300_000)));
        assert!(nudge.message.contains("200k–300k tokens"), "{}", nudge.message);
        assert!(nudge.message.contains("Auto-handoff will happen"), "{}", nudge.message);
        // Same window does not nudge again.
        assert!(tracker.observe(&at(0.95, 5 * hour), 550_000, true, 3 * hour).is_none());
        // New reset window re-arms the tracker.
        assert!(tracker.observe(&at(0.91, 10 * hour), 600_000, false, 6 * hour).is_some());
    }

    #[test]
    fn runway_tracker_ignores_resets_at_jitter_within_same_window() {
        use crate::store::RateLimit;
        let mut tracker = RunwayTracker::default();
        let at = |util, reset| UsageLimits {
            five_hour: Some(RateLimit { utilization: Some(util), resets_at: reset, seen_at: 100 }),
            seven_day: None,
        };
        // Milliseconds, as `usage_windows` stores them and `now_ms()` gives them.
        let reset = 1_795_743_798_000;
        let now = 1_795_000_000_000;
        assert!(tracker.observe(&at(0.89, Some(reset)), 100_000, true, now).is_none());
        assert!(tracker.observe(&at(0.90, Some(reset - 1_000)), 120_000, true, now + 60_000).is_some());
        // ±1s (and a few seconds') jitter or missing resets_at in the same window must not re-nudge.
        assert!(tracker.observe(&at(0.90, Some(reset)), 130_000, true, now + 120_000).is_none());
        assert!(tracker.observe(&at(0.91, Some(reset - 1_000)), 140_000, true, now + 180_000).is_none());
        assert!(tracker.observe(&at(0.92, None), 150_000, true, now + 240_000).is_none());
        assert!(tracker.observe(&at(0.92, Some(reset + 4_000)), 160_000, true, now + 300_000).is_none());
        // A genuinely new window (a week later) re-arms it.
        assert!(tracker.observe(&at(0.91, Some(reset + 7 * 86_400_000)), 170_000, true, reset + 1).is_some());
    }

    #[test]
    fn detects_common_usage_limit_error_messages() {
        let limit = |text: &str| usage_limit_message(text);
        assert_eq!(limit("You’ve hit your usage limit. Upgrade to Pro.").as_deref(), Some("You’ve hit your usage limit. Upgrade to Pro."));
        assert!(limit("You've hit your usage limit.").is_some());
        assert!(limit("rate_limit_error: 429").is_some());
        // What Claude Code and Antigravity actually sent, wrapper and all.
        assert_eq!(
            limit("Internal error: You've hit your 5-hour limit · resets 7:10pm (Europe/Bucharest)").as_deref(),
            Some("You've hit your 5-hour limit · resets 7:10pm (Europe/Bucharest)"),
        );
        assert!(limit("You've hit your 5-hour limit · resets 7:10pm (Europe/Bucharest)").is_some());
        assert_eq!(
            limit("⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 56m9s.").as_deref(),
            Some("Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 56m9s."),
        );
        assert!(limit("Claude AI usage limit reached|1794999616").is_some());
        // Antigravity's rolling window and OpenCode's provider failures.
        assert!(limit("5-hour usage limit reached").is_some());
        assert!(limit("5-hour third-party usage limit reached").is_some());
        assert!(limit("Quota limit reached").is_some());
        assert_eq!(
            limit("Internal error: Provider request failed with HTTP 429: {\"error\":{\"code\":\"GoUsageLimitError\"}}").as_deref(),
            Some("Provider request failed with HTTP 429: {\"error\":{\"code\":\"GoUsageLimitError\"}}"),
        );
        assert!(limit("Provider request failed with HTTP 429").is_some());
        assert_eq!(
            limit("Error running remote compact task: You’ve hit your usage limit. Try again at 7:25 PM.").as_deref(),
            Some("You’ve hit your usage limit. Try again at 7:25 PM."),
        );
        assert!(limit("429 {\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\",\"message\":\"slow down\"}}").is_some());
        assert!(limit("Build succeeded.").is_none());
        assert!(limit("429 tests passed.").is_none());
        assert!(limit("Internal error: connection reset").is_none());
        assert!(limit("Fixed the quota exceeded check and tests pass.").is_none());
        assert!(limit("All tests pass, including the usage limit reached case.").is_none());
        assert!(limit("To handle HTTP errors, retry when the API returns `rate limit exceeded` with backoff.").is_none());
    }

    #[test]
    fn pace_tracker_notifies_early_escalates_once_and_rearms_on_reset() {
        let mut tracker = PaceTracker::default();
        let min = 60_000_i64;
        let now = 1_000 * min;
        let resets_at = now + 240 * min; // 60m elapsed of 300m -> 20% elapsed
        let win = |used_pct, reset, checked_at| PaceWindowInput {
            id: "five_hour".into(),
            label: "5-hour".into(),
            used_pct,
            resets_at: Some(reset),
            duration_mins: Some(300),
            checked_at,
        };
        let peers = vec![
            PeerHarnessUsage {
                harness_key: "codex".into(),
                harness_name: "Codex".into(),
                summary: "5-hour: 10% used (20% elapsed, 10 pts behind, resets in 4h)".into(),
                has_headroom: true,
                known_usage: true,
            },
        ];

        // Early noise below 20% used does not fire even if >10 pts ahead.
        assert!(tracker.observe("Claude Code", &[win(18.0, now + 295 * min, now)], &peers, true, now).is_none());
        // Within +9 pts ahead does not fire.
        assert!(tracker.observe("Claude Code", &[win(29.0, resets_at, now)], &peers, true, now).is_none());
        // Stale reading (>1h old) does not fire.
        assert!(tracker.observe("Claude Code", &[win(40.0, resets_at, now - PACE_FRESH_MAX_AGE_MS)], &peers, true, now).is_none());

        // Crosses early threshold: 35% used vs 20% elapsed = +15 pts ahead.
        let early = tracker
            .observe("Claude Code", &[win(35.0, resets_at, now)], &peers, true, now)
            .expect("should fire early pace notice");
        assert!(!early.escalated);
        assert_eq!(early.percent_used, 35);
        assert_eq!(early.ahead_points, 15);
        assert!(early.notice.contains("Usage pacing is ahead (+15 pts on 5-hour, 35% used)"), "{}", early.notice);
        assert!(early.message.starts_with("[m4code usage notice]"), "{}", early.message);
        assert!(early.message.contains("Codex (`codex`) [headroom]:"), "{}", early.message);
        assert!(early.message.contains("suggest_effort(light)"), "{}", early.message);
        assert!(early.message.contains("spawn_subagent"), "{}", early.message);

        // Same tier does not spam again even with jitter on resets_at.
        assert!(tracker.observe("Claude Code", &[win(38.0, resets_at + 2_000, now)], &peers, true, now).is_none());

        // When every peer is low/ahead or unknown, delegation is NOT recommended.
        let tight_peers = vec![PeerHarnessUsage {
            harness_key: "codex".into(),
            harness_name: "Codex".into(),
            summary: "5-hour: 85% used (20% elapsed, +65 pts ahead, resets in 4h)".into(),
            has_headroom: false,
            known_usage: true,
        }];
        let escalated = tracker
            .observe("Claude Code", &[win(48.0, resets_at, now)], &tight_peers, false, now)
            .expect("should escalate at +28 pts ahead");
        assert!(escalated.escalated);
        assert!(escalated.notice.contains("Usage pacing is running high (+28 pts on 5-hour, 48% used)"), "{}", escalated.notice);
        assert!(escalated.message.contains("Codex (`codex`) [low/ahead]:"), "{}", escalated.message);
        assert!(!escalated.message.contains("spawn_subagent"), "{}", escalated.message);
        assert!(!escalated.message.contains("suggest_effort"), "{}", escalated.message);

        // Further ahead in same window does not repeat; >=90% is left to RunwayTracker.
        assert!(tracker.observe("Claude Code", &[win(65.0, resets_at, now)], &peers, true, now).is_none());
        assert!(tracker.observe("Claude Code", &[win(92.0, resets_at, now)], &peers, true, now).is_none());

        // New window resets and re-arms.
        let next_now = resets_at + 60 * min;
        let next_reset = resets_at + 300 * min;
        let rearmed = tracker
            .observe("Claude Code", &[win(35.0, next_reset, next_now)], &peers, false, next_now)
            .expect("new window should re-arm");
        assert!(!rearmed.escalated);
    }
}
