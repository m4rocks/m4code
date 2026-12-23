//! `github.*`: the GitHub pane's repository, lists, detail, changes and checkout. Everything here goes through the
//! user's own `gh` (see `crate::github::cli`), so m4code stores no GitHub credentials; the parsing lives in
//! `crate::github::model` and this module only turns those answers into the wire types of `protocol::github`.
//!
//! A `gh` failure carries the reason a client needs to draw the right screen: `Unsupported` when `gh` is not
//! installed, `Unauthorized` when it is not signed in, `NotFound` when the folder is not a GitHub repository.

use std::path::Path;
use std::sync::Arc;

use serde::Deserialize;
use serde_json::{Value, json};

use super::{blocking, folder, parse};
use crate::github::change;
use crate::github::cli::{self, Gh, RepoRef};
use crate::github::model;
use crate::host::Host;
use crate::protocol::github::*;
use crate::protocol::{ErrorCode, RpcError};

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "github.repo" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                repo: Option<String>,
            }
            let P { cwd, repo } = parse(params)?;
            let cwd = folder(host, &cwd)?;
            let repo = blocking(move || repo_in(&cwd, repo.as_deref())).await?;
            Ok(serde_json::to_value(repo)?)
        }
        "github.items" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P {
                cwd: String,
                repo: Option<String>,
                kind: String,
                state: String,
                search: Option<String>,
                author: Option<String>,
                label: Option<String>,
                assignee: Option<String>,
                milestone: Option<String>,
                after: Option<String>,
            }
            let P { cwd, repo, kind, state, search, author, label, assignee, milestone, after } = parse(params)?;
            let filters = Filters { kind: kind_of(&kind)?, state: state_of(&state)?, search, author, label, assignee, milestone };
            let cwd = folder(host, &cwd)?;
            let page = blocking(move || items_in(&cwd, repo.as_deref(), &filters, after)).await?;
            Ok(serde_json::to_value(page)?)
        }
        "github.detail" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                repo: Option<String>,
                number: u32,
                after: Option<String>,
            }
            let P { cwd, repo, number, after } = parse(params)?;
            let cwd = folder(host, &cwd)?;
            let detail = blocking(move || detail_in(&cwd, repo.as_deref(), number, after.as_deref())).await?;
            Ok(serde_json::to_value(detail)?)
        }
        "github.choices" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                repo: Option<String>,
            }
            let P { cwd, repo } = parse(params)?;
            let cwd = folder(host, &cwd)?;
            let choices = blocking(move || choices_in(&cwd, repo.as_deref())).await?;
            Ok(serde_json::to_value(choices)?)
        }
        "github.change" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                repo: Option<String>,
                number: u32,
                change: GithubChange,
            }
            let P { cwd, repo, number, change } = parse(params)?;
            wanted(&change)?;
            let cwd = folder(host, &cwd)?;
            blocking(move || {
                let (gh, repo) = connect_requested(&cwd, repo.as_deref())?;
                change::apply(&gh, &repo, number, &change).map_err(failure)
            })
            .await?;
            Ok(Value::Null)
        }
        "github.createIssue" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                repo: Option<String>,
                title: String,
                body: String,
            }
            let P { cwd, repo, title, body } = parse(params)?;
            needs_text(&title, "An issue needs a title.")?;
            let cwd = folder(host, &cwd)?;
            let number = blocking(move || {
                let (gh, repo) = connect_requested(&cwd, repo.as_deref())?;
                let path = format!("repos/{}/issues", repo.full());
                let made = gh.rest("POST", &path, Some(json!({ "title": title.trim(), "body": body }))).map_err(failure)?;
                made["number"].as_u64().ok_or_else(|| RpcError::new(ErrorCode::Failed, "GitHub did not say which issue it opened."))
            })
            .await?;
            Ok(json!(number))
        }
        "github.checkout" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                number: u32,
            }
            let P { cwd, number } = parse(params)?;
            let cwd = folder(host, &cwd)?;
            let branch = blocking(move || checkout_in(&cwd, number)).await?;
            Ok(Value::String(branch))
        }
        other => Err(super::unsupported(other)),
    }
}

// ------------------------------------------------------------------------------------------------------------- the calls

