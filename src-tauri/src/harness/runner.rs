//! One-off runs of a harness's ACP server or CLI outside a session: listing its models and permission modes
//! (`probe_server`), and ending such a process. `m4code --acp --read-only-hook` starts here too.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread::JoinHandle;
use std::time::Duration;

use serde_json::{Value, json};

use super::subagents::{Agent, AgentModel};
use crate::platform::{find_executable, reload_path};

pub const FLAG: &str = "--acp";
/// ACP's error code for "authentication required".
const AUTH_REQUIRED: i64 = -32000;
/// Lines of the agent's stderr kept for a failure's reason.
const STDERR_LINES: usize = 5;
/// How long the settings page waits for the agent's models; Codex's first run downloads codex-acp through npx.
const MODELS_TIMEOUT: Duration = Duration::from_secs(60);

/// `--acp` serves only Antigravity's read-only hook.
pub fn run() -> i32 {
    if std::env::args().nth(2).as_deref() == Some(super::antigravity::read_only::HOOK_FLAG) {
        return super::antigravity::read_only::run_hook();
    }
    eprintln!("m4code: {FLAG} takes {}.", super::antigravity::read_only::HOOK_FLAG);
    1
}

/// The models and permission modes `harness`'s ACP server offers this account, as a new session lists them. Gives up
/// after `MODELS_TIMEOUT`, so a stalled download or an agent that never answers can't leave the UI loading for good.
pub(crate) fn probe_server(
    harness: super::Harness,
    program: PathBuf,
    args: Vec<String>,
    cwd: &Path,
    env: &[(String, String)],
) -> Result<super::HarnessCatalog, String> {
    let adapter = harness.adapter();
    let mut command = Command::new(program);
    command.args(&args).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    crate::platform::no_window(&mut command);
    crate::platform::with_login_path(&mut command);
    for (key, value) in env {
        command.env(key, value);
    }
    let name = adapter.server_name;
    let mut child = command.spawn().map_err(|e| format!("{name} could not start ({e})"))?;
    let (Some(to_agent), Some(from_agent), Some(stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
        let _ = child.kill();
        return Err(format!("{name} could not start (no pipes)"));
    };
    let errors = std::thread::spawn(move || {
        let mut last: Vec<String> = vec![];
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if !line.trim().is_empty() {
                last.push(line);
                if last.len() > STDERR_LINES {
                    last.remove(0);
                }
            }
        }
        last.join("\n")
    });
    let folder = cwd.to_path_buf();
    let (tx, rx) = std::sync::mpsc::channel();
    // Killing the agent on a timeout closes its pipes, which ends this thread too.
    std::thread::spawn(move || {
        let _ = tx.send(list_catalog_for(harness, BufReader::new(from_agent), to_agent, &folder));
    });
    let result = rx.recv_timeout(MODELS_TIMEOUT);
    let result = match result {
        Ok(value) => {
            // `list_catalog_for` dropped `to_agent` on return, sending stdin EOF; give the CLI a moment to flush auth
            // state and exit cleanly before force-killing.
            stop_process_gracefully(&mut child, Duration::from_secs(3));
            value
        }
        Err(_) => {
            kill_process_tree(&mut child);
            Err(format!("{name} didn't answer within {} seconds", MODELS_TIMEOUT.as_secs()))
        }
    };
    let early_exit = exited(harness);
    match result {
        Err(reason) if reason == early_exit => {
            let stderr = last_words(errors);
            Err(if stderr.is_empty() { reason } else { format!("{early_exit}: {stderr}") })
        }
        other => other,
    }
}

