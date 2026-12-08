//! Terminals: a PTY per terminal on the host, streamed to clients as `terminal` events (CONTRACT.md).
//!
//! Nothing here renders: the client owns the screen, so the host only moves bytes. Output is read on a thread of its
//! own and published as UTF-8 text, and the child is dropped as soon as it ends.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use portable_pty::{Child, CommandBuilder, MasterPty, PtyPair, PtySize, native_pty_system};
use serde::Deserialize;
use serde_json::{Value, json};

use super::Host;
use crate::protocol::{ErrorCode, Event, RpcError};

/// How long the output thread waits for the child's status once the PTY has closed, before it reports no code.
const SETTLE: Duration = Duration::from_millis(1_000);

/// How often the same wait looks again.
const SETTLE_STEP: Duration = Duration::from_millis(20);

/// One open terminal. Its reader lives on the output thread, so the master stays here to resize and to keep the
/// session open for as long as a client holds it.
struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

/// What a new terminal runs, where, and at what size.
struct Opening {
    cwd: PathBuf,
    program: String,
    args: Vec<String>,
    cols: u16,
    rows: u16,
}

#[derive(Default)]
pub struct Terminals {
    sessions: Arc<Mutex<HashMap<String, Session>>>,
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

/// `terminal.open`: start a shell in `cwd` and stream it. The client resizes it once it knows its own font.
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
    let id = uuid::Uuid::now_v7().to_string();
    let opening = Opening { cwd, program, args, cols, rows };
    let started = id.clone();
    let host = host.clone();
    tokio::task::spawn_blocking(move || host.terminals.start(&host, started, opening))
        .await
        .map_err(stopped)??;
    Ok(json!({ "id": id }))
}

/// `terminal.input`: what the user typed, written to the child.
async fn input(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        id: String,
        data: String,
    }
    let P { id, data } = parse(params)?;
    let sessions = host.terminals.sessions.clone();
    // A child that stopped reading would block its PTY for as long as its input buffer is full.
    tokio::task::spawn_blocking(move || {
        let mut sessions = sessions.lock().unwrap();
        let session = sessions.get_mut(&id).ok_or_else(no_such_terminal)?;
        session.writer.write_all(data.as_bytes()).and_then(|()| session.writer.flush()).map_err(|e| {
            RpcError::new(ErrorCode::Failed, format!("The terminal did not take the input: {e}"))
        })
    })
    .await
    .map_err(stopped)??;
    Ok(Value::Null)
}

/// `terminal.resize`: tell the child's terminal the size the client draws.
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

/// `terminal.close`: end the child and forget it. Closing one that already exited is not an error: the client cannot
/// know when the shell ended on its own.
async fn close(host: &Arc<Host>, params: Value) -> Result<Value, RpcError> {
    #[derive(Deserialize)]
    struct P {
        id: String,
    }
    let P { id } = parse(params)?;
    let session = host.terminals.sessions.lock().unwrap().remove(&id);
    if let Some(mut session) = session {
        // Ending it off the runtime, and waiting so the child is reaped rather than left a zombie.
        tokio::task::spawn_blocking(move || {
            let _ = session.child.kill();
            let _ = session.child.wait();
        })
        .await
        .ok();
    }
    Ok(Value::Null)
}

impl Terminals {
    /// Start `program` in a new PTY and read it on a thread of its own. Creating a process can take a moment, which is
    /// why every caller runs this off the async runtime.
    fn start(&self, host: &Arc<Host>, id: String, opening: Opening) -> Result<(), RpcError> {
        let Opening { cwd, program, args, cols, rows } = opening;
        let PtyPair { slave, master } = native_pty_system().openpty(size(cols, rows))
            .map_err(|e| RpcError::new(ErrorCode::Failed, format!("The terminal could not be opened: {e}")))?;
        let reader = master.try_clone_reader().map_err(|e| RpcError::new(ErrorCode::Failed, format!("The terminal's output could not be read: {e}")))?;
        let writer = master.take_writer().map_err(|e| RpcError::new(ErrorCode::Failed, format!("The terminal could not be written to: {e}")))?;
        let mut command = CommandBuilder::new(&program);
        command.args(&args);
        command.cwd(&cwd);
        command.env("TERM", "xterm-256color");
        let child = slave.spawn_command(command).map_err(|e| RpcError::new(ErrorCode::Failed, format!("{program} could not be started: {e}")))?;
        // The slave must go, or the master never reads the end of the child's output.
        drop(slave);
        self.sessions.lock().unwrap().insert(id.clone(), Session { master, writer, child });
        let sessions = self.sessions.clone();
        let host = host.clone();
        std::thread::spawn(move || pump(host, sessions, id, reader));
        Ok(())
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(1), cols: cols.max(1), pixel_width: 0, pixel_height: 0 }
}