/// `github.repo`: which repository this folder is, what the viewer may do in it, and the branch checked out.
fn repo_in(cwd: &Path, requested: Option<&str>) -> Result<GithubRepo, RpcError> {
    let (gh, repo) = connect_requested(cwd, requested)?;
    let data = gh.graphql(cli::REPO_QUERY, json!({ "owner": repo.owner.clone(), "name": repo.name.clone() })).map_err(failure)?;
    let info = model::parse_repo(&data)
        .ok_or_else(|| RpcError::new(ErrorCode::NotFound, format!("GitHub has no repository {}.", repo.full())))?;
    let branch = if requested.is_none() {
        crate::git::detect(cwd).and_then(|info| info.branch_at(cwd).map(str::to_string))
    } else {
        None
    };
    Ok(GithubRepo { repo, info, branch })
}

/// `github.items`: one page of issues or pull requests, with the open and closed counts of the same search.
fn items_in(cwd: &Path, requested: Option<&str>, filters: &Filters, after: Option<String>) -> Result<GithubPage, RpcError> {
    let (gh, repo) = connect_requested(cwd, requested)?;
    let q = search_text(filters);
    let full = repo.full();
    let page = |state: &str| {
        let q = model::set_state(&q, state);
        model::scoped(&full, filters.kind, &q)
    };
    let data = gh
        .graphql(
            cli::LIST_QUERY,
            json!({ "q": model::scoped(&full, filters.kind, &q), "qa": page("open"), "qb": page("closed"), "after": after }),
        )
        .map_err(failure)?;
    Ok(model::parse_page(&data))
}

/// `github.detail`: one item with its conversation, and for a pull request its checks and changed files. `after`
/// is the timeline cursor of a previous page, so a conversation past the first 100 items can be read on.
fn detail_in(cwd: &Path, requested: Option<&str>, number: u32, after: Option<&str>) -> Result<GithubDetail, RpcError> {
    let (gh, repo) = connect_requested(cwd, requested)?;
    let data = gh
        .graphql(cli::detail_query_text(), json!({ "owner": repo.owner.clone(), "name": repo.name.clone(), "number": number, "after": after }))
        .map_err(failure)?;
    let mut detail = model::parse_detail(&data)
        .ok_or_else(|| RpcError::new(ErrorCode::NotFound, format!("GitHub has no issue or pull request #{number}.")))?;
    // GraphQL does not carry patches, so the files of a pull request come from REST. A failed file page must not
    // blank the conversation that already arrived: the Files tab says GitHub did not hand them over. Later
    // timeline pages carry no files; the first page's are the ones the client keeps.
    if detail.pr.is_some() && after.is_none() {
        match cli::pull_files(&gh, &repo, number, 3) {
            Ok(files) => detail.files = model::parse_files(&files),
            Err(error) => tracing::warn!(number, %error, "could not read a pull request's files"),
        }
    }
    Ok(detail)
}

/// `github.choices`: the labels, people and open milestones the repository has.
fn choices_in(cwd: &Path, requested: Option<&str>) -> Result<GithubChoices, RpcError> {
    let (gh, repo) = connect_requested(cwd, requested)?;
    let data = gh.graphql(cli::CHOICES_QUERY, json!({ "owner": repo.owner, "name": repo.name })).map_err(failure)?;
    Ok(model::parse_choices(&data))
}

/// Refuse a change with nothing in it before GitHub has to.
fn wanted(change: &GithubChange) -> Result<(), RpcError> {
    match change {
        GithubChange::Comment { body }
        | GithubChange::EditComment { body, .. }
        | GithubChange::LineComment { body, .. }
        | GithubChange::Reply { body, .. } => needs_text(body, "A comment needs some text."),
        GithubChange::Review { verdict: GithubVerdict::RequestChanges, body, .. } => needs_text(body, "Say what should change first."),
        GithubChange::Rename { title } => needs_text(title, "A title needs some text."),
        _ => Ok(()),
    }
}

fn needs_text(text: &str, otherwise: &str) -> Result<(), RpcError> {
    if text.trim().is_empty() { Err(RpcError::new(ErrorCode::BadRequest, otherwise)) } else { Ok(()) }
}

/// `github.checkout`: `gh pr checkout`, then the branch the folder was left on.
fn checkout_in(cwd: &Path, number: u32) -> Result<String, RpcError> {
    let (gh, _) = connect(cwd)?;
    gh.checkout(number).map_err(failure)?;
    Ok(crate::git::detect(cwd).and_then(|info| info.branch_at(cwd).map(str::to_string)).unwrap_or_default())
}

