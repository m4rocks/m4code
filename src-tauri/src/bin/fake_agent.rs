//! Scripted ACP agent for tests.
//!
//! Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout and plays a fixed cast
//! of behaviours selected by keywords in the prompt text. Never shipped.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::time::Duration;

use serde_json::{Value, json};

fn main() {
    let (tx, rx) = mpsc::channel::<Value>();
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            let Ok(line) = line else { break };
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if !value.is_object() {
                continue;
            }
            if tx.send(value).is_err() {
                return;
            }
        }
    });

    Agent::new(rx).run();
}

fn config_options(configs: &HashMap<String, String>) -> Value {
    let model = configs
        .get("model")
        .map(String::as_str)
        .unwrap_or("fake-default");
    let effort = configs
        .get("effort")
        .map(String::as_str)
        .unwrap_or("medium");
    json!([
        {
            "id": "model",
            "name": "Model",
            "category": "model",
            "type": "select",
            "currentValue": model,
            "options": [
                {"value": "fake-default", "name": "Fake Default"},
                {"value": "fake-fast", "name": "Fake Fast"}
            ]
        },
        {
            "id": "effort",
            "name": "Effort",
            "category": "thought_level",
            "type": "select",
            "currentValue": effort,
            "options": [
                {"value": "low", "name": "Low"},
                {"value": "medium", "name": "Medium"},
                {"value": "high", "name": "High"}
            ]
        }
    ])
}

fn modes(current: &str) -> Value {
    json!({
        "currentModeId": current,
        "availableModes": [
            {"id": "default", "name": "Default"},
            {"id": "acceptEdits", "name": "Accept edits"},
            {"id": "auto", "name": "Auto"},
            {"id": "read-only", "name": "Read only"},
            {"id": "bypassPermissions", "name": "Bypass permissions"},
            {"id": "plan", "name": "Plan"}
        ]
    })
}

