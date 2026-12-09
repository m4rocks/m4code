//! `harness.*` beyond `harness.doctor`: the models a harness offers and the switches its settings page writes
//! (CONTRACT.md). Every rule the old Settings → Harnesses page held lives here, so a client only draws it.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;

use crate::harness::capabilities::{Capability, Initiator};
use crate::harness::claude::trim::Limits;
use crate::harness::subagents::{Agent, AgentModel};
use crate::harness::{Harness, SubagentAccess};
use crate::host::Host;
use crate::protocol::harness_config::{
    AdapterFeature, ClaudeHarnessConfig, CostlySetting, HarnessConfig, HarnessDelegation, HarnessModelRow,
};
use crate::protocol::{ErrorCode, ModelInfo, RpcError};
use crate::store::Settings;

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        // Reading the page touches disk (the discovery that says whether a CLI exists), so it waits off the runtime.
        "harness.config" => {
            let host = host.clone();
            tokio::task::spawn_blocking(move || config(&host, params)).await.map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
        }
        "harness.set" => {
            let path = params["path"].as_str().map(str::to_string);
            let finds_models = matches!(path.as_deref(), Some("enabled_harnesses" | "claude_path"));
            let syncs_skills = matches!(path.as_deref(), Some("enabled_harnesses" | "custom_subagents"));
            let done = set(host, params)?;
            // A harness switched on, or Claude Code found somewhere else, has models nobody has asked it for yet.
            if finds_models {
                host.refresh_models();
            }
            if syncs_skills {
                super::sync_skills(host.clone(), None);
            }
            Ok(done)
        }
        "harness.models" => models(host, params),
        "harness.setModels" => set_models(host, params),
        other => Err(super::unsupported(other)),
    }
}

fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))
}

fn invalid(message: String) -> RpcError {
    RpcError::new(ErrorCode::BadRequest, message)
}

#[derive(Deserialize)]
struct HarnessParam {
    harness: Harness,
}

// ---- harness.config ------------------------------------------------------------------------------------------------

fn config(host: &Host, params: Value) -> Result<Value, RpcError> {
    let HarnessParam { harness } = parse(params)?;
    let settings = host.settings();
    let problem = host.harnesses().into_iter().find(|info| info.harness == harness).and_then(|info| info.problem);
    Ok(serde_json::to_value(config_of(&settings, harness, problem))?)
}

/// Everything the page shows for `harness`, read from the settings and the adapter's own declarations.
fn config_of(settings: &Settings, harness: Harness, problem: Option<String>) -> HarnessConfig {
    let access = settings.subagent_access(harness);
    let picked = settings.picked_models(harness);
    HarnessConfig {
        harness,
        enabled: settings.harness_enabled(harness),
        problem,
        models: catalog(settings, harness).into_iter().map(|model| ModelInfo { id: model.id, name: model.name }).collect(),
        // No stored list is the old app's "every model is on", which the page shows as nothing ticked in particular.
        picked: (!picked.is_empty()).then(|| picked.to_vec()),
        delegation: HarnessDelegation {
            on: access.on,
            cross_harness: access.cross_harness,
            refusal: harness.adapter().capabilities.subagent.refusal().map(str::to_string),
        },
        claude: (harness == Harness::Claude).then(|| ClaudeHarnessConfig {
            chrome: settings.chrome_default,
            hidden_skills: settings.limits.text(),
            executable: settings.executable_path(harness).map(|path| path.to_string_lossy().into_owned()),
            found: (harness.adapter().discover)(settings.executable_path(harness)).map(|path| path.to_string_lossy().into_owned()),
            costly: costly(),
        }),
        features: features(harness),
        warning: harness.agent().and_then(|agent| agent.provider().warning).map(str::to_string),
    }
}

/// The models a harness offers: those its adapter last reported, else the list it ships with, so a harness that has
/// not run yet can still be configured.
fn catalog(settings: &Settings, harness: Harness) -> Vec<AgentModel> {
    let reported = settings.harness_models(harness);
    if !reported.is_empty() {
        return reported.to_vec();
    }
    (harness.adapter().default_models)().into_iter().map(|model| AgentModel { id: model.id, name: model.name }).collect()
}

