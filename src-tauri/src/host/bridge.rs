//! Answers the requests the MCP helper (`m4code --mcp-title`, `src/mcp/`) files under `<data>/bridge/req`. The helper
//! is a separate process, so a request and its reply travel as files; answering here, in the host, means a tool call
//! works with no window open.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::time::Instant;

use super::Host;
use super::session::{Asker, Command};
use crate::harness::thread::Entry;
use crate::harness::Harness;
use crate::mcp::bridge::{self, Request};
use crate::harness::acp::{ElicitationField, ElicitationKind, ElicitationOption};
use crate::protocol::{CreateThread, PendingRequest, ThreadStatus};
use crate::store::db::now_ms;

/// How often the request folder is read. The helper waits up to `bridge::PATIENCE` for the answer.
const TICK: Duration = Duration::from_millis(200);
/// Longest first message a session may hand over: it travels on the harness's command line.
const MAX_PROMPT: usize = 2000;
/// How often a handoff to another harness looks at whether the turn that asked for it has ended.
const HANDOFF_POLL: Duration = Duration::from_millis(500);
/// How long such a handoff waits: a turn that never ends must not hand over tomorrow, hours after it was asked for.
const HANDOFF_PATIENCE: Duration = Duration::from_secs(30 * 60);

pub fn start(host: Arc<Host>) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            let pending = tokio::task::spawn_blocking(bridge::take_requests).await.unwrap_or_default();
            // Each request answers on its own task: a question waits on the user and must not hold up the rest.
            for request in pending {
                let host = host.clone();
                tokio::spawn(async move { answer(&host, &request).await });
            }
        }
    });
}

async fn answer(host: &Arc<Host>, request: &Request) {
    let result = handle(host, request).await;
    // Nobody is reading an answer past the deadline; the file would only linger.
    if request.deadline <= crate::store::now() {
        return;
    }
    match result {
        Ok(text) => bridge::respond(&request.id, true, text),
        Err(text) => bridge::respond(&request.id, false, text),
    }
}

async fn handle(host: &Arc<Host>, request: &Request) -> Result<String, String> {
    let asking = requester(&request.from);
    let args = &request.args;
    match request.tool.as_str() {
        "list_code_sessions" => Ok(list_sessions(host, asking)),
        "search_sessions" => Ok(search_sessions(host, asking, args)),
        "search_projects" => Ok(search_projects(host, args)),
        "read_code_session" => read_session(host, args),
        "list_models" => Ok(model_lines(host, asking)),
        "set_model" => set_model(host, asking, args).await,
        "start_code_session" => start_session(host, asking, args).await,
        "set_tab_title" => set_title(host, asking, args),
        "ask_user" => ask_user(host, asking, args, request.deadline).await,
        "ask_user_async" => ask_later(host, asking, args),
        // `ask_user` already turns its question into one answered by a message when it stops waiting.
        bridge::DETACH_ASK => Ok(String::new()),
        other => Err(format!("m4code has no answer for {other}.")),
    }
}

/// The session a request came from: `code:<thread id>`.
fn requester(from: &str) -> &str {
    from.split_once(':').map_or(from, |(_, id)| id)
}

// ---- other sessions ---------------------------------------------------------------------------------------------

fn list_sessions(host: &Host, asking: &str) -> String {
    let projects = host.db.projects();
    // A child session (a subagent) shows inside its parent's chat, never as a session of its own.
    let mut threads: Vec<_> = host.db.threads().into_iter().filter(|thread| thread.parent_id.is_none()).collect();
    threads.sort_by_key(|thread| std::cmp::Reverse(thread.last_activity));
    let lines: Vec<String> = threads.iter().take(50).map(|thread| {
        let state = if host.running_session(&thread.id).is_some() { "running" } else { "closed" };
        let me = if thread.id == asking { " · this session" } else { "" };
        format!("- id {} · {} · {} · {state} · {}{me}", thread.id, thread.title, folder(thread, &projects), stamps(thread.created_at, thread.last_activity))
    }).collect();
    if lines.is_empty() { "No coding sessions.".into() } else { lines.join("\n") }
}

