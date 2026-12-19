/// The role a prompt asks for by its own words, or `None` when nothing in it says so. A follow-up such as
/// "what else?" carries no signal, so it never moves a session off its role.
pub(super) fn signal(prompt: &str) -> Option<&'static str> {
    let lower = prompt.to_lowercase();
    let words = lower.split(|c: char| !c.is_alphanumeric()).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    let text = format!(" {words} ");
    for (role, signals) in [
        ("Think", &["brainstorm", "brainstorming", "get creative", "explore ideas", "what if", "first principles",
            "should we", "should i", "advise", "pros and cons", "debug", "diagnose", "root cause", "intermittent", "fails",
            "crash", "architect", "architecture", "trade offs", "design a system", "migration plan", "research",
            "investigate", "look up"][..]),
        ("Review", &["review", "audit", "second opinion"]),
        ("Quick", &["typo", "spelling", "rename a variable"]),
        ("Build", &["implement", "implement it", "build it", "go ahead", "let s do it", "apply the plan", "write the code",
            "redesign", "polish", "visual hierarchy", "mockup"]),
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

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: i64 = 10 * WEEK;
    #[test]
    fn intent() {
        assert_eq!(signal("Get creative and brainstorm a plan"), Some("Think"));
        assert_eq!(signal("Review the patch"), Some("Review"));
        assert_eq!(signal("Fix a typo"), Some("Quick"));
        assert_eq!(signal("Add a settings page"), None);
        // A short follow-up carries no signal, so it keeps the session's role.
        assert_eq!(signal("What else?"), None);
        assert_eq!(signal("Great, let's do it"), Some("Build"));
        assert_eq!(signal("Implement the agreed plan"), Some("Build"));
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
}
