//! `lsp.*`: language servers for the editor (CONTRACT.md). The host runs the server for a file's language in a project
//! folder (`SERVERS` says which program serves which languages) and relays its JSON-RPC both ways: `lsp.send` writes
//! messages to the server, and what the server writes comes back as `lsp` events to the socket that started it, and to
//! no other.
//!
//! A server reads the project the way an editor on this machine would: its `tsconfig.json` or `Cargo.toml`, its
//! dependencies and its toolchain. Monaco's client knows none of that, so the host fills in the folder when it relays
//! `initialize`, and smooths over the client's quirks (see `send` and `decode_file_uris`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};

use super::Host;
use super::terminals::CALLER;
use crate::protocol::{ErrorCode, Event, RpcError};

pub mod pool;

const TYPESCRIPT_SERVER: &str = include_str!("typescript-language-server.mjs");

/// How the host starts a language server.
pub(super) enum Program {
    /// The bundled `typescript-language-server`, run with Node.
    TypeScript,
    /// A server installed on this machine, found on PATH; `install` says how to get it when it is missing.
    OnPath { binary: &'static str, args: &'static [&'static str], install: &'static str },
}

/// A language server the host can run: the Monaco language ids it serves, its file extensions (`(ext, lsp_language_id)`),
/// project root markers, and its program. A language the editor should understand is one more row here.
pub(super) struct Spec {
    pub(super) name: &'static str,
    pub(super) languages: &'static [&'static str],
    pub(super) extensions: &'static [(&'static str, &'static str)],
    pub(super) root_markers: &'static [&'static str],
    pub(super) program: Program,
}

pub(super) const SERVERS: &[Spec] = &[
    Spec {
        name: "TypeScript",
        languages: &["typescript", "javascript"],
        extensions: &[
            ("ts", "typescript"), ("tsx", "typescriptreact"), ("mts", "typescript"), ("cts", "typescript"),
            ("js", "javascript"), ("jsx", "javascriptreact"), ("mjs", "javascript"), ("cjs", "javascript"),
        ],
        root_markers: &["tsconfig.json", "jsconfig.json", "package.json"],
        program: Program::TypeScript,
    },
    Spec {
        name: "Rust",
        languages: &["rust"],
        extensions: &[("rs", "rust")],
        root_markers: &["Cargo.toml"],
        program: Program::OnPath { binary: "rust-analyzer", args: &[], install: "rustup component add rust-analyzer" },
    },
    Spec {
        name: "Go",
        languages: &["go"],
        extensions: &[("go", "go")],
        root_markers: &["go.mod"],
        program: Program::OnPath { binary: "gopls", args: &[], install: "go install golang.org/x/tools/gopls@latest" },
    },
    Spec {
        name: "Python",
        languages: &["python"],
        extensions: &[("py", "python"), ("pyi", "python")],
        root_markers: &["pyproject.toml", "pyrightconfig.json", "requirements.txt", "setup.py"],
        program: Program::OnPath { binary: "pyright-langserver", args: &["--stdio"], install: "npm install -g pyright" },
    },
    Spec {
        name: "C and C++",
        languages: &["c", "cpp"],
        extensions: &[
            ("c", "c"), ("h", "c"),
            ("cc", "cpp"), ("cpp", "cpp"), ("cxx", "cpp"), ("hpp", "cpp"), ("hh", "cpp"), ("hxx", "cpp"),
        ],
        root_markers: &["compile_commands.json", "CMakeLists.txt"],
        program: Program::OnPath { binary: "clangd", args: &[], install: "install clangd from LLVM" },
    },
];

