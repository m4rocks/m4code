//! `skills.*`: managed `SKILL.md` packages, `skills.sh` catalog, global and per-project toggles, and harness sync (CONTRACT.md).

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use serde::Deserialize;
use serde_json::Value;
use tokio::sync::Mutex;

use crate::harness::Harness;
use crate::host::Host;
use crate::protocol::{ErrorCode, RepoSkillInfo, RpcError, SkillCatalogEntry, SkillInfo, SkillsUpdateResult};
use crate::skills::registry::{self, CatalogEntry};
use crate::skills::{self, CatalogStatus, InstalledSkill, SkillsConfig};

/// Serializes skill writes and symlink syncs so concurrent RPCs cannot race on `Settings.skills` or harness dirs.
fn write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "skills.list" => skills_list(host, params),
        "skills.repo" => skills_repo(host, params).await,
        "skills.catalog" => skills_catalog(params).await,
        "skills.toggle" => skills_toggle(host, params).await,
        "skills.install" => skills_install(host, params).await,
        "skills.installRepo" => skills_install_repo(host, params).await,
        "skills.update" => skills_update(host, params).await,
        "skills.uninstall" => skills_uninstall(host, params).await,
        other => Err(super::unsupported(other)),
    }
}

fn skills_root(host: &Host) -> PathBuf {
    host.data.join("skills")
}

fn bad_params(error: serde_json::Error) -> RpcError {
    RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {error}"))
}

fn parse<T: for<'de> Deserialize<'de>>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(bad_params)
}

fn skill_info(skill: &InstalledSkill, config: &SkillsConfig, root: &Path, project_id: Option<&str>) -> SkillInfo {
    let global_enabled = config.is_global(&skill.name);
    let enabled = match project_id {
        Some(id) => config.is_project(id, &skill.name),
        None => global_enabled,
    };
    SkillInfo {
        name: skill.name.clone(),
        source: skill.source.clone(),
        skill_id: skill.skill_id.clone(),
        description: description(skill, root),
        path: root.join(&skill.name).to_string_lossy().into_owned(),
        enabled,
        global_enabled,
    }
}

/// The description the skill's own `SKILL.md` carries, falling back to what the install recorded.
fn description(skill: &InstalledSkill, root: &Path) -> String {
    std::fs::read_to_string(root.join(&skill.name).join("SKILL.md"))
        .ok()
        .and_then(|markdown| skills::parse_frontmatter(&markdown).1)
        .unwrap_or_else(|| skill.description.clone())
}

fn to_catalog_wire(entry: CatalogEntry) -> SkillCatalogEntry {
    SkillCatalogEntry {
        source: entry.source,
        skill_id: entry.skill_id,
        name: entry.name,
        installs: entry.installs,
        is_official: entry.is_official,
    }
}

fn from_catalog_wire(entry: SkillCatalogEntry) -> CatalogEntry {
    CatalogEntry {
        source: entry.source,
        skill_id: entry.skill_id,
        name: entry.name,
        installs: entry.installs,
        is_official: entry.is_official,
    }
}

fn resolve_project_id(host: &Host, project_id: Option<String>) -> Option<String> {
    let id = project_id.filter(|id| !id.is_empty())?;
    host.db.projects().into_iter().any(|p| p.id == id).then_some(id)
}

async fn sync_links(host: &Host, config: &SkillsConfig, extra: Option<Harness>) -> Result<(), RpcError> {
    // Each harness reads its own `skills/` folder, so changes only take effect once the links are rebuilt.
    let settings = host.settings();
    let root = skills_root(host);
    let config = config.clone();
    let projects: Vec<(String, PathBuf)> =
        host.db.projects().into_iter().map(|project| (project.id, PathBuf::from(project.path))).collect();
    tokio::task::spawn_blocking(move || {
        let Some(home) = crate::platform::home_dir() else { return };
        let active = skills::active_harnesses(
            &settings.enabled_harnesses_list(),
            settings.harness,
            &settings.custom_subagents,
            &home,
            extra,
        );
        for error in skills::sync_all(&root, &home, &active, &config, &projects) {
            tracing::warn!(%error, "could not sync skills");
        }
    })
    .await
    .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))
}

