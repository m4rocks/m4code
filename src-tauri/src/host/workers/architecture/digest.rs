//! What the architecture model reads: the project, or one component of it, outlined as folder and file "units" with
//! their main definitions and the import counts between them. Raw scans run to hundreds of thousands of tokens, so a
//! folder is split into its children only while the outline stays within a fixed size.
use std::collections::{HashMap, HashSet};
use std::ops::Range;

use crate::protocol::Architecture;

use super::tree::{Node, Resolved};

pub(super) const SYSTEM: &str = "You map a software project's architecture into named components for a diagram that \
people and coding agents navigate. Reply with one JSON object and nothing else: \
{\"components\":[{\"id\":\"kebab-case-id\",\"name\":\"Short Name\",\"purpose\":\"One sentence on what it is responsible for.\",\"members\":[\"folder/\",\"file.ext\"]}]}. \
Name each component for its responsibility (for example Session Host, Billing, Auth), not after its folder. \
Members are units from the outline: a folder ends in / and takes everything under it, a file takes just itself. \
Put every unit in exactly one component; a unit you leave out is shown as unassigned. \
Group units that work together, guided by the imports between them. \
When existing components are listed, reuse an id for the part it still describes.";

/// The longest outline sent; about 15k tokens.
const BUDGET: usize = 60_000;
const SYMBOLS_PER_UNIT: usize = 6;
const EDGE_LINES: usize = 200;

/// Definitions that say most about a unit come first.
const TYPE_KINDS: &[&str] = &["struct", "class", "interface", "trait", "enum", "type", "protocol", "object", "record", "union"];

pub(super) struct Request<'a> {
    pub project: &'a str,
    pub readme: Option<&'a str>,
    pub scan: &'a Architecture,
    pub resolved: &'a Resolved,
    /// The component being broken down; `None` maps the whole project.
    pub scope: Option<usize>,
    /// The components at this level now, which the model may keep.
    pub existing: &'a [&'a Node],
    /// Components at this level the user named; they are kept as they are.
    pub pinned: &'a [&'a Node],
}

pub(super) fn prompt(request: &Request) -> String {
    let pinned: HashSet<&str> = request.pinned.iter().map(|n| n.id.as_str()).collect();
    let scope = super::tree::open_files(request.resolved, request.scope, &pinned);
    let mut limit = 160;
    loop {
        let text = render(request, &scope, limit);
        if text.len() <= BUDGET || limit <= 20 {
            return text.chars().take(BUDGET).collect();
        }
        limit = limit * 2 / 3;
    }
}

fn render(request: &Request, scope: &[usize], limit: usize) -> String {
    let scan = request.scan;
    let resolved = request.resolved;
    // `scope` keeps the scan's sorted order, so each unit is a contiguous run of it.
    let paths: Vec<&str> = scope.iter().map(|&i| scan.files[i].as_str()).collect();
    let units = units(&paths, limit);
    let mut unit_of: Vec<Option<usize>> = vec![None; scan.files.len()];
    let mut counts = vec![0usize; units.len()];
    for (unit, (_, range)) in units.iter().enumerate() {
        counts[unit] = range.len();
        for position in range.clone() {
            unit_of[scope[position]] = Some(unit);
        }
    }
    let mut definitions: Vec<Vec<(bool, &str)>> = vec![Vec::new(); units.len()];
    let mut seen: Vec<HashSet<&str>> = vec![HashSet::new(); units.len()];
    for symbol in &scan.symbols {
        if let Some(unit) = unit_of.get(symbol.file as usize).copied().flatten() && seen[unit].insert(symbol.name.as_str()) {
            definitions[unit].push((!TYPE_KINDS.contains(&symbol.kind.as_str()), symbol.name.as_str()));
        }
    }
    let scope_chain = request.scope.map(|s| resolved.chain(Some(s as u32))).unwrap_or_default();
    // The part of the project on the other side of a boundary import (outside the scope, or a pinned or moved file
    // inside it): the first component where its owner chain leaves the scope's chain, or none for an unassigned file.
    let neighbour = |file: usize| -> Option<usize> {
        let chain = resolved.chain(resolved.owners[file]);
        chain.get(super::tree::shared(chain, scope_chain)).copied()
    };
    let mut pairs: HashMap<(usize, usize), usize> = HashMap::new();
    let mut outside: HashMap<(bool, Option<usize>), usize> = HashMap::new();
    for import in &scan.imports {
        let (from, to) = (import.from as usize, import.to as usize);
        match (unit_of[from], unit_of[to]) {
            (Some(a), Some(b)) if a != b => *pairs.entry((a, b)).or_default() += 1,
            (Some(_), None) => *outside.entry((true, neighbour(to))).or_default() += 1,
            (None, Some(_)) => *outside.entry((false, neighbour(from))).or_default() += 1,
            _ => {}
        }
    }

    let mut out = format!("Project: {}\n", request.project);
    if let Some(readme) = request.readme.filter(|r| !r.trim().is_empty()) {
        out += "\nREADME (start):\n";
        out += &readme.chars().take(2000).collect::<String>();
        out += "\n";
    }
    match request.scope {
        None => out += "\nTask: divide the whole project into 4 to 12 top-level components.\n",
        Some(scope) => {
            let component = &resolved.components[scope];
            let path: Vec<&str> = scope_chain.iter().map(|&c| resolved.components[c].name.as_str()).collect();
            out += &format!(
                "\nTask: divide the component \"{}\" ({}) into 2 to 10 sub-components. Its place in the map: {}.\n",
                component.name, component.purpose, path.join(" > "),
            );
        }
    }
    if !request.existing.is_empty() {
        out += "\nComponents at this level now (reuse an id for the part it still describes):\n";
        for node in request.existing {
            out += &format!("- {}: {} ({}) members {}\n", node.id, node.name, node.purpose, members(node));
        }
    }
    if !request.pinned.is_empty() {
        out += "\nComponents the user named, which stay as they are; their files are not in the outline:\n";
        for node in request.pinned {
            out += &format!("- {}: {} members {}\n", node.id, node.name, members(node));
        }
    }
    out += &format!("\nOutline: {} source files in {} units. Each line: unit, file count, main definitions.\n", scope.len(), units.len());
    for (unit, (path, _)) in units.iter().enumerate() {
        let mut names = definitions[unit].clone();
        names.sort_by_key(|(plain, _)| *plain);
        let names: Vec<&str> = names.iter().take(SYMBOLS_PER_UNIT).map(|(_, name)| *name).collect();
        let label = if path.is_empty() { "./" } else { path };
        let size = if path.ends_with('/') || path.is_empty() { format!(" ({} files)", counts[unit]) } else { String::new() };
        let names = if names.is_empty() { String::new() } else { format!(": {}", names.join(", ")) };
        out += &format!("- {label}{size}{names}\n");
    }
    let mut pairs: Vec<_> = pairs.into_iter().collect();
    pairs.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    if !pairs.is_empty() {
        out += "\nImports between units (importer -> imported: count):\n";
        for ((a, b), count) in pairs.iter().take(EDGE_LINES) {
            out += &format!("- {} -> {}: {count}\n", units[*a].0, units[*b].0);
        }
    }
    let mut outside: Vec<_> = outside.into_iter().collect();
    outside.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    if !outside.is_empty() {
        out += "\nImports across this component's boundary:\n";
        for ((uses, component), count) in outside.iter().take(30) {
            let name = component.map_or("unassigned files", |c| resolved.components[c].name.as_str());
            out += &format!("- {} {name}: {count}\n", if *uses { "uses" } else { "used by" });
        }
    }
    out
}

