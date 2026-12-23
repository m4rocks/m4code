//! What the GitHub pane shows, parsed out of `gh` / GraphQL answers by hand: the unions in a timeline have dozens of
//! event types, and anything unknown must simply be skipped rather than fail the whole page. No UI in here.

use std::collections::HashMap;

use serde_json::Value;

use crate::protocol::github::*;

pub fn parse_ts(s: &str) -> i64 {
    time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339).map(|d| d.unix_timestamp()).unwrap_or(0)
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn nodes(v: &Value) -> impl Iterator<Item = &Value> {
    v["nodes"].as_array().into_iter().flatten().filter(|n| !n.is_null())
}

/// "ghost" is what GitHub itself calls a deleted account.
fn login(v: &Value) -> String {
    v["login"].as_str().unwrap_or("ghost").to_string()
}

/// `#rrggbb` out of the hex digits GitHub answers with; grey when they are not a colour.
fn parse_label(v: &Value) -> GithubLabel {
    let color = u32::from_str_radix(v["color"].as_str().unwrap_or("").trim_start_matches('#'), 16).unwrap_or(0x888888);
    GithubLabel { id: text(&v["id"]), name: text(&v["name"]), color: format!("#{color:06x}") }
}

fn parse_user(v: &Value) -> GithubUser {
    GithubUser { id: text(&v["id"]), login: login(v) }
}

fn parse_milestone(v: &Value) -> GithubMilestone {
    GithubMilestone { id: text(&v["id"]), number: count(&v["number"]), title: text(&v["title"]) }
}

pub fn parse_choices(data: &Value) -> GithubChoices {
    let r = &data["repository"];
    GithubChoices {
        labels: nodes(&r["labels"]).map(parse_label).collect(),
        people: nodes(&r["assignableUsers"]).map(parse_user).collect(),
        milestones: nodes(&r["milestones"]).map(parse_milestone).collect(),
    }
}

/// The threads of a pull request, by the comment that starts each.
fn parse_threads(v: &Value) -> HashMap<String, GithubThread> {
    nodes(v)
        .filter_map(|t| {
            let first = nodes(&t["comments"]).next()?;
            let resolved = yes(&t["isResolved"]);
            let can_resolve = yes(&t[if resolved { "viewerCanUnresolve" } else { "viewerCanResolve" }]);
            Some((text(&first["id"]), GithubThread { id: text(&t["id"]), resolved, can_resolve, can_reply: yes(&t["viewerCanReply"]) }))
        })
        .collect()
}

fn count(v: &Value) -> u32 {
    v.as_u64().unwrap_or(0) as u32
}

fn yes(v: &Value) -> bool {
    v.as_bool().unwrap_or(false)
}

fn time_of(v: &Value) -> i64 {
    parse_ts(v.as_str().unwrap_or(""))
}

/// The cursor of the page after this one, when there is one.
fn next_page(v: &Value) -> Option<String> {
    yes(&v["pageInfo"]["hasNextPage"]).then(|| text(&v["pageInfo"]["endCursor"]))
}

/// Quote a qualifier value when it has spaces.
pub fn quote(v: &str) -> String {
    if v.contains(char::is_whitespace) { format!("\"{v}\"") } else { v.to_string() }
}

fn parse_reactions(v: &Value) -> Vec<GithubReaction> {
    v.as_array()
        .into_iter()
        .flatten()
        .map(|g| GithubReaction { content: text(&g["content"]), count: count(&g["reactors"]["totalCount"]), mine: yes(&g["viewerHasReacted"]) })
        .collect()
}