// --------------------------------------------------------------------------------------------------------- the filters

/// What the list column asks GitHub for.
struct Filters {
    kind: GithubKind,
    state: String,
    /// Anything typed into the search box that is not one of the four qualifiers.
    search: Option<String>,
    author: Option<String>,
    label: Option<String>,
    assignee: Option<String>,
    milestone: Option<String>,
}

/// The search the filters add up to, before the repository and kind are scoped onto it.
fn search_text(filters: &Filters) -> String {
    let mut q = format!("is:{}", filters.state);
    for (key, value) in [("author", &filters.author), ("label", &filters.label), ("assignee", &filters.assignee), ("milestone", &filters.milestone)] {
        if let Some(value) = value.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
            q.push_str(&format!(" {key}:{}", model::quote(value)));
        }
    }
    if let Some(extra) = filters.search.as_deref().map(str::trim).filter(|extra| !extra.is_empty()) {
        q.push(' ');
        q.push_str(extra);
    }
    q
}

fn kind_of(kind: &str) -> Result<GithubKind, RpcError> {
    match kind {
        "issues" => Ok(GithubKind::Issues),
        "pulls" => Ok(GithubKind::Pulls),
        other => Err(RpcError::new(ErrorCode::BadRequest, format!("Kind must be issues or pulls, not {other}."))),
    }
}

fn state_of(state: &str) -> Result<String, RpcError> {
    match state {
        "open" | "closed" | "merged" => Ok(state.to_string()),
        other => Err(RpcError::new(ErrorCode::BadRequest, format!("State must be open, closed or merged, not {other}."))),
    }
}

// ----------------------------------------------------------------------------------------------------------- mapping

fn gh_in(cwd: &Path) -> Result<Gh, RpcError> {
    let exe = cli::locate().ok_or_else(|| RpcError::new(ErrorCode::Unsupported, "GitHub needs the `gh` command, which is not installed."))?;
    Ok(Gh::new(exe, cwd.to_path_buf()))
}

/// A `gh` bound to the folder, and the repository that folder belongs to.
fn connect(cwd: &Path) -> Result<(Gh, RepoRef), RpcError> {
    let mut gh = gh_in(cwd)?;
    let repo = gh.repo().map_err(failure)?;
    // Enterprise hosts answer on their own API; every later call has to be told which one it is.
    gh.host = repo.host.clone();
    Ok((gh, repo))
}

fn connect_requested(cwd: &Path, requested: Option<&str>) -> Result<(Gh, RepoRef), RpcError> {
    let Some(full) = requested else { return connect(cwd) };
    let valid = full.split_once('/').is_some_and(|(owner, name)| {
        !owner.is_empty() && !name.is_empty() && owner.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            && name.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
    });
    if !valid { return Err(RpcError::new(ErrorCode::BadRequest, "Invalid GitHub repository.")); }
    Ok((gh_in(cwd)?, RepoRef::on_github(full).expect("validated repository")))
}

