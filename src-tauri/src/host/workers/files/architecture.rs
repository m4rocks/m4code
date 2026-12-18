//! On-demand source map. The same bounded walk and definition heuristic as
//! Quick Open, plus candidate imports. Never run project code or compiler plugins.
use std::collections::{BTreeSet, HashMap};
use std::io::Read;
use std::path::Path;

use serde::Deserialize;
use serde_json::Value;

use super::{CodeSymbol, Host, RpcError, SYMBOL_FILE_LIMIT, WALK_LIMIT, definition, guarded, parse, relative, run};

use crate::protocol::{Architecture, SourceImport, SourceSymbol};

mod imports;
use imports::{Family, Reader, Resolver};

/// The scan before it is indexed for the wire.
#[derive(Default)]
struct Scan {
    files: BTreeSet<String>,
    symbols: Vec<CodeSymbol>,
    imports: Vec<Edge>,
    truncated: bool,
    skipped: u32,
}

struct Edge {
    from: String,
    to: String,
    line: u32,
    specifier: String,
}

impl Scan {
    fn indexed(self) -> Architecture {
        let files: Vec<String> = self.files.into_iter().collect();
        let index = |path: &str| files.binary_search_by(|f| f.as_str().cmp(path)).ok().map(|i| i as u32);
        let symbols = self.symbols.into_iter()
            .filter_map(|s| Some(SourceSymbol { file: index(&s.path)?, line: s.line, name: s.name, kind: s.kind }))
            .collect();
        let imports = self.imports.into_iter()
            .filter_map(|e| Some(SourceImport { from: index(&e.from)?, to: index(&e.to)?, line: e.line, specifier: e.specifier }))
            .collect();
        Architecture { files, symbols, imports, truncated: self.truncated, skipped: self.skipped, ..Default::default() }
    }
}

pub(super) async fn scan(host: &std::sync::Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct Request {
        root: String,
    }
    let root = guarded(host, &parse::<Request>(params)?.root)?;
    // The pane asks again rather than queue behind other scans.
    let permit = SCANS.try_acquire().map_err(|_| super::RpcError::new(super::ErrorCode::Failed, "Two scans are running. Try again shortly."))?;
    let host_ref = host.clone();
    run(move || {
        let _permit = permit;
        let mut map = snapshot(&root).indexed();
        super::super::architecture::attach(&host_ref, &root, &mut map);
        Ok(serde_json::to_value(map)?)
    }).await
}

/// At most two scans read source at once, whoever asks: the pane, a mapping, an export or an agent's tool.
static SCANS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

/// The scan, indexed for the wire, without the components; it waits for a free scan slot.
pub(in crate::host::workers) async fn scan_throttled(root: std::path::PathBuf) -> Result<Architecture, String> {
    let permit = SCANS.acquire().await.map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        snapshot(&root).indexed()
    }).await.map_err(|e| e.to_string())
}

const FILE_LIMIT: usize = 2500;
const SYMBOL_LIMIT: usize = 8000;
const IMPORT_LIMIT: usize = 8000;
// Unresolvable candidates are dropped later, so collect more than will be sent.
const CANDIDATE_LIMIT: usize = 40_000;
const GENERATED_DIRS: &[&str] = &["node_modules", "target", "dist", "vendor", ".venv", "build", "out", "coverage", ".next", ".nuxt", ".svelte-kit", "__generated__"];
const SOURCE_DIRS: &[&str] = &["src", "lib", "app", "crates", "packages"];
/// Scanned for definitions only: their imports name namespaces or gems rather than files.
const DEFINITIONS_ONLY: &[&str] = &["swift", "rb", "php", "cs", "dart"];

struct Candidate {
    family: Family,
    from: String,
    line: u32,
    specifier: String,
    base: Option<String>,
}

