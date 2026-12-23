//! Shared, lazy, host-owned language servers for agent MCP queries (`lsp_*`).
//!
//! Runs independently of open Monaco tabs, reuses `super::SERVERS` and `super::frame_message`, answers
//! server-initiated LSP requests (`workspace/configuration`, `client/registerCapability`, etc.), syncs disk edits
//! cleanly under a lock, waits for fresh diagnostics after edits, bounds cold-start waits and outputs, and reaps idle
//! servers so `rust-analyzer` or `tsserver` do not linger in RAM.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use serde_json::{Value, json};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};
use tokio::sync::{Notify, oneshot};

use super::{Program, SERVERS, Spec, decode_file_uris, frame_message, read_message};
use crate::host::Host;
use crate::store::db::now_ms;

/// Default idle lifetime before a host-owned LSP server is shut down.
pub const IDLE_TTL: Duration = Duration::from_secs(600);
const INIT_TIMEOUT: Duration = Duration::from_secs(8);
const QUERY_TIMEOUT: Duration = Duration::from_secs(6);
const DIAG_WAIT: Duration = Duration::from_millis(1_500);
const MAX_OUTPUT_CHARS: usize = 12_000;

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    version: i32,
    mtime_nanos: u128,
    len: u64,
}

struct DiagEntry {
    generation: u64,
    items: Vec<Value>,
}

struct PoolClient {
    name: &'static str,
    stdin: Arc<tokio::sync::Mutex<ChildStdin>>,
    next_id: AtomicU64,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    diagnostics: Arc<Mutex<HashMap<String, DiagEntry>>>,
    diag_gen: Arc<AtomicU64>,
    diag_notify: Arc<Notify>,
    opened: tokio::sync::Mutex<HashMap<String, FileStamp>>,
    last_used: AtomicI64,
    alive: Arc<AtomicBool>,
    _child: Child,
}

impl PoolClient {
    async fn start(host: &Host, root: PathBuf, spec: &'static Spec) -> Result<Arc<Self>, String> {
        let (program, args) = spec.command(host).map_err(|e| e.message)?;
        Self::start_with(spec.name, root, program, args, INIT_TIMEOUT).await
    }

    async fn start_with(
        name: &'static str,
        root: PathBuf,
        program: PathBuf,
        args: Vec<String>,
        init_timeout: Duration,
    ) -> Result<Arc<Self>, String> {
        let mut command = std::process::Command::new(&program);
        command.args(&args).current_dir(&root).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        crate::platform::no_window(&mut command);
        let command = crate::platform::on_login_path(command).await?;
        let mut command = tokio::process::Command::from(command);
        command.kill_on_drop(true);
        let mut child = command.spawn().map_err(|e| format!("Could not start the {name} language server: {e}"))?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            return Err(format!("The {name} language server has no stdio pipes."));
        };

        let root_uri = url::Url::from_directory_path(&root)
            .map_err(|()| format!("Could not form a file URI for {}", root.display()))?
            .to_string();
        let root_name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();

        let stdin = Arc::new(tokio::sync::Mutex::new(stdin));
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> = Default::default();
        let diagnostics: Arc<Mutex<HashMap<String, DiagEntry>>> = Default::default();
        let diag_gen = Arc::new(AtomicU64::new(0));
        let diag_notify = Arc::new(Notify::new());
        let alive = Arc::new(AtomicBool::new(true));

        let client = Arc::new(Self {
            name,
            stdin: stdin.clone(),
            next_id: AtomicU64::new(1),
            pending: pending.clone(),
            diagnostics: diagnostics.clone(),
            diag_gen: diag_gen.clone(),
            diag_notify: diag_notify.clone(),
            opened: tokio::sync::Mutex::new(HashMap::new()),
            last_used: AtomicI64::new(now_ms()),
            alive: alive.clone(),
            _child: child,
        });

        let reader_stdin = stdin;
        let reader_pending = pending;
        let reader_diag = diagnostics;
        let reader_gen = diag_gen;
        let reader_notify = diag_notify;
        let reader_alive = alive;
        let reader_folder = json!([{ "uri": root_uri, "name": root_name }]);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            while let Some(mut msg) = read_message(&mut reader).await {
                decode_file_uris(&mut msg);
                let method = msg.get("method").and_then(Value::as_str);
                let id = msg.get("id").cloned();

                // Server-to-client request (has both `method` and `id`): answer it instead of treating as a response.
                if let (Some(method), Some(req_id)) = (method, id.as_ref()) {
                    let result = server_request_reply(method, &msg["params"], &reader_folder);
                    let reply = json!({ "jsonrpc": "2.0", "id": req_id, "result": result });
                    let frame = frame_message(&reply);
                    let mut guard = reader_stdin.lock().await;
                    let _ = guard.write_all(&frame).await;
                    let _ = guard.flush().await;
                    continue;
                }

                // Response to a client request (`id` without `method`).
                if method.is_none()
                    && let Some(resp_id) = id.and_then(|v| v.as_u64())
                {
                    if let Some(tx) = reader_pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&resp_id) {
                        let _ = tx.send(msg);
                    }
                    continue;
                }

