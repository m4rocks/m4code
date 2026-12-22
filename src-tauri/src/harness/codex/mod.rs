//! OpenAI Codex, through Zed's `codex-acp`, the same server Codex subagents use. It builds on Codex's own Rust core
//! rather than the `codex` binary, but reads the user's `~/.codex` config and `codex login`.

pub mod limits;

use super::limits::Pool;
use super::subagents::Provider;
use super::subagents::Agent;

use super::{Adapter, Reopen};
use serde_json::{Map, Value, json};

const CONFIG_ENV: &str = "CODEX_CONFIG";

/// How long Codex lets one of m4code's tools run: longer than the longest wait for the user (`bridge::PATIENCE`).
const TOOL_TIMEOUT_SECS: u64 = crate::mcp::bridge::PATIENCE.as_secs() + 30;

fn m4code_mcp_config(inherited: Option<&str>, command: &std::path::Path, env: &[(&str, String)]) -> Result<String, String> {
    let mut config: Map<String, Value> = match inherited.filter(|text| !text.is_empty()) {
        Some(text) => serde_json::from_str(text).map_err(|_| format!("{CONFIG_ENV} must be a JSON object."))?,
        None => Map::new(),
    };
    let servers = config.entry("mcp_servers").or_insert_with(|| json!({}));
    let servers = servers.as_object_mut().ok_or_else(|| format!("{CONFIG_ENV} mcp_servers must be a JSON object."))?;
    // Codex can build the first turn's tool list before optional MCP servers finish starting.
    servers.insert("m4code".into(), json!({
        "command": command,
        "args": [crate::mcp::FLAG],
        "env": env.iter().map(|(name, value)| (name.to_string(), json!(value))).collect::<Map<_, _>>(),
        "required": true,
        // Codex cuts a tool call off after 60 seconds by default; `ask_user` and `wait_subagent` wait for longer.
        "tool_timeout_sec": TOOL_TIMEOUT_SECS,
    }));
    Ok(Value::Object(config).to_string())
}

fn ignore_update(update: &Value) -> bool {
    if update["sessionUpdate"] != "agent_message_chunk" {
        return false;
    }
    let text = update.pointer("/content/text").and_then(Value::as_str).unwrap_or_default().trim();
    text.starts_with("Warning: This session was recorded with model ")
        && text.contains(" but is resuming with ")
        && text.contains("Consider switching back to ")
}

/// What codex-acp says its own way (`tool-calls/reporters` in codex-acp 2.6):
/// - An MCP tool call comes as `kind: "execute"` titled `mcp.<server>.<tool>`, with its result only in `rawOutput` and
///   `_meta.is_mcp_tool_call`. It is an MCP call here, named `<server>: <tool>`, whose result shows.
/// - A subagent starts with a `spawnAgent` collaboration call (`rawInput.receiverThreadIds`); it counts as one.
/// - A compaction comes as a `Compact conversation` call; it is the compaction notice, ended by its call's update.
fn rewrite_update(update: &mut Value) {
    if !matches!(update["sessionUpdate"].as_str(), Some("tool_call" | "tool_call_update")) {
        return;
    }
    if update["title"] == "Compact conversation" {
        super::compaction::tool_update(update);
        return;
    }
    let input = update["rawInput"].clone();
    let mcp = update["_meta"]["is_mcp_tool_call"] == true
        || update["title"].as_str().is_some_and(|t| t.starts_with("mcp.")) && input["server"].is_string() && input["tool"].is_string();
    if mcp && let Some(server) = input["server"].as_str() {
        if update.get("kind").is_some() {
            update["kind"] = json!("other");
        }
        if update["title"].as_str().is_some_and(|t| t.starts_with("mcp."))
            && let Some(tool) = input["tool"].as_str()
        {
            update["title"] = json!(format!("{server}: {tool}"));
        }
        if !update["_meta"].is_object() {
            update["_meta"] = json!({});
        }
        update["_meta"]["m4code"]["mcpServer"] = json!(server);
        return;
    }
    let is_spawn = (update["title"] == "spawnAgent" && input["receiverThreadIds"].is_array())
        || update.pointer("/_meta/codex/collaboration/tool").and_then(Value::as_str) == Some("spawnAgent");
    let is_started_activity = update.pointer("/_meta/codex/subagent/activity").and_then(Value::as_str) == Some("started")
        || input["activityKind"].as_str() == Some("started");
    if (is_spawn || is_started_activity) && input["subagent_type"].is_null() {
        update["rawInput"]["subagent_type"] = json!("codex");
    }
}

