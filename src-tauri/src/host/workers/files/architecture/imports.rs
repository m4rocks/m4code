//! Candidate local imports, one family of languages at a time: what a source line names, and which scanned file that
//! resolves to. Only files in the scan can be targets, so a path taken from source text is never opened.
use std::collections::{BTreeSet, HashMap};

pub(super) const SCRIPT: &[&str] = &["ts", "tsx", "js", "jsx", "mjs", "mts", "cjs", "cts"];

/// The languages whose imports the scan follows. Other scanned languages still give definitions.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Family {
    Script,
    Rust,
    Python,
    Go,
    /// Java and Kotlin: `import a.b.C` names a class, which lives in `a/b/C.java` or `C.kt`.
    Jvm,
    /// C and C++: only quoted `#include "x.h"`, which names a project header.
    C,
}

impl Family {
    pub(super) fn of(extension: &str) -> Option<Self> {
        Some(match extension {
            _ if SCRIPT.contains(&extension) => Self::Script,
            "vue" | "svelte" => Self::Script,
            "rs" => Self::Rust,
            "py" => Self::Python,
            "go" => Self::Go,
            "java" | "kt" => Self::Jvm,
            "c" | "cpp" | "h" | "hpp" => Self::C,
            _ => return None,
        })
    }
}

/// Reads one file's lines in order: TypeScript braces and Go blocks span several lines.
#[derive(Default)]
pub(super) struct Reader {
    script_braces: bool,
    go_block: bool,
}

impl Reader {
    /// A line too long to read ends any statement in progress.
    pub(super) fn skip(&mut self) {
        *self = Self::default();
    }

    pub(super) fn specifiers(&mut self, family: Family, line: &str) -> Vec<String> {
        match family {
            Family::Script => {
                let continuation = self.script_braces && line.starts_with("} from ");
                if ["import {", "import type {", "export {"].iter().any(|prefix| line.starts_with(prefix)) {
                    self.script_braces = true;
                }
                if line.contains('}') || line.ends_with(';') {
                    self.script_braces = false;
                }
                script_specifier(line, continuation).map(str::to_owned).into_iter().collect()
            }
            Family::Rust => rust_specifiers(line),
            Family::Python => python_specifiers(line),
            Family::Go => {
                if self.go_block {
                    if line.starts_with(')') {
                        self.go_block = false;
                        return Vec::new();
                    }
                    return quoted(line).map(str::to_owned).into_iter().collect();
                }
                let Some(rest) = line.strip_prefix("import") else { return Vec::new() };
                let rest = rest.trim_start();
                if rest.starts_with('(') {
                    self.go_block = !rest.contains(')');
                    return Vec::new();
                }
                quoted(rest).map(str::to_owned).into_iter().collect()
            }
            Family::Jvm => {
                let Some(rest) = line.strip_prefix("import ") else { return Vec::new() };
                let rest = rest.strip_prefix("static ").unwrap_or(rest);
                let path = rest.trim_end_matches(';').split([' ', ';']).next().unwrap_or("");
                // A wildcard names a package, not a file.
                (!path.is_empty() && !path.ends_with('*')).then(|| path.to_owned()).into_iter().collect()
            }
            Family::C => {
                let Some(rest) = line.strip_prefix('#').map(str::trim_start).and_then(|r| r.strip_prefix("include")) else {
                    return Vec::new();
                };
                let rest = rest.trim_start();
                rest.strip_prefix('"').and_then(|r| r.split_once('"')).map(|(path, _)| path.to_owned()).into_iter().collect()
            }
        }
    }
}

/// The first `"…"` in a line: a Go import path, with or without an alias before it.
fn quoted(line: &str) -> Option<&str> {
    let (_, rest) = line.split_once('"')?;
    rest.split_once('"').map(|(path, _)| path).filter(|p| !p.is_empty())
}

