use super::*;

fn request(agent: Agent, edits: bool) -> Request {
    Request { agent, model: Some("gpt-5.5".into()), edits, cwd: PathBuf::from("/work"), prompt: "Find the bug".into(), effort: None, live_messages: false }
}

fn update(update: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1", "update": update } })
}

fn chunk(id: &str, text: &str) -> Value {
    update(json!({ "sessionUpdate": "agent_message_chunk", "messageId": id, "content": { "type": "text", "text": text } }))
}

fn reply(id: i64, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn opening() -> Vec<Value> {
    vec![reply(0, json!({ "protocolVersion": 1 })), reply(1, json!({ "sessionId": "s1" }))]
}

fn talk_to(agent: Agent, agent_says: &[Value], edits: bool) -> (Result<String, String>, Vec<Value>, Vec<Event>) {
    talk_request(&request(agent, edits), agent_says)
}

fn talk_request(request: &Request, agent_says: &[Value]) -> (Result<String, String>, Vec<Value>, Vec<Event>) {
    let script: String = agent_says.iter().map(|m| format!("{m}\n")).collect();
    let mut sent = Vec::new();
    let mut events = vec![];
    let result = converse(std::io::Cursor::new(script), &mut sent, request, None, &mut |e| events.push(e));
    let sent = String::from_utf8(sent).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    (result, sent, events)
}

fn test_inbox(dir: &Path) -> Inbox {
    Inbox { id: Uuid::new_v4(), path: dir.join("inbox.json"), seen: 0 }
}

#[test]
fn subagents_use_the_requested_max_when_the_model_offers_it() {
    let levels = json!([{ "id": "thinking", "category": "thought_level", "options": [
        {"value": "high"}, {"value": "max"}
    ] }]);
    for agent in Agent::ALL {
        let mut req = request(agent, false);
        req.model = None;
        req.effort = Some("max".into());
        let options = (agent.provider().config_options)(&req);
        let (_, wanted) = options.iter().find(|(key, _)| *key == "thought_level").expect("requested effort");
        assert_eq!(offered_value(&levels, "thought_level", wanted), Some(("thinking", "max".into())), "{agent:?}");
        assert!(offered_value(&json!([]), "thought_level", wanted).is_none());
    }
}

#[test]
fn a_thinking_level_the_model_lacks_becomes_the_highest_it_offers() {
    let levels = |values: &[&str]| json!([{ "id": "thought_level", "category": "thought_level", "options": values.iter().map(|v| json!({ "value": v })).collect::<Vec<_>>() }]);
    let mut req = request(Agent::Antigravity, false);
    req.model = Some("gemini-3.8-flash".into());
    req.effort = Some("max".into());
    let says = [
        reply(0, json!({ "protocolVersion": 1 })),
        reply(1, json!({ "sessionId": "s1", "configOptions": levels(&["low", "medium", "high", "xhigh"]) })),
        reply(2, json!({ "configOptions": levels(&["low", "medium", "high"]) })),
        reply(3, json!({})),
        chunk("m", "Done"),
        reply(4, json!({ "stopReason": "end_turn" })),
    ];
    let (result, sent, _) = talk_request(&req, &says);
    assert_eq!(result, Ok("Done".into()));
    assert_eq!((&sent[3]["params"]["configId"], &sent[3]["params"]["value"]), (&json!("thought_level"), &json!("high")));
    let mut vibe = levels(&["low", "medium", "high"]);
    vibe[0]["id"] = json!("thinking");
    assert_eq!(offered_value(&vibe, "thought_level", "xhigh"), Some(("thinking", "high".into())));
    assert_eq!(offered_value(&levels(&["medium", "high"]), "thought_level", "low"), None);
}

#[test]
fn antigravity_finishes_its_turn_after_a_command_it_moved_to_the_background() {
    let command = |status: &str| update(json!({ "sessionUpdate": if status == "in_progress" { "tool_call" } else { "tool_call_update" }, "toolCallId": "c1", "title": "cargo test", "status": status }));
    let usage = update(json!({ "sessionUpdate": "usage_update", "used": 9837, "size": 1048576 }));
    let says = |prompt: i64| {
        let mut says = opening();
        says.extend((2..prompt).map(|id| reply(id, json!({}))));
        says.extend([command("in_progress"), chunk("m1", "Waiting."), usage.clone(), reply(prompt, json!({ "stopReason": "end_turn" })), command("completed"), chunk("m2", "All pass."), usage.clone()]);
        says
    };
    let (result, _, events) = talk_to(Agent::Antigravity, &says(4), true);
    assert_eq!(result, Ok("All pass.".into()));
    assert!(events.iter().any(|e| matches!(e, Event::Progress { text } if text.contains("background"))));
    assert_eq!(talk_to(Agent::Codex, &says(2), true).0, Ok("Waiting.".into()));
}

#[test]
fn the_inbox_rejects_partial_oversized_out_of_order_and_replayed_deliveries() {
    let dir = tempfile::tempdir().unwrap();
    let mut inbox = test_inbox(dir.path());
    for body in [
        r#"{"seq":1,"text":"unfinished"#.to_string(),
        json!({ "seq": 1, "text": "   " }).to_string(),
        json!({ "seq": 2, "text": "skipped one" }).to_string(),
        json!({ "seq": 1, "text": "a".repeat(INBOX_TEXT_MAX + 1) }).to_string(),
        " ".repeat(INBOX_BYTES as usize + 1),
    ] {
        std::fs::write(&inbox.path, body).unwrap();
        assert_eq!(inbox.take(), None);
    }
    let message = json!({ "seq": 1, "text": "Check the tests too" }).to_string();
    std::fs::write(&inbox.path, &message).unwrap();
    assert_eq!(inbox.take(), Some((1, "Check the tests too".to_string())));
    std::fs::write(&inbox.path, message).unwrap();
    assert_eq!(inbox.take(), None);
}

fn steer_a_quiet_turn(parks_message: bool) {
    let dir = tempfile::tempdir().unwrap();
    let inbox = test_inbox(dir.path());
    let path = inbox.path.clone();
    let (from_agent, mut replies) = std::io::pipe().unwrap();
    let (commands, to_agent) = std::io::pipe().unwrap();
    let (sent, received) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(commands).lines().map_while(Result::ok) {
            if sent.send(serde_json::from_str::<Value>(&line).unwrap()).is_err() { break; }
        }
    });
    let task = std::thread::spawn(move || {
        let mut events = Vec::new();
        let report = converse(BufReader::new(from_agent), to_agent, &request(Agent::Codex, false), Some(inbox), &mut |event| events.push(event));
        (report, events)
    });
    let next = || received.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(next()["method"], "initialize");
    writeln!(replies, "{}", reply(0, json!({ "protocolVersion": 1, "_meta": { "steering": { "supported": true } } }))).unwrap();
    assert_eq!(next()["method"], "session/new");
    writeln!(replies, "{}", opening()[1]).unwrap();
    assert_eq!(next()["method"], "session/prompt");
    std::fs::write(&path, json!({ "seq": 1, "text": "Check the tests too" }).to_string()).unwrap();
    let steer = next();
    assert_eq!(steer["method"], "_session/steering");
    let steer_id = steer["id"].as_i64().unwrap();
    let finished = json!({ "stopReason": "end_turn" });
    let final_id = if parks_message {
        writeln!(replies, "{}", chunk("m1", "Original.")).unwrap();
        writeln!(replies, "{}", reply(2, finished.clone())).unwrap();
        writeln!(replies, "{}", reply(steer_id, json!({ "outcome": "promptRequired", "reason": "noRunningTurn" }))).unwrap();
        let follow_up = next();
        assert_eq!(follow_up["method"], "session/prompt");
        follow_up["id"].as_i64().unwrap()
    } else {
        writeln!(replies, "{}", reply(steer_id, json!({ "outcome": "injected" }))).unwrap();
        2
    };
    writeln!(replies, "{}", chunk("m2", "Checked the tests too.")).unwrap();
    writeln!(replies, "{}", reply(final_id, finished)).unwrap();
    drop(replies);
    let (report, events) = task.join().unwrap();
    assert_eq!(report.as_deref(), Ok("Checked the tests too."));
    assert!(events.contains(&Event::Accepted { seq: 1 }));
}

