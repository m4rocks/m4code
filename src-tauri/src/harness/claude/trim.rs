//! Claude Code features and tools the user trimmed (Settings → Claude Code tools). m4code writes the trims into
//! Claude Code's own `settings.json` and takes them out again when a switch goes back on; every account gets the
//! same file through `config_sync`, and Claude Code sessions started outside m4code see the trims too.
//!
//! A feature flag such as `disableWorkflows` removes the feature, its tools and Claude Code's instructions about it.
//! A bare tool name in `permissions.deny` removes that tool's definition (a scoped rule like `Bash(rm *)` would only
//! block calls). See https://www.aihero.dev/how-to-kill-the-bloat-in-claude-codes-system-prompt.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Trim {
    BundledSkills,
    Workflows,
    RemoteControl,
    ClaudeAiConnectors,
    Artifacts,
    PlanMode,
    AskUserQuestion,
    ScheduledTasks,
    ScheduleWakeup,
    RemoteTrigger,
    SendMessage,
    PushNotification,
    DesignSync,
    NotebookEdit,
    ReportFindings,
    GitInstructions,
    ClaudeApiSkill,
    ExplorePlanAgents,
    AdvisorTool,
    BackgroundTasks,
}

/// What turning an item off does in the settings file.
enum Effect {
    /// Settings keys set to the given values.
    Keys(&'static [(&'static str, bool)]),
    /// Variables set in the `env` block, which Claude Code applies to the session.
    Env(&'static [(&'static str, &'static str)]),
    /// Tool names added to `permissions.deny`.
    Deny(&'static [&'static str]),
}

/// What every Claude Code session in m4code goes without: features and tools for the claude.ai app and for running
/// Claude Code on its own, which m4code's own UI replaces. Plan mode, AskUserQuestion (m4code draws it), notebooks,
/// background tasks, the Explore and Plan agents and the git instructions stay, since the model expects them.
pub const FLUFF: [Trim; 14] = [
    Trim::BundledSkills,
    Trim::Workflows,
    Trim::RemoteControl,
    Trim::ClaudeAiConnectors,
    Trim::Artifacts,
    Trim::ScheduledTasks,
    Trim::ScheduleWakeup,
    Trim::RemoteTrigger,
    Trim::SendMessage,
    Trim::PushNotification,
    Trim::DesignSync,
    Trim::ReportFindings,
    Trim::ClaudeApiSkill,
    Trim::AdvisorTool,
];

/// The settings a m4code session of Claude Code starts with (the Agent SDK's `settings` option): `FLUFF` and the
/// skills the user hid turned off, for that session only, so Claude Code run in a terminal keeps everything.
pub fn session_settings(limits: &Limits) -> Value {
    let mut settings = Map::new();
    apply(&mut settings, &FLUFF, limits, &[]);
    Value::Object(settings)
}

impl Trim {
    /// Every trim, in the order `normalized` keeps them.
    pub const ALL: [Trim; 20] = [
        Self::Artifacts,
        Self::BundledSkills,
        Self::ClaudeApiSkill,
        Self::Workflows,
        Self::RemoteControl,
        Self::ClaudeAiConnectors,
        Self::ExplorePlanAgents,
        Self::AdvisorTool,
        Self::BackgroundTasks,
        Self::PlanMode,
        Self::AskUserQuestion,
        Self::ScheduledTasks,
        Self::ScheduleWakeup,
        Self::RemoteTrigger,
        Self::SendMessage,
        Self::PushNotification,
        Self::DesignSync,
        Self::NotebookEdit,
        Self::ReportFindings,
        Self::GitInstructions,
    ];

