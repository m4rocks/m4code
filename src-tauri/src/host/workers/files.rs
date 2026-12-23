//! `files.*`: directory listing, reading, writing and search under a project root, and `fs.browse`: the folder picker's
//! way around the user's home (CONTRACT.md).

use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Deserialize;
use serde_json::{Value, json};

use super::parse;
use crate::host::Host;
use crate::protocol::{CodeSymbol, DirEntry, ErrorCode, RpcError};

mod architecture;
pub(super) use architecture::scan_throttled;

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
        "files.architecture" => architecture::scan(host, params).await,
        _ => Err(super::unsupported(method)),
    }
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

/// A client's path, resolved: links and `..` are resolved first, so a path cannot pass a check as one folder and be
/// used as another.
fn resolved(raw: &str) -> Result<PathBuf, RpcError> {
    let asked = std::path::absolute(raw).map_err(|_| RpcError::new(ErrorCode::BadRequest, format!("{raw} is not a path.")))?;
    match dunce::canonicalize(&asked) {
        Ok(path) => Ok(path),
        // A file not written yet: the folder it would land in decides.
        Err(_) => match (asked.parent(), asked.file_name()) {
            (Some(folder), Some(name)) => dunce::canonicalize(folder)
                .map(|folder| folder.join(name))
                .map_err(|_| RpcError::new(ErrorCode::NotFound, "That folder does not exist.")),
            _ => Err(RpcError::new(ErrorCode::BadRequest, format!("{raw} is not a path."))),
        },
    }
}

/// A client's path, resolved and then checked against the host's guard.
pub(crate) fn guarded(host: &Host, raw: &str) -> Result<PathBuf, RpcError> {
    let path = resolved(raw)?;
    if !allowed(host, &path) {
        return Err(outside());
    }
    Ok(path)
}

/// Where an image shown in chat may come from. Agents leave screenshots and renders wherever they like (a temp
/// folder, a scratch drive), so beyond `guarded`'s folders any path is fine except a system folder. The caller still
/// checks that the file is an image.
pub(crate) fn guarded_image(host: &Host, raw: &str) -> Result<PathBuf, RpcError> {
    let path = resolved(raw)?;
    if !allowed(host, &path) && super::super::reserved_folder(&path) {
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
/// appears. What `ignore` holds back is still listed, marked `ignored`, so the editor can grey it out.
fn level(dir: &Path, keep_hidden: bool, ignore: Option<&Ignored>) -> Result<Vec<DirEntry>, RpcError> {
    if !dir.is_dir() {
        return Err(if dir.exists() {
            RpcError::new(ErrorCode::BadRequest, "That is a file, not a folder.")
        } else {
            RpcError::new(ErrorCode::NotFound, "That folder does not exist.")
        });
    }
    let read = std::fs::read_dir(dir).map_err(|e| RpcError::new(ErrorCode::Failed, format!("Could not list that folder: {e}")))?;
    let mut entries: Vec<DirEntry> = Vec::new();
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" || (!keep_hidden && name.starts_with('.')) {
            continue;
        }
        let path = entry.path();
        let ignored = ignore.is_some_and(|rules| rules.hides(&path));
        let dir = entry.file_type().is_ok_and(|t| t.is_dir());
        entries.push(DirEntry { name, path: path.to_string_lossy().into_owned(), dir, ignored });
    }
    entries.sort_by_cached_key(|entry| (!entry.dir, entry.name.to_lowercase()));
    Ok(entries)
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
pub(super) fn read_file(path: &Path) -> Result<Value, RpcError> {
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
        /// What the file held when the editor read it. Saving over anything newer would undo it unseen.
        #[serde(default)]
        expected: Option<String>,
        /// Puts a deleted file back, and so refuses one that something else has put there since.
        #[serde(default)]
        absent: bool,
    }
    let params: Params = parse(params)?;
    let path = guarded(host, &params.path)?;
    run(move || {
        if params.absent {
            return create_with(&path, &params.text);
        }
        if let Some(expected) = params.expected {
            if !path.is_file() {
                return Err(RpcError::new(ErrorCode::Conflict, "This file was deleted since you opened it."));
            }
            if read_file(&path)?["text"].as_str() != Some(&expected) {
                return Err(RpcError::new(ErrorCode::Conflict, "This file changed on disk since you opened it."));
            }
        }
        write_atomic(&path, &params.text)
    }).await?;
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
        let recased = only_case_differs(&from, &to);
        if !recased && std::fs::symlink_metadata(&to).is_ok() {
            return Err(taken(&to));
        }
        if !recased && crate::platform::is_same_or_under(&to, &from) {
            return Err(RpcError::new(ErrorCode::BadRequest, "A folder cannot move into itself."));
        }
        std::fs::rename(&from, &to).map_err(|e| io_failed("move it", e))
    })
    .await?;
    Ok(Value::Null)
}