fn str_field(params: &Value, key: &str) -> String {
    params
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

/// An architecture map for the prompt m4code's Architecture pane sends: one component per outline unit, at most eight.
fn architecture_reply(prompt: &str) -> String {
    let outline = prompt.split_once("\nOutline:").map_or("", |(_, rest)| rest);
    // The eight largest units, by the "(N files)" the outline gives folders.
    let mut units: Vec<(usize, &str)> = outline.lines().skip(1).map_while(|line| line.strip_prefix("- "))
        .map(|line| {
            let size = line.split_once(" (").and_then(|(_, rest)| rest.split(' ').next()?.parse().ok()).unwrap_or(1);
            (size, line.split([' ', ':']).next().unwrap_or(""))
        })
        .filter(|(_, unit)| !unit.is_empty()).collect();
    units.sort_by_key(|(size, _)| std::cmp::Reverse(*size));
    let units: Vec<&str> = units.into_iter().take(8).map(|(_, unit)| unit).collect();
    let components: Vec<Value> = units.iter().map(|unit| {
        let last = unit.trim_end_matches('/').rsplit('/').next().unwrap_or(unit);
        let name: String = last.split(['_', '-', '.']).filter(|w| !w.is_empty())
            .map(|w| { let mut chars = w.chars(); chars.next().map(|c| c.to_uppercase().chain(chars).collect::<String>()).unwrap_or_default() }).collect::<Vec<_>>().join(" ");
        json!({"id": last, "name": name, "purpose": format!("Everything in {unit}."), "members": [unit]})
    }).collect();
    json!({"components": components}).to_string()
}

fn prompt_text(prompt: &Value) -> String {
    match prompt {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => {
            let mut text = String::new();
            for block in blocks {
                if block.get("type").and_then(Value::as_str) != Some("text") {
                    continue;
                }
                if let Some(piece) = block.get("text").and_then(Value::as_str) {
                    text.push_str(piece);
                }
            }
            text
        }
        _ => String::new(),
    }
}

#[derive(Default)]
struct SessionState {
    cwd: PathBuf,
    /// The MCP servers the client gave at `session/new`, `load` or `resume`, which an `mcp` prompt calls.
    mcp_servers: Vec<Value>,
    mode: String,
    configs: HashMap<String, String>,
    history: Vec<(String, String)>,
}

impl SessionState {
    fn with_defaults(cwd: PathBuf) -> Self {
        let mut configs = HashMap::new();
        configs.insert("model".to_string(), "fake-default".to_string());
        configs.insert("effort".to_string(), "medium".to_string());
        Self {
            cwd,
            mcp_servers: Vec::new(),
            mode: "default".to_string(),
            configs,
            history: Vec::new(),
        }
    }
}

enum Turn {
    Done(String),
    Cancelled,
    Failed(Value),
}

enum Waited {
    Response(Value),
    Cancelled,
    Eof,
}

struct Agent {
    rx: Receiver<Value>,
    out: std::io::Stdout,
    state_dir: PathBuf,
    sessions: HashMap<String, SessionState>,
    cancelled: HashSet<String>,
    session_counter: u64,
    request_counter: u64,
}

impl Agent {
    fn new(rx: Receiver<Value>) -> Self {
        let state_dir = match std::env::var_os("FAKE_AGENT_STATE") {
            Some(dir) if !dir.is_empty() => PathBuf::from(dir),
            _ => std::env::temp_dir().join("m4code-fake-agent"),
        };
        let _ = std::fs::create_dir_all(&state_dir);
        Self {
            rx,
            out: std::io::stdout(),
            state_dir,
            sessions: HashMap::new(),
            cancelled: HashSet::new(),
            session_counter: 0,
            request_counter: 999,
        }
    }

    fn run(&mut self) {
        loop {
            let Ok(msg) = self.rx.recv() else {
                return;
            };
            self.dispatch(msg);
        }
    }

    /// Route one incoming line. `blocking` selects between waiting for the next
    /// line (main loop, nested waits) and draining what is already queued.
    fn dispatch(&mut self, msg: Value) {
        let method = msg
            .get("method")
            .and_then(Value::as_str)
            .map(str::to_string);
        let id = msg.get("id").cloned().filter(|id| !id.is_null());
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        match (method, id) {
            (Some(method), Some(id)) => self.handle_request(id, &method, &params),
            (Some(method), None) => self.handle_notification(&method, &params),
            (None, _) => {}
        }
    }

    fn pump(&mut self) {
        loop {
            match self.rx.try_recv() {
                Ok(msg) => self.dispatch(msg),
                Err(TryRecvError::Empty | TryRecvError::Disconnected) => return,
            }
        }
    }

    fn handle_notification(&mut self, method: &str, params: &Value) {
        if method == "session/cancel" {
            let session_id = str_field(params, "sessionId");
            self.cancelled.insert(session_id);
        }
    }

    fn handle_request(&mut self, id: Value, method: &str, params: &Value) {
        match method {
            "initialize" => self.result(
                id,
                json!({
                    "protocolVersion": 1,
                    "agentCapabilities": {
                        "loadSession": true,
                        "sessionCapabilities": {"resume": {}},
                        "promptCapabilities": {"image": true}
                    },
                    "authMethods": []
                }),
            ),
            "session/new" => self.session_new(id, params),
            "session/load" => self.session_load(id, params),
            "session/resume" => self.session_resume(id, params),
            "session/set_mode" => self.session_set_mode(id, params),
            "session/set_config_option" => self.session_set_config_option(id, params),
            "session/prompt" => self.session_prompt(id, params),
            "_session/steering" => self.session_steering(id, params),
            _ => self.result(id, json!({})),
        }
    }

    fn result(&mut self, id: Value, result: Value) {
        self.send(&json!({"jsonrpc": "2.0", "id": id, "result": result}));
    }

    fn error(&mut self, id: Value, error: Value) {
        self.send(&json!({"jsonrpc": "2.0", "id": id, "error": error}));
    }

    fn send(&mut self, message: &Value) {
        let line = format!("{message}\n");
        let _ = self.out.write_all(line.as_bytes());
        let _ = self.out.flush();
    }

    fn send_update(&mut self, session_id: &str, update: Value) {
        self.send(&json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {"sessionId": session_id, "update": update}
        }));
    }

    fn send_chunk(&mut self, session_id: &str, role: &str, text: &str) {
        let kind = if role == "user" {
            "user_message_chunk"
        } else {
            "agent_message_chunk"
        };
        self.send_update(
            session_id,
            json!({"sessionUpdate": kind, "content": {"type": "text", "text": text}}),
        );
    }

    fn next_request_id(&mut self) -> Value {
        self.request_counter += 1;
        Value::from(self.request_counter)
    }

    fn session(&mut self, session_id: &str) -> &mut SessionState {
        self.sessions
            .entry(session_id.to_string())
            .or_insert_with(|| SessionState::with_defaults(PathBuf::from(".")))
    }

    fn history_path(&self, session_id: &str) -> PathBuf {
        self.state_dir.join(format!("{session_id}.json"))
    }

    fn read_history(&self, session_id: &str) -> Vec<(String, String)> {
        let Ok(raw) = std::fs::read_to_string(self.history_path(session_id)) else {
            return Vec::new();
        };
        let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(&raw) else {
            return Vec::new();
        };
        entries
            .into_iter()
            .filter_map(|entry| {
                let role = entry.get("role").and_then(Value::as_str)?.to_string();
                let text = entry.get("text").and_then(Value::as_str)?.to_string();
                Some((role, text))
            })
            .collect()
    }

    fn write_history(&self, session_id: &str) {
        let Some(state) = self.sessions.get(session_id) else {
            return;
        };
        let entries: Vec<Value> = state
            .history
            .iter()
            .map(|(role, text)| json!({"role": role, "text": text}))
            .collect();
        let body = Value::Array(entries).to_string();
        let _ = std::fs::write(self.history_path(session_id), body);
    }

    fn append_history(&mut self, session_id: &str, role: &str, text: &str) {
        self.session(session_id)
            .history
            .push((role.to_string(), text.to_string()));
        self.write_history(session_id);
    }

    fn log_prompt(&self, session_id: &str, text: &str) {
        let line = json!({"session": session_id, "process": std::process::id(), "prompt": text}).to_string();
        let path = self.state_dir.join("prompts.jsonl");
        let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        else {
            return;
        };
        let _ = writeln!(file, "{line}");
    }

    fn session_meta(&self, session_id: &str) -> (Value, Value) {
        match self.sessions.get(session_id) {
            Some(state) => (modes(&state.mode), config_options(&state.configs)),
            None => (
                modes("default"),
                config_options(&HashMap::from([
                    ("model".to_string(), "fake-default".to_string()),
                    ("effort".to_string(), "medium".to_string()),
                ])),
            ),
        }
    }

    fn session_new(&mut self, id: Value, params: &Value) {
        self.session_counter += 1;
        let session_id = format!("fake-{}", self.session_counter);
        let cwd = str_field(params, "cwd");
        let state = self.session(&session_id);
        if !cwd.is_empty() {
            state.cwd = PathBuf::from(cwd);
        }
        state.mcp_servers = mcp_servers(params);
        self.send_update(
            &session_id,
            json!({
                "sessionUpdate": "available_commands_update",
                "availableCommands": [{"name": "compact", "description": "Compact context"}]
            }),
        );
        let (modes, configs) = self.session_meta(&session_id);
        self.result(
            id,
            json!({"sessionId": session_id, "modes": modes, "configOptions": configs}),
        );
    }

    fn session_load(&mut self, id: Value, params: &Value) {
        let session_id = str_field(params, "sessionId");
        let cwd = str_field(params, "cwd");
        let history = self.read_history(&session_id);
        let state = self.session(&session_id);
        if !cwd.is_empty() {
            state.cwd = PathBuf::from(cwd);
        }
        state.mcp_servers = mcp_servers(params);
        if state.history.is_empty() {
            state.history = history.clone();
        }
        for (role, text) in history {
            self.send_chunk(&session_id, &role, &text);
        }
        let (modes, configs) = self.session_meta(&session_id);
        self.result(
            id,
            json!({"sessionId": session_id, "modes": modes, "configOptions": configs}),
        );
    }

    fn session_resume(&mut self, id: Value, params: &Value) {
        let session_id = str_field(params, "sessionId");
        let cwd = str_field(params, "cwd");
        let history = self.read_history(&session_id);
        let state = self.session(&session_id);
        if !cwd.is_empty() {
            state.cwd = PathBuf::from(cwd);
        }
        state.mcp_servers = mcp_servers(params);
        if state.history.is_empty() {
            state.history = history;
        }
        let (modes, configs) = self.session_meta(&session_id);
        self.result(
            id,
            json!({"sessionId": session_id, "modes": modes, "configOptions": configs}),
        );
    }

    fn session_set_mode(&mut self, id: Value, params: &Value) {
        let session_id = str_field(params, "sessionId");
        let mode_id = str_field(params, "modeId");
        self.session(&session_id).mode = mode_id.clone();
        self.result(id, json!({}));
        self.send_update(
            &session_id,
            json!({"sessionUpdate": "current_mode_update", "currentModeId": mode_id}),
        );
    }

    fn session_set_config_option(&mut self, id: Value, params: &Value) {
        let session_id = str_field(params, "sessionId");
        let config_id = str_field(params, "configId");
        let value = match params.get("value") {
            Some(Value::String(text)) => text.clone(),
            Some(Value::Null) | None => String::new(),
            Some(other) => other.to_string(),
        };
        let state = self.session(&session_id);
        // Like the real harnesses, a new model starts at its own thinking level.
        if config_id == "model" {
            state.configs.remove("effort");
        }
        if !config_id.is_empty() {
            state.configs.insert(config_id, value);
        }
        let (_, configs) = self.session_meta(&session_id);
        self.result(id, json!({"configOptions": configs}));
    }

    /// `mcp <tool> <json arguments>`: call one of the client's MCP tools the way a model would, show the call as a tool
    /// call, and say what it answered.
    fn turn_mcp(&mut self, session_id: &str, call: &str) -> Turn {
        let (tool, args) = call.split_once(' ').map_or((call, "{}"), |(tool, args)| (tool, args.trim()));
        let args: Value = serde_json::from_str(args).unwrap_or_else(|_| json!({}));
        let servers = self.sessions.get(session_id).map(|state| state.mcp_servers.clone()).unwrap_or_default();
        self.send_update(
            session_id,
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "mcp1",
                "title": format!("m4code: {tool}"),
                "kind": "other",
                "status": "in_progress",
                "rawInput": args
            }),
        );
        let answer = servers
            .iter()
            .find(|server| server["name"] == "m4code")
            .ok_or_else(|| "no m4code MCP server was given".to_string())
            .and_then(|server| call_mcp(server, tool, &args));
        let (status, text) = match answer {
            Ok(text) => ("completed", text),
            Err(why) => ("failed", why),
        };
        self.send_update(
            session_id,
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "mcp1",
                "status": status,
                "content": [{"type": "content", "content": {"type": "text", "text": text}}]
            }),
        );
        let reply = if status == "completed" { format!("Called {tool}.") } else { format!("{tool} failed: {text}") };
        self.send_chunk(session_id, "agent", &reply);
        Turn::Done(reply)
    }

    fn session_steering(&mut self, id: Value, params: &Value) {
        let session_id = str_field(params, "sessionId");
        let text = prompt_text(&params.get("prompt").cloned().unwrap_or(Value::Null));
        self.result(id, json!({"outcome": "injected"}));
        self.send_chunk(&session_id, "user", &text);
    }

    fn session_prompt(&mut self, id: Value, params: &Value) {
        let session_id = str_field(params, "sessionId");
        let text = prompt_text(&params.get("prompt").cloned().unwrap_or(Value::Null));
        self.cancelled.remove(&session_id);
        self.session(&session_id);
        self.append_history(&session_id, "user", &text);
        self.log_prompt(&session_id, &text);
        let cwd = self
            .sessions
            .get(&session_id)
            .map(|state| state.cwd.clone())
            .unwrap_or_else(|| PathBuf::from("."));

        // The outline the Architecture pane sends opens its task line with this.
        let turn = if text.starts_with("Prepare a short transfer brief for this session.") {
            let reply = format!("HANDOFF: Verified transfer from {session_id}");
            self.send_chunk(&session_id, "agent", &reply);
            Turn::Done(reply)
        } else if text.contains("\nTask: divide ") {
            let reply = architecture_reply(&text);
            self.send_chunk(&session_id, "agent", &reply);
            Turn::Done(reply)
        } else if let Some(call) = text.strip_prefix("mcp ") {
            self.turn_mcp(&session_id, call.trim())
        } else if text.contains("approve") {
            self.turn_approve(&session_id, &cwd)
        } else if text.contains("question") {
            self.turn_question(&session_id, text.contains("long"))
        } else if text.contains("essay") {
            self.turn_essay(&session_id)
        } else if text.contains("noisy") {
            self.turn_noisy(&session_id)
        } else if text.contains("slow") {
            self.turn_slow(&session_id)
        } else if text.contains("limit") {
            Turn::Failed(json!({
                "code": -32000,
                "message": "You've hit your usage limit. Your limit resets at 5pm."
            }))
        } else if text.contains("crash") {
            std::process::exit(3);
        } else if text == "github activity" {
            self.send_update(&session_id, json!({
                "sessionUpdate": "tool_call", "toolCallId": "gh-create", "title": "Open a pull request",
                "kind": "execute", "status": "in_progress", "rawInput": {"command": "gh pr create --fill"}
            }));
            self.send_update(&session_id, json!({
                "sessionUpdate": "tool_call_update", "toolCallId": "gh-create", "status": "completed",
                "rawOutput": {"stdout": "https://github.com/example/project/pull/42\n"}
            }));
            self.send_chunk(&session_id, "agent", "Created the pull request.");
            Turn::Done("Created the pull request.".into())
        } else if text.contains("steps") {
            // A run of several steps in one turn: a thought, then two tool calls, so the client folds them together.
            self.send_update(
                &session_id,
                json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "looking around"}}),
            );
            for (id, command) in [("st1", "ls"), ("st2", "cat README.md")] {
                self.send_update(
                    &session_id,
                    json!({
                        "sessionUpdate": "tool_call",
                        "toolCallId": id,
                        "title": format!("Run {command}"),
                        "kind": "execute",
                        "status": "in_progress",
                        "rawInput": {"command": command}
                    }),
                );
                self.send_update(
                    &session_id,
                    json!({"sessionUpdate": "tool_call_update", "toolCallId": id, "status": "completed"}),
                );
            }
            self.send_chunk(&session_id, "agent", "looked");
            Turn::Done("looked".to_string())
        } else if text.contains("think") {
            self.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "agent_thought_chunk",
                    "content": {"type": "text", "text": "considering..."}
                }),
            );
            self.send_chunk(&session_id, "agent", "done thinking");
            Turn::Done("done thinking".to_string())
        } else if text.contains("tool") {
            self.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "ls1",
                    "title": "Run ls",
                    "kind": "execute",
                    "status": "in_progress",
                    "rawInput": {"command": "ls"}
                }),
            );
            self.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "ls1",
                    "status": "completed",
                    "content": [{
                        "type": "content",
                        "content": {"type": "text", "text": "file1\nfile2"}
                    }]
                }),
            );
            self.send_chunk(&session_id, "agent", "listed");
            Turn::Done("listed".to_string())
        } else if text.contains("plan") {
            self.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "plan",
                    "entries": [
                        {"content": "Read code", "status": "completed", "priority": "medium"},
                        {"content": "Write fix", "status": "in_progress", "priority": "medium"}
                    ]
                }),
            );
            self.send_chunk(&session_id, "agent", "planned");
            Turn::Done("planned".to_string())
        } else if text.contains("edit") {
            let _ = std::fs::write(cwd.join("notes.txt"), "one\nTWO\nthree\n");
            self.send_chunk(&session_id, "agent", "edited");
            Turn::Done("edited".to_string())
        } else {
            let reply = format!("ok: {text}");
            self.send_chunk(&session_id, "agent", &reply);
            Turn::Done(reply)
        };

        match turn {
            Turn::Done(reply) => {
                if !reply.is_empty() {
                    self.append_history(&session_id, "agent", &reply);
                }
                self.send_update(
                    &session_id,
                    json!({"sessionUpdate": "usage_update", "used": 1200, "size": 200000}),
                );
                self.result(
                    id,
                    json!({
                        "stopReason": "end_turn",
                        "usage": {
                            "inputTokens": 1200,
                            "outputTokens": 40,
                            "cachedReadTokens": 800,
                            "cachedWriteTokens": 0,
                            "totalTokens": 1240
                        }
                    }),
                );
            }
            Turn::Cancelled => self.result(id, json!({"stopReason": "cancelled"})),
            Turn::Failed(error) => self.error(id, error),
        }
    }

    fn turn_approve(&mut self, session_id: &str, cwd: &Path) -> Turn {
        let path = cwd.join("notes.txt");
        let path = path.to_string_lossy().to_string();
        self.send_update(
            session_id,
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "t1",
                "title": "Write notes.txt",
                "kind": "edit",
                "status": "pending",
                "locations": [{"path": path}]
            }),
        );
        let request_id = self.next_request_id();
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "session/request_permission",
            "params": {
                "sessionId": session_id,
                "toolCall": {"toolCallId": "t1", "title": "Write notes.txt", "kind": "edit"},
                "options": [
                    {"optionId": "allow", "name": "Allow", "kind": "allow_once"},
                    {"optionId": "reject", "name": "Reject", "kind": "reject_once"}
                ]
            }
        }));
        let response = match self.await_response(&request_id, session_id) {
            Waited::Response(response) => response,
            Waited::Cancelled => return Turn::Cancelled,
            Waited::Eof => return Turn::Cancelled,
        };
        let outcome = response
            .get("result")
            .and_then(|result| result.get("outcome"))
            .cloned()
            .unwrap_or(Value::Null);
        let allowed = outcome.get("outcome").and_then(Value::as_str) == Some("selected")
            && outcome.get("optionId").and_then(Value::as_str) == Some("allow");
        if allowed {
            let _ = std::fs::write(cwd.join("notes.txt"), "one\ntwo\n");
            self.send_update(
                session_id,
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "t1",
                    "status": "completed",
                    "content": [{
                        "type": "diff",
                        "path": path,
                        "oldText": null,
                        "newText": "one\ntwo\n"
                    }]
                }),
            );
            self.send_chunk(session_id, "agent", "wrote it");
            Turn::Done("wrote it".to_string())
        } else {
            self.send_update(
                session_id,
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "t1",
                    "status": "failed"
                }),
            );
            self.send_chunk(session_id, "agent", "skipped");
            Turn::Done("skipped".to_string())
        }
    }

    /// "Which colour?", or with `long` a long title over a form with enough described options to overflow the client's
    /// question card.
    fn turn_question(&mut self, session_id: &str, long: bool) -> Turn {
        let request_id = self.next_request_id();
        let mut message = "Which colour?";
        let mut properties = json!({
            "colour": {"type": "string", "title": "Which colour?", "enum": ["red", "blue"]}
        });
        if long {
            message = "Before I restyle the settings dialog, the sidebar and the composer chips, which accent colour \
                       should the new theme use, and which finishes should its surfaces offer? The accent shows on \
                       links, focus rings, the selected session, toggles, the send button and every progress bar, so \
                       it needs to read well on both the light and the dark background, and stay distinct from the \
                       red, amber and green that already mean error, warning and success.";
            let option = |value: &str, title: &str, description: &str| {
                json!({"const": value, "title": title, "description": description})
            };
            properties["colour"] = json!({"type": "string", "title": "Which colour?", "oneOf": [
                option("red", "Red", "Warm and loud; reads as an error in most themes."),
                option("blue", "Blue", "Calm and neutral; the safest default for links and focus rings."),
                option("green", "Green", "Success and confirmation; pairs well with blue."),
                option("amber", "Amber", "Warnings and pending states; hard to read on white."),
                option("violet", "Violet", "A distinctive accent that rarely clashes with status colours."),
                option("slate", "Slate", "A muted grey-blue for chrome and secondary text."),
            ]});
            properties["finish"] = json!({"type": "array", "title": "Which finishes?", "items": {"anyOf": [
                option("matte", "Matte", "No sheen."),
                option("gloss", "Gloss", "A bright, reflective coat."),
                option("satin", "Satin", "Somewhere in between."),
            ]}});
        }
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "elicitation/create",
            "params": {
                "sessionId": session_id,
                "message": message,
                "requestedSchema": {
                    "type": "object",
                    "properties": properties,
                    "required": ["colour"]
                }
            }
        }));
        let response = match self.await_response(&request_id, session_id) {
            Waited::Response(response) => response,
            Waited::Cancelled | Waited::Eof => return Turn::Cancelled,
        };
        let result = response.get("result").cloned().unwrap_or(Value::Null);
        let action = result.get("action").and_then(Value::as_str).unwrap_or("");
        let reply = if action == "accept" {
            match result
                .get("content")
                .and_then(|content| content.get("colour"))
                .and_then(Value::as_str)
            {
                Some(colour) => format!("you chose {colour}"),
                None => "no answer".to_string(),
            }
        } else {
            "no answer".to_string()
        };
        self.send_chunk(session_id, "agent", &reply);
        Turn::Done(reply)
    }

    /// A long reply, a few words at a time, as a model writes one.
    fn turn_essay(&mut self, session_id: &str) -> Turn {
        for part in 1..=400 {
            if self.is_cancelled(session_id) {
                return Turn::Cancelled;
            }
            self.send_chunk(session_id, "agent", &format!("Sentence {part} of a long reply — with some words. "));
            std::thread::sleep(Duration::from_millis(25));
            self.pump();
        }
        Turn::Done(String::new())
    }

    /// A command that prints for ten seconds, as a build does, sent the way a harness streams a shell: each new piece.
    fn turn_noisy(&mut self, session_id: &str) -> Turn {
        self.send_update(
            session_id,
            json!({
                "sessionUpdate": "tool_call", "toolCallId": "noisy", "title": "Run build", "kind": "execute",
                "status": "in_progress", "rawInput": {"command": "build"}
            }),
        );
        for line in 1..=400 {
            if self.is_cancelled(session_id) {
                return Turn::Cancelled;
            }
            let data = format!("line {line} {}\n", "compiling ".repeat(50));
            self.send_update(
                session_id,
                json!({"sessionUpdate": "tool_call_update", "toolCallId": "noisy", "_meta": {"terminal_output_delta": {"data": data}}}),
            );
            std::thread::sleep(Duration::from_millis(25));
            self.pump();
        }
        self.send_update(session_id, json!({"sessionUpdate": "tool_call_update", "toolCallId": "noisy", "status": "completed"}));
        self.send_chunk(session_id, "agent", "built");
        Turn::Done("built".to_string())
    }

    fn turn_slow(&mut self, session_id: &str) -> Turn {
        for tick in 1..=20 {
            if self.is_cancelled(session_id) {
                return Turn::Cancelled;
            }
            self.send_chunk(session_id, "agent", &format!("tick {tick} "));
            std::thread::sleep(Duration::from_millis(150));
            self.pump();
        }
        if self.is_cancelled(session_id) {
            return Turn::Cancelled;
        }
        Turn::Done(String::new())
    }

    fn is_cancelled(&self, session_id: &str) -> bool {
        self.cancelled.contains(session_id)
    }

    /// Wait for the client's response to `want`, servicing anything else that
    /// arrives meanwhile (cancel notifications, mid-turn requests).
    fn await_response(&mut self, want: &Value, session_id: &str) -> Waited {
        loop {
            if self.is_cancelled(session_id) {
                return Waited::Cancelled;
            }
            let Ok(msg) = self.rx.recv() else {
                return Waited::Eof;
            };
            let is_response = msg.get("method").and_then(Value::as_str).is_none();
            if is_response && msg.get("id") == Some(want) {
                return Waited::Response(msg);
            }
            self.dispatch(msg);
        }
    }
}