fn costly() -> Vec<CostlySetting> {
    crate::harness::claude::costly::scan()
        .into_iter()
        .map(|found| CostlySetting { name: found.name.to_string(), source: found.source.to_string(), effect: found.effect.to_string() })
        .collect()
}

/// The adapter checklist: every declaration in the old app's order, available or not, each refusal in words.
fn features(harness: Harness) -> Vec<AdapterFeature> {
    let adapter = harness.adapter();
    let caps = adapter.capabilities;
    let usage = if adapter.usage.is_some() || adapter.reports.is_some() {
        Capability::Allowed
    } else {
        Capability::Refused("This adapter does not provide usage readings.")
    };
    let compaction = if adapter.native_compaction_managed {
        Capability::Allowed
    } else {
        Capability::Refused("Native compaction is not controlled through this adapter.")
    };
    let declared = [
        ("Rewind messages", caps.rewind),
        ("Fork conversations", caps.fork),
        ("Continue in a fresh session", caps.continue_fresh),
        ("Client compaction fallback", caps.compaction_fallback),
        ("Background text generation", caps.text_generation),
        ("Receive a handoff", caps.handoff_in.allows(Initiator::User)),
        ("Hand off to another harness", caps.handoff_out.allows(Initiator::User)),
        ("Automatic incoming handoff", caps.handoff_in.allows(Initiator::Automatic)),
        ("Automatic outgoing handoff", caps.handoff_out.allows(Initiator::Automatic)),
        ("Run as a subagent", caps.subagent),
        ("Start subagents", caps.spawns_subagents),
        ("Usage readings", usage),
        ("Client control of native compaction", compaction),
    ];
    declared.into_iter().map(|(label, capability)| AdapterFeature {
        label: label.to_string(),
        available: capability.allowed(),
        status: if capability.allowed() { "Supported" } else { "Unavailable" }.to_string(),
        reason: capability.refusal().map(str::to_string),
    }).collect()
}

// ---- harness.models ------------------------------------------------------------------------------------------------

fn models(host: &Host, params: Value) -> Result<Value, RpcError> {
    let HarnessParam { harness } = parse(params)?;
    Ok(serde_json::to_value(model_rows(&host.settings(), harness))?)
}

/// The picker's rows: what the adapter offers, then any ticked model it no longer offers so it can be unticked.
/// Searching is the picker's own: it filters the rows it has, so the host has one fewer rule to keep in step.
fn model_rows(settings: &Settings, harness: Harness) -> Vec<HarnessModelRow> {
    let catalog = catalog(settings, harness);
    let picked = settings.picked_models(harness);
    let mut rows: Vec<HarnessModelRow> = catalog
        .iter()
        .map(|model| HarnessModelRow {
            id: model.id.clone(),
            name: model.name.clone(),
            picked: is_ticked(picked, &model.id),
            offered: true,
        })
        .collect();
    rows.extend(picked.iter().filter(|id| !catalog.iter().any(|model| &model.id == *id)).map(|id| HarnessModelRow {
        id: id.clone(),
        name: id.clone(),
        picked: true,
        offered: false,
    }));
    rows
}

/// Whether `id` is ticked. A harness nobody configured has every model ticked, which is stored as no list at all.
fn is_ticked(picked: &[String], id: &str) -> bool {
    picked.is_empty() || picked.iter().any(|ticked| ticked == id)
}

// ---- harness.set ---------------------------------------------------------------------------------------------------

fn set(host: &Host, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        harness: Harness,
        path: String,
        value: Value,
    }
    let P { harness, path, value } = parse(params)?;
    let before = host.settings();
    let mut after = before.clone();
    apply(&mut after, harness, &path, value).map_err(invalid)?;
    save(host, &before, &after)?;
    Ok(Value::Null)
}

/// Write what `apply` made of the settings; `Host::save_settings` writes the changed keys and refreshes the harness
/// list for the keys it is built from.
fn save(host: &Host, before: &Settings, after: &Settings) -> Result<(), RpcError> {
    host.save_settings(before, after).map_err(invalid)
}