/// codex-acp gives a question that takes an answer of the user's own a second field for it, marked
/// `_meta.codex.role = "user_note"` with the question's id, and the question the option "None of the above"
/// (`buildUserInputSchema` in codex-acp 2.6).
fn elicitation_note(_field: &str, schema: &Value) -> Option<(String, Option<String>)> {
    let codex = &schema["_meta"]["codex"];
    (codex["role"] == "user_note").then(|| codex["questionId"].as_str().map(|q| (q.to_string(), Some("None of the above".to_string()))))?
}

/// A text-generation run: no web search, shell, apps, hooks or subagents, and read-only.
fn text_generation_launch(launch: &mut super::acp::Launch, _: &std::path::Path) -> Result<Value, String> {
    let mut config = super::text_generation::inline_config(CONFIG_ENV)?;
    config.insert("web_search".into(), json!("disabled"));
    let features = config.entry("features").or_insert_with(|| json!({}));
    let features = features.as_object_mut().ok_or("Codex features configuration must be an object.")?;
    for feature in ["shell_tool", "apps", "hooks", "multi_agent"] {
        features.insert(feature.into(), json!(false));
    }
    launch.env.push((CONFIG_ENV.into(), json!(config).to_string()));
    launch.env.push(("INITIAL_AGENT_MODE".into(), "read-only".into()));
    Ok(Value::Null)
}


const CODEX_TERMS: super::capabilities::Terms = super::capabilities::Terms {
    url: "https://github.com/openai/codex/blob/main/LICENSE",
    sentence: "OpenAI Codex CLI is licensed under Apache-2.0 and runs with the user's own account under OpenAI's Terms of Use.",
};

const CODEX_CAPABILITIES: super::capabilities::Capabilities = {
    use super::capabilities::{Capabilities, Fact};
    Capabilities {
        models: Fact::supported(CODEX_TERMS, "codex::models_catalog"),
        mcp: Fact::supported(CODEX_TERMS, "codex::configure_mcp"),
        usage: Fact::supported(CODEX_TERMS, "codex::limits::reads_rollout_usage"),
        text_generation: Fact::supported(CODEX_TERMS, "text_generation::codex_launch"),
        ..Capabilities::shared(CODEX_TERMS)
    }
};

