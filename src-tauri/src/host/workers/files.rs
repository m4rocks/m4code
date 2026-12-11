//! `files.*`: directory listing, reading, writing and search under a project root, and `fs.browse`: the folder picker's
//! way around the user's home (CONTRACT.md).

use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::host::Host;
use crate::protocol::{CodeSymbol, DirEntry, ErrorCode, RpcError};

/// The most text `files.read` hands back. A larger file is reported with no text, so a client never waits on it.
const MAX_TEXT: u64 = 5 * 1024 * 1024;

/// How far into a file `files.read` looks for a NUL byte: the same span `files::read` treats as deciding binary.
const SNIFF: u64 = 8 * 1024;

/// How many entries one `files.search` walk collects, as the editor's quick open did.
const WALK_LIMIT: usize = 20_000;

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "fs.browse" => browse(host, params).await,
        "files.list" => list(host, params).await,
        "files.read" => read(host, params).await,
        "files.write" => write(host, params).await,
        "files.create" => create(host, params).await,
        "files.rename" => rename(host, params).await,
        "files.copy" => copy(host, params).await,
        "files.delete" => delete(host, params).await,
        "files.search" => search(host, params).await,
        "files.symbols" => symbols(host, params).await,
        _ => Err(super::unsupported(method)),
    }
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))
}

fn outside() -> RpcError {
    RpcError::new(ErrorCode::Forbidden, "That path is outside what this host can open.")
}

fn joined(error: tokio::task::JoinError) -> RpcError {
    RpcError::new(ErrorCode::Failed, format!("The filesystem task stopped: {error}"))
}

/// Blocking filesystem work off the async runtime.
async fn run<T: Send + 'static>(work: impl FnOnce() -> Result<T, RpcError> + Send + 'static) -> Result<T, RpcError> {
    tokio::task::spawn_blocking(work).await.map_err(joined)?
}

/// A client's path, resolved and then checked against the host's guard. Links and `..` are resolved first, so a path
/// cannot pass the check as one folder and be used as another.
fn guarded(host: &Host, raw: &str) -> Result<PathBuf, RpcError> {
    let asked = std::path::absolute(raw).map_err(|_| RpcError::new(ErrorCode::BadRequest, format!("{raw} is not a path.")))?;
    let path = match dunce::canonicalize(&asked) {
        Ok(path) => path,
        // A file not written yet: the folder it would land in decides.
        Err(_) => match (asked.parent(), asked.file_name()) {
            (Some(folder), Some(name)) => dunce::canonicalize(folder)
                .map(|folder| folder.join(name))
                .map_err(|_| RpcError::new(ErrorCode::NotFound, "That folder does not exist."))?,
            _ => return Err(RpcError::new(ErrorCode::BadRequest, format!("{raw} is not a path."))),
        },
    };
    if !allowed(host, &path) {
        return Err(outside());
    }
    Ok(path)
}

/// Whether the host may touch `path`: the host's own guard, and the same guard against resolved roots, because
/// `Host::allowed_path` compares against the home, project and data folders as stored — a project reached through a
/// link (or `/tmp` for `/private/tmp` on macOS) would otherwise be refused.
fn allowed(host: &Host, path: &Path) -> bool {
    if host.allowed_path(path) {
        return true;
    }
    let roots = std::iter::once(host.data.clone())
        .chain(directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()))
        .chain(host.db.projects().into_iter().map(|project| PathBuf::from(project.path)));
    roots.filter_map(|root| dunce::canonicalize(root).ok()).any(|root| crate::platform::is_same_or_under(path, &root))
}

/// The user's home folder, resolved the same way every listed path is, so the two compare equal.
fn home() -> Result<PathBuf, RpcError> {
    let home = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf());
    home.map(|home| dunce::canonicalize(&home).unwrap_or(home))
        .ok_or_else(|| RpcError::new(ErrorCode::Failed, "This machine has no home folder."))
}

