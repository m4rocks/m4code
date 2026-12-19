//! Mistral Vibe speaks ACP directly through vibe-acp.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::capabilities::{Capabilities, Fact, Terms};
use super::subagents::Provider;
use super::{Adapter, Agent, Mode, Modes, Reopen, SteeringMode};

const PROGRAM: &str = "vibe-acp";
const READ_ONLY: &str = "Vibe's Ask policy can allow writes. Vibe has no read-only ACP mode.";
const QUEUE: &str = "Vibe does not expose mid-turn steering over ACP.";
const NO_TEXT: &str = "Vibe has no tool-free ACP launch for background text generation.";

fn config_root(home: &Path) -> PathBuf {
    let Some(root) = std::env::var_os("VIBE_HOME").filter(|s| !s.is_empty()) else {
        return home.join(".vibe");
    };
    let path = PathBuf::from(root);
    if let Ok(relative) = path.strip_prefix("~") {
        return home.join(relative);
    }
    std::path::absolute(&path).unwrap_or(path)
}

fn rewrite_update(update: &mut Value) {
    if !matches!(update["sessionUpdate"].as_str(), Some("tool_call" | "tool_call_update")) {
        return;
    }
    if update["title"] == "Compacting conversation history..." || update["_meta"]["checkpoint_kind"] == "compaction" {
        super::compaction::tool_update(update);
        return;
    }
    // Vibe repeats the effect metadata on progress updates even when rawInput is omitted.
    let meta = &update["_meta"];
    if meta["effect_kind"] == "subagent" {
        let agent = [&meta["agent"], &update["rawInput"]["agent"]]
            .into_iter().filter_map(Value::as_str).find(|name| !name.is_empty());
        if let Some(agent) = agent {
            update["_meta"]["m4code"]["subagent"] = Value::String(agent.to_owned());
        }
    }
}

const TERMS: Terms = Terms::Allowed {
    url: "https://github.com/mistralai/mistral-vibe/blob/main/LICENSE",
    sentence: "Subject to the terms and conditions of this License, each Contributor hereby grants to You a perpetual, worldwide, non-exclusive, no-charge, royalty-free, irrevocable copyright license to reproduce, prepare Derivative Works of, publicly display, publicly perform, sublicense, and distribute the Work and such Derivative Works in Source or Object form.",
};

const CAPABILITIES: Capabilities = Capabilities {
    models: Fact::supported(TERMS, "vibe::session_options_and_updates"),
    modes: Fact::supported(TERMS, "vibe::approval_policies"),
    effort: Fact::supported(TERMS, "vibe::session_options_and_updates"),
    mcp: Fact::supported(TERMS, "vibe::stdio_tools"),
    images: Fact::supported(TERMS, "session::image_attachments"),
    steering: Fact::unsupported(QUEUE, TERMS),
    compaction: Fact::supported(TERMS, "vibe::compact_start_keeps_the_call_id"),
    usage: Fact::unsupported("Vibe does not report subscription limits in ACP usage updates.", TERMS),
    windowing: Fact::supported(TERMS, "vibe::session_options_and_updates"),
    rewind: Fact::supported(TERMS, "db::a_turn_keeps_its_place_until_a_rewind_cuts_it_off"),
    fork: Fact::supported(TERMS, "rpc::fork"),
    subagents: Fact::supported(TERMS, "vibe::child_permissions_and_options"),
    text_generation: Fact::unsupported(NO_TEXT, TERMS),
    plans: Fact::supported(TERMS, "vibe::session_options_and_updates"),
};