fn rust_specifiers(line: &str) -> Vec<String> {
    let line = line.strip_prefix("pub ").or_else(|| line.strip_prefix("pub(crate) ")).or_else(|| line.strip_prefix("pub(super) ")).unwrap_or(line);
    if let Some(module) = line.strip_suffix(';').filter(|s| s.starts_with("mod ")) {
        return vec![module.to_owned()];
    }
    let Some(path) = line.strip_prefix("use ").and_then(|p| p.strip_suffix(';')) else { return Vec::new() };
    if !["crate::", "super::", "self::"].iter().any(|prefix| path.starts_with(prefix)) {
        return Vec::new();
    }
    // `use crate::a::{b, c::D}` names several modules. Nested groups keep their prefix only.
    let Some((prefix, group)) = path.split_once('{') else {
        return vec![path.split(' ').next().unwrap_or("").to_owned()];
    };
    let prefix = prefix.trim_end_matches(':');
    let Some(group) = group.strip_suffix('}') else { return vec![prefix.to_owned()] };
    let mut out = Vec::new();
    let mut depth = 0;
    let mut item = String::new();
    for c in group.chars().chain([',']) {
        match c {
            '{' => depth += 1,
            '}' => depth -= 1,
            ',' if depth == 0 => {
                let name = item.trim().split(['{', ' ']).next().unwrap_or("").trim().trim_end_matches(':');
                let full = if name.is_empty() || name == "self" { prefix.to_owned() } else { format!("{prefix}::{name}") };
                if !out.contains(&full) {
                    out.push(full);
                }
                item.clear();
                continue;
            }
            _ => {}
        }
        if depth == 0 || c != '}' {
            item.push(c);
        }
    }
    out
}

fn script_specifier(line: &str, continuation: bool) -> Option<&str> {
    let rest = if continuation { line } else { line.strip_prefix("import ").or_else(|| line.strip_prefix("export "))? };
    let quoted = rest.split_once(" from ").map_or(rest, |(_, tail)| tail).trim_start();
    let delimiter = quoted.chars().next()?;
    if !matches!(delimiter, '\'' | '"') {
        return None;
    }
    let (path, _) = quoted[1..].split_once(delimiter)?;
    ["./", "../", "@/"].iter().any(|prefix| path.starts_with(prefix)).then_some(path)
}

/// `import a.b, c as d` gives `a.b` and `c`; `from .a import b, c` gives `.a.b` and `.a.c`, which resolve back to
/// `.a` when `b` is a name rather than a module.
fn python_specifiers(line: &str) -> Vec<String> {
    let names = |list: &str| -> Vec<String> {
        list.trim_matches(['(', ')', ' ']).split(',')
            .filter_map(|part| part.split_whitespace().next())
            .filter(|name| *name != "*" && !name.is_empty())
            .map(str::to_owned)
            .collect()
    };
    if let Some(rest) = line.strip_prefix("import ") {
        return names(rest);
    }
    let Some((module, list)) = line.strip_prefix("from ").and_then(|rest| rest.split_once(" import ")) else { return Vec::new() };
    let module = module.trim();
    let joiner = if module.ends_with('.') { "" } else { "." };
    let mut out: Vec<String> = names(list).into_iter().map(|name| format!("{module}{joiner}{name}")).collect();
    if out.is_empty() {
        out.push(module.to_owned());
    }
    out
}

/// Every scanned file under each of its path suffixes, so a dotted name finds its file without a walk per import.
#[derive(Default)]
struct SuffixIndex(HashMap<String, Vec<String>>);

impl SuffixIndex {
    fn insert(&mut self, key: &str, file: &str) {
        let mut start = 0;
        loop {
            self.0.entry(key[start..].to_owned()).or_default().push(file.to_owned());
            match key[start..].find('/') {
                Some(slash) => start += slash + 1,
                None => break,
            }
        }
    }

