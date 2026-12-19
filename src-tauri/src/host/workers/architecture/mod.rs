//! `architecture.*`: the project's named components. A model (Settings → Sessions → Architecture model) proposes the
//! components from an outline of the scan; the scan decides which files each one owns and which imports connect them.
//! Maps are stored per repository, so every worktree of it shares one, under `settings_kv` scope `architecture`.
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

use super::files::{guarded, scan_throttled};
use crate::host::Host;
use crate::protocol::{Architecture, ArchitectureJob, ErrorCode, Event, RpcError};

mod digest;
mod tree;

use tree::{Resolved, Stored};

/// The mapping running for each project. One per project: a second click waits for the first.
static RUNNING: Mutex<BTreeMap<String, Option<String>>> = Mutex::new(BTreeMap::new());

/// Held around every read, change and write of a stored map, so a rename, a move and a finished mapping that land
/// together all keep their change.
static STORE: Mutex<()> = Mutex::new(());

const MODEL_TIMEOUT: Duration = Duration::from_secs(240);

/// Takes the project off `RUNNING` however the mapping ends, a panic included.
struct Running(String);

impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Params {
        root: String,
        #[serde(default)]
        component: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        path: Option<String>,
    }
    let params: Params = serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))?;
    let root = guarded(host, &params.root)?;
    let project = project_key(&root);
    let failed = |message: String| RpcError::new(ErrorCode::Failed, message);
    match method {
        "architecture.derive" => {
            derive(host, root, project, params.component)?;
            Ok(Value::Null)
        }
        "architecture.rename" => {
            let (id, name) = params.component.zip(params.name).ok_or_else(|| RpcError::new(ErrorCode::BadRequest, "Name a component and its new name."))?;
            change(host, &project, |stored| tree::rename(stored, &id, &name)).map_err(failed)?;
            Ok(Value::Null)
        }
        "architecture.assign" => {
            let (id, path) = params.component.zip(params.path).ok_or_else(|| RpcError::new(ErrorCode::BadRequest, "Name a component and a path."))?;
            let scan = scan_throttled(root).await.map_err(failed)?;
            change(host, &project, |stored| tree::assign(stored, &scan.files, &path, &id)).map_err(failed)?;
            Ok(Value::Null)
        }
        "architecture.export" => {
            let stored = load(host, &project);
            let scan = scan_throttled(root.clone()).await.map_err(failed)?;
            let written = blocking(move || {
                let resolved = tree::resolve(&stored, &scan.files);
                let folder = root.join(".m4code");
                std::fs::create_dir_all(&folder).map_err(|e| format!("Could not create .m4code: {e}"))?;
                let text = serde_json::to_string_pretty(&outline(&scan, &resolved, None, true)).map_err(|e| e.to_string())?;
                std::fs::write(folder.join("architecture.json"), text + "\n").map_err(|e| format!("Could not write the map: {e}"))?;
                Ok(".m4code/architecture.json".to_owned())
            }).await.map_err(failed)?;
            Ok(json!({ "path": written }))
        }
        _ => Err(super::unsupported(method)),
    }
}

/// CPU work over a whole scan, off the async workers.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

/// The repository's main checkout, so its worktrees share a map; the folder itself outside git.
fn project_key(root: &Path) -> String {
    let main = crate::git::worktree::main_checkout_of(root).unwrap_or_else(|| root.to_path_buf());
    crate::platform::path_key(&main)
}

fn load(host: &Host, project: &str) -> Stored {
    host.db.setting("architecture", project).and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default()
}

/// Read, change and write a stored map under `STORE`; nothing is written when `edit` fails.
fn change<T>(host: &Host, project: &str, edit: impl FnOnce(&mut Stored) -> Result<T, String>) -> Result<T, String> {
    let _held = STORE.lock().unwrap_or_else(|e| e.into_inner());
    let mut stored = load(host, project);
    let out = edit(&mut stored)?;
    let value = serde_json::to_value(&stored).map_err(|e| e.to_string())?;
    host.db.set_setting("architecture", project, &value);
    Ok(out)
}