/// Whether `to` is `from` with other capitals, on a disk that takes both for one file. The folder's own listing tells
/// that from a second file under the new name, which a rename would replace.
fn only_case_differs(from: &Path, to: &Path) -> bool {
    let (Some(folder), Some(old), Some(new)) = (from.parent(), from.file_name(), to.file_name()) else { return false };
    to.parent() == Some(folder)
        && old != new
        && old.to_string_lossy().to_lowercase() == new.to_string_lossy().to_lowercase()
        && std::fs::read_dir(folder).is_ok_and(|entries| entries.flatten().all(|entry| entry.file_name() != new))
}

/// The first of `name`, `name copy`, `name copy 2`… that is free in `folder`, a file's extension kept at the end.
fn free_name(folder: &Path, name: &str, dir: bool) -> PathBuf {
    let candidate = folder.join(name);
    if std::fs::symlink_metadata(&candidate).is_err() {
        return candidate;
    }
    let (stem, extension) = match name.rfind('.') {
        Some(dot) if dot > 0 && !dir => (&name[..dot], &name[dot..]),
        _ => (name, ""),
    };
    (1..)
        .map(|n| folder.join(if n == 1 { format!("{stem} copy{extension}") } else { format!("{stem} copy {n}{extension}") }))
        .find(|path| std::fs::symlink_metadata(path).is_err())
        .expect("some name is free")
}

fn copy_link(from: &Path, to: &Path, kind: std::fs::FileType) -> std::io::Result<()> {
    let target = std::fs::read_link(from)?;
    #[cfg(unix)]
    {
        let _ = kind;
        std::os::unix::fs::symlink(target, to)
    }
    // A folder's link is made as a junction, which unlike a symlink takes no admin rights or Developer Mode.
    #[cfg(windows)]
    if std::os::windows::fs::FileTypeExt::is_symlink_dir(&kind) {
        crate::platform::link_dir(&dunce::canonicalize(from)?, to)
    } else {
        std::os::windows::fs::symlink_file(target, to)
    }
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
    } else if meta.is_symlink() {
        // A link is copied as a link: following it would bring a file from outside the project into it.
        copy_link(from, to, meta.file_type())
    } else {
        std::fs::copy(from, to).map(drop)
    }
}

/// Remove a file, a folder and what is in it, or a link and never what it points at.
fn remove_entry(path: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(path)?;
    if meta.is_symlink() {
        crate::platform::remove_dir_link(path)
    } else if meta.is_dir() {
        std::fs::remove_dir_all(path)
    } else {
        std::fs::remove_file(path)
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
        let dir = existing(&from)?.is_dir();
        if crate::platform::is_same_or_under(&into, &from) {
            return Err(RpcError::new(ErrorCode::BadRequest, "A folder cannot be copied into itself."));
        }
        let name = from.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        let to = free_name(&into, &name, dir);
        copy_entry(&from, &to).map_err(|e| {
            // Half a copy looks like a whole one in the tree. One that something else made first is not ours to remove.
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                let _ = remove_entry(&to);
            }
            io_failed("copy it", e)
        })?;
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
        existing(&path)?;
        remove_entry(&path).map_err(|e| io_failed("delete it", e))
    })
    .await?;
    Ok(Value::Null)
}

fn write_failed(name: &str, error: std::io::Error) -> RpcError {
    RpcError::new(ErrorCode::Failed, format!("Could not write {name}: {error}"))
}

/// Write a file that must not be there yet; the system refuses it when something else has put one there.
pub(super) fn create_with(path: &Path, text: &str) -> Result<(), RpcError> {
    use std::io::Write;
    let name = path.file_name().map_or_else(|| "file".to_string(), |name| name.to_string_lossy().into_owned());
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => RpcError::new(ErrorCode::Conflict, "This file was written again since it was deleted."),
        _ => write_failed(&name, e),
    })?;
    file.write_all(text.as_bytes()).map_err(|e| write_failed(&name, e))
}

