//! OpenCode, which speaks ACP itself (`opencode acp`), on the providers the user set up in OpenCode.

use super::subagents::Provider;
use super::subagents::Agent;

use super::{Adapter, Reopen};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

fn config_root(home: &Path) -> PathBuf {
    #[cfg(unix)]
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(xdg).join("opencode");
    }
    home.join(".config").join("opencode")
}

pub fn managed_compaction_config(inherited: Option<&str>, session: Option<&str>) -> Result<String, String> {
    let parse = |text: Option<&str>| -> Result<Map<String, Value>, String> {
        let text = text.filter(|t| !t.trim().is_empty()).unwrap_or("{}");
        serde_json::from_str(text).map_err(|e| format!("OpenCode inline config must be a JSON object: {e}"))
    };
    let mut config = parse(inherited)?;
    config.extend(parse(session)?);
    let compaction = config.entry("compaction").or_insert_with(|| json!({}));
    let options = compaction.as_object_mut().ok_or("OpenCode compaction config must be an object.")?;
    options.insert("auto".into(), json!(false));
    options.insert("background".into(), json!(false));
    // Disable OpenCode's built-in `question` tool (not supported over ACP) so the model uses m4code's `ask_user`.
    let permission = config.entry("permission").or_insert_with(|| json!({}));
    if let Some(perms) = permission.as_object_mut() {
        perms.insert("question".into(), json!("deny"));
    }
    Ok(Value::Object(config).to_string())
}
/// OpenCode sends what a subagent (a child session) does through its own `opencode/session/child_update`, once asked
/// to. Without it, it shows a child's steps only while the turn that started the child runs, and nothing of a child
/// that goes on after it.
const CHILD_UPDATES: &str = "opencode/child-session-updates";
const CHILD_UPDATE: &str = "opencode/session/child_update";

fn client_meta() -> Value {
    json!({ CHILD_UPDATES: true })
}

/// A child's update routed to its projected child thread (`_meta.m4code.subagentCallId`), plus a parent background
/// call tracking the child's lifecycle so the parent shows as working until the child settles.
fn child_update(method: &str, params: &Value) -> Vec<Value> {
    // ACP's SDK sends an extension under its name with a leading underscore.
    if method.strip_prefix('_').unwrap_or(method) != CHILD_UPDATE {
        return Vec::new();
    }
    let Some(child) = params["childSessionId"].as_str() else { return Vec::new() };
    let id = format!("{child}:run");
    let title = params["title"].as_str().filter(|t| !t.trim().is_empty()).unwrap_or("Subagent");
    match (params["type"].as_str(), params["status"].as_str()) {
        (Some("update"), _) if params["update"].is_object() => {
            let mut update = params["update"].clone();
            if matches!(
                update["sessionUpdate"].as_str(),
                Some("agent_message_chunk" | "agent_thought_chunk" | "tool_call" | "tool_call_update" | "plan")
            ) {
                if !update["_meta"].is_object() {
                    update["_meta"] = json!({});
                }
                if !update["_meta"]["m4code"].is_object() {
                    update["_meta"]["m4code"] = json!({});
                }
                update["_meta"]["m4code"]["subagentCallId"] = json!(id);
                update["_meta"]["m4code"]["subagentTitle"] = json!(title);
                vec![update]
            } else {
                Vec::new()
            }
        }
        (Some("status"), Some("created" | "running")) => vec![json!({
            "sessionUpdate": "tool_call", "toolCallId": id, "title": title, "kind": "think", "status": "in_progress",
            "rawInput": { "subagent_type": "opencode" },
            "_meta": { "m4code": { "background": true, "subagent": "opencode" } },
        })],
        (Some("status"), Some(status @ ("completed" | "failed" | "interrupted"))) => {
            let error = params.pointer("/error/message").and_then(Value::as_str);
            let text = match status {
                "completed" => "Finished.",
                "interrupted" => "Stopped.",
                _ => error.unwrap_or("Failed."),
            };
            vec![json!({
                "sessionUpdate": "tool_call_update", "toolCallId": id, "title": title,
                "status": if status == "completed" { "completed" } else { "failed" },
                "content": [{ "type": "content", "content": { "type": "text", "text": text } }],
                "_meta": { "m4code": { "background": false, "subagent": "opencode" } },
            })]
        }
        _ => Vec::new(),
    }
}

