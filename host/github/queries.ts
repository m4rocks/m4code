/** The GraphQL the GitHub pane sends. */

/** How many files one REST page of a pull request holds. */
export const PULL_FILES_PAGE = 100;

export const REPO_QUERY = `query($owner:String!,$name:String!){
  viewer{login}
  repository(owner:$owner,name:$name){
    id nameWithOwner url isPrivate viewerPermission hasIssuesEnabled
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed deleteBranchOnMerge autoMergeAllowed
    defaultBranchRef{name}
  }
}`;

export const CHOICES_QUERY = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  labels(first:100,orderBy:{field:NAME,direction:ASC}){nodes{id name color}}
  assignableUsers(first:100){nodes{id login}}
  milestones(first:50,states:OPEN,orderBy:{field:DUE_DATE,direction:ASC}){nodes{id number title}}
}}`;

/** The branch of a pull request, as it is at the moment something is done to it. */
export const HEAD_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){
  pullRequest(number:$number){headRefName headRefOid headRef{id target{oid}} headRepository{id defaultBranchRef{name}}}
}}`;

/** `$q` is the search, `$qa` / `$qb` the same search with `is:open` / `is:closed` (for the tab counts). */
export const LIST_QUERY = `query($q:String!,$qa:String!,$qb:String!,$after:String){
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
}`;

export const M_CREATE_PR = `mutation($repo:ID!,$base:String!,$head:String!,$title:String!,$body:String,$draft:Boolean){createPullRequest(input:{repositoryId:$repo,baseRefName:$base,headRefName:$head,title:$title,body:$body,draft:$draft}){pullRequest{number}}}`;

const REACTIONS = `reactionGroups{content viewerHasReacted reactors{totalCount}}`;
const TIMELINE = `timelineItems(first:100,after:$after){ totalCount pageInfo{hasNextPage endCursor} nodes{ ...T } }`;

export const DETAIL_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){
 viewer{login}
 repository(owner:$owner,name:$name){
  issueOrPullRequest(number:$number){
   __typename
   ... on Issue{
     id number title body url state stateReason createdAt updatedAt lastEditedAt locked viewerDidAuthor viewerCanUpdate viewerCanClose viewerCanReopen
     author{login} authorAssociation
     labels(first:50){nodes{id name color}} assignees(first:20){nodes{id login}} milestone{id number title}
     ${REACTIONS}
     ${TIMELINE}
   }
   ... on PullRequest{
     id number title body url state createdAt updatedAt lastEditedAt locked viewerDidAuthor viewerCanUpdate viewerCanClose viewerCanReopen
     author{login} authorAssociation
     labels(first:50){nodes{id name color}} assignees(first:20){nodes{id login}} milestone{id number title}
     ${REACTIONS}
     isDraft merged mergedAt mergeable mergeStateStatus reviewDecision baseRefName headRefName headRefOid isCrossRepository
     headRepository{nameWithOwner} headRef{id} viewerCanDeleteHeadRef viewerCanUpdateBranch additions deletions changedFiles
     mergedBy{login}
     viewerCanMergeAsAdmin viewerCanEnableAutoMerge viewerCanDisableAutoMerge
     autoMergeRequest{enabledBy{login} mergeMethod}
     reviewRequests(first:20){nodes{requestedReviewer{... on User{login} ... on Team{name}}}}
     latestOpinionatedReviews(first:20){nodes{state author{login}}}
     reviewThreads(first:100){nodes{id isResolved viewerCanResolve viewerCanUnresolve viewerCanReply comments(first:1){nodes{id}}}}
     commitCount: commits{totalCount}
     lastCommit: commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:60){totalCount nodes{__typename
       ... on CheckRun{name status conclusion detailsUrl} ... on StatusContext{context state targetUrl}}}}}}}
     ${TIMELINE}
   }
  }
 }
}
fragment T on PullRequestTimelineItems {
  __typename
  ... on IssueComment{id body createdAt lastEditedAt viewerDidAuthor viewerCanUpdate viewerCanDelete authorAssociation author{login} ${REACTIONS}}
  ... on LabeledEvent{createdAt actor{login} label{name color}}
  ... on UnlabeledEvent{createdAt actor{login} label{name color}}
  ... on AssignedEvent{createdAt actor{login} assignee{... on User{login} ... on Bot{login}}}
  ... on UnassignedEvent{createdAt actor{login} assignee{... on User{login} ... on Bot{login}}}
  ... on ClosedEvent{createdAt actor{login}}
  ... on ReopenedEvent{createdAt actor{login}}
  ... on RenamedTitleEvent{createdAt actor{login} previousTitle currentTitle}
  ... on MilestonedEvent{createdAt actor{login} milestoneTitle}
  ... on DemilestonedEvent{createdAt actor{login} milestoneTitle}
  ... on LockedEvent{createdAt actor{login}}
  ... on UnlockedEvent{createdAt actor{login}}
  ... on CrossReferencedEvent{createdAt actor{login} source{__typename ... on Issue{number title repository{nameWithOwner}} ... on PullRequest{number title repository{nameWithOwner}}}}
  ... on PullRequestCommit{commit{oid abbreviatedOid messageHeadline committedDate author{name user{login}}}}
  ... on PullRequestReview{id state body createdAt viewerDidAuthor authorAssociation author{login}
    comments(first:30){nodes{id replyTo{id} body path line originalLine diffHunk createdAt author{login} outdated}}}
  ... on MergedEvent{createdAt actor{login} mergeRefName}
  ... on ReadyForReviewEvent{createdAt actor{login}}
  ... on ConvertToDraftEvent{createdAt actor{login}}
  ... on ReviewRequestedEvent{createdAt actor{login} requestedReviewer{... on User{login} ... on Team{name}}}
  ... on ReviewRequestRemovedEvent{createdAt actor{login} requestedReviewer{... on User{login} ... on Team{name}}}
  ... on HeadRefDeletedEvent{createdAt actor{login} headRefName}
  ... on HeadRefForcePushedEvent{createdAt actor{login}}
  ... on ReviewDismissedEvent{createdAt actor{login}}
}`;