fn mcp_servers(params: &Value) -> Vec<Value> {
    params.get("mcpServers").and_then(Value::as_array).cloned().unwrap_or_default()
}

/// Start a stdio MCP server as an ACP client described it, call one tool, and return the text it answered.
fn call_mcp(server: &Value, tool: &str, args: &Value) -> Result<String, String> {
    use std::process::{Command, Stdio};
    let command = server["command"].as_str().ok_or("the MCP server has no command")?;
    let mut process = Command::new(command);
    process.args(server["args"].as_array().into_iter().flatten().filter_map(Value::as_str));
    for pair in server["env"].as_array().into_iter().flatten() {
        if let (Some(name), Some(value)) = (pair["name"].as_str(), pair["value"].as_str()) {
            process.env(name, value);
        }
    }
    let mut child = process.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| format!("could not start the MCP server: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let lines = [
        json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "fake-agent", "version": "1"}}}),
        json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": tool, "arguments": args}}),
    ];
    for line in lines {
        writeln!(stdin, "{line}").map_err(|e| e.to_string())?;
    }
    stdin.flush().map_err(|e| e.to_string())?;
    let mut answer = Err("the MCP server closed without answering".to_string());
    for line in std::io::BufReader::new(stdout).lines() {
        let Ok(line) = line else { break };
        let Ok(value) = serde_json::from_str::<Value>(&line) else { continue };
        if value["id"] != 2 {
            continue;
        }
        let text = value["result"]["content"][0]["text"].as_str().map(str::to_string).unwrap_or_else(|| value.to_string());
        answer = if value["result"]["isError"] == true || value.get("error").is_some() { Err(text) } else { Ok(text) };
        break;
    }
    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    answer
}
