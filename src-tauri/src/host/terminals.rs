//! Terminals: a PTY per terminal on the host, streamed to clients as `terminal` events (CONTRACT.md).
//!
//! Nothing here renders: the client owns the screen, so the host only moves bytes. Output is read on a thread of its
//! own and published as UTF-8 text, and the child is dropped as soon as it ends.

use std::collections::HashMap;
use std::future::Future;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtyPair, PtySize, native_pty_system};
use serde::Deserialize;
use serde_json::{Value, json};

use super::Host;
use crate::protocol::{ErrorCode, Event, RpcError};

/// How long the output thread waits for the child's status once the PTY has closed, before it reports no code.
const SETTLE: Duration = Duration::from_millis(1_000);

/// How often the same wait looks again.
const SETTLE_STEP: Duration = Duration::from_millis(20);

tokio::task_local! {
    /// The socket a terminal call arrived on. `rpc::dispatch` carries no connection, so the transport sets this around
    /// each call; without it a terminal belongs to nobody, which is how tests and host jobs call in.
    pub static CALLER: Caller;
}

/// The socket a call arrived on, and what its device may do.
#[derive(Clone, Debug)]
pub struct Caller {
    pub connection: String,
    pub scopes: Vec<String>,
    /// Set once the socket has closed. What it opened is closed with it, and a call still running then must not leave
    /// a terminal or a language server behind.
    pub gone: Arc<AtomicBool>,
}

impl Caller {
    pub fn is_gone(&self) -> bool {
        self.gone.load(Ordering::SeqCst)
    }

    fn opens_terminals(&self) -> bool {
        self.scopes.iter().any(|scope| scope == "terminal")
    }
}

/// Run `work` as `caller`, so a terminal opened in it records which socket owns it.
pub async fn as_caller<F: Future>(caller: Caller, work: F) -> F::Output {
    CALLER.scope(caller, work).await
}

pub(super) fn caller() -> Option<Caller> {
    CALLER.try_with(Clone::clone).ok()
}

/// One open terminal. Its reader lives on the output thread, so the master stays here to resize and to keep the
/// session open for as long as a client holds it. The writer is behind its own lock: a shell that stopped reading
/// blocks only the writes to it, never the map other calls need.
struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    closed: Arc<AtomicBool>,
}

/// What a new terminal runs, where, and at what size.
struct Opening {
    cwd: PathBuf,
    program: String,
    args: Vec<String>,
    cols: u16,
    rows: u16,
}

#[derive(Default, Clone)]
pub struct Terminals {
    sessions: Arc<Mutex<HashMap<String, Session>>>,
    /// Terminal id to the socket that opened it: its output goes there alone, and it ends with that socket.
    owners: Arc<Mutex<HashMap<String, String>>>,
}

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "terminal.open" => open(host, params).await,
        "terminal.input" => input(host, params).await,
        "terminal.resize" => resize(host, params),
        "terminal.close" => close(host, params).await,
        other => Err(RpcError::new(ErrorCode::Unsupported, format!("{other} is not available yet."))),
    }
}

fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))
}

fn no_such_terminal() -> RpcError {
    RpcError::new(ErrorCode::NotFound, "No such terminal.")
}

fn stopped(error: tokio::task::JoinError) -> RpcError {
    RpcError::new(ErrorCode::Failed, format!("The terminal task stopped: {error}"))
}

/// `terminal.open`: start a shell in `cwd` and stream it to the socket that asked. The client resizes it once it knows
/// its own font.
async fn open(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        cwd: String,
        cols: u16,
        rows: u16,
    }
    let P { cwd, cols, rows } = parse(params)?;
    let cwd = guarded(host, &cwd)?;
    let (program, args) = shell(&host.settings());
    let id = open_command(host, cwd, program, args, cols, rows, None).await?;
    Ok(json!({ "id": id }))
}

/// Start a specific host command (such as a harness installer or CLI sign-in) in a PTY owned by the current RPC
/// caller. When the process exits, `TerminalExit` is published immediately and `on_exit` runs on a background
/// thread so slow PATH/harness refreshes never delay the exit notification.
pub async fn open_command(
    host: &Arc<Host>,
    cwd: PathBuf,
    program: String,
    args: Vec<String>,
    cols: u16,
    rows: u16,
    on_exit: Option<Box<dyn FnOnce(Option<i32>) + Send>>,
) -> Result<String, RpcError> {
    let caller = caller();
    if caller.as_ref().is_some_and(|caller| !caller.opens_terminals()) {
        return Err(RpcError::new(ErrorCode::Forbidden, "This device may not terminal.open (needs the terminal scope)."));
    }
    let id = uuid::Uuid::now_v7().to_string();
    let owner = caller.as_ref().map(|caller| caller.connection.clone());
    let opening = Opening { cwd, program, args, cols, rows };
    let started = id.clone();
    let starting = host.clone();
    tokio::task::spawn_blocking(move || starting.terminals.start(&starting, started, owner, opening, on_exit))
        .await
        .map_err(stopped)??;
    // The socket closed while this started, perhaps before the terminal was there for `close_of` to find.
    if caller.is_some_and(|caller| caller.is_gone()) {
        end(host, &id).await;
        return Err(no_such_terminal());
    }
    Ok(id)
}