impl Spec {
    pub(super) fn for_language(language: &str) -> Option<&'static Spec> {
        SERVERS.iter().find(|spec| spec.languages.contains(&language))
    }

    pub(super) fn for_path(path: &Path) -> Option<(&'static Spec, &'static str)> {
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        SERVERS.iter().find_map(|spec| {
            spec.extensions
                .iter()
                .find(|(e, _)| *e == ext)
                .map(|(_, lang_id)| (spec, *lang_id))
        })
    }

    /// The program and its arguments, or why it cannot run here.
    pub(super) fn command(&self, host: &Host) -> Result<(PathBuf, Vec<String>), RpcError> {
        let missing = |what: String| RpcError::new(ErrorCode::NotFound, what);
        match self.program {
            Program::TypeScript => {
                let node = crate::harness::find("node")
                    .ok_or_else(|| missing("Node.js was not found on PATH, so TypeScript has no language server.".into()))?;
                let script = crate::harness::claude::helper::install_into(&host.data, "typescript-language-server", TYPESCRIPT_SERVER)
                    .map_err(|e| RpcError::new(ErrorCode::Failed, format!("Could not prepare the language server: {e}")))?;
                Ok((node, vec![script.to_string_lossy().into_owned(), "--stdio".into()]))
            }
            Program::OnPath { binary, args, install } => {
                let program = crate::harness::find(binary)
                    .ok_or_else(|| missing(format!("{binary} was not found on PATH, so {} has no language server. Install it with: {install}", self.name)))?;
                Ok((program, args.iter().map(|arg| (*arg).to_owned()).collect()))
            }
        }
    }
}

/// The biggest message the relay accepts from a server, so a broken one cannot make the host allocate without bound.
const MAX_MESSAGE: usize = 64 * 1024 * 1024;

struct Server {
    root: PathBuf,
    stdin: Arc<tokio::sync::Mutex<ChildStdin>>,
    /// Lowercased document URIs to the file's real one (see `true_case`), kept because every keystroke sends one.
    cased: Arc<Mutex<HashMap<String, String>>>,
    /// Dropping it kills the process (`kill_on_drop`).
    _child: Child,
}

#[derive(Default, Clone)]
pub struct LanguageServers {
    servers: Arc<Mutex<HashMap<String, Server>>>,
    /// Server id to the socket that started it: its messages go there alone, and it ends with that socket.
    owners: Arc<Mutex<HashMap<String, String>>>,
    /// Host-owned lazy LSP clients shared across agent MCP queries, independent of open editor tabs.
    pub pool: pool::LspPool,
}

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "lsp.start" => start(host, params).await,
        "lsp.send" => send(host, params).await,
        "lsp.stop" => stop(host, params).await,
        other => Err(RpcError::new(ErrorCode::Unsupported, format!("{other} is not available."))),
    }
}

fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))
}

fn connection() -> Option<String> {
    CALLER.try_with(|caller| caller.connection.clone()).ok()
}

/// `lsp.start { root, language }`: the language server for a Monaco `language` in `root`, answered with its id and every
/// language it serves, so the editor starts one server for a TypeScript and a JavaScript file.
async fn start(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        root: String,
        language: String,
    }
    let P { root, language } = parse(params)?;
    let spec = Spec::for_language(&language)
        .ok_or_else(|| RpcError::new(ErrorCode::Unsupported, format!("There is no language server for {language}.")))?;
    let root = super::workers::files::guarded(host, &root)?;
    if !root.is_dir() {
        return Err(RpcError::new(ErrorCode::NotFound, "That folder does not exist."));
    }
    let (program, args) = spec.command(host)?;

    let mut command = std::process::Command::new(program);
    command.args(args).current_dir(&root).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    crate::platform::no_window(&mut command);
    let command = crate::platform::on_login_path(command).await.map_err(|why| RpcError::new(ErrorCode::Failed, why))?;
    let mut command = tokio::process::Command::from(command);
    command.kill_on_drop(true);
    let mut child = command.spawn().map_err(|e| RpcError::new(ErrorCode::Failed, format!("The {} language server did not start: {e}", spec.name)))?;
    let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        return Err(RpcError::new(ErrorCode::Failed, "The language server has no pipes."));
    };

    let id = uuid::Uuid::now_v7().to_string();
    let servers = &host.language_servers;
    servers.servers.lock().unwrap().insert(id.clone(), Server { root, stdin: Arc::new(tokio::sync::Mutex::new(stdin)), cased: Default::default(), _child: child });
    let owner = connection();
    if let Some(owner) = owner.clone() {
        servers.owners.lock().unwrap().insert(id.clone(), owner);
    }
    let reader_host = host.clone();
    let reader_id = id.clone();
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        while let Some(mut message) = read_message(&mut reader).await {
            decode_file_uris(&mut message);
            reader_host.publish_to(Event::Lsp { id: reader_id.clone(), message }, owner.as_deref());
        }
        // The server ended (or wrote something unreadable): forget it and say so, so the editor can start another.
        forget(&reader_host, &reader_id);
        reader_host.publish_to(Event::LspExit { id: reader_id }, owner.as_deref());
    });
    // The socket closed while this started, perhaps before the server was there for `close_of` to find.
    if super::terminals::caller().is_some_and(|caller| caller.is_gone()) {
        forget(host, &id);
        return Err(no_such_server());
    }
    Ok(json!({ "id": id, "languages": spec.languages }))
}