/// The last lines an agent that exited wrote to stderr. Something it started can still hold that pipe open, so the
/// failure goes out without them rather than wait for that to end.
fn last_words(errors: JoinHandle<String>) -> String {
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while !errors.is_finished() {
        if std::time::Instant::now() >= deadline {
            return String::new();
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    errors.join().unwrap_or_default()
}

fn exited(harness: super::Harness) -> String {
    format!("{} exited before {} answered", harness.adapter().server_name, harness.name())
}

/// The program on the PATH. A desktop launch has a minimal PATH, so OpenCode or Node installed since m4code started,
/// or put on the PATH only by the shell's startup files, turns up once the login shell's PATH is read again.
pub(crate) fn locate_reloading(program: &str) -> Option<PathBuf> {
    find_executable(program).or_else(|| {
        reload_path();
        find_executable(program)
    })
}

/// Where `agent`'s ACP server is: on the PATH, or where its Windows installer puts it, which a desktop launch's PATH
/// may not include yet.
pub fn locate(agent: Agent) -> Option<PathBuf> {
    let provider = agent.provider();
    locate_reloading(provider.program).or_else(|| {
        let installed = provider.windows_fallback.filter(|_| cfg!(windows))?;
        Some(PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join(installed)).filter(|path| path.is_file())
    })
}

/// Waits briefly for a child whose stdin is already closed to exit cleanly (so rotating OAuth tokens finish
/// writing), then force-kills the process tree.
pub(crate) fn stop_process_gracefully(child: &mut Child, grace: Duration) {
    let deadline = std::time::Instant::now() + grace;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => break,
        }
    }
    kill_process_tree(child);
}

pub(crate) fn kill_process_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let mut kill_tree = Command::new("taskkill");
        kill_tree.args(["/F", "/T", "/PID", &child.id().to_string()]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        crate::platform::no_window(&mut kill_tree);
        let _ = kill_tree.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Serializes blocking CLI probes (model lookup, usage polling, auth status) per harness so concurrent processes
/// cannot race to exchange the same rotating OAuth refresh token.
pub(crate) fn probe_lock(harness: super::Harness) -> &'static std::sync::Mutex<()> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    static LOCKS: OnceLock<Mutex<HashMap<super::Harness, &'static Mutex<()>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guards = map.lock().unwrap();
    guards.entry(harness).or_insert_with(|| Box::leak(Box::new(Mutex::new(()))))
}

fn initialize() -> Value {
    json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
        "protocolVersion": 1,
        "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false },
        "clientInfo": { "name": "m4code", "version": env!("CARGO_PKG_VERSION") },
    }})
}

fn new_model_probe_session(harness: super::Harness, cwd: &Path) -> Value {
    let mut session = json!({ "jsonrpc": "2.0", "id": 1, "method": "session/new", "params": { "cwd": cwd, "mcpServers": [] } });
    if let Some(meta) = harness.adapter().probe_session_meta {
        session["params"]["_meta"] = meta();
    }
    session
}

