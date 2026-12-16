//! Observe successful tool calls and completed agent messages.
use std::path::Path;

use serde_json::Value;

use crate::harness::thread::{Entry, ToolCall, ToolContent, ToolStatus};
use crate::host::Host;
use crate::mcp::{Feature, is_repo_name};
use crate::protocol::github::AttachedGithub;

pub(crate) fn observe(host: &Host, id: &str, cwd: &Path, entry: Option<&Entry>) {
    let Some(Entry::Tool(call)) = entry else { return };
    if call.status != ToolStatus::Done || call.details.exit_code.is_some_and(|code| code != 0) {
        return;
    }
    let Some(mut item) = target(call) else { return };
    if host.settings().m4code_tools_off.contains(&Feature::Github) {
        return;
    }
    // Never collapse a fork into its upstream. With multiple remotes gh may select a different default.
    if let Some(slug) = &item.repo {
        if local_slug(cwd).is_some_and(|local| local.eq_ignore_ascii_case(slug)) {
            item.repo = None;
        }
    } else if let Some(dir) = &call.details.workdir {
        let dir = cwd.join(dir);
        if crate::platform::path_key(&dir) != crate::platform::path_key(cwd) {
            let Some(slug) = local_slug(&dir) else { return };
            if local_slug(cwd).is_none_or(|local| !local.eq_ignore_ascii_case(&slug)) {
                item.repo = Some(slug);
            }
        }
    }
    host.attach_github(id, &item);
}

pub(crate) fn mentions(host: &Host, id: &str, cwd: &Path, text: &str) {
    if !(text.contains("github.com/") || text.contains('#'))
        || host.settings().m4code_tools_off.contains(&Feature::Github)
    {
        return;
    }
    let local = local_slug(cwd);
    // A Markdown link's destination identifies the repository, even if its label says "PR #123".
    let parts = text.split('[').map(|part| match part.split_once("](") {
        Some((_, url)) if url.starts_with("https://github.com/") => url,
        _ => part,
    });
    let mut previous = "";
    let mut before = "";
    for token in parts.flat_map(|part| part.split(|c: char| c.is_whitespace() || "[]<>()`,;*".contains(c))).filter(|s| !s.is_empty()) {
        let word = token.trim_end_matches(['.', ':', '!', '?']);
        let mut target = github_url(word);
        if word.starts_with('#') {
            let pull = previous.eq_ignore_ascii_case("pr")
                || (before.eq_ignore_ascii_case("pull") && previous.eq_ignore_ascii_case("request"));
            if pull || previous.eq_ignore_ascii_case("issue") {
                target = item(None, pull, word);
            }
        }
        if let Some(mut item) = target {
            if local.as_ref().zip(item.repo.as_ref()).is_some_and(|(a, b)| a.eq_ignore_ascii_case(b)) {
                item.repo = None;
            }
            host.attach_github(id, &item);
        }
        before = previous;
        previous = word;
    }
}

fn local_slug(cwd: &Path) -> Option<String> {
    let repo = git2::Repository::discover(cwd).ok()?;
    let remotes = repo.remotes().ok()?;
    if remotes.len() != 1 {
        return None;
    }
    let remote = repo.find_remote(remotes.get(0).ok()??).ok()?;
    let url = remote.url().ok()?.trim_end_matches('/').trim_end_matches(".git");
    ["https://github.com/", "git@github.com:", "ssh://git@github.com/"].iter()
        .find_map(|prefix| url.strip_prefix(prefix)).filter(|slug| is_repo_name(slug)).map(str::to_owned)
}

fn item(repo: Option<&str>, pull: bool, number: &str) -> Option<AttachedGithub> {
    let number = number.strip_prefix('#').unwrap_or(number).parse::<u32>().ok()?;
    if number == 0 || repo.is_some_and(|s| !is_repo_name(s)) {
        return None;
    }
    Some(AttachedGithub { repo: repo.map(str::to_owned), pull, number, title: None, state: None })
}

fn github_url(text: &str) -> Option<AttachedGithub> {
    let path = text.strip_prefix("https://github.com/")?;
    let mut parts = path.split(['/', '?', '#']);
    let repo = format!("{}/{}", parts.next()?, parts.next()?);
    let pull = match parts.next()? {
        "pull" => true,
        "issues" => false,
        _ => return None,
    };
    item(Some(&repo), pull, parts.next()?)
}

