use super::*;

/// Claude's older settings stored the two delegation switches independently.
fn merged_subagent_access<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<crate::harness::SubagentAccess, D::Error> {
    let mut access = crate::harness::SubagentAccess::deserialize(deserializer)?;
    access.cross_harness &= access.on;
    access.on = access.cross_harness;
    Ok(access)
}

/// Ignore removed features (such as `"visual"`) saved in older `settings.json` files.
fn deserialize_features<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Vec<crate::mcp::Feature>, D::Error> {
    let values = Vec::<serde_json::Value>::deserialize(deserializer)?;
    Ok(values.into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextGenerationModel {
    pub harness: crate::harness::Harness,
    pub id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScoutDisabled {
    None,
}

/// How Context Scout picks its model: an explicit `{ harness, id }` or `"none"` to disable it.
/// `Option<ScoutModel>::None` (the default) means Automatic.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ScoutModel {
    Model(TextGenerationModel),
    Disabled(ScoutDisabled),
}

fn default_true() -> bool {
    true
}

fn default_auto_compact() -> bool {
    true
}

/// The Notifications switches start on: a desktop notice is what a background session is for.
fn default_notify() -> bool {
    true
}

fn default_auto_compact_k() -> u64 {
    crate::harness::compaction::DEFAULT_COMPACT_K
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Settings {
    /// Explicit path to the executable of the adapter with `custom_path` (Claude Code's); discovery is used when empty.
    /// Read it through `executable_path`.
    #[serde(default)]
    pub claude_path: Option<PathBuf>,
    /// Program for new terminal sessions (a path or a name on PATH); the platform default shell when empty.
    #[serde(default)]
    pub shell: Option<String>,
    /// Update feed base URL. Empty/None disables update checks entirely.
    #[serde(default)]
    pub update_url: Option<String>,
    /// Editor the "Open in" button uses; the last one picked.
    #[serde(default)]
    pub editor: Option<crate::platform::Editor>,
    /// UI scale in percent (text and terminal font); 100 when unset.
    #[serde(default)]
    pub scale: Option<u32>,
    /// Whether new Claude sessions start with Claude in Chrome (`--chrome`); each session can still switch it.
    #[serde(default)]
    pub chrome_default: bool,
    /// The harness new sessions run in.
    #[serde(default)]
    pub harness: crate::harness::Harness,
    /// What a session does when a usage window runs out mid-turn; one choice for every session.
    #[serde(default)]
    pub limit_policy: crate::protocol::LimitPolicy,
    /// Harnesses enabled under Settings → Harnesses. `None` (older state files) enables all supported harnesses.
    #[serde(default)]
    pub enabled_harnesses: Option<Vec<crate::harness::Harness>>,
    /// Model, effort and permission mode for new sessions; empty fields leave the harness's own default.
    #[serde(default)]
    pub new_session: crate::harness::defaults::NewSessionDefaults,
    #[serde(default)]
    pub text_generation_model: Option<TextGenerationModel>,
    /// The model that maps a project into named components (the Architecture pane). It has no default: mapping waits
    /// until the user picks one, since it reads the whole project's outline.
    #[serde(default)]
    pub architecture_model: Option<TextGenerationModel>,
    /// The model `ask_advisor` consults when neither the call nor the session names one. Unset leaves the choice to
    /// m4code, which picks a strong, permitted model with quota left.
    #[serde(default)]
    pub advisor_model: Option<TextGenerationModel>,
    /// The model Context Scout uses (turn-0 scout and `scout_context`). Unset picks a fast, smaller model
    /// automatically; `"none"` disables Context Scout.
    #[serde(default)]
    pub scout_model: Option<ScoutModel>,
    /// Parts of m4code's own MCP server switched off for new sessions (`mcp/mod.rs`). Empty means everything is on,
    /// which is also what a state file from before this setting loads as.
    #[serde(default, alias = "claudiu_tools_off", deserialize_with = "deserialize_features")]
    pub m4code_tools_off: Vec<crate::mcp::Feature>,
    /// The trims an earlier version wrote into Claude Code's own `settings.json`, kept only until
    /// `take_back_global_trims` has taken them out again; sessions now get `trim::FLUFF` themselves.
    #[serde(default)]
    pub trimmed_tools: Vec<crate::harness::claude::trim::Trim>,
    /// The lines m4code added to Claude Code's `settings.json` (old trims and the skill limits), so it removes only them.
    #[serde(default)]
    pub applied_trims: Vec<String>,
    /// Output caps and turned-off skills for Claude Code (`harness/claude/trim.rs`); empty leaves Claude Code's own behavior.
    #[serde(default)]
    pub limits: crate::harness::claude::trim::Limits,
    /// Agent types that run a task in another coding agent (Settings → Harnesses).
    #[serde(default)]
    pub custom_subagents: crate::harness::subagents::CustomSubagents,
    #[serde(default, deserialize_with = "merged_subagent_access")]
    pub claude_subagents: crate::harness::SubagentAccess,
    /// Last model list reported by Claude Code, used to populate the unified model picker before a session opens.
    #[serde(default)]
    pub claude_models: Vec<crate::harness::subagents::AgentModel>,
    /// The Claude Code models ticked in Settings → Harnesses; empty shows every model in the picker.
    #[serde(default)]
    pub claude_picked: Vec<String>,
    /// Last permission modes `(id, name)` reported by each harness's ACP adapter, keyed by harness serde name.
    #[serde(default)]
    pub harness_modes: BTreeMap<String, Vec<(String, String)>>,
    /// Last slash commands each harness's sessions advertised, keyed by harness serde name: a new session's box offers
    /// them before its agent has started and said what it has.
    #[serde(default)]
    pub harness_commands: BTreeMap<String, Vec<crate::protocol::Command>>,
    /// Installed `SKILL.md` packages and their global / per-project toggles (Settings → Skills).
    #[serde(default)]
    pub skills: crate::skills::SkillsConfig,
    /// What a message sent while the agent works does (Settings → General).
    #[serde(default)]
    pub follow_up: FollowUp,
    /// Whether m4code automatically compacts conversation context between turns (Settings → General).
    #[serde(default = "default_auto_compact")]
    pub auto_compact: bool,
    /// Compact once shortly before the estimated prompt cache expiry after a turn (Settings → Sessions).
    #[serde(default = "default_true")]
    pub idle_compact: bool,
    /// Context tokens in thousands at which automatic compaction runs. A new key keeps old percentages inert.
    #[serde(default = "default_auto_compact_k")]
    pub auto_compact_k: u64,
    /// Whether usage limit bars display percentage used or percentage left (Settings → General).
    #[serde(default)]
    pub usage_display: UsageDisplay,
    /// Whether m4code notifies the model when usage outpaces the window or reaches 90% (Settings → Sessions).
    #[serde(default = "default_auto_compact")]
    pub notify_model_on_limit: bool,
    #[serde(default)]
    pub disable_agent_attribution: bool,
    /// Whether the host tells the desktop it finished a turn (`notify_finished`). The four switches are the
    /// Notifications page; `Host::notify` reads them, so a kind that is off is never sent at all.
    #[serde(default = "default_notify")]
    pub notify_finished: bool,
    #[serde(default = "default_notify")]
    pub notify_needs_you: bool,
    #[serde(default = "default_notify")]
    pub notify_failed: bool,
    #[serde(default = "default_notify")]
    pub notify_limited: bool,
    /// Archiving a session removes the worktree m4code made for it, without asking, once its changes are merged
    /// (Settings → Sessions; `host::worktrees::remove_if_merged`).
    #[serde(default = "default_true")]
    pub remove_merged_worktrees: bool,
    #[serde(default = "default_true")]
    pub auto_archive_github: bool,
    /// Prevent automatic idle sleep while the host is running (machine-local; display may still sleep).
    #[serde(default = "default_true")]
    pub wake_lock: bool,
    /// Closing the desktop window hides to the system tray instead of quitting (machine-local).
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    /// Automatically expose the loopback host over Tailscale HTTPS Serve on startup (machine-local).
    #[serde(default = "default_true")]
    pub tailscale_serve: bool,
    /// Automatically check for new m4code releases in the background (machine-local).
    #[serde(default = "default_true")]
    pub auto_update: bool,
    /// Start the app in the tray when the user signs in (machine-local; `autostart.rs` registers it with the system).
    #[serde(default)]
    pub start_on_login: bool,
    /// Start the host at boot, before anyone signs in, so sessions keep working unattended (machine-local).
    #[serde(default)]
    pub start_before_login: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            claude_path: None,
            shell: None,
            update_url: None,
            editor: None,
            scale: None,
            chrome_default: false,
            harness: Default::default(),
            limit_policy: Default::default(),
            enabled_harnesses: None,
            new_session: Default::default(),
            text_generation_model: None,
            architecture_model: None,
            advisor_model: None,
            scout_model: None,
            m4code_tools_off: Vec::new(),
            trimmed_tools: Vec::new(),
            applied_trims: Vec::new(),
            limits: Default::default(),
            custom_subagents: Default::default(),
            claude_subagents: Default::default(),
            claude_models: Vec::new(),
            claude_picked: Vec::new(),
            harness_modes: BTreeMap::new(),
            harness_commands: BTreeMap::new(),
            skills: Default::default(),
            follow_up: Default::default(),
            auto_compact: default_auto_compact(),
            idle_compact: true,
            auto_compact_k: default_auto_compact_k(),
            usage_display: Default::default(),
            notify_model_on_limit: true,
            disable_agent_attribution: false,
            notify_finished: true,
            notify_needs_you: true,
            notify_failed: true,
            notify_limited: true,
            remove_merged_worktrees: true,
            auto_archive_github: true,
            wake_lock: true,
            close_to_tray: true,
            tailscale_serve: true,
            auto_update: true,
            start_on_login: false,
            start_before_login: false,
        }
    }
}

/// Whether sidebar usage limit bars display percentage used or percentage remaining.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageDisplay {
    #[default]
    Used,
    Left,
}