pub fn parse_item(v: &Value) -> Option<GithubItem> {
    let kind = match v["__typename"].as_str()? {
        "Issue" => GithubKind::Issues,
        "PullRequest" => GithubKind::Pulls,
        _ => return None,
    };
    let merged = yes(&v["merged"]);
    let state = match v["state"].as_str()? {
        "OPEN" => GithubState::Open,
        _ if merged || v["state"] == "MERGED" => GithubState::Merged,
        _ => GithubState::Closed,
    };
    Some(GithubItem {
        kind,
        id: text(&v["id"]),
        number: v["number"].as_u64()? as u32,
        title: text(&v["title"]),
        state,
        not_planned: v["stateReason"] == "NOT_PLANNED",
        draft: yes(&v["isDraft"]),
        url: text(&v["url"]),
        author: login(&v["author"]),
        created: time_of(&v["createdAt"]),
        updated: time_of(&v["updatedAt"]),
        comments: count(&v["comments"]["totalCount"]),
        labels: nodes(&v["labels"]).map(parse_label).collect(),
        assignees: nodes(&v["assignees"]).map(parse_user).collect(),
        milestone: v["milestone"].is_object().then(|| parse_milestone(&v["milestone"])),
        review: v["reviewDecision"].as_str().map(str::to_string),
        checks: nodes(&v["commits"]).next().and_then(|c| c["commit"]["statusCheckRollup"]["state"].as_str()).map(str::to_string),
        head: text(&v["headRefName"]),
        base: text(&v["baseRefName"]),
    })
}

/// Title and state out of REST `repos/{owner}/{name}/issues/{number}`, which answers for pull requests too.
pub fn parse_status(v: &Value) -> Option<(String, GithubState)> {
    let title = v["title"].as_str()?.to_string();
    let state = match v["state"].as_str()? {
        "open" => GithubState::Open,
        _ if !v["pull_request"]["merged_at"].is_null() => GithubState::Merged,
        _ => GithubState::Closed,
    };
    Some((title, state))
}

pub fn parse_page(data: &Value) -> GithubPage {
    let s = &data["search"];
    GithubPage {
        items: s["nodes"].as_array().into_iter().flatten().filter_map(parse_item).collect(),
        total: s["issueCount"].as_u64().unwrap_or(0) as usize,
        open: data["open"]["issueCount"].as_u64().unwrap_or(0) as usize,
        closed: data["closed"]["issueCount"].as_u64().unwrap_or(0) as usize,
        next: next_page(s),
    }
}

pub fn parse_repo(data: &Value) -> Option<GithubRepoInfo> {
    let r = &data["repository"];
    if r.is_null() {
        return None;
    }
    let b = |k: &str| yes(&r[k]);
    let permission = text(&r["viewerPermission"]);
    let can_write = matches!(permission.as_str(), "ADMIN" | "MAINTAIN" | "WRITE");
    Some(GithubRepoInfo {
        id: text(&r["id"]),
        private: b("isPrivate"),
        viewer: text(&data["viewer"]["login"]),
        can_triage: can_write || permission == "TRIAGE",
        can_write,
        permission,
        issues_enabled: b("hasIssuesEnabled"),
        allow_merge: b("mergeCommitAllowed"),
        allow_squash: b("squashMergeAllowed"),
        allow_rebase: b("rebaseMergeAllowed"),
        delete_branch_on_merge: b("deleteBranchOnMerge"),
        allow_auto_merge: b("autoMergeAllowed"),
        default_branch: text(&r["defaultBranchRef"]["name"]),
    })
}

fn reviewer(v: &Value) -> String {
    v["login"].as_str().or_else(|| v["name"].as_str()).unwrap_or("someone").to_string()
}

fn event(v: &Value, what: String, label: Option<GithubLabel>) -> GithubEntry {
    GithubEntry::Event { event: GithubEvent { actor: login(&v["actor"]), what, label, created: time_of(&v["createdAt"]) } }
}

