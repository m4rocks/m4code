//! Custom subagents: agent types that run a task in another coding agent instead of Claude (Settings → Custom
//! subagents). What differs from one agent to the next lives in its `Provider`, in the agent's adapter.
//! Cross-harness delegation runs through m4code's MCP server (`spawn_subagent`).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

/// A coding agent a custom subagent runs the task in. Its serde name is the key the mod reads in `M4CODE_SUBAGENTS`
/// and the prefix of its agent types. Adding one takes a variant here, its place in `ALL`, and a `Provider` in its adapter.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Agent {
    #[default]
    Codex,
    OpenCode,
    Antigravity,
}

/// How an agent runs as a custom subagent and shows in the sidebar. Each adapter holds its own.
pub struct Provider {
    /// External usage dashboard URL shown in the sidebar when live limits polling is unavailable.
    pub dashboard_url: Option<&'static str>,
    /// The name the settings page and the subagent's text use.
    pub name: &'static str,
    /// The key in `M4CODE_SUBAGENTS` and in the state file, and the start of every agent type name.
    pub key: &'static str,
    /// The name Claude reads in the agent type's description.
    pub task_name: &'static str,
    /// What the user asks for, besides the model, when Claude should pick this agent.
    pub triggers: &'static str,
    /// The ACP server: a program on the PATH and its arguments.
    pub program: &'static str,
    pub args: &'static [&'static str],
    /// Where the installer puts `program` on Windows, under `%LOCALAPPDATA%`, for when it isn't on the PATH.
    pub windows_fallback: Option<&'static str>,
    /// The program as failures name it.
    pub server: &'static str,
    /// The failure when `program` can't be found.
    pub missing: &'static str,
    /// Where "Allow cross-harness subagents" starts, before the user changes it. Kept here rather than in the
    /// adapter's capabilities so a build without the adapter still saves the right default.
    pub cross_harness_default: bool,
    /// Arguments after `args` for one task's server, made ready here.
    pub task_args: fn(&super::runner::Request) -> Result<Vec<String>, String>,
    /// The environment the server starts with, for agents that take the model, effort and edits that way.
    pub environment: fn(&super::runner::Request) -> Vec<(&'static str, String)>,
    /// ACP config options (`session/set_config_option`) set before the task, for agents that take them that way.
    pub config_options: fn(&super::runner::Request) -> Vec<(&'static str, String)>,
    /// How this agent handles messages sent mid-task (`Active`, `InterruptRestart`, or `QueueOnly`).
    pub steering: super::SteeringMode,
    /// Whether a tool call can start with only the tool's name, its target arriving in the first update.
    pub deferred_tool_target: bool,
    /// Whether the agent can end its turn while a command runs on in the background, then carry on by itself once it
    /// finishes, with no new prompt and no second stop reason.
    pub resumes_after_background: bool,
}

/// One value per agent, such as each agent's part of the settings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentMap<T>([T; Agent::ALL.len()]);

impl<T> AgentMap<T> {
    pub fn from_fn(mut f: impl FnMut(Agent) -> T) -> Self {
        Self(std::array::from_fn(|i| f(Agent::ALL[i])))
    }

    pub fn get(&self, agent: Agent) -> &T {
        &self.0[agent.index()]
    }

    pub fn get_mut(&mut self, agent: Agent) -> &mut T {
        &mut self.0[agent.index()]
    }
}

impl<T: Default> Default for AgentMap<T> {
    fn default() -> Self {
        Self::from_fn(|_| T::default())
    }
}

impl Agent {
    /// In the order the settings page lists them.
    pub const ALL: [Agent; 3] = [Agent::Codex, Agent::OpenCode, Agent::Antigravity];

    pub fn provider(self) -> &'static Provider {
        match self {
            Agent::Codex => &super::codex::PROVIDER,
            Agent::OpenCode => &super::opencode::PROVIDER,
            Agent::Antigravity => &super::antigravity::PROVIDER,
        }
    }

    /// Its place in `ALL`.
    fn index(self) -> usize {
        Agent::ALL.iter().position(|a| *a == self).expect("every agent is in ALL")
    }

    pub fn name(self) -> &'static str {
        self.provider().name
    }

    pub fn key(self) -> &'static str {
        self.provider().key
    }
}

/// A model an agent offers: its id, which the agent is given, and the name its model picker shows.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentModel {
    /// None means not discovered yet; an empty list means no effort control.
    #[serde(default)]
    pub efforts: Option<Vec<super::defaults::Effort>>,
    pub id: String,
    pub name: String,
}