/// What a message sent while the agent works does.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FollowUp {
    /// Wait for the turn to end.
    Queue,
    /// Reach the agent in the turn it is working on when the harness advertises support.
    #[default]
    Steer,
}

/// Stored settings as this build reads them, with the keys it could not read kept aside as they were saved.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct StoredSettings {
    pub settings: Settings,
    /// Keys whose saved value does not decode here (a type an older or newer build wrote). The rest of the settings
    /// still load, and a save writes these back untouched, so one bad key never costs the user every other choice.
    pub unreadable: serde_json::Map<String, serde_json::Value>,
}

impl StoredSettings {
    pub fn read(stored: Option<serde_json::Value>) -> Self {
        let Some(serde_json::Value::Object(saved)) = stored else { return Self::default() };
        if let Ok(settings) = serde_json::from_value(serde_json::Value::Object(saved.clone())) {
            return Self { settings, unreadable: Default::default() };
        }
        // Every field has a default, so the keys that decode one by one decode together.
        let mut readable = serde_json::Map::new();
        let mut unreadable = serde_json::Map::new();
        for (key, value) in saved {
            let alone = serde_json::Value::Object([(key.clone(), value.clone())].into_iter().collect());
            if serde_json::from_value::<Settings>(alone).is_ok() {
                readable.insert(key, value);
            } else {
                unreadable.insert(key, value);
            }
        }
        let settings = serde_json::from_value(serde_json::Value::Object(readable)).unwrap_or_default();
        Self { settings, unreadable }
    }

