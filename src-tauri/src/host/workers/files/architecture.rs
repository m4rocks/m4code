//! On-demand source map. The same bounded walk and definition heuristic as
//! Quick Open, plus candidate imports. Never run project code or compiler plugins.
use std::collections::BTreeSet;
use std::io::Read;
use std::path::Path;

use serde::Deserialize;
use serde_json::Value;

use super::{CodeSymbol, Host, RpcError, SYMBOL_FILE_LIMIT, WALK_LIMIT, definition, guarded, parse, relative, run};

use crate::protocol::{Architecture, SourceImport};

pub(super) async fn scan(host: &Host, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct Request {
        root: String,
    }
    let root = guarded(host, &parse::<Request>(params)?.root)?;
    static SCANS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = SCANS.try_acquire().map_err(|_| super::RpcError::new(super::ErrorCode::Failed, "Two scans are running. Try again shortly."))?;
    run(move || {
        let _permit = permit;
        Ok(serde_json::to_value(snapshot(&root))?)
    }).await
}

const SCRIPT: &[&str] = &["ts", "tsx", "js", "jsx", "mjs", "mts", "cjs", "cts"];

fn snapshot(root: &Path) -> Architecture {
    let listing = crate::files::list(root, WALK_LIMIT);
    let mut map = Architecture { truncated: listing.at_limit, ..Default::default() };
    let mut budget: u64 = 32 * 1024 * 1024;
    for path in crate::files::files_of(&listing.nodes) {
        let extension = path.extension().and_then(|s| s.to_str()).unwrap_or_default();
        if !SCRIPT.contains(&extension) && !matches!(extension,
            "rs" | "py" | "go" | "java" | "kt" | "swift" | "rb" | "php" | "cs" | "c" | "cpp" | "h" | "hpp" | "vue" | "svelte" | "dart"
        ) {
            continue;
        }
        let name = relative(&path, &listing.root);
        if name.ends_with(".min.js") || name.split('/').any(|p| matches!(p, "node_modules" | "target" | "dist" | "vendor" | ".venv")) {
            continue;
        }
        if map.files.len() >= 2500 || budget == 0 {
            map.truncated = true;
            break;
        }
        if name.len() > 512 || name.chars().any(char::is_control) || path.to_str().is_none()
            || !path.symlink_metadata().is_ok_and(|m| m.is_file() && m.len() <= SYMBOL_FILE_LIMIT)
            || !dunce::canonicalize(&path).is_ok_and(|p| p.starts_with(&listing.root))
        {
            map.skipped += 1;
            continue;
        }
        let mut text = String::new();
        let limit = budget.min(SYMBOL_FILE_LIMIT);
        let result = open_source(&path).and_then(|f| f.take(limit + 1).read_to_string(&mut text));
        budget = budget.saturating_sub(text.len() as u64);
        if result.is_err() || text.len() as u64 > limit || text.contains('\0') {
            map.skipped += 1;
            continue;
        }
        let mut in_import = false;
        for (index, raw) in text.lines().enumerate() {
            let line = (index + 1) as u32;
            if let Some((kind, symbol)) = definition(raw)
                && symbol.len() <= 120
                && !(kind == "const" && raw.starts_with(char::is_whitespace))
            {
                if map.symbols.len() < 8000 {
                    map.symbols.push(CodeSymbol { name: symbol.into(), kind: kind.into(), path: name.clone(), line });
                } else {
                    map.truncated = true;
                }
            }
            let trimmed = raw.trim();
            let continuation = in_import && trimmed.starts_with("} from ");
            if ["import {", "import type {", "export {"].iter().any(|prefix| trimmed.starts_with(prefix)) {
                in_import = true;
            }
            if trimmed.contains('}') || trimmed.ends_with(';') {
                in_import = false;
            }
            if raw.len() <= 2048 && let Some(specifier) = specifier(extension, trimmed, continuation) {
                if map.imports.len() < 8000 && specifier.len() <= 256 {
                    map.imports.push(SourceImport { from: name.clone(), to: String::new(), line, specifier: specifier.into() });
                } else {
                    map.truncated = true;
                }
            }
        }
        map.files.insert(name);
    }
    // Resolve only against the files actually scanned. Never open a path taken from source text.
    map.imports.retain_mut(|edge| {
        let Some(target) = resolve(&map.files, &edge.from, &edge.specifier) else { return false };
        edge.to = target;
        edge.from != edge.to
    });
    map
}

// Avoid following a last-component link swapped in between the walk and open.
fn open_source(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::other("Not a regular source file"));
    }
    Ok(file)
}