/// `terminal.input`: what the user typed, written to the child.
async fn input(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        id: String,
        data: String,
    }
    let P { id, data } = parse(params)?;
    // The writer is cloned out and the map lock released before the write: a child that stopped reading would
    // otherwise hold the map and block resize, which runs on the runtime.
    let writer = {
        let sessions = host.terminals.sessions.lock().unwrap();
        sessions.get(&id).ok_or_else(no_such_terminal)?.writer.clone()
    };
    tokio::task::spawn_blocking(move || {
        let mut writer = writer.lock().unwrap();
        writer.write_all(data.as_bytes()).and_then(|()| writer.flush()).map_err(|e| {
            RpcError::new(ErrorCode::Failed, format!("The terminal did not take the input: {e}"))
        })
    })
    .await
    .map_err(stopped)??;
    Ok(Value::Null)
}

/// `terminal.resize`: tell the child's terminal the size the client draws. The map is held for the ioctl alone.
fn resize(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        id: String,
        cols: u16,
        rows: u16,
    }
    let P { id, cols, rows } = parse(params)?;
    let sessions = host.terminals.sessions.lock().unwrap();
    let session = sessions.get(&id).ok_or_else(no_such_terminal)?;
    session.master.resize(size(cols, rows)).map_err(|e| RpcError::new(ErrorCode::Failed, format!("The terminal could not be resized: {e}")))?;
    Ok(Value::Null)
}

/// `terminal.close`: end the child and forget it.
async fn close(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        id: String,
    }
    let P { id } = parse(params)?;
    end(host, &id).await;
    Ok(Value::Null)
}

impl Terminals {
    pub(super) fn has_sessions(&self) -> bool {
        !self.sessions.lock().unwrap().is_empty()
    }

    /// The socket that opened `id`, if one did.
    pub fn owner(&self, id: &str) -> Option<String> {
        self.owners.lock().unwrap().get(id).cloned()
    }

    /// Start `program` in a new PTY and read it on a thread of its own. Creating a process can take a moment, which is
    /// why every caller runs this off the async runtime.
    fn start(
        &self,
        host: &Arc<Host>,
        id: String,
        owner: Option<String>,
        opening: Opening,
        on_exit: Option<Box<dyn FnOnce(Option<i32>) + Send>>,
    ) -> Result<(), RpcError> {
        let Opening { cwd, program, args, cols, rows } = opening;
        let PtyPair { slave, master } = native_pty_system().openpty(size(cols, rows))
            .map_err(|e| RpcError::new(ErrorCode::Failed, format!("The terminal could not be opened: {e}")))?;
        let reader = master.try_clone_reader().map_err(|e| RpcError::new(ErrorCode::Failed, format!("The terminal's output could not be read: {e}")))?;
        let writer = master.take_writer().map_err(|e| RpcError::new(ErrorCode::Failed, format!("The terminal could not be written to: {e}")))?;
        let mut command = CommandBuilder::new(&program);
        command.args(&args);
        command.cwd(&cwd);
        command.env("TERM", "xterm-256color");
        #[cfg(unix)]
        if on_exit.is_some() {
            crate::platform::ensure_login_path();
            if let Some(path) = crate::platform::LOGIN_PATH.lock().ok().and_then(|path| path.clone()) {
                command.env("PATH", path);
            }
        }
        // Git Bash's and MSYS2's login profile changes to the home folder unless this is set, which would drop the
        // folder the shell was opened in.
        command.env("CHERE_INVOKING", "1");
        let mut child = slave.spawn_command(command).map_err(|e| RpcError::new(ErrorCode::Failed, format!("{program} could not be started: {e}")))?;
        // The slave must go, or the master never reads the end of the child's output.
        drop(slave);
        let killer = child.clone_killer();
        let closed = Arc::new(AtomicBool::new(false));
        let exit_code: Arc<Mutex<Option<i32>>> = Arc::new(Mutex::new(None));
        let writer = Arc::new(Mutex::new(writer));
        self.sessions.lock().unwrap().insert(id.clone(), Session { master, writer, killer, closed: closed.clone() });
        if let Some(owner) = owner.clone() {
            self.owners.lock().unwrap().insert(id.clone(), owner);
        }
        let waiter_terminals = self.clone();
        let waiter_id = id.clone();
        let waiter_code = exit_code.clone();
        std::thread::spawn(move || {
            let code = child.wait().ok().map(|status| status.exit_code() as i32);
            *waiter_code.lock().unwrap() = code;
            // Drop `Session` (and its ConPTY `master` on Windows) outside the map mutex so `ClosePseudoConsole`
            // never blocks other terminal operations while signaling EOF to `pump`.
            let session = waiter_terminals.sessions.lock().unwrap().remove(&waiter_id);
            drop(session);
        });
        let host = host.clone();
        std::thread::spawn(move || pump(host, id, owner, reader, exit_code, closed, on_exit));
        Ok(())
    }
}