                // Server notification (`method` without `id`).
                if method == Some("textDocument/publishDiagnostics")
                    && let Some(uri) = msg.pointer("/params/uri").and_then(Value::as_str)
                {
                    let items = msg.pointer("/params/diagnostics").and_then(Value::as_array).cloned().unwrap_or_default();
                    let next = reader_gen.fetch_add(1, Ordering::Relaxed) + 1;
                    reader_diag.lock().unwrap_or_else(|e| e.into_inner()).insert(
                        normalize_uri_key(uri),
                        DiagEntry { generation: next, items },
                    );
                    reader_notify.notify_waiters();
                }
            }
            reader_alive.store(false, Ordering::Relaxed);
            reader_pending.lock().unwrap_or_else(|e| e.into_inner()).clear();
        });

        let init_params = json!({
            "processId": std::process::id(),
            "rootUri": root_uri,
            "rootPath": root.to_string_lossy(),
            "workspaceFolders": [{ "uri": root_uri, "name": root_name }],
            "capabilities": {
                "workspace": {
                    "configuration": true,
                    "workspaceFolders": true,
                    "symbol": {}
                },
                "window": { "workDoneProgress": true },
                "textDocument": {
                    "synchronization": { "didSave": false, "dynamicRegistration": false },
                    "hover": { "contentFormat": ["plaintext", "markdown"] },
                    "definition": { "linkSupport": true },
                    "references": {},
                    "documentSymbol": { "hierarchicalDocumentSymbolSupport": true },
                    "publishDiagnostics": {}
                }
            }
        });
        client.request("initialize", init_params, init_timeout).await.map_err(|why| {
            format!("The {name} language server is still starting or unavailable ({why}); fall back to file search.")
        })?;
        client.notify("initialized", json!({})).await?;
        Ok(client)
    }

    fn touch(&self) {
        self.last_used.store(now_ms(), Ordering::Relaxed);
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Relaxed)
    }

    async fn write_frame(&self, body: &Value) -> Result<(), String> {
        let frame = frame_message(body);
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(&frame).await.map_err(|e| format!("The {} language server stopped listening: {e}", self.name))?;
        stdin.flush().await.map_err(|e| format!("The {} language server stopped listening: {e}", self.name))
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        self.touch();
        self.write_frame(&json!({"jsonrpc": "2.0", "method": method, "params": params})).await
    }

    async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        self.touch();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, tx);
        if let Err(err) = self.write_frame(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})).await {
            self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            return Err(err);
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(msg)) => {
                if let Some(error) = msg.get("error") {
                    let text = error["message"].as_str().unwrap_or("LSP error");
                    return Err(format!("{} returned an error: {text}", self.name));
                }
                Ok(msg.get("result").cloned().unwrap_or(Value::Null))
            }
            Ok(Err(_)) => Err(format!("The {} language server exited while answering {method}.", self.name)),
            Err(_) => {
                self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                Err(format!("The {} language server is still indexing or timed out on {method}; fall back to file search.", self.name))
            }
        }
    }

    /// Ensures `path` is open and up to date with disk contents before a query runs. Holds the `opened` lock across
    /// `notify` so concurrent calls never send `didOpen`/`didChange` out of order.
    async fn sync_file(&self, path: &Path, language_id: &'static str) -> Result<(String, bool, u64), String> {
        let meta = std::fs::metadata(path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
        let mtime_nanos = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
        let len = meta.len();
        let uri = file_uri(path)?;
        let key = normalize_uri_key(&uri);
        let mut opened = self.opened.lock().await;
        if let Some(stamp) = opened.get(&key)
            && stamp.mtime_nanos == mtime_nanos
            && stamp.len == len
        {
            return Ok((uri, false, self.diag_gen.load(Ordering::Relaxed)));
        }
        let text = std::fs::read_to_string(path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
        let before_gen = self.diag_gen.load(Ordering::Relaxed);
        match opened.get_mut(&key) {
            Some(stamp) => {
                let next_version = stamp.version + 1;
                self.notify("textDocument/didChange", json!({
                    "textDocument": { "uri": uri, "version": next_version },
                    "contentChanges": [{ "text": text }]
                })).await?;
                stamp.version = next_version;
                stamp.mtime_nanos = mtime_nanos;
                stamp.len = len;
            }
            None => {
                self.notify("textDocument/didOpen", json!({
                    "textDocument": { "uri": uri, "languageId": language_id, "version": 1, "text": text }
                })).await?;
                opened.insert(key, FileStamp { version: 1, mtime_nanos, len });
            }
        }
        Ok((uri, true, before_gen))
    }

    /// Wait up to `DIAG_WAIT` for a `publishDiagnostics` update newer than `since_gen` for `uri`.
    async fn wait_fresh_diagnostics(&self, uri: &str, since_gen: u64) -> Option<Vec<Value>> {
        let key = normalize_uri_key(uri);
        let deadline = tokio::time::Instant::now() + DIAG_WAIT;
        loop {
            {
                let guard = self.diagnostics.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(entry) = guard.get(&key)
                    && entry.generation > since_gen
                {
                    return Some(entry.items.clone());
                }
            }
            if tokio::time::Instant::now() >= deadline {
                return None;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let _ = tokio::time::timeout(remaining, self.diag_notify.notified()).await;
        }
    }

}

fn server_request_reply(method: &str, params: &Value, workspace_folders: &Value) -> Value {
    match method {
        "workspace/configuration" => {
            let count = params.get("items").and_then(Value::as_array).map_or(0, Vec::len);
            Value::Array(vec![Value::Null; count])
        }
        "workspace/workspaceFolders" => workspace_folders.clone(),
        _ => Value::Null,
    }
}

type ClientMap = HashMap<(PathBuf, &'static str), Arc<PoolClient>>;

#[derive(Default, Clone)]
pub struct LspPool {
    clients: Arc<tokio::sync::Mutex<ClientMap>>,
}

impl LspPool {
    async fn get(&self, host: &Host, root: &Path, spec: &'static Spec) -> Result<Arc<PoolClient>, String> {
        let key = (root.to_path_buf(), spec.name);
        {
            let mut guard = self.clients.lock().await;
            if let Some(existing) = guard.get(&key) {
                if existing.is_alive() {
                    existing.touch();
                    return Ok(existing.clone());
                }
                guard.remove(&key);
            }
        }
        let created = PoolClient::start(host, root.to_path_buf(), spec).await?;
        let mut guard = self.clients.lock().await;
        if let Some(existing) = guard.get(&key)
            && existing.is_alive()
        {
            return Ok(existing.clone());
        }
        guard.insert(key, created.clone());
        Ok(created)
    }

    /// Drop language servers idle longer than `max_idle` (dropping kills their child process).
    pub async fn reap_idle(&self, max_idle: Duration) -> usize {
        let cutoff = now_ms() - max_idle.as_millis() as i64;
        let mut guard = self.clients.lock().await;
        let before = guard.len();
        guard.retain(|_, client| client.is_alive() && client.last_used.load(Ordering::Relaxed) > cutoff);
        before.saturating_sub(guard.len())
    }
}

/// Fast check used at session startup to hide `lsp_*` tools when no language server is available for `cwd`.
pub fn has_available_server(cwd: &Path) -> bool {
    !detected_specs(cwd).is_empty()
}

fn detected_specs(cwd: &Path) -> Vec<&'static Spec> {
    let mut found = Vec::new();
    let subdirs: Vec<PathBuf> = std::fs::read_dir(cwd)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .take(30)
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    for spec in SERVERS {
        if !spec_installed(spec) {
            continue;
        }
        let root_hit = spec.root_markers.iter().any(|m| cwd.join(m).is_file())
            || subdirs.iter().any(|d| spec.root_markers.iter().any(|m| d.join(m).is_file()));
        if root_hit {
            found.push(spec);
        }
    }
    if found.is_empty()
        && let Ok(entries) = std::fs::read_dir(cwd)
    {
        for entry in entries.flatten().take(40) {
            if let Some((spec, _)) = Spec::for_path(&entry.path())
                && spec_installed(spec)
                && !found.iter().any(|s| s.name == spec.name)
            {
                found.push(spec);
            }
        }
    }
    found
}

fn spec_installed(spec: &Spec) -> bool {
    match spec.program {
        Program::TypeScript => crate::harness::find("node").is_some(),
        Program::OnPath { binary, .. } => crate::harness::find(binary).is_some(),
    }
}

/// Nearest ancestor directory inside `workspace` holding one of `spec.root_markers`, or `workspace` itself.
fn server_root_for(workspace: &Path, spec: &Spec, file: Option<&Path>) -> PathBuf {
    if let Some(file) = file {
        for ancestor in file.ancestors().skip(1) {
            if !ancestor.starts_with(workspace) {
                break;
            }
            if spec.root_markers.iter().any(|marker| ancestor.join(marker).is_file()) {
                return ancestor.to_path_buf();
            }
        }
    }
    if spec.root_markers.iter().any(|marker| workspace.join(marker).is_file()) {
        return workspace.to_path_buf();
    }
    if let Ok(entries) = std::fs::read_dir(workspace) {
        for entry in entries.flatten().take(30) {
            let path = entry.path();
            if path.is_dir() && spec.root_markers.iter().any(|marker| path.join(marker).is_file()) {
                return path;
            }
        }
    }
    workspace.to_path_buf()
}

fn file_uri(path: &Path) -> Result<String, String> {
    let real = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    url::Url::from_file_path(&real)
        .map(String::from)
        .map_err(|()| format!("Could not form a file URI for {}", path.display()))
}

fn normalize_uri_key(uri: &str) -> String {
    let decoded = url::Url::parse(uri)
        .ok()
        .and_then(|u| u.to_file_path().ok())
        .map(|p| dunce::canonicalize(&p).unwrap_or(p).to_string_lossy().into_owned())
        .unwrap_or_else(|| uri.to_owned());
    if cfg!(windows) { decoded.to_ascii_lowercase() } else { decoded }
}

fn ensure_trusted_workspace(host: &Host, cwd: &str, project_id: Option<&str>) -> Result<PathBuf, String> {
    let root = super::super::workers::files::guarded(host, cwd).map_err(|e| e.message)?;
    let projects = host.db.projects();
    let by_id = project_id.is_some_and(|id| projects.iter().any(|p| p.id == id && p.trusted));
    let by_path = || {
        let main = crate::git::detect(&root).map(|git| dunce::canonicalize(git.main_checkout()).unwrap_or_else(|_| git.main_checkout().to_path_buf()));
        projects.iter().filter(|p| p.trusted).any(|p| {
            dunce::canonicalize(&p.path).ok().is_some_and(|proj| {
                crate::platform::is_same_or_under(&root, &proj)
                    || main.as_ref().is_some_and(|m| crate::platform::is_same_or_under(m, &proj))
            })
        })
    };
    if !by_id && !by_path() {
        return Err("Language server tools only run inside trusted projects.".into());
    }
    Ok(root)
}

fn resolve_in_workspace(host: &Host, cwd: &str, project_id: Option<&str>, raw: &str) -> Result<(PathBuf, PathBuf), String> {
    let root = ensure_trusted_workspace(host, cwd, project_id)?;
    let candidate = Path::new(raw.trim());
    let joined = if candidate.is_absolute() { candidate.to_path_buf() } else { root.join(candidate) };
    let canonical = dunce::canonicalize(&joined).map_err(|_| format!("File not found: {raw}"))?;
    if !canonical.starts_with(&root) {
        return Err(format!("Path escapes the session workspace: {raw}"));
    }
    if !canonical.is_file() {
        return Err(format!("Not a file: {raw}"));
    }
    Ok((root, canonical))
}

fn rel_display(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn uri_to_rel(root: &Path, uri: &str) -> String {
    url::Url::parse(uri)
        .ok()
        .and_then(|u| u.to_file_path().ok())
        .map(|p| rel_display(root, &dunce::canonicalize(&p).unwrap_or(p)))
        .unwrap_or_else(|| uri.to_owned())
}

fn truncate_output(text: String) -> String {
    if text.chars().count() <= MAX_OUTPUT_CHARS {
        return text;
    }
    let cut: String = text.chars().take(MAX_OUTPUT_CHARS).collect();
    format!("{cut}\n… [truncated to {MAX_OUTPUT_CHARS} chars]")
}

fn one_based_pos(args: &Value) -> Result<(u64, u64), String> {
    let line = args["line"].as_u64().filter(|&n| n >= 1).ok_or("Pass a 1-based `line`.")?;
    let col = args["column"].as_u64().filter(|&n| n >= 1).unwrap_or(1);
    Ok((line - 1, col - 1))
}

struct SyncedFile {
    workspace: PathBuf,
    rel: String,
    client: Arc<PoolClient>,
    uri: String,
    changed: bool,
    before_gen: u64,
}

async fn open_and_sync(host: &Arc<Host>, cwd: &str, project_id: Option<&str>, raw: &str) -> Result<SyncedFile, String> {
    let (workspace, file) = resolve_in_workspace(host, cwd, project_id, raw)?;
    let rel = rel_display(&workspace, &file);
    let (spec, lang_id) = Spec::for_path(&file).ok_or_else(|| format!("No language server supports {rel}."))?;
    let root = server_root_for(&workspace, spec, Some(&file));
    let client = host.language_servers.pool.get(host, &root, spec).await?;
    let (uri, changed, before_gen) = client.sync_file(&file, lang_id).await?;
    Ok(SyncedFile { workspace, rel, client, uri, changed, before_gen })
}

fn still_computing(s: &SyncedFile) -> String {
    format!("{}: diagnostics are still being computed by {} (try again shortly or run a check).", s.rel, s.client.name)
}

/// Entry point for `lsp_*` MCP tools called by an agent in session `asking`.
pub async fn tool(host: &Arc<Host>, asking: &str, tool: &str, args: &Value) -> Result<String, String> {
    let thread = host.db.thread(asking).ok_or("m4code doesn't know this session.")?;
    let out = match tool {
        "lsp_diagnostics" => {
            let raw = args["path"].as_str().map(str::trim).filter(|s| !s.is_empty())
                .ok_or("Pass `path` (a file relative to the workspace) to inspect diagnostics.")?;
            let s = open_and_sync(host, &thread.cwd, thread.project_id.as_deref(), raw).await?;
            let items = match s.client.request("textDocument/diagnostic", json!({"textDocument": {"uri": s.uri}}), Duration::from_secs(3)).await {
                Ok(val) if val.get("items").and_then(Value::as_array).is_some() => {
                    val["items"].as_array().cloned().unwrap_or_default()
                }
                _ => {
                    if s.changed {
                        match s.client.wait_fresh_diagnostics(&s.uri, s.before_gen).await {
                            Some(fresh) => fresh,
                            None => return Ok(still_computing(&s)),
                        }
                    } else {
                        // Nothing published yet is not the same as nothing wrong.
                        match s.client.wait_fresh_diagnostics(&s.uri, 0).await {
                            Some(known) => known,
                            None => return Ok(still_computing(&s)),
                        }
                    }
                }
            };
            format_diagnostics(&s.rel, &items)
        }
        "lsp_definition" => {
            let raw = args["path"].as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or("Pass `path`, `line`, and `column`.")?;
            let (line, col) = one_based_pos(args)?;
            let s = open_and_sync(host, &thread.cwd, thread.project_id.as_deref(), raw).await?;
            let result = s.client.request("textDocument/definition", json!({
                "textDocument": { "uri": s.uri },
                "position": { "line": line, "character": col }
            }), QUERY_TIMEOUT).await?;
            format_definitions(&s.workspace, &result)
        }
        "lsp_references" => {
            let raw = args["path"].as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or("Pass `path`, `line`, and `column`.")?;
            let (line, col) = one_based_pos(args)?;
            let limit = args["limit"].as_u64().unwrap_or(30).clamp(1, 100) as usize;
            let s = open_and_sync(host, &thread.cwd, thread.project_id.as_deref(), raw).await?;
            let result = s.client.request("textDocument/references", json!({
                "textDocument": { "uri": s.uri },
                "position": { "line": line, "character": col },
                "context": { "includeDeclaration": true }
            }), QUERY_TIMEOUT).await?;
            format_references(&s.workspace, &result, limit)
        }
        "lsp_symbols" => {
            if let Some(raw) = args["path"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                let s = open_and_sync(host, &thread.cwd, thread.project_id.as_deref(), raw).await?;
                let result = s.client.request("textDocument/documentSymbol", json!({
                    "textDocument": { "uri": s.uri }
                }), QUERY_TIMEOUT).await?;
                format_document_symbols(&s.rel, &result)
            } else if let Some(query) = args["query"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                let workspace = ensure_trusted_workspace(host, &thread.cwd, thread.project_id.as_deref())?;
                let spec = args["language"].as_str().and_then(Spec::for_language)
                    .or_else(|| detected_specs(&workspace).into_iter().next())
                    .ok_or("Pass `path` or `language` (no default language server detected for this workspace).")?;
                let root = server_root_for(&workspace, spec, None);
                let client = host.language_servers.pool.get(host, &root, spec).await?;
                let result = client.request("workspace/symbol", json!({ "query": query }), QUERY_TIMEOUT).await?;
                format_workspace_symbols(&workspace, &result)
            } else {
                return Err("Pass either `path` (file outline) or `query` (workspace symbol search).".into());
            }
        }
        "lsp_hover" => {
            let raw = args["path"].as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or("Pass `path`, `line`, and `column`.")?;
            let (line, col) = one_based_pos(args)?;
            let s = open_and_sync(host, &thread.cwd, thread.project_id.as_deref(), raw).await?;
            let result = s.client.request("textDocument/hover", json!({
                "textDocument": { "uri": s.uri },
                "position": { "line": line, "character": col }
            }), QUERY_TIMEOUT).await?;
            format_hover(&result)
        }
        other => return Err(format!("m4code has no LSP tool {other}.")),
    };
    Ok(truncate_output(out))
}

fn format_diagnostics(rel: &str, items: &[Value]) -> String {
    if items.is_empty() {
        return format!("{rel}: 0 diagnostics.");
    }
    let mut lines = Vec::with_capacity(items.len().min(60) + 1);
    lines.push(format!("{rel}: {} diagnostics", items.len()));
    for item in items.iter().take(60) {
        let line = item.pointer("/range/start/line").and_then(Value::as_u64).unwrap_or(0) + 1;
        let col = item.pointer("/range/start/character").and_then(Value::as_u64).unwrap_or(0) + 1;
        let sev = match item.get("severity").and_then(Value::as_u64) {
            Some(1) => "error",
            Some(2) => "warning",
            Some(3) => "info",
            Some(4) => "hint",
            _ => "diag",
        };
        let msg = item.get("message").and_then(Value::as_str).unwrap_or("").replace('\n', " ");
        lines.push(format!("- {rel}:{line}:{col} [{sev}] {msg}"));
    }
    if items.len() > 60 {
        lines.push(format!("… and {} more", items.len() - 60));
    }
    lines.join("\n")
}

fn extract_locations(result: &Value) -> Vec<(String, u64, u64)> {
    let items: Vec<&Value> = match result {
        Value::Array(arr) => arr.iter().collect(),
        Value::Object(_) => vec![result],
        _ => vec![],
    };
    let mut out = Vec::new();
    for item in items {
        let uri = item.get("targetUri").or_else(|| item.get("uri")).and_then(Value::as_str);
        let range = item.get("targetSelectionRange").or_else(|| item.get("targetRange")).or_else(|| item.get("range"));
        if let (Some(uri), Some(range)) = (uri, range) {
            let start = range.pointer("/start/line").and_then(Value::as_u64).unwrap_or(0);
            let end = range.pointer("/end/line").and_then(Value::as_u64).unwrap_or(start);
            out.push((uri.to_owned(), start, end));
        }
    }
    out
}

fn snippet_at(uri: &str, start_line: u64, max_lines: usize) -> String {
    let Ok(url) = url::Url::parse(uri) else { return String::new() };
    let Ok(path) = url.to_file_path() else { return String::new() };
    let Ok(text) = std::fs::read_to_string(path) else { return String::new() };
    let start = start_line as usize;
    text.lines()
        .enumerate()
        .skip(start)
        .take(max_lines)
        .map(|(i, line)| format!("  {:>4} | {line}", i + 1))
        .collect::<Vec<_>>()
        .join("\n")
}

fn format_definitions(workspace: &Path, result: &Value) -> String {
    let locs = extract_locations(result);
    if locs.is_empty() {
        return "No definition found.".into();
    }
    locs.into_iter()
        .take(8)
        .map(|(uri, start, end)| {
            let rel = uri_to_rel(workspace, &uri);
            let header = format!("{rel}:{}-{}", start + 1, end + 1);
            let slice = snippet_at(&uri, start, 12);
            if slice.is_empty() { header } else { format!("{header}\n{slice}") }
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn format_references(workspace: &Path, result: &Value, limit: usize) -> String {
    let locs = extract_locations(result);
    if locs.is_empty() {
        return "No references found.".into();
    }
    let total = locs.len();
    let mut lines = vec![format!("{total} references (showing up to {limit}):")];
    for (uri, start, _) in locs.into_iter().take(limit) {
        let rel = uri_to_rel(workspace, &uri);
        let preview = url::Url::parse(&uri)
            .ok()
            .and_then(|u| u.to_file_path().ok())
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|t| t.lines().nth(start as usize).map(|s| s.trim().to_owned()))
            .unwrap_or_default();
        lines.push(format!("- {rel}:{}  {preview}", start + 1));
    }
    lines.join("\n")
}

fn symbol_kind(kind: u64) -> &'static str {
    match kind {
        5 => "class",
        6 => "method",
        9 => "constructor",
        10 => "enum",
        11 => "interface",
        12 => "fn",
        13 => "var",
        14 => "const",
        22 => "enum_member",
        23 => "struct",
        _ => "symbol",
    }
}

fn push_doc_symbols(out: &mut Vec<String>, items: &[Value], depth: usize) {
    for item in items {
        if out.len() >= 120 {
            return;
        }
        let name = item["name"].as_str().unwrap_or("");
        let kind = symbol_kind(item["kind"].as_u64().unwrap_or(0));
        let line = item
            .pointer("/selectionRange/start/line")
            .or_else(|| item.pointer("/range/start/line"))
            .or_else(|| item.pointer("/location/range/start/line"))
            .and_then(Value::as_u64)
            .unwrap_or(0)
            + 1;
        let indent = "  ".repeat(depth);
        out.push(format!("{indent}- {kind} {name} (L{line})"));
        if let Some(children) = item.get("children").and_then(Value::as_array) {
            push_doc_symbols(out, children, depth + 1);
        }
    }
}

fn format_document_symbols(rel: &str, result: &Value) -> String {
    let Some(items) = result.as_array() else {
        return format!("{rel}: no symbols reported.");
    };
    if items.is_empty() {
        return format!("{rel}: no symbols reported.");
    }
    let mut lines = vec![format!("{rel} symbols:")];
    push_doc_symbols(&mut lines, items, 0);
    lines.join("\n")
}

fn format_workspace_symbols(workspace: &Path, result: &Value) -> String {
    let Some(items) = result.as_array() else {
        return "No matching symbols.".into();
    };
    if items.is_empty() {
        return "No matching symbols.".into();
    }
    let mut lines = Vec::new();
    for item in items.iter().take(40) {
        let name = item["name"].as_str().unwrap_or("");
        let kind = symbol_kind(item["kind"].as_u64().unwrap_or(0));
        let uri = item.pointer("/location/uri").and_then(Value::as_str).unwrap_or("");
        let line = item.pointer("/location/range/start/line").and_then(Value::as_u64).unwrap_or(0) + 1;
        lines.push(format!("- {kind} {name} · {}:{line}", uri_to_rel(workspace, uri)));
    }
    lines.join("\n")
}

fn format_hover(result: &Value) -> String {
    let contents = match result.get("contents") {
        Some(v) => v,
        None => return "No hover information at this position.".into(),
    };
    let text = match contents {
        Value::String(s) => s.clone(),
        Value::Object(map) => map.get("value").and_then(Value::as_str).unwrap_or("").to_owned(),
        Value::Array(items) => items
            .iter()
            .filter_map(|v| v.as_str().or_else(|| v.get("value").and_then(Value::as_str)))
            .collect::<Vec<_>>()
            .join("\n\n"),
        _ => String::new(),
    };
    if text.trim().is_empty() { "No hover information at this position.".into() } else { text.trim().to_owned() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_guard_rejects_path_escape() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let repo = dir.path().join("repo");
        let outside = dir.path().join("secret.rs");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(repo.join("main.rs"), "fn main() {}\n").unwrap();
        std::fs::write(&outside, "secret").unwrap();
        let host = Host::open(data).unwrap();
        let repo_str = repo.to_string_lossy().into_owned();
        let project_id = host.db.add_project(&repo_str, "repo", true).unwrap();
        assert!(resolve_in_workspace(&host, &repo_str, Some(&project_id), "main.rs").is_ok());
        assert!(resolve_in_workspace(&host, &repo_str, Some(&project_id), "../secret.rs").is_err());

        // Linked worktrees live under host.data outside the repository path and inherit trust via project_id.
        let wt = host.data.join("worktrees").join("wt1");
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(wt.join("lib.rs"), "pub fn f() {}\n").unwrap();
        let wt_str = wt.to_string_lossy().into_owned();
        assert!(resolve_in_workspace(&host, &wt_str, Some(&project_id), "lib.rs").is_ok());
        assert!(resolve_in_workspace(&host, &wt_str, None, "lib.rs").is_err());
    }

    #[test]
    fn root_markers_resolve_nested_project_roots_generically() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("backend");
        std::fs::create_dir_all(nested.join("src")).unwrap();
        std::fs::write(nested.join("Cargo.toml"), "[package]\nname = \"x\"\n").unwrap();
        let file = nested.join("src").join("lib.rs");
        std::fs::write(&file, "").unwrap();
        let (spec, lang) = Spec::for_path(&file).unwrap();
        assert_eq!((spec.name, lang), ("Rust", "rust"));
        assert_eq!(server_root_for(dir.path(), spec, Some(&file)), nested);
    }

    #[test]
    fn formatters_produce_compact_bounded_output() {
        let diags = vec![json!({"range": {"start": {"line": 9, "character": 4}}, "severity": 1, "message": "mismatched types"})];
        let out = format_diagnostics("src/lib.rs", &diags);
        assert!(out.contains("src/lib.rs:10:5 [error] mismatched types"), "{out}");
        assert_eq!(format_diagnostics("src/lib.rs", &[]), "src/lib.rs: 0 diagnostics.");

        let syms = json!([{"name": "route", "kind": 12, "selectionRange": {"start": {"line": 41, "character": 0}}}]);
        let sout = format_document_symbols("src/lib.rs", &syms);
        assert!(sout.contains("- fn route (L42)"), "{sout}");

        let huge = "a".repeat(MAX_OUTPUT_CHARS + 500);
        let cut = truncate_output(huge);
        assert!(cut.contains("truncated"));
        assert!(cut.chars().count() < MAX_OUTPUT_CHARS + 64);
    }

    #[tokio::test]
    async fn fake_lsp_handles_server_requests_syncs_disk_waits_for_fresh_diagnostics_and_reaps_idle() {
        let Some(node) = crate::harness::find("node") else { return };
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("fake-lsp.mjs");
        let file = dir.path().join("sample.ts");
        std::fs::write(&file, "export function greet() { return 1; }\n").unwrap();
        std::fs::write(
            &script,
            r#"
import { stdin, stdout } from "node:process";
let buf = Buffer.alloc(0);
let openCount = 0, changeCount = 0, cfgAnswered = 0, pendingHoverId = null;
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  stdout.write(body);
}
stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf("\r\n\r\n");
    if (idx === -1) break;
    const m = /Content-Length:\s*(\d+)/i.exec(buf.slice(0, idx).toString("ascii"));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.slice(idx + 4, idx + 4 + len).toString("utf8"));
    buf = buf.slice(idx + 4 + len);
    if (!msg.method && msg.id === 2) {
      if (Array.isArray(msg.result) && msg.result.length === 2) cfgAnswered++;
      if (pendingHoverId !== null) {
        const hid = pendingHoverId;
        pendingHoverId = null;
        send({ jsonrpc: "2.0", id: hid, result: { contents: { kind: "plaintext", value: `open=${openCount} change=${changeCount} cfg=${cfgAnswered}` } } });
      }
      continue;
    }
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
    } else if (msg.method === "textDocument/didOpen") {
      openCount++;
      send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri: msg.params.textDocument.uri, diagnostics: [{ range: { start: { line: 0, character: 0 } }, severity: 2, message: `opened:${openCount}` }] }
      });
    } else if (msg.method === "textDocument/didChange") {
      changeCount++;
      send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri: msg.params.textDocument.uri, diagnostics: [{ range: { start: { line: 0, character: 0 } }, severity: 1, message: `changed:${changeCount}` }] }
      });
    } else if (msg.method === "textDocument/hover") {
      // Emit a server-to-client request with colliding id=2 BEFORE answering hover!
      pendingHoverId = msg.id;
      send({ jsonrpc: "2.0", id: 2, method: "workspace/configuration", params: { items: [{ section: "ts" }, { section: "js" }] } });
    }
  }
});
"#,
        )
        .unwrap();

        // A CI runner's first launch of node can take most of the initialize timeout, so pay that before timing it.
        assert!(tokio::process::Command::new(&node).args(["-e", ""]).status().await.unwrap().success());

        let client = PoolClient::start_with("Fake", dir.path().to_path_buf(), node, vec![script.to_string_lossy().into_owned()], Duration::from_secs(20))
            .await
            .unwrap();
        let (uri, changed1, gen1) = client.sync_file(&file, "typescript").await.unwrap();
        assert!(changed1);
        let diags1 = client.wait_fresh_diagnostics(&uri, gen1).await.unwrap();
        assert_eq!(diags1[0]["message"], "opened:1");

        let (_, changed2, _) = client.sync_file(&file, "typescript").await.unwrap();
        assert!(!changed2, "unchanged file must not resend didChange");

        std::fs::write(&file, "export function greet() { return 42; }\n// modified\n").unwrap();
        let (_, changed3, gen3) = client.sync_file(&file, "typescript").await.unwrap();
        assert!(changed3);
        let diags3 = client.wait_fresh_diagnostics(&uri, gen3).await.unwrap();
        assert_eq!(diags3[0]["message"], "changed:1");

        // Client request id=2 collides with the server's workspace/configuration id=2 — must NOT collide!
        let hover = client.request("textDocument/hover", json!({"textDocument": {"uri": uri}, "position": {"line": 0, "character": 0}}), Duration::from_secs(10)).await.unwrap();
        assert_eq!(format_hover(&hover), "open=1 change=1 cfg=1");

        let pool = LspPool::default();
        client.last_used.store(now_ms() - 900_000, Ordering::Relaxed);
        pool.clients.lock().await.insert((dir.path().to_path_buf(), "Fake"), client);
        assert_eq!(pool.reap_idle(IDLE_TTL).await, 1);
        assert!(pool.clients.lock().await.is_empty());
    }
}