    /// The file named by `key`, preferring the one that shares the most of the importer's folder.
    fn find(&self, key: &str, from: &str) -> Option<String> {
        let shared = |file: &str| file.split('/').zip(from.split('/')).take_while(|(a, b)| a == b).count();
        self.0.get(key)?.iter().max_by_key(|file| (shared(file), std::cmp::Reverse(file.len()))).cloned()
    }
}

/// What resolving needs beyond the scanned files: the TypeScript `@/` alias, each Go module, and the suffix indexes.
pub(super) struct Resolver<'a> {
    files: &'a BTreeSet<String>,
    alias: Option<&'a str>,
    /// Go module folder (`""` or `dir/`) to its module path from `go.mod`.
    go_modules: &'a HashMap<String, String>,
    /// Python modules by their path without extension; `__init__.py` under its package's path.
    python: SuffixIndex,
    /// Java and Kotlin classes by their path without extension.
    jvm: SuffixIndex,
    /// C and C++ files by their full path.
    headers: SuffixIndex,
}

impl<'a> Resolver<'a> {
    pub(super) fn new(files: &'a BTreeSet<String>, alias: Option<&'a str>, go_modules: &'a HashMap<String, String>) -> Self {
        let mut python = SuffixIndex::default();
        let mut jvm = SuffixIndex::default();
        let mut headers = SuffixIndex::default();
        for file in files {
            let Some((stem, extension)) = file.rsplit_once('.') else { continue };
            match Family::of(extension) {
                Some(Family::Python) => python.insert(stem.strip_suffix("/__init__").unwrap_or(stem), file),
                Some(Family::Jvm) => jvm.insert(stem, file),
                Some(Family::C) => headers.insert(file, file),
                _ => {}
            }
        }
        Self { files, alias, go_modules, python, jvm, headers }
    }

    /// `base` is the Rust crate folder or the Go module folder the importing file belongs to.
    pub(super) fn resolve(&self, family: Family, from: &str, specifier: &str, base: Option<&str>) -> Option<String> {
        let target = match family {
            Family::Script => resolve_script(self.files, self.alias, from, specifier),
            Family::Rust => resolve_rust(self.files, base?, from, specifier),
            Family::Python => self.resolve_python(from, specifier),
            Family::Go => self.resolve_go(base?, specifier),
            Family::Jvm => resolve_dotted(&self.jvm, specifier.split('.').collect(), from),
            Family::C => {
                let dir = from.rsplit_once('/').map_or("", |(dir, _)| dir);
                let local = normalize(&format!("{dir}/{specifier}"));
                local.filter(|path| self.files.contains(path)).or_else(|| self.headers.find(specifier.trim_start_matches("./"), from))
            }
        };
        target.filter(|to| to != from)
    }

    fn resolve_python(&self, from: &str, specifier: &str) -> Option<String> {
        let dots = specifier.len() - specifier.trim_start_matches('.').len();
        if dots == 0 {
            return resolve_dotted(&self.python, specifier.split('.').collect(), from);
        }
        // One dot is the importer's own package; each further dot climbs one.
        let mut folder: Vec<&str> = from.split('/').collect();
        folder.pop();
        for _ in 1..dots {
            folder.pop()?;
        }
        let mut parts: Vec<&str> = specifier[dots..].split('.').filter(|p| !p.is_empty()).collect();
        loop {
            let path = folder.iter().chain(&parts).copied().collect::<Vec<_>>().join("/");
            for candidate in [format!("{path}.py"), format!("{path}/__init__.py")] {
                if self.files.contains(&candidate) {
                    return Some(candidate);
                }
            }
            parts.pop()?;
        }
    }

    /// A Go import names a package, which is a folder. The edge points at the folder's first source file.
    fn resolve_go(&self, base: &str, specifier: &str) -> Option<String> {
        let module = self.go_modules.get(base)?;
        let inside = if specifier == module { "" } else { specifier.strip_prefix(module.as_str())?.strip_prefix('/')? };
        let dir = if inside.is_empty() { base.to_owned() } else { format!("{base}{inside}/") };
        self.files.range(dir.clone()..).take_while(|f| f.starts_with(&dir))
            .find(|f| !f[dir.len()..].contains('/') && f.ends_with(".go") && !f.ends_with("_test.go"))
            .cloned()
    }
}

