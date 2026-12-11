//! What an adapter lets m4code do with its agent.
//!
//! Every capability is decided by three facts: whether the harness can technically do it (`Possible`), whether its
//! maker's terms of service allow m4code to use it (`Terms`, with a URL and quoted sentence), and the test that
//! verifies it (`tested`). `declared()` is computed from those facts rather than written by hand, so an untested,
//! technically impossible, or terms-forbidden capability is always refused with a sentence the UI can show.

/// The 14 capability groups shared across every adapter (#175).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Group {
    Models,
    Modes,
    Effort,
    Mcp,
    Images,
    Steering,
    Compaction,
    Usage,
    Windowing,
    Rewind,
    Fork,
    Subagents,
    TextGeneration,
    Plans,
}

impl Group {
    pub const ALL: [Self; 14] = [
        Self::Models,
        Self::Modes,
        Self::Effort,
        Self::Mcp,
        Self::Images,
        Self::Steering,
        Self::Compaction,
        Self::Usage,
        Self::Windowing,
        Self::Rewind,
        Self::Fork,
        Self::Subagents,
        Self::TextGeneration,
        Self::Plans,
    ];

    pub const fn index(self) -> usize {
        match self {
            Self::Models => 0,
            Self::Modes => 1,
            Self::Effort => 2,
            Self::Mcp => 3,
            Self::Images => 4,
            Self::Steering => 5,
            Self::Compaction => 6,
            Self::Usage => 7,
            Self::Windowing => 8,
            Self::Rewind => 9,
            Self::Fork => 10,
            Self::Subagents => 11,
            Self::TextGeneration => 12,
            Self::Plans => 13,
        }
    }

    /// Stable wire identifier in `HarnessInfo.capabilities`.
    pub const fn id(self) -> &'static str {
        match self {
            Self::Models => "models",
            Self::Modes => "modes",
            Self::Effort => "effort",
            Self::Mcp => "mcp",
            Self::Images => "images",
            Self::Steering => "steering",
            Self::Compaction => "compaction",
            Self::Usage => "usage",
            Self::Windowing => "windowing",
            Self::Rewind => "rewind",
            Self::Fork => "fork",
            Self::Subagents => "subagents",
            Self::TextGeneration => "textGeneration",
            Self::Plans => "plans",
        }
    }

    /// Human-readable label shown in Settings → Harnesses.
    pub const fn label(self) -> &'static str {
        match self {
            Self::Models => "Models",
            Self::Modes => "Permission modes",
            Self::Effort => "Thinking effort",
            Self::Mcp => "MCP servers",
            Self::Images => "Image attachments",
            Self::Steering => "Mid-turn steering",
            Self::Compaction => "Compaction",
            Self::Usage => "Usage limits",
            Self::Windowing => "Context window meter",
            Self::Rewind => "Rewind messages",
            Self::Fork => "Fork conversations",
            Self::Subagents => "Subagents",
            Self::TextGeneration => "Background text generation",
            Self::Plans => "Plan updates",
        }
    }
}

/// Whether the harness can technically perform a capability.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Possible {
    Yes,
    /// Shown to the user as is, so it reads as a whole sentence.
    No(&'static str),
}

/// Whether the maker's terms of service allow m4code to use this capability.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Terms {
    Allowed {
        url: &'static str,
        sentence: &'static str,
    },
    Forbidden {
        url: &'static str,
        sentence: &'static str,
    },
    Unknown {
        url: &'static str,
    },
}

impl Terms {
    pub const fn url(self) -> &'static str {
        match self {
            Self::Allowed { url, .. } | Self::Forbidden { url, .. } | Self::Unknown { url } => url,
        }
    }
}

/// One row in an adapter's capability table.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Fact {
    pub possible: Possible,
    pub terms: Terms,
    /// Name of the unit or conformance test that verifies this capability.
    pub tested: Option<&'static str>,
}

const UNKNOWN_TERMS_REASON: &str =
    "The maker's terms of service have not been verified for this capability.";
const UNTESTED_REASON: &str = "This capability has not been verified by a test yet.";