#[test]
fn codex_steering_injects_or_follows_up_when_idle() {
    steer_a_quiet_turn(false);
    steer_a_quiet_turn(true);
}

#[test]
fn the_report_is_the_last_message_and_deferred_tool_targets_wait() {
    let call = |id: &str, title: &str| update(json!({ "sessionUpdate": "tool_call", "toolCallId": id, "title": title, "status": "pending", "rawInput": {} }));
    let running = |id: &str, title: &str, input: Value| update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": id, "title": title, "status": "in_progress", "rawInput": input }));
    let done = |id: &str| update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": id, "title": null, "status": "completed", "rawInput": null }));
    let mut says = opening();
    says.extend([
        chunk("m1", "Looking."),
        call("c1", "read"),
        call("c2", "todowrite"),
        running("c1", "read", json!({ "path": "note.json" })),
        done("c1"),
        done("c2"),
        chunk("m2", "The bug is on line 12."),
        reply(2, json!({ "stopReason": "end_turn" })),
    ]);
    let (result, _, events) = talk_to(Agent::OpenCode, &says, false);
    assert_eq!(result, Ok("The bug is on line 12.".into()));
    let steps: Vec<String> = events.into_iter().filter_map(|e| if let Event::Step { text } = e { Some(text) } else { None }).collect();
    assert_eq!(steps, ["read note.json", "todowrite"]);
}