fn search_sessions(host: &Host, asking: &str, args: &Value) -> String {
    let words = words(args);
    let projects = host.db.projects();
    let mut found: Vec<(i64, String)> = host.db.threads().into_iter().filter(|thread| thread.parent_id.is_none()).filter_map(|thread| {
        let name = folder(&thread, &projects);
        let haystack = format!("{} {name} {}", thread.title, thread.cwd).to_lowercase();
        if !words.iter().all(|word| haystack.contains(word)) {
            return None;
        }
        let me = if thread.id == asking { " · this session" } else { "" };
        Some((thread.last_activity, format!("- code session id {} · {} · {name} · {}{me}", thread.id, thread.title, stamps(thread.created_at, thread.last_activity))))
    }).collect();
    found.sort_by_key(|(activity, _)| std::cmp::Reverse(*activity));
    let lines: Vec<String> = found.into_iter().take(15).map(|(_, line)| line).collect();
    if lines.is_empty() { "Nothing matches.".into() } else { format!("{}\nLink one with link_session.", lines.join("\n")) }
}

fn search_projects(host: &Host, args: &Value) -> String {
    let words = words(args);
    let lines: Vec<String> = host.db.projects().into_iter().filter(|project| {
        let haystack = format!("{} {}", project.name, project.path).to_lowercase();
        words.iter().all(|word| haystack.contains(word))
    }).take(30).map(|project| {
        let branch = crate::platform::git_branch(std::path::Path::new(&project.path)).map_or(String::new(), |branch| format!(" · branch {branch}"));
        format!("- {} · {}{branch}", project.name, project.path)
    }).collect();
    if lines.is_empty() { "No project matches.".into() } else { lines.join("\n") }
}

fn read_session(host: &Host, args: &Value) -> Result<String, String> {
    let id = args["id"].as_str().map(str::trim).filter(|id| !id.is_empty()).ok_or("Give the id of a session, from list_code_sessions.")?;
    let thread = host.db.thread(id).ok_or("No session has that id. Find one with list_code_sessions.")?;
    let tail = args["lines"].as_u64().unwrap_or(120).clamp(1, 400) as usize;
    let mut lines = transcript(&host.db.entries(id));
    if lines.is_empty() {
        return Ok(format!("“{}” has no conversation yet.", thread.title));
    }
    let start = lines.len().saturating_sub(tail);
    lines.drain(..start);
    Ok(format!("“{}” ({}), latest conversation:\n\n{}", thread.title, stamps(thread.created_at, thread.last_activity), lines.join("\n")))
}

/// The conversation as plain lines, so a model reads it the way a person would.
fn transcript(entries: &[Entry]) -> Vec<String> {
    let mut lines = Vec::new();
    for entry in entries {
        match entry {
            Entry::User(text) => lines.push(format!("user: {text}")),
            Entry::Agent(text) => lines.push(format!("agent: {text}")),
            Entry::Notice { text, .. } => lines.push(format!("[m4code] {text}")),
            Entry::Tool(call) => lines.push(format!("[tool] {} ({:?})", call.title, call.status)),
            Entry::Thought(_) | Entry::WorkspaceBoundary(_) => {}
        }
    }
    lines
}

fn folder(thread: &crate::protocol::ThreadSummary, projects: &[crate::protocol::Project]) -> String {
    projects.iter().find(|project| Some(&project.id) == thread.project_id.as_ref()).map_or_else(|| thread.cwd.clone(), |project| project.name.clone())
}

fn words(args: &Value) -> Vec<String> {
    args["query"].as_str().unwrap_or_default().to_lowercase().split_whitespace().map(String::from).collect()
}

/// `created 2d ago · updated 5m ago`, so the model can tell how old a session is.
fn stamps(created: i64, updated: i64) -> String {
    let now = now_ms();
    format!("created {} · updated {}", ago(created, now), ago(updated, now))
}

