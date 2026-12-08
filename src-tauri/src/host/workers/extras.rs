//! `skills.*` and `github.*`: the managed `SKILL.md` packages and the GitHub pane's lists (CONTRACT.md).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::github::cli::{self, Gh};
use crate::github::model::{self, Kind, State};
use crate::host::Host;
use crate::protocol::{ErrorCode, RpcError, SkillInfo};
use crate::skills::{self, InstalledSkill};

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "skills.list" => Ok(serde_json::to_value(skills_list(host))?),
        "skills.toggle" => skills_toggle(host, params).await,
        "github.list" => Ok(serde_json::to_value(github_list(host, params).await?)?),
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

// ---- GitHub -----------------------------------------------------------------------------------------------------

async fn github_list(host: &Arc<Host>, params: Value) -> Result<Vec<Value>, RpcError> {
    #[derive(Deserialize)]
    struct P { cwd: String, kind: String, state: Option<String> }
    let P { cwd, kind, state } = serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))?;
    let kind = match kind.as_str() {
        "issues" => Kind::Issue,
        "pulls" => Kind::Pull,
        other => return Err(RpcError::new(ErrorCode::BadRequest, format!("Kind must be issues or pulls, not {other}."))),
    };
    let filter = match state.as_deref() {
        None | Some("open") => "is:open",
        Some("closed") => "is:closed",
        Some(other) => return Err(RpcError::new(ErrorCode::BadRequest, format!("State must be open or closed, not {other}."))),
    };
    let cwd = PathBuf::from(&cwd);
    if !host.allowed_path(&cwd) {
        return Err(RpcError::new(ErrorCode::Forbidden, "That folder is outside the folders m4code may read."));
    }
    let listing = tokio::task::spawn_blocking(move || list_in(&cwd, kind, filter)).await
        .map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?;
    listing.map_err(|message| RpcError::new(ErrorCode::Failed, message))
}

/// The issues or pull requests of the folder's repository, newest first. Blocking: it runs `gh`.
fn list_in(cwd: &Path, kind: Kind, filter: &str) -> Result<Vec<Value>, String> {
    let executable = cli::locate().ok_or("GitHub needs the `gh` command, which is not installed.")?;
    let gh = Gh::new(executable, cwd.to_path_buf());
    let repo = gh.repo().map_err(explain)?;
    let query = model::scoped(&repo.full(), kind, filter);
    let data = gh.graphql(cli::LIST_QUERY, json!({ "q": query, "qa": query, "qb": query, "after": Value::Null })).map_err(explain)?;
    Ok(model::parse_page(&data).items.into_iter().map(|item| json!({
        "number": item.number,
        "title": item.title,
        "state": match item.state { State::Open => "open", State::Closed => "closed", State::Merged => "merged" },
        "author": item.author,
        "url": item.url,
        "updatedAt": item.updated * 1000,
    })).collect())
}

/// `gh`'s own wording is for a terminal; these are for the pane.
fn explain(error: cli::Error) -> String {
    match error.kind {
        cli::ErrKind::NoCli => "GitHub needs the `gh` command, which is not installed.".into(),
        cli::ErrKind::SignedOut => "Sign in to GitHub with `gh auth login` first.".into(),
        cli::ErrKind::NotGithub => "This folder has no GitHub repository.".into(),
        cli::ErrKind::Other => error.msg,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_listing_carries_what_the_pane_shows() {
        let data = json!({"search": {"issueCount": 1, "pageInfo": {"hasNextPage": false}, "nodes": [{
            "__typename": "PullRequest", "id": "1", "number": 7, "title": "Right sidebar", "state": "OPEN",
            "url": "https://github.com/o/r/pull/7", "updatedAt": "2026-05-01T10:00:00Z", "author": {"login": "m4rocks"},
            "createdAt": "2026-04-01T10:00:00Z", "merged": false,
        }, {
            "__typename": "Issue", "id": "2", "number": 9, "title": "Merged one", "state": "CLOSED",
            "url": "https://github.com/o/r/issues/9", "updatedAt": "2026-05-01T10:00:00Z", "author": {"login": "ghost"},
            "createdAt": "2026-04-01T10:00:00Z", "merged": false,
        }]}});
        let page = model::parse_page(&data);
        let rows: Vec<(u32, String, &str, String)> = page.items.into_iter().map(|item| (
            item.number,
            item.title,
            match item.state { State::Open => "open", State::Closed => "closed", State::Merged => "merged" },
            item.url,
        )).collect();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], (7, "Right sidebar".into(), "open", "https://github.com/o/r/pull/7".into()));
        assert_eq!(rows[1].2, "closed");
    }

    #[test]
    fn gh_failures_become_sentences() {
        let sentence = |kind| explain(cli::Error { kind, msg: "raw gh text".into() });
        assert!(sentence(cli::ErrKind::NoCli).contains("not installed"));
        assert!(sentence(cli::ErrKind::SignedOut).contains("gh auth login"));
        assert!(sentence(cli::ErrKind::NotGithub).contains("no GitHub repository"));
        assert_eq!(sentence(cli::ErrKind::Other), "raw gh text");
    }
}