/// A folder's entries, folders first and then by name (case-folded, so `a` and `A` stay together). Dot-files stay when
/// `keep_hidden`, as a project listing keeps `.gitignore`; the picker's home listing leaves them out. `.git` never
/// appears, and neither does whatever `ignore` hides.
fn level(dir: &Path, keep_hidden: bool, ignore: Option<&Ignored>) -> Result<Vec<DirEntry>, RpcError> {
    if !dir.is_dir() {
        return Err(if dir.exists() {
            RpcError::new(ErrorCode::BadRequest, "That is a file, not a folder.")
        } else {
            RpcError::new(ErrorCode::NotFound, "That folder does not exist.")
        });
    }
    let read = std::fs::read_dir(dir).map_err(|e| RpcError::new(ErrorCode::Failed, format!("Could not list that folder: {e}")))?;
    let mut found: Vec<(String, PathBuf, bool)> = Vec::new();
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" || (!keep_hidden && name.starts_with('.')) {
            continue;
        }
        let path = entry.path();
        if ignore.is_some_and(|rules| rules.hides(&path)) {
            continue;
        }
        found.push((name, path.clone(), entry.file_type().is_ok_and(|t| t.is_dir())));
    }
    found.sort_by_cached_key(|(name, _, is_dir)| (!*is_dir, name.to_lowercase()));
    let entries = found.into_iter().map(|(name, path, dir)| DirEntry { name, path: path.to_string_lossy().into_owned(), dir });
    Ok(entries.collect())
}

/// What `dir`'s repository holds back from a listing. `files::list` walks a whole tree and has this check inside its
/// walk; one level of one folder is cheaper than that walk, so the check is repeated here on its own.
struct Ignored {
    repo: git2::Repository,
    workdir: PathBuf,
}

impl Ignored {
    fn at(dir: &Path) -> Option<Self> {
        let repo = git2::Repository::discover(dir).ok()?;
        let workdir = repo.workdir()?.to_path_buf();
        Some(Self { repo, workdir })
    }

    /// As in `files::list`: a path outside the work tree is never ignored.
    fn hides(&self, path: &Path) -> bool {
        path.strip_prefix(&self.workdir).is_ok_and(|rel| self.repo.is_path_ignored(rel).unwrap_or(false))
    }
}

// ---- fs.browse --------------------------------------------------------------------------------------------------

async fn browse(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        path: Option<String>,
    }
    let params: Params = parse(params)?;
    let home = home()?;
    let path = match params.path {
        Some(path) => guarded(host, &path)?,
        None => home.clone(),
    };
    run(move || browse_folder(&path, &home)).await
}

/// `browse`'s answer for one folder: its entries, and its parent, which is `None` at home because that is as far up as
/// a client may go.
fn browse_folder(path: &Path, home: &Path) -> Result<Value, RpcError> {
    if !crate::platform::is_same_or_under(path, home) {
        return Err(RpcError::new(ErrorCode::Forbidden, "That folder is outside your home."));
    }
    let entries = level(path, false, None)?;
    let parent = (crate::platform::path_key(path) != crate::platform::path_key(home))
        .then(|| path.parent().map(|parent| parent.to_string_lossy().into_owned()))
        .flatten();
    Ok(json!({"path": path.to_string_lossy(), "parent": parent, "entries": entries}))
}

// ---- files.list -------------------------------------------------------------------------------------------------

async fn list(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        root: String,
        path: Option<String>,
    }
    let params: Params = parse(params)?;
    let root = guarded(host, &params.root)?;
    let dir = match params.path {
        Some(path) => guarded(host, &path)?,
        None => root.clone(),
    };
    if !crate::platform::is_same_or_under(&dir, &root) {
        return Err(RpcError::new(ErrorCode::Forbidden, "That folder is not in this project."));
    }
    let entries = run(move || level(&dir, true, Ignored::at(&dir).as_ref())).await?;
    Ok(serde_json::to_value(entries)?)
}

// ---- files.read -------------------------------------------------------------------------------------------------

async fn read(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        path: String,
    }
    let params: Params = parse(params)?;
    let path = guarded(host, &params.path)?;
    run(move || read_file(&path)).await
}