/// A text-generation run, with every permission denied.
fn text_generation_launch(launch: &mut super::acp::Launch, _: &Path) -> Result<Value, String> {
    let mut config = super::text_generation::inline_config("OPENCODE_CONFIG_CONTENT")?;
    config.insert("default_agent".into(), json!("build"));
    config.insert("permission".into(), json!({"*": "deny"}));
    config.insert("agent".into(), json!({"build": {"permission": {"*": "deny"}}}));
    launch.env.push(("OPENCODE_CONFIG_CONTENT".into(), json!(config).to_string()));
    Ok(Value::Null)
}


const OPENCODE_TERMS: super::capabilities::Terms = super::capabilities::Terms::Allowed {
    url: "https://github.com/anomalyco/opencode/blob/dev/LICENSE",
    sentence: "Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (MIT License).",
};

const OPENCODE_CAPABILITIES: super::capabilities::Capabilities = {
    use super::capabilities::{Capabilities, Fact};
    Capabilities {
        models: Fact::supported(OPENCODE_TERMS, "opencode::models_catalog"),
        modes: Fact::supported(OPENCODE_TERMS, "permission::each_harness_runs_the_three_permissions_in_these_modes"),
        effort: Fact::supported(OPENCODE_TERMS, "session::effort_options"),
        mcp: Fact::supported(OPENCODE_TERMS, "opencode::configure_mcp"),
        images: Fact::supported(OPENCODE_TERMS, "session::image_attachments"),
        steering: Fact::supported(OPENCODE_TERMS, "session::decide_steer"),
        compaction: Fact::supported(OPENCODE_TERMS, "opencode::managed_compaction_config"),
        usage: Fact::unsupported("OpenCode does not report subscription usage limits.", OPENCODE_TERMS),
        windowing: Fact::supported(OPENCODE_TERMS, "session::context_usage"),
        rewind: Fact::supported(OPENCODE_TERMS, "rpc::rewind"),
        fork: Fact::supported(OPENCODE_TERMS, "rpc::fork"),
        subagents: Fact::supported(OPENCODE_TERMS, "capabilities::a_cross_harness_subagent_needs_the_toggle_on_both_sides"),
        text_generation: Fact::supported(OPENCODE_TERMS, "opencode::text_generation_launch"),
        plans: Fact::unsupported("OpenCode does not emit structured plan updates over ACP.", OPENCODE_TERMS),
    }
};

pub const ADAPTER: Adapter = Adapter {
    installer: super::Installer::Npm("opencode-ai"),
    name: "OpenCode",
    server_name: "opencode",
    server: || super::subagent_server(Agent::OpenCode),
    reopen: Reopen::Load,
    probe_each_model: true,
    delete_model_session: true,
    prepare: prepare_launch,
    configure_mcp: super::stdio_mcp,
    launch_args: super::no_launch_args,
    // OpenCode's `build` agent asks only where the user's OpenCode config says to, which is Auto. It has no agent that
    // skips those prompts, so Full Access runs `build` too and the host approves them, as for Antigravity.
    modes: super::Modes {
        read_only: super::Mode::Native("plan"),
        auto: super::Mode::Native("build"),
        full_access: super::Mode::HostApproved("build"),
        aliases: &[],
    },
    discover: |_| crate::platform::find_executable("opencode"),
    custom_path: false,
    probe_env: super::no_probe_env,
    config_root,
    global_skills: |home| config_root(home).join("skills"),
    project_skills: ".opencode/skills",
    hidden_commands: &["models", "connect", "share", "unshare", "sessions"],
    reset_commands: &["new", "clear"],
    worktree: super::WorktreeHooks::DEFAULT,
    protocol: super::ProtocolHooks {
        client_meta,
        extension: child_update,
        rewrite_update: |update| {
            if update["sessionUpdate"] == "session_info_update"
                && let Some(event) = super::compaction::status_update(&update["_meta"]["opencode/compaction"])
            {
                *update = event;
            }
        },
        live_steering: super::advertised_session_steering,
        ..super::ProtocolHooks::DEFAULT
    },
    sign_in: super::SignIn {
        program: "opencode",
        locate: |_| super::find("opencode"),
        args: &["auth", "login"],
        logout_args: &[],
        session_hint: "Sign in with `opencode auth login`, then retry the session.",
        run_hint: "OpenCode isn't signed in. Run `opencode auth login`, then try again.",
    },
    usage: None,
    text_generation_launch,
    probe_session_meta: None,
    copies_skills: false,
    capabilities: OPENCODE_CAPABILITIES,
    steering: super::SteeringMode::Active,
    steering_interrupts_tools: false,
    steering_accepts_attachments: false,
    steering_reason: None,
    mcp_off: &[],
    reports: None,
    native_sessions: None,
    tidy: || {},
};