fn ago(time: i64, now: i64) -> String {
    let seconds = (now - time).max(0) / 1000;
    match seconds {
        0..=59 => "just now".into(),
        60..=3599 => format!("{}m ago", seconds / 60),
        3600..=86_399 => format!("{}h ago", seconds / 3600),
        _ => format!("{}d ago", seconds / 86_400),
    }
}

// ---- this session -----------------------------------------------------------------------------------------------

fn model_lines(host: &Host, asking: &str) -> String {
    let models = host.settings().aggregated_models();
    let thread = host.db.thread(asking);
    let lines: Vec<String> = models.iter().filter(|model| !model.id.is_empty()).map(|model| {
        let here = thread.as_ref().is_some_and(|thread| thread.harness == model.harness && thread.model.as_deref() == Some(model.id.as_str()));
        format!("- {}:{} · {} ({}){}", model.harness.key(), model.id, model.name, model.harness.name(), if here { " · current" } else { "" })
    }).collect();
    if lines.is_empty() { "No models are listed yet.".into() } else { lines.join("\n") }
}

/// The model `wanted` names, as `list_models` prints it. A bare id works when only one harness offers it.
fn find_model(models: &[crate::harness::CatalogModel], wanted: &str) -> Result<crate::harness::CatalogModel, String> {
    let wanted = wanted.trim();
    let found: Vec<&crate::harness::CatalogModel> = models.iter().filter(|model| !model.id.is_empty()).filter(|model| match wanted.split_once(':') {
        Some((key, id)) if Harness::registered().any(|harness| harness.key() == key) => model.harness.key() == key && model.id == id,
        _ => model.id == wanted,
    }).collect();
    match found.as_slice() {
        [one] => Ok((*one).clone()),
        [] => Err(format!("No model “{wanted}”. Use one as list_models prints it.")),
        _ => Err(format!("More than one harness offers “{wanted}”; name it as harness:model-id.")),
    }
}

async fn set_model(host: &Arc<Host>, asking: &str, args: &Value) -> Result<String, String> {
    let wanted = args["model"].as_str().map(str::trim).filter(|model| !model.is_empty());
    // Owned: a handoff to another harness carries it into a task that outlives this call.
    let effort = args["effort"].as_str().map(str::trim).filter(|effort| !effort.is_empty()).map(str::to_string);
    if let Some(effort) = &effort {
        check_effort(effort)?;
    }
    let Some(thread) = host.db.thread(asking) else { return Err("m4code doesn't know this session.".into()) };
    let Some(wanted) = wanted else {
        let Some(effort) = &effort else { return Err("Give a model (as list_models prints it), an effort, or both.".into()) };
        set_effort(host, asking, effort).await?;
        return Ok(format!("Effort is now {effort} from the next request."));
    };
    let model = find_model(&host.settings().aggregated_models(), wanted)?;
    if model.harness == thread.harness {
        host.db.set_options(asking, Some(&model.id), effort.as_deref(), None);
        host.publish_row(asking);
        if let Some(session) = host.running_session(asking) {
            session.send(Command::SetOption { category: "model".into(), value: model.id.clone() });
            if let Some(effort) = &effort {
                session.send(Command::SetOption { category: "thought_level".into(), value: effort.clone() });
            }
        }
        return Ok(format!("Switched to {} from the next request. The system prompt may still name the previous model; ignore that.", model.name));
    }
    // Another harness: this session ends and the conversation continues on the new one. The handoff stops the agent,
    // so it waits until the turn that asked for it ends: the answer to this tool call has to reach the agent first.
    let harness = model.harness;
    let id = model.id.clone();
    let asking = asking.to_string();
    let host = host.clone();
    tokio::spawn(async move {
        let status = || host.db.thread(&asking).map(|thread| thread.status);
        if !turn_ends(HANDOFF_PATIENCE, HANDOFF_POLL, status).await {
            return;
        }
        // A session that went away leaves nobody to tell, and no effort to set.
        if super::rpc::handoff(&host, &asking, harness, Some(id)).await.is_ok()
            && let Some(effort) = effort
        {
            let _ = set_effort(&host, &asking, &effort).await;
        }
    });
    Ok(format!("m4code hands this conversation to {} ({}) as soon as this turn ends, so end your turn now: reply in one line and make no more tool calls.", model.name, model.harness.name()))
}