    /// What to save: the settings in this build's shape, plus the unreadable keys exactly as they were.
    pub fn to_value(&self) -> serde_json::Value {
        let mut value = serde_json::to_value(&self.settings).unwrap_or_else(|_| serde_json::json!({}));
        if let Some(object) = value.as_object_mut() {
            for (key, saved) in &self.unreadable {
                object.insert(key.clone(), saved.clone());
            }
        }
        value
    }
}

impl Settings {
    /// The executable path set for `harness`. Only an adapter with `custom_path` has one; it is saved as
    /// `claude_path`, the key older versions read.
    pub fn executable_path(&self, harness: crate::harness::Harness) -> Option<&std::path::Path> {
        self.claude_path.as_deref().filter(|_| harness.adapter().custom_path)
    }

    pub fn subagent_access(&self, harness: crate::harness::Harness) -> crate::harness::SubagentAccess {
        match harness.agent() {
            None => self.claude_subagents,
            Some(agent) => {
                let choice = self.custom_subagents.get(agent);
                crate::harness::SubagentAccess { on: choice.on, edits: choice.edits, cross_harness: choice.cross_harness }
            }
        }
    }

    fn harness_key(harness: crate::harness::Harness) -> &'static str {
        harness.key()
    }

    /// Update the cached permission modes for `harness`; returns `true` when the list actually changed.
    pub fn set_harness_modes(&mut self, harness: crate::harness::Harness, modes: Vec<(String, String)>) -> bool {
        if modes.is_empty() {
            return false;
        }
        let key = Self::harness_key(harness).to_string();
        if self.harness_modes.get(&key) == Some(&modes) {
            return false;
        }
        self.harness_modes.insert(key, modes);
        true
    }
    /// Update the cached slash commands for `harness`; returns `true` when the list actually changed. An empty list is
    /// what an agent sends before it has loaded its commands, so it never replaces a known one.
    pub fn set_harness_commands(&mut self, harness: crate::harness::Harness, commands: Vec<crate::protocol::Command>) -> bool {
        if commands.is_empty() {
            return false;
        }
        let key = Self::harness_key(harness).to_string();
        if self.harness_commands.get(&key) == Some(&commands) {
            return false;
        }
        self.harness_commands.insert(key, commands);
        true
    }

    /// Cached model catalog for `harness` (empty until its adapter or a live session reports models).
    pub fn harness_models(&self, harness: crate::harness::Harness) -> &[crate::harness::subagents::AgentModel] {
        match harness.agent() {
            None => &self.claude_models,
            Some(agent) => &self.custom_subagents.get(agent).catalog,
        }
    }

    /// Update the cached model catalog for `harness`; returns `true` when the list actually changed.
    pub fn set_harness_models(&mut self, harness: crate::harness::Harness, models: Vec<crate::harness::subagents::AgentModel>) -> bool {
        let slot = match harness.agent() {
            None => &mut self.claude_models,
            Some(agent) => &mut self.custom_subagents.get_mut(agent).catalog,
        };
        if *slot == models {
            return false;
        }
        *slot = models;
        true
    }

    /// The models ticked for `harness` in Settings → Harnesses. For custom agents the same ticks are
    /// the subagents Claude Code gets while "Allow use as subagents" is on.
    pub fn picked_models(&self, harness: crate::harness::Harness) -> &[String] {
        match harness.agent() {
            None => &self.claude_picked,
            Some(agent) => &self.custom_subagents.get(agent).models,
        }
    }

    /// All selectable models across every enabled harness, aggregated into one flat list.
    pub fn aggregated_models(&self) -> Vec<crate::harness::CatalogModel> {
        self.aggregated_models_for(&self.enabled_harnesses_list())
    }

    /// All selectable models across `enabled`, aggregated into one flat list. Harnesses that have not reported a live
    /// catalog yet contribute no models.
    pub fn aggregated_models_for(&self, enabled: &[crate::harness::Harness]) -> Vec<crate::harness::CatalogModel> {
        use crate::harness::{CatalogModel, Harness};
        let mut out = Vec::new();
        for harness in Harness::registered().filter(|h| enabled.contains(h)) {
            let catalog = self.harness_models(harness);
            if catalog.is_empty() {
                continue;
            }
            let all = catalog.iter().map(|m| CatalogModel { harness, id: m.id.clone(), name: m.name.clone(), efforts: m.efforts.clone() }).collect();
            out.extend(keep_picked(all, self.picked_models(harness), |m| &m.id));
        }
        out
    }

    /// Resolve a `(harness, model_id)` pair against `models`, falling back to a model from `harness` or the first
    /// available model. Keeps an unknown `model_id` when its harness is present in `models`.
    pub fn resolve_model(models: &[crate::harness::CatalogModel], harness: crate::harness::Harness, model_id: Option<&str>) -> crate::harness::CatalogModel {
        use crate::harness::CatalogModel;
        if let Some(id) = model_id.filter(|id| !id.is_empty()) {
            if let Some(found) = models.iter().find(|m| m.harness == harness && m.id == id) {
                return found.clone();
            }
            if let Some(found) = models.iter().find(|m| m.id == id) {
                return found.clone();
            }
            if models.iter().any(|m| m.harness == harness) {
                return CatalogModel { harness, id: id.to_string(), name: id.to_string(), efforts: None };
            }
        }
        models
            .iter()
            .find(|m| m.harness == harness)
            .or_else(|| models.first())
            .cloned()
            .unwrap_or_else(|| CatalogModel { harness, id: String::new(), name: harness.name().into(), efforts: None })
    }

    /// Default model for new sessions (across all enabled harnesses).
    pub fn default_model(&self) -> crate::harness::CatalogModel {
        let enabled = self.enabled_harnesses_list();
        let all = self.aggregated_models_for(&enabled);
        let (preferred, model_id) = if enabled.contains(&self.harness) {
            (self.harness, self.new_session.model.as_deref())
        } else {
            (enabled.first().copied().unwrap_or(self.harness), None)
        };
        Self::resolve_model(&all, preferred, model_id)
    }
    /// Harnesses enabled by the user (Settings → Harnesses). Defaults to all supported harnesses equally when none
    /// have been explicitly stored yet.
    pub fn enabled_harnesses_list(&self) -> Vec<crate::harness::Harness> {
        use crate::harness::Harness;
        let registered: Vec<_> = Harness::registered().collect();
        self.enabled_harnesses.as_ref().map_or_else(|| registered.clone(), |list| {
            let enabled: Vec<_> = registered.iter().copied().filter(|h| list.contains(h)).collect();
            if enabled.is_empty() { registered.clone() } else { enabled }
        })
    }

    pub fn harness_enabled(&self, harness: crate::harness::Harness) -> bool {
        self.enabled_harnesses_list().contains(&harness)
    }
}


