//! Continue in a fresh session, lifted from the old app's `app/fresh_session.rs`: summarise the open session, start a
//! new one in the same folder with the same harness, model, effort and permission, and seed it with the summary as a
//! hidden first message, so the new agent begins knowing what the last one did.

use std::sync::Arc;
use std::time::Duration;

use serde_json::json;

use crate::harness::thread::{Entry, transcript_of};
use crate::protocol::{CreateThread, ErrorCode, QueuedMessage, RpcError, ThreadSummary, ThreadStatus};
use crate::store::db::now_ms;

use super::{Host, rpc::create_thread_in};

/// How much of the conversation the summariser reads, newest kept.
const SUMMARY_TRANSCRIPT_ENTRIES: usize = 40;

/// The longest fallback summary, in bytes: what a session with no summarising model still hands over.
const FALLBACK_SUMMARY_MAX_BYTES: usize = 6_000;

pub(super) const LIVE_BRIEF: &str = "Prepare a short transfer brief for this session. Use only existing context, no tools. Start with HANDOFF: and include the goal, constraints, decisions, changed files, verification results, blockers and next steps.";

/// Never launch a new adapter or wake a cold cache to summarize an existing session. A cold or exhausted session
/// transfers via the cheap summarizer or saved history without paying an uncached input rewrite.
pub(super) async fn live_brief(host: &Host, id: &str) -> Option<String> {
    let thread = host.db.thread(id)?;
    let now = now_ms();
    let large_unknown = host.cache_deadline(id).is_none()
        && thread.context.is_some_and(|c| c.used >= crate::harness::compaction::MIN_IDLE_TOKENS);
    if thread.status != ThreadStatus::Idle
        || host.db.thread_meta(id)["autoRole"].is_null()
        || host.is_cache_cold(id, now)
        || large_unknown
        || !super::intelligence::can_spend(host, id)
    {
        return None;
    }
    let actor = host.running_session(id)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    actor.send(super::session::Command::Brief(tx));
    match tokio::time::timeout(Duration::from_secs(45), rx).await {
        Ok(reply) => reply.ok()?,
        Err(_) => {
            // A brief that never came back must not keep spending, nor keep the session busy so the handoff cannot
            // fall back to the saved history: stop it and give it a moment to settle.
            actor.send(super::session::Command::Interrupt);
            let status = || host.db.thread(id).map(|t| t.status);
            super::rpc::turn_ends(Duration::from_secs(10), Duration::from_millis(200), status).await;
            None
        }
    }
}

/// What the summarising model is asked for, word for word as the old app asked it.
const SUMMARY_SYSTEM: &str = "Summarize the following coding-session conversation concisely as a handoff brief for a \
     fresh linked session. Preserve the user's goal, key decisions, modified or relevant file paths, symbol names, \
     errors/blockers, and clear next steps.";

/// The old app's title: the source's, marked as continued, and only once.
pub fn title_for(source_title: &str) -> String {
    let trimmed = source_title.trim();
    if trimmed.is_empty() || trimmed == "New session" {
        return "New session".to_string();
    }
    if trimmed.ends_with("(cont.)") {
        return trimmed.to_string();
    }
    format!("{trimmed} (cont.)")
}

/// The hidden first message: a notice prefix (so the chat shows a compact line, not a wall of text), then the summary.
pub fn seed_prompt(source_title: &str, summary: &str) -> String {
    format!(
        "[m4code notice] You are continuing work in a fresh session from \"{source_title}\". Retain the handoff \
         summary below for the next user request. Do not write an acknowledgement or take further action.\n\n\
         ## Handoff summary\n{summary}"
    )
}

/// The line the new session's chat shows instead of the seed prompt.
pub fn started_notice(source_title: &str) -> String {
    format!("Continued from \"{source_title}\". Handoff summary loaded.")
}

/// Continue `id` in a fresh session and return it. A session with a turn running is refused: its summary would be of
/// half a turn.
pub async fn continue_fresh(host: &Arc<Host>, id: &str) -> Result<ThreadSummary, RpcError> {
    let source = host.db.thread(id).ok_or_else(|| RpcError::new(ErrorCode::NotFound, "No such session."))?;
    if source.status == ThreadStatus::Working {
        return Err(RpcError::new(
            ErrorCode::BadRequest,
            "Wait for the current turn to finish before continuing in a fresh session.",
        ));
    }
    let entries = host.db.entries(id);
    if !super::intelligence::can_spend(host, id) {
        return Err(RpcError::new(ErrorCode::BadRequest, "Reserve protected. Wait for a reset before starting a fresh session."));
    }
    let summary = if !host.db.thread_meta(id)["autoRole"].is_null() {
        match live_brief(host, id).await {
            Some(brief) => brief,
            None => summarise(host, &source.title, &entries).await,
        }
    } else {
        summarise(host, &source.title, &entries).await
    };
    // The new session is created as a client would create it, so project, worktree and permission rules stay in one place.
    let created = create_thread_in(
        host,
        CreateThread {
            cwd: source.cwd.clone(),
            harness: Some(source.harness),
            model: source.model.clone(),
            effort: source.effort.clone(),
            permission: source.permission,
            prompt: None,
            attachments: vec![],
            parent_id: None,
            side: false,
            worktree: false,
            worktree_name: None,
            worktree_base: None,
            origin: None,
        },
        false,
    )
    .await?;
    let title = title_for(&source.title);
    let role = host.db.thread_meta(id)["autoRole"].clone();
    if !role.is_null() {
        let mut meta = host.db.thread_meta(&created.id);
        meta["autoRole"] = role;
        host.db.set_thread_meta(&created.id, &meta);
    }
    host.db.set_title(&created.id, &title);
    let notice = Entry::notice(started_notice(&source.title), false);
    host.db.save_entries(&created.id, &[(0, &notice)], 1);
    host.link_sessions(&source.id, &created.id);
    host.publish_row(&created.id);
    // The seed goes in as the session's first message, so the agent starts from the summary rather than an empty prompt.
    let message = QueuedMessage { id: uuid::Uuid::now_v7().to_string(), text: seed_prompt(&source.title, &summary), attachments: vec![], created_at: now_ms(),
        // The summary comes from the session this one continues, so the message says where it came from.
        origin: Some(crate::protocol::EntryOrigin::Session { id: source.id.clone(), title: source.title.clone() }) };
    host.session(&created.id).send(super::session::Command::Send(message, false));
    let mut thread = host.db.thread(&created.id).unwrap_or(created);
    thread.title = title;
    Ok(thread)
}

