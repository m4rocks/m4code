use super::*;
use crate::harness::{Harness, capabilities::Group, defaults::Effort};

fn reply(id: i64, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn list_models(harness: Harness, from_agent: impl BufRead, to_agent: impl Write, cwd: &Path) -> Result<Vec<AgentModel>, String> {
    list_catalog_for(harness, from_agent, to_agent, cwd).map(|catalog| catalog.models)
}

#[test]
fn codex_usage_limits_keep_their_words() {
    let limit = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 5:18 PM.";
    let detailed = json!({ "code": -32603, "message": "Internal error", "data": { "message": limit, "codexErrorInfo": "usageLimitExceeded" } });
    assert_eq!(error_reason(Harness::Codex, &detailed), format!("codex-acp: {limit}"));
    assert_eq!(error_reason(Harness::Codex, &json!({ "code": -32603, "message": "Internal error" })), "codex-acp: Internal error");
}

#[test]
fn permission_requests_are_answered_with_the_narrowest_fitting_option() {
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
    let models = list_models(Harness::OpenCode, script.as_bytes(), &mut sent, Path::new("/work")).unwrap();
    let sent: Vec<Value> = String::from_utf8(sent).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(models, vec![AgentModel { id: "sonnet".into(), name: "Sonnet 4.6".into(), efforts: None }]);
    assert_eq!(sent.iter().map(|m| m["method"].as_str().unwrap()).collect::<Vec<_>>(), ["initialize", "session/new", "session/set_config_option", "session/delete"]);

    let mut sent = Vec::new();
    let models = list_models(Harness::Claude, script.as_bytes(), &mut sent, Path::new("/work")).unwrap();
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
    for harness in [Harness::Claude, Harness::Antigravity] {
        let models = list_models(harness, script.as_bytes(), &mut sent, Path::new("/work")).unwrap();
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
    let models = list_models(Harness::Vibe, script.as_bytes(), &mut sent, Path::new("/work")).unwrap();
    assert_eq!(models[0].efforts, Some(vec![Effort::High]));
    assert_eq!(models[1].efforts, Some(vec![Effort::Low, Effort::High, Effort::Max]));
    assert_eq!(models[2].efforts, None);
    assert!(!String::from_utf8(sent).unwrap().contains("session/set_config_option"));
}