impl Fact {
    pub const fn supported(terms: Terms, test: &'static str) -> Self {
        Self { possible: Possible::Yes, terms, tested: Some(test) }
    }

    pub const fn unsupported(reason: &'static str, terms: Terms) -> Self {
        Self { possible: Possible::No(reason), terms, tested: None }
    }

    /// Derived from `possible`, `terms`, and `tested` — never written by hand.
    pub const fn declared(self) -> Capability {
        match self.possible {
            Possible::No(reason) => Capability::Refused(reason),
            Possible::Yes => match self.terms {
                Terms::Forbidden { sentence, .. } => Capability::Refused(sentence),
                Terms::Unknown { .. } => Capability::Refused(UNKNOWN_TERMS_REASON),
                Terms::Allowed { .. } => match self.tested {
                    Some(_) => Capability::Allowed,
                    None => Capability::Refused(UNTESTED_REASON),
                },
            },
        }
    }

    /// Short status word shown in Settings → Harnesses.
    pub const fn status(self) -> &'static str {
        match self.possible {
            Possible::No(_) => "Unavailable",
            Possible::Yes => match self.terms {
                Terms::Forbidden { .. } => "Restricted by terms",
                Terms::Unknown { .. } => "Unverified terms",
                Terms::Allowed { .. } => match self.tested {
                    Some(_) => "Supported",
                    None => "Untested",
                },
            },
        }
    }

    /// Link shown in Settings when a capability is refused or unverified on terms grounds.
    pub const fn terms_url(self) -> Option<&'static str> {
        match self.possible {
            Possible::No(_) => None,
            Possible::Yes => match self.terms {
                Terms::Forbidden { url, .. } | Terms::Unknown { url } => Some(url),
                Terms::Allowed { .. } => None,
            },
        }
    }
}

/// Whether one action is allowed, and why not.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Capability {
    Allowed,
    /// Shown to the user as is, so it reads as a whole sentence.
    Refused(&'static str),
}

impl Capability {
    pub const fn allowed(self) -> bool {
        matches!(self, Self::Allowed)
    }

    pub const fn refusal(self) -> Option<&'static str> {
        match self {
            Self::Allowed => None,
            Self::Refused(reason) => Some(reason),
        }
    }
}

/// Who may move a conversation onto, or off, a harness.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Handoff {
    /// The user, the agent (`set_model`) and auto-handoff on a usage limit.
    Any,
    Never(&'static str),
}

/// Who asks for a handoff.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Initiator {
    User,
    /// The agent through `set_model`, or m4code itself, as auto-handoff on a usage limit does.
    Automatic,
}

impl Handoff {
    pub const fn allows(self, _: Initiator) -> Capability {
        match self {
            Self::Any => Capability::Allowed,
            Self::Never(reason) => Capability::Refused(reason),
        }
    }
}

/// An adapter's complete capability table, indexed by `Group`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Capabilities {
    pub facts: [Fact; Group::ALL.len()],
    /// Standing terms notice shown in Settings before enabling or delegating to this harness.
    pub warning: Option<&'static str>,
}

impl Capabilities {
    /// For an adapter this build leaves out.
    pub const NONE: Self = {
        const GONE: &str = "This adapter is unavailable in this build.";
        const TERMS: Terms = Terms::Unknown { url: "" };
        Self {
            facts: [Fact::unsupported(GONE, TERMS); Group::ALL.len()],
            warning: None,
        }
    };

    pub const fn fact(&self, group: Group) -> Fact {
        self.facts[group.index()]
    }

    pub const fn get(&self, group: Group) -> Capability {
        self.fact(group).declared()
    }

    pub const fn rewind(&self) -> Capability {
        self.get(Group::Rewind)
    }

    pub const fn fork(&self) -> Capability {
        self.get(Group::Fork)
    }

    pub const fn continue_fresh(&self) -> Capability {
        self.get(Group::Fork)
    }

    pub const fn compaction_fallback(&self) -> Capability {
        self.get(Group::Compaction)
    }

    pub const fn text_generation(&self) -> Capability {
        self.get(Group::TextGeneration)
    }

    pub const fn subagent(&self) -> Capability {
        self.get(Group::Subagents)
    }

