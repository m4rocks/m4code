//! GitHub through the user's own `gh` CLI, the same way m4code runs the user's own `claude`: `gh` owns the login,
//! the tokens and Enterprise hosts, so m4code stores no credentials. Every call is blocking and meant for a
//! background thread. Request bodies go in as JSON on stdin, so user-written markdown never meets argument quoting.

use std::io::Write;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use std::path::PathBuf;
use std::process::{Command, Stdio};

use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrKind {
    /// `gh` is not installed.
    NoCli,
    /// `gh` is installed but not logged in (or the token expired).
    SignedOut,
    /// The folder has no GitHub remote.
    NotGithub,
    Other,
}

#[derive(Clone, Debug)]
pub struct Error {
    pub kind: ErrKind,
    pub msg: String,
}

impl Error {
    pub(super) fn other(msg: impl Into<String>) -> Self {
        Self { kind: ErrKind::Other, msg: msg.into() }
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.msg)
    }
}

/// `gh` on PATH, or where the usual installers put it (a GUI-launched macOS app has a minimal PATH).
pub fn locate() -> Option<PathBuf> {
    crate::platform::find_executable("gh").or_else(|| {
        ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "C:\\Program Files\\GitHub CLI\\gh.exe"]
            .into_iter()
            .map(PathBuf::from)
            .find(|p| p.is_file())
    })
}

pub use crate::protocol::github::GithubRepoRef as RepoRef;

impl RepoRef {
    /// A repository on github.com named `owner/name`.
    pub fn on_github(full: &str) -> Option<Self> {
        let (owner, name) = full.split_once('/')?;
        Some(Self { owner: owner.into(), name: name.into(), url: format!("https://github.com/{full}"), host: None })
    }

    pub fn full(&self) -> String {
        format!("{}/{}", self.owner, self.name)
    }
}

/// Tokens `gh` handed out, per host (`None` is github.com), and when it was asked: a host with no login is asked
/// again after `MISS_FOR`. In memory only.
type Tokens = Vec<(Option<String>, Option<String>, Instant)>;
static TOKENS: Mutex<Tokens> = Mutex::new(Vec::new());
const MISS_FOR: Duration = Duration::from_secs(60);
/// How long reads use a login before asking `gh` which account is active now.
const HIT_FOR: Duration = Duration::from_secs(60);

/// A `gh` bound to one working folder (and Enterprise host, if any).
#[derive(Clone, Debug)]
pub struct Gh {
    pub exe: PathBuf,
    pub cwd: PathBuf,
    pub host: Option<String>,
}

fn classify(stderr: &str) -> ErrKind {
    let s = stderr.to_lowercase();
    if s.contains("gh auth login") || s.contains("bad credentials") || s.contains("http 401") || s.contains("authentication token") {
        ErrKind::SignedOut
    } else if s.contains("none of the git remotes") || s.contains("not a git repository") || s.contains("no git remotes") {
        ErrKind::NotGithub
    } else {
        ErrKind::Other
    }
}

impl Gh {
    pub fn new(exe: PathBuf, cwd: PathBuf) -> Self {
        Self { exe, cwd, host: None }
    }

    /// Run `gh <args>`; returns stdout. GraphQL errors arrive as JSON on stdout with a non-zero exit, so both
    /// streams are searched for the message.
    fn run(&self, args: &[&str], stdin: Option<&str>) -> Result<String, Error> {
        let mut cmd = Command::new(&self.exe);
        cmd.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        if let Some(cwd) = Some(&self.cwd).filter(|c| c.is_dir()) {
            cmd.current_dir(cwd);
        }
        cmd.env("GH_PROMPT_DISABLED", "1").env("NO_COLOR", "1").env("GH_NO_UPDATE_NOTIFIER", "1");
        crate::platform::no_window(&mut cmd);
        crate::platform::with_login_path(&mut cmd);
        let mut child = cmd.spawn().map_err(|e| Error {
            kind: if e.kind() == std::io::ErrorKind::NotFound { ErrKind::NoCli } else { ErrKind::Other },
            msg: format!("could not run gh: {e}"),
        })?;
        if let Some(mut pipe) = child.stdin.take()
            && let Some(text) = stdin {
                let _ = pipe.write_all(text.as_bytes());
            }
        let out = child.wait_with_output().map_err(|e| Error::other(e.to_string()))?;
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        if out.status.success() {
            return Ok(stdout);
        }
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
        let msg = graphql_errors(&stdout).filter(|m| !m.is_empty()).unwrap_or_else(|| {
            let e = stderr.trim();
            if e.is_empty() { stdout.trim().to_string() } else { e.to_string() }
        });
        Err(Error { kind: classify(&format!("{stderr}\n{msg}")), msg })
    }

