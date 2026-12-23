//! The GitHub pane's wire types: the repository a folder belongs to, a page of issues or pull requests, and one
//! item's detail (its timeline, checks and changed files). `export_all` writes them to `src/protocol/`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Writes this module's types to `src/protocol/` (`just protocol`).
pub fn export_all() -> Result<(), ts_rs::ExportError> {
    GithubKind::export_all()?;
    GithubState::export_all()?;
    GithubLabel::export_all()?;
    GithubUser::export_all()?;
    GithubMilestone::export_all()?;
    GithubChoices::export_all()?;
    GithubMergeMethod::export_all()?;
    GithubVerdict::export_all()?;
    GithubChange::export_all()?;
    GithubItem::export_all()?;
    GithubPage::export_all()?;
    GithubRepoRef::export_all()?;
    GithubRepoInfo::export_all()?;
    GithubRepo::export_all()?;
    GithubReaction::export_all()?;
    GithubComment::export_all()?;
    GithubThread::export_all()?;
    GithubReviewComment::export_all()?;
    GithubReview::export_all()?;
    GithubEvent::export_all()?;
    GithubCommit::export_all()?;
    GithubEntry::export_all()?;
    GithubCheck::export_all()?;
    GithubReviewer::export_all()?;
    GithubAutoMerge::export_all()?;
    GithubPr::export_all()?;
    GithubLineKind::export_all()?;
    GithubLine::export_all()?;
    GithubFile::export_all()?;
    GithubDetail::export_all()?;
    AttachedGithub::export_all()?;
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum GithubKind {
    Issues,
    Pulls,
}

/// An issue is never merged; a pull request is `closed` or `merged`, never open-and-closed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum GithubState {
    Open,
    Closed,
    Merged,
}

/// A GitHub issue or pull request attached to a session (from live tool calls or the host).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AttachedGithub {
    /// `owner/name` of another repository; `None` means the session's own repository.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub repo: Option<String>,
    pub pull: bool,
    pub number: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub state: Option<GithubState>,
}