/// Add the stored components, resolved against this scan, to a `files.architecture` reply.
pub(super) fn attach(host: &Host, root: &Path, scan: &mut Architecture) {
    let project = project_key(root);
    let resolved = tree::resolve(&load(host, &project), &scan.files);
    scan.components = resolved.components;
    scan.owners = resolved.owners;
    scan.job = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).get(&project).map(|component| ArchitectureJob::Running { component: component.clone() });
    scan.project = project;
}

fn derive(host: &Arc<Host>, root: PathBuf, project: String, component: Option<String>) -> Result<(), RpcError> {
    let model = host.settings().architecture_model
        .ok_or_else(|| RpcError::new(ErrorCode::Failed, "Choose an architecture model in Settings → Sessions first."))?;
    if let Some(id) = &component && !load(host, &project).components.iter().any(|n| n.id == *id) {
        return Err(RpcError::new(ErrorCode::NotFound, "That component is no longer in the map."));
    }
    let guard = {
        let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        if running.contains_key(&project) {
            return Err(RpcError::new(ErrorCode::Conflict, "This project is already being mapped."));
        }
        running.insert(project.clone(), component.clone());
        Running(project.clone())
    };
    host.publish(Event::Architecture { project: project.clone(), job: ArchitectureJob::Running { component: component.clone() } });
    let host = host.clone();
    tokio::spawn(async move {
        let result = map(&host, root, &project, component.clone(), &model).await;
        drop(guard);
        let job = match result {
            Ok(()) => ArchitectureJob::Finished { component },
            Err(message) => ArchitectureJob::Failed { component, message },
        };
        host.publish(Event::Architecture { project, job });
    });
    Ok(())
}

async fn map(host: &Arc<Host>, root: PathBuf, project: &str, scope: Option<String>, model: &crate::store::TextGenerationModel) -> Result<(), String> {
    let readme = tokio::fs::read_to_string(root.join("README.md")).await.ok().map(|text| text.chars().take(2000).collect::<String>());
    let name = root.file_name().map_or_else(|| "project".into(), |n| n.to_string_lossy().into_owned());
    let scan = Arc::new(scan_throttled(root).await?);
    if scan.files.is_empty() {
        return Err("No supported source files to map.".into());
    }
    let stored = load(host, project);
    let (outline_scan, outline_scope) = (scan.clone(), scope.clone());
    let prompt = blocking(move || {
        let resolved = tree::resolve(&stored, &outline_scan.files);
        let scope_index = match outline_scope.as_deref() {
            Some(id) => Some(resolved.index(id).ok_or("That component is no longer in the map.")?),
            None => None,
        };
        let level: Vec<&tree::Node> = stored.components.iter().filter(|n| n.parent.as_deref() == outline_scope.as_deref()).collect();
        let (pinned, existing): (Vec<&tree::Node>, Vec<&tree::Node>) = level.into_iter().partition(|n| n.pinned);
        Ok(digest::prompt(&digest::Request {
            project: &name,
            readme: readme.as_deref().filter(|_| outline_scope.is_none()),
            scan: &outline_scan,
            resolved: &resolved,
            scope: scope_index,
            existing: &existing,
            pinned: &pinned,
        }))
    }).await?;
    let reply = crate::harness::text_generation::complete(model, Vec::new(), digest::SYSTEM, &prompt, tokio::time::sleep(MODEL_TIMEOUT)).await?;
    // Apply to the map as it is now, under the store lock: a rename or move while the model worked is kept.
    let host = host.clone();
    let project = project.to_owned();
    blocking(move || change(&host, &project, |stored| {
        *stored = tree::apply(stored, &scan.files, scope.as_deref(), &reply)?;
        Ok(())
    })).await
}