    fn api(&self, args: &[&str], stdin: Option<&str>) -> Result<String, Error> {
        let mut all = vec!["api"];
        if let Some(h) = &self.host {
            all.extend(["--hostname", h.as_str()]);
        }
        all.extend_from_slice(args);
        self.run(&all, stdin)
    }

    /// The login `gh` holds for this host, asked for once and kept in memory only (never written anywhere).
    /// A write asks again: `gh auth switch` leaves the old login valid, and a comment must not go out under it.
    fn token(&self, fresh: bool) -> Option<String> {
        let cached = TOKENS.lock().ok()?.iter().find(|(h, _, _)| *h == self.host).map(|(_, t, at)| (t.clone(), *at));
        match cached {
            Some((Some(t), at)) if !fresh && at.elapsed() < HIT_FOR => return Some(t),
            Some((None, at)) if at.elapsed() < MISS_FOR => return None,
            _ => {}
        }
        let mut args = vec!["auth", "token"];
        if let Some(h) = &self.host {
            args.extend(["--hostname", h.as_str()]);
        }
        let token = self.run(&args, None).ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
        let mut known = TOKENS.lock().ok()?;
        known.retain(|(h, _, _)| *h != self.host);
        known.push((self.host.clone(), token.clone(), Instant::now()));
        token
    }

    fn forget_token(&self) {
        if let Ok(mut t) = TOKENS.lock() {
            t.retain(|(h, _, _)| *h != self.host);
        }
    }

    /// Straight to the GitHub API over one pooled connection, skipping a `gh` process per call. `None` means "ask
    /// `gh` instead": no token, a rejected token, or (only when `safe`, i.e. nothing was changed) a failed request.
    fn fast(&self, method: &str, path: &str, body: Option<&str>, safe: bool) -> Option<Result<String, Error>> {
        static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
        let token = self.token(!safe)?;
        let path = path.trim_start_matches('/');
        let url = match (&self.host, path) {
            (None, p) => format!("https://api.github.com/{p}"),
            (Some(h), "graphql") => format!("https://{h}/api/graphql"),
            (Some(h), p) => format!("https://{h}/api/v3/{p}"),
        };
        let agent = AGENT.get_or_init(|| ureq::Agent::config_builder().http_status_as_error(false).timeout_global(Some(Duration::from_secs(60))).build().into());
        let request = ureq::http::Request::builder()
            .method(method)
            .uri(url)
            .header("Authorization", format!("Bearer {token}"))
            .header("User-Agent", "m4code")
            .header("Accept", "application/vnd.github+json")
            .header("Content-Type", "application/json")
            .body(body.unwrap_or_default().to_string())
            .ok()?;
        let mut response = match agent.run(request) {
            Ok(r) => r,
            Err(e) => return if safe { None } else { Some(Err(Error::other(format!("request to GitHub failed: {e}")))) },
        };
        let status = response.status().as_u16();
        if status == 401 {
            self.forget_token();
            // A read falls back to `gh`, which asks again; a write is never sent twice, so it reports the failure.
            return if safe { None } else { Some(Err(Error { kind: ErrKind::SignedOut, msg: "GitHub rejected the saved sign-in; nothing was changed.".into() })) };
        }
        let text = match response.body_mut().read_to_string() {
            Ok(t) => t,
            Err(e) => return if safe { None } else { Some(Err(Error::other(format!("could not read GitHub's answer: {e}")))) },
        };
        if status < 300 {
            return Some(Ok(text));
        }
        let msg = graphql_errors(&text).filter(|m| !m.is_empty()).or_else(|| serde_json::from_str::<Value>(&text).ok().and_then(|v| v["message"].as_str().map(str::to_string))).unwrap_or_else(|| format!("HTTP {status}"));
        Some(Err(Error { kind: classify(&msg), msg }))
    }