/// Close every terminal `connection` opened, so a socket that goes away leaves no PTY running behind it.
pub async fn close_of(host: &Arc<Host>, connection: &str) {
    let ids: Vec<String> = {
        let owners = host.terminals.owners.lock().unwrap();
        owners.iter().filter(|(_, owner)| owner.as_str() == connection).map(|(id, _)| id.clone()).collect()
    };
    for id in ids {
        end(host, &id).await;
    }
}

/// End `id` and forget it. Closing one that already exited is not an error: the client cannot know when the shell
/// ended on its own.
async fn end(host: &Arc<Host>, id: &str) {
    let session = host.terminals.sessions.lock().unwrap().remove(id);
    host.terminals.owners.lock().unwrap().remove(id);
    if let Some(mut session) = session {
        session.closed.store(true, Ordering::Release);
        // Ending it off the runtime; the waiter thread reaps the child once killed.
        tokio::task::spawn_blocking(move || {
            let _ = session.killer.kill();
            drop(session.master);
        })
        .await
        .ok();
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(1), cols: cols.max(1), pixel_width: 0, pixel_height: 0 }
}

/// Read the child's output until the PTY closes, publishing what the client draws; then report the exit and forget
/// the terminal so a closed one holds nothing. The events go to `owner`, the socket that opened it.
fn pump(
    host: Arc<Host>,
    id: String,
    owner: Option<String>,
    mut reader: Box<dyn Read + Send>,
    exit_code: Arc<Mutex<Option<i32>>>,
    closed: Arc<AtomicBool>,
    on_exit: Option<Box<dyn FnOnce(Option<i32>) + Send>>,
) {
    let mut pending: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                pending.extend_from_slice(&chunk[..n]);
                let text = take_text(&mut pending);
                if !text.is_empty() {
                    host.publish_to(Event::Terminal { id: id.clone(), data: text }, owner.as_deref());
                }
            }
        }
    }
    let session = host.terminals.sessions.lock().unwrap().remove(&id);
    drop(session);
    // A terminal a client closed gets no event: the client knows it closed it.
    if !closed.load(Ordering::Acquire) {
        let code = wait_for_code(&exit_code);
        host.publish_to(Event::TerminalExit { id: id.clone(), code }, owner.as_deref());
        if let Some(callback) = on_exit {
            std::thread::spawn(move || callback(code));
        }
    } else if let Some(callback) = on_exit {
        // Still run cleanup callbacks (e.g. releasing an in-flight guard) when cancelled.
        std::thread::spawn(move || callback(None));
    }
    host.terminals.owners.lock().unwrap().remove(&id);
}

/// Wait briefly for the waiter thread to record the exit code when the PTY hits EOF right before `wait()` returns.
fn wait_for_code(exit_code: &Mutex<Option<i32>>) -> Option<i32> {
    let began = Instant::now();
    loop {
        if let Some(code) = *exit_code.lock().unwrap() {
            return Some(code);
        }
        if began.elapsed() >= SETTLE {
            return None;
        }
        std::thread::sleep(SETTLE_STEP);
    }
}

/// The readable part of `pending` as text, keeping a multi-byte character a read boundary cut in half for the next
/// read, and replacing bytes that can never be a character.
fn take_text(pending: &mut Vec<u8>) -> String {
    let mut text = String::new();
    loop {
        let (valid, error_len) = match std::str::from_utf8(pending) {
            Ok(all) => {
                text.push_str(all);
                pending.clear();
                return text;
            }
            Err(error) => (error.valid_up_to(), error.error_len()),
        };
        if let Ok(prefix) = std::str::from_utf8(&pending[..valid]) {
            text.push_str(prefix);
        }
        match error_len {
            Some(invalid) => {
                text.push('\u{FFFD}');
                pending.drain(..valid + invalid);
            }
            None => {
                pending.drain(..valid);
                return text;
            }
        }
    }
}