/// `lsp.send { id, messages }`: JSON-RPC messages for the server, written in order, from the socket that started it.
/// Calls on one socket run side by side, so a client keeps its messages in order by sending the next batch only once
/// the last call answered; whatever queued up meanwhile goes in one batch.
async fn send(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        id: String,
        messages: Vec<Value>,
    }
    let P { id, messages } = parse(params)?;
    let servers = &host.language_servers;
    if let (Some(owner), Some(caller)) = (servers.owners.lock().unwrap().get(&id).cloned(), connection())
        && owner != caller
    {
        return Err(no_such_server());
    }
    let (stdin, root, cased) = {
        let map = servers.servers.lock().unwrap();
        let server = map.get(&id).ok_or_else(no_such_server)?;
        (server.stdin.clone(), server.root.clone(), server.cased.clone())
    };
    let mut framed = Vec::new();
    for mut message in messages {
        match message.get("method").and_then(Value::as_str) {
            Some("initialize") => rooted(&mut message, &root),
            Some("textDocument/didOpen" | "textDocument/didChange" | "textDocument/didClose") => {
                if let Some(uri) = message.pointer_mut("/params/textDocument/uri") {
                    let real = cased.lock().unwrap().get(uri.as_str().unwrap_or_default()).cloned();
                    let real = real.or_else(|| {
                        let found = true_case_uri(uri.as_str()?)?;
                        cased.lock().unwrap().insert(uri.as_str()?.to_owned(), found.clone());
                        Some(found)
                    });
                    if let Some(real) = real {
                        *uri = json!(real);
                    }
                }
                react_language(&mut message);
            }
            _ => {}
        }
        framed.extend_from_slice(&frame_message(&message));
    }
    let mut stdin = stdin.lock().await;
    let written = async {
        stdin.write_all(&framed).await?;
        stdin.flush().await
    };
    written.await.map_err(|e| RpcError::new(ErrorCode::Failed, format!("The language server stopped listening: {e}")))?;
    Ok(Value::Null)
}

/// `lsp.stop { id }`. Stopping one that already ended is not an error.
async fn stop(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        id: String,
    }
    let P { id } = parse(params)?;
    let owner = host.language_servers.owners.lock().unwrap().get(&id).cloned();
    if owner.is_some() && owner != connection() {
        return Err(no_such_server());
    }
    forget(host, &id);
    Ok(Value::Null)
}

/// Stop every server `connection` started, so none outlives the socket that drove it.
pub fn close_of(host: &Arc<Host>, connection: &str) {
    let ids: Vec<String> = {
        let owners = host.language_servers.owners.lock().unwrap();
        owners.iter().filter(|(_, owner)| owner.as_str() == connection).map(|(id, _)| id.clone()).collect()
    };
    for id in ids {
        forget(host, &id);
    }
}

fn forget(host: &Host, id: &str) {
    // The `Server` drops outside the map's lock; dropping it kills the process.
    let server = host.language_servers.servers.lock().unwrap().remove(id);
    host.language_servers.owners.lock().unwrap().remove(id);
    drop(server);
}

fn no_such_server() -> RpcError {
    RpcError::new(ErrorCode::NotFound, "No such language server.")
}