    /// Run a GraphQL query or mutation; returns its `data`.
    pub fn graphql(&self, query: &str, vars: Value) -> Result<Value, Error> {
        let body = json!({ "query": query, "variables": vars }).to_string();
        let safe = !query.trim_start().starts_with("mutation");
        let text = match self.fast("POST", "graphql", Some(&body), safe) {
            Some(r) => r?,
            None => self.api(&["graphql", "--input", "-"], Some(&body))?,
        };
        let mut v: Value = serde_json::from_str(&text).map_err(|e| Error::other(format!("unexpected answer from gh: {e}")))?;
        if let Some(m) = graphql_errors(&text).filter(|m| !m.is_empty()) {
            return Err(Error { kind: classify(&m), msg: m });
        }
        Ok(v["data"].take())
    }

    /// REST call (`method` is GET, POST, PUT, PATCH or DELETE). An empty answer (204) is `Value::Null`.
    pub fn rest(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Error> {
        let mut args = vec!["-X", method, path];
        let text = body.map(|b| b.to_string());
        if text.is_some() {
            args.extend(["--input", "-"]);
        }
        let out = match self.fast(method, path, text.as_deref(), method == "GET") {
            Some(r) => r?,
            None => self.api(&args, text.as_deref())?,
        };
        if out.trim().is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(&out).map_err(|e| Error::other(format!("unexpected answer from gh: {e}")))
    }

    /// The title and state GitHub holds for an issue or pull request.
    pub fn item_status(&self, repo: &RepoRef, number: u32) -> Result<(String, crate::protocol::github::GithubState), Error> {
        let answer = self.rest("GET", &format!("repos/{}/issues/{number}", repo.full()), None)?;
        super::model::parse_status(&answer).ok_or_else(|| Error::other("unexpected answer from GitHub"))
    }

    /// `gh pr checkout <n>` in this folder.
    pub fn checkout(&self, number: u32) -> Result<(), Error> {
        self.run(&["pr", "checkout", &number.to_string()], None).map(drop)
    }

    /// Which GitHub repository this folder is (resolved by `gh` from the git remotes).
    pub fn repo(&self) -> Result<RepoRef, Error> {
        let text = self.run(&["repo", "view", "--json", "nameWithOwner,url"], None)?;
        let v: Value = serde_json::from_str(&text).map_err(|e| Error::other(e.to_string()))?;
        let url = v["url"].as_str().unwrap_or_default().to_string();
        let (owner, name) = v["nameWithOwner"].as_str().and_then(|n| n.split_once('/')).ok_or_else(|| Error::other("no repository"))?;
        let host = url.split("://").nth(1).and_then(|r| r.split('/').next()).filter(|h| *h != "github.com").map(str::to_string);
        Ok(RepoRef { owner: owner.into(), name: name.into(), url, host })
    }
}

/// Messages of a GraphQL `errors` array, joined; `None` when the text has none.
fn graphql_errors(text: &str) -> Option<String> {
    let v: Value = serde_json::from_str(text).ok()?;
    let errors = v.get("errors")?.as_array()?;
    Some(errors.iter().filter_map(|e| e["message"].as_str()).collect::<Vec<_>>().join("; "))
}

// ---------------------------------------------------------------------------------------------------------- queries

pub const REPO_QUERY: &str = "query($owner:String!,$name:String!){
  viewer{login}
  repository(owner:$owner,name:$name){
    id nameWithOwner url isPrivate viewerPermission hasIssuesEnabled
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed deleteBranchOnMerge autoMergeAllowed
    defaultBranchRef{name}
  }
}";

pub const CHOICES_QUERY: &str = "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  labels(first:100,orderBy:{field:NAME,direction:ASC}){nodes{id name color}}
  assignableUsers(first:100){nodes{id login}}
  milestones(first:50,states:OPEN,orderBy:{field:DUE_DATE,direction:ASC}){nodes{id number title}}
}}";