fn parse_timeline(nodes_v: &Value, threads: &HashMap<String, GithubThread>) -> Vec<GithubEntry> {
    let mut out = vec![];
    for n in nodes(nodes_v) {
        // The query names no id for these, so the label carries an empty one.
        let label = || parse_label(&n["label"]);
        let entry = match n["__typename"].as_str().unwrap_or("") {
            "IssueComment" => GithubEntry::Comment { comment: GithubComment {
                id: text(&n["id"]),
                author: login(&n["author"]),
                assoc: text(&n["authorAssociation"]),
                body: text(&n["body"]),
                created: time_of(&n["createdAt"]),
                edited: !n["lastEditedAt"].is_null(),
                can_edit: yes(&n["viewerCanUpdate"]),
                can_delete: yes(&n["viewerCanDelete"]),
                reactions: parse_reactions(&n["reactionGroups"]),
            } },
            "LabeledEvent" => event(n, "added".into(), Some(label())),
            "UnlabeledEvent" => event(n, "removed".into(), Some(label())),
            "AssignedEvent" => {
                let who = login(&n["assignee"]);
                if who == login(&n["actor"]) { event(n, "self-assigned this".into(), None) } else { event(n, format!("assigned {who}"), None) }
            }
            "UnassignedEvent" => event(n, format!("unassigned {}", login(&n["assignee"])), None),
            "ClosedEvent" => event(n, "closed this".into(), None),
            "ReopenedEvent" => event(n, "reopened this".into(), None),
            "RenamedTitleEvent" => event(n, format!("renamed this from “{}” to “{}”", text(&n["previousTitle"]), text(&n["currentTitle"])), None),
            "MilestonedEvent" => event(n, format!("added this to the {} milestone", text(&n["milestoneTitle"])), None),
            "DemilestonedEvent" => event(n, format!("removed this from the {} milestone", text(&n["milestoneTitle"])), None),
            "LockedEvent" => event(n, "locked the conversation".into(), None),
            "UnlockedEvent" => event(n, "unlocked the conversation".into(), None),
            "CrossReferencedEvent" => {
                let s = &n["source"];
                event(n, format!("mentioned this in {}#{} {}", text(&s["repository"]["nameWithOwner"]), s["number"], text(&s["title"])), None)
            }
            "MergedEvent" => event(n, format!("merged this into {}", text(&n["mergeRefName"])), None),
            "ReadyForReviewEvent" => event(n, "marked this as ready for review".into(), None),
            "ConvertToDraftEvent" => event(n, "marked this as a draft".into(), None),
            "ReviewRequestedEvent" => event(n, format!("requested a review from {}", reviewer(&n["requestedReviewer"])), None),
            "ReviewRequestRemovedEvent" => event(n, format!("removed the review request for {}", reviewer(&n["requestedReviewer"])), None),
            "HeadRefDeletedEvent" => event(n, format!("deleted the {} branch", text(&n["headRefName"])), None),
            "HeadRefForcePushedEvent" => event(n, "force-pushed the branch".into(), None),
            "ReviewDismissedEvent" => event(n, "dismissed a review".into(), None),
            "PullRequestCommit" => {
                let c = &n["commit"];
                GithubEntry::Commit { commit: GithubCommit {
                    short: text(&c["abbreviatedOid"]),
                    headline: text(&c["messageHeadline"]),
                    author: c["author"]["user"]["login"].as_str().or_else(|| c["author"]["name"].as_str()).unwrap_or("someone").to_string(),
                    created: time_of(&c["committedDate"]),
                } }
            }
            "PullRequestReview" => GithubEntry::Review { review: GithubReview {
                author: login(&n["author"]),
                state: text(&n["state"]),
                body: text(&n["body"]),
                created: time_of(&n["createdAt"]),
                comments: nodes(&n["comments"])
                    .map(|c| GithubReviewComment {
                        id: text(&c["id"]),
                        reply_to: c["replyTo"]["id"].as_str().map(str::to_string),
                        thread: c["id"].as_str().and_then(|id| threads.get(id)).cloned(),
                        author: login(&c["author"]),
                        created: time_of(&c["createdAt"]),
                        body: text(&c["body"]),
                        path: text(&c["path"]),
                        line: c["line"].as_u64().or_else(|| c["originalLine"].as_u64()).map(|l| l as u32),
                        hunk: text(&c["diffHunk"]),
                        outdated: yes(&c["outdated"]),
                    })
                    .collect(),
            } },
            _ => continue,
        };
        out.push(entry);
    }
    out
}