/// `gh`'s failure, with the code that tells a client which screen to draw.
fn failure(error: cli::Error) -> RpcError {
    let code = match error.kind {
        cli::ErrKind::NoCli => ErrorCode::Unsupported,
        cli::ErrKind::SignedOut => ErrorCode::Unauthorized,
        cli::ErrKind::NotGithub => ErrorCode::NotFound,
        cli::ErrKind::Other => ErrorCode::Failed,
    };
    RpcError::new(code, error.msg)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The `search` half of a `LIST_QUERY` answer, as GitHub sends it.
    fn list_fixture() -> Value {
        json!({
            "open": { "issueCount": 2 }, "closed": { "issueCount": 5 },
            "search": {
                "issueCount": 2,
                "pageInfo": { "hasNextPage": true, "endCursor": "cursor-2" },
                "nodes": [
                    {
                        "__typename": "Issue", "id": "I_1", "number": 7, "title": "Crash on open", "state": "CLOSED",
                        "stateReason": "NOT_PLANNED", "url": "https://github.com/o/r/issues/7",
                        "createdAt": "2026-01-01T10:00:00Z", "updatedAt": "2026-01-02T10:00:00Z", "author": { "login": "ana" },
                        "comments": { "totalCount": 3 },
                        "labels": { "nodes": [{ "id": "L_1", "name": "bug", "color": "d73a4a" }] },
                        "assignees": { "nodes": [{ "id": "U_1", "login": "mario" }] },
                        "milestone": { "id": "M_1", "title": "1.0" }
                    },
                    {
                        "__typename": "PullRequest", "id": "P_1", "number": 482, "title": "Breadcrumbs", "state": "OPEN",
                        "isDraft": true, "merged": false, "url": "https://github.com/o/r/pull/482",
                        "createdAt": "2026-01-01T10:00:00Z", "updatedAt": "2026-01-03T10:00:00Z", "author": { "login": "ana" },
                        "comments": { "totalCount": 0 }, "reviewDecision": "APPROVED",
                        "labels": { "nodes": [] }, "assignees": { "nodes": [] }, "milestone": null,
                        "headRefName": "feature/breadcrumb", "baseRefName": "main",
                        "commits": { "nodes": [{ "commit": { "statusCheckRollup": { "state": "SUCCESS" } } }] }
                    },
                    null,
                    { "__typename": "Repository" }
                ]
            }
        })
    }

    #[test]
    fn list_rows_carry_everything_the_column_draws() {
        let page = model::parse_page(&list_fixture());
        assert_eq!((page.total, page.open, page.closed, page.next.as_deref()), (2, 2, 5, Some("cursor-2")));
        assert_eq!(page.items.len(), 2, "nulls and other node kinds are skipped");

        let issue = &page.items[0];
        assert_eq!(issue.kind, GithubKind::Issues);
        assert_eq!(issue.state, GithubState::Closed);
        assert!(issue.not_planned, "not_planned drives the CircleSlash icon");
        assert!(!issue.draft);
        assert_eq!(issue.author, "ana");
        assert_eq!(issue.comments, 3);
        assert_eq!(issue.labels[0].color, "#d73a4a");
        assert_eq!(issue.assignees[0].login, "mario");
        assert_eq!(issue.milestone.as_ref().map(|m| m.title.as_str()), Some("1.0"));
        assert_eq!(issue.created, 1767261600);

        let pull = &page.items[1];
        assert_eq!(pull.kind, GithubKind::Pulls);
        assert_eq!(pull.state, GithubState::Open);
        assert!(pull.draft);
        assert_eq!((pull.review.as_deref(), pull.checks.as_deref()), (Some("APPROVED"), Some("SUCCESS")));
        assert_eq!((pull.head.as_str(), pull.base.as_str()), ("feature/breadcrumb", "main"));
        assert!(pull.milestone.is_none());
    }

    #[test]
    fn the_filters_become_one_scoped_search() {
        let filters = Filters {
            kind: GithubKind::Pulls,
            state: "open".into(),
            search: Some("  crash in editor ".into()),
            author: Some("@me".into()),
            label: Some("good first issue".into()),
            assignee: None,
            milestone: None,
        };
        assert_eq!(search_text(&filters), "is:open author:@me label:\"good first issue\" crash in editor");
        assert_eq!(
            model::scoped("m4rocks/demo", filters.kind, &search_text(&filters)),
            "repo:m4rocks/demo is:pr is:open author:@me label:\"good first issue\" crash in editor sort:created-desc"
        );
    }

    #[test]
    fn a_change_with_nothing_in_it_is_refused() {
        let review = |verdict, body: &str| GithubChange::Review { verdict, body: body.into(), head: "abc".into() };
        assert_eq!(wanted(&GithubChange::Comment { body: " \n".into() }).unwrap_err().code, ErrorCode::BadRequest);
        assert_eq!(wanted(&GithubChange::Rename { title: "".into() }).unwrap_err().code, ErrorCode::BadRequest);
        assert_eq!(wanted(&review(GithubVerdict::RequestChanges, "")).unwrap_err().code, ErrorCode::BadRequest);
        assert!(wanted(&review(GithubVerdict::Approve, "")).is_ok(), "an approval needs no words");
        assert!(wanted(&review(GithubVerdict::RequestChanges, "no")).is_ok());
    }

    #[test]
    fn a_bad_kind_or_state_is_a_bad_request() {
        assert_eq!(kind_of("issues").unwrap(), GithubKind::Issues);
        assert_eq!(kind_of("pulls").unwrap(), GithubKind::Pulls);
        assert_eq!(kind_of("reviews").unwrap_err().code, ErrorCode::BadRequest);
        assert_eq!(state_of("open").unwrap(), "open");
        assert_eq!(state_of("draft").unwrap_err().code, ErrorCode::BadRequest);
    }
}