/// Opens a session only to read its model picker (`configOptions[category == "model"]`) and permission modes
/// (`modes.availableModes` or `configOptions[category == "mode"]`). Harnesses that keep every empty session in their
/// history (OpenCode) delete this probe session again.
fn list_catalog_for(harness: super::Harness, from_agent: impl BufRead, mut to_agent: impl Write, cwd: &Path) -> Result<super::HarnessCatalog, String> {
    let adapter = harness.adapter();
    let mut lines = from_agent.lines();
    let mut send = |message: Value| writeln!(to_agent, "{message}").and_then(|_| to_agent.flush()).map_err(|_| exited(harness));
    let mut reply = |id: i64| -> Result<Value, String> {
        for line in lines.by_ref() {
            let msg: Value = serde_json::from_str(&line.map_err(|_| exited(harness))?).unwrap_or_default();
            if msg.get("method").is_none() && msg["id"].as_i64() == Some(id) {
                return match msg.get("error") {
                    Some(error) => Err(error_reason(harness, error)),
                    None => Ok(msg["result"].clone()),
                };
            }
        }
        Err(exited(harness))
    };
    send(initialize())?;
    reply(0)?;
    send(new_model_probe_session(harness, cwd))?;
    let session = reply(1)?;
    let options = session["configOptions"].as_array().into_iter().flatten();
    let picker = options.clone().find(|o| o["category"] == "model");
    let raw_models: Vec<AgentModel> = picker
        .into_iter()
        .flat_map(super::thread::select_choices)
        .filter_map(|o| Some(AgentModel {
            id: o["value"].as_str()?.to_string(),
            name: o["name"].as_str().unwrap_or_default().to_string(),
            efforts: if harness == super::Harness::Vibe {
                o.pointer("/_meta/thinking_levels").and_then(Value::as_array).map(|levels| {
                    levels.iter().filter_map(|level| serde_json::from_value(level.clone()).ok()).collect()
                })
            } else { None },
        }))
        .collect();
    let real_models: Vec<AgentModel> = raw_models.iter().filter(|m| m.id != "default").cloned().collect();
    let mut models = if real_models.is_empty() { raw_models } else { real_models };

    let efforts = |result: &Value| result["configOptions"].as_array().map(|options| {
        options.iter().find(|option| option["category"] == "thought_level")
            .into_iter().flat_map(super::thread::select_choices)
            .filter_map(|choice| serde_json::from_value(choice["value"].clone()).ok()).collect()
    });
    if let (Some(session_id), Some(picker_id)) = (session["sessionId"].as_str(), picker.and_then(|p| p["id"].as_str())) {
        for (index, model) in models.iter_mut().enumerate() {
            // Some CLIs persist a selection to the user's config even for a disposable session.
            if !adapter.probe_each_model {
                if picker.is_some_and(|p| p["currentValue"] == model.id) {
                    model.efforts = efforts(&session);
                }
                continue;
            }
            let id = 100 + index as i64;
            send(json!({ "jsonrpc": "2.0", "id": id, "method": "session/set_config_option", "params": {
                "sessionId": session_id, "configId": picker_id, "value": model.id,
            }}))?;
            if let Ok(result) = reply(id) {
                model.efforts = efforts(&result);
            }
        }
    }

    let mut modes: Vec<(String, String)> = session
        .pointer("/modes/availableModes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|m| Some((m["id"].as_str()?.to_string(), m["name"].as_str().unwrap_or_default().to_string())))
        .collect();
    if modes.is_empty() {
        modes = options
            .clone().find(|o| o["category"] == "mode")
            .into_iter()
            .flat_map(super::thread::select_choices)
            .filter_map(|o| Some((o["value"].as_str()?.to_string(), o["name"].as_str().unwrap_or_default().to_string())))
            .collect();
    }

    if adapter.delete_model_session
        && let Some(id) = session["sessionId"].as_str()
        // The models are known already, so a failed delete only leaves an empty session behind.
        && send(json!({ "jsonrpc": "2.0", "id": 2, "method": "session/delete", "params": { "sessionId": id } })).is_ok()
    {
        let _ = reply(2);
    }
    if models.is_empty() {
        Err(format!("{} listed no models", adapter.server_name))
    } else {
        Ok(super::HarnessCatalog { models, modes })
    }
}

/// The answer to a permission request: an allowing option when edits are on, a refusing one when they are off.
/// codex-acp offers two refusals of the same kind: `decline` lets Codex carry on without the action, `cancel` ends its
/// turn, so `decline` comes first. Never picks `reject_always`, which could persist a denial in the agent's settings.
/// Without a fitting option the request is answered as cancelled, which refuses it too.
pub(crate) fn permission(options: &Value, edits: bool) -> Value {
    let options: Vec<&Value> = options.as_array().into_iter().flatten().collect();
    let of_kind = |kinds: &[&str]| {
        kinds.iter().find_map(|kind| {
            options.iter().copied().find(|o| o["kind"].as_str() == Some(*kind))
        })
    };
    let chosen = if edits {
        of_kind(&["allow_once", "allow_always"])
    } else {
        options
            .iter()
            .copied()
            .find(|o| o["optionId"] == "decline" && o["kind"].as_str() == Some("reject_once"))
            .or_else(|| of_kind(&["reject_once"]))
    };
    match chosen.and_then(|o| o["optionId"].as_str()) {
        Some(id) => json!({ "outcome": "selected", "optionId": id }),
        None => json!({ "outcome": "cancelled" }),
    }
}

fn error_reason(harness: super::Harness, error: &Value) -> String {
    if error["code"].as_i64() == Some(AUTH_REQUIRED) {
        return harness.adapter().sign_in.run_hint.into();
    }
    let server = harness.adapter().server_name;
    match error["message"].as_str() {
        Some(message) => format!("{server}: {}", super::acp::error_detail(message, &error["data"])),
        None => format!("{server}: {error}"),
    }
}

#[cfg(test)]
mod tests;