/// `{ text, binary, size }`. A file is binary when its first `SNIFF` bytes hold a NUL or its text is not UTF-8; `text`
/// is `None` for a binary file and for one over `MAX_TEXT`, which is read only far enough to look for a NUL.
fn read_file(path: &Path) -> Result<Value, RpcError> {
    let meta = std::fs::metadata(path).map_err(|_| RpcError::new(ErrorCode::NotFound, "There is no such file."))?;
    if meta.is_dir() {
        return Err(RpcError::new(ErrorCode::BadRequest, "That is a folder, not a file."));
    }
    let size = meta.len();
    let failed = |e: std::io::Error| RpcError::new(ErrorCode::Failed, format!("Could not read that file: {e}"));
    let mut file = std::fs::File::open(path).map_err(failed)?;
    let mut bytes = Vec::with_capacity(SNIFF as usize);
    (&mut file).take(SNIFF).read_to_end(&mut bytes).map_err(failed)?;
    let mut binary = bytes.contains(&0);
    let text = if binary || size > MAX_TEXT {
        None
    } else {
        file.read_to_end(&mut bytes).map_err(failed)?;
        match String::from_utf8(bytes) {
            Ok(text) => Some(text),
            Err(_) => {
                binary = true;
                None
            }
        }
    };
    Ok(json!({"text": text, "binary": binary, "size": size}))
}

// ---- files.write ------------------------------------------------------------------------------------------------

async fn write(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        path: String,
        text: String,
    }
    let params: Params = parse(params)?;
    let path = guarded(host, &params.path)?;
    let text = params.text;
    run(move || write_atomic(&path, &text)).await?;
    Ok(Value::Null)
}

/// An entry the client names to move, copy or delete: its folder resolved and checked, its own name kept, so a link is
/// the link and not what it points at (deleting a link must not delete its target).
fn guarded_entry(host: &Host, raw: &str) -> Result<PathBuf, RpcError> {
    let asked = std::path::absolute(raw).map_err(|_| RpcError::new(ErrorCode::BadRequest, format!("{raw} is not a path.")))?;
    let (Some(folder), Some(name)) = (asked.parent(), asked.file_name()) else {
        return Err(RpcError::new(ErrorCode::BadRequest, format!("{raw} is not a path.")));
    };
    let folder = dunce::canonicalize(folder).map_err(|_| RpcError::new(ErrorCode::NotFound, "That folder does not exist."))?;
    let path = folder.join(name);
    if !allowed(host, &path) {
        return Err(outside());
    }
    Ok(path)
}

fn existing(path: &Path) -> Result<std::fs::Metadata, RpcError> {
    std::fs::symlink_metadata(path).map_err(|_| RpcError::new(ErrorCode::NotFound, format!("{} does not exist.", path.display())))
}

fn taken(path: &Path) -> RpcError {
    RpcError::new(ErrorCode::Conflict, format!("{} already exists.", path.display()))
}

fn io_failed(what: &str, error: std::io::Error) -> RpcError {
    RpcError::new(ErrorCode::Failed, format!("Could not {what}: {error}"))
}

/// `files.create`: an empty file, or a folder when `dir`. Never over something already there.
async fn create(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        path: String,
        #[serde(default)]
        dir: bool,
    }
    let params: Params = parse(params)?;
    let path = guarded_entry(host, &params.path)?;
    run(move || {
        if params.dir {
            std::fs::create_dir(&path).map_err(|e| if e.kind() == std::io::ErrorKind::AlreadyExists { taken(&path) } else { io_failed("create the folder", e) })
        } else {
            std::fs::OpenOptions::new().write(true).create_new(true).open(&path).map(drop).map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists { taken(&path) } else { io_failed("create the file", e) }
            })
        }
    })
    .await?;
    Ok(Value::Null)
}

/// `files.rename`: move a file or folder to a name that is free, which is also how a cut is pasted.
async fn rename(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        from: String,
        to: String,
    }
    let params: Params = parse(params)?;
    let (from, to) = (guarded_entry(host, &params.from)?, guarded_entry(host, &params.to)?);
    run(move || {
        existing(&from)?;
        if std::fs::symlink_metadata(&to).is_ok() {
            return Err(taken(&to));
        }
        if crate::platform::is_same_or_under(&to, &from) {
            return Err(RpcError::new(ErrorCode::BadRequest, "A folder cannot move into itself."));
        }
        std::fs::rename(&from, &to).map_err(|e| io_failed("move it", e))
    })
    .await?;
    Ok(Value::Null)
}