/// The files come from REST (`parse_files`), so they are empty here.
pub fn parse_detail(data: &Value) -> Option<GithubDetail> {
    let v = &data["repository"]["issueOrPullRequest"];
    let mut item = parse_item(v)?;
    // Checks come from the last commit on a pull request (the list query shape differs from the detail one).
    let last = nodes(&v["lastCommit"]).next().map(|c| &c["commit"]);
    item.checks = last.and_then(|c| c["statusCheckRollup"]["state"].as_str()).map(str::to_string);
    let pr = (item.kind == GithubKind::Pulls).then(|| {
        let checks = last
            .map(|c| {
                nodes(&c["statusCheckRollup"]["contexts"])
                    .map(|k| match k["__typename"].as_str() {
                        Some("CheckRun") => GithubCheck {
                            name: text(&k["name"]),
                            // Unfinished runs have no conclusion yet.
                            result: if k["status"] == "COMPLETED" { text(&k["conclusion"]) } else { "PENDING".into() },
                            url: text(&k["detailsUrl"]),
                        },
                        _ => GithubCheck { name: text(&k["context"]), result: text(&k["state"]), url: text(&k["targetUrl"]) },
                    })
                    .collect()
            })
            .unwrap_or_default();
        GithubPr {
            merged_by: v["mergedBy"]["login"].as_str().map(str::to_string),
            mergeable: text(&v["mergeable"]),
            merge_state: text(&v["mergeStateStatus"]),
            head_oid: text(&v["headRefOid"]),
            head_repo: text(&v["headRepository"]["nameWithOwner"]),
            cross_repo: yes(&v["isCrossRepository"]),
            head_exists: v["headRef"].is_object(),
            can_delete_branch: yes(&v["viewerCanDeleteHeadRef"]),
            can_update_branch: yes(&v["viewerCanUpdateBranch"]),
            additions: count(&v["additions"]),
            deletions: count(&v["deletions"]),
            files: count(&v["changedFiles"]),
            commits: count(&v["commitCount"]["totalCount"]),
            requested: nodes(&v["reviewRequests"]).map(|r| reviewer(&r["requestedReviewer"])).collect(),
            reviews: nodes(&v["latestOpinionatedReviews"]).map(|r| GithubReviewer { who: login(&r["author"]), state: text(&r["state"]) }).collect(),
            checks,
            auto_merge: v["autoMergeRequest"].is_object().then(|| {
                let auto = &v["autoMergeRequest"];
                GithubAutoMerge { who: text(&auto["enabledBy"]["login"]), method: text(&auto["mergeMethod"]) }
            }),
            can_admin_merge: yes(&v["viewerCanMergeAsAdmin"]),
            can_auto_merge: yes(&v["viewerCanEnableAutoMerge"]),
        }
    });
    let t = &v["timelineItems"];
    Some(GithubDetail {
        body: text(&v["body"]),
        assoc: text(&v["authorAssociation"]),
        edited: !v["lastEditedAt"].is_null(),
        locked: yes(&v["locked"]),
        mine: yes(&v["viewerDidAuthor"]),
        can_update: yes(&v["viewerCanUpdate"]),
        can_close: yes(&v["viewerCanClose"]),
        can_reopen: yes(&v["viewerCanReopen"]),
        reactions: parse_reactions(&v["reactionGroups"]),
        timeline: parse_timeline(t, &parse_threads(&v["reviewThreads"])),
        next: next_page(t),
        pr,
        item,
        files: vec![],
    })
}

pub fn parse_diff(patch: &str) -> Vec<GithubLine> {
    let (mut old, mut new) = (0u32, 0u32);
    let mut out = vec![];
    for line in patch.lines() {
        if let Some(rest) = line.strip_prefix("@@") {
            // @@ -a,b +c,d @@ context
            let nums = |marker: char| {
                rest.split_whitespace()
                    .find(|t| t.starts_with(marker))
                    .and_then(|t| t[1..].split(',').next())
                    .and_then(|n| n.parse::<u32>().ok())
                    .unwrap_or(1)
            };
            (old, new) = (nums('-'), nums('+'));
            out.push(GithubLine { kind: GithubLineKind::Hunk, old: None, new: None, text: line.to_string() });
        } else if let Some(t) = line.strip_prefix('+') {
            out.push(GithubLine { kind: GithubLineKind::Add, old: None, new: Some(new), text: t.to_string() });
            new += 1;
        } else if let Some(t) = line.strip_prefix('-') {
            out.push(GithubLine { kind: GithubLineKind::Del, old: Some(old), new: None, text: t.to_string() });
            old += 1;
        } else if line.starts_with('\\') {
            continue; // "\ No newline at end of file"
        } else {
            let t = line.strip_prefix(' ').unwrap_or(line);
            out.push(GithubLine { kind: GithubLineKind::Ctx, old: Some(old), new: Some(new), text: t.to_string() });
            old += 1;
            new += 1;
        }
    }
    out
}