    fn effect(self) -> Effect {
        match self {
            Self::BundledSkills => Effect::Keys(&[("disableBundledSkills", true)]),
            Self::Workflows => Effect::Keys(&[("disableWorkflows", true)]),
            Self::RemoteControl => Effect::Keys(&[("disableRemoteControl", true)]),
            Self::ClaudeAiConnectors => Effect::Keys(&[("disableClaudeAiConnectors", true)]),
            Self::Artifacts => Effect::Keys(&[("enableArtifact", false), ("disableArtifact", true)]),
            Self::PlanMode => Effect::Deny(&["EnterPlanMode", "ExitPlanMode"]),
            Self::AskUserQuestion => Effect::Deny(&["AskUserQuestion"]),
            Self::ScheduledTasks => Effect::Deny(&["CronCreate", "CronDelete", "CronList"]),
            Self::ScheduleWakeup => Effect::Deny(&["ScheduleWakeup"]),
            Self::RemoteTrigger => Effect::Deny(&["RemoteTrigger"]),
            Self::SendMessage => Effect::Deny(&["SendMessage"]),
            Self::PushNotification => Effect::Deny(&["PushNotification"]),
            Self::DesignSync => Effect::Deny(&["DesignSync"]),
            Self::NotebookEdit => Effect::Deny(&["NotebookEdit"]),
            Self::ReportFindings => Effect::Deny(&["ReportFindings"]),
            Self::GitInstructions => Effect::Keys(&[("includeGitInstructions", false)]),
            Self::ClaudeApiSkill => Effect::Env(&[("CLAUDE_CODE_DISABLE_CLAUDE_API_SKILL", "1")]),
            Self::ExplorePlanAgents => Effect::Env(&[("CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS", "1")]),
            Self::AdvisorTool => Effect::Env(&[("CLAUDE_CODE_DISABLE_ADVISOR_TOOL", "1")]),
            Self::BackgroundTasks => Effect::Env(&[("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "1")]),
        }
    }
}

/// `trimmed` in the page's order, without repeats: how it is stored, so equal sets compare equal.
fn normalized(trimmed: &[Trim]) -> Vec<Trim> {
    Trim::ALL.into_iter().filter(|t| trimmed.contains(t)).collect()
}

/// One line m4code adds to `settings.json`.
#[derive(Clone, PartialEq)]
enum Entry {
    Key(&'static str, bool),
    Deny(&'static str),
    Env(&'static str, &'static str),
    /// A skill turned off in `skillOverrides`.
    Skill(String),
}

impl Entry {
    /// How `applied` remembers it.
    fn id(&self) -> String {
        match self {
            Entry::Key(key, _) => key.to_string(),
            Entry::Deny(name) => format!("deny:{name}"),
            Entry::Env(name, value) => format!("env:{name}={value}"),
            Entry::Skill(name) => format!("skill:{name}"),
        }
    }

    /// The entry an earlier `id` stood for, so it can be taken out again.
    fn from_id(id: &str) -> Option<Entry> {
        if let Some(name) = id.strip_prefix("skill:") {
            return Some(Entry::Skill(name.into()));
        }
        Trim::ALL.into_iter().flat_map(entries).find(|entry| entry.id() == id)
    }
}

fn entries(trim: Trim) -> Vec<Entry> {
    match trim.effect() {
        Effect::Keys(keys) => keys.iter().map(|(key, value)| Entry::Key(key, *value)).collect(),
        Effect::Deny(names) => names.iter().map(|name| Entry::Deny(name)).collect(),
        Effect::Env(vars) => vars.iter().map(|(name, value)| Entry::Env(name, value)).collect(),
    }
}

fn present(settings: &Map<String, Value>, entry: &Entry) -> bool {
    match entry {
        Entry::Key(key, value) => settings.get(*key) == Some(&Value::Bool(*value)),
        Entry::Deny(name) => {
            let list = settings.get("permissions").and_then(|p| p.get("deny")).and_then(Value::as_array);
            list.is_some_and(|list| list.iter().any(|v| v.as_str() == Some(name)))
        }
        Entry::Env(name, value) => settings.get("env").and_then(|e| e.get(*name)).and_then(Value::as_str) == Some(*value),
        Entry::Skill(name) => settings.get("skillOverrides").and_then(|o| o.get(name)).and_then(Value::as_str) == Some("off"),
    }
}

/// Add `entry`. A value the user set differently for the same env variable or skill stays; `apply` notices that the
/// entry is not present afterwards and does not claim it.
fn add(settings: &mut Map<String, Value>, entry: &Entry) {
    match entry {
        Entry::Key(key, value) => {
            settings.insert((*key).into(), Value::Bool(*value));
        }
        Entry::Deny(name) => {
            let permissions = settings.entry("permissions").or_insert_with(|| json!({}));
            if let Some(permissions) = permissions.as_object_mut()
                && let Some(list) = permissions.entry("deny").or_insert_with(|| json!([])).as_array_mut()
            {
                list.push(Value::String((*name).into()));
            }
        }
        Entry::Env(name, value) => {
            let env = settings.entry("env").or_insert_with(|| json!({}));
            if let Some(env) = env.as_object_mut() {
                env.entry(*name).or_insert_with(|| Value::String((*value).into()));
            }
        }
        Entry::Skill(name) => {
            let overrides = settings.entry("skillOverrides").or_insert_with(|| json!({}));
            if let Some(overrides) = overrides.as_object_mut() {
                overrides.entry(name.clone()).or_insert_with(|| Value::String("off".into()));
            }
        }
    }
}

fn remove(settings: &mut Map<String, Value>, entry: &Entry) {
    match entry {
        Entry::Key(key, value) => {
            if settings.get(*key) == Some(&Value::Bool(*value)) {
                settings.remove(*key);
            }
        }
        Entry::Deny(name) => {
            let Some(permissions) = settings.get_mut("permissions").and_then(Value::as_object_mut) else { return };
            if let Some(list) = permissions.get_mut("deny").and_then(Value::as_array_mut) {
                list.retain(|v| v.as_str() != Some(*name));
                if list.is_empty() {
                    permissions.remove("deny");
                }
            }
            if permissions.is_empty() {
                settings.remove("permissions");
            }
        }
        Entry::Env(name, value) => {
            let Some(env) = settings.get_mut("env").and_then(Value::as_object_mut) else { return };
            if env.get(*name).and_then(Value::as_str) == Some(*value) {
                env.remove(*name);
            }
            if env.is_empty() {
                settings.remove("env");
            }
        }
        Entry::Skill(name) => {
            let Some(overrides) = settings.get_mut("skillOverrides").and_then(Value::as_object_mut) else { return };
            if overrides.get(name).and_then(Value::as_str) == Some("off") {
                overrides.remove(name);
            }
            if overrides.is_empty() {
                settings.remove("skillOverrides");
            }
        }
    }
}

/// The skills the user turned off on the Claude Code tools page. Empty leaves Claude Code's own behavior.
///
/// There are no output caps (`BASH_MAX_OUTPUT_LENGTH`, `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS`): in measured runs on
/// Claude Code 2.1.319, even a 10,000-character Bash cap cut Claude's normal batched reads, so it re-read them in
/// smaller calls and used twice the tokens.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Limits {
    /// Skills Claude no longer sees (`skillOverrides` set to `off`); the user can still type them.
    #[serde(default)]
    pub skills_off: Vec<String>,
}

impl Limits {
    /// The page's skills field: names separated by commas or spaces.
    pub fn parse(skills: &str) -> Result<Limits, String> {
        let mut skills_off: Vec<String> = vec![];
        for name in skills.split([',', ' ', '\n']).map(str::trim).filter(|n| !n.is_empty()) {
            let valid = name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '.'));
            if !valid {
                return Err(format!("Skills: “{name}” is not a skill name (letters, digits, - _ : .)."));
            }
            if !skills_off.iter().any(|s| s == name) {
                skills_off.push(name.to_string());
            }
        }
        Ok(Limits { skills_off })
    }

    /// The skills field as text, for the page.
    pub fn text(&self) -> String {
        self.skills_off.join(", ")
    }

    fn entries(&self) -> Vec<Entry> {
        self.skills_off.iter().map(|name| Entry::Skill(name.clone())).collect()
    }
}

/// Put the trimmed items and limits into `settings` and take out the ones m4code added earlier (`applied`) that are
/// no longer wanted. A line the user had before m4code (a tool they denied themselves, a skill they set) is never
/// recorded, so turning the trim off leaves it. Returns what m4code now owns, to pass back next time.
pub fn apply(settings: &mut Map<String, Value>, trimmed: &[Trim], limits: &Limits, applied: &[String]) -> Vec<String> {
    let wanted: Vec<Entry> = normalized(trimmed).into_iter().flat_map(entries).chain(limits.entries()).collect();
    let wanted_ids: Vec<String> = wanted.iter().map(Entry::id).collect();
    for id in applied.iter().filter(|id| !wanted_ids.contains(id)) {
        if let Some(entry) = Entry::from_id(id) {
            remove(settings, &entry);
        }
    }
    let mut owned = vec![];
    for entry in wanted {
        let was_ours = applied.contains(&entry.id());
        if !present(settings, &entry) {
            add(settings, &entry);
            if present(settings, &entry) {
                owned.push(entry.id());
            }
        } else if was_ours {
            owned.push(entry.id());
        }
    }
    owned
}

/// Where earlier versions wrote a settings file per session; only pruned now.
pub fn settings_dir() -> PathBuf {
    crate::datadir::data_dir().join("settings")
}

#[cfg(test)]
mod tests {
    use super::Trim::*;
    use super::*;

    fn object(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn a_session_goes_without_the_fluff_and_keeps_what_the_model_expects() {
        let settings = session_settings(&Limits::parse("dataviz, claude-api").unwrap());
        let deny: Vec<&str> = settings["permissions"]["deny"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
        assert!(deny.contains(&"ScheduleWakeup") && deny.contains(&"PushNotification"));
        for kept in ["AskUserQuestion", "EnterPlanMode", "NotebookEdit", "Bash"] {
            assert!(!deny.contains(&kept), "{kept} stays");
        }
        assert_eq!(settings["disableWorkflows"], json!(true));
        assert_eq!(settings["env"]["CLAUDE_CODE_DISABLE_ADVISOR_TOOL"], json!("1"));
        assert!(settings["env"].get("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS").is_none());
        assert_eq!(settings["skillOverrides"]["dataviz"], json!("off"));
    }

    #[test]
    fn turning_trims_and_skills_off_takes_out_only_what_m4code_added() {
        let mut s = object(json!({
            "permissions": { "deny": ["NotebookEdit"], "defaultMode": "auto" },
            "env": { "FOO": "1" },
            "skillOverrides": { "dataviz": "user-invocable-only" },
        }));
        let limits = Limits { skills_off: vec!["dataviz".into(), "m4:do".into()] };
        let owned = apply(&mut s, &[NotebookEdit, ScheduledTasks, AdvisorTool], &limits, &[]);
        assert!(!owned.contains(&"deny:NotebookEdit".to_string()) && !owned.contains(&"skill:dataviz".to_string()));
        let owned = apply(&mut s, &[], &Limits::default(), &owned);
        assert!(owned.is_empty());
        assert_eq!(
            Value::Object(s),
            json!({
                "permissions": { "deny": ["NotebookEdit"], "defaultMode": "auto" },
                "env": { "FOO": "1" },
                "skillOverrides": { "dataviz": "user-invocable-only" },
            })
        );

        let mut empty = Map::new();
        let owned = apply(&mut empty, &[SendMessage, ExplorePlanAgents], &Limits { skills_off: vec!["x".into()] }, &[]);
        apply(&mut empty, &[], &Limits::default(), &owned);
        assert!(empty.is_empty());
    }

    #[test]
    fn the_skills_field_validates_and_deduplicates_names() {
        assert_eq!(Limits::parse(" ").unwrap(), Limits::default());
        assert_eq!(Limits::parse("dataviz, m4:do  dataviz").unwrap().skills_off, ["dataviz", "m4:do"]);
        assert!(Limits::parse("a/b").is_err());
    }
}