async fn save_and_sync(host: &Host, config: &SkillsConfig) -> Result<(), RpcError> {
    host.set_setting("skills", serde_json::to_value(config).map_err(RpcError::from)?)
        .map_err(|e| RpcError::new(ErrorCode::Failed, e))?;
    sync_links(host, config, None).await
}

/// Reconciles skill symlinks in the background when harnesses, projects or sessions change.
/// Skips spawning work when no managed skills, toggles or shared `.agents/skills` folders exist.
pub fn sync_skills_background(host: Arc<Host>, extra: Option<Harness>) {
    let config = host.settings().skills;
    let has_shared = host.db.projects().into_iter().any(|p| PathBuf::from(p.path).join(".agents/skills").is_dir());
    if config.installed.is_empty() && config.global_enabled.is_empty() && config.project_enabled.is_empty() && !has_shared {
        return;
    }
    tokio::spawn(async move {
        let _guard = write_lock().lock().await;
        let current = host.settings().skills;
        if let Err(error) = sync_links(&host, &current, extra).await {
            tracing::warn!(error = %error.message, "could not sync skills");
        }
    });
}

fn skills_list(host: &Host, params: Value) -> Result<Value, RpcError> {
    #[derive(Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct P {
        #[serde(default)]
        project_id: Option<String>,
    }
    let P { project_id } = if params.is_null() { P::default() } else { parse(params)? };
    let scoped = resolve_project_id(host, project_id);
    let config = host.settings().skills;
    let root = skills_root(host);
    let mut listed: Vec<SkillInfo> =
        config.installed.iter().map(|skill| skill_info(skill, &config, &root, scoped.as_deref())).collect();
    listed.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(serde_json::to_value(listed)?)
}

async fn skills_repo(host: &Host, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct P {
        project_id: String,
    }
    let P { project_id } = parse(params)?;
    let Some(project) = host.db.projects().into_iter().find(|p| p.id == project_id) else {
        return Err(RpcError::new(ErrorCode::NotFound, "Project not found."));
    };
    let root = skills_root(host);
    let path = PathBuf::from(project.path);
    let found = tokio::task::spawn_blocking(move || skills::repo_skills(&root, &path))
        .await
        .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?;
    let wire: Vec<RepoSkillInfo> = found
        .into_iter()
        .map(|skill| RepoSkillInfo {
            name: skill.name,
            description: skill.description,
            folder: skill.folder.to_string_lossy().into_owned(),
        })
        .collect();
    Ok(serde_json::to_value(wire)?)
}

async fn skills_catalog(params: Value) -> Result<Value, RpcError> {
    #[derive(Default, Deserialize)]
    struct P {
        #[serde(default)]
        query: Option<String>,
    }
    let P { query } = if params.is_null() { P::default() } else { parse(params)? };
    let trimmed = query.as_deref().map(str::trim).unwrap_or("").to_string();
    let entries = tokio::task::spawn_blocking(move || {
        if trimmed.is_empty() {
            registry::popular()
        } else {
            registry::search(&trimmed)
        }
    })
    .await
    .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
    .map_err(|e| RpcError::new(ErrorCode::Failed, e))?;
    let wire: Vec<SkillCatalogEntry> = entries.into_iter().map(to_catalog_wire).collect();
    Ok(serde_json::to_value(wire)?)
}

async fn skills_toggle(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct P {
        name: String,
        enabled: bool,
        #[serde(default)]
        project_id: Option<String>,
    }
    let P { name, enabled, project_id } = parse(params)?;
    let _guard = write_lock().lock().await;
    let mut config = host.settings().skills;
    if !config.is_installed(&name) {
        return Err(RpcError::new(ErrorCode::NotFound, format!("There is no skill called {name}.")));
    }
    match project_id.filter(|id| !id.is_empty()) {
        Some(id) => {
            if !host.db.projects().into_iter().any(|p| p.id == id) {
                return Err(RpcError::new(ErrorCode::NotFound, "Project not found."));
            }
            config.set_project(&id, &name, enabled);
        }
        None => {
            config.set_global(&name, enabled);
            if let Some(skill) = config.installed.iter().find(|s| s.name == name).cloned() {
                crate::host::peers::record_skill_upsert(host, &skill, enabled);
            }
        }
    }
    save_and_sync(host, &config).await?;
    crate::host::peers::schedule_push(host.clone());
    Ok(Value::Null)
}