/// Whether the session stopped answering within `patience`, looking every `poll`: a handoff waits here instead of
/// stopping the agent mid-turn. A session that is gone counts as finished.
async fn turn_ends(patience: Duration, poll: Duration, status: impl Fn() -> Option<ThreadStatus>) -> bool {
    let deadline = Instant::now() + patience;
    loop {
        if !matches!(status(), Some(ThreadStatus::Working | ThreadStatus::Starting)) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(poll).await;
    }
}

fn check_effort(effort: &str) -> Result<(), String> {
    if crate::harness::defaults::Effort::ALL.iter().any(|known| known.name() == effort) {
        Ok(())
    } else {
        Err("Choose low, medium, high, xhigh or max effort.".into())
    }
}

async fn set_effort(host: &Arc<Host>, asking: &str, effort: &str) -> Result<(), String> {
    if host.db.thread(asking).is_none() {
        return Err("m4code doesn't know this session.".into());
    }
    host.db.set_options(asking, None, Some(effort), None);
    host.publish_row(asking);
    if let Some(session) = host.running_session(asking) {
        session.send(Command::SetOption { category: "thought_level".into(), value: effort.to_string() });
    }
    Ok(())
}

fn set_title(host: &Arc<Host>, asking: &str, args: &Value) -> Result<String, String> {
    let Some(title) = args["title"].as_str().map(str::trim).filter(|title| !title.is_empty()) else {
        return Err("Give a non-empty title.".into());
    };
    let title: String = title.chars().take(120).collect();
    if !host.db.set_title(asking, &title) {
        return Err("m4code doesn't know this session.".into());
    }
    host.publish_row(asking);
    Ok(format!("This session is now named “{title}”."))
}

async fn start_session(host: &Arc<Host>, asking: &str, args: &Value) -> Result<String, String> {
    let settings = host.settings();
    let projects = host.db.projects();
    let names = projects.iter().map(|project| project.name.as_str()).collect::<Vec<_>>().join(", ");
    let folder = args["folder"].as_str().map(str::trim).filter(|folder| !folder.is_empty())
        .ok_or_else(|| format!("Say which project or folder to open it in (the folder argument). Projects: {names}."))?;
    let path = match projects.iter().find(|project| project.name.eq_ignore_ascii_case(folder)) {
        Some(project) => PathBuf::from(&project.path),
        None => {
            let path = PathBuf::from(folder);
            let path = match (path.is_relative(), host.db.thread(asking)) {
                (true, Some(thread)) => PathBuf::from(&thread.cwd).join(path),
                _ => path,
            };
            dunce::canonicalize(&path).unwrap_or(path)
        }
    };
    if !path.is_dir() {
        return Err(format!("No project or folder “{folder}”. Projects: {names}."));
    }
    if !host.allowed_path(&path) {
        return Err("That folder is outside the folders m4code may use.".into());
    }
    let chosen = match args["model"].as_str().map(str::trim).filter(|model| !model.is_empty()) {
        Some(wanted) => Some(find_model(&settings.aggregated_models(), wanted)?),
        None => None,
    };
    let harness = chosen.as_ref().map_or_else(|| settings.default_model().harness, |model| model.harness);
    if let Some(from) = host.db.thread(asking).map(|thread| thread.harness)
        && let Some(refusal) = crate::harness::capabilities::crossing(&settings, from, harness).refusal()
    {
        return Err(refusal.into());
    }
    let prompt = args["prompt"].as_str().map(str::trim).filter(|prompt| !prompt.is_empty()).map(String::from);
    if let Some(prompt) = &prompt
        && prompt.chars().count() > MAX_PROMPT
    {
        return Err(format!("The first message is too long ({MAX_PROMPT} characters at most). Shorten it, or write the details to a file and point to it."));
    }
    let effort = args["effort"].as_str().map(str::trim).filter(|effort| !effort.is_empty());
    if let Some(effort) = effort {
        check_effort(effort)?;
    }
    let thread = super::rpc::create_thread(host, CreateThread {
        cwd: path.to_string_lossy().into_owned(),
        harness: Some(harness),
        model: chosen.map(|model| model.id),
        effort: effort.map(str::to_string),
        prompt,
        origin: host.db.thread(asking).map(|from| crate::protocol::EntryOrigin::Session { id: from.id, title: from.title }),
        ..Default::default()
    }).await.map_err(|e| e.message)?;
    Ok(format!("Started “{}” (id {}) in {}.", thread.title, thread.id, path.display()))
}