#[test]
fn codex_usage_limits_keep_their_words_in_the_subagent_runner() {
    let limit = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 5:18 PM.";
    let mut says = opening();
    says.push(json!({ "jsonrpc": "2.0", "id": 2, "error": { "code": -32603, "message": "Internal error", "data": { "message": limit, "codexErrorInfo": "usageLimitExceeded" } } }));
    assert_eq!(talk_to(Agent::Codex, &says, true).0, Err(format!("codex-acp: {limit}")));

    let mut says = opening();
    says.extend([
        chunk("m1", limit),
        json!({ "jsonrpc": "2.0", "id": 2, "error": { "code": -32603, "message": "Internal error", "data": { "message": "{\"type\":\"error\",\"status\":429,\"error\":{\"type\":\"usage_limit_reached\",\"message\":\"You've hit your usage limit.\"}}" } } }),
    ]);
    assert_eq!(talk_to(Agent::Codex, &says, true).0, Err(format!("codex-acp: {limit}")));

    let mut says = opening();
    says.push(json!({ "jsonrpc": "2.0", "id": 2, "error": { "code": -32603, "message": "Internal error" } }));
    assert_eq!(talk_to(Agent::Codex, &says, true).0, Err("codex-acp: Internal error".into()));

    let mut says = opening();
    says.extend([chunk("m1", limit), reply(2, json!({ "stopReason": "end_turn" }))]);
    assert_eq!(talk_to(Agent::Codex, &says, true).0, Err(format!("codex-acp: {limit}")));
}

#[test]
fn read_only_permission_handling_and_opencode_config() {
    let options = json!([
        { "optionId": "allow_once", "kind": "allow_once" },
        { "optionId": "cancel", "kind": "reject_once" },
        { "optionId": "decline", "kind": "reject_once" },
    ]);
    assert_eq!(permission(&options, false), json!({ "outcome": "selected", "optionId": "decline" }));
    assert_eq!(permission(&options, true), json!({ "outcome": "selected", "optionId": "allow_once" }));
    assert_eq!(permission(&json!([{ "optionId": "yes", "kind": "allow_once" }]), false), json!({ "outcome": "cancelled" }));
    // Kind priority beats option order, and read-only refusal never selects `reject_always`.
    let always_first = json!([
        { "optionId": "allow_always", "kind": "allow_always" },
        { "optionId": "allow_once", "kind": "allow_once" },
        { "optionId": "reject_always", "kind": "reject_always" },
        { "optionId": "reject_once", "kind": "reject_once" },
    ]);
    assert_eq!(permission(&always_first, true), json!({ "outcome": "selected", "optionId": "allow_once" }));
    assert_eq!(permission(&always_first, false), json!({ "outcome": "selected", "optionId": "reject_once" }));
    assert_eq!(permission(&json!([{ "optionId": "reject_always", "kind": "reject_always" }]), false), json!({ "outcome": "cancelled" }));
    // An option merely named `decline` with a non-reject_once kind must never be selected.
    assert_eq!(
        permission(&json!([{ "optionId": "decline", "kind": "allow_once" }, { "optionId": "decline", "kind": "reject_always" }]), false),
        json!({ "outcome": "cancelled" })
    );

    let mut says = opening();
    says.extend([
        json!({ "jsonrpc": "2.0", "id": 0, "method": "session/request_permission", "params": { "sessionId": "s1",
            "toolCall": { "toolCallId": "c1", "title": "printf hi > made.txt" },
            "options": [{ "optionId": "allow_once", "kind": "allow_once" }, { "optionId": "cancel", "kind": "reject_once" }] } }),
        reply(2, json!({ "stopReason": "cancelled" })),
    ]);
    assert!(talk_to(Agent::Codex, &says, false).0.unwrap_err().contains("printf hi > made.txt"));

    let read_only = json!({ "*": "deny", "read": "allow", "glob": "allow", "grep": "allow", "list": "allow", "m4code_workspace_context": "allow" });
    assert_eq!(opencode_config(Some("openai/gpt-6.1-sol"), false)["agent"]["build"]["permission"], read_only);
    assert_eq!(opencode_config(Some("openai/gpt-6.1-sol"), true), json!({ "model": "openai/gpt-6.1-sol" }));
}

