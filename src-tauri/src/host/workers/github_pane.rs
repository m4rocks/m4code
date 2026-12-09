//! `github.*`: the GitHub pane's repository, lists, detail, comments and checkout. Everything here goes through the
//! user's own `gh` (see `crate::github::cli`), so m4code stores no GitHub credentials; the parsing lives in
//! `crate::github::model` and this module only turns those answers into the wire types of `protocol::github`.
//!
//! A `gh` failure carries the reason a client needs to draw the right screen: `Unsupported` when `gh` is not
//! installed, `Unauthorized` when it is not signed in, `NotFound` when the folder is not a GitHub repository.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::github::cli::{self, Gh, RepoRef};
use crate::github::model::{self, DiffKind, Kind, State};
use crate::host::Host;
use crate::protocol::github::*;
use crate::protocol::{ErrorCode, RpcError};

pub async fn call(host: &Arc<Host>, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "github.repo" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
            }
            let P { cwd } = parse(params)?;
            let cwd = folder(host, &cwd)?;
            let repo = blocking(move || repo_in(&cwd)).await?;
            Ok(serde_json::to_value(repo)?)
        }
        "github.items" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct P {
                cwd: String,
                kind: String,
                state: String,
                search: Option<String>,
                author: Option<String>,
                label: Option<String>,
                assignee: Option<String>,
                milestone: Option<String>,
            }
            let P { cwd, kind, state, search, author, label, assignee, milestone } = parse(params)?;
            let filters = Filters { kind: kind_of(&kind)?, state: state_of(&state)?, search, author, label, assignee, milestone };
            let cwd = folder(host, &cwd)?;
            let page = blocking(move || items_in(&cwd, &filters)).await?;
            Ok(serde_json::to_value(page)?)
        }
        "github.detail" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                number: u32,
            }
            let P { cwd, number } = parse(params)?;
            let cwd = folder(host, &cwd)?;
            let detail = blocking(move || detail_in(&cwd, number)).await?;
            Ok(serde_json::to_value(detail)?)
        }
        "github.comment" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                number: u32,
                body: String,
            }
            let P { cwd, number, body } = parse(params)?;
            if body.trim().is_empty() {
                return Err(RpcError::new(ErrorCode::BadRequest, "A comment needs some text."));
            }
            let cwd = folder(host, &cwd)?;
            blocking(move || comment_in(&cwd, number, &body)).await?;
            Ok(Value::Null)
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
        // The list the pane showed before `github.items`: the older client still asks for it.
        "github.list" => {
            #[derive(Deserialize)]
            struct P {
                cwd: String,
                kind: String,
                state: Option<String>,
            }
            let P { cwd, kind, state } = parse(params)?;
            let filters = Filters {
                kind: kind_of(&kind)?,
                state: state_of(state.as_deref().unwrap_or("open"))?,
                search: None,
                author: None,
                label: None,
                assignee: None,
                milestone: None,
            };
            let cwd = folder(host, &cwd)?;
            let rows = blocking(move || Ok(legacy_rows(&items_in(&cwd, &filters)?))).await?;
            Ok(serde_json::to_value(rows)?)
        }
        other => Err(super::unsupported(other)),
    }
}

// ------------------------------------------------------------------------------------------------------- the four calls

/// `github.repo`: which repository this folder is, what the viewer may do in it, and the branch checked out.
fn repo_in(cwd: &Path) -> Result<GithubRepo, RpcError> {
    let (gh, repo) = connect(cwd)?;
    let data = gh.graphql(cli::REPO_QUERY, json!({ "owner": repo.owner.clone(), "name": repo.name.clone() })).map_err(failure)?;
    let info = model::parse_repo(&data)
        .ok_or_else(|| RpcError::new(ErrorCode::NotFound, format!("GitHub has no repository {}.", repo.full())))?;
    let branch = crate::git::detect(cwd).and_then(|info| info.branch_at(cwd).map(str::to_string));
    Ok(GithubRepo { repo: wire_ref(&repo), info: wire_info(&info), branch })
}

