const ACTOR = 'author { login avatarUrl(size: 48) }'
const REACTIONS = 'reactionGroups { content reactors { totalCount } viewerHasReacted }'

const LINKED_FIELDS = 'number title url state repository { nameWithOwner }'

/** The timeline events issues and pull requests share. */
export const SHARED_EVENTS = `... on IssueComment { id ${ACTOR} bodyHTML createdAt url ${REACTIONS} }
        ... on LabeledEvent { id createdAt actor { login } label { name } }
        ... on UnlabeledEvent { id createdAt actor { login } label { name } }
        ... on AssignedEvent { id createdAt actor { login } assignee { ... on User { login } } }
        ... on RenamedTitleEvent { id createdAt actor { login } previousTitle currentTitle }
        ... on ReopenedEvent { id createdAt actor { login } }
        ... on CrossReferencedEvent { id createdAt actor { login } source { ... on Issue { title url number } ... on PullRequest { title url number } } }`

const REPOSITORY_FIELDS = `nameWithOwner
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed
    viewerDefaultMergeMethod`

/** Read alike by the header and the light probe: GitHub leaves `updatedAt` as it was when auto-merge changes. */
export const AUTO_MERGE_FIELDS = 'autoMergeRequest { mergeMethod enabledBy { login } }'

/**
 * The stack of a PR, read alike by the header and the light probe so both fingerprint it the same.
 * The rollup selects `contexts` as they do, without which its state can differ.
 */
export const STACK_FIELDS = `stack { size baseRefName entries(first: 50) { nodes { pullRequest {
        number title state isDraft headRefOid headRefName mergeable mergeStateStatus reviewDecision
        commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 0) {
          totalCount checkRunCountsByState { state count } statusContextCountsByState { state count }
        } } } } }
      } } } }
      stackAutoMerge: autoMergeRequest(includeStack: true) { mergeMethod enabledBy { login } pullRequest { number } }
      viewerCanEnableStackAutoMerge: viewerCanEnableAutoMerge(includeStack: true)`

/** What the header and the status card draw, small enough to answer in one quick round trip. */
const HEADER_FIELDS = `id number title url state isDraft createdAt updatedAt headRefOid
      ${ACTOR}
      bodyHTML
      ${REACTIONS}
      baseRefName headRefName headRepository { nameWithOwner }
      additions deletions changedFiles
      commits { totalCount }
      mergeable mergeStateStatus reviewDecision
      viewerCanUpdate viewerCanMergeAsAdmin
      ${AUTO_MERGE_FIELDS}
      ${STACK_FIELDS}
      mergedAt mergedBy { login }
      labels(first: 20) { nodes { name color } }
      assignees(first: 10) { nodes { login } }
      reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { login } ... on Team { name } } } }
      closingIssuesReferences(first: 10) { nodes { ${LINKED_FIELDS} stateReason } }
      latestOpinionatedReviews(first: 20) { nodes { state author { login } } }
      lastCommit: commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 100) { nodes {
        __typename
        ... on CheckRun { name status conclusion detailsUrl checkSuite { workflowRun { workflow { name } } } }
        ... on StatusContext { context state targetUrl description }
      } } } } } }`

/** The heavy part: review threads and the timeline. */
const CONVERSATION_FIELDS = `reviewThreads(first: 100) { nodes { id isResolved isOutdated path line comments(first: 50) { nodes {
        id ${ACTOR} bodyHTML createdAt diffHunk pullRequestReview { id } ${REACTIONS}
      } } } }
      timelineItems(last: 150) { nodes {
        __typename
        ${SHARED_EVENTS}
        ... on PullRequestReview { id ${ACTOR} bodyHTML state createdAt: submittedAt url ${REACTIONS} }
        ... on PullRequestCommit { id commit { oid abbreviatedOid messageHeadline committedDate url author { user { login avatarUrl(size: 48) } name } } }
        ... on HeadRefForcePushedEvent { id createdAt actor { login } beforeCommit { abbreviatedOid } afterCommit { abbreviatedOid } }
        ... on ReviewRequestedEvent { id createdAt actor { login } requestedReviewer { ... on User { login } ... on Team { name } } }
        ... on ReadyForReviewEvent { id createdAt actor { login } }
        ... on ConvertToDraftEvent { id createdAt actor { login } }
        ... on MergedEvent { id createdAt actor { login } commit { abbreviatedOid } mergeRefName }
        ... on ClosedEvent { id createdAt actor { login } }
        ... on HeadRefDeletedEvent { id createdAt actor { login } }
        ... on AutoMergeEnabledEvent { id createdAt actor { login } }
        ... on AutoMergeDisabledEvent { id createdAt actor { login } }
      } }`

/** One round trip for everything the Conversation tab shows. */
export const PULL_REQUEST_QUERY = `
query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    ${REPOSITORY_FIELDS}
    pullRequest(number: $number) {
      ${HEADER_FIELDS}
      ${CONVERSATION_FIELDS}
    }
  }
}`

/**
 * A branch's PR in one round trip, for the first paint of a worktree: open PRs first, as `gh pr view`
 * picks them, then the latest closed or merged one by number only. GitHub matches the branch name
 * in forks too, so only the newest open PR carries its full page, and only on a feature branch: a
 * fork's conversation on a shared name such as `main` is not worth fetching on every probe, and a
 * PR merged from `main` long ago is not the work of whoever has it checked out now.
 */
export const branchQuery = (featureBranch: boolean) => `
query ($owner: String!, $name: String!, $head: String!) {
  repository(owner: $owner, name: $name) {
    ${REPOSITORY_FIELDS}
    defaultBranchRef { name }
    open: pullRequests(headRefName: $head, states: [OPEN], first: 5, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { number headRepository { nameWithOwner } }
    }
    ${
      featureBranch
        ? `newest: pullRequests(headRefName: $head, states: [OPEN], first: 1, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { ${HEADER_FIELDS} ${CONVERSATION_FIELDS} }
    }
    latest: pullRequests(headRefName: $head, first: 5, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { number headRepository { nameWithOwner } }
    }`
        : ''
    }
  }
}`

/** An issue with its conversation and the pull requests that close it, in one round trip. */
export const ISSUE_QUERY = `
query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issue(number: $number) {
      id number title url state stateReason createdAt
      ${ACTOR}
      bodyHTML
      ${REACTIONS}
      labels(first: 20) { nodes { name color } }
      assignees(first: 10) { nodes { login avatarUrl(size: 48) } }
      closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { ${LINKED_FIELDS} isDraft } }
      timelineItems(last: 150) { nodes {
        __typename
        ${SHARED_EVENTS}
        ... on ClosedEvent { id createdAt actor { login } stateReason closer { ... on PullRequest { title url number } ... on Commit { abbreviatedOid url } } }
        ... on ConnectedEvent { id createdAt actor { login } subject { ... on PullRequest { title url number } } }
      } }
    }
  }
}`
