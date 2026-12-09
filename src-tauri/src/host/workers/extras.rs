//! `skills.*` and `github.*`: the managed `SKILL.md` packages and the GitHub pane's lists (CONTRACT.md).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;

use crate::host::Host;
use crate::protocol::{ErrorCode, RpcError, SkillInfo};
use crate::skills::{self, InstalledSkill};

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "skills.list" => Ok(serde_json::to_value(skills_list(host))?),
        "skills.toggle" => skills_toggle(host, params).await,
        other => Err(super::unsupported(other)),
    }
}

// ---- skills -----------------------------------------------------------------------------------------------------

fn skills_list(host: &Host) -> Vec<SkillInfo> {
    let config = host.settings().skills;
    let root = skills::skills_root();
    let mut listed: Vec<SkillInfo> = config.installed.iter().map(|skill| SkillInfo {
        name: skill.name.clone(),
        description: description(skill, &root),
        path: root.join(&skill.name).to_string_lossy().into_owned(),
        enabled: config.is_global(&skill.name),
    }).collect();
    listed.sort_by(|a, b| a.name.cmp(&b.name));
    listed
}

/// The description the skill's own `SKILL.md` carries, falling back to what the install recorded.
fn description(skill: &InstalledSkill, root: &Path) -> String {
    std::fs::read_to_string(root.join(&skill.name).join("SKILL.md")).ok()
        .and_then(|markdown| skills::parse_frontmatter(&markdown).1)
        .unwrap_or_else(|| skill.description.clone())
}

async fn skills_toggle(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P { name: String, enabled: bool }
    let P { name, enabled } = serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))?;
    let mut config = host.settings().skills;
    if !config.is_installed(&name) {
        return Err(RpcError::new(ErrorCode::NotFound, format!("There is no skill called {name}.")));
    }
    config.set_global(&name, enabled);
    host.set_setting("skills", serde_json::to_value(&config).map_err(RpcError::from)?)
        .map_err(|e| RpcError::new(ErrorCode::Failed, e))?;
    // Each harness reads its own `skills/` folder, so the toggles only take effect once the links are rebuilt.
    let settings = host.settings();
    let root = skills::skills_root();
    let projects: Vec<(String, PathBuf)> = host.db.projects().into_iter().map(|project| (project.id, PathBuf::from(project.path))).collect();
    tokio::task::spawn_blocking(move || {
        let Some(home) = crate::platform::home_dir() else { return };
        let active = skills::active_harnesses(&settings.enabled_harnesses_list(), settings.harness, &settings.custom_subagents, &home, None);
        for error in skills::sync_all(&root, &home, &active, &config, &projects) {
            tracing::warn!(%error, "could not sync skills");
        }
    }).await.map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?;
    Ok(Value::Null)
}
