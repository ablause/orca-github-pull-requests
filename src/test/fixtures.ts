import type { InboxItem, PullRequest, StackEntry } from '../protocol'

export function inboxItem(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    kind: 'pr',
    repo: 'acme/app',
    number: 42,
    title: 'feat: add the thing',
    url: 'https://github.com/acme/app/pull/42',
    author: 'octocat',
    updatedAt: new Date().toISOString(),
    state: 'OPEN',
    stateReason: null,
    comments: 1,
    isDraft: false,
    headRefName: 'feat/thing',
    sameRepo: true,
    checks: 'failure',
    reviewDecision: null,
    inOrca: true,
    ...overrides
  }
}

export function stackEntry(number: number, overrides: Partial<StackEntry> = {}): StackEntry {
  return {
    number,
    title: `feat: part ${number}`,
    state: 'OPEN',
    isDraft: false,
    headOid: `head${number}`,
    headRefName: `feat/${number}`,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    checks: 'success',
    needsRebase: false,
    ...overrides
  }
}

/** A pull request of the stack made of `entries`, the bottom one first; it stands as its own entry does. */
export function stackedPr(number: number, entries: StackEntry[], overrides: Partial<PullRequest> = {}): PullRequest {
  const own = entries.find((entry) => entry.number === number)!
  return {
    id: `id${number}`,
    repo: 'acme/app',
    number,
    headRefName: own.headRefName,
    headOid: own.headOid,
    state: own.state,
    isDraft: own.isDraft,
    mergeable: own.mergeable,
    mergeStateStatus: own.mergeStateStatus,
    viewerCanMergeAsAdmin: true,
    autoMergeAllowed: true,
    autoMerge: null,
    reviewDecision: own.reviewDecision,
    checks: [],
    threads: [],
    stackUnread: null,
    stack: { size: entries.length, baseRefName: 'main', entries, autoMerge: null, viewerCanEnableAutoMerge: true },
    ...overrides
  } as PullRequest
}