#[cfg(test)]
mod tests {
    use super::FollowUp;

    #[test]
    fn a_harness_keeps_its_last_commands_until_it_reports_others() {
        use crate::harness::Harness;
        use crate::protocol::Command;
        let review = || vec![Command { name: "review".into(), description: "Review a PR".into() }];
        let mut settings = super::Settings::default();
        assert!(settings.set_harness_commands(Harness::Claude, review()));
        assert!(!settings.set_harness_commands(Harness::Claude, review()), "the same list is no change");
        assert!(!settings.set_harness_commands(Harness::Claude, vec![]), "an agent that has not loaded them yet keeps the old list");
        assert_eq!(settings.harness_commands.get("claude"), Some(&review()));
        assert!(!settings.harness_commands.contains_key("codex"));
    }

    #[test]
    fn claude_delegation_switches_merge_in_both_directions() {
        for on in [false, true] {
            for cross in [false, true] {
                let saved = serde_json::json!({ "claude_subagents": { "on": on, "cross_harness": cross, "edits": false } });
                let settings: super::Settings = serde_json::from_value(saved).unwrap();
                assert_eq!(settings.claude_subagents.on, on && cross);
                assert_eq!(settings.claude_subagents.cross_harness, on && cross);
                assert!(!settings.claude_subagents.edits);
            }
        }
    }