fn snapshot(root: &Path) -> Scan {
    let listing = crate::files::list(root, WALK_LIMIT);
    let mut map = Scan { truncated: listing.at_limit, ..Default::default() };
    let mut candidates: Vec<Candidate> = Vec::new();
    let mut budget: u64 = 32 * 1024 * 1024;
    let alias = alias_base(&listing.root);
    let mut cargo: HashMap<String, Option<String>> = HashMap::new();
    let mut go: HashMap<String, Option<String>> = HashMap::new();
    let mut go_modules: HashMap<String, String> = HashMap::new();
    let mut paths = crate::files::files_of(&listing.nodes);
    // When the caps cut the scan short, keep likely source roots rather than docs or examples.
    paths.sort_by_key(|path| {
        let name = relative(path, &listing.root);
        !name.split('/').any(|part| SOURCE_DIRS.contains(&part))
    });
    for path in paths {
        let extension = path.extension().and_then(|s| s.to_str()).unwrap_or_default();
        let family = Family::of(extension);
        if family.is_none() && !DEFINITIONS_ONLY.contains(&extension) {
            continue;
        }
        let name = relative(&path, &listing.root);
        if [".min.js", ".min.mjs", ".bundle.js", ".chunk.js"].iter().any(|suffix| name.ends_with(suffix))
            || name.split('/').any(|part| GENERATED_DIRS.contains(&part))
        {
            continue;
        }
        if map.files.len() >= FILE_LIMIT || budget == 0 {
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
        let base = match family {
            Some(Family::Rust) => crate_base(&listing.root, &name, &mut cargo),
            Some(Family::Go) => {
                let module = nearest(&listing.root, &name, "go.mod", &mut go);
                if let Some(dir) = &module && !go_modules.contains_key(dir) && let Some(path) = go_module(&listing.root, dir) {
                    go_modules.insert(dir.clone(), path);
                }
                module
            }
            _ => None,
        };
        let mut reader = Reader::default();
        for (index, raw) in text.lines().enumerate() {
            let line = (index + 1) as u32;
            // Minified or generated lines produce junk definitions and cost the most to scan.
            if raw.len() > 2048 {
                reader.skip();
                continue;
            }
            if let Some((kind, symbol)) = definition(raw)
                && symbol.len() <= 120
                && !(kind == "const" && raw.starts_with(char::is_whitespace))
            {
                if map.symbols.len() < SYMBOL_LIMIT {
                    map.symbols.push(CodeSymbol { name: symbol.into(), kind: kind.into(), path: name.clone(), line });
                } else {
                    map.truncated = true;
                }
            }
            let Some(family) = family else { continue };
            for specifier in reader.specifiers(family, raw.trim()) {
                if specifier.len() > 256 {
                    continue;
                }
                if candidates.len() < CANDIDATE_LIMIT {
                    candidates.push(Candidate { family, from: name.clone(), line, specifier, base: base.clone() });
                } else {
                    map.truncated = true;
                }
            }
        }
        map.files.insert(name);
    }
    // Resolve only against the files actually scanned. Never open a path taken from source text.
    let resolver = Resolver::new(&map.files, alias.as_deref(), &go_modules);
    let mut imports = Vec::new();
    for Candidate { family, from, line, specifier, base } in candidates {
        let Some(to) = resolver.resolve(family, &from, &specifier, base.as_deref()) else { continue };
        if imports.len() >= IMPORT_LIMIT {
            map.truncated = true;
            break;
        }
        imports.push(Edge { from, to, line, specifier });
    }
    map.imports = imports;
    map
}

/// The folder (`""` or `dir/`) of the nearest `manifest` at or above `from`, within the root.
fn nearest(root: &Path, from: &str, manifest: &str, cache: &mut HashMap<String, Option<String>>) -> Option<String> {
    let mut dir = from.rsplit_once('/').map_or("", |(dir, _)| dir).to_owned();
    let mut visited = Vec::new();
    let found = loop {
        if let Some(found) = cache.get(&dir) {
            break found.clone();
        }
        visited.push(dir.clone());
        let prefix = if dir.is_empty() { String::new() } else { format!("{dir}/") };
        if root.join(&prefix).join(manifest).is_file() {
            break Some(prefix);
        }
        if dir.is_empty() {
            break None;
        }
        dir = dir.rsplit_once('/').map_or(String::new(), |(parent, _)| parent.to_owned());
    };
    for dir in visited {
        cache.insert(dir, found.clone());
    }
    found
}

/// The folder `crate::` paths start from: the `src/` beside the nearest `Cargo.toml`,
/// or a binary's own folder under `src/bin/`. `None` outside a crate.
fn crate_base(root: &Path, from: &str, cache: &mut HashMap<String, Option<String>>) -> Option<String> {
    let manifest = nearest(root, from, "Cargo.toml", cache)?;
    let inside = from.strip_prefix(&format!("{manifest}src/"))?;
    // Each file directly in src/bin, and each src/bin/<name>/main.rs, is its own crate.
    // A root file's child modules sit in its own folder, so that folder is the base.
    if let Some(bin) = inside.strip_prefix("bin/") {
        return Some(match bin.split_once('/') {
            Some((name, _)) => format!("{manifest}src/bin/{name}/"),
            None => format!("{manifest}src/bin/"),
        });
    }
    Some(format!("{manifest}src/"))
}

/// The module path a `go.mod` declares.
fn go_module(root: &Path, dir: &str) -> Option<String> {
    let mut text = String::new();
    open_source(&root.join(dir).join("go.mod")).ok()?.take(SYMBOL_FILE_LIMIT).read_to_string(&mut text).ok()?;
    text.lines().find_map(|line| line.trim().strip_prefix("module ")).map(|m| m.trim().trim_matches('"').to_owned()).filter(|m| !m.is_empty())
}

/// The folder `@/` points at, from the root tsconfig's `@/*` path when it is plain JSON.
fn alias_base(root: &Path) -> Option<String> {
    let mut text = String::new();
    open_source(&root.join("tsconfig.json")).ok()?.take(SYMBOL_FILE_LIMIT).read_to_string(&mut text).ok()?;
    let config: Value = serde_json::from_str(&text).ok()?;
    let options = &config["compilerOptions"];
    let target = options["paths"]["@/*"][0].as_str()?.strip_suffix('*')?;
    let base = options["baseUrl"].as_str().unwrap_or(".");
    let joined = format!("{}/{}", base.trim_end_matches('/'), target.trim_start_matches("./"));
    let mut parts = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => { parts.pop()?; }
            _ => parts.push(part),
        }
    }
    Some(if parts.is_empty() { String::new() } else { format!("{}/", parts.join("/")) })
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_module_declarations_and_multiline_imports_without_crossing_packages() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("pkg/src")).unwrap();
        std::fs::write(root.join("pkg/Cargo.toml"), "").unwrap();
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
        std::fs::write(root.join("Cargo.toml"), "").unwrap();
        std::fs::write(root.join("src/lib.rs"), "use crate::store::Db;").unwrap();
        std::fs::write(root.join("src/store.rs"), "pub struct Db;").unwrap();
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(root.join("src/main.ts"), root.join("link.ts")).is_ok();
        // Windows needs developer mode or elevation to create one.
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(root.join("src/main.ts"), root.join("link.ts")).is_ok();
        let map = snapshot(root);
        assert_eq!(map.files.len(), 4);
        assert_eq!(map.skipped, u32::from(linked));
        assert!(!map.truncated);
        assert_eq!(map.imports.len(), 2);
        assert!(map.imports.iter().any(|e| e.from == "src/main.ts" && e.to == "src/ui/index.ts" && e.line == 2));
        assert!(map.imports.iter().any(|e| e.to == "src/store.rs" && e.line == 1));
        assert!(map.symbols.iter().any(|s| s.name == "render" && s.line == 1));
    }

    fn write(root: &Path, files: &[(&str, &str)]) {
        for (path, text) in files {
            let path = root.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
    }

    fn edges(map: &Scan) -> Vec<(String, String)> {
        let mut out: Vec<_> = map.imports.iter().map(|e| (e.from.clone(), e.to.clone())).collect();
        out.sort();
        out
    }

    #[test]
    fn resolves_relative_rust_paths_groups_and_binaries() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, &[
            ("Cargo.toml", ""),
            ("src/lib.rs", "pub mod host;\npub mod store;\nuse crate::{host::Host, store::{Db, Row}};"),
            ("src/host/mod.rs", "mod rpc;\nmod workers;"),
            ("src/host/rpc.rs", "use super::workers::files;\nuse self::inner::X;"),
            ("src/host/rpc/inner.rs", "pub struct X;"),
            ("src/host/workers/mod.rs", "pub mod files;"),
            ("src/host/workers/files.rs", "use super::super::rpc;\nuse super::super::super::super::escape;"),
            ("src/store.rs", "pub struct Db;"),
            ("src/bin/tool.rs", "mod helper;\nuse crate::helper::run;"),
            ("src/bin/helper.rs", "pub fn run() {}"),
            // A module folder named src inside the crate must not become a crate root.
            ("src/gen/src/mod.rs", "use crate::store::Db;"),
            ("src/gen/mod.rs", "mod src;"),
        ]);
        let map = snapshot(root);
        let expected: Vec<(String, String)> = [
            ("src/bin/tool.rs", "src/bin/helper.rs"),
            ("src/bin/tool.rs", "src/bin/helper.rs"),
            ("src/gen/mod.rs", "src/gen/src/mod.rs"),
            ("src/gen/src/mod.rs", "src/store.rs"),
            ("src/host/mod.rs", "src/host/rpc.rs"),
            ("src/host/mod.rs", "src/host/workers/mod.rs"),
            ("src/host/rpc.rs", "src/host/rpc/inner.rs"),
            ("src/host/rpc.rs", "src/host/workers/files.rs"),
            ("src/host/workers/files.rs", "src/host/rpc.rs"),
            ("src/host/workers/mod.rs", "src/host/workers/files.rs"),
            ("src/lib.rs", "src/host/mod.rs"),
            ("src/lib.rs", "src/host/mod.rs"),
            ("src/lib.rs", "src/store.rs"),
            ("src/lib.rs", "src/store.rs"),
        ].iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
        assert_eq!(edges(&map), expected);
    }

    #[test]
    fn uses_the_tsconfig_alias_and_never_climbs_above_the_root() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, &[
            ("tsconfig.json", r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["./web/*"]}}}"#),
            ("web/ui/button.tsx", "export function Button() {}"),
            ("web/app/page.tsx", "import { Button } from '@/ui/button';\nimport x from '../../../../outside';"),
            ("docs/example.ts", "import '../web/ui/button';"),
            ("web/vendor.min.js", "function minified(){}"),
            ("web/long.ts", &format!("export const x = '{}';\nexport function kept() {{}}", "y".repeat(3000))),
        ]);
        let map = snapshot(root);
        assert_eq!(edges(&map), vec![
            ("docs/example.ts".to_string(), "web/ui/button.tsx".to_string()),
            ("web/app/page.tsx".to_string(), "web/ui/button.tsx".to_string()),
        ]);
        assert!(!map.files.contains("web/vendor.min.js"));
        assert!(map.symbols.iter().any(|s| s.name == "kept"));
        assert!(!map.symbols.iter().any(|s| s.name == "x"));
    }

    #[test]
    fn follows_python_go_jvm_and_c_imports() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, &[
            ("py/app/__init__.py", ""),
            ("py/app/models.py", "class User: pass"),
            ("py/app/views.py", "from .models import User\nfrom . import util\nimport app.models as m\nfrom os import path"),
            ("py/app/util.py", ""),
            // Standard-library names never resolve to a project folder that shares a segment, nor across languages.
            ("py/app/net.py", "from http.client import HTTPConnection\nimport logging.handlers\nimport com.shop.Thing"),
            ("py/app/http/__init__.py", ""),
            ("jvm/com/shop/Thing.java", ""),
            ("go/go.mod", "module example.com/shop\n\ngo 1.22"),
            ("go/main.go", "package main\n\nimport (\n\t\"fmt\"\n\tcart \"example.com/shop/cart\"\n)"),
            ("go/cart/cart.go", "package cart"),
            ("go/cart/cart_test.go", "package cart"),
            ("jvm/com/shop/Order.java", "import com.shop.billing.Invoice;\nimport static com.shop.billing.Invoice.total;\nimport com.shop.*;\nimport java.util.List;"),
            ("jvm/com/shop/billing/Invoice.kt", "class Invoice"),
            ("c/src/main.c", "#include \"util.h\"\n#include <stdio.h>\n#include \"net/socket.h\""),
            ("c/src/util.h", ""),
            ("c/include/net/socket.h", ""),
        ]);
        let map = snapshot(root);
        let found = edges(&map);
        let expected: Vec<(String, String)> = [
            ("c/src/main.c", "c/include/net/socket.h"),
            ("c/src/main.c", "c/src/util.h"),
            ("go/main.go", "go/cart/cart.go"),
            ("jvm/com/shop/Order.java", "jvm/com/shop/billing/Invoice.kt"),
            ("jvm/com/shop/Order.java", "jvm/com/shop/billing/Invoice.kt"),
            ("py/app/views.py", "py/app/models.py"),
            ("py/app/views.py", "py/app/models.py"),
            ("py/app/views.py", "py/app/util.py"),
        ].iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
        assert_eq!(found, expected);
    }

    #[test]
    fn unresolved_candidates_do_not_use_up_the_import_cap() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let noise = "import './missing';\n".repeat(IMPORT_LIMIT + 10);
        write(root, &[("src/a.ts", &format!("{noise}import './b';")), ("src/b.ts", "")]);
        let map = snapshot(root);
        assert_eq!(edges(&map), vec![("src/a.ts".to_string(), "src/b.ts".to_string())]);
        assert!(!map.truncated);
    }

    #[test]
    fn scans_source_folders_first_when_capped() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for index in 0..FILE_LIMIT {
            write(root, &[(&format!("aaa_docs/{index}.ts"), "")]);
        }
        write(root, &[("src/main.ts", "")]);
        let map = snapshot(root);
        assert!(map.truncated);
        assert!(map.files.contains("src/main.ts"));
    }

    #[test]
    fn indexes_paths_once_for_the_wire() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, &[("src/a.ts", "import './b';\nexport function a() {}"), ("src/b.ts", "export function b() {}")]);
        let wire = snapshot(root).indexed();
        assert_eq!(wire.files, ["src/a.ts", "src/b.ts"]);
        assert_eq!((wire.imports[0].from, wire.imports[0].to, wire.imports[0].line), (0, 1, 1));
        assert!(wire.symbols.iter().any(|s| s.file == 1 && s.name == "b"));
    }
}