pub const ADAPTER: Adapter = Adapter {
    installer: super::Installer::Npm("@openai/codex"),
    name: "Codex",
    server_name: "codex-acp",
    server: || {
        if let Some(program) = crate::platform::find_executable("codex-acp") {
            Ok((program, Vec::new()))
        } else {
            super::subagent_server(Agent::Codex)
        }
    },
    reopen: Reopen::Load,
    probe_each_model: true,
    delete_model_session: false,
    prepare: |input, plan| {
        if input.child_edits == Some(false) {
            plan.env.push(("INITIAL_AGENT_MODE".into(), "read-only".into()));
        }
        Ok(())
    },
    configure_mcp,
    launch_args: |model| model.map_or_else(Vec::new, |model| vec!["-c".into(), format!("model={model:?}")]),
    modes: super::Modes {
        read_only: super::Mode::Native("read-only"),
        auto: super::Mode::Native("agent"),
        full_access: super::Mode::Native("agent-full-access"),
        aliases: &[("workspace-write", super::Permission::Auto)],
    },
    discover: |_| crate::platform::find_executable("codex-acp").or_else(|| {
        let codex = crate::platform::find_executable("codex")?;
        crate::platform::find_executable("npx").map(|_| codex)
    }),
    custom_path: false,
    probe_env: super::no_probe_env,
    config_root: |home| home.join(".codex"),
    global_skills: |home| home.join(".agents/skills"),
    project_skills: ".agents/skills",
    reset_commands: &["new", "clear"],
    worktree: super::WorktreeHooks::DEFAULT,
    protocol: super::ProtocolHooks {
        ignore_update,
        rewrite_update,
        elicitation_note,
        live_steering: super::advertised_session_steering,
        ..super::ProtocolHooks::DEFAULT
    },
    sign_in: super::SignIn {
        program: "codex",
        locate: |_| super::find("codex"),
        args: &["login"],
        logout_args: &["logout"],
        session_hint: "Sign in with `codex login`, then retry the session.",
        run_hint: "Codex isn't signed in. Run `codex login`, then try again.",
    },
    usage: Some(super::UsageSource {
        read: |_| Ok(vec![Pool { name: "Codex".into(), usage: limits::probe()? }]),
        every: Some(limits::REFRESH_EVERY),
        after_turn: true,
    }),
    text_generation_launch,
    probe_session_meta: None,
    copies_skills: false,
    capabilities: CODEX_CAPABILITIES,
    steering: super::SteeringMode::Active,
    steering_interrupts_tools: false,
    steering_accepts_attachments: false,
    steering_reason: None,
    mcp_off: &[],
};

fn configure_mcp(tools: &crate::mcp::session::SessionTools, plan: &mut super::SessionPlan) -> Result<(), String> {
    let config = m4code_mcp_config(std::env::var(CONFIG_ENV).ok().as_deref(), &tools.executable, &tools.env)?;
    plan.set_env(CONFIG_ENV, config);
    Ok(())
}

/// How this agent runs as a custom subagent (`harness/subagents.rs`).
pub const PROVIDER: Provider = Provider {
    program: "npx",
    // Pinned so an upstream adapter change reaches users only with a m4code release.
    args: &["-y", "@agentclientprotocol/codex-acp@2.6.0"],
    windows_fallback: None,
    missing: "npx was not found on PATH. Codex subagents need Node.js.",
    resumes_after_background: false,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_mcp_call_and_a_spawned_subagent_read_as_what_they_are() {
        let mut start = json!({"sessionUpdate": "tool_call", "toolCallId": "m", "kind": "execute", "title": "mcp.m4code.list_models", "status": "in_progress",
            "rawInput": {"server": "m4code", "tool": "list_models", "arguments": {}}, "_meta": {"is_mcp_tool_call": true}});
        rewrite_update(&mut start);
        assert_eq!((start["kind"].as_str(), start["title"].as_str(), start["_meta"]["m4code"]["mcpServer"].as_str()), (Some("other"), Some("m4code: list_models"), Some("m4code")));

        let mut spawn = json!({"sessionUpdate": "tool_call", "toolCallId": "s", "kind": "other", "title": "spawnAgent",
            "rawInput": {"prompt": "Review", "senderThreadId": "t0", "receiverThreadIds": [], "agentsStates": {}}});
        rewrite_update(&mut spawn);
        assert_eq!(spawn["rawInput"]["subagent_type"], "codex");

        let mut activity = json!({"sessionUpdate": "tool_call", "toolCallId": "act-1", "kind": "other", "title": "Start subagent weather",
            "rawInput": {"activityKind": "started", "agentPath": "/root/weather", "agentThreadId": "child-1"},
            "_meta": {"codex": {"subagent": {"activity": "started", "path": "/root/weather", "threadId": "child-1"}}}});
        rewrite_update(&mut activity);
        assert_eq!(activity["rawInput"]["subagent_type"], "codex");

        let mut shell = json!({"sessionUpdate": "tool_call", "toolCallId": "x", "kind": "execute", "title": "ls", "rawInput": {"command": "ls"}});
        let before = shell.clone();
        rewrite_update(&mut shell);
        assert_eq!(shell, before);
    }
}
