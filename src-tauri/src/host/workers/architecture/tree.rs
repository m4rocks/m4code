//! The stored component tree, how it resolves against a scan, and the checks a model's proposal passes before it is
//! kept. A component names folders and files ("members"), never import edges: those are counted from the scan.
//!
//! Resolution is hierarchical. A file goes to the top-level component with the longest member that matches it, then
//! to that component's child with the longest match, and so on. A child can therefore only own files its parent owns,
//! and every level partitions the files, whatever a model proposed or the project has become since.
use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::protocol::Component;

/// The most components one level may hold; past it a map stops being a map.
const LEVEL_LIMIT: usize = 16;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(super) struct Stored {
    pub components: Vec<Node>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Node {
    pub id: String,
    pub name: String,
    pub purpose: String,
    #[serde(default)]
    pub parent: Option<String>,
    /// Folders (ending in `/`) and files, relative to the project root.
    pub members: Vec<String>,
    #[serde(default)]
    pub explored: bool,
    #[serde(default)]
    pub pinned: bool,
}

/// The tree against one scan: the components that own files, parents first, and each file's deepest owner.
pub(super) struct Resolved {
    pub components: Vec<Component>,
    pub owners: Vec<Option<u32>>,
}

impl Resolved {
    pub fn index(&self, id: &str) -> Option<usize> {
        self.components.iter().position(|c| c.id == id)
    }

    /// The component and its ancestors, root first.
    pub fn chain(&self, mut at: Option<u32>) -> Vec<usize> {
        let mut out = Vec::new();
        while let Some(index) = at {
            out.push(index as usize);
            at = self.components[index as usize].parent;
        }
        out.reverse();
        out
    }

    /// Whether `file` belongs to `scope` or one of its descendants; every file belongs to the whole project (`None`).
    pub fn within(&self, file: usize, scope: Option<usize>) -> bool {
        scope.is_none_or(|scope| self.chain(self.owners[file]).contains(&scope))
    }
}

fn matches(member: &str, file: &str) -> bool {
    if member.ends_with('/') { file.starts_with(member) } else { member == file }
}

/// The child that claims `file`: the longest matching member wins, the first child on a tie.
fn claim(nodes: &[Node], children: &[usize], file: &str) -> Option<usize> {
    let mut best: Option<(usize, usize)> = None;
    for &child in children {
        for member in &nodes[child].members {
            if matches(member, file) && best.is_none_or(|(_, length)| member.len() > length) {
                best = Some((child, member.len()));
            }
        }
    }
    best.map(|(child, _)| child)
}

pub(super) fn resolve(stored: &Stored, files: &[String]) -> Resolved {
    let nodes = &stored.components;
    let index: HashMap<&str, usize> = nodes.iter().enumerate().map(|(i, n)| (n.id.as_str(), i)).collect();
    // Children by parent node, with the top level in the last slot.
    let top = nodes.len();
    let mut children: Vec<Vec<usize>> = vec![Vec::new(); top + 1];
    for (i, node) in nodes.iter().enumerate() {
        match node.parent.as_deref() {
            None => children[top].push(i),
            Some(parent) => {
                // A node whose parent is gone is unreachable, and so is everything under it.
                if let Some(&p) = index.get(parent).filter(|&&p| p != i) {
                    children[p].push(i);
                }
            }
        }
    }
    let kids = |parent: Option<usize>| &children[parent.unwrap_or(top)];
    let mut deepest: Vec<Option<usize>> = Vec::with_capacity(files.len());
    let mut owned = vec![0usize; nodes.len()];
    for file in files {
        let mut owner = None;
        let mut level = kids(None);
        // Bounded by the node count, so a stored cycle cannot loop forever.
        for _ in 0..=top {
            let Some(child) = claim(nodes, level, file) else { break };
            owned[child] += 1;
            owner = Some(child);
            level = kids(Some(child));
        }
        deepest.push(owner);
    }
    // Parents before children, keeping the stored order among siblings; a node that owns nothing is left out.
    let mut order = Vec::new();
    let mut wire_index = vec![None; nodes.len()];
    let mut stack: Vec<(usize, Option<u32>)> = kids(None).iter().rev().map(|&n| (n, None)).collect();
    while let Some((node, parent)) = stack.pop() {
        if owned[node] == 0 {
            continue;
        }
        let index = order.len() as u32;
        wire_index[node] = Some(index);
        let n = &nodes[node];
        order.push(Component { id: n.id.clone(), name: n.name.clone(), purpose: n.purpose.clone(), parent, explored: n.explored, pinned: n.pinned });
        if order.len() <= top {
            stack.extend(kids(Some(node)).iter().rev().map(|&child| (child, Some(index))));
        }
    }
    Resolved { components: order, owners: deepest.into_iter().map(|o| o.and_then(|n| wire_index[n])).collect() }
}

#[derive(Deserialize)]
struct Proposal {
    components: Vec<Proposed>,
}

#[derive(Deserialize)]
struct Proposed {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    purpose: String,
    #[serde(default)]
    members: Vec<String>,
}

/// The JSON object in a model's reply, which may sit inside a code fence or follow a sentence.
fn parse(reply: &str) -> Result<Proposal, String> {
    let start = reply.find('{').ok_or("The model's reply held no JSON.")?;
    let end = reply.rfind('}').ok_or("The model's reply held no JSON.")?;
    serde_json::from_str(&reply[start..=end]).map_err(|e| format!("The model's reply was not the requested JSON: {e}"))
}

fn clean(text: &str, limit: usize) -> String {
    let text: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    text.chars().take(limit).collect()
}

pub(super) fn slug(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let out = out.trim_end_matches('-');
    out.chars().take(48).collect::<String>().trim_end_matches('-').to_owned()
}

/// A member as the scan knows it: a file in scope, or a folder holding at least one. `None` for anything else.
fn member(raw: &str, scope: &[&str]) -> Option<String> {
    let raw = raw.trim().replace('\\', "/");
    let raw = raw.trim_start_matches("./").trim_start_matches('/');
    if raw.is_empty() || raw.contains("..") {
        return None;
    }
    if !raw.ends_with('/') && scope.contains(&raw) {
        return Some(raw.to_owned());
    }
    let folder = format!("{}/", raw.trim_end_matches('/'));
    scope.iter().any(|f| f.starts_with(&folder)).then_some(folder)
}

/// Replace the children of `scope` (the whole project's top level when `None`) with a model's proposal. Pinned
/// components stay. A proposed part keeps an old id when it names it or owns at least half the same files, so the
/// subtree under it, a zoom position and an agent's reference all survive.
pub(super) fn apply(stored: &Stored, files: &[String], scope: Option<&str>, reply: &str) -> Result<Stored, String> {
    let resolved = resolve(stored, files);
    let scope_index = match scope {
        Some(id) => Some(resolved.index(id).ok_or("That component is no longer in the map.")?),
        None => None,
    };
    let in_scope: Vec<&str> = files.iter().enumerate().filter(|(i, _)| resolved.within(*i, scope_index)).map(|(_, f)| f.as_str()).collect();
    let replaced: Vec<&Node> = stored.components.iter().filter(|n| n.parent.as_deref() == scope && !n.pinned).collect();
    let pinned: Vec<&Node> = stored.components.iter().filter(|n| n.parent.as_deref() == scope && n.pinned).collect();
    // The files each replaced component owns now, to recognise it under a new name.
    let old_files: Vec<HashSet<&str>> = replaced.iter().map(|node| {
        let index = resolved.index(&node.id);
        files.iter().enumerate().filter(|(i, _)| index.is_some_and(|ix| resolved.within(*i, Some(ix)))).map(|(_, f)| f.as_str()).collect()
    }).collect();
    let replaced_ids: HashSet<&str> = replaced.iter().map(|n| n.id.as_str()).collect();
    let mut taken: HashSet<String> = stored.components.iter().filter(|n| !replaced_ids.contains(n.id.as_str())).map(|n| n.id.clone()).collect();
    let mut kept_old = HashSet::new();
    let mut fresh = Vec::new();
    for proposed in parse(reply)?.components.into_iter().take(LEVEL_LIMIT.saturating_sub(pinned.len())) {
        let name = clean(&proposed.name, 60);
        let mut members: Vec<String> = proposed.members.iter().filter_map(|m| member(m, &in_scope)).collect();
        members.dedup();
        if name.is_empty() || members.is_empty() {
            continue;
        }
        let claimed: HashSet<&str> = in_scope.iter().copied().filter(|f| members.iter().any(|m| matches(m, f))).collect();
        let named = slug(if proposed.id.trim().is_empty() { &name } else { &proposed.id });
        let similar = || {
            replaced.iter().zip(&old_files).filter(|(node, _)| !kept_old.contains(&node.id))
                .map(|(node, old)| (node.id.clone(), old.intersection(&claimed).count() as f64 / old.union(&claimed).count().max(1) as f64))
                .filter(|(_, overlap)| *overlap >= 0.5)
                .max_by(|a, b| a.1.total_cmp(&b.1))
                .map(|(id, _)| id)
        };
        let id = if replaced_ids.contains(named.as_str()) && !kept_old.contains(&named) { named } else { similar().unwrap_or(named) };
        if id.is_empty() {
            continue;
        }
        let id = if replaced_ids.contains(id.as_str()) && !kept_old.contains(&id) {
            kept_old.insert(id.clone());
            id
        } else {
            (1..).map(|n| if n == 1 { id.clone() } else { format!("{id}-{n}") })
                .find(|candidate| !taken.contains(candidate) && !replaced_ids.contains(candidate.as_str()))
                .unwrap_or(id)
        };
        taken.insert(id.clone());
        let explored = replaced.iter().find(|n| n.id == id).is_some_and(|n| n.explored);
        fresh.push(Node { id, name, purpose: clean(&proposed.purpose, 200), parent: scope.map(str::to_owned), members, explored, pinned: false });
    }
    // Keep everything outside the replaced level, minus the subtrees of components that did not come back.
    let gone: HashSet<&str> = replaced_ids.iter().copied().filter(|id| !kept_old.contains(*id)).collect();
    let mut dropped: HashSet<String> = gone.iter().map(|id| id.to_string()).collect();
    loop {
        let more: Vec<String> = stored.components.iter()
            .filter(|n| n.parent.as_ref().is_some_and(|p| dropped.contains(p)) && !dropped.contains(&n.id))
            .map(|n| n.id.clone()).collect();
        if more.is_empty() {
            break;
        }
        dropped.extend(more);
    }
    let mut next = Stored { components: Vec::new() };
    for node in &stored.components {
        if replaced_ids.contains(node.id.as_str()) || dropped.contains(&node.id) {
            continue;
        }
        let mut node = node.clone();
        if Some(node.id.as_str()) == scope {
            node.explored = true;
        }
        next.components.push(node);
    }
    let new_ids: Vec<String> = fresh.iter().map(|n| n.id.clone()).collect();
    next.components.extend(fresh);
    // A proposed part that ends up owning nothing (another part's longer member took its files) is not kept.
    let check = resolve(&next, files);
    let alive: HashSet<&str> = check.components.iter().map(|c| c.id.as_str()).collect();
    let survivors = new_ids.iter().filter(|id| alive.contains(id.as_str())).count();
    next.components.retain(|n| !new_ids.contains(&n.id) || alive.contains(n.id.as_str()));
    if scope.is_none() && survivors + pinned.len() < 2 {
        return Err("The model named fewer than two parts that match the project's files.".into());
    }
    Ok(next)
}

/// Name a component as the user wants it; mapping again keeps it as it is.
pub(super) fn rename(stored: &mut Stored, id: &str, name: &str, purpose: Option<&str>) -> Result<(), String> {
    let node = stored.components.iter_mut().find(|n| n.id == id).ok_or("That component is no longer in the map.")?;
    let name = clean(name, 60);
    if name.is_empty() {
        return Err("Give the component a name.".into());
    }
    node.name = name;
    if let Some(purpose) = purpose {
        node.purpose = clean(purpose, 200);
    }
    node.pinned = true;
    Ok(())
}

/// Move a file or folder to `id`: it becomes an exact member of the component and of each ancestor, so it wins at every
/// level on the way down, and it stops being an exact member anywhere else. The component is pinned.
pub(super) fn assign(stored: &mut Stored, files: &[String], path: &str, id: &str) -> Result<(), String> {
    let all: Vec<&str> = files.iter().map(String::as_str).collect();
    let path = member(path, &all).ok_or("That path is not a scanned file or folder.")?;
    let mut chain = Vec::new();
    let mut at = Some(id.to_owned());
    while let Some(current) = at {
        let node = stored.components.iter().find(|n| n.id == current).ok_or("That component is no longer in the map.")?;
        if chain.contains(&current) {
            return Err("The map has a loop.".into());
        }
        at = node.parent.clone();
        chain.push(current);
    }
    for node in &mut stored.components {
        node.members.retain(|m| *m != path);
        if chain.contains(&node.id) {
            node.members.push(path.clone());
        }
        if node.id == id {
            node.pinned = true;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn node(id: &str, parent: Option<&str>, members: &[&str]) -> Node {
        Node { id: id.into(), name: id.into(), purpose: String::new(), parent: parent.map(Into::into), members: files(members), explored: false, pinned: false }
    }

    fn owner_ids(resolved: &Resolved) -> Vec<Option<&str>> {
        resolved.owners.iter().map(|o| o.map(|i| resolved.components[i as usize].id.as_str())).collect()
    }

    #[test]
    fn children_only_split_their_parents_files_and_empty_components_drop() {
        let scan = files(&["src/host/rpc.rs", "src/host/session.rs", "src/harness/claude.rs", "src/lib.rs", "build.rs"]);
        let stored = Stored { components: vec![
            node("host", None, &["src/host/"]),
            node("harness", None, &["src/harness/", "src/lib.rs"]),
            // Claims the harness folder too, but only within the host's files, so it gets just rpc.rs.
            node("rpc", Some("host"), &["src/host/rpc.rs", "src/harness/"]),
            node("empty", None, &["docs/"]),
            node("orphan", Some("gone"), &["build.rs"]),
        ] };
        let resolved = resolve(&stored, &scan);
        assert_eq!(resolved.components.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["host", "rpc", "harness"]);
        assert_eq!(resolved.components[1].parent, Some(0));
        assert_eq!(owner_ids(&resolved), [Some("rpc"), Some("host"), Some("harness"), Some("harness"), None]);
    }

    #[test]
    fn a_proposal_is_checked_against_the_scan_and_keeps_ids_and_pins() {
        let scan = files(&["src/a/x.rs", "src/a/y.rs", "src/b/z.rs", "src/c.rs"]);
        let mut old_a = node("alpha", None, &["src/a/"]);
        old_a.explored = true;
        let mut pinned = node("cee", None, &["src/c.rs"]);
        pinned.pinned = true;
        let stored = Stored { components: vec![old_a, node("inner", Some("alpha"), &["src/a/x.rs"]), node("beta", None, &["src/b/"]), pinned] };
        let reply = r#"Here you go:
```json
{"components": [
  {"id": "Core Parts", "name": "Core", "purpose": "The   core.", "members": ["./src/a", "src/missing/", "../etc/"]},
  {"name": "Bee", "members": ["src/b/z.rs"]},
  {"name": "Ghost", "members": ["nowhere/"]},
  {"name": "cee", "members": ["src/c.rs"]}
]}
```"#;
        let next = apply(&stored, &scan, None, reply).unwrap();
        let ids: Vec<&str> = next.components.iter().map(|n| n.id.as_str()).collect();
        // "Core" owns alpha's files, so it keeps alpha's id and its child; "beta" matches by files too.
        // The pinned "cee" stays, so the proposal's own "cee" takes a new id and, owning nothing, is dropped.
        assert_eq!(ids, ["inner", "cee", "alpha", "beta"]);
        let core = next.components.iter().find(|n| n.id == "alpha").unwrap();
        assert_eq!((core.name.as_str(), core.purpose.as_str(), core.members.as_slice(), core.explored), ("Core", "The core.", &["src/a/".to_string()][..], true));
        // With the pinned part, one real part would do; a part that matches nothing does not count.
        assert!(apply(&stored, &scan, None, r#"{"components":[{"name":"Only","members":["nowhere/"]}]}"#).is_err());
        assert!(apply(&stored, &scan, None, "no json").is_err());
    }

    #[test]
    fn zooming_replaces_only_that_components_children() {
        let scan = files(&["src/a/x.rs", "src/a/y.rs", "src/b/z.rs"]);
        let stored = Stored { components: vec![node("alpha", None, &["src/a/"]), node("beta", None, &["src/b/"]), node("old", Some("alpha"), &["src/a/x.rs"])] };
        let reply = r#"{"components":[{"name":"Ex","members":["src/a/x.rs","src/b/z.rs"]},{"name":"Why","members":["src/a/y.rs"]}]}"#;
        let next = apply(&stored, &scan, Some("alpha"), reply).unwrap();
        let resolved = resolve(&next, &scan);
        // "Ex" claimed a file outside alpha; that member is dropped, and "old" is recognised by its files.
        assert_eq!(owner_ids(&resolved), [Some("old"), Some("why"), Some("beta")]);
        assert!(next.components.iter().find(|n| n.id == "alpha").unwrap().explored);
        assert_eq!(next.components.iter().find(|n| n.id == "old").unwrap().name, "Ex");
    }

    #[test]
    fn moving_a_file_wins_at_every_level_and_pins() {
        let scan = files(&["src/a/x.rs", "src/b/y.rs"]);
        let mut stored = Stored { components: vec![node("a", None, &["src/a/"]), node("b", None, &["src/b/"]), node("b1", Some("b"), &["src/b/"])] };
        assign(&mut stored, &scan, "src/a/x.rs", "b1").unwrap();
        assert_eq!(owner_ids(&resolve(&stored, &scan)), [Some("b1"), Some("b1")]);
        assert!(stored.components[2].pinned);
        assert!(assign(&mut stored, &scan, "nope.rs", "b").is_err());
        rename(&mut stored, "a", "  Alpha  Team ", None).unwrap();
        assert_eq!((stored.components[0].name.as_str(), stored.components[0].pinned), ("Alpha Team", true));
    }

    #[test]
    fn slugs_are_plain() {
        assert_eq!(slug("Session Host (RPC)!"), "session-host-rpc");
        assert_eq!(slug("  --  "), "");
    }
}
