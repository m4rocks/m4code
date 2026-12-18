//! What the architecture model reads: the project, or one component of it, outlined as folder and file "units" with
//! their main definitions and the import counts between them. Raw scans run to hundreds of thousands of tokens, so a
//! folder is split into its children only while the outline stays within a fixed size.
use std::collections::HashMap;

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
    let scan = request.scan;
    let scope: Vec<usize> = (0..scan.files.len()).filter(|&i| request.resolved.within(i, request.scope)).collect();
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
    let paths: Vec<&str> = scope.iter().map(|&i| scan.files[i].as_str()).collect();
    let units = units(&paths, limit);
    let lookup: HashMap<&str, usize> = units.iter().enumerate().map(|(i, u)| (u.as_str(), i)).collect();
    let unit_of = |path: &str| -> Option<usize> {
        if let Some(&unit) = lookup.get(path) {
            return Some(unit);
        }
        let mut end = path.len();
        while let Some(slash) = path[..end].rfind('/') {
            if let Some(&unit) = lookup.get(&path[..=slash]) {
                return Some(unit);
            }
            end = slash;
        }
        lookup.get("").copied()
    };
    let mut file_unit: HashMap<usize, usize> = HashMap::new();
    let mut counts = vec![0usize; units.len()];
    for &file in scope {
        if let Some(unit) = unit_of(&scan.files[file]) {
            file_unit.insert(file, unit);
            counts[unit] += 1;
        }
    }
    let mut definitions: Vec<Vec<(bool, &str)>> = vec![Vec::new(); units.len()];
    for symbol in &scan.symbols {
        if let Some(&unit) = file_unit.get(&(symbol.file as usize)) {
            let list = &mut definitions[unit];
            if list.len() < 40 && !list.iter().any(|(_, name)| *name == symbol.name) {
                list.push((!TYPE_KINDS.contains(&symbol.kind.as_str()), symbol.name.as_str()));
            }
        }
    }
    let mut pairs: HashMap<(usize, usize), usize> = HashMap::new();
    let mut outside: HashMap<(bool, String), usize> = HashMap::new();
    let scope_chain = request.scope.map(|s| resolved.chain(Some(s as u32))).unwrap_or_default();
    // The part of the project on the other side of a boundary import: the first component where its owner chain
    // leaves the scope's chain.
    let neighbour = |file: usize| -> String {
        let chain = resolved.chain(resolved.owners[file]);
        let split = chain.iter().zip(&scope_chain).take_while(|(a, b)| a == b).count();
        chain.get(split).map_or_else(|| "unassigned files".to_owned(), |&c| resolved.components[c].name.clone())
    };
    for import in &scan.imports {
        let (from, to) = (import.from as usize, import.to as usize);
        match (file_unit.get(&from), file_unit.get(&to)) {
            (Some(&a), Some(&b)) if a != b => *pairs.entry((a, b)).or_default() += 1,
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
            out += &format!("- {}: {} ({}) members {}\n", node.id, node.name, node.purpose, node.members.join(", "));
        }
    }
    if !request.pinned.is_empty() {
        out += "\nComponents the user named, which stay as they are (do not list them or their units):\n";
        for node in request.pinned {
            out += &format!("- {}: {} members {}\n", node.id, node.name, node.members.join(", "));
        }
    }
    out += &format!("\nOutline: {} source files in {} units. Each line: unit, file count, main definitions.\n", scope.len(), units.len());
    for (unit, path) in units.iter().enumerate() {
        let mut names = definitions[unit].clone();
        names.sort_by_key(|(plain, _)| *plain);
        let names: Vec<&str> = names.iter().take(SYMBOLS_PER_UNIT).map(|(_, name)| *name).collect();
        let label = if path.is_empty() { "./" } else { path.as_str() };
        let size = if path.ends_with('/') || path.is_empty() { format!(" ({} files)", counts[unit]) } else { String::new() };
        let names = if names.is_empty() { String::new() } else { format!(": {}", names.join(", ")) };
        out += &format!("- {label}{size}{names}\n");
    }
    let mut pairs: Vec<_> = pairs.into_iter().collect();
    pairs.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    if !pairs.is_empty() {
        out += "\nImports between units (importer -> imported: count):\n";
        for ((a, b), count) in pairs.iter().take(EDGE_LINES) {
            out += &format!("- {} -> {}: {count}\n", units[*a], units[*b]);
        }
    }
    let mut outside: Vec<_> = outside.into_iter().collect();
    outside.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    if !outside.is_empty() {
        out += "\nImports across this component's boundary:\n";
        for ((uses, name), count) in outside.iter().take(30) {
            out += &format!("- {} {name}: {count}\n", if *uses { "uses" } else { "used by" });
        }
    }
    out
}

/// Folder units (ending in `/`) and file units that cover `paths`, at most `limit` of them where it can: the largest
/// folder is split into its subfolders and files while the count stays within the limit.
fn units(paths: &[&str], limit: usize) -> Vec<String> {
    let mut common = paths.first().map_or("", |p| p.rsplit_once('/').map_or("", |(dir, _)| dir)).to_owned();
    for path in paths {
        while !common.is_empty() && !path.starts_with(&format!("{common}/")) {
            common = common.rsplit_once('/').map_or(String::new(), |(dir, _)| dir.to_owned());
        }
    }
    let root = if common.is_empty() { String::new() } else { format!("{common}/") };
    // Each unit with its file count and whether it may still be split.
    let mut units: Vec<(String, usize, bool)> = vec![(root, paths.len(), true)];
    while let Some(largest) = units.iter().enumerate().filter(|(_, u)| u.2)
        .max_by_key(|(_, u)| (u.1, std::cmp::Reverse(u.0.len()))).map(|(i, _)| i)
    {
        let prefix = units[largest].0.clone();
        let mut children: std::collections::BTreeMap<String, usize> = std::collections::BTreeMap::new();
        for rest in paths.iter().filter_map(|p| p.strip_prefix(prefix.as_str())) {
            let child = match rest.split_once('/') {
                Some((folder, _)) => format!("{prefix}{folder}/"),
                None => format!("{prefix}{rest}"),
            };
            *children.entry(child).or_default() += 1;
        }
        if units[largest].1 <= 1 || units.len() - 1 + children.len() > limit {
            units[largest].2 = false;
            continue;
        }
        units.swap_remove(largest);
        units.extend(children.into_iter().map(|(child, size)| {
            let folder = child.ends_with('/');
            (child, size, folder)
        }));
    }
    let mut units: Vec<String> = units.into_iter().map(|(unit, _, _)| unit).collect();
    units.sort();
    units
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn units_split_the_largest_folder_while_they_fit() {
        let paths = ["src/a/x.rs", "src/a/y.rs", "src/a/deep/z.rs", "src/b/w.rs", "src/lib.rs"];
        assert_eq!(units(&paths, 3), ["src/a/", "src/b/", "src/lib.rs"]);
        assert_eq!(units(&paths, 6), ["src/a/deep/", "src/a/x.rs", "src/a/y.rs", "src/b/", "src/lib.rs"]);
        assert_eq!(units(&paths, 1), ["src/"]);
        assert_eq!(units(&["main.go", "go.sum.go"], 5), ["go.sum.go", "main.go"]);
    }
}