/// A component's members for the prompt, a dozen at most, so a map of many moved files never crowds out the outline.
fn members(node: &Node) -> String {
    const SHOWN: usize = 12;
    let mut text = node.members.iter().take(SHOWN).map(String::as_str).collect::<Vec<_>>().join(", ");
    if node.members.len() > SHOWN {
        text += &format!(" and {} more", node.members.len() - SHOWN);
    }
    text
}

/// Folder units (ending in `/`) and file units that cover the sorted `paths`, each with the run of `paths` it holds,
/// at most `limit` of them where it can: the largest folder is split into its subfolders and files while the count
/// stays within the limit. A folder only splits along its own run, so a split costs that run and allocates nothing
/// per file. The first split always happens, so a flat project still gets one unit per entry.
fn units<'a>(paths: &[&'a str], limit: usize) -> Vec<(&'a str, Range<usize>)> {
    let Some(first) = paths.first() else { return Vec::new() };
    let mut common = first.rfind('/').map_or(0, |slash| slash + 1);
    for path in paths {
        while common > 0 && !path.starts_with(&first[..common]) {
            common = first[..common - 1].rfind('/').map_or(0, |slash| slash + 1);
        }
    }
    // Each unit with its run of `paths` and whether it may still be split.
    let mut units: Vec<(&'a str, Range<usize>, bool)> = vec![(&first[..common], 0..paths.len(), true)];
    while let Some(largest) = units.iter().enumerate().filter(|(_, u)| u.2)
        .max_by_key(|(_, u)| (u.1.len(), std::cmp::Reverse(u.0.len()))).map(|(i, _)| i)
    {
        let (prefix, range, _) = units[largest].clone();
        let mut children: Vec<(&'a str, Range<usize>, bool)> = Vec::new();
        for position in range.clone() {
            let path = paths[position];
            let end = path[prefix.len()..].find('/').map_or(path.len(), |slash| prefix.len() + slash + 1);
            let child = &path[..end];
            match children.last_mut() {
                Some(last) if last.0 == child => last.1.end = position + 1,
                _ => children.push((child, position..position + 1, child.ends_with('/'))),
            }
        }
        let first_split = units.len() == 1;
        if range.len() <= 1 || (!first_split && units.len() - 1 + children.len() > limit) {
            units[largest].2 = false;
            continue;
        }
        units.swap_remove(largest);
        units.extend(children);
    }
    let mut units: Vec<(&'a str, Range<usize>)> = units.into_iter().map(|(unit, range, _)| (unit, range)).collect();
    units.sort_by_key(|(_, range)| range.start);
    units
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn units_split_the_largest_folder_while_they_fit() {
        let names = |paths: &[&str], limit| units(paths, limit).into_iter().map(|(unit, range)| format!("{unit} {}", range.len())).collect::<Vec<_>>();
        let paths = ["src/a/deep/z.rs", "src/a/x.rs", "src/a/y.rs", "src/b/w.rs", "src/lib.rs"];
        assert_eq!(names(&paths, 3), ["src/a/ 3", "src/b/ 1", "src/lib.rs 1"]);
        assert_eq!(names(&paths, 6), ["src/a/deep/ 1", "src/a/x.rs 1", "src/a/y.rs 1", "src/b/ 1", "src/lib.rs 1"]);
        // The first split happens even past the limit, so a flat folder is never one unit.
        assert_eq!(names(&paths, 1), ["src/a/ 3", "src/b/ 1", "src/lib.rs 1"]);
        assert_eq!(names(&["go.sum.go", "main.go"], 5), ["go.sum.go 1", "main.go 1"]);
        // A file beside a folder of the same stem sorts between other entries; each unit is still one run.
        assert_eq!(names(&["a/b-c.rs", "a/b.rs", "a/b/x.rs", "a/b/y.rs"], 3), ["a/b-c.rs 1", "a/b.rs 1", "a/b/ 2"]);
    }
}
