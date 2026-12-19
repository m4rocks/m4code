pub(super) fn classify(prompt: &str) -> &'static str {
    signal(prompt).unwrap_or("Engineer")
}

/// The role a prompt asks for by its own words, or `None` when nothing in it says so. A follow-up such as
/// "what else?" carries no signal, so it never moves a session off its role.
pub(super) fn signal(prompt: &str) -> Option<&'static str> {
    let lower = prompt.to_lowercase();
    let words = lower.split(|c: char| !c.is_alphanumeric()).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    let text = format!(" {words} ");
    for (role, signals) in [
        ("Brainstormer", &["brainstorm", "brainstorming", "get creative", "explore ideas", "what if", "first principles"][..]),
        ("Advisor", &["should we", "should i", "advise", "pros and cons"]),
        ("Reviewer", &["review", "audit", "second opinion"]),
        ("Debugger", &["debug", "diagnose", "root cause", "intermittent", "fails", "crash"]),
        ("Architect", &["architect", "architecture", "trade offs", "design a system", "migration plan"]),
        ("Designer", &["redesign", "polish", "visual hierarchy", "mockup"]),
        ("Researcher", &["research", "investigate", "look up"]),
        ("Quick tasks", &["typo", "spelling", "rename a variable"]),
        ("Engineer", &["implement", "implement it", "build it", "go ahead", "let s do it", "apply the plan", "write the code"]),
    ] {
        if signals.iter().any(|s| text.contains(&format!(" {s} "))) { return Some(role); }
    }
    None
}

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
const WEEK: i64 = 7 * DAY;

/// Turns expected between `now` and `reset`, from past turns (ms) bucketed by hour of week,
/// or by hour of day until a week of history exists. Pass timestamps shifted to local time.
pub(super) fn demand(now: i64, reset: i64, history: &[i64]) -> f64 {
    let first = history.iter().copied().filter(|&t| t <= now).min();
    let Some(first) = first.filter(|_| reset > now) else { return 0.0 };
    let span = now - first;
    let period = if span >= WEEK { WEEK } else { DAY };
    let periods = (span as f64 / period as f64).max(1.0);
    let slot = |t: i64| (t.rem_euclid(period) / HOUR) as usize;
    let mut counts = vec![0.0; (period / HOUR) as usize];
    for &t in history.iter().filter(|&&t| t <= now) { counts[slot(t)] += 1.0; }
    let end = reset.min(now + 2 * WEEK);
    let (mut t, mut total) = (now, 0.0);
    while t < end {
        let next = ((t / HOUR + 1) * HOUR).min(end);
        total += counts[slot(t)] / periods * (next - t) as f64 / HOUR as f64;
        t = next;
    }
    total
}

/// Higher is better; `NEG_INFINITY` means the turn would dip into the reserve.
/// `remaining`, `reserve` and `cost` are percentages of one window; `demand` is expected turns.
pub(super) fn score(strategy: &str, rank: usize, remaining: f64, reserve: f64, cost: f64, demand: f64) -> f64 {
    if remaining - cost < reserve { return f64::NEG_INFINITY; }
    let surplus = remaining - reserve - demand * cost;
    let quality = (100.0 - 20.0 * rank as f64).max(0.0);
    let economy = (100.0 - cost * 10.0).clamp(0.0, 100.0);
    let weight = match strategy {
        "Efficient" => 0.25,
        "Max" => if surplus >= 0.0 { 0.95 } else { 0.6 },
        _ => (0.5 + surplus / 100.0).clamp(0.15, 0.9),
    };
    weight * quality + (1.0 - weight) * economy + surplus.min(0.0)
}

/// Compacts early enough that the summary itself fits, and by 400k at most
/// so large contexts don't grow slow and costly first. Never past the user's
/// auto-compact threshold, and never twice in a row.
pub(in crate::host) fn should_compact(used: u64, limit: u64, threshold_pct: u64, just_compacted: bool) -> bool {
    if just_compacted || limit == 0 { return false; }
    let ceiling = (limit.saturating_mul(threshold_pct.clamp(1, 100)) / 100).min(400_000);
    used >= ceiling - (ceiling / 5).max(20_000).min(ceiling / 2)
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: i64 = 10 * WEEK;
    #[test]
    fn intent() {
        assert_eq!(classify("Get creative and brainstorm a plan"), "Brainstormer");
        assert_eq!(classify("Review the patch"), "Reviewer");
        assert_eq!(classify("Fix a typo"), "Quick tasks");
        assert_eq!(classify("Get creative and brainstorm a plan to make m4code the best coding app"), "Brainstormer");
        // A short follow-up carries no signal, so it keeps the session's role.
        assert_eq!(signal("What else?"), None);
        assert_eq!(signal("Great, let's do it"), Some("Engineer"));
        assert_eq!(signal("Implement the agreed plan"), Some("Engineer"));
    }

    #[test]
    fn demand_follows_time_of_day() {
        let d0 = NOW - DAY;
        let history: Vec<i64> = (0..4).map(|i| d0 + 9 * HOUR + i * 10 * 60_000).collect();
        let now = d0 + DAY + 8 * HOUR;
        assert!((demand(now, now + 2 * HOUR, &history) - 4.0).abs() < 1e-9);
        assert!((demand(now, now + 90 * 60_000, &history) - 2.0).abs() < 1e-9);
        assert_eq!(demand(now, now + HOUR, &[]), 0.0);
        assert_eq!(demand(now, now - 1, &history), 0.0);
    }

    #[test]
    fn strategies_trade_quality_for_capacity() {
        assert!(score("Max", 0, 80.0, 10.0, 2.0, 10.0) > score("Max", 1, 80.0, 10.0, 1.0, 10.0));
        assert!(score("Efficient", 0, 80.0, 10.0, 2.0, 10.0) < score("Efficient", 1, 80.0, 10.0, 1.0, 10.0));
        assert!(score("Auto", 0, 90.0, 10.0, 2.0, 10.0) > score("Auto", 1, 90.0, 10.0, 1.0, 10.0));
        assert!(score("Auto", 0, 20.0, 10.0, 2.0, 10.0) < score("Auto", 1, 20.0, 10.0, 1.0, 10.0));
        assert_eq!(score("Max", 0, 11.0, 10.0, 2.0, 0.0), f64::NEG_INFINITY);
    }

    #[test]
    fn compaction_keeps_headroom_and_never_repeats() {
        assert!(should_compact(330_000, 1_000_000, 100, false));
        assert!(!should_compact(300_000, 1_000_000, 100, false));
        assert!(should_compact(170_000, 200_000, 100, false));
        assert!(!should_compact(330_000, 1_000_000, 100, true));
        // A lower configured threshold moves the trigger down with it.
        assert!(!should_compact(110_000, 200_000, 100, false));
        assert!(should_compact(110_000, 200_000, 50, false));
    }
}