fn specifier<'a>(extension: &str, line: &'a str, continuation: bool) -> Option<&'a str> {
    if extension == "rs" {
        let line = line.strip_prefix("pub ").or_else(|| line.strip_prefix("pub(crate) ")).unwrap_or(line);
        if let Some(module) = line.strip_suffix(';').filter(|s| s.starts_with("mod ")) {
            return Some(module);
        }
        let path = line.strip_prefix("use ")?;
        return path.starts_with("crate::").then(|| path.split([';', ' ', '{']).next().unwrap_or("").trim_end_matches(':'));
    }
    if !SCRIPT.contains(&extension) && !matches!(extension, "vue" | "svelte") {
        return None;
    }
    let rest = if continuation { line } else { line.strip_prefix("import ").or_else(|| line.strip_prefix("export "))? };
    let quoted = rest.split_once(" from ").map_or(rest, |(_, tail)| tail).trim_start();
    let delimiter = quoted.chars().next()?;
    if !matches!(delimiter, '\'' | '"') {
        return None;
    }
    let (path, _) = quoted[1..].split_once(delimiter)?;
    ["./", "../", "@/"].iter().any(|prefix| path.starts_with(prefix)).then_some(path)
}

fn resolve(files: &BTreeSet<String>, from: &str, specifier: &str) -> Option<String> {
    if from.ends_with(".rs") {
        let (base, mut module) = if let Some(name) = specifier.strip_prefix("mod ") {
            let (dir, file) = from.rsplit_once('/').map_or((String::new(), from), |(dir, name)| (format!("{dir}/"), name));
            let base = match file {
                "lib.rs" | "main.rs" | "mod.rs" => dir,
                _ => format!("{dir}{}/", file.trim_end_matches(".rs")),
            };
            (base, name.to_owned())
        } else {
            let base = if from.starts_with("src/") { "src/".to_owned() }
                else if let Some((pre, _)) = from.rsplit_once("/src/") { format!("{pre}/src/") }
                else { return None };
            (base, specifier.strip_prefix("crate::")?.replace("::", "/"))
        };
        while !module.is_empty() {
            for suffix in [".rs", "/mod.rs"] {
                let path = format!("{base}{module}{suffix}");
                if files.contains(&path) {
                    return Some(path);
                }
            }
            module.truncate(module.rfind('/').unwrap_or(0));
        }
        return None;
    }
    let mut parts: Vec<_> = from.split('/').collect();
    parts.pop();
    for (index, part) in specifier.split('/').enumerate() {
        match part {
            "." => {}
            ".." => { parts.pop()?; }
            "@" if index == 0 => {
                let src = parts.iter().rposition(|p| *p == "src")?;
                parts.truncate(src + 1);
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_module_declarations_and_multiline_imports_without_crossing_packages() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("pkg/src")).unwrap();
        for (path, text) in [
            ("lib.rs", "pub(crate) mod auth;"),
            ("auth.rs", "pub fn login() {}"),
            ("main.ts", "import {\n  login\n} from '@/auth.js';\nimport '../missing';"),
            ("auth.ts", "export function login() {}"),
        ] {
            std::fs::write(root.join("pkg/src").join(path), text).unwrap();
        }
        std::fs::write(root.join("binary.ts"), b"bad\0text").unwrap();
        std::fs::write(root.join("large.rs"), vec![b'x'; SYMBOL_FILE_LIMIT as usize + 1]).unwrap();
        let map = snapshot(root);
        assert_eq!(map.skipped, 2);
        assert_eq!(map.imports.len(), 2);
        assert!(map.imports.iter().any(|e| e.to == "pkg/src/auth.ts" && e.line == 3));
        assert!(map.imports.iter().any(|e| e.to == "pkg/src/auth.rs" && e.line == 1));
    }

    #[test]
    fn resolves_only_local_targets_and_keeps_source_lines() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("src/ui")).unwrap();
        std::fs::write(root.join("src/ui/index.ts"), "export function render() {}").unwrap();
        std::fs::write(root.join("src/main.ts"), "// import './ui';\nimport { render } from './ui';\nimport 'missing';").unwrap();
        std::fs::write(root.join("src/lib.rs"), "use crate::store::Db;").unwrap();
        std::fs::write(root.join("src/store.rs"), "pub struct Db;").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("src/main.ts"), root.join("link.ts")).unwrap();
        let map = snapshot(root);
        assert_eq!(map.files.len(), 4);
        assert_eq!(map.imports.len(), 2);
        assert!(map.imports.iter().any(|e| e.from == "src/main.ts" && e.to == "src/ui/index.ts" && e.line == 2));
        assert!(map.imports.iter().any(|e| e.to == "src/store.rs" && e.line == 1));
        assert!(map.symbols.iter().any(|s| s.name == "render" && s.line == 1));
    }
}
