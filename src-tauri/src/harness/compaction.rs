use serde_json::{Value, json};

/// ACP compaction status and OpenCode's earlier metadata form share the same lifecycle.
pub fn status_update(status: &Value) -> Option<Value> {
    Some(match status["status"].as_str()? {
        "started" | "in_progress" => json!({"sessionUpdate": "_m4code/compacting"}),
        "completed" => json!({"sessionUpdate": "_m4code/compacted"}),
        "cancelled" => json!({"sessionUpdate": "_m4code/compacted", "error": "it was stopped."}),
        "failed" => json!({
            "sessionUpdate": "_m4code/compacted",
            "error": status["error"].as_str().or_else(|| status["error"]["message"].as_str()).unwrap_or_default(),
        }),
        _ => return None,
    })
}

/// Some agents report compaction as a tool call. Later updates may only carry the call id.
pub fn tool_update(update: &mut Value) {
    *update = match update["status"].as_str() {
        Some("completed") => json!({"sessionUpdate": "_m4code/compacted"}),
        Some("failed") => json!({
            "sessionUpdate": "_m4code/compacted",
            "error": update["rawOutput"].as_str().unwrap_or_default(),
        }),
        _ => json!({"sessionUpdate": "_m4code/compacting", "toolCallId": update["toolCallId"]}),
    };
}

pub const DEFAULT_COMPACT_K: u64 = 100;

/// Below this many context tokens an uncached re-read costs little, and the system prompt and tools, which a summary
/// cannot shrink, make up most of it. Idle compaction would trade detail for almost nothing.
pub const MIN_IDLE_TOKENS: u64 = 40_000;

/// Use the shortest reported write lifetime for mixed prefixes. ACP cache hit counts alone
/// give no retention guarantee. Accept the SDK field and its ACP serialization.
pub fn cache_minutes(usage: &Value) -> Option<i64> {
    let writes = usage.get("cacheCreation").unwrap_or(&usage["cache_creation"]);
    if writes["ephemeral_5m_input_tokens"].as_u64().unwrap_or(0) > 0 {
        Some(5)
    } else if writes["ephemeral_1h_input_tokens"].as_u64().unwrap_or(0) > 0 {
        Some(60)
    } else {
        None
    }
}

#[test]
fn shortest_reported_cache_write_wins() {
    use serde_json::json;
    let mut usage = json!({"cacheCreation": {"ephemeral_1h_input_tokens": 200}});
    assert_eq!(cache_minutes(&usage), Some(60));
    usage["cacheCreation"]["ephemeral_5m_input_tokens"] = json!(50);
    assert_eq!(cache_minutes(&usage), Some(5));
    assert_eq!(cache_minutes(&json!({"cache_creation": {"ephemeral_5m_input_tokens": 1}})), Some(5));
    assert_eq!(cache_minutes(&json!({"cachedReadTokens": 8000})), None);
}