/// The program and arguments a new terminal runs: the shell set in Settings, else the user's own login shell.
fn shell(settings: &crate::store::Settings) -> (String, Vec<String>) {
    match settings.shell.as_deref().map(str::trim).filter(|shell| !shell.is_empty()) {
        Some(chosen) => (chosen.to_string(), Vec::new()),
        None => crate::platform::default_shell(None),
    }
}

/// A client's `cwd`, resolved so links and `..` cannot carry the request out of what the host may open.
fn guarded(host: &Host, raw: &str) -> Result<PathBuf, RpcError> {
    let asked = std::path::absolute(raw).map_err(|_| RpcError::new(ErrorCode::BadRequest, format!("{raw} is not a path.")))?;
    let path = dunce::canonicalize(&asked).ok().filter(|path| path.is_dir())
        .ok_or_else(|| RpcError::new(ErrorCode::NotFound, format!("{raw} is not a folder.")))?;
    if allowed(host, &path) {
        Ok(path)
    } else {
        Err(RpcError::new(ErrorCode::Forbidden, "That folder is outside what this host can open."))
    }
}

/// Whether the host may open `path`, which is resolved already: its own guard, and the same guard against resolved
/// roots, because a root stored through a link only matches once both sides are resolved.
fn allowed(host: &Host, path: &Path) -> bool {
    if host.allowed_path(path) {
        return true;
    }
    let roots = std::iter::once(host.data.clone())
        .chain(directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()))
        .chain(host.db.projects().into_iter().map(|project| PathBuf::from(project.path)));
    roots.filter_map(|root| dunce::canonicalize(root).ok()).any(|root| path.starts_with(root))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host() -> (Arc<Host>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        host.set_setting("shell", json!(if cfg!(windows) { "cmd.exe" } else { "/bin/sh" })).unwrap();
        (host, dir)
    }

    fn socket(connection: &str, scopes: &[&str]) -> Caller {
        Caller { connection: connection.into(), scopes: scopes.iter().map(|s| s.to_string()).collect(), gone: Default::default() }
    }

    async fn open_on(host: &Arc<Host>, cwd: &Path, connection: &str, scopes: &[&str]) -> Result<String, RpcError> {
        let opened = as_caller(socket(connection, scopes), call(host, "terminal.open", json!({ "cwd": cwd.to_string_lossy(), "cols": 80, "rows": 24 }))).await?;
        Ok(opened["id"].as_str().unwrap().to_string())
    }

    #[tokio::test]
    async fn a_cwd_outside_what_the_host_may_open_is_refused() {
        let (host, data) = host();
        let outside = tempfile::tempdir().unwrap();
        if crate::host::path_under_home(outside.path()) {
            return;
        }
        let refused = call(&host, "terminal.open", json!({ "cwd": outside.path().to_string_lossy(), "cols": 80, "rows": 24 })).await.unwrap_err();
        assert_eq!(refused.code, ErrorCode::Forbidden);
        let escape = data.path().join("..").join(outside.path().file_name().unwrap());
        let refused = call(&host, "terminal.open", json!({ "cwd": escape.to_string_lossy(), "cols": 80, "rows": 24 })).await.unwrap_err();
        assert_eq!(refused.code, ErrorCode::Forbidden);
    }

    // Typed at a Unix shell; a Windows console ends a line, and answers its terminal, another way.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_terminals_output_goes_to_the_socket_that_opened_it_to_its_last_word() {
        let (host, data) = host();
        let mut events = host.subscribe();
        let id = open_on(&host, data.path(), "socket-a", &["read", "terminal"]).await.unwrap();
        assert_eq!(host.terminals.owner(&id).as_deref(), Some("socket-a"));
        call(&host, "terminal.input", json!({ "id": id, "data": "echo hi\nexit\n" })).await.unwrap();
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let published = events.recv().await.unwrap();
                let exited = matches!(published.event, Event::TerminalExit { .. });
                if exited || matches!(published.event, Event::Terminal { .. }) {
                    assert_eq!(published.socket.as_deref(), Some("socket-a"));
                }
                if exited {
                    break;
                }
            }
        }).await.expect("the shell exits");
    }

    #[tokio::test]
    async fn a_terminal_whose_socket_closed_while_it_opened_is_ended() {
        let (host, data) = host();
        let caller = socket("socket-a", &["terminal"]);
        caller.gone.store(true, Ordering::SeqCst);
        as_caller(caller, call(&host, "terminal.open", json!({ "cwd": data.path().to_string_lossy(), "cols": 80, "rows": 24 }))).await.unwrap_err();
        assert!(!host.terminals.has_sessions());
    }

    #[tokio::test]
    async fn a_device_without_the_terminal_scope_cannot_open_one() {
        let (host, data) = host();
        let refused = open_on(&host, data.path(), "socket-a", &["read", "write"]).await.unwrap_err();
        assert_eq!(refused.code, ErrorCode::Forbidden);
    }
}