/// Apply one write of the page to `settings`, refusing what the page refuses. `harness` is the harness whose page made
/// it: a path that belongs to another harness is a mistake, not a write.
fn apply(settings: &mut Settings, harness: Harness, path: &str, value: Value) -> Result<(), String> {
    match path {
        "enabled_harnesses" => {
            let asked: Vec<Harness> = serde_json::from_value(value).map_err(|e| format!("enabled_harnesses: {e}"))?;
            let enabled: Vec<Harness> = Harness::registered().filter(|candidate| asked.contains(candidate)).collect();
            if enabled.is_empty() {
                return Err("At least one harness stays on: m4code needs somewhere to start a session.".into());
            }
            settings.enabled_harnesses = Some(enabled);
        }
        "claude_path" => {
            only_claude(harness)?;
            settings.claude_path = match serde_json::from_value::<Option<String>>(value).map_err(|e| format!("claude_path: {e}"))? {
                Some(text) if !text.trim().is_empty() => Some(executable(&text)?),
                _ => None,
            };
        }
        "chrome_default" => {
            only_claude(harness)?;
            settings.chrome_default = serde_json::from_value(value).map_err(|e| format!("chrome_default: {e}"))?;
        }
        "limits" => {
            only_claude(harness)?;
            let text = value.as_str().ok_or("limits: the hidden-skills field takes text.")?;
            settings.limits = Limits::parse(text)?;
        }
        "claude_models" => {
            only_claude(harness)?;
            let models: Vec<AgentModel> = serde_json::from_value(value).map_err(|e| format!("claude_models: {e}"))?;
            settings.set_harness_models(Harness::Claude, models);
        }
        "claude_picked" => {
            only_claude(harness)?;
            settings.claude_picked = serde_json::from_value(value).map_err(|e| format!("claude_picked: {e}"))?;
        }
        "custom_subagents" => {
            // The whole object writes every agent at once, so only a page that owns none of them may replace it: the
            // old app's own page, whose harness is not an agent harness.
            if harness.agent().is_some() {
                return Err(format!("{}'s subagent settings belong to its own page, not this one.", harness.name()));
            }
            settings.custom_subagents = serde_json::from_value(value).map_err(|e| format!("custom_subagents: {e}"))?;
        }
        "claude_subagents" => {
            only_claude(harness)?;
            let asked: SubagentAccess = serde_json::from_value(value).map_err(|e| format!("claude_subagents: {e}"))?;
            let both = asked.on && asked.cross_harness;
            settings.claude_subagents = SubagentAccess { on: both, cross_harness: both, edits: asked.edits };
        }
        "claude_subagents.on" | "claude_subagents.cross_harness" => {
            only_claude(harness)?;
            let on = serde_json::from_value::<bool>(value).map_err(|e| format!("{path}: {e}"))?;
            settings.claude_subagents = SubagentAccess { on, cross_harness: on, edits: settings.claude_subagents.edits };
        }
        "claude_subagents.edits" => {
            only_claude(harness)?;
            settings.claude_subagents.edits = serde_json::from_value(value).map_err(|e| format!("{path}: {e}"))?;
        }
        other if other.starts_with("custom_subagents.") => {
            let rest = &other["custom_subagents.".len()..];
            let agent = agent_of(rest).or_else(|| Agent::ALL.into_iter().find(|agent| rest.starts_with(agent.key())))
                .ok_or_else(|| format!("{rest} is not one of m4code's subagents."))?;
            let field = &rest[agent.key().len()..];
            if harness.agent() != Some(agent) {
                return Err(format!("{}'s subagent settings belong to its own page, not this one.", agent.name()));
            }
            if field == "_catalog" {
                let models: Vec<AgentModel> = serde_json::from_value(value).map_err(|e| format!("subagents_catalog: {e}"))?;
                settings.set_harness_models(harness, models);
            } else {
                apply_agent(settings.custom_subagents.get_mut(agent), field, value)?;
            }
        }
        other => return Err(format!("{other} is not a setting this page writes.")),
    }
    Ok(())
}