#[cfg(test)]
impl AttachedGithub {
    /// Whether this entry names the same item. GitHub repository slugs ignore case.
    pub fn matches(&self, repo: Option<&str>, pull: bool, number: u32) -> bool {
        let same_repo = match (self.repo.as_deref(), repo) {
            (None, None) => true,
            (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
            _ => false,
        };
        same_repo && self.pull == pull && self.number == number
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubLabel {
    pub id: String,
    pub name: String,
    /// `#rrggbb`, ready to draw.
    pub color: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubUser {
    pub id: String,
    pub login: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubMilestone {
    pub id: String,
    pub number: u32,
    pub title: String,
}

/// One row of the list, which is also the header of a detail.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubItem {
    pub kind: GithubKind,
    pub id: String,
    pub number: u32,
    pub title: String,
    pub state: GithubState,
    /// Closed as "not planned" (issues only).
    pub not_planned: bool,
    pub draft: bool,
    pub url: String,
    pub author: String,
    /// Unix seconds.
    pub created: i64,
    pub updated: i64,
    pub comments: u32,
    pub labels: Vec<GithubLabel>,
    pub assignees: Vec<GithubUser>,
    pub milestone: Option<GithubMilestone>,
    /// `APPROVED` / `CHANGES_REQUESTED` / `REVIEW_REQUIRED`.
    pub review: Option<String>,
    /// `SUCCESS` / `FAILURE` / `PENDING` / `EXPECTED` of the last commit.
    pub checks: Option<String>,
    pub head: String,
    pub base: String,
}

/// One page of a search, with the open and closed counts of the same search for the two tabs.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubPage {
    pub items: Vec<GithubItem>,
    pub total: usize,
    pub open: usize,
    pub closed: usize,
    /// Cursor for the next page; `None` on the last one.
    pub next: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepoRef {
    pub owner: String,
    pub name: String,
    pub url: String,
    /// The GitHub Enterprise host; `None` for github.com.
    pub host: Option<String>,
}

/// What the viewer may do in the repository; the pane hides what they cannot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepoInfo {
    pub id: String,
    pub private: bool,
    /// The signed-in login.
    pub viewer: String,
    /// `ADMIN` / `MAINTAIN` / `WRITE` / `TRIAGE` / `READ`.
    pub permission: String,
    pub issues_enabled: bool,
    pub allow_merge: bool,
    pub allow_squash: bool,
    pub allow_rebase: bool,
    pub delete_branch_on_merge: bool,
    pub allow_auto_merge: bool,
    pub default_branch: String,
    /// Triage and up may label, assign and comment.
    pub can_triage: bool,
    /// Write and up may merge.
    pub can_write: bool,
}

/// `github.repo`: the repository of a folder, its permissions, and the branch that folder has out.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepo {
    pub repo: GithubRepoRef,
    pub info: GithubRepoInfo,
    pub branch: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubReaction {
    /// GitHub's name for it: `THUMBS_UP`, `HEART`, ...
    pub content: String,
    pub count: u32,
    pub mine: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubComment {
    pub id: String,
    pub author: String,
    /// `OWNER` / `MEMBER` / `COLLABORATOR` / `CONTRIBUTOR` / ...
    pub assoc: String,
    pub body: String,
    pub created: i64,
    pub edited: bool,
    pub can_edit: bool,
    pub can_delete: bool,
    pub reactions: Vec<GithubReaction>,
}

/// A conversation on a line of the diff.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubThread {
    pub id: String,
    pub resolved: bool,
    /// The viewer may resolve it, or open it again.
    pub can_resolve: bool,
    pub can_reply: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubReviewComment {
    pub id: String,
    /// The comment this one answers; `None` starts a thread.
    pub reply_to: Option<String>,
    /// The thread a comment started, when GitHub named it (the first 100 of a pull request).
    pub thread: Option<GithubThread>,
    pub author: String,
    pub created: i64,
    pub body: String,
    pub path: String,
    pub line: Option<u32>,
    /// The last lines of the hunk the comment sits on.
    pub hunk: String,
    pub outdated: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubReview {
    pub author: String,
    /// `APPROVED` / `CHANGES_REQUESTED` / `COMMENTED` / `DISMISSED` / `PENDING`.
    pub state: String,
    pub body: String,
    pub created: i64,
    pub comments: Vec<GithubReviewComment>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubEvent {
    pub actor: String,
    /// A sentence the pane shows as it is: "added", "closed this", ...
    pub what: String,
    pub label: Option<GithubLabel>,
    pub created: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubCommit {
    pub short: String,
    pub headline: String,
    pub author: String,
    pub created: i64,
}

/// One row of the conversation, in the order GitHub made it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum GithubEntry {
    Comment { comment: GithubComment },
    Event { event: GithubEvent },
    Review { review: GithubReview },
    Commit { commit: GithubCommit },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubCheck {
    pub name: String,
    /// `SUCCESS` / `FAILURE` / `PENDING` / `NEUTRAL` / `SKIPPED` / `ERROR` / ...
    pub result: String,
    pub url: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubReviewer {
    pub who: String,
    /// `APPROVED` / `CHANGES_REQUESTED` / `COMMENTED` / `DISMISSED` / `PENDING`.
    pub state: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubAutoMerge {
    pub who: String,
    /// `MERGE` / `SQUASH` / `REBASE`.
    pub method: String,
}

/// What only a pull request has: its branches, its size, and whether it can merge.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubPr {
    pub merged_by: Option<String>,
    /// `MERGEABLE` / `CONFLICTING` / `UNKNOWN`.
    pub mergeable: String,
    /// `CLEAN` / `BLOCKED` / `BEHIND` / `DIRTY` / `UNSTABLE` / `DRAFT` / `UNKNOWN`.
    pub merge_state: String,
    pub head_oid: String,
    pub head_repo: String,
    pub cross_repo: bool,
    /// The head branch is still there. Deleted after a merge, it can be restored.
    pub head_exists: bool,
    pub can_delete_branch: bool,
    pub can_update_branch: bool,
    pub additions: u32,
    pub deletions: u32,
    pub files: u32,
    pub commits: u32,
    /// Reviewers asked for a review who have not answered yet.
    pub requested: Vec<String>,
    pub reviews: Vec<GithubReviewer>,
    pub checks: Vec<GithubCheck>,
    pub auto_merge: Option<GithubAutoMerge>,
    pub can_admin_merge: bool,
    pub can_auto_merge: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum GithubLineKind {
    Hunk,
    Add,
    Del,
    Ctx,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubLine {
    pub kind: GithubLineKind,
    pub old: Option<u32>,
    pub new: Option<u32>,
    pub text: String,
}

/// One changed file of a pull request, with the patch split into drawable lines.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubFile {
    pub path: String,
    /// `added` / `modified` / `removed` / `renamed`, as REST spells it.
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
    pub lines: Vec<GithubLine>,
    /// GitHub leaves the patch out of binary and very large files.
    pub no_patch: bool,
}

/// `github.detail`: the item, its conversation, and for a pull request what it would take to merge.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubDetail {
    pub item: GithubItem,
    pub body: String,
    /// The author's association with the repository.
    pub assoc: String,
    pub edited: bool,
    pub locked: bool,
    /// The viewer wrote it.
    pub mine: bool,
    pub can_update: bool,
    pub can_close: bool,
    /// False for a merged pull request, and for a closed one whose branch is gone.
    pub can_reopen: bool,
    pub reactions: Vec<GithubReaction>,
    pub timeline: Vec<GithubEntry>,
    pub next: Option<String>,
    pub pr: Option<GithubPr>,
    /// Empty for an issue, and for a pull request whose files GitHub would not hand over.
    pub files: Vec<GithubFile>,
}

/// `github.choices`: what the labels, people and milestone pickers offer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GithubChoices {
    pub labels: Vec<GithubLabel>,
    /// Who can be assigned, or asked for a review.
    pub people: Vec<GithubUser>,
    pub milestones: Vec<GithubMilestone>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum GithubMergeMethod {
    Merge,
    Squash,
    Rebase,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum GithubVerdict {
    Approve,
    RequestChanges,
}

/// `github.change`: one thing done to an issue or pull request. `head` is the commit the user was looking at, so a
/// push that lands in between is never merged or approved unseen.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum GithubChange {
    Comment { body: String },
    EditComment { id: String, body: String },
    DeleteComment { id: String },
    /// `subject` is the node id of the item or of a comment on it.
    React { subject: String, content: String, on: bool },
    Rename { title: String },
    Describe { body: String },
    Close { not_planned: bool },
    Reopen,
    Lock { on: bool },
    /// The whole new set, by name.
    Labels { names: Vec<String> },
    /// The whole new set, by login.
    Assignees { logins: Vec<String> },
    /// By number; `None` takes the item out of its milestone.
    Milestone { number: Option<u32> },
    Reviewers { add: Vec<String>, remove: Vec<String> },
    Draft { id: String, on: bool },
    Review { verdict: GithubVerdict, body: String, head: String },
    /// A comment on a line of the diff; `old` is the side before the change.
    LineComment { path: String, line: u32, old: bool, body: String, head: String },
    Reply { thread: String, body: String },
    Resolve { thread: String, on: bool },
    Merge { method: GithubMergeMethod, head: String },
    /// Merge once GitHub's requirements are met; `None` takes that back.
    AutoMerge { id: String, method: Option<GithubMergeMethod> },
    /// Merge the base branch into the pull request's.
    UpdateBranch { head: String },
    DeleteBranch,
    RestoreBranch,
    /// Run the failed GitHub Actions jobs of this commit again.
    RerunChecks { head: String },
}