/// The branch of a pull request, as it is at the moment something is done to it.
pub const HEAD_QUERY: &str = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){
  pullRequest(number:$number){headRefName headRefOid headRef{id target{oid}} headRepository{id defaultBranchRef{name}}}
}}";

/// `$q` is the search, `$qa` / `$qb` the same search with `is:open` / `is:closed` (for the tab counts).
pub const LIST_QUERY: &str = "query($q:String!,$qa:String!,$qb:String!,$after:String){
  open:search(query:$qa,type:ISSUE,first:1){issueCount}
  closed:search(query:$qb,type:ISSUE,first:1){issueCount}
  search(query:$q,type:ISSUE,first:30,after:$after){
    issueCount pageInfo{hasNextPage endCursor}
    nodes{
      __typename
      ... on Issue{id number title state stateReason url createdAt updatedAt author{login} comments{totalCount}
        labels(first:10){nodes{id name color}} assignees(first:5){nodes{login}} milestone{id number title}}
      ... on PullRequest{id number title state isDraft merged url createdAt updatedAt author{login} comments{totalCount}
        reviewDecision labels(first:10){nodes{id name color}} assignees(first:5){nodes{login}} headRefName baseRefName
        milestone{id number title} commits(last:1){nodes{commit{statusCheckRollup{state}}}}}
    }
  }
}";

const REACTIONS: &str = "reactionGroups{content viewerHasReacted reactors{totalCount}}";
const TIMELINE: &str = "timelineItems(first:100,after:$after){ totalCount pageInfo{hasNextPage endCursor} nodes{ ...T } }";