/// One flat key of a custom subagent's settings. The single delegation switch writes the legacy `on` and
/// `cross_harness` together, so the two can never disagree.
fn apply_agent(choice: &mut crate::harness::subagents::AgentChoice, field: &str, value: Value) -> Result<(), String> {
    match field {
        "" | "_cross_harness" => {
            let on = serde_json::from_value::<bool>(value).map_err(|e| format!("subagents{field}: {e}"))?;
            choice.on = on;
            choice.cross_harness = on;
        }
        "_edits" => choice.edits = serde_json::from_value(value).map_err(|e| format!("subagents_edits: {e}"))?,
        "_models" => choice.models = serde_json::from_value(value).map_err(|e| format!("subagents_models: {e}"))?,
        other => return Err(format!("subagents{other} is not a setting this page writes.")),
    }
    Ok(())
}

fn agent_of(key: &str) -> Option<Agent> {
    Agent::ALL.into_iter().find(|agent| agent.key() == key)
}

fn only_claude(harness: Harness) -> Result<(), String> {
    if harness == Harness::Claude {
        Ok(())
    } else {
        Err(format!("{} has no Claude Code settings.", harness.name()))
    }
}

/// The `claude` CLI Settings pins: an existing file, or the absolute path of a program on the PATH. A bare name is
/// resolved before it is stored, because discovery only honours a path that is a file.
fn executable(text: &str) -> Result<PathBuf, String> {
    let path = Path::new(text.trim());
    if path.is_file() {
        return Ok(path.to_path_buf());
    }
    crate::harness::find(text.trim()).ok_or_else(|| format!("Claude path: “{text}” is not a file or a program on PATH."))
}

// ---- harness.setModels ---------------------------------------------------------------------------------------------

fn set_models(host: &Host, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        harness: Harness,
        picked: Vec<String>,
    }
    let P { harness, picked } = parse(params)?;
    let before = host.settings();
    let mut after = before.clone();
    store_picked(&mut after, harness, picked);
    save(host, &before, &after)?;
    Ok(Value::Null)
}

