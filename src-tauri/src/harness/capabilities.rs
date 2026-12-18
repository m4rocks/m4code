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
    pub models: Fact,
    pub modes: Fact,
    pub effort: Fact,
    pub mcp: Fact,
    pub images: Fact,
    pub steering: Fact,
    pub compaction: Fact,
    pub usage: Fact,
    pub windowing: Fact,
    pub rewind: Fact,
    pub fork: Fact,
    pub subagents: Fact,
    pub text_generation: Fact,
    pub plans: Fact,
}

impl Capabilities {
    pub const fn fact(&self, group: Group) -> Fact {
        match group {
            Group::Models => self.models,
            Group::Modes => self.modes,
            Group::Effort => self.effort,
            Group::Mcp => self.mcp,
            Group::Images => self.images,
            Group::Steering => self.steering,
            Group::Compaction => self.compaction,
            Group::Usage => self.usage,
            Group::Windowing => self.windowing,
            Group::Rewind => self.rewind,
            Group::Fork => self.fork,
            Group::Subagents => self.subagents,
            Group::TextGeneration => self.text_generation,
            Group::Plans => self.plans,
        }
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

    pub fn compact_command(&self) -> Option<&'static str> {
        self.get(Group::Compaction).allowed().then_some("compact")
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
    fn every_adapter_table_has_valid_sources_and_tests() {
        for harness in super::super::Harness::ALL {
            let caps = harness.adapter().capabilities;
            for group in Group::ALL {
                let fact = caps.fact(group);
                match fact.possible {
                    Possible::Yes => assert!(fact.tested.is_some_and(|t| !t.trim().is_empty()), "{harness:?}::{group:?}"),
                    Possible::No(reason) => assert!(!reason.trim().is_empty() && fact.declared().refusal().is_some(), "{harness:?}::{group:?}"),
                }
                match fact.terms {
                    Terms::Allowed { url, sentence } | Terms::Forbidden { url, sentence } => {
                        assert!(url.starts_with("https://") && !sentence.trim().is_empty(), "{harness:?}::{group:?}");
                    }
                    Terms::Unknown { .. } => assert!(fact.declared().refusal().is_some(), "{harness:?}::{group:?}"),
                }
                if !fact.declared().allowed() {
                    assert!(fact.declared().refusal().is_some_and(|r| !r.trim().is_empty()), "{harness:?}::{group:?}");
                }
            }
        }
    }

    #[test]
    fn a_cross_harness_subagent_needs_the_toggle_on_both_sides() {
        use super::super::Harness::{Claude, Codex};
        let mut settings = crate::store::Settings::default();
        assert!(subagent(&settings, Claude, Codex).allowed());
        settings.custom_subagents.get_mut(super::super::subagents::Agent::Codex).cross_harness = false;
        assert!(subagent(&settings, Claude, Codex).refusal().is_some());
        assert!(subagent(&settings, Codex, Claude).refusal().is_some());
        assert!(subagent(&settings, Codex, Codex).allowed());
        assert!(subagent(&settings, None, Codex).allowed());
    }
}