pub const ADAPTER: Adapter = Adapter {
    installer: super::Installer::Uv("mistral-vibe"),
    name: "Mistral Vibe",
    server_name: PROGRAM,
    server: || super::subagent_server(Agent::Vibe),
    reopen: Reopen::Load,
    probe_each_model: false,
    live_effort_safe: false,
    delete_model_session: true,
    prepare: |input, _| {
        if input.child_edits == Some(false) {
            return Err(READ_ONLY.into());
        }
        Ok(())
    },
    configure_mcp: super::stdio_mcp,
    launch_args: super::no_launch_args,
    // Vibe 3.2 separates approval policies from agent profiles. Explore is a subagent only.
    modes: Modes {
        read_only: Mode::Unavailable(READ_ONLY),
        auto: Mode::Native("ask"),
        full_access: Mode::Native("auto-approve"),
        aliases: &[],
    },
    discover: |_| super::runner::locate(Agent::Vibe),
    custom_path: false,
    probe_env: super::no_probe_env,
    config_root,
    global_skills: |home| config_root(home).join("skills"),
    project_skills: ".vibe/skills",
    hidden_commands: &[],
    reset_commands: &[],
    worktree: super::WorktreeHooks::DEFAULT,
    protocol: super::ProtocolHooks {
        rewrite_update,
        compact_refusals: &["No conversation history to compact yet."],
        // A manual command also emits an unfinished checkpoint with a different id.
        // Only the outer call receives the result and the summary.
        ignore_update: |update| update["_meta"]["checkpoint_kind"] == "compaction"
            && update["rawInput"]["trigger"] == "manual",
        ..super::ProtocolHooks::DEFAULT
    },
    sign_in: super::SignIn {
        program: PROGRAM,
        locate: |_| super::find(PROGRAM),
        args: &["--setup"],
        logout_args: &[],
        session_hint: "Sign in with `vibe-acp --setup`, then retry the session.",
        run_hint: "Run `vibe-acp --setup` to sign in or register an API key.",
    },
    usage: None,
    text_generation_launch: |_, _| Err(NO_TEXT.into()),
    probe_session_meta: None,
    copies_skills: false,
    capabilities: CAPABILITIES,
    steering: SteeringMode::QueueOnly,
    steering_interrupts_tools: false,
    steering_accepts_attachments: false,
    steering_reason: Some(QUEUE),
    mcp_off: &[],
    reports: None,
    native_sessions: None,
    tidy: || {},
};