/// Points an `initialize` request at the project: its folder as the root and only workspace folder. Monaco's client
/// sends `rootUri: null`, and without a root the server finds neither the project's TypeScript nor its `tsconfig.json`.
fn rooted(message: &mut Value, root: &Path) {
    let Some(params) = message.get_mut("params").and_then(Value::as_object_mut) else { return };
    let Ok(uri) = url::Url::from_directory_path(root) else { return };
    let uri = uri.to_string();
    let name = root.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    params.insert("rootUri".into(), json!(uri));
    params.insert("rootPath".into(), json!(root.to_string_lossy()));
    params.insert("workspaceFolders".into(), json!([{ "uri": uri, "name": name }]));
}

/// Monaco's client lowercases the URI it opens, changes and closes a document by, while its requests name the file as
/// it is; the server then answers every request with "not opened". The file's real name puts the two back together,
/// on Linux too, where the lowercased path names nothing.
fn true_case_uri(uri: &str) -> Option<String> {
    let path = url::Url::parse(uri).ok()?.to_file_path().ok()?;
    let mut real = PathBuf::new();
    for component in path.components() {
        let std::path::Component::Normal(name) = component else {
            real.push(component);
            continue;
        };
        let wanted = name.to_string_lossy().to_lowercase();
        let found = std::fs::read_dir(&real)
            .ok()?
            .flatten()
            .map(|entry| entry.file_name())
            .find(|entry| entry == name || entry.to_string_lossy().to_lowercase() == wanted)?;
        real.push(found);
    }
    url::Url::from_file_path(real).ok().map(String::from)
}

/// Monaco names a `.tsx` file's language `typescript` (and a `.jsx` file's `javascript`); the server takes that to mean no
/// JSX and reads every tag as a type assertion. LSP has `typescriptreact` and `javascriptreact` for them.
fn react_language(message: &mut Value) {
    let Some(document) = message.pointer_mut("/params/textDocument").and_then(Value::as_object_mut) else { return };
    let uri = document.get("uri").and_then(Value::as_str).unwrap_or_default().to_ascii_lowercase();
    let react = if uri.ends_with(".tsx") {
        "typescriptreact"
    } else if uri.ends_with(".jsx") {
        "javascriptreact"
    } else {
        return;
    };
    if let Some(language) = document.get_mut("languageId") {
        *language = json!(react);
    }
}

/// The server writes `file:///c%3A/a%20b.ts`; Monaco's client keys its documents by `file:///c:/a b.ts` and only
/// lowercases what comes back, so an encoded URI matches no document and its diagnostics land nowhere. Every `file:`
/// URI in a server message, as a value or as a key (a workspace edit's `changes`), is decoded to the client's form.
pub(super) fn decode_file_uris(value: &mut Value) {
    match value {
        Value::String(text) if text.starts_with("file:") => *text = decode_uri(text),
        Value::Array(items) => items.iter_mut().for_each(decode_file_uris),
        Value::Object(map) => {
            let keys: Vec<String> = map.keys().filter(|key| key.starts_with("file:")).cloned().collect();
            for key in keys {
                if let Some(entry) = map.remove(&key) {
                    map.insert(decode_uri(&key), entry);
                }
            }
            map.values_mut().for_each(decode_file_uris);
        }
        _ => {}
    }
}

/// Percent-decodes a URI except `#`, `?` and `%` themselves, which the client's form keeps encoded.
fn decode_uri(uri: &str) -> String {
    let bytes = uri.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let decoded = (bytes[at] == b'%' && at + 2 < bytes.len())
            .then(|| std::str::from_utf8(&bytes[at + 1..at + 3]).ok().and_then(|hex| u8::from_str_radix(hex, 16).ok()))
            .flatten()
            .filter(|byte| !matches!(byte, b'#' | b'?' | b'%'));
        match decoded {
            Some(byte) => {
                out.push(byte);
                at += 3;
            }
            None => {
                out.push(bytes[at]);
                at += 1;
            }
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| uri.to_owned())
}

/// Frame one JSON-RPC message in the LSP base protocol (`Content-Length` header + UTF-8 body).
pub(super) fn frame_message(body: &Value) -> Vec<u8> {
    let encoded = body.to_string();
    let mut framed = Vec::with_capacity(encoded.len() + 32);
    framed.extend_from_slice(format!("Content-Length: {}\r\n\r\n", encoded.len()).as_bytes());
    framed.extend_from_slice(encoded.as_bytes());
    framed
}

