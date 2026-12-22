//! What an adapter lets m4code do with its agent.
//!
//! Every capability is decided by two facts: whether the harness can technically do it, with the test that verifies it
//! or the sentence that says why not (`Fact::support`), and the terms of service that allow m4code to use it (`Terms`,
//! with a URL and quoted sentence). `declared()` is computed from those facts rather than written by hand, so an
//! unsupported capability is always refused with a sentence the UI can show.

/// Declares the capability groups shared across every adapter (#175), and the table with one `Fact` for each: the
/// variant, its field, its stable wire identifier in `HarnessInfo.capabilities`, and the label shown in Settings →
/// Harnesses.
macro_rules! groups {
    ($($group:ident $field:ident $id:literal $label:literal),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum Group { $($group),+ }

        impl Group {
            pub const ALL: [Self; [$(Self::$group),+].len()] = [$(Self::$group),+];

            pub const fn id(self) -> &'static str {
                match self { $(Self::$group => $id),+ }
            }

            pub const fn label(self) -> &'static str {
                match self { $(Self::$group => $label),+ }
            }
        }

        /// An adapter's complete capability table.
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub struct Capabilities { $(pub $field: Fact),+ }

        impl Capabilities {
            pub const fn fact(&self, group: Group) -> Fact {
                match group { $(Group::$group => self.$field),+ }
            }
        }
    };
}

groups! {
    Models models "models" "Models",
    Modes modes "modes" "Permission modes",
    Effort effort "effort" "Thinking effort",
    Mcp mcp "mcp" "MCP servers",
    Images images "images" "Image attachments",
    Steering steering "steering" "Mid-turn steering",
    Compaction compaction "compaction" "Compaction",
    Usage usage "usage" "Usage limits",
    Windowing windowing "windowing" "Context window meter",
    Rewind rewind "rewind" "Rewind messages",
    Fork fork "fork" "Fork conversations",
    Subagents subagents "subagents" "Subagents",
    TextGeneration text_generation "textGeneration" "Background text generation",
    Plans plans "plans" "Plan updates",
}

/// Where the maker's terms of service allow m4code to use its agent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Terms {
    pub url: &'static str,
    pub sentence: &'static str,
}

/// One row in an adapter's capability table.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Fact {
    pub terms: Terms,
    /// The unit or conformance test that verifies the capability, or why the harness cannot do it: a whole sentence,
    /// shown to the user as is.
    pub support: Result<&'static str, &'static str>,
}

impl Fact {
    pub const fn supported(terms: Terms, test: &'static str) -> Self {
        Self { terms, support: Ok(test) }
    }

    pub const fn unsupported(reason: &'static str, terms: Terms) -> Self {
        Self { terms, support: Err(reason) }
    }

    pub const fn declared(self) -> Capability {
        match self.support {
            Ok(_) => Capability::Allowed,
            Err(reason) => Capability::Refused(reason),
        }
    }

    /// Short status word shown in Settings → Harnesses.
    pub const fn status(self) -> &'static str {
        if self.declared().allowed() { "Supported" } else { "Unavailable" }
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

impl Capabilities {
    /// What every adapter gets from m4code's own session code, with the tests of that code. The rest differs from one
    /// agent to the next, so an adapter's table has to say it.
    pub const fn shared(terms: Terms) -> Self {
        const UNSTATED: &str = "This harness has not been checked for this capability yet.";
        Self {
            models: Fact::unsupported(UNSTATED, terms),
            modes: Fact::supported(terms, "permission::each_harness_runs_the_three_permissions_in_these_modes"),
            effort: Fact::supported(terms, "session::effort_options"),
            mcp: Fact::unsupported(UNSTATED, terms),
            images: Fact::supported(terms, "session::image_attachments"),
            steering: Fact::supported(terms, "session::decide_steer"),
            compaction: Fact::supported(terms, "session::compact"),
            usage: Fact::unsupported(UNSTATED, terms),
            windowing: Fact::supported(terms, "session::context_usage"),
            rewind: Fact::supported(terms, "rpc::rewind"),
            fork: Fact::supported(terms, "rpc::fork"),
            subagents: Fact::supported(terms, "capabilities::a_cross_harness_subagent_needs_the_toggle_on_both_sides"),
            text_generation: Fact::unsupported(UNSTATED, terms),
            plans: Fact::supported(terms, "thread::plan_updates"),
        }
    }

    pub const fn get(&self, group: Group) -> Capability {
        self.fact(group).declared()
    }

    pub fn compact_command(&self) -> Option<&'static str> {
        self.get(Group::Compaction).allowed().then_some("compact")
    }
}

/// Whether a conversation may move from `from` to `to`: the first refusal, the source's before the target's.
pub fn handoff(from: super::Harness, to: super::Harness) -> Capability {
    let out = from.adapter().capabilities.get(Group::Fork);
    if from == to { Capability::Allowed } else if out.allowed() { to.adapter().capabilities.get(Group::Fork) } else { out }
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
    let out = parent.map_or(Capability::Allowed, |parent| parent.adapter().capabilities.get(Group::Subagents));
    let adapters = if out.allowed() { child.adapter().capabilities.get(Group::Subagents) } else { out };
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
                assert!(fact.terms.url.starts_with("https://") && !fact.terms.sentence.trim().is_empty(), "{harness:?}::{group:?}");
                assert!(!fact.support.unwrap_or_else(|reason| reason).trim().is_empty(), "{harness:?}::{group:?}");
                assert_eq!(fact.declared().refusal(), fact.support.err(), "{harness:?}::{group:?}");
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