fn prepare_launch(input: &super::SessionInput<'_>, plan: &mut super::SessionPlan) -> Result<(), String> {
    let inherited = std::env::var("OPENCODE_CONFIG_CONTENT").ok();
    let child = input.child_edits.map(|edits| super::child_request(Agent::OpenCode, input, edits));
    let env = child.as_ref().map(super::runner::opencode_env).unwrap_or_default();
    let local = env.iter().find(|(key, _)| *key == "OPENCODE_CONFIG_CONTENT").map(|(_, value)| value.as_str());
    plan.set_env("OPENCODE_CONFIG_CONTENT", managed_compaction_config(inherited.as_deref(), local)?);
    Ok(())
}

/// How this agent runs as a custom subagent (`harness/subagents.rs`).
pub const PROVIDER: Provider = Provider {
    dashboard_url: Some("https://opencode.ai/console"),
    task_name: "OpenCode",
    triggers: "OpenCode",
    program: "opencode",
    args: &["acp"],
    windows_fallback: None,
    server: "opencode",
    missing: "opencode was not found on PATH. OpenCode subagents need OpenCode installed.",
    cross_harness_default: true,
    task_args: super::runner::no_args,
    environment: super::runner::opencode_env,
    config_options: super::runner::effort_options,
    steering: super::SteeringMode::Active,
    deferred_tool_target: true,
    resumes_after_background: false,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compaction_overrides_preserve_user_config_and_child_permissions() {
        let value: Value = serde_json::from_str(&managed_compaction_config(
            Some(r#"{"model":"provider/model","compaction":{"auto":true,"keep":{"tokens":24000}},"provider":{"local":{}}}"#),
            Some(r#"{"permission":{"*":"deny","read":"allow"}}"#),
        ).unwrap()).unwrap();
        assert_eq!(value["model"], "provider/model");
        assert_eq!(value["compaction"], json!({"auto":false,"background":false,"keep":{"tokens":24000}}));
        assert_eq!(value["permission"]["*"], "deny");
        assert_eq!(value["permission"]["question"], "deny");
        assert!(value["provider"]["local"].is_object());
        assert!(managed_compaction_config(Some("[]"), None).is_err());
        assert!(managed_compaction_config(Some(r#"{"compaction":false}"#), None).is_err());
    }

    // The shapes OpenCode 2.3.2 sends (`packages/cli/src/acp/child.ts`).
    #[test]
    fn a_childs_run_and_steps_route_to_its_projected_child_thread() {
        assert_eq!(client_meta()[CHILD_UPDATES], true);
        let base = json!({"rootSessionId": "root", "childSessionId": "ses_child", "parentSessionId": "root", "depth": 1, "title": "Explore"});
        let with = |extra: Value| { let mut p = base.clone(); p.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone()); p };

        let started = child_update(CHILD_UPDATE, &with(json!({"type": "status", "status": "running"})));
        assert_eq!(started[0]["toolCallId"], "ses_child:run");
        assert_eq!(started[0]["_meta"]["m4code"]["background"], true);
        assert_eq!(started[0]["_meta"]["m4code"]["subagent"], "opencode");

        let step = json!({"sessionUpdate": "tool_call", "toolCallId": "ses_child:call_1", "title": "Explore: Read a.rs", "kind": "read"});
        let routed_step = child_update(CHILD_UPDATE, &with(json!({"type": "update", "update": step})));
        assert_eq!(routed_step.len(), 1);
        assert_eq!(routed_step[0]["_meta"]["m4code"]["subagentCallId"], "ses_child:run");

        let said = json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "I found it"}});
        let routed_said = child_update(CHILD_UPDATE, &with(json!({"type": "update", "update": said})));
        assert_eq!(routed_said.len(), 1);
        assert_eq!(routed_said[0]["_meta"]["m4code"]["subagentCallId"], "ses_child:run");

        let failed = child_update(CHILD_UPDATE, &with(json!({"type": "status", "status": "failed", "error": {"type": "x", "message": "Rate limited"}})));
        assert_eq!((failed[0]["status"].as_str(), failed[0]["_meta"]["m4code"]["background"].as_bool()), (Some("failed"), Some(false)));
        assert_eq!(failed[0]["content"][0]["content"]["text"], "Rate limited");
        assert_eq!(child_update(&format!("_{CHILD_UPDATE}"), &with(json!({"type": "status", "status": "created"}))).len(), 1);
        assert!(child_update("other/method", &base).is_empty());
    }
}