async fn skills_install(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct P {
        entry: SkillCatalogEntry,
        #[serde(default)]
        project_id: Option<String>,
    }
    let P { entry, project_id } = parse(params)?;
    let catalog = from_catalog_wire(entry);
    let _guard = write_lock().lock().await;
    let existing = host.settings().skills;
    match existing.catalog_status(&catalog) {
        CatalogStatus::Installed => {
            return Err(RpcError::new(ErrorCode::BadRequest, "This skill is already installed."));
        }
        CatalogStatus::NameInUse(source) => {
            return Err(RpcError::new(
                ErrorCode::BadRequest,
                format!("A skill with this name is already installed from {source}."),
            ));
        }
        CatalogStatus::Available => {}
    }
    let root = skills_root(host);
    let root_for_task = root.clone();
    let installed = tokio::task::spawn_blocking(move || registry::install_from_github(&root_for_task, &catalog))
        .await
        .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
        .map_err(|e| RpcError::new(ErrorCode::Failed, e))?;

    let scoped = resolve_project_id(host, project_id);
    let mut config = host.settings().skills;
    let name = installed.name.clone();
    config.upsert(installed.clone());
    match &scoped {
        Some(id) => config.set_project(id, &name, true),
        None => config.set_global(&name, true),
    }
    crate::host::peers::record_skill_upsert(host, &installed, config.is_global(&name));
    save_and_sync(host, &config).await?;
    crate::host::peers::schedule_push(host.clone());
    Ok(serde_json::to_value(skill_info(&installed, &config, &root, scoped.as_deref()))?)
}

async fn skills_install_repo(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct P {
        source: String,
        #[serde(default)]
        project_id: Option<String>,
    }
    let P { source, project_id } = parse(params)?;
    let _guard = write_lock().lock().await;
    let root = skills_root(host);
    let root_for_task = root.clone();
    let existing = host.settings().skills.installed;
    let installed =
        tokio::task::spawn_blocking(move || registry::install_repo_from_github(&root_for_task, &source, &existing))
            .await
            .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
            .map_err(|e| RpcError::new(ErrorCode::Failed, e))?;

    let scoped = resolve_project_id(host, project_id);
    let mut config = host.settings().skills;
    for skill in &installed {
        config.upsert(skill.clone());
        match &scoped {
            Some(id) => config.set_project(id, &skill.name, true),
            None => config.set_global(&skill.name, true),
        }
        crate::host::peers::record_skill_upsert(host, skill, config.is_global(&skill.name));
    }
    save_and_sync(host, &config).await?;
    crate::host::peers::schedule_push(host.clone());
    let wire: Vec<SkillInfo> =
        installed.iter().map(|skill| skill_info(skill, &config, &root, scoped.as_deref())).collect();
    Ok(serde_json::to_value(wire)?)
}

async fn skills_update(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        names: Vec<String>,
    }
    let P { names } = parse(params)?;
    let _guard = write_lock().lock().await;
    let entries: Vec<(String, CatalogEntry)> = host
        .settings()
        .skills
        .installed
        .iter()
        .filter(|s| names.contains(&s.name))
        .map(|s| (s.name.clone(), s.catalog_entry()))
        .collect();
    if entries.is_empty() {
        return Ok(serde_json::to_value(SkillsUpdateResult { updated: 0, failures: Vec::new() })?);
    }
    let root = skills_root(host);
    let results = tokio::task::spawn_blocking(move || {
        entries.into_iter().map(|(name, entry)| (name, registry::install_from_github(&root, &entry))).collect::<Vec<_>>()
    })
    .await
    .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?;

    let mut config = host.settings().skills;
    let mut updated = 0u32;
    let mut failures = Vec::new();
    for (name, result) in results {
        match result {
            Ok(skill) if config.is_installed(&skill.name) => {
                let global = config.is_global(&skill.name);
                config.upsert(skill.clone());
                crate::host::peers::record_skill_upsert(host, &skill, global);
                updated += 1;
            }
            Ok(_) => {}
            Err(why) => failures.push(format!("{name}: {why}")),
        }
    }
    if updated > 0 {
        save_and_sync(host, &config).await?;
        crate::host::peers::schedule_push(host.clone());
    }
    Ok(serde_json::to_value(SkillsUpdateResult { updated, failures })?)
}