    pub const fn spawns_subagents(&self) -> Capability {
        self.get(Group::Subagents)
    }

    pub const fn handoff_in(&self) -> Handoff {
        match self.get(Group::Fork) {
            Capability::Allowed => Handoff::Any,
            Capability::Refused(reason) => Handoff::Never(reason),
        }
    }

    pub const fn handoff_out(&self) -> Handoff {
        match self.get(Group::Fork) {
            Capability::Allowed => Handoff::Any,
            Capability::Refused(reason) => Handoff::Never(reason),
        }
    }

    /// Standing terms warning for Settings: explicit notice or the first forbidden group's sentence.
    pub const fn terms_warning(&self) -> Option<&'static str> {
        if let Some(warning) = self.warning {
            return Some(warning);
        }
        let mut i = 0;
        while i < self.facts.len() {
            if let Terms::Forbidden { sentence, .. } = self.facts[i].terms {
                return Some(sentence);
            }
            i += 1;
        }
        None
    }
}

/// Whether a conversation may move from `from` to `to`: the first refusal, the source's before the target's.
pub fn handoff(from: super::Harness, to: super::Harness, by: Initiator) -> Capability {
    if from == to {
        return Capability::Allowed;
    }
    let out = from.adapter().capabilities.handoff_out().allows(by);
    if out.allowed() { to.adapter().capabilities.handoff_in().allows(by) } else { out }
}

/// Whether a session on `parent` may start a subagent on `child`: both adapters allow it, and a subagent on another
/// harness needs "Allow cross-harness subagents" on for both. A parent that isn't an agent session asks only the
/// child's adapter.
pub fn subagent(
    settings: &crate::store::Settings,
    parent: impl Into<Option<super::Harness>>,
    child: super::Harness,
) -> Capability {
    let parent = parent.into();
    let out = parent.map_or(Capability::Allowed, |parent| parent.adapter().capabilities.spawns_subagents());
    let adapters = if out.allowed() { child.adapter().capabilities.subagent() } else { out };
    match parent {
        Some(parent) if adapters.allowed() && parent != child => crossing(settings, parent, child),
        _ => adapters,
    }
}