/// The map as agents and the export read it: each component with its parent, purpose, size, and the imports to its
/// siblings. A sibling dependency counts the imports between files of the two subtrees, so it is the same number the
/// diagram shows at that level. `files` lists each component's own files, for the export and a single component.
fn outline(scan: &Architecture, resolved: &Resolved, only: Option<usize>, files: bool) -> Value {
    let count = resolved.components.len();
    let mut sizes = vec![0usize; count];
    let mut own: Vec<Vec<&str>> = vec![Vec::new(); count];
    let mut unassigned = Vec::new();
    for (file, owner) in resolved.owners.iter().enumerate() {
        for &c in resolved.chain(*owner) {
            sizes[c] += 1;
        }
        match owner {
            Some(o) => own[*o as usize].push(&scan.files[file]),
            None => unassigned.push(scan.files[file].as_str()),
        }
    }
    let mut depends: Vec<HashMap<usize, usize>> = vec![HashMap::new(); count];
    for import in &scan.imports {
        let a = resolved.chain(resolved.owners[import.from as usize]);
        let b = resolved.chain(resolved.owners[import.to as usize]);
        let split = tree::shared(a, b);
        if let (Some(&x), Some(&y)) = (a.get(split), b.get(split)) {
            *depends[x].entry(y).or_default() += 1;
        }
    }
    let mut used_by: Vec<HashMap<usize, usize>> = vec![HashMap::new(); count];
    for (from, targets) in depends.iter().enumerate() {
        for (&to, &n) in targets {
            used_by[to].insert(from, n);
        }
    }
    let list = |map: &HashMap<usize, usize>| {
        let mut list: Vec<_> = map.iter().map(|(&c, &n)| (n, resolved.components[c].id.as_str())).collect();
        list.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(b.1)));
        list.into_iter().map(|(n, id)| json!({ "id": id, "imports": n })).collect::<Vec<_>>()
    };
    let shown: Vec<usize> = match only {
        Some(c) => (0..count).filter(|&i| resolved.chain(Some(i as u32)).contains(&c)).collect(),
        None => (0..count).collect(),
    };
    let components: Vec<Value> = shown.iter().map(|&i| {
        let c = &resolved.components[i];
        let mut entry = json!({
            "id": c.id,
            "name": c.name,
            "purpose": c.purpose,
            "parent": c.parent.map(|p| resolved.components[p as usize].id.clone()),
            "files": sizes[i],
            "dependsOn": list(&depends[i]),
            "usedBy": list(&used_by[i]),
        });
        if files {
            entry["ownFiles"] = json!(own[i]);
        }
        entry
    }).collect();
    let mut out = json!({ "components": components, "unassignedFiles": unassigned.len() });
    if files && only.is_none() {
        out["unassigned"] = json!(unassigned);
    }
    out
}

/// What `architecture_lookup` says about a file or folder: every component that owns part of it, the deepest one that
/// holds all of it with its place in the tree, and how much of it no component claims.
fn lookup(scan: &Architecture, resolved: &Resolved, path: &str) -> Result<Value, String> {
    let folder = format!("{}/", path.trim_end_matches('/'));
    let owners: Vec<Option<u32>> = scan.files.iter().enumerate()
        .filter(|(_, f)| *f == path || f.starts_with(&folder))
        .map(|(i, _)| resolved.owners[i]).collect();
    if owners.is_empty() {
        return Err(format!("{path} is not a scanned source file or folder."));
    }
    let mut ids: Vec<&str> = owners.iter().flatten().map(|&o| resolved.components[o as usize].id.as_str()).collect();
    ids.sort();
    ids.dedup();
    let unassigned = owners.iter().filter(|o| o.is_none()).count();
    // The chain all the assigned files share; it ends at the component holding the whole path.
    let mut common: Option<&[usize]> = None;
    for &owner in owners.iter().flatten() {
        let chain = resolved.chain(Some(owner));
        common = Some(match common {
            None => chain,
            Some(shared) => &shared[..tree::shared(shared, chain)],
        });
    }
    let common = if unassigned > 0 { &[][..] } else { common.unwrap_or(&[]) };
    let chain: Vec<&str> = common.iter().map(|&c| resolved.components[c].id.as_str()).collect();
    let detail = common.last().map(|&c| outline(scan, resolved, Some(c), false)["components"][0].clone());
    Ok(json!({ "path": path, "files": owners.len(), "unassignedFiles": unassigned, "components": ids, "chain": chain, "component": detail }))
}

/// Whether the project containing `cwd` already has a saved architecture map.
pub fn has_map(host: &Host, cwd: &Path) -> bool {
    let Ok(root) = guarded(host, &cwd.to_string_lossy()) else { return false };
    !load(host, &project_key(&root)).components.is_empty()
}