pub fn parse_files(files: &[Value]) -> Vec<GithubFile> {
    files
        .iter()
        .map(|f| GithubFile {
            path: text(&f["filename"]),
            status: text(&f["status"]),
            additions: count(&f["additions"]),
            deletions: count(&f["deletions"]),
            lines: parse_diff(f["patch"].as_str().unwrap_or("")),
            no_patch: f["patch"].is_null(),
        })
        .collect()
}

// ------------------------------------------------------------------------------------------------ search query

/// Split a search query into tokens, keeping `label:"two words"` together.
pub fn tokens(q: &str) -> Vec<String> {
    let (mut out, mut cur, mut quoted) = (vec![], String::new(), false);
    for c in q.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                cur.push(c);
            }
            c if c.is_whitespace() && !quoted => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// The state words of a query: `is:open`, `is:closed`, `is:merged`.
pub fn set_state(q: &str, state: &str) -> String {
    let mut t: Vec<String> = tokens(q).into_iter().filter(|t| !matches!(t.as_str(), "is:open" | "is:closed" | "is:merged")).collect();
    t.insert(0, format!("is:{state}"));
    t.join(" ")
}

pub fn state_of(q: &str) -> Option<String> {
    tokens(q).iter().find_map(|t| match t.as_str() {
        "is:open" => Some("open".to_string()),
        "is:closed" => Some("closed".to_string()),
        "is:merged" => Some("merged".to_string()),
        _ => None,
    })
}