/// The first of `name`, `name copy`, `name copy 2`… that is free in `folder`, the extension kept at the end.
fn free_name(folder: &Path, name: &str) -> PathBuf {
    let candidate = folder.join(name);
    if std::fs::symlink_metadata(&candidate).is_err() {
        return candidate;
    }
    let (stem, extension) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name, ""),
    };
    (1..)
        .map(|n| folder.join(if n == 1 { format!("{stem} copy{extension}") } else { format!("{stem} copy {n}{extension}") }))
        .find(|path| std::fs::symlink_metadata(path).is_err())
        .expect("some name is free")
}

fn copy_entry(from: &Path, to: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(from)?;
    if meta.is_dir() {
        std::fs::create_dir(to)?;
        for entry in std::fs::read_dir(from)? {
            let entry = entry?;
            copy_entry(&entry.path(), &to.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        std::fs::copy(from, to).map(drop)
    }
}

/// `files.copy`: copy a file or folder into `into`, under a free name; answers the copy's path.
async fn copy(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        from: String,
        into: String,
    }
    let params: Params = parse(params)?;
    let from = guarded_entry(host, &params.from)?;
    let into = guarded(host, &params.into)?;
    let made = run(move || {
        existing(&from)?;
        if crate::platform::is_same_or_under(&into, &from) {
            return Err(RpcError::new(ErrorCode::BadRequest, "A folder cannot be copied into itself."));
        }
        let name = from.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        let to = free_name(&into, &name);
        copy_entry(&from, &to).map_err(|e| io_failed("copy it", e))?;
        Ok(to)
    })
    .await?;
    Ok(json!(made.to_string_lossy()))
}

/// `files.delete`: remove a file, or a folder and everything in it. A root the host guards by (home, the data folder, a
/// project) is never one of them.
async fn delete(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        path: String,
    }
    let params: Params = parse(params)?;
    let path = guarded_entry(host, &params.path)?;
    let roots: Vec<PathBuf> = std::iter::once(host.data.clone())
        .chain(directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()))
        .chain(host.db.projects().into_iter().map(|project| PathBuf::from(project.path)))
        .flat_map(|root| [dunce::canonicalize(&root).unwrap_or_else(|_| root.clone()), root])
        .collect();
    if roots.iter().any(|root| crate::platform::is_same_or_under(root, &path)) {
        return Err(RpcError::new(ErrorCode::Forbidden, "That folder holds a project or m4code's own data, so it is not deleted."));
    }
    run(move || {
        let meta = existing(&path)?;
        if meta.is_dir() { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) }.map_err(|e| io_failed("delete it", e))
    })
    .await?;
    Ok(Value::Null)
}

fn write_failed(name: &str, error: std::io::Error) -> RpcError {
    RpcError::new(ErrorCode::Failed, format!("Could not write {name}: {error}"))
}

/// Write `text` over `path` without ever leaving half a file behind: the text goes to a temporary file beside it, which
/// is then renamed over the file. A missing folder is refused rather than created, so a mistyped path cannot plant a
/// tree of empty folders.
fn write_atomic(path: &Path, text: &str) -> Result<(), RpcError> {
    let Some(dir) = path.parent() else {
        return Err(RpcError::new(ErrorCode::BadRequest, "That path has no folder to write in."));
    };
    if !dir.is_dir() {
        return Err(RpcError::new(ErrorCode::NotFound, "That folder does not exist."));
    }
    let name = path.file_name().map_or_else(|| "file".to_string(), |name| name.to_string_lossy().into_owned());
    let temp = path.with_file_name(format!(".{name}.{}.tmp", uuid::Uuid::now_v7()));
    std::fs::write(&temp, text).map_err(|e| write_failed(&name, e))?;
    // A script keeps the bit that makes it runnable.
    if let Ok(meta) = std::fs::metadata(path) {
        let _ = std::fs::set_permissions(&temp, meta.permissions());
    }
    if let Err(error) = std::fs::rename(&temp, path) {
        let _ = std::fs::remove_file(&temp);
        return Err(write_failed(&name, error));
    }
    Ok(())
}

// ---- files.search -----------------------------------------------------------------------------------------------