/// `architecture_map` and `architecture_lookup` for an agent in session `asking`: the map of its own project.
pub async fn tool(host: &Arc<Host>, asking: &str, tool: &str, args: &Value) -> Result<String, String> {
    let thread = host.db.thread(asking).ok_or("m4code doesn't know this session.")?;
    let root = guarded(host, &thread.cwd).map_err(|e| e.message)?;
    let stored = load(host, &project_key(&root));
    if stored.components.is_empty() {
        return Err("This project has no architecture map yet. The user can map it in m4code's Architecture pane.".into());
    }
    let (tool, args) = (tool.to_owned(), args.clone());
    let scan = scan_throttled(root).await?;
    blocking(move || {
        let resolved = tree::resolve(&stored, &scan.files);
        let value = match tool.as_str() {
            "architecture_map" => match args["component"].as_str().filter(|s| !s.is_empty()) {
                Some(id) => {
                    let index = resolved.index(id).ok_or_else(|| format!("No component {id}. architecture_map lists the ids."))?;
                    outline(&scan, &resolved, Some(index), true)
                }
                None => outline(&scan, &resolved, None, false),
            },
            "architecture_lookup" => {
                let path = args["path"].as_str().map(|p| p.trim().trim_start_matches("./").replace('\\', "/")).filter(|p| !p.is_empty())
                    .ok_or("Give a path relative to the project root.")?;
                lookup(&scan, &resolved, &path)?
            }
            other => return Err(format!("m4code has no answer for {other}.")),
        };
        serde_json::to_string_pretty(&value).map_err(|e| e.to_string())
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::SourceImport;

    #[test]
    fn the_outline_counts_imports_between_siblings_and_lists_files() {
        let files = ["host/rpc.rs", "harness/runner.rs", "harness/claude.rs", "protocol.rs", "build.rs"];
        let stored: Stored = serde_json::from_value(json!({"components": [
            {"id": "host", "name": "Host", "purpose": "", "members": ["host/"]},
            {"id": "harness", "name": "Harness", "purpose": "", "members": ["harness/"]},
            {"id": "runner", "name": "Runner", "purpose": "", "parent": "harness", "members": ["harness/runner.rs"]},
            {"id": "claude", "name": "Claude", "purpose": "", "parent": "harness", "members": ["harness/claude.rs"]},
            {"id": "protocol", "name": "Protocol", "purpose": "", "members": ["protocol.rs"]},
        ]})).unwrap();
        let import = |from: u32, to: u32| SourceImport { from, to, line: 1, specifier: String::new() };
        let scan = Architecture {
            files: files.iter().map(|f| f.to_string()).collect(),
            imports: vec![import(0, 1), import(0, 2), import(1, 3), import(2, 1), import(4, 0)],
            ..Default::default()
        };
        let resolved = tree::resolve(&stored, &scan.files);
        let out = outline(&scan, &resolved, None, true);
        let find = |id: &str| out["components"].as_array().unwrap().iter().find(|c| c["id"] == id).unwrap().clone();
        // Two host imports land in the harness subtree: one arrow of two at the top level.
        assert_eq!(find("host")["dependsOn"], json!([{"id": "harness", "imports": 2}]));
        assert_eq!(find("harness")["dependsOn"], json!([{"id": "protocol", "imports": 1}]));
        assert_eq!(find("harness")["files"], 2);
        // Inside the harness, claude imports the runner; the unassigned build.rs adds no arrow.
        assert_eq!(find("claude")["dependsOn"], json!([{"id": "runner", "imports": 1}]));
        assert_eq!(find("runner")["parent"], "harness");
        assert_eq!((out["unassignedFiles"].clone(), out["unassigned"].clone()), (json!(1), json!(["build.rs"])));
        let one = outline(&scan, &resolved, Some(resolved.index("harness").unwrap()), true);
        let ids: Vec<&str> = one["components"].as_array().unwrap().iter().map(|c| c["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["harness", "runner", "claude"]);
        assert_eq!(one["components"][1]["ownFiles"], json!(["harness/runner.rs"]));
        // A folder spanning two sub-components is held by their parent, not by whichever file sorts first.
        let folder = lookup(&scan, &resolved, "harness").unwrap();
        assert_eq!((folder["components"].clone(), folder["chain"].clone()), (json!(["claude", "runner"]), json!(["harness"])));
        assert_eq!(folder["component"]["id"], "harness");
        assert_eq!(lookup(&scan, &resolved, "harness/claude.rs").unwrap()["chain"], json!(["harness", "claude"]));
        assert!(lookup(&scan, &resolved, "missing").is_err());
    }
}