/// One message in the LSP base protocol: headers, a blank line, then `Content-Length` bytes of JSON. `None` once the
/// stream ends or stops making sense.
pub(super) async fn read_message<R: tokio::io::AsyncBufRead + Unpin>(reader: &mut R) -> Option<Value> {
    let mut length: Option<usize> = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).await.ok()? == 0 {
            return None;
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().ok();
        }
    }
    let length = length.filter(|length| *length <= MAX_MESSAGE)?;
    let mut body = vec![0; length];
    reader.read_exact(&mut body).await.ok()?;
    serde_json::from_slice(&body).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reads_framed_messages_one_after_another() {
        let first = r#"{"jsonrpc":"2.0","id":1,"result":null}"#;
        let second = r#"{"jsonrpc":"2.0","method":"x","params":{"s":"é"}}"#;
        let stream = format!("Content-Length: {}\r\n\r\n{first}Content-Type: utf-8\r\nContent-Length: {}\r\n\r\n{second}", first.len(), second.len());
        let mut reader = BufReader::new(stream.as_bytes());
        assert_eq!(read_message(&mut reader).await, Some(json!({"jsonrpc": "2.0", "id": 1, "result": null})));
        assert_eq!(read_message(&mut reader).await, Some(json!({"jsonrpc": "2.0", "method": "x", "params": {"s": "é"}})));
        assert_eq!(read_message(&mut reader).await, None);
    }

    #[test]
    fn a_lowercased_document_uri_gets_the_real_file_name_back() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("Src")).unwrap();
        std::fs::write(dir.path().join("Src").join("Main.tsx"), "").unwrap();
        let real = url::Url::from_file_path(dunce::canonicalize(dir.path()).unwrap().join("Src").join("Main.tsx")).unwrap().to_string();
        assert_eq!(true_case_uri(&real.to_lowercase()), Some(real.clone()));
        assert_eq!(true_case_uri(&real), Some(real));
    }

    #[test]
    fn server_uris_come_back_in_the_clients_form() {
        let mut message = json!({"params": {"uri": "file:///c%3A/a%20b/%23x.ts", "changes": {"file:///c%3A/y.ts": [{"uri": "untitled:%3A"}]}}});
        decode_file_uris(&mut message);
        assert_eq!(message, json!({"params": {"uri": "file:///c:/a b/%23x.ts", "changes": {"file:///c:/y.ts": [{"uri": "untitled:%3A"}]}}}));
    }

    #[test]
    fn a_tsx_file_opens_as_typescriptreact() {
        let mut message = json!({"method": "textDocument/didOpen", "params": {"textDocument": {"uri": "file:///a/B.TSX", "languageId": "typescript"}}});
        react_language(&mut message);
        assert_eq!(message["params"]["textDocument"]["languageId"], json!("typescriptreact"));
        let mut plain = json!({"params": {"textDocument": {"uri": "file:///a/b.ts", "languageId": "typescript"}}});
        react_language(&mut plain);
        assert_eq!(plain["params"]["textDocument"]["languageId"], json!("typescript"));
    }

    #[test]
    fn each_language_has_one_server() {
        assert_eq!(Spec::for_language("javascript").map(|spec| spec.name), Some("TypeScript"));
        assert_eq!(Spec::for_language("rust").map(|spec| spec.name), Some("Rust"));
        assert!(Spec::for_language("plaintext").is_none());
        let mut seen = std::collections::HashSet::new();
        assert!(SERVERS.iter().flat_map(|spec| spec.languages).all(|language| seen.insert(*language)), "a language names two servers");
    }

    #[test]
    fn initialize_is_pointed_at_the_project() {
        let root = std::env::temp_dir();
        let mut message = json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"rootUri": null, "capabilities": {}}});
        rooted(&mut message, &root);
        let uri = url::Url::from_directory_path(&root).unwrap().to_string();
        assert_eq!(message["params"]["rootUri"], json!(uri));
        assert_eq!(message["params"]["workspaceFolders"][0]["uri"], json!(uri));
        assert_eq!(message["params"]["capabilities"], json!({}));
    }
}