/// The longest leading part of a dotted name that is a module: `a.b.Name` is `a/b`. A dotted name never shrinks to
/// one segment, because a bare tail such as `http` in `http.client` would match any project folder of that name.
fn resolve_dotted(index: &SuffixIndex, mut parts: Vec<&str>, from: &str) -> Option<String> {
    let shortest = parts.len().min(2);
    while parts.len() >= shortest {
        if let Some(file) = index.find(&parts.join("/"), from) {
            return Some(file);
        }
        parts.pop();
    }
    None
}

/// `a/./b/../c` is `a/c`; `None` when it climbs above the root.
fn normalize(path: &str) -> Option<String> {
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => { parts.pop()?; }
            _ => parts.push(part),
        }
    }
    Some(parts.join("/"))
}

/// `crate::`, `super::`, `self::` and `mod` resolve to the longest module path that is a scanned file.
fn resolve_rust(files: &BTreeSet<String>, crate_base: &str, from: &str, specifier: &str) -> Option<String> {
    let (dir, file) = from.rsplit_once('/').map_or((String::new(), from), |(dir, name)| (format!("{dir}/"), name));
    let crate_root = matches!(file, "lib.rs" | "main.rs") || dir == crate_base && dir.ends_with("bin/");
    // The folder this file's own child modules live in.
    let own = if crate_root || file == "mod.rs" { dir } else { format!("{dir}{}/", file.trim_end_matches(".rs")) };
    let (mut base, mut module) = if let Some(name) = specifier.strip_prefix("mod ") {
        (own, name.to_owned())
    } else if let Some(rest) = specifier.strip_prefix("crate::") {
        (crate_base.to_owned(), rest.replace("::", "/"))
    } else if let Some(rest) = specifier.strip_prefix("self::") {
        (own, rest.replace("::", "/"))
    } else {
        let mut base = own;
        let mut rest = specifier;
        while let Some(tail) = rest.strip_prefix("super::") {
            if base.len() <= crate_base.len() {
                return None;
            }
            let trimmed = base.trim_end_matches('/');
            base = trimmed.rsplit_once('/').map_or(String::new(), |(parent, _)| format!("{parent}/"));
            rest = tail;
        }
        (base, rest.replace("::", "/"))
    };
    if !base.starts_with(crate_base) {
        base = crate_base.to_owned();
    }
    while !module.is_empty() {
        for suffix in [".rs", "/mod.rs"] {
            let path = format!("{base}{module}{suffix}");
            if files.contains(&path) {
                return Some(path);
            }
        }
        module.truncate(module.rfind('/').unwrap_or(0));
    }
    None
}

/// Relative and `@/` specifiers, trying the TypeScript extensions and `index` files.
/// `@/` uses the root tsconfig's `@/*` path, or else the nearest `src` folder above the importer.
fn resolve_script(files: &BTreeSet<String>, alias: Option<&str>, from: &str, specifier: &str) -> Option<String> {
    let mut parts: Vec<_> = from.split('/').collect();
    parts.pop();
    for (index, part) in specifier.split('/').enumerate() {
        match part {
            "." => {}
            ".." => { parts.pop()?; }
            "@" if index == 0 => match alias {
                Some(alias) => parts = alias.split('/').filter(|p| !p.is_empty()).collect(),
                None => {
                    let src = parts.iter().rposition(|p| *p == "src")?;
                    parts.truncate(src + 1);
                }
            },
            _ => parts.push(part),
        }
    }
    let path = parts.join("/");
    if files.contains(&path) {
        return Some(path);
    }
    let path = path.strip_suffix(".js").unwrap_or(&path);
    for extension in SCRIPT {
        for stem in ["", "/index"] {
            let candidate = format!("{path}{stem}.{extension}");
            if files.contains(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}