/// Shows the question in the asking session's chat, like a question the agent asks over ACP, and waits for the user.
/// The helper gives up at `deadline`; the question is then withdrawn so it does not linger unanswerable.
async fn ask_user(host: &Arc<Host>, asking: &str, args: &Value, deadline: i64) -> Result<String, String> {
    let shown = question(args)?;
    let id = shown.id().to_string();
    let session = host.running_session(asking).ok_or("This session is not running, so nobody can see a question.")?;
    let (reply, answer) = tokio::sync::oneshot::channel();
    if !session.send(Command::Ask { shown, asker: Asker::Tool(reply) }) {
        return Err("This session stopped before the question could be shown.".into());
    }
    let wait = Duration::from_secs(deadline.saturating_sub(crate::store::now()).max(0) as u64);
    match tokio::time::timeout(wait, answer).await {
        Ok(Ok(answers)) => Ok(match answers.get("answer") {
            Some(Value::Array(chosen)) => chosen.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "),
            Some(Value::String(chosen)) => chosen.clone(),
            _ => return Err("The user answered with nothing selected.".into()),
        }),
        Ok(Err(_)) => Err("The user dismissed the question.".into()),
        Err(_) => {
            session.send(Command::Defer(id));
            Err(bridge::DETACHED_ASK.into())
        }
    }
}

/// `ask_user_async`: show the question and return at once; the answer reaches the session as the user's next message.
fn ask_later(host: &Arc<Host>, asking: &str, args: &Value) -> Result<String, String> {
    let shown = question(args)?;
    let session = host.running_session(asking).ok_or("This session is not running, so nobody can see a question.")?;
    if !session.send(Command::Ask { shown, asker: Asker::Message }) {
        return Err("This session stopped before the question could be shown.".into());
    }
    Ok("The question is showing in m4code. The user's answer will reach you as their next message, quoting the question; don't ask again.".into())
}