async fn search(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        root: String,
        query: String,
        limit: Option<usize>,
    }
    let params: Params = parse(params)?;
    let root = guarded(host, &params.root)?;
    let query = params.query;
    let limit = params.limit.unwrap_or(50);
    let found = tokio::task::spawn_blocking(move || rank_project(&root, &query, limit)).await.map_err(joined)?;
    Ok(json!(found))
}

/// The project's files that match `query`, best first, as paths relative to `root`. The walk and the ranking are the
/// editor's quick open (`files::list`, `files::files_of` and `files::rank_paths`), so the host and a window order the
/// same file list the same way.
fn rank_project(root: &Path, query: &str, limit: usize) -> Vec<String> {
    let listing = crate::files::list(root, WALK_LIMIT);
    let paths: Vec<String> = crate::files::files_of(&listing.nodes).iter().map(|path| relative(path, &listing.root)).collect();
    crate::files::rank_paths(query, &paths, limit).into_iter().map(|i| paths[i].clone()).collect()
}

// ---- files.symbols ----------------------------------------------------------------------------------------------

/// The biggest file the symbol scan reads; past it a file is generated or data, not code someone names.
const SYMBOL_FILE_LIMIT: u64 = 512 * 1024;

/// Words that may stand before a definition's keyword: `pub async fn`, `export default class`, `public static`.
const MODIFIERS: &[&str] = &[
    "pub", "pub(crate)", "pub(super)", "export", "default", "async", "unsafe", "extern", "static", "abstract",
    "public", "private", "protected", "internal", "final", "sealed", "open", "override", "declare",
];

/// Keywords that start a definition, across the languages a project usually holds.
const DEFINERS: &[&str] = &[
    "fn", "function", "class", "struct", "enum", "trait", "interface", "type", "mod", "def", "const", "func",
    "impl", "union", "record", "object", "module", "namespace",
];

async fn symbols(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct Params {
        root: String,
        query: String,
        limit: Option<usize>,
    }
    let params: Params = parse(params)?;
    let root = guarded(host, &params.root)?;
    let query = params.query;
    let limit = params.limit.unwrap_or(30);
    let found = tokio::task::spawn_blocking(move || find_symbols(&root, &query, limit)).await.map_err(joined)?;
    Ok(json!(found))
}

/// Every definition in the project whose name holds `query`, ignoring case: exact names first, then prefixes, then the
/// rest, shorter names before longer. A line scan, not a parser, so it is fast and good enough to name a symbol.
fn find_symbols(root: &Path, query: &str, limit: usize) -> Vec<CodeSymbol> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() || limit == 0 {
        return Vec::new();
    }
    let listing = crate::files::list(root, WALK_LIMIT);
    let mut found: Vec<(u8, CodeSymbol)> = Vec::new();
    for path in crate::files::files_of(&listing.nodes) {
        if std::fs::metadata(&path).map(|meta| meta.len() > SYMBOL_FILE_LIMIT).unwrap_or(true) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        for (at, line) in text.lines().enumerate() {
            let Some((kind, name)) = definition(line) else { continue };
            let lower = name.to_lowercase();
            let rank = if lower == needle { 0 } else if lower.starts_with(&needle) { 1 } else if lower.contains(&needle) { 2 } else { continue };
            let line = u32::try_from(at + 1).unwrap_or(u32::MAX);
            found.push((rank, CodeSymbol { name: name.to_string(), kind: kind.to_string(), path: relative(&path, &listing.root), line }));
        }
    }
    found.sort_by(|(left_rank, left), (right_rank, right)| {
        left_rank.cmp(right_rank).then(left.name.len().cmp(&right.name.len())).then(left.path.cmp(&right.path)).then(left.line.cmp(&right.line))
    });
    found.into_iter().take(limit).map(|(_, symbol)| symbol).collect()
}

/// The keyword and name a line defines, if it starts with a definition: `pub async fn run(` gives `("fn", "run")`.
fn definition(line: &str) -> Option<(&'static str, &str)> {
    let mut words = line.split_whitespace().peekable();
    while words.peek().is_some_and(|word| MODIFIERS.contains(word)) {
        words.next();
    }
    let keyword = words.next()?;
    let kind = DEFINERS.iter().copied().find(|definer| *definer == keyword)?;
    let rest = words.next()?;
    let name_end = rest.find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$')).unwrap_or(rest.len());
    let name = &rest[..name_end];
    (!name.is_empty() && !name.starts_with(|c: char| c.is_ascii_digit())).then_some((kind, name))
}