/// Whether a session on `from` may reach `to`, another harness, through m4code's tools: a subagent, or a session
/// it starts. Both need "Allow cross-harness subagents" on.
pub fn crossing(settings: &crate::store::Settings, from: super::Harness, to: super::Harness) -> Capability {
    if from == to {
        Capability::Allowed
    } else if !settings.subagent_access(from).cross_harness {
        Capability::Refused("Cross-harness subagents are off for this session's harness in Settings → Harnesses.")
    } else if !settings.subagent_access(to).cross_harness {
        Capability::Refused("Cross-harness subagents are off for this harness in Settings → Harnesses.")
    } else {
        Capability::Allowed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn declared_requires_possible_allowed_terms_and_a_test() {
        let allowed = Terms::Allowed { url: "https://example.com/terms", sentence: "Permitted." };
        let forbidden = Terms::Forbidden { url: "https://example.com/terms", sentence: "Not permitted." };
        let unknown = Terms::Unknown { url: "https://example.com/terms" };

        assert_eq!(Fact::supported(allowed, "test_case").declared(), Capability::Allowed);
        assert_eq!(
            Fact { possible: Possible::Yes, terms: forbidden, tested: Some("test_case") }.declared(),
            Capability::Refused("Not permitted."),
        );
        assert_eq!(
            Fact { possible: Possible::Yes, terms: unknown, tested: Some("test_case") }.declared(),
            Capability::Refused(UNKNOWN_TERMS_REASON),
        );
        assert_eq!(
            Fact { possible: Possible::Yes, terms: allowed, tested: None }.declared(),
            Capability::Refused(UNTESTED_REASON),
        );
        assert_eq!(
            Fact::unsupported("Missing in harness.", allowed).declared(),
            Capability::Refused("Missing in harness."),
        );
    }

    #[test]
    fn every_adapter_table_has_valid_sources_and_tests() {
        for harness in super::super::Harness::ALL {
            let caps = harness.adapter().capabilities;
            for group in Group::ALL {
                let fact = caps.fact(group);
                match fact.possible {
                    Possible::Yes => {
                        assert!(
                            fact.tested.is_some_and(|t| !t.trim().is_empty()),
                            "{harness:?}::{group:?} is Possible::Yes without a test name",
                        );
                    }
                    Possible::No(reason) => {
                        assert!(
                            !reason.trim().is_empty(),
                            "{harness:?}::{group:?} is Possible::No with an empty reason",
                        );
                        assert!(
                            fact.declared().refusal().is_some(),
                            "{harness:?}::{group:?} is Possible::No but still declared",
                        );
                    }
                }
                match fact.terms {
                    Terms::Allowed { url, sentence } | Terms::Forbidden { url, sentence } => {
                        assert!(
                            url.starts_with("https://"),
                            "{harness:?}::{group:?} terms URL must be https: {url:?}",
                        );
                        assert!(
                            !sentence.trim().is_empty(),
                            "{harness:?}::{group:?} terms sentence must not be empty",
                        );
                    }
                    Terms::Unknown { .. } => {
                        assert!(
                            fact.declared().refusal().is_some(),
                            "{harness:?}::{group:?} has Unknown terms but is declared",
                        );
                    }
                }
                if fact.declared().allowed() {
                    assert_eq!(fact.status(), "Supported");
                    assert!(fact.terms_url().is_none());
                } else {
                    assert!(
                        fact.declared().refusal().is_some_and(|r| !r.trim().is_empty()),
                        "{harness:?}::{group:?} is undeclared without a refusal sentence",
                    );
                }
            }
        }
    }

    #[test]
    fn opencode_declares_usage_unavailable_with_reason() {
        let usage = super::super::Harness::OpenCode.adapter().capabilities.fact(Group::Usage);
        assert!(!usage.declared().allowed());
        assert_eq!(usage.status(), "Unavailable");
        assert!(usage.declared().refusal().is_some());
    }

    #[test]
    fn a_cross_harness_subagent_needs_the_toggle_on_both_sides() {
        use super::super::Harness::{Claude, Codex};
        let mut settings = crate::store::Settings::default();
        assert!(subagent(&settings, Claude, Codex).allowed());
        settings.custom_subagents.get_mut(super::super::subagents::Agent::Codex).cross_harness = false;
        assert!(subagent(&settings, Claude, Codex).refusal().is_some(), "the child's toggle is off");
        assert!(subagent(&settings, Codex, Claude).refusal().is_some(), "the parent's toggle is off");
        assert!(subagent(&settings, Codex, Codex).allowed(), "staying on one harness doesn't cross");
        assert!(subagent(&settings, None, Codex).allowed(), "the user starting it isn't a harness crossing");
    }

    #[test]
    fn a_refused_handoff_gives_its_reason_to_whoever_asks() {
        for by in [Initiator::User, Initiator::Automatic] {
            assert_eq!(Handoff::Never("No.").allows(by).refusal(), Some("No."));
            assert!(Handoff::Any.allows(by).allowed());
        }
    }

    #[test]
    fn antigravity_allows_conversation_actions_and_cross_harness_work() {
        use super::super::Harness::{Antigravity, Codex};
        for by in [Initiator::User, Initiator::Automatic] {
            assert!(handoff(Codex, Antigravity, by).allowed());
            assert!(handoff(Antigravity, Codex, by).allowed());
        }
        let mut settings = crate::store::Settings::default();
        assert!(subagent(&settings, Codex, Antigravity).allowed());
        assert!(subagent(&settings, Antigravity, Codex).allowed());
        settings.custom_subagents.get_mut(super::super::subagents::Agent::Antigravity).cross_harness = false;
        assert!(subagent(&settings, Codex, Antigravity).refusal().is_some());
        assert!(subagent(&settings, Antigravity, Codex).refusal().is_some());
    }

    #[test]
    fn staying_on_one_harness_is_never_a_handoff() {
        for harness in super::super::Harness::ALL {
            assert!(handoff(harness, harness, Initiator::Automatic).allowed());
        }
    }
}