    #[test]
    fn auto_compact_settings_default_on_at_100k_and_ignore_legacy_percentages() {
        let older: super::Settings = serde_json::from_str("{}").unwrap();
        assert!(older.auto_compact);
        assert_eq!(older.auto_compact_k, 100);
        let legacy: super::Settings = serde_json::from_str(r#"{"auto_compact_threshold":75,"cache_minutes":{"codex":10}}"#).unwrap();
        assert_eq!(legacy.auto_compact_k, 100);
        assert!(serde_json::to_value(legacy).unwrap().get("cache_minutes").is_none());
        let custom: super::Settings = serde_json::from_str(r#"{"auto_compact":false,"auto_compact_k":75}"#).unwrap();
        assert!(!custom.auto_compact);
        assert_eq!(custom.auto_compact_k, 75);
    }

    #[test]
    fn messages_mid_turn_steer_unless_the_user_chose_to_queue() {
        let older: super::Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(older.follow_up, FollowUp::Steer, "the default Enter action steers while a turn is running");
        assert!(older.idle_compact && older.remove_merged_worktrees);
        let queue: super::Settings = serde_json::from_str(r#"{"follow_up":"queue"}"#).unwrap();
        assert_eq!(queue.follow_up, FollowUp::Queue);
    }

    #[test]
    fn one_unreadable_key_keeps_every_other_setting_and_its_saved_value() {
        let saved = serde_json::json!({ "follow_up": "steer", "auto_compact_k": 50, "limit_policy": { "kind": "from-the-future" } });
        let stored = super::StoredSettings::read(Some(saved));
        assert_eq!(stored.settings.follow_up, FollowUp::Steer);
        assert_eq!(stored.settings.auto_compact_k, 50);
        assert_eq!(stored.unreadable.keys().collect::<Vec<_>>(), ["limit_policy"]);
        assert_eq!(stored.to_value()["limit_policy"], serde_json::json!({ "kind": "from-the-future" }), "a save writes it back as it was");
        assert_eq!(stored.to_value()["follow_up"], serde_json::json!("steer"));
    }

    #[test]
    fn uninitialized_harnesses_offer_no_fallback_models() {
        use crate::harness::Harness;
        let settings = super::Settings::default();
        assert!(settings.aggregated_models_for(&Harness::ALL).is_empty());
    }

    #[test]
    fn legacy_visual_feature_in_tools_off_is_ignored() {
        let parsed: super::Settings = serde_json::from_str(r#"{"m4code_tools_off":["visual","github"]}"#).unwrap();
        assert_eq!(parsed.m4code_tools_off, vec![crate::mcp::Feature::Github]);
    }
}