/// `github.items`: one page of issues or pull requests, with the open and closed counts of the same search.
fn items_in(cwd: &Path, filters: &Filters) -> Result<GithubPage, RpcError> {
    let (gh, repo) = connect(cwd)?;
    let q = search_text(filters);
    let full = repo.full();
    let page = |state: &str| {
        let q = model::set_state(&q, Some(state));
        model::scoped(&full, filters.kind, &q)
    };
    let data = gh
        .graphql(
            cli::LIST_QUERY,
            json!({ "q": model::scoped(&full, filters.kind, &q), "qa": page("open"), "qb": page("closed"), "after": Value::Null }),
        )
        .map_err(failure)?;
    Ok(wire_page(&model::parse_page(&data)))
}

/// `github.detail`: one item with its conversation, and for a pull request its checks and changed files.
fn detail_in(cwd: &Path, number: u32) -> Result<GithubDetail, RpcError> {
    let (gh, repo) = connect(cwd)?;
    let data = gh
        .graphql(cli::detail_query_text(), json!({ "owner": repo.owner.clone(), "name": repo.name.clone(), "number": number, "after": Value::Null }))
        .map_err(failure)?;
    let detail = model::parse_detail(&data)
        .ok_or_else(|| RpcError::new(ErrorCode::NotFound, format!("GitHub has no issue or pull request #{number}.")))?;
    // GraphQL does not carry patches, so the files of a pull request come from REST. A failed file page must not
    // blank the conversation that already arrived: the Files tab says GitHub did not hand them over.
    let files = if detail.pr.is_some() {
        match cli::pull_files(&gh, &repo, number, 3) {
            Ok(files) => files,
            Err(error) => {
                tracing::warn!(number, %error, "could not read a pull request's files");
                vec![]
            }
        }
    } else {
        vec![]
    };
    Ok(wire_detail(&detail, &model::parse_files(&files)))
}

/// `github.comment`: say something on the conversation. REST takes an issue number and answers for pull requests
/// too, so the item's node id never has to be looked up first.
fn comment_in(cwd: &Path, number: u32, body: &str) -> Result<(), RpcError> {
    let (gh, repo) = connect(cwd)?;
    let path = format!("repos/{}/issues/{number}/comments", repo.full());
    gh.rest("POST", &path, Some(json!({ "body": body }))).map_err(failure)?;
    Ok(())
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
    kind: Kind,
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
            q = model::set_qualifier(&q, key, Some(value));
        }
    }
    if let Some(extra) = filters.search.as_deref().map(str::trim).filter(|extra| !extra.is_empty()) {
        q.push(' ');
        q.push_str(extra);
    }
    q
}