/// The full GitHub search for a repository: scope qualifiers plus what the user typed.
pub fn scoped(repo: &str, kind: GithubKind, q: &str) -> String {
    let what = if kind == GithubKind::Issues { "is:issue" } else { "is:pr" };
    let q = q.trim();
    // Without an explicit sort GitHub ranks by best match, which is wrong for a plain list.
    let sort = if q.contains("sort:") { "" } else { " sort:created-desc" };
    format!("repo:{repo} {what} {q}{sort}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn status_reads_title_and_whether_it_is_open_closed_or_merged() {
        let open = json!({"title": "Fix it", "state": "open"});
        assert_eq!(parse_status(&open), Some(("Fix it".into(), GithubState::Open)));
        let closed = json!({"title": "Fix it", "state": "closed", "pull_request": {"merged_at": null}});
        assert_eq!(parse_status(&closed), Some(("Fix it".into(), GithubState::Closed)));
        let merged = json!({"title": "Fix it", "state": "closed", "pull_request": {"merged_at": "2026-10-01T10:00:00Z"}});
        assert_eq!(parse_status(&merged), Some(("Fix it".into(), GithubState::Merged)));
        assert_eq!(parse_status(&json!({"message": "Not Found"})), None);
    }

    #[test]
    fn the_state_is_replaced_in_place() {
        let q = "is:open label:bug label:\"good first issue\" author:me crash";
        assert_eq!(set_state(q, "closed"), "is:closed label:bug label:\"good first issue\" author:me crash");
    }

    #[test]
    fn search_is_scoped_and_sorted() {
        assert_eq!(scoped("a/b", GithubKind::Issues, " is:open "), "repo:a/b is:issue is:open sort:created-desc");
        assert_eq!(scoped("a/b", GithubKind::Pulls, "sort:updated-desc"), "repo:a/b is:pr sort:updated-desc");
    }

    #[test]
    fn diff_lines_are_numbered() {
        let lines = parse_diff("@@ -10,3 +10,4 @@ fn x\n a\n-b\n+c\n+d\n e\n\\ No newline at end of file");
        let nums: Vec<_> = lines.iter().map(|l| (l.kind, l.old, l.new)).collect();
        assert_eq!(
            nums,
            vec![
                (GithubLineKind::Hunk, None, None),
                (GithubLineKind::Ctx, Some(10), Some(10)),
                (GithubLineKind::Del, Some(11), None),
                (GithubLineKind::Add, None, Some(11)),
                (GithubLineKind::Add, None, Some(12)),
                (GithubLineKind::Ctx, Some(12), Some(13)),
            ]
        );
    }

    #[test]
    fn list_page_parses_issues_and_pulls() {
        let data = json!({
            "open": {"issueCount": 2}, "closed": {"issueCount": 5},
            "search": {"issueCount": 2, "pageInfo": {"hasNextPage": true, "endCursor": "abc"}, "nodes": [
                {"__typename": "Issue", "id": "I1", "number": 7, "title": "Crash", "state": "CLOSED", "stateReason": "NOT_PLANNED",
                 "url": "u", "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-02T00:00:00Z", "author": null,
                 "comments": {"totalCount": 3}, "labels": {"nodes": [{"id": "L", "name": "bug", "color": "d73a4a"}]},
                 "assignees": {"nodes": [{"login": "me"}]}, "milestone": null},
                {"__typename": "PullRequest", "id": "P1", "number": 8, "title": "Fix", "state": "MERGED", "isDraft": false, "merged": true,
                 "url": "u", "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-02T00:00:00Z", "author": {"login": "bob"},
                 "comments": {"totalCount": 0}, "reviewDecision": "APPROVED", "labels": {"nodes": []}, "assignees": {"nodes": []},
                 "headRefName": "fix", "baseRefName": "main", "milestone": null,
                 "commits": {"nodes": [{"commit": {"statusCheckRollup": {"state": "SUCCESS"}}}]}},
                null, {"__typename": "Repository"}
            ]}
        });
        let page = parse_page(&data);
        assert_eq!((page.total, page.open, page.closed, page.next.as_deref()), (2, 2, 5, Some("abc")));
        assert_eq!(page.items.len(), 2);
        let (i, p) = (&page.items[0], &page.items[1]);
        assert!(i.kind == GithubKind::Issues && i.state == GithubState::Closed && i.not_planned && i.author == "ghost");
        assert_eq!(i.labels[0].color, "#d73a4a");
        assert!(p.kind == GithubKind::Pulls && p.state == GithubState::Merged);
        assert_eq!((p.review.as_deref(), p.checks.as_deref(), p.head.as_str()), (Some("APPROVED"), Some("SUCCESS"), "fix"));
    }

    #[test]
    fn timeline_skips_unknown_events() {
        let t = json!({"nodes": [
            {"__typename": "MentionedEvent"},
            {"__typename": "LabeledEvent", "createdAt": "2026-01-01T00:00:00Z", "actor": {"login": "a"}, "label": {"name": "bug", "color": "ff0000"}},
            {"__typename": "IssueComment", "id": "C", "body": "hi", "createdAt": "2026-01-01T00:00:00Z", "lastEditedAt": null,
             "viewerDidAuthor": true, "viewerCanUpdate": true, "viewerCanDelete": true, "authorAssociation": "OWNER", "author": {"login": "a"},
             "reactionGroups": [{"content": "HEART", "viewerHasReacted": true, "reactors": {"totalCount": 2}}]},
            null
        ]});
        let entries = parse_timeline(&t, &HashMap::new());
        assert_eq!(entries.len(), 2);
        assert!(matches!(&entries[0], GithubEntry::Event { event: e } if e.what == "added" && e.label.as_ref().is_some_and(|l| l.name == "bug")));
        assert!(matches!(&entries[1], GithubEntry::Comment { comment: c } if c.reactions[0].count == 2));
    }

    #[test]
    fn a_thread_hangs_on_the_comment_that_started_it() {
        let data = json!({"repository": {"issueOrPullRequest": {
            "__typename": "PullRequest", "number": 8, "state": "OPEN", "headRef": null, "viewerCanClose": true,
            "reviewThreads": {"nodes": [{"id": "T", "isResolved": true, "viewerCanResolve": false, "viewerCanUnresolve": true,
                "viewerCanReply": true, "comments": {"nodes": [{"id": "C1"}]}}]},
            "timelineItems": {"nodes": [{"__typename": "PullRequestReview", "state": "COMMENTED", "comments": {"nodes": [
                {"id": "C1", "body": "why", "path": "a.rs", "replyTo": null},
                {"id": "C2", "body": "because", "path": "a.rs", "replyTo": {"id": "C1"}}
            ]}}]}
        }}});
        let detail = parse_detail(&data).unwrap();
        assert!(detail.can_close && !detail.can_reopen && !detail.pr.unwrap().head_exists);
        let GithubEntry::Review { review } = &detail.timeline[0] else { panic!("not a review") };
        let (root, reply) = (&review.comments[0], &review.comments[1]);
        assert_eq!(root.thread, Some(GithubThread { id: "T".into(), resolved: true, can_resolve: true, can_reply: true }));
        assert_eq!((reply.reply_to.as_deref(), &reply.thread), (Some("C1"), &None));
    }
}