/// Write `text` over `path` without ever leaving half a file behind: the text goes to a temporary file beside it, which
/// is then renamed over the file. A missing folder is refused rather than created, so a mistyped path cannot plant a
/// tree of empty folders.
pub(super) fn write_atomic(path: &Path, text: &str) -> Result<(), RpcError> {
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

    #[cfg(unix)]
    #[tokio::test]
    async fn copying_a_link_copies_the_link_and_not_what_it_points_to() {
        let (host, dir) = host();
        let work = dir.path().join("work");
        std::fs::create_dir(&work).unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "secret").unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.txt"), work.join("leak")).unwrap();
        std::os::unix::fs::symlink(outside.path(), work.join("folder")).unwrap();
        for name in ["leak", "folder"] {
            ask(&host, "files.copy", json!({ "from": work.join(name), "into": work })).await.unwrap();
            let copy = work.join(format!("{name} copy"));
            assert_eq!(std::fs::read_link(&copy).unwrap(), std::fs::read_link(work.join(name)).unwrap());
        }
    }

    #[tokio::test]
    async fn a_rename_may_change_only_the_case_but_never_replace_another_file() {
        let (host, dir) = host();
        let work = dir.path().join("work");
        std::fs::create_dir(&work).unwrap();
        std::fs::write(work.join("readme.md"), "hi").unwrap();
        std::fs::write(work.join("other.md"), "other").unwrap();
        ask(&host, "files.rename", json!({ "from": work.join("readme.md"), "to": work.join("README.md") })).await.unwrap();
        let names: Vec<_> = std::fs::read_dir(&work).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert!(names.contains(&"README.md".into()) && !names.contains(&"readme.md".into()), "{names:?}");
        for to in ["other.md", "README.md"] {
            assert!(ask(&host, "files.rename", json!({ "from": work.join("README.md"), "to": work.join(to) })).await.is_err());
        }
    }


    fn host() -> (Arc<Host>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        (host, dir)
    }

    async fn ask(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
        call(host, method, params).await
    }

    #[test]
    fn an_image_may_live_outside_the_projects_but_not_in_a_system_folder() {
        let (host, data) = host();
        let shot = data.path().join("shot.png");
        std::fs::write(&shot, "x").unwrap();
        assert!(guarded_image(&host, &shot.to_string_lossy()).is_ok());
        let system = if cfg!(windows) { "C:/Windows/system.png" } else { "/etc/system.png" };
        assert_eq!(guarded_image(&host, system).unwrap_err().code, ErrorCode::Forbidden);
        assert_eq!(guarded(&host, system).unwrap_err().code, ErrorCode::Forbidden);
    }

    #[tokio::test]
    async fn the_tree_creates_moves_copies_and_deletes_without_overwriting() {
        let (host, data) = host();
        std::fs::create_dir(data.path().join("work")).unwrap();
        let work = dunce::canonicalize(data.path().join("work")).unwrap();
        let at = |name: &str| work.join(name).to_string_lossy().into_owned();

        ask(&host, "files.create", json!({ "path": at("a.txt") })).await.unwrap();
        ask(&host, "files.create", json!({ "path": at("dir"), "dir": true })).await.unwrap();
        assert_eq!(ask(&host, "files.create", json!({ "path": at("a.txt") })).await.unwrap_err().code, ErrorCode::Conflict);
        std::fs::write(work.join("a.txt"), "kept").unwrap();

        let copied = ask(&host, "files.copy", json!({ "from": at("a.txt"), "into": at("") })).await.unwrap();
        assert_eq!(copied, json!(at("a copy.txt")));
        assert_eq!(ask(&host, "files.rename", json!({ "from": at("a copy.txt"), "to": at("a.txt") })).await.unwrap_err().code, ErrorCode::Conflict);
        ask(&host, "files.rename", json!({ "from": at("a copy.txt"), "to": at("dir/b.txt") })).await.unwrap();
        assert!(work.join("dir/b.txt").is_file() && !work.join("a copy.txt").exists());
        assert_eq!(ask(&host, "files.rename", json!({ "from": at("dir"), "to": at("dir/inner") })).await.unwrap_err().code, ErrorCode::BadRequest);

        ask(&host, "files.delete", json!({ "path": at("dir") })).await.unwrap();
        assert!(!work.join("dir").exists());
    }

    #[tokio::test]
    async fn a_name_changes_case_and_a_linked_folder_is_copied_and_deleted_as_a_link() {
        let (host, data) = host();
        std::fs::create_dir_all(data.path().join("work/src.v1/real")).unwrap();
        let work = dunce::canonicalize(data.path().join("work")).unwrap();
        let at = |name: &str| work.join(name).to_string_lossy().into_owned();
        let names = || std::fs::read_dir(&work).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect::<Vec<_>>();

        std::fs::write(work.join("readme.md"), "kept").unwrap();
        ask(&host, "files.rename", json!({ "from": at("readme.md"), "to": at("README.md") })).await.unwrap();
        assert!(names().contains(&"README.md".to_string()) && !names().contains(&"readme.md".to_string()));
        assert_eq!(std::fs::read_to_string(work.join("README.md")).unwrap(), "kept");
        let same = ask(&host, "files.rename", json!({ "from": at("README.md"), "to": at("README.md") })).await;
        assert_eq!(same.unwrap_err().code, ErrorCode::Conflict);

        std::fs::write(work.join("src.v1/real/f"), "x").unwrap();
        crate::platform::link_dir(&work.join("src.v1/real"), &work.join("src.v1/link")).unwrap();
        let copied = ask(&host, "files.copy", json!({ "from": at("src.v1"), "into": at("") })).await.unwrap();
        assert_eq!(copied, json!(at("src.v1 copy")));
        assert!(std::fs::symlink_metadata(work.join("src.v1 copy/link")).unwrap().is_symlink());
        assert!(work.join("src.v1 copy/link/f").is_file());

        ask(&host, "files.delete", json!({ "path": at("src.v1/link") })).await.unwrap();
        assert!(std::fs::symlink_metadata(work.join("src.v1/link")).is_err());
        ask(&host, "files.delete", json!({ "path": at("src.v1 copy") })).await.unwrap();
        assert!(work.join("src.v1/real/f").is_file(), "what a link points at stays");
    }

    #[tokio::test]
    async fn a_save_over_newer_text_is_refused() {
        let (host, dir) = host();
        let path = dir.path().join("a.txt");
        std::fs::write(&path, "read").unwrap();
        let save = |text: &'static str, expected: &'static str| ask(&host, "files.write", json!({"path": path, "text": text, "expected": expected}));
        save("mine", "read").await.unwrap();
        std::fs::write(&path, "the agent's").unwrap();
        assert_eq!(save("mine again", "mine").await.unwrap_err().code, ErrorCode::Conflict);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "the agent's");
        save("mine again", "the agent's").await.unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "mine again");
        std::fs::remove_file(&path).unwrap();
        assert_eq!(save("mine", "mine again").await.unwrap_err().code, ErrorCode::Conflict);
        assert!(!path.exists(), "a deleted file is not put back unasked");
        let again = || ask(&host, "files.write", json!({"path": path, "text": "mine", "absent": true}));
        again().await.unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "mine");
        std::fs::write(&path, "the agent's").unwrap();
        assert_eq!(again().await.unwrap_err().code, ErrorCode::Conflict);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "the agent's");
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

    #[tokio::test]
    async fn a_path_outside_home_projects_and_the_data_folder_is_refused() {
        let (host, data) = host();
        let outside = tempfile::tempdir().unwrap();
        let file = outside.path().join("notes.txt");
        std::fs::write(&file, "x").unwrap();
        if crate::host::path_under_home(outside.path()) {
            return;
        }
        let raw = file.to_string_lossy().into_owned();
        assert_eq!(read(&host, json!({"path": raw})).await.unwrap_err().code, ErrorCode::Forbidden);
        assert_eq!(write(&host, json!({"path": raw, "text": "y"})).await.unwrap_err().code, ErrorCode::Forbidden);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "x");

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
        assert_eq!(listed.as_array().unwrap().len(), 1);
        let error = list(&host, json!({"root": project.to_string_lossy(), "path": elsewhere.to_string_lossy()})).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Forbidden);
    }

    #[tokio::test]
    async fn a_listing_keeps_ignored_entries_and_marks_them() {
        let (host, data) = host();
        let project = data.path().join("project");
        std::fs::create_dir_all(project.join("target")).unwrap();
        git2::Repository::init(&project).unwrap();
        std::fs::write(project.join(".gitignore"), "target/\n").unwrap();
        std::fs::write(project.join("a.rs"), "").unwrap();
        let listed = list(&host, json!({"root": project.to_string_lossy()})).await.unwrap();
        let marks: Vec<(&str, bool)> =
            listed.as_array().unwrap().iter().map(|e| (e["name"].as_str().unwrap(), e["ignored"].as_bool().unwrap())).collect();
        assert_eq!(marks, [("target", true), (".gitignore", false), ("a.rs", false)]);
    }
}