#[test]
fn model_listing_cleans_up_opencode_and_avoids_persisting_claude() {
    let says = [
        reply(0, json!({ "protocolVersion": 1 })),
        reply(1, json!({ "sessionId": "s1", "configOptions": [
            { "id": "model", "category": "model", "options": [
                { "value": "default", "name": "Default (Opus)" },
                { "value": "sonnet", "name": "Sonnet 4.6" },
            ]}
        ]})),
        reply(100, json!({})),
        reply(2, json!({})),
    ];
    let script: String = says.iter().map(|m| format!("{m}\n")).collect();
    let mut sent = Vec::new();
    let models = list_models(Agent::OpenCode, script.as_bytes(), &mut sent, Path::new("/work")).unwrap();
    let sent: Vec<Value> = String::from_utf8(sent).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(models, vec![AgentModel { id: "sonnet".into(), name: "Sonnet 4.6".into(), efforts: None }]);
    assert_eq!(sent.iter().map(|m| m["method"].as_str().unwrap()).collect::<Vec<_>>(), ["initialize", "session/new", "session/set_config_option", "session/delete"]);

    let mut sent = Vec::new();
    let models = list_models_for(crate::harness::Harness::Claude, script.as_bytes(), &mut sent, Path::new("/work")).unwrap();
    let sent: Vec<Value> = String::from_utf8(sent).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(models, vec![AgentModel { id: "sonnet".into(), name: "Sonnet 4.6".into(), efforts: None }]);
    assert_eq!(sent[1]["params"]["_meta"]["claudeCode"]["options"]["persistSession"], json!(false));
}

#[test]
fn catalog_reads_efforts_for_each_model() {
    let says = [
        reply(0, json!({})),
        reply(1, json!({ "sessionId": "probe", "configOptions": [
            { "id": "model", "category": "model", "options": [
                { "value": "large", "name": "Large" }, { "value": "small", "name": "Small" }, { "value": "plain", "name": "Plain" }
            ] }
        ] })),
        reply(100, json!({ "configOptions": [{ "category": "thought_level", "options": [
            { "value": "high" }, { "value": "max" }
        ] }] })),
        reply(101, json!({ "configOptions": [{ "category": "thought_level", "options": [{ "value": "low" }] }] })),
        reply(102, json!({ "configOptions": [] })),
    ];
    let script: String = says.iter().map(|m| format!("{m}\n")).collect();
    let mut sent = Vec::new();
    use crate::harness::{Harness, capabilities::Group, defaults::Effort};
    for harness in [Harness::Claude, Harness::Antigravity] {
        let models = list_models_for(harness, script.as_bytes(), &mut sent, Path::new("/work")).unwrap();
        assert!(harness.adapter().capabilities.get(Group::Effort).allowed());
        assert_eq!(models[0].efforts, Some(vec![Effort::High, Effort::Max]));
        assert_eq!(models[1].efforts, Some(vec![Effort::Low]));
        assert_eq!(models[2].efforts, Some(vec![]));
    }
}

#[test]
fn listing_vibe_models_does_not_change_the_saved_model() {
    let replies = [
        reply(0, json!({})),
        reply(1, json!({"sessionId":"probe","configOptions":[
            {"id":"model","category":"model","currentValue":"local","options":[{"value":"local"},{"value":"cloud","_meta":{"thinking_levels":["off","low","high","max"]}},{"value":"unknown"}]},
            {"id":"thinking","category":"thought_level","options":[{"value":"high"}]}
        ]})),
        reply(2, json!({})),
    ];
    let script: String = replies.iter().map(|m| format!("{m}\n")).collect();
    let mut sent = Vec::new();
    let models = list_models(Agent::Vibe, script.as_bytes(), &mut sent, Path::new("/work")).unwrap();
    assert_eq!(models[0].efforts, Some(vec![crate::harness::defaults::Effort::High]));
    assert_eq!(models[1].efforts, Some(vec![crate::harness::defaults::Effort::Low, crate::harness::defaults::Effort::High, crate::harness::defaults::Effort::Max]));
    assert_eq!(models[2].efforts, None);
    assert!(!String::from_utf8(sent).unwrap().contains("session/set_config_option"));
}
