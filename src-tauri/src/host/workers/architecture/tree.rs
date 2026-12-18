//! The stored component tree, how it resolves against a scan, and the checks a model's proposal passes before it is
//! kept. A component names folders and files ("members"), never import edges: those are counted from the scan.
//!
//! Resolution is hierarchical. A file goes to the top-level component with the longest member that matches it, then
//! to that component's child with the longest match, and so on. A child can therefore only own files its parent owns,
//! and every level partitions the files, whatever a model proposed or the project has become since. Two things the
//! user decided come first: a file or folder they moved goes straight to its component, and among siblings a
//! component they named (pinned) keeps every file it matches.
use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::protocol::Component;

/// The most components one level may hold; past it a map stops being a map.
const LEVEL_LIMIT: usize = 16;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(super) struct Stored {
    pub components: Vec<Node>,
    /// Files and folders the user moved, to the id of the component that owns them. The longest matching path wins;
    /// a move to a component that is gone is ignored.
    #[serde(default)]
    pub moves: BTreeMap<String, String>,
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
    /// Each component and its ancestors, root first.
    chains: Vec<Vec<usize>>,
    /// The files whose owner the user chose.
    pub moved: Vec<bool>,
}

impl Resolved {
    pub fn index(&self, id: &str) -> Option<usize> {
        self.components.iter().position(|c| c.id == id)
    }

    /// The component and its ancestors, root first; empty for none.
    pub fn chain(&self, at: Option<u32>) -> &[usize] {
        at.map_or(&[], |index| &self.chains[index as usize])
    }

    /// Whether `file` belongs to `scope` or one of its descendants; every file belongs to the whole project (`None`).
    pub fn within(&self, file: usize, scope: Option<usize>) -> bool {
        let Some(scope) = scope else { return true };
        let mut at = self.owners[file];
        while let Some(index) = at {
            if index as usize == scope {
                return true;
            }
            at = self.components[index as usize].parent;
        }
        false
    }
}

/// The files a mapping of `scope` may hand out: those under it, minus files the user moved and files a pinned
/// component at that level owns. The outline shows only these, and a proposal can only claim these.
pub(super) fn open_files(resolved: &Resolved, scope: Option<usize>, pinned: &HashSet<&str>) -> Vec<usize> {
    let depth = scope.map_or(0, |s| resolved.chain(Some(s as u32)).len());
    (0..resolved.owners.len())
        .filter(|&i| resolved.within(i, scope) && !resolved.moved[i])
        .filter(|&i| resolved.chain(resolved.owners[i]).get(depth).is_none_or(|&c| !pinned.contains(resolved.components[c].id.as_str())))
        .collect()
}

/// How many leading components two chains share.
pub(super) fn shared(a: &[usize], b: &[usize]) -> usize {
    a.iter().zip(b).take_while(|(x, y)| x == y).count()
}

fn matches(member: &str, file: &str) -> bool {
    if member.ends_with('/') { file.starts_with(member) } else { member == file }
}

/// The child that claims `file`: a pinned child that matches it at all, otherwise the longest matching member, the
/// first child on a tie.
fn claim(nodes: &[Node], children: &[usize], file: &str) -> Option<usize> {
    let mut best: Option<(bool, usize, usize)> = None;
    for &child in children {
        for member in &nodes[child].members {
            let rank = (nodes[child].pinned, member.len());
            if matches(member, file) && best.is_none_or(|(pinned, length, _)| rank > (pinned, length)) {
                best = Some((rank.0, rank.1, child));
            }
        }
    }
    best.map(|(_, _, child)| child)
}