fn target(call: &ToolCall) -> Option<AttachedGithub> {
    if call.details.server.is_some() || call.kind == "fetch" {
        github_tool(call)
    } else {
        command_target(call)
    }
}

fn github_tool(call: &ToolCall) -> Option<AttachedGithub> {
    let details = &call.details;
    let request: Value = serde_json::from_str(details.request.as_deref()?).ok()?;
    let args = request.get("arguments").unwrap_or(&request);
    if call.kind == "fetch" && details.server.is_none() {
        return github_url(args["url"].as_str()?);
    }
    let name = request["tool"].as_str().unwrap_or(&call.title);
    let name = name.rsplit_once("__").map_or(name, |(_, tool)| tool);
    let name = name.rsplit_once(": ").map_or(name, |(_, tool)| tool);
    let server = details.server.as_deref()?;
    if !(server.eq_ignore_ascii_case("github") || server == "codex_apps" && name.starts_with("github_")) {
        return None;
    }
    let name = name.strip_prefix("github_").unwrap_or(name);
    let pull = match name {
        "create_pull_request" | "get_pull_request" | "pull_request_read" | "get_pr_info" | "fetch_pr"
        | "fetch_pr_patch" | "fetch_pr_comments" | "list_pr_changed_filenames" | "update_pull_request"
        | "merge_pull_request" | "pull_request_review_write" | "add_review_to_pr" | "add_comment_to_pr" | "list_pull_request_reviews" => true,
        "add_comment_to_issue" if args["pr_number"].is_number() => true,
        "create_issue" | "get_issue" | "issue_read" | "issue_write" | "fetch_issue" | "fetch_issue_comments"
        | "update_issue" | "add_comment_to_issue" | "add_issue_comment" => false,
        _ => return None,
    };
    let response = details.response.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok());
    if response.as_ref().is_some_and(|r| r["isError"] == true || r["is_error"] == true) {
        return None;
    }
    let repo = args["repository_full_name"].as_str().or_else(|| args["repo_full_name"].as_str()).map(str::to_owned)
        .or_else(|| Some(format!("{}/{}", args["owner"].as_str()?, args["repo"].as_str()?)))?;
    for key in ["pullNumber", "pull_number", "pr_number", "issue_number", "issueNumber", "number"] {
        if let Some(n) = args.get(key) {
            return item(Some(&repo), pull, n.as_str().unwrap_or(&n.to_string()));
        }
    }
    if name.starts_with("create_") || name == "issue_write" {
        return created(response.as_ref()?, &repo, pull);
    }
    None
}

fn command_target(call: &ToolCall) -> Option<AttachedGithub> {
    let details = &call.details;
    let command = details.command.as_deref()?;
    // The exit status of a script or pipeline does not establish that gh succeeded.
    let command = command.trim();
    if !(command.starts_with("gh ") || command.starts_with("gh.exe "))
        || command.contains([';', '|', '&', '\n', '\r', '`']) {
        return None;
    }
    let tokens = shell_words::split(command).ok()?;
    let mut words = tokens.iter().skip(1).map(String::as_str);
    let mut repo = None;
    let mut args = Vec::with_capacity(3);
    while let Some(word) = words.next() {
        match word {
            "-R" | "--repo" => repo = Some(words.next()?),
            "--json" | "--jq" | "-q" | "--template" | "-t" | "--body" | "-b" | "--body-file" | "-F"
            | "--title" | "--base" | "-B" | "--head" | "-H" | "--limit" | "-L" => { words.next()?; }
            _ if word.starts_with("--repo=") => repo = word.strip_prefix("--repo="),
            _ if word.starts_with('-') => {}
            _ => args.push(word),
        }
    }
    if let ["api", path] = args.as_slice() {
        let path = path.trim_start_matches('/').strip_prefix("repos/")?;
        let mut parts = path.split('/');
        let slug = format!("{}/{}", parts.next()?, parts.next()?);
        let pull = match parts.next()? {
            "pulls" => true,
            "issues" => false,
            _ => return None,
        };
        let number = parts.next()?.split('?').next()?;
        return if parts.next().is_none() { item(Some(&slug), pull, number) } else { None };
    }
    let pull = match *args.first()? {
        "pr" => true,
        "issue" => false,
        _ => return None,
    };
    match *args.get(1)? {
        "view" if pull && args.len() == 2 => {
            let output = details.stdout.as_deref().or(details.output.as_deref())?;
            let result: Value = serde_json::from_str(output).ok()?;
            if let Some(url) = result["url"].as_str() {
                return github_url(url).filter(|a| a.pull);
            }
            item(repo, true, &result["number"].as_u64()?.to_string())
        }
        "create" => {
            // gh prints the created URL on its own line. Never mine a body, comment or list for links.
            let output = details.stdout.as_deref().or(details.output.as_deref()).or_else(|| {
                call.content.iter().find_map(|part| match part { ToolContent::Text(t) => Some(t.as_str()), _ => None })
            })?;
            let result = github_url(output.trim().lines().next()?)?;
            (result.pull == pull).then_some(result)
        }
        "view" | "comment" | "edit" | "close" | "reopen" | "merge" | "review" | "checkout" | "checks"
        | "diff" | "ready" | "lock" | "unlock" | "pin" | "unpin" | "develop" => {
            let number = args.get(2)?;
            github_url(number).filter(|a| a.pull == pull).or_else(|| item(repo, pull, number))
        }
        _ => None,
    }
}