/// Read the child's output until the PTY closes, publishing what the client draws; then report the exit and forget
/// the terminal so a closed one holds nothing.
fn pump(host: Arc<Host>, sessions: Arc<Mutex<HashMap<String, Session>>>, id: String, mut reader: Box<dyn Read + Send>) {
    let mut pending: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                pending.extend_from_slice(&chunk[..n]);
                let text = take_text(&mut pending);
                if !text.is_empty() {
                    host.publish(Event::Terminal { id: id.clone(), data: text });
                }
            }
        }
    }
    // A terminal a client closed is already gone from the map, and gets no event: the client knows it closed it.
    let session = sessions.lock().unwrap().remove(&id);
    if let Some(mut session) = session {
        let code = settle(&mut session);
        host.publish(Event::TerminalExit { id, code });
    }
}

/// The finished child's code, waiting a moment for it: a shell can close its PTY before the process is reported gone.
fn settle(session: &mut Session) -> Option<i32> {
    let began = Instant::now();
    loop {
        match session.child.try_wait() {
            Ok(Some(status)) => return Some(status.exit_code() as i32),
            Ok(None) if began.elapsed() < SETTLE => std::thread::sleep(SETTLE_STEP),
            _ => {
                let _ = session.child.kill();
                // Reaping too: a killed child nobody waits on stays a zombie for the host's whole life.
                return session.child.wait().ok().map(|status| status.exit_code() as i32);
            }
        }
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
    use tokio::sync::broadcast;

    fn host() -> (Arc<Host>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().to_path_buf()).unwrap();
        // A plain interactive shell, so a test is not at the mercy of the user's own start-up files.
        host.set_setting("shell", json!(if cfg!(windows) { "cmd.exe" } else { "/bin/sh" })).unwrap();
        (host, dir)
    }

    /// Every `terminal` event's text for `id`, stopping once `needle` shows up in it.
    async fn output_until(rx: &mut broadcast::Receiver<super::super::Published>, id: &str, needle: &str) -> String {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        let mut seen = String::new();
        while tokio::time::Instant::now() < deadline {
            let Ok(received) = tokio::time::timeout(Duration::from_millis(200), rx.recv()).await else { continue };
            match received {
                Ok(published) => {
                    if let Event::Terminal { id: from, data } = published.event
                        && from == id
                    {
                        seen.push_str(&data);
                        if seen.contains(needle) {
                            return seen;
                        }
                    }
                }
                Err(_) => break,
            }
        }
        seen
    }

    async fn exit_code(rx: &mut broadcast::Receiver<super::super::Published>, id: &str) -> Option<Option<i32>> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        while tokio::time::Instant::now() < deadline {
            let Ok(received) = tokio::time::timeout(Duration::from_millis(200), rx.recv()).await else { continue };
            match received {
                Ok(published) => {
                    if let Event::TerminalExit { id: from, code } = published.event
                        && from == id
                    {
                        return Some(code);
                    }
                }
                Err(_) => break,
            }
        }
        None
    }

    #[tokio::test]
    async fn input_reaches_the_shell_which_reports_its_exit() {
        let (host, data) = host();
        let mut rx = host.subscribe();
        let opened = call(&host, "terminal.open", json!({ "cwd": data.path().to_string_lossy(), "cols": 80, "rows": 24 })).await.unwrap();
        let id = opened["id"].as_str().unwrap().to_string();
        call(&host, "terminal.input", json!({ "id": id, "data": "echo m4code-pty-ok\n" })).await.unwrap();
        let seen = output_until(&mut rx, &id, "m4code-pty-ok").await;
        assert!(seen.contains("m4code-pty-ok"), "output was {seen:?}");
        call(&host, "terminal.input", json!({ "id": id, "data": "exit\n" })).await.unwrap();
        assert_eq!(exit_code(&mut rx, &id).await, Some(Some(0)), "a clean exit reports its code");
        // The shell ended on its own, so closing it again is not an error.
        assert!(call(&host, "terminal.close", json!({ "id": id })).await.is_ok());
        assert_eq!(call(&host, "terminal.input", json!({ "id": id, "data": "x" })).await.unwrap_err().code, ErrorCode::NotFound);
    }

    #[tokio::test]
    async fn resize_reaches_the_terminal_and_needs_a_live_one() {
        let (host, data) = host();
        let opened = call(&host, "terminal.open", json!({ "cwd": data.path().to_string_lossy(), "cols": 80, "rows": 24 })).await.unwrap();
        let id = opened["id"].as_str().unwrap().to_string();
        call(&host, "terminal.resize", json!({ "id": id, "cols": 100, "rows": 30 })).await.unwrap();
        call(&host, "terminal.resize", json!({ "id": id, "cols": 40, "rows": 10 })).await.unwrap();
        call(&host, "terminal.close", json!({ "id": id })).await.unwrap();
        assert_eq!(call(&host, "terminal.resize", json!({ "id": id, "cols": 80, "rows": 24 })).await.unwrap_err().code, ErrorCode::NotFound);
    }

    /// Whether an exit event for `id` has arrived: a terminal a client closed must not report one.
    fn reported_exit(rx: &mut broadcast::Receiver<super::super::Published>, id: &str) -> bool {
        while let Ok(published) = rx.try_recv() {
            if let Event::TerminalExit { id: from, .. } = published.event
                && from == id
            {
                return true;
            }
        }
        false
    }

    #[tokio::test]
    async fn close_ends_the_shell() {
        let (host, data) = host();
        let mut rx = host.subscribe();
        let opened = call(&host, "terminal.open", json!({ "cwd": data.path().to_string_lossy(), "cols": 80, "rows": 24 })).await.unwrap();
        let id = opened["id"].as_str().unwrap().to_string();
        call(&host, "terminal.close", json!({ "id": id })).await.unwrap();
        assert_eq!(call(&host, "terminal.input", json!({ "id": id, "data": "x" })).await.unwrap_err().code, ErrorCode::NotFound);
        assert!(call(&host, "terminal.close", json!({ "id": id })).await.is_ok(), "closing twice is not an error");
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(!reported_exit(&mut rx, &id), "a closed terminal reports no exit");
    }

    #[tokio::test]
    async fn a_cwd_outside_what_the_host_may_open_is_refused() {
        let (host, data) = host();
        let outside = tempfile::tempdir().unwrap();
        if directories::BaseDirs::new().is_some_and(|dirs| outside.path().starts_with(dirs.home_dir())) {
            return;
        }
        let refused = call(&host, "terminal.open", json!({ "cwd": outside.path().to_string_lossy(), "cols": 80, "rows": 24 })).await.unwrap_err();
        assert_eq!(refused.code, ErrorCode::Forbidden, "{}", refused.message);
        // `..` cannot carry the request out of a folder the host does allow.
        let escape = data.path().join("..").join(outside.path().file_name().unwrap());
        let refused = call(&host, "terminal.open", json!({ "cwd": escape.to_string_lossy(), "cols": 80, "rows": 24 })).await.unwrap_err();
        assert_eq!(refused.code, ErrorCode::Forbidden, "{}", refused.message);
    }

    #[tokio::test]
    async fn a_method_this_area_does_not_have_is_unsupported() {
        let (host, _data) = host();
        assert_eq!(call(&host, "terminal.theme", json!({})).await.unwrap_err().code, ErrorCode::Unsupported);
    }

    #[test]
    fn a_character_split_across_reads_is_not_lost() {
        // "é" is two bytes; only the first arrives in this read.
        let mut pending = vec![b'h', b'i', 0xC3];
        assert_eq!(take_text(&mut pending), "hi");
        assert_eq!(pending, vec![0xC3], "the half character waits for the rest");
        pending.push(0xA9);
        assert_eq!(take_text(&mut pending), "é");
        assert!(pending.is_empty());
    }

    #[test]
    fn bytes_that_can_never_be_text_become_one_replacement_character() {
        let mut pending = vec![b'a', 0xFF, b'b'];
        assert_eq!(take_text(&mut pending), "a\u{FFFD}b");
        assert!(pending.is_empty());
    }
}