/// What the settings page holds for one agent.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AgentChoice {
    /// Legacy receiving-delegation flag, kept in sync with the single cross-harness switch.
    pub on: bool,
    /// The ids of the models switched on, each one agent type.
    pub models: Vec<String>,
    /// The agent may edit files and run commands; otherwise it only reads.
    pub edits: bool,
    /// The models the agent offered when the page last asked, shown while it asks again.
    pub catalog: Vec<AgentModel>,
    /// "Allow cross-harness subagents" (`SubagentAccess::cross_harness`).
    pub cross_harness: bool,
}

/// Keeps the flat provider keys used by existing state files.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CustomSubagents(pub AgentMap<AgentChoice>);

impl Default for CustomSubagents {
    fn default() -> Self {
        Self(AgentMap::from_fn(|agent| {
            let cross_harness = agent.provider().cross_harness_default;
            let enabled = cross_harness;
            AgentChoice { on: enabled, edits: enabled, cross_harness, ..Default::default() }
        }))
    }
}

impl Serialize for CustomSubagents {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut stored = Map::new();
        for agent in Agent::ALL {
            let choice = self.get(agent);
            let key = agent.key();
            stored.insert(key.into(), json!(choice.on));
            stored.insert(format!("{key}_models"), json!(choice.models));
            stored.insert(format!("{key}_edits"), json!(choice.edits));
            stored.insert(format!("{key}_catalog"), json!(choice.catalog));
            stored.insert(format!("{key}_cross_harness"), json!(choice.cross_harness));
        }
        stored.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for CustomSubagents {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut stored = Map::<String, Value>::deserialize(deserializer)?;
        fn field<T: serde::de::DeserializeOwned, E: serde::de::Error>(stored: &mut Map<String, Value>, key: &str, fallback: T) -> Result<T, E> {
            stored.remove(key).map(serde_json::from_value).transpose().map(|v| v.unwrap_or(fallback)).map_err(E::custom)
        }
        let mut result = Self::default();
        for agent in Agent::ALL {
            let key = agent.key();
            let defaults = result.get(agent).clone();
            // Merge the old independent switches without enabling previously refused delegation.
            let on = field::<_, D::Error>(&mut stored, key, defaults.on)?;
            let cross_harness = field::<_, D::Error>(&mut stored, &format!("{key}_cross_harness"), defaults.cross_harness)? && on;
            *result.get_mut(agent) = AgentChoice {
                on: cross_harness,
                models: field::<_, D::Error>(&mut stored, &format!("{key}_models"), vec![])?,
                edits: field::<_, D::Error>(&mut stored, &format!("{key}_edits"), defaults.edits)?,
                catalog: field::<_, D::Error>(&mut stored, &format!("{key}_catalog"), vec![])?,
                cross_harness,
            };
        }
        Ok(result)
    }
}

impl CustomSubagents {
    pub fn get(&self, agent: Agent) -> &AgentChoice {
        self.0.get(agent)
    }

    pub fn get_mut(&mut self, agent: Agent) -> &mut AgentChoice {
        self.0.get_mut(agent)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_subagent_settings_enable_edits_and_cross_harness_work() {
        for choices in [CustomSubagents::default(), serde_json::from_str::<CustomSubagents>("{}").unwrap()] {
            for agent in Agent::ALL {
                assert!(choices.get(agent).cross_harness && choices.get(agent).on && choices.get(agent).edits);
            }
        }
        let explicit: CustomSubagents = serde_json::from_str(r#"{"codex":false,"codex_edits":false,"opencode":true,"opencode_edits":false}"#).unwrap();
        assert!(!explicit.get(Agent::Codex).on && !explicit.get(Agent::Codex).edits);
        assert!(explicit.get(Agent::OpenCode).on && !explicit.get(Agent::OpenCode).edits);
    }

    #[test]
    fn legacy_delegation_switches_merge_and_round_trip() {
        for on in [false, true] {
            for cross in [false, true] {
                let settings: CustomSubagents = serde_json::from_value(json!({ "codex": on, "codex_cross_harness": cross })).unwrap();
                let choice = settings.get(Agent::Codex);
                assert_eq!((choice.on, choice.cross_harness), (on && cross, on && cross));
                let reloaded: CustomSubagents = serde_json::from_value(serde_json::to_value(&settings).unwrap()).unwrap();
                assert_eq!(settings, reloaded);
            }
        }
    }
}
