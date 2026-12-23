//! What the GitHub pane does to an issue or pull request: each `GithubChange` as the one API call it takes, plus the
//! few that first have to look something up (a pull request's branch, the runs of a commit).

use serde_json::{Value, json};

use super::cli::{Error, Gh, HEAD_QUERY, RepoRef};
use crate::protocol::github::{GithubChange, GithubMergeMethod, GithubVerdict};

#[derive(Debug, PartialEq)]
enum Call {
    Rest(&'static str, String, Option<Value>),
    /// A mutation's name and its input.
    Mutation(&'static str, Value),
}

/// Do it, and check GitHub's answer where a refusal can look like success.
pub fn apply(gh: &Gh, repo: &RepoRef, number: u32, change: &GithubChange) -> Result<(), Error> {
    match change {
        GithubChange::DeleteBranch => {
            let pull = head_of(gh, repo, number)?;
            return send(gh, delete_branch(&pull)?).map(drop);
        }
        GithubChange::RestoreBranch => {
            let pull = head_of(gh, repo, number)?;
            return send(gh, restore_branch(&pull)?).map(drop);
        }
        GithubChange::RerunChecks { head } => {
            let runs = gh.rest("GET", &format!("repos/{}/actions/runs?head_sha={head}&per_page=100", repo.full()), None)?;
            let failed = failed_runs(&runs);
            if failed.is_empty() {
                return Err(Error::other("No failed GitHub Actions run to start again."));
            }
            // One run GitHub will not start again does not keep the others waiting.
            let started: Vec<_> = failed
                .into_iter()
                .map(|run| send(gh, Call::Rest("POST", format!("repos/{}/actions/runs/{run}/rerun-failed-jobs", repo.full()), None)).map(drop))
                .collect();
            return if started.iter().any(Result::is_ok) { Ok(()) } else { started.into_iter().collect() };
        }
        _ => {}
    }
    for call in calls(repo, number, change) {
        let answer = send(gh, call)?;
        let done = match change {
            GithubChange::Close { .. } => answer["state"] == "closed",
            GithubChange::Reopen => answer["state"] == "open",
            GithubChange::Merge { .. } => answer["merged"] == true,
            _ => true,
        };
        if !done {
            return Err(Error::other(answer["message"].as_str().unwrap_or("GitHub did not confirm the change.")));
        }
    }
    Ok(())
}

fn send(gh: &Gh, call: Call) -> Result<Value, Error> {
    match call {
        Call::Rest(method, path, body) => gh.rest(method, &path, body),
        Call::Mutation(name, input) => gh.graphql(&mutation(name), json!({ "input": input })),
    }
}

/// `mutation($input:AddReactionInput!){addReaction(input:$input){clientMutationId}}`
fn mutation(name: &str) -> String {
    let (first, rest) = name.split_at(1);
    format!("mutation($input:{}{rest}Input!){{{name}(input:$input){{clientMutationId}}}}", first.to_uppercase())
}

/// The calls a change takes; none for the ones `apply` looks up first.
fn calls(repo: &RepoRef, number: u32, change: &GithubChange) -> Vec<Call> {
    // An issue path answers for pull requests too.
    let issue = |rest: &str| format!("repos/{}/issues/{number}{rest}", repo.full());
    let pull = |rest: &str| format!("repos/{}/pulls/{number}{rest}", repo.full());
    let edit = |body: Value| Call::Rest("PATCH", issue(""), Some(body));
    let call = match change {
        GithubChange::Comment { body } => Call::Rest("POST", issue("/comments"), Some(json!({ "body": body }))),
        GithubChange::EditComment { id, body } => Call::Mutation("updateIssueComment", json!({ "id": id, "body": body })),
        GithubChange::DeleteComment { id } => Call::Mutation("deleteIssueComment", json!({ "id": id })),
        GithubChange::React { subject, content, on } => {
            Call::Mutation(if *on { "addReaction" } else { "removeReaction" }, json!({ "subjectId": subject, "content": content }))
        }
        GithubChange::Rename { title } => edit(json!({ "title": title })),
        GithubChange::Describe { body } => edit(json!({ "body": body })),
        GithubChange::Close { not_planned: true } => edit(json!({ "state": "closed", "state_reason": "not_planned" })),
        GithubChange::Close { not_planned: false } => edit(json!({ "state": "closed" })),
        GithubChange::Reopen => edit(json!({ "state": "open" })),
        GithubChange::Lock { on: true } => Call::Rest("PUT", issue("/lock"), None),
        GithubChange::Lock { on: false } => Call::Rest("DELETE", issue("/lock"), None),
        GithubChange::Labels { names } => edit(json!({ "labels": names })),
        GithubChange::Assignees { logins } => edit(json!({ "assignees": logins })),
        GithubChange::Milestone { number } => edit(json!({ "milestone": number })),
        GithubChange::Reviewers { add, remove } => {
            return [("POST", add), ("DELETE", remove)]
                .into_iter()
                .filter(|(_, who)| !who.is_empty())
                .map(|(method, who)| Call::Rest(method, pull("/requested_reviewers"), Some(json!({ "reviewers": who }))))
                .collect();
        }
        GithubChange::Draft { id, on } => {
            Call::Mutation(if *on { "convertPullRequestToDraft" } else { "markPullRequestReadyForReview" }, json!({ "pullRequestId": id }))
        }
        GithubChange::Review { verdict, body, head } => {
            let event = match verdict {
                GithubVerdict::Approve => "APPROVE",
                GithubVerdict::RequestChanges => "REQUEST_CHANGES",
            };
            Call::Rest("POST", pull("/reviews"), Some(json!({ "event": event, "body": body, "commit_id": head })))
        }
        GithubChange::LineComment { path, line, old, body, head } => {
            let side = if *old { "LEFT" } else { "RIGHT" };
            Call::Rest("POST", pull("/comments"), Some(json!({ "path": path, "line": line, "side": side, "body": body, "commit_id": head })))
        }
        GithubChange::Reply { thread, body } => {
            Call::Mutation("addPullRequestReviewThreadReply", json!({ "pullRequestReviewThreadId": thread, "body": body }))
        }
        GithubChange::Resolve { thread, on } => {
            Call::Mutation(if *on { "resolveReviewThread" } else { "unresolveReviewThread" }, json!({ "threadId": thread }))
        }
        GithubChange::Merge { method, head } => {
            Call::Rest("PUT", pull("/merge"), Some(json!({ "merge_method": method, "sha": head })))
        }
        GithubChange::AutoMerge { id, method: Some(method) } => {
            Call::Mutation("enablePullRequestAutoMerge", json!({ "pullRequestId": id, "mergeMethod": merge_method(*method) }))
        }
        GithubChange::AutoMerge { id, method: None } => Call::Mutation("disablePullRequestAutoMerge", json!({ "pullRequestId": id })),
        GithubChange::UpdateBranch { head } => {
            Call::Rest("PUT", pull("/update-branch"), Some(json!({ "expected_head_sha": head })))
        }
        GithubChange::DeleteBranch | GithubChange::RestoreBranch | GithubChange::RerunChecks { .. } => return vec![],
    };
    vec![call]
}

fn merge_method(method: GithubMergeMethod) -> &'static str {
    match method {
        GithubMergeMethod::Merge => "MERGE",
        GithubMergeMethod::Squash => "SQUASH",
        GithubMergeMethod::Rebase => "REBASE",
    }
}

fn head_of(gh: &Gh, repo: &RepoRef, number: u32) -> Result<Value, Error> {
    let mut data = gh.graphql(HEAD_QUERY, json!({ "owner": repo.owner, "name": repo.name, "number": number }))?;
    Ok(data["repository"]["pullRequest"].take())
}

/// The branch is read from the pull request at that moment, never taken from the caller. One that was pushed to since
/// the pull request ended is refused, as restoring it would not bring those commits back; so is a repository's default
/// branch, which a pull request can come from.
fn delete_branch(pull: &Value) -> Result<Call, Error> {
    let id = pull["headRef"]["id"].as_str().ok_or_else(|| Error::other("The branch is already deleted."))?;
    if pull["headRef"]["target"]["oid"] != pull["headRefOid"] {
        return Err(Error::other("The branch has commits this pull request does not, so it stays."));
    }
    if pull["headRefName"] == pull["headRepository"]["defaultBranchRef"]["name"] {
        return Err(Error::other("This is the default branch of its repository, so it stays."));
    }
    Ok(Call::Mutation("deleteRef", json!({ "refId": id })))
}

fn restore_branch(pull: &Value) -> Result<Call, Error> {
    if pull["headRef"].is_object() {
        return Err(Error::other("The branch already exists."));
    }
    let repository = pull["headRepository"]["id"].as_str().ok_or_else(|| Error::other("The repository of this branch is gone."))?;
    let name = pull["headRefName"].as_str().unwrap_or_default();
    Ok(Call::Mutation("createRef", json!({ "repositoryId": repository, "name": format!("refs/heads/{name}"), "oid": pull["headRefOid"] })))
}

fn failed_runs(runs: &Value) -> Vec<u64> {
    runs["workflow_runs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|run| matches!(run["conclusion"].as_str(), Some("failure" | "cancelled" | "timed_out")))
        .filter_map(|run| run["id"].as_u64())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo() -> RepoRef {
        RepoRef::on_github("o/r").unwrap()
    }

    fn one(change: GithubChange) -> Call {
        let mut calls = calls(&repo(), 7, &change);
        assert_eq!(calls.len(), 1, "{change:?}");
        calls.remove(0)
    }

    fn rest(method: &'static str, path: &str, body: Value) -> Call {
        Call::Rest(method, path.into(), Some(body))
    }

    #[test]
    fn closing_says_why_and_reopening_undoes_it() {
        assert_eq!(one(GithubChange::Close { not_planned: false }), rest("PATCH", "repos/o/r/issues/7", json!({ "state": "closed" })));
        assert_eq!(
            one(GithubChange::Close { not_planned: true }),
            rest("PATCH", "repos/o/r/issues/7", json!({ "state": "closed", "state_reason": "not_planned" }))
        );
        assert_eq!(one(GithubChange::Reopen), rest("PATCH", "repos/o/r/issues/7", json!({ "state": "open" })));
    }

    #[test]
    fn a_merge_and_a_review_name_the_commit_that_was_seen() {
        assert_eq!(
            one(GithubChange::Merge { method: GithubMergeMethod::Squash, head: "abc".into() }),
            rest("PUT", "repos/o/r/pulls/7/merge", json!({ "merge_method": "squash", "sha": "abc" }))
        );
        assert_eq!(
            one(GithubChange::Review { verdict: GithubVerdict::RequestChanges, body: "no".into(), head: "abc".into() }),
            rest("POST", "repos/o/r/pulls/7/reviews", json!({ "event": "REQUEST_CHANGES", "body": "no", "commit_id": "abc" }))
        );
    }

    #[test]
    fn a_line_comment_lands_on_the_side_it_was_made_on() {
        let on = |old| one(GithubChange::LineComment { path: "a.rs".into(), line: 3, old, body: "x".into(), head: "abc".into() });
        let body = |side: &str| json!({ "path": "a.rs", "line": 3, "side": side, "body": "x", "commit_id": "abc" });
        assert_eq!(on(true), rest("POST", "repos/o/r/pulls/7/comments", body("LEFT")));
        assert_eq!(on(false), rest("POST", "repos/o/r/pulls/7/comments", body("RIGHT")));
    }

    #[test]
    fn reviewers_are_only_asked_or_let_go_when_there_are_any() {
        let change = |add: &[&str], remove: &[&str]| GithubChange::Reviewers {
            add: add.iter().map(|s| s.to_string()).collect(),
            remove: remove.iter().map(|s| s.to_string()).collect(),
        };
        let path = "repos/o/r/pulls/7/requested_reviewers";
        assert_eq!(calls(&repo(), 7, &change(&["ana"], &[])), [rest("POST", path, json!({ "reviewers": ["ana"] }))]);
        assert_eq!(calls(&repo(), 7, &change(&[], &["bo"])), [rest("DELETE", path, json!({ "reviewers": ["bo"] }))]);
        assert_eq!(calls(&repo(), 7, &change(&["ana"], &["bo"])).len(), 2);
    }

    #[test]
    fn leaving_a_milestone_sends_null() {
        assert_eq!(one(GithubChange::Milestone { number: None }), rest("PATCH", "repos/o/r/issues/7", json!({ "milestone": null })));
    }

    #[test]
    fn a_mutation_names_its_input_type() {
        assert_eq!(mutation("addReaction"), "mutation($input:AddReactionInput!){addReaction(input:$input){clientMutationId}}");
    }

    #[test]
    fn a_branch_is_deleted_once_and_never_the_default_one() {
        let pull = |head: Value, default: &str| json!({
            "headRefName": "fix/a", "headRefOid": "abc", "headRef": head,
            "headRepository": { "id": "R", "defaultBranchRef": { "name": default } }
        });
        let there = json!({ "id": "REF", "target": { "oid": "abc" } });
        assert_eq!(delete_branch(&pull(there.clone(), "main")).unwrap(), Call::Mutation("deleteRef", json!({ "refId": "REF" })));
        assert!(delete_branch(&pull(there.clone(), "fix/a")).unwrap_err().msg.contains("default branch"));
        let pushed = json!({ "id": "REF", "target": { "oid": "def" } });
        assert!(delete_branch(&pull(pushed, "main")).unwrap_err().msg.contains("has commits"));
        assert!(delete_branch(&pull(Value::Null, "main")).unwrap_err().msg.contains("already deleted"));

        assert_eq!(
            restore_branch(&pull(Value::Null, "main")).unwrap(),
            Call::Mutation("createRef", json!({ "repositoryId": "R", "name": "refs/heads/fix/a", "oid": "abc" }))
        );
        assert!(restore_branch(&pull(there, "main")).unwrap_err().msg.contains("already exists"));
    }

    #[test]
    fn only_failed_runs_start_again() {
        let runs = json!({ "workflow_runs": [
            { "id": 1, "conclusion": "success" }, { "id": 2, "conclusion": "failure" },
            { "id": 3, "conclusion": null }, { "id": 4, "conclusion": "cancelled" }
        ]});
        assert_eq!(failed_runs(&runs), [2, 4]);
    }
}