/// The `ask_user` arguments as a one-field question whose option values are their labels, so the answer reads back.
fn question(args: &Value) -> Result<PendingRequest, String> {
    let title = args["question"].as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or("Give a non-empty `question`.")?;
    let options: Vec<ElicitationOption> = args["options"]
        .as_array()
        .ok_or("Give at least one option in `options`.")?
        .iter()
        .filter_map(|option| {
            let label = option["label"].as_str().or_else(|| option.as_str())?.trim();
            (!label.is_empty()).then(|| ElicitationOption {
                value: label.to_string(),
                label: label.to_string(),
                description: option["description"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from),
            })
        })
        .collect();
    if options.is_empty() {
        return Err("Give at least one option in `options`.".into());
    }
    let kind = if args["multi_select"].as_bool().unwrap_or(false) { ElicitationKind::MultiChoice } else { ElicitationKind::Choice };
    Ok(PendingRequest::Question {
        id: uuid::Uuid::now_v7().to_string(),
        title: title.to_string(),
        fields: vec![ElicitationField { title: title.to_string(), field: "answer".into(), kind, options, note: None }],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn host() -> (tempfile::TempDir, Arc<Host>) {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::open(dir.path().join("data")).unwrap();
        (dir, host)
    }

    fn thread(id: &str, title: &str, cwd: &str) -> crate::protocol::ThreadSummary {
        crate::protocol::ThreadSummary { id: id.into(), title: title.into(), cwd: cwd.into(), ..Default::default() }
    }

    #[test]
    fn a_request_names_its_session() {
        assert_eq!(requester("code:t1"), "t1");
        assert_eq!(requester("t1"), "t1");
    }

    #[tokio::test]
    async fn sessions_are_listed_and_searched() {
        let (_dirs, host) = host();
        let project = host.db.add_project("/work/alpha", "alpha", true).unwrap();
        let mut listed = thread("t1", "Fix the build", "/work/alpha");
        listed.project_id = Some(project.clone());
        host.db.insert_thread(&listed).unwrap();
        host.db.insert_thread(&thread("t2", "Write the readme", "/work/beta")).unwrap();

        let all = list_sessions(&host, "t1");
        assert!(all.contains("id t1 · Fix the build · alpha · closed"), "{all}");
        assert!(all.contains("· this session"), "{all}");
        assert!(all.contains("id t2 · Write the readme · /work/beta"), "{all}");

        let found = search_sessions(&host, "t2", &json!({"query": "readme"}));
        assert!(found.contains("id t2") && found.contains("this session"), "{found}");
        assert!(!found.contains("id t1"), "{found}");
        assert!(search_sessions(&host, "t2", &json!({"query": "nothing matches this"})).starts_with("Nothing matches."));

        let alpha = search_projects(&host, &json!({"query": "alph"}));
        assert!(alpha.contains("- alpha · /work/alpha"), "{alpha}");
        assert!(search_projects(&host, &json!({"query": "beta"})).starts_with("No project matches."));
    }

    #[tokio::test]
    async fn reading_a_session_shows_the_end_of_its_conversation() {
        let (_dirs, host) = host();
        host.db.insert_thread(&thread("t1", "Fix the build", "/work")).unwrap();
        let entries = [Entry::User("one".into()), Entry::Agent("two".into()), Entry::Agent("three".into())];
        host.db.save_entries("t1", &entries.iter().enumerate().collect::<Vec<_>>(), entries.len());
        let text = read_session(&host, &json!({"id": "t1", "lines": 2})).unwrap();
        assert!(text.contains("agent: three"), "{text}");
        assert!(text.contains("agent: two"), "{text}");
        assert!(!text.contains("user: one"), "the tail is two lines: {text}");
        assert!(read_session(&host, &json!({"id": "nope"})).unwrap_err().contains("No session has that id"));
        assert!(read_session(&host, &json!({})).unwrap_err().contains("Give the id"));
    }

    #[test]
    fn the_models_a_session_can_switch_to_come_as_printable_lines() {
        let (_dirs, host) = host();
        let lines = model_lines(&host, "t1");
        assert!(lines == "No models are listed yet." || lines.starts_with("- "), "{lines}");
        let models = vec![
            crate::harness::CatalogModel { harness: Harness::Claude, id: "opus".into(), name: "Opus".into() },
            crate::harness::CatalogModel { harness: Harness::Codex, id: "opus".into(), name: "Codex Opus".into() },
        ];
        assert_eq!(find_model(&models, "claude:opus").unwrap().harness, Harness::Claude);
        assert!(find_model(&models, "opus").unwrap_err().contains("More than one harness"));
        assert!(find_model(&models, "gpt").unwrap_err().contains("No model"));
    }

    #[tokio::test]
    async fn a_title_renames_the_session_and_a_question_explains_itself() {
        let (_dirs, host) = host();
        host.db.insert_thread(&thread("t1", "New session", "/work")).unwrap();
        set_title(&host, "t1", &json!({"title": "Fix the build"})).unwrap();
        assert_eq!(host.db.thread("t1").unwrap().title, "Fix the build");
        assert!(set_title(&host, "t1", &json!({"title": " "})).unwrap_err().contains("non-empty"));
    }

    #[test]
    fn ask_user_becomes_a_one_field_question() {
        let PendingRequest::Question { title, fields, .. } =
            question(&json!({"question": " Which? ", "options": [{"label": "A", "description": "first"}, " ", "B"], "multi_select": true})).unwrap()
        else { panic!("not a question") };
        assert_eq!(title, "Which?");
        assert_eq!(fields[0].field, "answer");
        assert!(matches!(fields[0].kind, ElicitationKind::MultiChoice));
        assert_eq!(fields[0].options.iter().map(|o| o.value.as_str()).collect::<Vec<_>>(), ["A", "B"]);
        assert_eq!(fields[0].options[0].description.as_deref(), Some("first"));
        assert!(question(&json!({"question": "q", "options": []})).is_err());
        assert!(question(&json!({"question": "", "options": ["A"]})).is_err());
    }

    #[tokio::test]
    async fn a_model_of_the_same_harness_is_switched_on_the_row() {
        let (_dirs, host) = host();
        host.db.insert_thread(&thread("t1", "t", "/work")).unwrap();
        let reply = set_model(&host, "t1", &json!({"harness": "claude", "model": "claude:opus"})).await.unwrap();
        assert!(reply.contains("Switched to"), "{reply}");
        assert_eq!(host.db.thread("t1").unwrap().model.as_deref(), Some("opus"));
        assert!(set_model(&host, "t1", &json!({})).await.unwrap_err().contains("Give a model"));
        assert!(set_model(&host, "t1", &json!({"effort": "enormous"})).await.unwrap_err().contains("low, medium"));
    }

    #[tokio::test]
    async fn starting_a_session_needs_a_folder_m4code_may_use() {
        let (dirs, host) = host();
        let error = start_session(&host, "t1", &json!({})).await.unwrap_err();
        assert!(error.contains("Say which project or folder"), "{error}");
        let error = start_session(&host, "t1", &json!({"folder": "/nowhere/at/all"})).await.unwrap_err();
        assert!(error.contains("No project or folder"), "{error}");
        // A folder of the test's own is outside the user's home and the projects: refused before any agent starts.
        // On Windows `%TEMP%` sits inside `%USERPROFILE%`, so skip when the tempdir is already under home.
        let outside = dirs.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let under_home = directories::BaseDirs::new().is_some_and(|base| outside.starts_with(base.home_dir()));
        if !under_home {
            let error = start_session(&host, "t1", &json!({"folder": outside.to_string_lossy()})).await.unwrap_err();
            assert!(error.contains("outside the folders"), "{error}");
        }
    }

    #[test]
    fn an_old_session_says_how_long_ago_it_moved() {
        let now = 1_700_000_000_000;
        assert_eq!(ago(now - 1_000, now), "just now");
        assert_eq!(ago(now - 90_000, now), "1m ago");
        assert_eq!(ago(now - 7_200_000, now), "2h ago");
        assert_eq!(ago(now - 172_800_000, now), "2d ago");
    }

    #[tokio::test]
    async fn a_handoff_waits_until_the_turn_that_asked_for_it_ends() {
        // The session is still answering when it asks, and finishes some polls later.
        let states = [ThreadStatus::Working, ThreadStatus::Working, ThreadStatus::Idle];
        let seen = std::cell::Cell::new(0);
        let status = || {
            let at = seen.get();
            seen.set(at + 1);
            Some(states[at.min(states.len() - 1)])
        };
        assert!(turn_ends(Duration::from_secs(30), Duration::from_millis(1), status).await);
        assert_eq!(seen.get(), 3, "it looked again until the turn ended");

        // Starting is mid-turn too, and a session that is gone has nothing left to hand over.
        let starting = std::cell::Cell::new(0);
        let status = || {
            let at = starting.get();
            starting.set(at + 1);
            (at == 0).then_some(ThreadStatus::Starting)
        };
        assert!(turn_ends(Duration::from_secs(30), Duration::from_millis(1), status).await);
        assert_eq!(starting.get(), 2);
        assert!(turn_ends(Duration::from_secs(30), Duration::from_millis(1), || None).await);

        // A turn that never ends gives up rather than handing over hours later.
        assert!(!turn_ends(Duration::from_millis(20), Duration::from_millis(1), || Some(ThreadStatus::Working)).await);
    }
}