/// `path` under `root`, with `/` separators: what a client shows and sends back.
fn relative(path: &Path, root: &Path) -> String {
    path.strip_prefix(root).unwrap_or(path).to_string_lossy().replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host() -> (Arc<Host>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        (host, dir)
    }

    #[test]
    fn a_definition_line_names_its_keyword_and_symbol() {
        assert_eq!(definition("pub async fn run(host: &Host) {"), Some(("fn", "run")));
        assert_eq!(definition("export default class Composer extends Base {"), Some(("class", "Composer")));
        assert_eq!(definition("    def parse_args(argv):"), Some(("def", "parse_args")));
        assert_eq!(definition("interface Props<T> {"), Some(("interface", "Props")));
        assert_eq!(definition("let fn = 3;"), None, "not a definition keyword first");
        assert_eq!(definition("// fn commented"), None);
    }

    #[test]
    fn symbols_rank_exact_then_prefix_then_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.rs"), "fn parse() {}\nfn parse_args() {}\nstruct Unparsed;\n").unwrap();
        std::fs::write(dir.path().join("b.ts"), "export function Parser() {}\n").unwrap();
        let found = find_symbols(dir.path(), "parse", 10);
        let names: Vec<&str> = found.iter().map(|symbol| symbol.name.as_str()).collect();
        assert_eq!(names, ["parse", "Parser", "parse_args", "Unparsed"]);
        assert_eq!((found[0].path.as_str(), found[0].line, found[0].kind.as_str()), ("a.rs", 1, "fn"));
        assert!(find_symbols(dir.path(), "  ", 10).is_empty());
    }

    async fn ask(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
        call(host, method, params).await
    }

    #[tokio::test]
    async fn the_tree_creates_moves_copies_and_deletes_without_overwriting() {
        let (host, data) = host();
        std::fs::create_dir(data.path().join("work")).unwrap();
        // Answers name the folder as resolved (`/private/var` for `/var` on macOS).
        let work = dunce::canonicalize(data.path().join("work")).unwrap();
        let at = |name: &str| work.join(name).to_string_lossy().into_owned();

        ask(&host, "files.create", json!({ "path": at("a.txt") })).await.unwrap();
        ask(&host, "files.create", json!({ "path": at("dir"), "dir": true })).await.unwrap();
        assert_eq!(ask(&host, "files.create", json!({ "path": at("a.txt") })).await.unwrap_err().code, ErrorCode::Conflict);
        std::fs::write(work.join("a.txt"), "kept").unwrap();

        let copied = ask(&host, "files.copy", json!({ "from": at("a.txt"), "into": at("") })).await.unwrap();
        assert_eq!(copied, json!(at("a copy.txt")));
        let again = ask(&host, "files.copy", json!({ "from": at("a.txt"), "into": at("") })).await.unwrap();
        assert_eq!(again, json!(at("a copy 2.txt")));
        assert_eq!(std::fs::read_to_string(work.join("a copy.txt")).unwrap(), "kept");

        assert_eq!(
            ask(&host, "files.rename", json!({ "from": at("a copy.txt"), "to": at("a.txt") })).await.unwrap_err().code,
            ErrorCode::Conflict,
            "a rename never replaces a file"
        );
        ask(&host, "files.rename", json!({ "from": at("a copy.txt"), "to": at("dir/b.txt") })).await.unwrap();
        assert!(work.join("dir/b.txt").is_file() && !work.join("a copy.txt").exists());
        assert_eq!(ask(&host, "files.rename", json!({ "from": at("dir"), "to": at("dir/inner") })).await.unwrap_err().code, ErrorCode::BadRequest);

        ask(&host, "files.delete", json!({ "path": at("dir") })).await.unwrap();
        assert!(!work.join("dir").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn deleting_a_link_leaves_its_target_and_a_root_is_never_deleted() {
        let (host, data) = host();
        let work = data.path().join("work");
        std::fs::create_dir(&work).unwrap();
        std::fs::write(work.join("target.txt"), "x").unwrap();
        std::os::unix::fs::symlink(work.join("target.txt"), work.join("link")).unwrap();
        ask(&host, "files.delete", json!({ "path": work.join("link").to_string_lossy() })).await.unwrap();
        assert!(work.join("target.txt").is_file());
        assert_eq!(ask(&host, "files.delete", json!({ "path": data.path().to_string_lossy() })).await.unwrap_err().code, ErrorCode::Forbidden);
    }

    fn names(entries: &[DirEntry]) -> Vec<&str> {
        entries.iter().map(|entry| entry.name.as_str()).collect()
    }

    #[tokio::test]
    async fn a_path_outside_home_projects_and_the_data_folder_is_refused() {
        let (host, data) = host();
        let outside = tempfile::tempdir().unwrap();
        let file = outside.path().join("notes.txt");
        std::fs::write(&file, "x").unwrap();
        // Where a temporary folder sits inside home, the guard rightly allows it and there is nothing to refuse.
        if directories::BaseDirs::new().is_some_and(|dirs| outside.path().starts_with(dirs.home_dir())) {
            return;
        }
        let raw = file.to_string_lossy().into_owned();
        assert_eq!(read(&host, json!({"path": raw})).await.unwrap_err().code, ErrorCode::Forbidden);
        assert_eq!(write(&host, json!({"path": raw, "text": "y"})).await.unwrap_err().code, ErrorCode::Forbidden);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "x", "nothing was written");

        // `..` cannot carry a request out of a folder the guard does allow.
        let escape = data.path().join("..").join(outside.path().file_name().unwrap()).join("notes.txt");
        assert_eq!(read(&host, json!({"path": escape.to_string_lossy()})).await.unwrap_err().code, ErrorCode::Forbidden);
    }

    #[tokio::test]
    async fn a_listing_stays_inside_its_project() {
        let (host, data) = host();
        let project = data.path().join("project");
        let elsewhere = data.path().join("elsewhere");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::write(project.join("a.rs"), "").unwrap();
        let listed = list(&host, json!({"root": project.to_string_lossy()})).await.unwrap();
        assert_eq!(listed.as_array().unwrap().len(), 1, "{listed}");
        let nested = list(&host, json!({"root": project.to_string_lossy(), "path": project.to_string_lossy()})).await.unwrap();
        assert_eq!(nested, listed);

        let error = list(&host, json!({"root": project.to_string_lossy(), "path": elsewhere.to_string_lossy()})).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Forbidden, "{}", error.message);
    }

    #[tokio::test]
    async fn a_method_this_area_does_not_have_is_unsupported() {
        let (host, _data) = host();
        assert_eq!(call(&host, "files.chmod", json!({})).await.unwrap_err().code, ErrorCode::Unsupported);
    }

    #[test]
    fn a_project_folder_is_listed_one_level_without_git_or_ignored_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("target/debug")).unwrap();
        std::fs::write(root.join("src/main.rs"), "").unwrap();
        std::fs::write(root.join("target/debug/app"), "").unwrap();
        std::fs::write(root.join(".gitignore"), "target/\n").unwrap();
        std::fs::write(root.join(".hidden"), "").unwrap();
        std::fs::write(root.join("README.md"), "").unwrap();
        git2::Repository::init(&root).unwrap();

        let entries = level(&root, true, Ignored::at(&root).as_ref()).unwrap();
        assert_eq!(names(&entries), ["src", ".gitignore", ".hidden", "README.md"], "folders first, hidden files kept, .git and target left out");
        assert!(entries[0].dir);
        assert_eq!(entries[0].path, root.join("src").to_string_lossy());

        let deeper = level(&root.join("src"), false, Ignored::at(&root.join("src")).as_ref()).unwrap();
        assert_eq!(names(&deeper), ["main.rs"]);
    }

    #[test]
    fn browsing_lists_folders_first_and_stops_at_home() {
        let tmp = tempfile::tempdir().unwrap();
        let home = dunce::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(home.join("projects/demo")).unwrap();
        std::fs::write(home.join("notes.md"), "").unwrap();
        std::fs::write(home.join(".bashrc"), "").unwrap();

        let value = browse_folder(&home, &home).unwrap();
        assert_eq!(value["path"].as_str().unwrap(), home.to_string_lossy());
        assert!(value["parent"].is_null(), "home is as far up as the picker goes");
        let entries = value["entries"].as_array().unwrap();
        assert_eq!(entries.iter().map(|e| e["name"].as_str().unwrap()).collect::<Vec<_>>(), ["projects", "notes.md"], "hidden entries are left out");

        let value = browse_folder(&home.join("projects"), &home).unwrap();
        assert_eq!(value["parent"].as_str().unwrap(), home.to_string_lossy());
        assert_eq!(value["entries"][0]["name"], "demo");
        assert_eq!(value["entries"][0]["dir"], true);

        let outside = tempfile::tempdir().unwrap();
        assert_eq!(browse_folder(outside.path(), &home).unwrap_err().code, ErrorCode::Forbidden);
    }

    #[test]
    fn reading_reports_text_binary_and_size() {
        let tmp = tempfile::tempdir().unwrap();
        let text = tmp.path().join("a.rs");
        std::fs::write(&text, "fn main() {}\n").unwrap();
        let value = read_file(&text).unwrap();
        assert_eq!(value["text"], "fn main() {}\n");
        assert_eq!(value["binary"], false);
        assert_eq!(value["size"], 13);

        let binary = tmp.path().join("app");
        std::fs::write(&binary, [0x7f, b'E', b'L', b'F', 0, 1]).unwrap();
        let value = read_file(&binary).unwrap();
        assert!(value["text"].is_null() && value["binary"].as_bool().unwrap(), "a NUL byte makes it binary");

        let latin1 = tmp.path().join("notes.txt");
        std::fs::write(&latin1, [b'c', b'a', b'f', 0xe9]).unwrap();
        let value = read_file(&latin1).unwrap();
        assert!(value["text"].is_null() && value["binary"].as_bool().unwrap(), "so does text that is not UTF-8");

        let huge = tmp.path().join("huge.log");
        std::fs::write(&huge, vec![b'a'; MAX_TEXT as usize + 1]).unwrap();
        let value = read_file(&huge).unwrap();
        assert!(value["text"].is_null(), "over five megabytes there is no text");
        assert_eq!(value["binary"], false);
        assert_eq!(value["size"], MAX_TEXT + 1);

        assert_eq!(read_file(&tmp.path().join("missing")).unwrap_err().code, ErrorCode::NotFound);
        assert_eq!(read_file(tmp.path()).unwrap_err().code, ErrorCode::BadRequest);
    }

    #[test]
    fn a_write_replaces_the_file_in_one_step_and_needs_its_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("a.txt");
        write_atomic(&path, "one\n").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "one\n");
        write_atomic(&path, "two\n").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "two\n");
        let left: Vec<String> = std::fs::read_dir(tmp.path()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(left, ["a.txt"], "no temporary file is left behind");

        let missing = tmp.path().join("nope/a.txt");
        assert_eq!(write_atomic(&missing, "x").unwrap_err().code, ErrorCode::NotFound);
        assert!(!tmp.path().join("nope").exists(), "the folder is not created");
    }

    #[cfg(unix)]
    #[test]
    fn a_saved_script_keeps_its_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("run.sh");
        std::fs::write(&path, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        write_atomic(&path, "#!/bin/sh\necho hi\n").unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o755);
    }

    #[test]
    fn search_ranks_the_best_match_first_and_skips_what_git_ignores() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join("src/app")).unwrap();
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::create_dir_all(root.join("target")).unwrap();
        for file in ["src/main.rs", "src/app/mod.rs", "docs/index.md", "README.md", "target/main.rs"] {
            std::fs::write(root.join(file), "").unwrap();
        }
        std::fs::write(root.join(".gitignore"), "target/\n").unwrap();
        git2::Repository::init(&root).unwrap();

        assert_eq!(rank_project(&root, "main", 50), ["src/main.rs"], "the copy inside the ignored folder is left out");
        assert_eq!(rank_project(&root, "index", 50), ["docs/index.md"]);
        assert_eq!(rank_project(&root, "rs", 50), ["src/main.rs", "src/app/mod.rs"], "equally good matches, shorter path first");
        assert_eq!(rank_project(&root, "rs", 1), ["src/main.rs"], "the limit keeps the best");
        assert!(rank_project(&root, "zzz", 50).is_empty());
    }
}