/// A summary from the text-generation model when one is chosen, and the structured one built from the conversation
/// when none is or the model fails: a hand-off never leaves the new session with nothing.
async fn summarise(host: &Arc<Host>, title: &str, entries: &[Entry]) -> String {
    let fallback = structured_summary(title, entries, FALLBACK_SUMMARY_MAX_BYTES);
    let transcript = transcript_of(entries, 0, SUMMARY_TRANSCRIPT_ENTRIES);
    if transcript.trim().is_empty() {
        return fallback;
    }
    let Some(model) = super::workers::side_job_model(&host.settings()) else {
        return fallback;
    };
    match crate::harness::text_generation::complete(&model, Vec::new(), SUMMARY_SYSTEM, &transcript, tokio::time::sleep(Duration::from_secs(60))).await {
        Ok(text) if !text.trim().is_empty() => text.trim().to_string(),
        _ => fallback,
    }
}

/// What a session can say about itself without a model: the prompts it was given, the tools it ran, and where it
/// left off.
pub fn structured_summary(title: &str, entries: &[Entry], max_bytes: usize) -> String {
    let mut prompts: Vec<String> = vec![];
    let mut tools: Vec<String> = vec![];
    let mut last_agent: Option<&str> = None;
    for entry in entries {
        match entry {
            Entry::User(text) if !crate::harness::thread::is_hidden_prompt(text) => {
                let preview = text
                    .lines()
                    .map(str::trim)
                    .find(|line| !line.is_empty())
                    .unwrap_or("")
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                if !preview.is_empty() {
                    prompts.push(preview);
                }
            }
            Entry::Tool(call) if !crate::harness::thread::is_harness_start(call) && !call.title.trim().is_empty() => {
                let item = format!("[{}] {}", call.kind, call.title.trim());
                if tools.last() != Some(&item) {
                    tools.push(item);
                }
            }
            Entry::Agent(text) if !text.trim().is_empty() => last_agent = Some(text.trim()),
            _ => {}
        }
    }
    if prompts.is_empty() && tools.is_empty() && last_agent.is_none() {
        return format!("Continuing from session \"{title}\" (no prior messages).");
    }
    let mut out = format!("### Previous session\n{title}\n");
    if !prompts.is_empty() {
        out.push_str("\n### User requests\n");
        for (at, prompt) in prompts.iter().enumerate().skip(prompts.len().saturating_sub(8)) {
            out.push_str(&format!("{}. {prompt}\n", at + 1));
        }
    }
    if !tools.is_empty() {
        out.push_str("\n### Key tool activity\n");
        for item in tools.iter().skip(tools.len().saturating_sub(12)) {
            out.push_str(&format!("- {item}\n"));
        }
    }
    if let Some(reply) = last_agent {
        out.push_str("\n### Latest assistant response\n");
        out.push_str(reply);
        out.push('\n');
    }
    truncate_utf8(&out, max_bytes)
}

/// `text` cut to `max_bytes` on a character boundary, marked when it was cut.
fn truncate_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.trim_end().to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", text[..end].trim_end())
}

/// The store's thread meta is where a session's own flags live; `seedHistory` is a fork's, and this is the fresh one's.
pub fn mark_fresh(host: &Arc<Host>, id: &str, source: &str) {
    host.db.set_thread_meta(id, &json!({ "continuedFrom": source }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::thread::ToolCall;

    #[test]
    fn the_fallback_reads_prompts_tools_and_the_last_reply() {
        let entries = vec![
            Entry::User("[m4code notice] hidden".into()),
            Entry::User("Add turn outline\nwith clickable rows".into()),
            Entry::Thought("internal reasoning".into()),
            Entry::Tool(ToolCall { title: "Read timeline.logic.ts".into(), kind: "read".into(), ..Default::default() }),
            Entry::Tool(ToolCall { title: "Read timeline.logic.ts".into(), kind: "read".into(), ..Default::default() }),
            Entry::Agent("The outline is in.".into()),
        ];
        let summary = structured_summary("Outline work", &entries, 4000);
        assert!(summary.contains("1. Add turn outline"), "{summary}");
        assert!(summary.contains("- [read] Read timeline.logic.ts"), "{summary}");
        assert_eq!(summary.matches("Read timeline.logic.ts").count(), 1);
        assert!(summary.contains("### Latest assistant response\nThe outline is in."));
    }
}