// GitHub tools return either a typed object or an MCP text block containing that object's JSON.
fn created(response: &Value, repo: &str, pull: bool) -> Option<AttachedGithub> {
    let result = response.get("structuredContent").unwrap_or(response);
    let text = result.pointer("/content/0/text").and_then(Value::as_str).or_else(|| result.as_str());
    let parsed = text.and_then(|s| serde_json::from_str::<Value>(s).ok());
    let result = parsed.as_ref().unwrap_or(result);
    if let Some(number) = result["number"].as_u64() {
        return item(Some(repo), pull, &number.to_string());
    }
    let url = result["html_url"].as_str().or_else(|| result["url"].as_str()).or(text)?;
    github_url(url).filter(|a| a.pull == pull && a.repo.as_deref().is_some_and(|s| s.eq_ignore_ascii_case(repo)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::thread::ToolDetails;
    use serde_json::json;

    fn command(cmd: &str, output: &str) -> Option<AttachedGithub> {
        target(&ToolCall {
            details: Box::new(ToolDetails { command: Some(cmd.into()), output: Some(output.into()), ..Default::default() }),
            ..Default::default()
        })
    }

    #[test]
    fn follows_the_explicit_target_and_not_the_comment_or_a_search_result() {
        for cmd in [
            "gh pr view --json title 12 -R org/repo",
            "gh -R org/repo pr comment 12 --body 'see #13 or use -R other/repo'",
            "gh pr diff https://github.com/org/repo/pull/12/files",
            "gh api repos/org/repo/pulls/12",
        ] {
            assert!(command(cmd, "").unwrap().matches(Some("org/repo"), true, 12), "{cmd}");
        }
        let url = "https://github.com/org/repo/issues/42";
        for cmd in [
            "gh issue list", "gh search issues test", "gh api repos/org/repo/issues/42/comments",
            "echo gh issue view 42", "gh issue view 42 || true", "gh issue view 42; echo ok",
            "gh issue view 0", "gh issue view 42 -R bad/owner/repo", "gh issue create --web",
        ] {
            assert!(command(cmd, if cmd.ends_with("--web") { "" } else { url }).is_none(), "{cmd}");
        }
        assert!(command("gh issue create --title bug", url).unwrap().matches(Some("org/repo"), false, 42));
        assert!(command("gh pr view --json number", r#"{"number":37}"#).unwrap().matches(None, true, 37));
    }

    #[test]
    fn only_direct_github_calls_supply_targets() {
        let mut call = ToolCall {
            title: "mcp__github__pull_request_read".into(),
            details: Box::new(ToolDetails {
                server: Some("github".into()),
                request: Some(json!({"owner":"o","repo":"r","pullNumber":7}).to_string()),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(target(&call).unwrap().matches(Some("o/r"), true, 7));
        call.details.response = Some(json!({"isError":true}).to_string());
        assert!(target(&call).is_none());
        call.details.response = None;
        call.title = "search_pull_requests".into();
        assert!(target(&call).is_none());
        call.kind = "fetch".into();
        call.details.server = None;
        call.details.request = Some(json!({"url":"https://github.com/o/r/issues/3#issuecomment-99"}).to_string());
        assert!(target(&call).unwrap().matches(Some("o/r"), false, 3));
    }
}