/// The longest moved path that covers `file`.
fn moved_to<'a>(moves: &'a BTreeMap<String, String>, file: &str) -> Option<&'a str> {
    moves.iter().filter(|(path, _)| matches(path, file)).max_by_key(|(path, _)| path.len()).map(|(_, id)| id.as_str())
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
    // Each reachable node's chain from the top, for moves, which skip the descent.
    let mut node_chain: Vec<Option<Vec<usize>>> = vec![None; nodes.len()];
    let mut walk: Vec<(usize, Vec<usize>)> = kids(None).iter().map(|&n| (n, vec![n])).collect();
    while let Some((node, chain)) = walk.pop() {
        if node_chain[node].is_some() || chain.len() > top {
            continue;
        }
        walk.extend(kids(Some(node)).iter().map(|&child| (child, [chain.as_slice(), &[child]].concat())));
        node_chain[node] = Some(chain);
    }
    let mut deepest: Vec<Option<usize>> = Vec::with_capacity(files.len());
    let mut moved = Vec::with_capacity(files.len());
    let mut owned = vec![0usize; nodes.len()];
    for file in files {
        let target = moved_to(&stored.moves, file).and_then(|id| index.get(id)).and_then(|&n| node_chain[n].as_ref());
        moved.push(target.is_some());
        if let Some(chain) = target {
            for &n in chain {
                owned[n] += 1;
            }
            deepest.push(chain.last().copied());
            continue;
        }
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
    let mut chains: Vec<Vec<usize>> = Vec::new();
    let mut wire_index = vec![None; nodes.len()];
    let mut stack: Vec<(usize, Option<u32>)> = kids(None).iter().rev().map(|&n| (n, None)).collect();
    while let Some((node, parent)) = stack.pop() {
        if owned[node] == 0 || wire_index[node].is_some() {
            continue;
        }
        let index = order.len() as u32;
        wire_index[node] = Some(index);
        let n = &nodes[node];
        order.push(Component { id: n.id.clone(), name: n.name.clone(), purpose: n.purpose.clone(), parent, explored: n.explored, pinned: n.pinned });
        let mut chain = parent.map_or_else(Vec::new, |p| chains[p as usize].clone());
        chain.push(index as usize);
        chains.push(chain);
        stack.extend(kids(Some(node)).iter().rev().map(|&child| (child, Some(index))));
    }
    Resolved { components: order, owners: deepest.into_iter().map(|o| o.and_then(|n| wire_index[n])).collect(), chains, moved }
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

/// Lowercase ASCII letters, digits and dashes; a name with none of them (in another script, say) becomes `component`.
pub(super) fn slug(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let out: String = out.trim_end_matches('-').chars().take(48).collect();
    let out = out.trim_end_matches('-');
    if out.is_empty() { "component".into() } else { out.to_owned() }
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

/// Drop nodes whose parent is gone, and everything under them, so a reused id never picks up a stale subtree.
fn prune_orphans(stored: &mut Stored) {
    loop {
        let ids: HashSet<String> = stored.components.iter().map(|n| n.id.clone()).collect();
        let before = stored.components.len();
        stored.components.retain(|n| n.parent.as_ref().is_none_or(|p| ids.contains(p)));
        if stored.components.len() == before {
            break;
        }
    }
    let ids: HashSet<&str> = stored.components.iter().map(|n| n.id.as_str()).collect();
    stored.moves.retain(|_, id| ids.contains(id.as_str()));
}

/// Replace the children of `scope` (the whole project's top level when `None`) with a model's proposal. Pinned
/// components and moved files stay as they are and are out of the proposal's reach. A proposed part keeps an old id
/// when it names it or owns at least half the same files, best matches first, so the subtree under it, a zoom
/// position and an agent's reference all survive.
pub(super) fn apply(stored: &Stored, files: &[String], scope: Option<&str>, reply: &str) -> Result<Stored, String> {
    let resolved = resolve(stored, files);
    let scope_index = match scope {
        Some(id) => Some(resolved.index(id).ok_or("That component is no longer in the map.")?),
        None => None,
    };
    let depth = scope_index.map_or(0, |s| resolved.chain(Some(s as u32)).len());
    let pinned: Vec<&Node> = stored.components.iter().filter(|n| n.parent.as_deref() == scope && n.pinned).collect();
    let pinned_ids: HashSet<&str> = pinned.iter().map(|n| n.id.as_str()).collect();
    // The component at this level that owns a file now, by wire index.
    let at_level = |file: usize| resolved.chain(resolved.owners[file]).get(depth).copied();
    let in_scope = open_files(&resolved, scope_index, &pinned_ids);
    let scope_paths: Vec<&str> = in_scope.iter().map(|&i| files[i].as_str()).collect();
    let replaced: Vec<&Node> = stored.components.iter().filter(|n| n.parent.as_deref() == scope && !n.pinned).collect();
    let replaced_ids: HashSet<&str> = replaced.iter().map(|n| n.id.as_str()).collect();
    // The files each replaced component owns now, in one pass.
    let mut old_files: HashMap<&str, HashSet<usize>> = HashMap::new();
    for &file in &in_scope {
        if let Some(c) = at_level(file) && replaced_ids.contains(resolved.components[c].id.as_str()) {
            old_files.entry(resolved.components[c].id.as_str()).or_default().insert(file);
        }
    }

    struct Draft { name: String, purpose: String, members: Vec<String>, named: String, files: HashSet<usize> }
    let mut drafts: Vec<Draft> = Vec::new();
    for proposed in parse(reply)?.components {
        // Only parts that name something count towards the level's limit.
        if drafts.len() + pinned.len() >= LEVEL_LIMIT {
            break;
        }
        let name = clean(&proposed.name, 60);
        let mut seen = HashSet::new();
        let members: Vec<String> = proposed.members.iter().filter_map(|m| member(m, &scope_paths)).filter(|m| seen.insert(m.clone())).collect();
        if name.is_empty() || members.is_empty() {
            continue;
        }
        let named = slug(if proposed.id.trim().is_empty() { &name } else { &proposed.id });
        drafts.push(Draft { name, purpose: clean(&proposed.purpose, 200), members, named, files: HashSet::new() });
    }
    // What each proposed part would own once its siblings take their longer members: the sets ids are matched on.
    for &file in &in_scope {
        let best = drafts.iter().enumerate()
            .flat_map(|(d, draft)| draft.members.iter().filter(|m| matches(m, &files[file])).map(move |m| (m.len(), std::cmp::Reverse(d))))
            .max();
        if let Some((_, std::cmp::Reverse(d))) = best {
            drafts[d].files.insert(file);
        }
    }
    let mut ids: Vec<Option<String>> = vec![None; drafts.len()];
    let mut reused: HashSet<&str> = HashSet::new();
    for (d, draft) in drafts.iter().enumerate() {
        if let Some(&old) = replaced_ids.get(draft.named.as_str()) && reused.insert(old) {
            ids[d] = Some(old.to_owned());
        }
    }
    let mut pairs: Vec<(f64, usize, &str)> = Vec::new();
    for (d, draft) in drafts.iter().enumerate().filter(|(d, _)| ids[*d].is_none()) {
        for (old, owned) in &old_files {
            let overlap = owned.intersection(&draft.files).count() as f64 / owned.union(&draft.files).count().max(1) as f64;
            if overlap >= 0.5 {
                pairs.push((overlap, d, old));
            }
        }
    }
    pairs.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
    for (_, d, old) in pairs {
        if ids[d].is_none() && reused.insert(old) {
            ids[d] = Some(old.to_owned());
        }
    }
    let mut taken: HashSet<String> = stored.components.iter().map(|n| n.id.clone()).collect();
    let mut fresh = Vec::new();
    for (draft, id) in drafts.into_iter().zip(ids) {
        let id = id.unwrap_or_else(|| {
            let id = (1..).map(|n| if n == 1 { draft.named.clone() } else { format!("{}-{n}", draft.named) })
                .find(|candidate| !taken.contains(candidate)).unwrap_or_default();
            taken.insert(id.clone());
            id
        });
        let explored = replaced.iter().find(|n| n.id == id).is_some_and(|n| n.explored);
        fresh.push(Node { id, name: draft.name, purpose: draft.purpose, parent: scope.map(str::to_owned), members: draft.members, explored, pinned: false });
    }
    // Everything outside the replaced level stays; a replaced part that did not come back takes its subtree with it.
    let mut next = Stored { components: Vec::new(), moves: stored.moves.clone() };
    for node in &stored.components {
        if replaced_ids.contains(node.id.as_str()) {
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
    // A proposed part that ends up owning nothing (a longer member or a pinned part took its files) is not kept.
    let check = resolve(&next, files);
    let alive: HashSet<&str> = check.components.iter().map(|c| c.id.as_str()).collect();
    let survivors = new_ids.iter().filter(|id| alive.contains(id.as_str())).count();
    next.components.retain(|n| !new_ids.contains(&n.id) || alive.contains(n.id.as_str()));
    prune_orphans(&mut next);
    match scope {
        None if survivors + pinned.len() < 2 => Err("The model named fewer than two parts that match the project's files.".into()),
        Some(_) if survivors == 0 => Err("The model named no sub-components that match this component's files.".into()),
        _ => Ok(next),
    }
}

/// Name a component as the user wants it; mapping again keeps it as it is.
pub(super) fn rename(stored: &mut Stored, id: &str, name: &str) -> Result<(), String> {
    let node = stored.components.iter_mut().find(|n| n.id == id).ok_or("That component is no longer in the map.")?;
    let name = clean(name, 60);
    if name.is_empty() {
        return Err("Give the component a name.".into());
    }
    node.name = name;
    node.pinned = true;
    Ok(())
}

/// Move a file or folder to component `id`, at any level. It stays there through any mapping until moved again.
pub(super) fn assign(stored: &mut Stored, files: &[String], path: &str, id: &str) -> Result<(), String> {
    let all: Vec<&str> = files.iter().map(String::as_str).collect();
    let path = member(path, &all).ok_or("That path is not a scanned file or folder.")?;
    if !stored.components.iter().any(|n| n.id == id) {
        return Err("That component is no longer in the map.".into());
    }
    stored.moves.insert(path, id.to_owned());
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
        let stored = Stored { moves: Default::default(), components: vec![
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
        let stored = Stored { moves: Default::default(), components: vec![old_a, node("inner", Some("alpha"), &["src/a/x.rs"]), node("beta", None, &["src/b/"]), pinned] };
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
        let stored = Stored { moves: Default::default(), components: vec![node("alpha", None, &["src/a/"]), node("beta", None, &["src/b/"]), node("old", Some("alpha"), &["src/a/x.rs"])] };
        let reply = r#"{"components":[{"name":"Ex","members":["src/a/x.rs","src/b/z.rs"]},{"name":"Why","members":["src/a/y.rs"]}]}"#;
        let next = apply(&stored, &scan, Some("alpha"), reply).unwrap();
        let resolved = resolve(&next, &scan);
        // "Ex" claimed a file outside alpha; that member is dropped, and "old" is recognised by its files.
        assert_eq!(owner_ids(&resolved), [Some("old"), Some("why"), Some("beta")]);
        assert!(next.components.iter().find(|n| n.id == "alpha").unwrap().explored);
        assert_eq!(next.components.iter().find(|n| n.id == "old").unwrap().name, "Ex");
    }

    #[test]
    fn moves_go_to_any_level_and_survive_mapping_again() {
        let scan = files(&["src/a/w.rs", "src/a/x.rs", "src/b/v.rs", "src/b/y.rs", "src/b/deep/z.rs"]);
        let mut stored = Stored { components: vec![node("a", None, &["src/a/"]), node("b", None, &["src/b/"]), node("b1", Some("b"), &["src/b/"])], ..Default::default() };
        assign(&mut stored, &scan, "src/a/x.rs", "b1").unwrap();
        // Up from the child to its parent, which longest-member descent alone could never do.
        assign(&mut stored, &scan, "src/b/y.rs", "b").unwrap();
        // A folder to a sibling, over b1's member for it.
        assign(&mut stored, &scan, "src/b/deep", "a").unwrap();
        let expected = [Some("a"), Some("b1"), Some("b1"), Some("b"), Some("a")];
        assert_eq!(owner_ids(&resolve(&stored, &scan)), expected);
        assert!(assign(&mut stored, &scan, "nope.rs", "b").is_err());
        let next = apply(&stored, &scan, None, r#"{"components":[{"name":"A","members":["src/a/"]},{"name":"B","members":["src/b/"]}]}"#).unwrap();
        assert_eq!(owner_ids(&resolve(&next, &scan)), expected);
        rename(&mut stored, "a", "  Alpha  Team ").unwrap();
        assert_eq!((stored.components[0].name.as_str(), stored.components[0].pinned), ("Alpha Team", true));
    }

    #[test]
    fn a_pinned_part_keeps_its_files_and_a_failed_breakdown_keeps_the_old_one() {
        let scan = files(&["src/auth/login.rs", "src/auth/token.rs", "src/app.rs"]);
        let mut auth = node("auth", None, &["src/auth/"]);
        auth.pinned = true;
        let stored = Stored { components: vec![auth, node("app", None, &["src/app.rs"]), node("old", Some("app"), &["src/app.rs"])], ..Default::default() };
        // A longer member for a pinned part's file does not take it, and a proposal cannot even name it.
        let next = apply(&stored, &scan, None, r#"{"components":[{"name":"Login","members":["src/auth/login.rs","src/app.rs"]}]}"#).unwrap();
        let resolved = resolve(&next, &scan);
        assert_eq!(owner_ids(&resolved), [Some("auth"), Some("auth"), Some("old")]);
        assert_eq!(next.components.iter().find(|n| n.members == ["src/app.rs"] && n.parent.is_none()).unwrap().id, "app");
        assert!(apply(&stored, &scan, Some("app"), r#"{"components":[{"name":"Ghost","members":["nowhere/"]}]}"#).is_err());
    }

    #[test]
    fn ids_match_on_partitioned_files_and_dropped_parts_leave_no_orphans() {
        let scan = files(&["src/a/1.rs", "src/a/2.rs", "src/a/sub/3.rs", "src/a/sub/4.rs", "src/a/sub/5.rs"]);
        let stored = Stored { components: vec![
            node("coarse", None, &["src/a/1.rs", "src/a/2.rs"]),
            node("fine", None, &["src/a/sub/"]),
            node("kid", Some("fine"), &["src/a/sub/3.rs"]),
        ], ..Default::default() };
        // "Whole" lists src/a/, which matches every file, but its sibling owns sub/: it is "coarse", not "fine".
        let reply = r#"{"components":[{"name":"Whole","members":["src/a/"]},{"name":"Sub","members":["src/a/sub/"]}]}"#;
        let next = apply(&stored, &scan, None, reply).unwrap();
        let ids: Vec<(&str, &str)> = next.components.iter().map(|n| (n.id.as_str(), n.name.as_str())).collect();
        assert_eq!(ids, [("kid", "kid"), ("coarse", "Whole"), ("fine", "Sub")]);
        // When "fine" does not come back, its child goes too.
        let next = apply(&stored, &scan, None, r#"{"components":[{"name":"One","members":["src/a/1.rs"]},{"name":"Two","members":["src/a/2.rs"]}]}"#).unwrap();
        assert!(next.components.iter().all(|n| n.parent.is_none()), "{:?}", next.components);
    }

    #[test]
    fn slugs_are_plain() {
        assert_eq!(slug("Session Host (RPC)!"), "session-host-rpc");
        assert_eq!(slug("  --  "), "component");
        assert_eq!(slug("認証"), "component");
    }
}
