//! Managed `SKILL.md` packages: canonical storage inside m4code's data folder, global and per-project toggles, and
//! symlink syncing into each active harness's expected skills folder.

pub mod registry;

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::harness::subagents::CustomSubagents;
use crate::harness::Harness;
use crate::platform::{is_same_or_under, link_dir, remove_dir_link};

/// One installed skill package stored under `skills_root()/<name>/`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstalledSkill {
    /// Folder name in `skills_root()` and in each harness's `skills/` directory.
    pub name: String,
    /// `owner/repo` on GitHub.
    pub source: String,
    /// Identifier on `skills.sh` (often equal to `name`).
    pub skill_id: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub installed_at: i64,
}

impl InstalledSkill {
    /// The catalog entry that installs this skill again, so updating reuses the install path and lands in the same
    /// folder (`folder_name()` prefers `name`, which is already a valid folder name).
    pub fn catalog_entry(&self) -> registry::CatalogEntry {
        registry::CatalogEntry {
            source: self.source.clone(),
            skill_id: self.skill_id.clone(),
            name: self.name.clone(),
            installs: 0,
            is_official: false,
        }
    }
}

/// A skill the project's repository ships itself, such as `.claude/skills/<name>/SKILL.md`. m4code only lists these.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RepoSkill {
    pub name: String,
    pub description: String,
    /// Skills folder relative to the project root, such as `.claude/skills`.
    pub folder: PathBuf,
}

/// Persisted skill state (stored in `Settings.skills`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillsConfig {
    #[serde(default)]
    pub installed: Vec<InstalledSkill>,
    /// Skill names enabled globally across active harnesses.
    #[serde(default)]
    pub global_enabled: Vec<String>,
    /// Skill names enabled per project, keyed by `Project.id`.
    #[serde(default)]
    pub project_enabled: BTreeMap<String, Vec<String>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CatalogStatus<'a> {
    Available,
    Installed,
    NameInUse(&'a str),
}

pub fn catalog_status<'a>(installed: &'a [InstalledSkill], entry: &registry::CatalogEntry) -> CatalogStatus<'a> {
    if installed.iter().any(|skill| skill.source.eq_ignore_ascii_case(&entry.source) && skill.skill_id == entry.skill_id) {
        return CatalogStatus::Installed;
    }
    entry.folder_name()
        .and_then(|folder| installed.iter().find(|skill| skill.name.eq_ignore_ascii_case(folder)))
        .map_or(CatalogStatus::Available, |skill| CatalogStatus::NameInUse(&skill.source))
}

impl SkillsConfig {
    pub fn catalog_status(&self, entry: &registry::CatalogEntry) -> CatalogStatus<'_> {
        catalog_status(&self.installed, entry)
    }

    pub fn is_installed(&self, name: &str) -> bool {
        self.installed.iter().any(|s| s.name == name)
    }

    pub fn is_global(&self, name: &str) -> bool {
        self.global_enabled.iter().any(|n| n == name)
    }

    pub fn is_project(&self, project_id: &str, name: &str) -> bool {
        self.project_enabled.get(project_id).is_some_and(|list| list.iter().any(|n| n == name))
    }

    /// Insert or update an installed skill record, sorted alphabetically by name.
    pub fn upsert(&mut self, skill: InstalledSkill) {
        if let Some(existing) = self.installed.iter_mut().find(|s| s.name == skill.name) {
            *existing = skill;
        } else {
            self.installed.push(skill);
            self.installed.sort_by(|a, b| a.name.cmp(&b.name));
        }
    }

    pub fn set_global(&mut self, name: &str, on: bool) {
        set_flag(&mut self.global_enabled, name, on);
    }

    pub fn set_project(&mut self, project_id: &str, name: &str, on: bool) {
        let entry = self.project_enabled.entry(project_id.to_string()).or_default();
        set_flag(entry, name, on);
        if entry.is_empty() {
            self.project_enabled.remove(project_id);
        }
    }

    /// Remove an installed skill and every global or per-project toggle referencing it.
    pub fn remove(&mut self, name: &str) -> bool {
        let before = self.installed.len();
        self.installed.retain(|s| s.name != name);
        self.global_enabled.retain(|n| n != name);
        for list in self.project_enabled.values_mut() {
            list.retain(|n| n != name);
        }
        self.project_enabled.retain(|_, list| !list.is_empty());
        self.installed.len() != before
    }
}