fn kind_of(kind: &str) -> Result<Kind, RpcError> {
    match kind {
        "issues" => Ok(Kind::Issue),
        "pulls" => Ok(Kind::Pull),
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

fn wire_ref(repo: &RepoRef) -> GithubRepoRef {
    GithubRepoRef { owner: repo.owner.clone(), name: repo.name.clone(), url: repo.url.clone(), host: repo.host.clone() }
}

fn wire_info(info: &model::RepoInfo) -> GithubRepoInfo {
    GithubRepoInfo {
        id: info.id.clone(),
        private: info.private,
        viewer: info.viewer.clone(),
        permission: info.permission.clone(),
        issues_enabled: info.issues_enabled,
        allow_merge: info.allow_merge,
        allow_squash: info.allow_squash,
        allow_rebase: info.allow_rebase,
        delete_branch_on_merge: info.delete_branch_on_merge,
        allow_auto_merge: info.allow_auto_merge,
        default_branch: info.default_branch.clone(),
        can_triage: info.can_triage(),
        can_write: info.can_write(),
    }
}

fn wire_label(label: &model::Label) -> GithubLabel {
    GithubLabel { id: label.id.clone(), name: label.name.clone(), color: format!("#{:06x}", label.color) }
}

fn wire_state(state: State) -> GithubState {
    match state {
        State::Open => GithubState::Open,
        State::Closed => GithubState::Closed,
        State::Merged => GithubState::Merged,
    }
}

fn wire_item(item: &model::Item) -> GithubItem {
    GithubItem {
        kind: if item.kind == Kind::Issue { GithubKind::Issues } else { GithubKind::Pulls },
        id: item.id.clone(),
        number: item.number,
        title: item.title.clone(),
        state: wire_state(item.state),
        not_planned: item.not_planned,
        draft: item.draft,
        url: item.url.clone(),
        author: item.author.clone(),
        created: item.created,
        updated: item.updated,
        comments: item.comments,
        labels: item.labels.iter().map(wire_label).collect(),
        assignees: item.assignees.iter().map(|user| GithubUser { id: user.id.clone(), login: user.login.clone() }).collect(),
        milestone: item.milestone.as_ref().map(|(id, title)| GithubMilestone { id: id.clone(), title: title.clone() }),
        review: item.review.clone(),
        checks: item.checks.clone(),
        head: item.head.clone(),
        base: item.base.clone(),
    }
}

fn wire_page(page: &model::Page) -> GithubPage {
    GithubPage {
        items: page.items.iter().map(wire_item).collect(),
        total: page.total,
        open: page.open,
        closed: page.closed,
        next: page.next.clone(),
    }
}

/// The shape `github.list` answered with before the pane grew a detail column.
fn legacy_rows(page: &GithubPage) -> Vec<Value> {
    page.items
        .iter()
        .map(|item| {
            json!({
                "number": item.number,
                "title": item.title,
                "state": match item.state { GithubState::Open => "open", GithubState::Closed => "closed", GithubState::Merged => "merged" },
                "author": item.author,
                "url": item.url,
                "updatedAt": item.updated * 1000,
            })
        })
        .collect()
}

fn wire_reactions(reactions: &[model::Reaction]) -> Vec<GithubReaction> {
    reactions.iter().map(|r| GithubReaction { content: r.content.clone(), count: r.count, mine: r.mine }).collect()
}

fn wire_entry(entry: &model::Entry) -> GithubEntry {
    match entry {
        model::Entry::Comment(comment) => GithubEntry::Comment {
            comment: GithubComment {
                id: comment.id.clone(),
                author: comment.author.clone(),
                assoc: comment.assoc.clone(),
                body: comment.body.clone(),
                created: comment.created,
                edited: comment.edited,
                can_edit: comment.can_edit,
                can_delete: comment.can_delete,
                reactions: wire_reactions(&comment.reactions),
            },
        },
        model::Entry::Event(event) => GithubEntry::Event {
            event: GithubEvent {
                actor: event.actor.clone(),
                what: event.what.clone(),
                label: event.label.as_ref().map(wire_label),
                created: event.created,
            },
        },
        model::Entry::Review(review) => GithubEntry::Review {
            review: GithubReview {
                author: review.author.clone(),
                state: review.state.clone(),
                body: review.body.clone(),
                created: review.created,
                comments: review
                    .comments
                    .iter()
                    .map(|comment| GithubReviewComment {
                        author: comment.author.clone(),
                        body: comment.body.clone(),
                        path: comment.path.clone(),
                        line: comment.line,
                        hunk: comment.hunk.clone(),
                        outdated: comment.outdated,
                    })
                    .collect(),
            },
        },
        model::Entry::Commit(commit) => GithubEntry::Commit {
            commit: GithubCommit {
                short: commit.short.clone(),
                headline: commit.headline.clone(),
                author: commit.author.clone(),
                created: commit.created,
            },
        },
    }
}

fn wire_pr(pr: &model::Pr) -> GithubPr {
    GithubPr {
        merged_by: pr.merged_by.clone(),
        mergeable: pr.mergeable.clone(),
        merge_state: pr.merge_state.clone(),
        head_oid: pr.head_oid.clone(),
        head_repo: pr.head_repo.clone(),
        cross_repo: pr.cross_repo,
        additions: pr.additions,
        deletions: pr.deletions,
        files: pr.files,
        commits: pr.commits,
        requested: pr.requested.clone(),
        reviews: pr.reviews.iter().map(|(who, state)| GithubReviewer { who: who.clone(), state: state.clone() }).collect(),
        checks: pr.checks.iter().map(|check| GithubCheck { name: check.name.clone(), result: check.result.clone(), url: check.url.clone() }).collect(),
        auto_merge: pr.auto_merge.as_ref().map(|(who, method)| GithubAutoMerge { who: who.clone(), method: method.clone() }),
        can_admin_merge: pr.can_admin_merge,
        can_auto_merge: pr.can_auto_merge,
    }
}

fn wire_files(files: &[model::FileDiff]) -> Vec<GithubFile> {
    files
        .iter()
        .map(|file| GithubFile {
            path: file.path.clone(),
            status: file.status.clone(),
            additions: file.additions,
            deletions: file.deletions,
            no_patch: file.no_patch,
            lines: file
                .lines
                .iter()
                .map(|line| GithubLine {
                    kind: match line.kind {
                        DiffKind::Hunk => GithubLineKind::Hunk,
                        DiffKind::Add => GithubLineKind::Add,
                        DiffKind::Del => GithubLineKind::Del,
                        DiffKind::Ctx => GithubLineKind::Ctx,
                    },
                    old: line.old,
                    new: line.new,
                    text: line.text.clone(),
                })
                .collect(),
        })
        .collect()
}

fn wire_detail(detail: &model::Detail, files: &[model::FileDiff]) -> GithubDetail {
    GithubDetail {
        item: wire_item(&detail.item),
        body: detail.body.clone(),
        assoc: detail.assoc.clone(),
        edited: detail.edited,
        locked: detail.locked,
        mine: detail.mine,
        can_update: detail.can_update,
        reactions: wire_reactions(&detail.reactions),
        timeline: detail.timeline.iter().map(wire_entry).collect(),
        next: detail.next.clone(),
        pr: detail.pr.as_ref().map(wire_pr),
        files: wire_files(files),
    }
}

// --------------------------------------------------------------------------------------------------------- the plumbing

fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("Bad parameters: {e}")))
}

