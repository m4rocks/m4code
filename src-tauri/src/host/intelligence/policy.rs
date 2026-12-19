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

#[cfg(test)]
mod tests {
    use super::*;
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
}