pub const PROVIDER: Provider = Provider {
    dashboard_url: None,
    task_name: "Mistral Vibe",
    triggers: "Mistral Vibe",
    program: PROGRAM,
    args: &[],
    windows_fallback: None,
    server: PROGRAM,
    missing: "vibe-acp was not found on PATH. Install Mistral Vibe to use it.",
    cross_harness_default: true,
    task_args: |request| if request.edits { Ok(Vec::new()) } else { Err(READ_ONLY.into()) },
    environment: super::runner::no_env,
    config_options: |request| {
        let mut options = super::runner::model_options(request);
        options.push(("mode", "ask".into()));
        options
    },
    steering: SteeringMode::QueueOnly,
    deferred_tool_target: false,
    resumes_after_background: false,
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::permission::Permission;
    use super::super::{Harness, SessionPlan, SessionTools, runner::Request, thread::Thread};
    use serde_json::json;

    #[tokio::test]
    #[ignore = "requires vibe-acp on PATH"]
    async fn installed_server_capabilities() {
        use super::super::acp;
        let home = tempfile::tempdir().unwrap();
        let (program, args) = (ADAPTER.server)().unwrap();
        let launch = acp::Launch {
            program, args, cwd: home.path().to_owned(),
            env: vec![("VIBE_HOME".into(), home.path().to_string_lossy().into_owned())],
        };
        let (events, _receiver) = futures::channel::mpsc::unbounded();
        let connection = acp::Connection::start(&launch, events).unwrap();
        let request = connection.request("initialize", acp::initialize_params());
        let reply = tokio::time::timeout(std::time::Duration::from_secs(30), request).await;
        connection.terminate_and_wait().await.unwrap();
        let capabilities = &reply.unwrap().unwrap()["agentCapabilities"];
        assert_eq!(capabilities["promptCapabilities"]["image"], true);
        assert_eq!(capabilities["loadSession"], true);
        assert!(capabilities["sessionCapabilities"]["fork"].is_object());
        assert!(capabilities["sessionCapabilities"]["delete"].is_object());
    }

    #[test]
    fn native_subagent_updates() {
        let mut start = json!({
            "sessionUpdate":"tool_call", "toolCallId":"a", "kind":"think",
            "_meta":{"effect_kind":"subagent"}, "rawInput":{"agent":"explore","task":"Inspect"}
        });
        (ADAPTER.protocol.rewrite_update)(&mut start);
        assert_eq!(start["_meta"]["m4code"]["subagent"], "explore");
        let mut progress = json!({
            "sessionUpdate":"tool_call_update", "toolCallId":"a",
            "_meta":{"effect_kind":"subagent","agent":"explore","child_session_id":"child"}
        });
        (ADAPTER.protocol.rewrite_update)(&mut progress);
        assert_eq!(progress["_meta"]["m4code"]["subagent"], "explore");
        assert_eq!(progress["_meta"]["child_session_id"], "child");
        let mut other = json!({"sessionUpdate":"tool_call","_meta":{"effect_kind":"tool","agent":"explore"}});
        (ADAPTER.protocol.rewrite_update)(&mut other);
        assert!(other["_meta"].get("m4code").is_none());
    }

    #[test]
    fn compact_start_keeps_the_call_id() {
        let mut start = json!({
            "sessionUpdate":"tool_call", "toolCallId":"c", "status":"in_progress",
            "title":"Compacting conversation history..."
        });
        (ADAPTER.protocol.rewrite_update)(&mut start);
        assert_eq!(start, json!({"sessionUpdate":"_m4code/compacting","toolCallId":"c"}));
    }

    #[test]
    fn approval_policies() {
        let vibe = Harness::Vibe;
        assert_eq!(Permission::ReadOnly.available(vibe, &[]), Err(READ_ONLY.into()));
        assert_eq!(Permission::Auto.native(vibe), Some("ask"));
        assert_eq!(Permission::FullAccess.native(vibe), Some("auto-approve"));
        assert!(Permission::FullAccess.available(vibe, &[("ask".into(), "Ask".into())]).is_err());
    }

    #[test]
    fn child_permissions_and_options() {
        let mut request = Request {
            agent: Agent::Vibe, model: Some("devstral".into()), effort: Some("high".into()),
            edits: false, cwd: PathBuf::from("."), prompt: String::new(), live_messages: false,
        };
        assert_eq!((PROVIDER.task_args)(&request), Err(READ_ONLY.into()));
        request.edits = true;
        assert!((PROVIDER.task_args)(&request).unwrap().is_empty());
        assert_eq!((PROVIDER.config_options)(&request), [
            ("model", "devstral".to_string()), ("thought_level", "high".to_string()), ("mode", "ask".to_string()),
        ]);
    }

    #[test]
    fn stdio_tools() {
        let tools = SessionTools::new("vibe", Path::new("."), None, &[], &[]).unwrap();
        let mut plan = SessionPlan::default();
        (ADAPTER.configure_mcp)(&tools, &mut plan).unwrap();
        assert_eq!(plan.mcp_servers, [tools.stdio()]);
        assert!(plan.mcp_servers[0]["env"][0]["name"].is_string());
    }

    #[test]
    fn session_options_and_updates() {
        let mut thread = Thread::default();
        thread.apply_session(&json!({"configOptions": [
            {"id":"model", "category":"model", "currentValue":"devstral"},
            {"id":"thinking", "category":"thought_level", "currentValue":"high"}
        ]}));
        assert_eq!(thread.option("model").unwrap().current, "devstral");
        assert_eq!(thread.option("thought_level").unwrap().id, "thinking");
        thread.apply(&json!({"sessionUpdate":"usage_update", "used":42, "size":128000}));
        assert_eq!(thread.context, Some((42, 128000)));
        thread.apply(&json!({"sessionUpdate":"plan", "entries":[{"content":"Inspect", "status":"pending"}]}));
        assert_eq!(thread.plan[0].text, "Inspect");
    }
}