async fn skills_uninstall(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        name: String,
    }
    let P { name } = parse(params)?;
    let _guard = write_lock().lock().await;
    let mut config = host.settings().skills;
    if !config.remove(&name) {
        return Err(RpcError::new(ErrorCode::NotFound, format!("There is no skill called {name}.")));
    }
    crate::host::peers::record_skill_remove(host, &name);
    host.set_setting("skills", serde_json::to_value(&config).map_err(RpcError::from)?)
        .map_err(|e| RpcError::new(ErrorCode::Failed, e))?;
    crate::host::peers::schedule_push(host.clone());

    let root = skills_root(host);
    let projects: Vec<PathBuf> = host.db.projects().into_iter().map(|p| PathBuf::from(p.path)).collect();
    let cleanup = tokio::task::spawn_blocking(move || {
        let Some(home) = crate::platform::home_dir() else {
            return Err(std::io::Error::other("home directory not found"));
        };
        skills::uninstall(&root, &home, &name, &projects)
    })
    .await
    .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?;

    if let Err(error) = cleanup {
        return Err(RpcError::new(ErrorCode::Failed, format!("Removed from settings, but cleanup failed: {error}")));
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn test_host() -> (tempfile::TempDir, Arc<Host>) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        (dir, host)
    }

    fn seed_skill(host: &Host, name: &str, source: &str) {
        let skill_dir = skills_root(host).join(name);
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), format!("---\nname: {name}\ndescription: Desc for {name}\n---\nBody\n")).unwrap();
        let mut config = host.settings().skills;
        config.upsert(InstalledSkill {
            name: name.into(),
            source: source.into(),
            skill_id: name.into(),
            description: "fallback".into(),
            installed_at: 1,
        });
        host.set_setting("skills", serde_json::to_value(&config).unwrap()).unwrap();
    }

    #[tokio::test]
    async fn skills_list_and_toggle_respect_global_and_project_scopes() {
        let (dir, host) = test_host();
        let project_dir = dir.path().join("proj");
        std::fs::create_dir_all(&project_dir).unwrap();
        let project_id = host.db.add_project(project_dir.to_string_lossy().as_ref(), "proj", true).unwrap();
        seed_skill(&host, "alpha", "owner/repo");

        // Toggle global on, project still off but reports globalEnabled = true.
        call(&host, "skills.toggle", json!({"name": "alpha", "enabled": true})).await.unwrap();
        let global: Vec<SkillInfo> = serde_json::from_value(call(&host, "skills.list", json!({})).await.unwrap()).unwrap();
        assert_eq!(global.len(), 1);
        assert!(global[0].enabled);
        assert!(global[0].global_enabled);
        assert_eq!(global[0].description, "Desc for alpha");

        let scoped: Vec<SkillInfo> =
            serde_json::from_value(call(&host, "skills.list", json!({"projectId": project_id})).await.unwrap()).unwrap();
        assert!(!scoped[0].enabled);
        assert!(scoped[0].global_enabled);

        // Toggle project on.
        call(&host, "skills.toggle", json!({"name": "alpha", "enabled": true, "projectId": project_id})).await.unwrap();
        let scoped: Vec<SkillInfo> =
            serde_json::from_value(call(&host, "skills.list", json!({"projectId": project_id})).await.unwrap()).unwrap();
        assert!(scoped[0].enabled);

        // Uninstall removes both settings and stored folder.
        call(&host, "skills.uninstall", json!({"name": "alpha"})).await.unwrap();
        assert!(!skills_root(&host).join("alpha").exists());
        let after: Vec<SkillInfo> = serde_json::from_value(call(&host, "skills.list", json!({})).await.unwrap()).unwrap();
        assert!(after.is_empty());
    }

    #[tokio::test]
    async fn skills_repo_lists_skills_shipped_by_project() {
        let (dir, host) = test_host();
        let project_dir = dir.path().join("repo-proj");
        let skill_dir = project_dir.join(".claude/skills/local-skill");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), "---\nname: local-skill\ndescription: Shipped in repo\n---\n").unwrap();
        let project_id = host.db.add_project(project_dir.to_string_lossy().as_ref(), "repo-proj", true).unwrap();

        let found: Vec<RepoSkillInfo> =
            serde_json::from_value(call(&host, "skills.repo", json!({"projectId": project_id})).await.unwrap()).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "local-skill");
        assert_eq!(found[0].description, "Shipped in repo");
    }
}