fn set_flag(list: &mut Vec<String>, name: &str, on: bool) {
    if on {
        if !list.iter().any(|n| n == name) {
            list.push(name.to_string());
            list.sort();
        }
    } else {
        list.retain(|n| n != name);
    }
}

/// Safe skill folder name: non-empty, ASCII alphanumeric plus `-`, `_`, `.`, starting with alphanumeric, no `..`.
pub fn valid_skill_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.contains("..")
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Safe GitHub `owner/repo` string.
pub fn valid_source(source: &str) -> bool {
    let Some((owner, repo)) = source.split_once('/') else { return false };
    !repo.contains('/') && valid_repo_segment(owner) && valid_repo_segment(repo)
}

fn valid_repo_segment(part: &str) -> bool {
    !part.is_empty()
        && part.len() <= 100
        && part != "."
        && part != ".."
        && !part.contains("..")
        && part.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Extract `(name, description)` from a `SKILL.md`'s leading YAML frontmatter block (`--- ... ---`).
/// Handles single-line values (quoted or unquoted) and folded/literal multiline blocks (`>`, `>-`, `|`, `|-`).
pub fn parse_frontmatter(markdown: &str) -> (Option<String>, Option<String>) {
    let text = markdown.strip_prefix('\u{feff}').unwrap_or(markdown);
    let mut lines = text.lines();
    if lines.next().map(str::trim) != Some("---") {
        return (None, None);
    }
    let mut frontmatter: Vec<&str> = lines.collect();
    let Some(end) = frontmatter.iter().position(|line| matches!(line.trim(), "---" | "...")) else { return (None, None) };
    frontmatter.truncate(end);
    let mut name = None;
    let mut description = None;
    let mut i = 0;
    while i < frontmatter.len() {
        let line = frontmatter[i];
        i += 1;
        if line.starts_with(char::is_whitespace) || line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let Some((key, rest)) = line.split_once(':') else { continue };
        let key = key.trim();
        let val = rest.trim();
        let parsed = if matches!(val, ">" | ">-" | ">+" | "|" | "|-" | "|+") {
            let mut parts: Vec<&str> = Vec::new();
            while let Some(next) = frontmatter.get(i).filter(|next| next.starts_with(char::is_whitespace) || next.is_empty()) {
                parts.extend(Some(next.trim()).filter(|text| !text.is_empty()));
                i += 1;
            }
            parts.join(" ")
        } else {
            unquote_yaml(val).to_string()
        };
        if parsed.is_empty() {
            continue;
        }
        match key {
            "name" => name = Some(parsed),
            "description" => description = Some(parsed),
            _ => {}
        }
    }
    (name, description)
}

fn unquote_yaml(raw: &str) -> &str {
    ['"', '\''].into_iter().find_map(|quote| raw.strip_prefix(quote)?.strip_suffix(quote)).unwrap_or(raw)
}

/// Global skills directory that `harness` reads automatically.
fn global_skills_dir(harness: Harness, home: &Path) -> PathBuf {
    (harness.adapter().global_skills)(home)
}

/// Per-project skills directory that `harness` reads automatically.
fn project_skills_dir(harness: Harness, project: &Path) -> PathBuf {
    project.join(harness.adapter().project_skills)
}

/// Harnesses that should receive synced skills: every harness enabled in Settings → Harnesses, any harness turned on
/// as a subagent, any harness explicitly requested, and any harness whose config folder already exists on disk.
pub fn active_harnesses(enabled: &[Harness], default: Harness, subagents: &CustomSubagents, home: &Path, extra: Option<Harness>) -> Vec<Harness> {
    Harness::registered()
        .filter(|&h| {
            enabled.contains(&h)
                || h == default
                || extra == Some(h)
                || h.agent().is_some_and(|agent| subagents.get(agent).on)
                || (h.adapter().config_root)(home).exists()
        })
        .collect()
}

/// Marker file placed inside m4code-managed copied skill directories (used for harnesses whose discovery skips
/// symlinks/junctions, such as Antigravity). Stores the canonical `store_root` path so user-owned folders are never
/// mistaken for m4code-managed copies.
const MANAGED_COPY_MARKER: &str = ".m4code-skill-managed";

/// Sibling m4code app folder names under the shared vendor directory (`m4rocks/`) so dev and release builds
/// recognize and migrate each other's managed skill links and copies.
const SIBLING_APP_DIRS: &[&str] = &["m4code", "m4code Dev"];

/// Candidate canonical `skills/` roots owned by m4code: `store_root` itself, plus sibling dev/release `m4rocks/`
/// skill roots when `store_root` follows the standard `<vendor>/<app>/data/skills` layout.
fn managed_store_roots(store_root: &Path) -> Vec<PathBuf> {
    let mut roots = vec![store_root.to_path_buf()];
    if store_root.file_name().and_then(|n| n.to_str()) == Some("skills")
        && let Some(data_dir) = store_root.parent()
        && data_dir.file_name().and_then(|n| n.to_str()) == Some("data")
        && let Some(app_dir) = data_dir.parent()
        && let Some(app_name) = app_dir.file_name().and_then(|n| n.to_str())
        && SIBLING_APP_DIRS.contains(&app_name)
        && let Some(vendor_dir) = app_dir.parent()
    {
        for sibling in SIBLING_APP_DIRS {
            if *sibling != app_name {
                roots.push(vendor_dir.join(sibling).join("data").join("skills"));
            }
        }
    }
    // macOS and Linux ProjectDirs layouts do not include the Windows `data` suffix.
    if let Some(app_dir) = store_root.parent()
        && let Some(app_name) = app_dir.file_name().and_then(|n| n.to_str())
        && ["m4code", "m4code-Dev", "m4code-dev"].contains(&app_name)
        && let Some(parent) = app_dir.parent()
    {
        for sibling in ["m4code", "m4code-Dev", "m4code-dev"] {
            roots.push(parent.join(sibling).join("skills"));
        }
    }
    roots
}

/// Whether `link` is a symlink/junction created by m4code (including sibling dev/release builds) that points inside
/// `store_root`. Also matches dangling links whose target path lies under a managed store root.
fn is_managed_link(link: &Path, store_root: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(link) else { return false };
    if !meta.file_type().is_symlink() {
        return false;
    }
    let Ok(target) = fs::read_link(link) else { return false };
    let resolved = if target.is_absolute() {
        target
    } else {
        link.parent().unwrap_or(Path::new("")).join(target)
    };
    managed_store_roots(store_root).iter().any(|root| {
        is_same_or_under(&resolved, root) || same_on_disk(&resolved, root, is_same_or_under)
    })
}

/// Whether `dir` is a real directory copied and managed by m4code (including sibling dev/release builds).
fn is_managed_copy(dir: &Path, store_root: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(dir) else { return false };
    if !meta.file_type().is_dir() {
        return false;
    }
    let Ok(recorded) = fs::read_to_string(dir.join(MANAGED_COPY_MARKER)) else { return false };
    let recorded = PathBuf::from(recorded.trim());
    managed_store_roots(store_root).iter().any(|root| {
        (is_same_or_under(&recorded, root) && is_same_or_under(root, &recorded)) || same_on_disk(&recorded, root, |a, b| a == b)
    })
}

/// `same` for where the two paths lead once links are followed; false when either does not exist.
fn same_on_disk(path: &Path, root: &Path, same: fn(&Path, &Path) -> bool) -> bool {
    matches!((fs::canonicalize(path), fs::canonicalize(root)), (Ok(path), Ok(root)) if same(&path, &root))
}

fn is_managed_entry(path: &Path, store_root: &Path) -> bool {
    is_managed_link(path, store_root) || is_managed_copy(path, store_root)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        if name == ".git" || name == MANAGED_COPY_MARKER {
            continue;
        }
        let from = entry.path();
        let to = dst.join(&name);
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if file_type.is_file() {
            fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

fn write_managed_copy(src: &Path, dst: &Path, store_root: &Path) -> io::Result<()> {
    if dst.exists() {
        fs::remove_dir_all(dst)?;
    }
    copy_dir_recursive(src, dst)?;
    fs::write(dst.join(MANAGED_COPY_MARKER), store_root.to_string_lossy().as_bytes())
}

/// Bring `target_dir` in line with `wanted`, the names of the packages it takes from `source_root`. `tidy` sees every
/// entry already there, with the package it should come from while that is wanted, and removes what no longer belongs;
/// `place` puts one package at its path unless something is there that must stay. Returns the last error.
fn reconcile(
    source_root: &Path,
    target_dir: &Path,
    wanted: &[String],
    mut tidy: impl FnMut(&Path, Option<PathBuf>) -> io::Result<()>,
    mut place: impl FnMut(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    let mut result = Ok(());
    let mut note = |step: io::Result<()>| if step.is_err() { result = step };
    if target_dir.is_dir() {
        for entry in fs::read_dir(target_dir)?.flatten() {
            let name = entry.file_name();
            let source = name.to_str().filter(|name| wanted.iter().any(|w| w == name)).map(|name| source_root.join(name));
            note(tidy(&entry.path(), source));
        }
    }
    for name in wanted.iter().filter(|name| valid_skill_name(name)) {
        let source = source_root.join(name);
        if is_package(&source) {
            note(fs::create_dir_all(target_dir).and_then(|()| place(&source, &target_dir.join(name))));
        }
    }
    result
}

fn is_package(dir: &Path) -> bool {
    dir.join("SKILL.md").is_file()
}

/// Make the entries m4code manages in `target_dir` match `enabled` exactly: links into `store_root`, or real copies
/// for a harness whose skill scan skips links (`copies_skills`). An entry of the other kind is replaced. User-owned
/// folders, and links pointing outside `store_root`, are never touched.
pub fn sync_dir(copies: bool, store_root: &Path, target_dir: &Path, enabled: &[String]) -> io::Result<()> {
    reconcile(
        store_root,
        target_dir,
        enabled,
        |path, source| {
            if is_managed_link(path, store_root) {
                let keep = !copies && source.is_some_and(|source| fs::read_link(path).ok() == Some(source)) && is_package(path);
                if keep { Ok(()) } else { remove_dir_link(path) }
            } else if is_managed_copy(path, store_root) {
                let keep = copies && source.is_some_and(|source| is_package(&source));
                if keep { Ok(()) } else { fs::remove_dir_all(path) }
            } else {
                Ok(())
            }
        },
        |source, path| {
            let taken = fs::symlink_metadata(path).is_ok();
            if !copies {
                if taken { Ok(()) } else { link_dir(source, path) }
            } else if taken && !is_managed_copy(path, store_root) {
                Ok(())
            } else {
                write_managed_copy(source, path, store_root)
            }
        },
    )
}

/// Track shared `.agents/skills` symlinks that m4code itself created so we never prune repo-owned symlinks.
fn shared_links_manifest(store_root: &Path) -> PathBuf {
    store_root.join(".shared-links.json")
}

fn load_shared_links(store_root: &Path) -> std::collections::HashSet<PathBuf> {
    fs::read_to_string(shared_links_manifest(store_root))
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<PathBuf>>(&s).ok())
        .map(|v| v.into_iter().collect())
        .unwrap_or_default()
}

fn save_shared_links(store_root: &Path, links: &std::collections::HashSet<PathBuf>) {
    let mut sorted: Vec<&PathBuf> = links.iter().collect();
    sorted.sort();
    if let Ok(text) = serde_json::to_string(&sorted) {
        let _ = crate::datadir::write_atomic(&shared_links_manifest(store_root), &text);
    }
}

fn sync_shared_dir(shared_root: &Path, target_dir: &Path, wanted: &[String], managed: &mut std::collections::HashSet<PathBuf>) -> io::Result<()> {
    let managed = std::cell::RefCell::new(managed);
    reconcile(
        shared_root,
        target_dir,
        wanted,
        |path, source| {
            if managed.borrow().contains(path) && !source.is_some_and(|source| is_package(&source)) {
                remove_dir_link(path)?;
                managed.borrow_mut().remove(path);
            }
            Ok(())
        },
        |source, path| {
            if fs::symlink_metadata(path).is_err() {
                link_dir(source, path)?;
                managed.borrow_mut().insert(path.to_path_buf());
            }
            Ok(())
        },
    )
}

/// Sync global and per-project skills into every active harness (and prune stale m4code links from inactive ones).
/// Repo skills placed in the shared `.agents/skills` folder are also projected into other active harnesses' project
/// skill folders so every model sees the same project skills without duplicating files or pruning repo-owned symlinks.
/// Returns human-readable error strings for any directories that failed to sync.
pub fn sync_all(store_root: &Path, home: &Path, active: &[Harness], config: &SkillsConfig, projects: &[(String, PathBuf)]) -> Vec<String> {
    let mut errors = Vec::new();
    for harness in Harness::registered() {
        let dir = global_skills_dir(harness, home);
        let wanted = if active.contains(&harness) { config.global_enabled.as_slice() } else { &[] };
        if let Err(e) = sync_dir(harness.adapter().copies_skills, store_root, &dir, wanted) {
            errors.push(format!("{} global skills: {e}", harness.name()));
        }
    }
    if let Err(e) = sync_dir(false, store_root, &home.join(".codex/skills"), &[]) {
        errors.push(format!("Codex legacy global skills: {e}"));
    }
    let mut managed_shared = load_shared_links(store_root);
    let initial_shared = managed_shared.clone();
    for (project_id, project_path) in projects {
        if !project_path.is_dir() {
            continue;
        }
        if let Err(e) = sync_dir(false, store_root, &project_path.join(".codex/skills"), &[]) {
            errors.push(format!("Codex legacy skills in {}: {e}", project_path.display()));
        }
        let project_wanted = config.project_enabled.get(project_id).map_or(&[][..], Vec::as_slice);
        let shared_root = project_path.join(".agents/skills");
        let shared_repo_skills: Vec<String> = fs::read_dir(&shared_root)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|entry| !is_managed_entry(&entry.path(), store_root) && is_package(&entry.path()))
            .filter_map(|entry| entry.file_name().into_string().ok().filter(|name| valid_skill_name(name)))
            .collect();
        let mut synced = std::collections::HashSet::new();
        for harness in Harness::registered() {
            let dir = project_skills_dir(harness, project_path);
            if !synced.insert(dir.clone()) { continue; }
            let sharing: Vec<_> = Harness::registered().filter(|h| project_skills_dir(*h, project_path) == dir).collect();
            let enabled = sharing.iter().any(|h| active.contains(h));
            let writer = sharing.iter().copied().find(|h| active.contains(h) && h.adapter().copies_skills).unwrap_or(harness);
            let wanted = if enabled { project_wanted } else { &[] };
            if let Err(e) = sync_dir(writer.adapter().copies_skills, store_root, &dir, wanted) {
                errors.push(format!("{} skills in {}: {e}", harness.name(), project_path.display()));
            }
            if dir != shared_root {
                let shared_wanted = if enabled { shared_repo_skills.as_slice() } else { &[] };
                if let Err(e) = sync_shared_dir(&shared_root, &dir, shared_wanted, &mut managed_shared) {
                    errors.push(format!("{} shared repo skills in {}: {e}", harness.name(), project_path.display()));
                }
            }
        }
    }
    if managed_shared != initial_shared {
        save_shared_links(store_root, &managed_shared);
    }
    errors
}

/// Skills the repository at `project` ships in any harness's project skills folder. m4code's own symlinks/copies from
/// `store_root` or `.agents/skills` are left out so each skill appears once.
pub fn repo_skills(store_root: &Path, project: &Path) -> Vec<RepoSkill> {
    let shared_root = project.join(".agents/skills");
    let mut found = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut dirs: Vec<PathBuf> = vec![shared_root.clone()];
    for harness in Harness::registered() {
        let dir = project_skills_dir(harness, project);
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    for dir in dirs {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        let folder = dir.strip_prefix(project).unwrap_or(&dir).to_path_buf();
        for entry in entries.flatten() {
            let path = entry.path();
            if is_managed_entry(&path, store_root) || (dir != shared_root && is_managed_link(&path, &shared_root)) {
                continue;
            }
            let Ok(skill_md) = fs::read_to_string(path.join("SKILL.md")) else { continue };
            let name = entry.file_name().to_string_lossy().into_owned();
            if !seen.insert(name.clone()) {
                continue;
            }
            let (_, description) = parse_frontmatter(&skill_md);
            found.push(RepoSkill {
                name,
                description: description.unwrap_or_default(),
                folder: folder.clone(),
            });
        }
    }
    found.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.folder.cmp(&b.folder)));
    found
}

/// Remove every m4code-managed link or copy for `name` (globally and in `projects`) and delete its folder in `store_root`.
pub fn uninstall(store_root: &Path, home: &Path, name: &str, projects: &[PathBuf]) -> io::Result<()> {
    if !valid_skill_name(name) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid skill name"));
    }
    for harness in Harness::registered() {
        let dirs = projects.iter().map(|project| project_skills_dir(harness, project)).chain([global_skills_dir(harness, home)]);
        for entry in dirs.map(|dir| dir.join(name)) {
            if is_managed_link(&entry, store_root) {
                let _ = remove_dir_link(&entry);
            } else if is_managed_copy(&entry, store_root) {
                let _ = fs::remove_dir_all(&entry);
            }
        }
    }
    let dir = store_root.join(name);
    if dir.exists() {
        fs::remove_dir_all(&dir)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_skill(root: &Path, name: &str) -> PathBuf {
        let dir = root.join(name);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("SKILL.md"), format!("---\nname: {name}\ndescription: Test skill\n---\n# {name}\n")).unwrap();
        dir
    }

    #[test]
    fn valid_names_and_sources_reject_traversal() {
        assert!(valid_skill_name("agent-browser"));
        assert!(valid_skill_name("my_skill.v2"));
        assert!(!valid_skill_name(""));
        assert!(!valid_skill_name(".."));
        assert!(!valid_skill_name("../etc"));
        assert!(!valid_skill_name("a/b"));
        assert!(!valid_skill_name(".hidden"));

        assert!(valid_source("vercel-labs/agent-browser"));
        assert!(!valid_source("no-slash"));
        assert!(!valid_source("a/b/c"));
        assert!(!valid_source("../evil"));
        assert!(!valid_source("owner/.."));
    }

    #[test]
    fn sync_links_only_active_harnesses_and_never_touches_user_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("store");
        let home = tmp.path().join("home");
        let project = tmp.path().join("proj");
        fs::create_dir_all(&project).unwrap();
        write_skill(&store, "alpha");
        write_skill(&store, "beta");

        let user_skill = global_skills_dir(Harness::Claude, &home).join("hand-made");
        fs::create_dir_all(&user_skill).unwrap();
        fs::write(user_skill.join("SKILL.md"), "user").unwrap();

        let mut cfg = SkillsConfig::default();
        cfg.set_global("alpha", true);
        cfg.set_project("p1", "beta", true);

        let mut active = vec![Harness::Claude, Harness::Antigravity];
        // An explicit VIBE_HOME may point outside the temporary home.
        if global_skills_dir(Harness::Vibe, &home) == home.join(".vibe/skills") {
            active.push(Harness::Vibe);
        }
        assert!(sync_all(&store, &home, &active, &cfg, &[("p1".into(), project.clone())]).is_empty());
        assert!(global_skills_dir(Harness::Claude, &home).join("alpha/SKILL.md").is_file());
        assert!(project_skills_dir(Harness::Claude, &project).join("beta/SKILL.md").is_file());
        if active.contains(&Harness::Vibe) {
            assert!(home.join(".vibe/skills/alpha/SKILL.md").is_file());
            assert!(project.join(".vibe/skills/beta/SKILL.md").is_file());
        }
        assert!(!global_skills_dir(Harness::Codex, &home).exists());
        assert_eq!(fs::read_to_string(user_skill.join("SKILL.md")).unwrap(), "user");

        cfg.set_global("alpha", false);
        assert!(sync_all(&store, &home, &active, &cfg, &[("p1".into(), project.clone())]).is_empty());
        assert!(fs::symlink_metadata(global_skills_dir(Harness::Claude, &home).join("alpha")).is_err());
        assert!(store.join("alpha/SKILL.md").is_file());
        assert!(user_skill.join("SKILL.md").is_file());

        uninstall(&store, &home, "beta", std::slice::from_ref(&project)).unwrap();
        assert!(fs::symlink_metadata(project_skills_dir(Harness::Claude, &project).join("beta")).is_err());
        assert!(!store.join("beta").exists());
    }

    #[test]
    fn antigravity_uses_real_copied_dirs_and_migrates_legacy_links() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("store");
        let home = tmp.path().join("home");
        let project = tmp.path().join("proj");
        fs::create_dir_all(&project).unwrap();
        write_skill(&store, "autonomy");

        let agy_global = global_skills_dir(Harness::Antigravity, &home);
        fs::create_dir_all(&agy_global).unwrap();
        let legacy_link = agy_global.join("autonomy");
        link_dir(&store.join("autonomy"), &legacy_link).unwrap();

        let mut cfg = SkillsConfig::default();
        cfg.set_global("autonomy", true);
        cfg.set_project("p1", "autonomy", true);
        assert!(sync_all(&store, &home, &[Harness::Antigravity], &cfg, &[("p1".into(), project.clone())]).is_empty());

        let global_meta = fs::symlink_metadata(&legacy_link).unwrap();
        assert!(global_meta.file_type().is_dir() && !global_meta.file_type().is_symlink());
        assert!(is_managed_copy(&legacy_link, &store));
        assert!(repo_skills(&store, &project).is_empty());
    }
}