/// The tick list as the page stores it. No list at all means every model is on; the page can never untick the last
/// one, so an empty list only ever arrives as "all of them".
fn store_picked(settings: &mut Settings, harness: Harness, picked: Vec<String>) {
    match harness.agent() {
        None => settings.claude_picked = picked,
        Some(agent) => settings.custom_subagents.get_mut(agent).models = picked,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::subagents::{AgentChoice, CustomSubagents};
    use serde_json::json;

    fn model(id: &str, name: &str) -> AgentModel {
        AgentModel { id: id.into(), name: name.into() }
    }

    #[test]
    fn every_declared_feature_is_listed_available_or_not() {
        for harness in Harness::registered() {
            let features = features(harness);
            assert_eq!(features.len(), 13, "{} declares every row the old page drew", harness.name());
            let caps = harness.adapter().capabilities;
            let rewind = features.iter().find(|feature| feature.label == "Rewind messages").unwrap();
            assert_eq!(rewind.available, caps.rewind.allowed());
            let text = features.iter().find(|feature| feature.label == "Background text generation").unwrap();
            assert_eq!(text.available, caps.text_generation.allowed());
            for feature in &features {
                assert_eq!(feature.available, feature.reason.is_none(), "an available row has no refusal");
                assert_eq!(feature.status, if feature.available { "Supported" } else { "Unavailable" });
            }
        }
    }

    #[test]
    fn an_adapter_that_refuses_says_why_in_the_pages_words() {
        let opencode = features(Harness::OpenCode);
        let usage = opencode.iter().find(|feature| feature.label == "Usage readings").unwrap();
        assert!(!usage.available, "OpenCode reports no usage");
        assert_eq!(usage.reason.as_deref(), Some("This adapter does not provide usage readings."));
        let claude = features(Harness::Claude);
        let compaction = claude.iter().find(|feature| feature.label == "Client control of native compaction").unwrap();
        assert!(!compaction.available);
        assert_eq!(compaction.reason.as_deref(), Some("Native compaction is not controlled through this adapter."));
        let opencode_compaction = opencode.iter().find(|feature| feature.label == "Client control of native compaction").unwrap();
        assert!(opencode_compaction.available, "OpenCode takes compaction through m4code");
        assert_eq!(opencode_compaction.status, "Supported");
    }

    #[test]
    fn a_harness_nobody_configured_has_every_model_ticked() {
        let mut settings = Settings {
            claude_models: vec![model("opus", "Opus"), model("haiku", "Haiku")],
            ..Settings::default()
        };
        let config = config_of(&settings, Harness::Claude, None);
        assert_eq!(config.picked, None, "no stored list reads as every model on");
        assert_eq!(config.models.len(), 2);
        settings.claude_picked = vec!["haiku".into()];
        let config = config_of(&settings, Harness::Claude, None);
        assert_eq!(config.picked, Some(vec!["haiku".into()]));
    }

    #[test]
    fn the_page_reads_the_settings_the_old_page_read() {
        // A real file, so the answer does not depend on whether this machine has the CLI installed.
        let pinned = tempfile::Builder::new().prefix("claude").suffix(".exe").tempfile().unwrap();
        let settings = Settings {
            enabled_harnesses: Some(vec![Harness::Claude, Harness::Codex]),
            chrome_default: true,
            claude_path: Some(pinned.path().to_path_buf()),
            limits: Limits::parse("dataviz, claude-api").unwrap(),
            claude_subagents: SubagentAccess { on: false, cross_harness: false, edits: true },
            ..Settings::default()
        };
        let config = config_of(&settings, Harness::Claude, Some("claude is not installed".into()));
        assert!(config.enabled);
        assert_eq!(config.problem.as_deref(), Some("claude is not installed"));
        let claude = config.claude.unwrap();
        assert!(claude.chrome);
        assert_eq!(claude.hidden_skills, "dataviz, claude-api");
        let pinned = pinned.path().to_string_lossy().into_owned();
        assert_eq!(claude.executable.as_deref(), Some(pinned.as_str()));
        assert_eq!(claude.found.as_deref(), Some(pinned.as_str()), "the pinned path is the one discovery answers");
        assert!(!config.delegation.on);
        assert!(config.delegation.refusal.is_none(), "Claude Code can be a subagent");
        assert!(config_of(&settings, Harness::Codex, None).enabled);
        assert!(!config_of(&settings, Harness::Antigravity, None).enabled, "Antigravity is not in the enabled list");
        assert!(config_of(&settings, Harness::Codex, None).claude.is_none(), "only Claude Code has Claude Code settings");
    }

    #[test]
    fn the_picker_lists_what_the_adapter_offers_then_what_it_dropped() {
        let mut subagents = CustomSubagents::default();
        *subagents.get_mut(Agent::Codex) = AgentChoice {
            catalog: vec![model("a", "A"), model("b", "B")],
            models: vec!["a".into(), "gone".into()],
            ..AgentChoice::default()
        };
        let settings = Settings { custom_subagents: subagents, ..Settings::default() };
        let rows = model_rows(&settings, Harness::Codex);
        let listed: Vec<(&str, bool, bool)> = rows.iter().map(|row| (row.id.as_str(), row.picked, row.offered)).collect();
        assert_eq!(listed, [("a", true, true), ("b", false, true), ("gone", true, false)]);
    }

    #[test]
    fn a_harness_that_reported_nothing_still_offers_its_adapters_models() {
        let settings = Settings::default();
        let rows = model_rows(&settings, Harness::Codex);
        assert_eq!(rows.len(), (Harness::Codex.adapter().default_models)().len());
        assert!(rows.iter().all(|row| row.picked && row.offered), "an untouched harness ticks all of them");
    }

    #[test]
    fn the_last_enabled_harness_cannot_be_switched_off() {
        let mut settings = Settings { enabled_harnesses: Some(vec![Harness::Claude]), ..Settings::default() };
        let err = apply(&mut settings, Harness::Claude, "enabled_harnesses", json!([])).unwrap_err();
        assert!(err.contains("At least one harness"), "{err}");
        apply(&mut settings, Harness::Claude, "enabled_harnesses", json!(["codex", "antigravity"])).unwrap();
        assert_eq!(settings.enabled_harnesses_list(), vec![Harness::Codex, Harness::Antigravity]);
    }

    #[test]
    fn the_one_delegation_switch_writes_both_directions() {
        let mut settings = Settings::default();
        apply(&mut settings, Harness::Claude, "claude_subagents.cross_harness", json!(false)).unwrap();
        assert!(!settings.claude_subagents.on);
        assert!(!settings.claude_subagents.cross_harness);
        apply(&mut settings, Harness::Claude, "claude_subagents.cross_harness", json!(true)).unwrap();
        assert!(settings.claude_subagents.on);
        assert!(settings.claude_subagents.cross_harness);
        apply(&mut settings, Harness::Codex, "custom_subagents.codex_cross_harness", json!(false)).unwrap();
        let access = settings.subagent_access(Harness::Codex);
        assert!(!access.on);
        assert!(!access.cross_harness);
        assert!(settings.subagent_access(Harness::OpenCode).cross_harness, "the other agents keep their own switch");
    }

    #[test]
    fn a_page_only_writes_its_own_harness_settings() {
        let mut settings = Settings::default();
        assert!(apply(&mut settings, Harness::Codex, "claude_path", json!("/bin/claude")).is_err());
        assert!(apply(&mut settings, Harness::Codex, "chrome_default", json!(true)).is_err());
        assert!(apply(&mut settings, Harness::Claude, "custom_subagents.codex_cross_harness", json!(true)).is_err());
        assert!(apply(&mut settings, Harness::Claude, "shell", json!("/bin/fish")).is_err(), "not this page's setting");
        assert!(apply(&mut settings, Harness::Claude, "claude_path", json!("/definitely/not/here")).is_err());
    }

    #[test]
    fn hidden_skills_are_parsed_by_the_pages_own_rule() {
        let mut settings = Settings::default();
        apply(&mut settings, Harness::Claude, "limits", json!("dataviz, claude-api")).unwrap();
        assert_eq!(settings.limits.text(), "dataviz, claude-api");
        let err = apply(&mut settings, Harness::Claude, "limits", json!("not a skill!")).unwrap_err();
        assert!(err.contains("is not a skill name"), "{err}");
        assert_eq!(settings.limits.text(), "dataviz, claude-api", "a refused list leaves the old one");
    }

    #[test]
    fn another_harness_page_cannot_write_claudes_subagent_switches() {
        let mut settings = Settings::default();
        for path in ["claude_subagents", "claude_subagents.on", "claude_subagents.edits"] {
            let value = if path == "claude_subagents" { json!({ "on": true, "edits": true }) } else { json!(true) };
            let err = apply(&mut settings, Harness::Codex, path, value).unwrap_err();
            assert!(err.contains("Claude Code settings") || err.contains("own page"), "{path}: {err}");
        }
        assert!(apply(&mut settings, Harness::Claude, "claude_subagents.on", json!(true)).is_ok());
    }

    #[test]
    fn a_catalog_a_session_reports_lands_where_the_page_reads_it() {
        let mut settings = Settings::default();
        apply(&mut settings, Harness::Claude, "claude_models", json!([{ "id": "opus", "name": "Opus" }])).unwrap();
        assert_eq!(settings.harness_models(Harness::Claude).len(), 1);
        apply(&mut settings, Harness::Codex, "custom_subagents.codex_catalog", json!([{ "id": "gpt", "name": "GPT" }])).unwrap();
        assert_eq!(settings.harness_models(Harness::Codex)[0].id, "gpt");
        let listed = config_of(&settings, Harness::Codex, None).models;
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "gpt");
        assert_eq!(listed[0].name, "GPT", "the page counts what the harness offers");
    }

    #[test]
    fn a_tick_list_is_stored_per_harness() {
        let mut settings = Settings::default();
        store_picked(&mut settings, Harness::Claude, vec!["opus".into()]);
        store_picked(&mut settings, Harness::Codex, vec!["gpt".into()]);
        assert_eq!(settings.picked_models(Harness::Claude).to_vec(), ["opus".to_string()]);
        assert_eq!(settings.picked_models(Harness::Codex).to_vec(), ["gpt".to_string()]);
        store_picked(&mut settings, Harness::Claude, vec![]);
        assert!(settings.picked_models(Harness::Claude).is_empty(), "no list is every model on");
    }
}