/// A folder a client may work in, as an absolute path.
fn folder(host: &Host, cwd: &str) -> Result<PathBuf, RpcError> {
    let path = std::path::absolute(cwd).map_err(|e| RpcError::new(ErrorCode::BadRequest, format!("{cwd}: {e}")))?;
    if !host.allowed_path(&path) {
        return Err(RpcError::new(ErrorCode::Forbidden, format!("{} is outside the folders this host may work in.", path.display())));
    }
    if !path.is_dir() {
        return Err(RpcError::new(ErrorCode::NotFound, format!("{} is not a folder.", path.display())));
    }
    Ok(path)
}

/// `gh` is blocking, so it never runs on the runtime's threads.
async fn blocking<T: Send + 'static>(job: impl FnOnce() -> Result<T, RpcError> + Send + 'static) -> Result<T, RpcError> {
    tokio::task::spawn_blocking(job).await.map_err(|e| RpcError::new(ErrorCode::Failed, e.to_string()))?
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
        let page = wire_page(&model::parse_page(&list_fixture()));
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
    fn the_old_list_keeps_its_shape() {
        let rows = legacy_rows(&wire_page(&model::parse_page(&list_fixture())));
        assert_eq!(rows[0]["number"], 7);
        assert_eq!(rows[0]["state"], "closed");
        assert_eq!(rows[0]["author"], "ana");
        assert_eq!(rows[0]["updatedAt"], json!(1767348000000_i64));
        assert_eq!(rows[1]["state"], "open");
    }

    /// A pull request's detail answer, as `DETAIL_QUERY` asks for it. Written as JSON text: the `json!` macro runs
    /// out of recursion on a nesting this deep.
    fn detail_fixture() -> Value {
        serde_json::from_str(
            r#"{
            "viewer": { "login": "ana" },
            "repository": { "issueOrPullRequest": {
                "__typename": "PullRequest", "id": "P_1", "number": 482, "title": "Breadcrumbs", "body": "Closes #470.",
                "url": "https://github.com/o/r/pull/482", "state": "OPEN",
                "createdAt": "2026-01-01T10:00:00Z", "updatedAt": "2026-01-02T10:00:00Z", "lastEditedAt": null,
                "locked": false, "viewerDidAuthor": false, "viewerCanUpdate": true, "viewerCanReact": true,
                "author": { "login": "ana" }, "authorAssociation": "MEMBER",
                "labels": { "nodes": [{ "id": "L_1", "name": "ui", "color": "0e8a16" }] },
                "assignees": { "nodes": [{ "id": "U_1", "login": "ana" }] },
                "milestone": { "id": "M_1", "title": "1.0" },
                "reactionGroups": [{ "content": "THUMBS_UP", "viewerHasReacted": false, "reactors": { "totalCount": 3 } }],
                "isDraft": false, "merged": false, "mergedAt": null, "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN",
                "reviewDecision": "APPROVED", "baseRefName": "main", "headRefName": "feature/breadcrumb",
                "headRefOid": "a1c4e84", "isCrossRepository": false, "headRepository": { "nameWithOwner": "o/r" },
                "additions": 142, "deletions": 38, "changedFiles": 5,
                "mergedBy": null, "viewerCanMergeAsAdmin": false, "viewerCanEnableAutoMerge": false,
                "viewerCanDisableAutoMerge": false, "autoMergeRequest": null,
                "reviewRequests": { "nodes": [{ "requestedReviewer": { "login": "sol" } }] },
                "latestOpinionatedReviews": { "nodes": [{ "state": "APPROVED", "author": { "login": "mario" } }] },
                "commitCount": { "totalCount": 5 },
                "lastCommit": { "nodes": [{ "commit": { "statusCheckRollup": { "state": "SUCCESS", "contexts": {
                    "totalCount": 2, "nodes": [
                        { "__typename": "CheckRun", "name": "build", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "https://ci/1" },
                        { "__typename": "StatusContext", "context": "lint", "state": "PENDING", "targetUrl": "https://ci/2" }
                    ] } } } }] },
                "timelineItems": {
                    "totalCount": 5, "pageInfo": { "hasNextPage": true, "endCursor": "t-2" },
                    "nodes": [
                        { "__typename": "IssueComment", "id": "C_1", "body": "Looks good.",
                          "createdAt": "2026-01-02T10:00:00Z", "lastEditedAt": null, "viewerDidAuthor": false,
                          "viewerCanUpdate": false, "viewerCanDelete": false, "authorAssociation": "OWNER",
                          "author": { "login": "mario" },
                          "reactionGroups": [{ "content": "HEART", "viewerHasReacted": true, "reactors": { "totalCount": 1 } }] },
                        { "__typename": "LabeledEvent", "createdAt": "2026-01-02T10:00:00Z",
                          "actor": { "login": "ana" }, "label": { "name": "ui", "color": "0e8a16" } },
                        { "__typename": "PullRequestCommit", "commit": { "oid": "a1c4e84", "abbreviatedOid": "a1c4e84",
                          "messageHeadline": "Add the breadcrumb component", "committedDate": "2026-01-02T09:00:00Z",
                          "author": { "name": "Ana", "user": { "login": "ana" } } } },
                        { "__typename": "PullRequestReview", "id": "R_1", "state": "APPROVED", "body": "Ship it.",
                          "createdAt": "2026-01-02T11:00:00Z", "viewerDidAuthor": false, "authorAssociation": "OWNER",
                          "author": { "login": "mario" },
                          "comments": { "nodes": [{ "id": "RC_1", "body": "Nit", "path": "src/a.ts", "line": 12,
                            "originalLine": 12, "diffHunk": "@@ -1,2 +1,2 @@\n-a\n+b", "createdAt": "2026-01-02T11:00:00Z",
                            "author": { "login": "mario" }, "outdated": false }] } },
                        { "__typename": "MentionedEvent" }
                    ]
                }
            } } }"#,
        )
        .expect("the fixture is JSON")
    }

    fn files_fixture() -> Value {
        json!([{ "filename": "src/a.ts", "status": "modified", "additions": 2, "deletions": 1,
                 "patch": "@@ -1,2 +1,2 @@\n a\n-b\n+c\n+d" },
               { "filename": "logo.png", "status": "added", "additions": 0, "deletions": 0, "patch": null }])
    }

    #[test]
    fn detail_carries_the_conversation_the_meta_and_the_files() {
        let detail = model::parse_detail(&detail_fixture()).expect("the fixture parses");
        let files = model::parse_files(files_fixture().as_array().unwrap());
        let d = wire_detail(&detail, &files);

        assert_eq!(d.item.number, 482);
        assert_eq!(d.body, "Closes #470.");
        assert_eq!((d.assoc.as_str(), d.edited, d.locked, d.mine, d.can_update), ("MEMBER", false, false, false, true));
        assert_eq!(d.reactions[0].content, "THUMBS_UP");
        assert_eq!(d.reactions[0].count, 3);
        assert_eq!(d.next.as_deref(), Some("t-2"));

        let pr = d.pr.as_ref().expect("a pull request has its merge facts");
        assert_eq!((pr.additions, pr.deletions, pr.files, pr.commits), (142, 38, 5, 5));
        assert_eq!((pr.head_oid.as_str(), pr.head_repo.as_str(), pr.cross_repo), ("a1c4e84", "o/r", false));
        assert_eq!(pr.requested, vec!["sol".to_string()]);
        assert_eq!(pr.reviews[0].who, "mario");
        assert_eq!(pr.reviews[0].state, "APPROVED");
        assert_eq!(pr.checks.len(), 2, "a check run and a status context");
        assert_eq!((pr.checks[0].name.as_str(), pr.checks[0].result.as_str()), ("build", "SUCCESS"));
        assert_eq!((pr.checks[1].name.as_str(), pr.checks[1].result.as_str()), ("lint", "PENDING"));

        assert_eq!(d.timeline.len(), 4, "the MentionedEvent is skipped");
        let (comment, event, commit, review) = (&d.timeline[0], &d.timeline[1], &d.timeline[2], &d.timeline[3]);
        assert!(
            matches!(comment, GithubEntry::Comment { comment } if comment.author == "mario" && comment.assoc == "OWNER" && comment.reactions[0].mine)
        );
        assert!(matches!(event, GithubEntry::Event { event } if event.what == "added" && event.label.as_ref().is_some_and(|l| l.color == "#0e8a16")));
        assert!(matches!(commit, GithubEntry::Commit { commit } if commit.headline.starts_with("Add the breadcrumb") && commit.short == "a1c4e84"));
        assert!(
            matches!(review, GithubEntry::Review { review } if review.state == "APPROVED" && review.comments.len() == 1 && review.comments[0].line == Some(12))
        );

        assert_eq!(d.files.len(), 2);
        assert_eq!((d.files[0].path.as_str(), d.files[0].additions, d.files[0].deletions), ("src/a.ts", 2, 1));
        assert_eq!(d.files[0].lines.len(), 5, "a hunk line, one context line and the three changed ones");
        assert_eq!((d.files[0].lines[2].kind, d.files[0].lines[2].old), (GithubLineKind::Del, Some(2)));
        assert_eq!((d.files[0].lines[4].kind, d.files[0].lines[4].new), (GithubLineKind::Add, Some(3)));
        assert!(d.files[1].no_patch, "a binary file has no patch to draw");
    }

    #[test]
    fn an_issue_detail_has_no_pull_request_and_no_files() {
        let mut fixture = detail_fixture();
        fixture["repository"]["issueOrPullRequest"] = json!({
            "__typename": "Issue", "id": "I_1", "number": 470, "title": "Breadcrumb trail", "body": "", "state": "OPEN",
            "url": "https://github.com/o/r/issues/470", "createdAt": "2026-01-01T10:00:00Z", "updatedAt": "2026-01-01T10:00:00Z",
            "author": { "login": "ana" }, "authorAssociation": "MEMBER", "labels": { "nodes": [] }, "assignees": { "nodes": [] },
            "milestone": null, "timelineItems": { "pageInfo": { "hasNextPage": false }, "nodes": [] }
        });
        let detail = model::parse_detail(&fixture).expect("the fixture parses");
        let d = wire_detail(&detail, &[]);
        assert_eq!(d.item.number, 470);
        assert!(d.pr.is_none());
        assert!(d.files.is_empty());
        assert!(d.next.is_none());
    }

    #[test]
    fn the_filters_become_one_scoped_search() {
        let filters = Filters {
            kind: Kind::Pull,
            state: "open".into(),
            search: Some("  crash in editor ".into()),
            author: Some("@me".into()),
            label: Some("good first issue".into()),
            assignee: None,
            milestone: None,
        };
        assert_eq!(
            search_text(&filters),
            "is:open author:@me label:\"good first issue\" crash in editor",
            "a value with spaces keeps its quotes; the state token comes first"
        );
        let full = "m4rocks/demo";
        assert_eq!(
            model::scoped(full, filters.kind, &search_text(&filters)),
            "repo:m4rocks/demo is:pr is:open author:@me label:\"good first issue\" crash in editor sort:created-desc"
        );
        // The tab counts are the same search with the state swapped, so both counts mean the same thing.
        let closed = model::set_state(&search_text(&filters), Some("closed"));
        assert_eq!(
            model::scoped(full, filters.kind, &closed),
            "repo:m4rocks/demo is:pr is:closed author:@me label:\"good first issue\" crash in editor sort:created-desc"
        );
    }

    #[test]
    fn a_bad_kind_or_state_is_a_bad_request() {
        assert_eq!(kind_of("issues").unwrap(), Kind::Issue);
        assert_eq!(kind_of("pulls").unwrap(), Kind::Pull);
        assert_eq!(kind_of("reviews").unwrap_err().code, ErrorCode::BadRequest);
        assert_eq!(state_of("open").unwrap(), "open");
        assert_eq!(state_of("merged").unwrap(), "merged");
        assert_eq!(state_of("draft").unwrap_err().code, ErrorCode::BadRequest);
    }

    #[test]
    fn gh_failures_become_the_codes_a_client_draws_screens_from() {
        let code = |kind| failure(cli::Error { kind, msg: "raw gh text".into() }).code;
        assert_eq!(code(cli::ErrKind::NoCli), ErrorCode::Unsupported);
        assert_eq!(code(cli::ErrKind::SignedOut), ErrorCode::Unauthorized);
        assert_eq!(code(cli::ErrKind::NotGithub), ErrorCode::NotFound);
        assert_eq!(code(cli::ErrKind::Other), ErrorCode::Failed);
        assert_eq!(failure(cli::Error { kind: cli::ErrKind::Other, msg: "raw gh text".into() }).message, "raw gh text");
    }
}