fn detail_query() -> String {
    format!(
        "query($owner:String!,$name:String!,$number:Int!,$after:String){{
 viewer{{login}}
 repository(owner:$owner,name:$name){{
  issueOrPullRequest(number:$number){{
   __typename
   ... on Issue{{
     id number title body url state stateReason createdAt updatedAt lastEditedAt locked viewerDidAuthor viewerCanUpdate viewerCanClose viewerCanReopen
     author{{login}} authorAssociation
     labels(first:50){{nodes{{id name color}}}} assignees(first:20){{nodes{{id login}}}} milestone{{id number title}}
     {REACTIONS}
     {TIMELINE}
   }}
   ... on PullRequest{{
     id number title body url state createdAt updatedAt lastEditedAt locked viewerDidAuthor viewerCanUpdate viewerCanClose viewerCanReopen
     author{{login}} authorAssociation
     labels(first:50){{nodes{{id name color}}}} assignees(first:20){{nodes{{id login}}}} milestone{{id number title}}
     {REACTIONS}
     isDraft merged mergedAt mergeable mergeStateStatus reviewDecision baseRefName headRefName headRefOid isCrossRepository
     headRepository{{nameWithOwner}} headRef{{id}} viewerCanDeleteHeadRef viewerCanUpdateBranch additions deletions changedFiles
     mergedBy{{login}}
     viewerCanMergeAsAdmin viewerCanEnableAutoMerge viewerCanDisableAutoMerge
     autoMergeRequest{{enabledBy{{login}} mergeMethod}}
     reviewRequests(first:20){{nodes{{requestedReviewer{{... on User{{login}} ... on Team{{name}}}}}}}}
     latestOpinionatedReviews(first:20){{nodes{{state author{{login}}}}}}
     reviewThreads(first:100){{nodes{{id isResolved viewerCanResolve viewerCanUnresolve viewerCanReply comments(first:1){{nodes{{id}}}}}}}}
     commitCount: commits{{totalCount}}
     lastCommit: commits(last:1){{nodes{{commit{{oid statusCheckRollup{{state contexts(first:60){{totalCount nodes{{__typename
       ... on CheckRun{{name status conclusion detailsUrl}} ... on StatusContext{{context state targetUrl}}}}}}}}}}}}}}
     {TIMELINE}
   }}
  }}
 }}
}}
fragment T on PullRequestTimelineItems {{
  __typename
  ... on IssueComment{{id body createdAt lastEditedAt viewerDidAuthor viewerCanUpdate viewerCanDelete authorAssociation author{{login}} {REACTIONS}}}
  ... on LabeledEvent{{createdAt actor{{login}} label{{name color}}}}
  ... on UnlabeledEvent{{createdAt actor{{login}} label{{name color}}}}
  ... on AssignedEvent{{createdAt actor{{login}} assignee{{... on User{{login}} ... on Bot{{login}}}}}}
  ... on UnassignedEvent{{createdAt actor{{login}} assignee{{... on User{{login}} ... on Bot{{login}}}}}}
  ... on ClosedEvent{{createdAt actor{{login}}}}
  ... on ReopenedEvent{{createdAt actor{{login}}}}
  ... on RenamedTitleEvent{{createdAt actor{{login}} previousTitle currentTitle}}
  ... on MilestonedEvent{{createdAt actor{{login}} milestoneTitle}}
  ... on DemilestonedEvent{{createdAt actor{{login}} milestoneTitle}}
  ... on LockedEvent{{createdAt actor{{login}}}}
  ... on UnlockedEvent{{createdAt actor{{login}}}}
  ... on CrossReferencedEvent{{createdAt actor{{login}} source{{__typename ... on Issue{{number title repository{{nameWithOwner}}}} ... on PullRequest{{number title repository{{nameWithOwner}}}}}}}}
  ... on PullRequestCommit{{commit{{oid abbreviatedOid messageHeadline committedDate author{{name user{{login}}}}}}}}
  ... on PullRequestReview{{id state body createdAt viewerDidAuthor authorAssociation author{{login}}
    comments(first:30){{nodes{{id replyTo{{id}} body path line originalLine diffHunk createdAt author{{login}} outdated}}}}}}
  ... on MergedEvent{{createdAt actor{{login}} mergeRefName}}
  ... on ReadyForReviewEvent{{createdAt actor{{login}}}}
  ... on ConvertToDraftEvent{{createdAt actor{{login}}}}
  ... on ReviewRequestedEvent{{createdAt actor{{login}} requestedReviewer{{... on User{{login}} ... on Team{{name}}}}}}
  ... on ReviewRequestRemovedEvent{{createdAt actor{{login}} requestedReviewer{{... on User{{login}} ... on Team{{name}}}}}}
  ... on HeadRefDeletedEvent{{createdAt actor{{login}} headRefName}}
  ... on HeadRefForcePushedEvent{{createdAt actor{{login}}}}
  ... on ReviewDismissedEvent{{createdAt actor{{login}}}}
}}"
    )
}

pub fn detail_query_text() -> &'static str {
    static Q: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    Q.get_or_init(detail_query)
}

pub const M_CREATE_PR: &str = "mutation($repo:ID!,$base:String!,$head:String!,$title:String!,$body:String,$draft:Boolean){createPullRequest(input:{repositoryId:$repo,baseRefName:$base,headRefName:$head,title:$title,body:$body,draft:$draft}){pullRequest{number}}}";

/// Files of a pull request (REST: GraphQL does not expose patches), up to `pages` x 100.
pub fn pull_files(gh: &Gh, repo: &RepoRef, number: u32, pages: u32) -> Result<Vec<Value>, Error> {
    let mut all = vec![];
    for page in 1..=pages {
        let path = format!("repos/{}/pulls/{number}/files?per_page=100&page={page}", repo.full());
        let v = gh.rest("GET", &path, None)?;
        let batch = v.as_array().cloned().unwrap_or_default();
        let done = batch.len() < 100;
        all.extend(batch);
        if done {
            break;
        }
    }
    Ok(all)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graphql_errors_and_classification() {
        let text = r#"{"data":null,"errors":[{"message":"a"},{"message":"b"}]}"#;
        assert_eq!(graphql_errors(text).as_deref(), Some("a; b"));
        assert_eq!(classify("To get started with GitHub CLI, please run:  gh auth login"), ErrKind::SignedOut);
        assert_eq!(classify("none of the git remotes configured for this repository point to a known GitHub host"), ErrKind::NotGithub);
        assert_eq!(classify("boom"), ErrKind::Other);
    }
}
