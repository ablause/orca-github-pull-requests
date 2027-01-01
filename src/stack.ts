// What a GitHub stack means for a merge, read the same way by the panel and by the worker.
import type { PullRequest, Stack, StackEntry, StackPlan } from './protocol'
import type { Tone } from './ui/format'

const MERGEABLE = new Set(['CLEAN', 'HAS_HOOKS', 'UNSTABLE'])

/** GitHub has not told yet whether the pull request can merge. */
export const CHECKING = 'Checking'
/** GitHub blocks it without a check or a review to name. */
export const BLOCKED = 'Blocked'

export type Block = { tone: Tone; label: string }

/** The pull requests GitHub merges along with this one, itself last: those below it that are not merged yet. */
export function mergedTogether(stack: Stack, number: number): StackEntry[] {
  const own = stack.entries.findIndex((entry) => entry.number === number)
  return stack.entries.slice(0, own + 1).filter((entry) => entry.state !== 'MERGED')
}

export function planOf(stack: Stack, number: number): StackPlan {
  return {
    baseRefName: stack.baseRefName,
    pulls: mergedTogether(stack, number).map(({ number, headOid }) => ({ number, headOid }))
  }
}

/** What keeps one pull request of a stack from merging, whatever the others are; null when nothing does. */
export function blockOf(entry: StackEntry): Block | null {
  if (entry.state === 'CLOSED') return { tone: 'danger', label: 'Closed' }
  if (entry.isDraft) return { tone: 'neutral', label: 'Draft' }
  if (entry.mergeable === 'CONFLICTING') return { tone: 'danger', label: 'Conflicts' }
  if (entry.needsRebase) return { tone: 'warning', label: 'Needs a rebase' }
  if (entry.needsRebase === null) return { tone: 'neutral', label: CHECKING }
  if (MERGEABLE.has(entry.mergeStateStatus)) return null
  if (entry.checks === 'failure') return { tone: 'danger', label: 'Checks failing' }
  if (entry.reviewDecision === 'CHANGES_REQUESTED') return { tone: 'danger', label: 'Changes requested' }
  if (entry.mergeStateStatus === 'BEHIND') return { tone: 'warning', label: 'Out of date' }
  if (entry.checks === 'pending') return { tone: 'warning', label: 'Checks running' }
  if (entry.reviewDecision === 'REVIEW_REQUIRED') return { tone: 'warning', label: 'Review required' }
  if (entry.mergeStateStatus === 'UNKNOWN') return { tone: 'neutral', label: CHECKING }
  return { tone: 'warning', label: BLOCKED }
}

/** What is wrong with a pull request that GitHub would merge all the same, for lack of a rule against it. */
export function concernOf(entry: StackEntry): Block | null {
  if (entry.state !== 'OPEN' || blockOf(entry)) return null
  if (entry.checks === 'failure') return { tone: 'danger', label: 'Checks failing' }
  if (entry.reviewDecision === 'CHANGES_REQUESTED') return { tone: 'danger', label: 'Changes requested' }
  if (entry.checks === 'pending') return { tone: 'warning', label: 'Checks running' }
  if (entry.reviewDecision === 'REVIEW_REQUIRED') return { tone: 'warning', label: 'Review required' }
  return null
}

/** The lowest pull request that keeps this one from merging: the one to unblock first. */
export function blockerBelow(stack: Stack, number: number): { entry: StackEntry; block: Block } | null {
  for (const entry of mergedTogether(stack, number)) {
    const block = entry.number === number ? null : blockOf(entry)
    if (block) return { entry, block }
  }
  return null
}

/** The worst problem this merge would bring along from below without GitHub stopping it, the lowest one first. */
export function concernBelow(stack: Stack, number: number): { entry: StackEntry; concern: Block } | null {
  const concerns = mergedTogether(stack, number).flatMap((entry) => {
    const concern = entry.number === number ? null : concernOf(entry)
    return concern ? [{ entry, concern }] : []
  })
  return concerns.find(({ concern }) => concern.tone === 'danger') ?? concerns[0] ?? null
}

/** How a pull request of the stack stands: never ready while one below it is not. */
export function standingOf(stack: Stack, entry: StackEntry): Block {
  if (entry.state === 'MERGED') return { tone: 'done', label: 'Merged' }
  const own = blockOf(entry) ?? concernOf(entry)
  if (own) return own
  const blocker = blockerBelow(stack, entry.number)
  if (blocker) return { tone: 'neutral', label: `Waits for #${blocker.entry.number}` }
  const below = concernBelow(stack, entry.number)
  return below ? { tone: 'neutral', label: `See #${below.entry.number}` } : { tone: 'success', label: 'Ready' }
}

export const ownEntry = (pr: PullRequest): StackEntry | null =>
  pr.stack?.entries.find((entry) => entry.number === pr.number) ?? null

/** Part of what the page says about the stack could not be read: it is worth asking again. */
export const unsure = (pr: PullRequest): boolean =>
  Boolean(pr.stackUnread) || (pr.stack?.entries.some((entry) => entry.needsRebase === null) ?? false)

/** It merges others along, and which ones is not known: nothing can be confirmed. */
const hidesOthers = (pr: PullRequest) => pr.stackUnread === 'stacked'

/** GitHub would take the merge now, with every pull request it brings along. */
export function mergeableNow(pr: PullRequest): boolean {
  if (hidesOthers(pr) || !MERGEABLE.has(pr.mergeStateStatus)) return false
  if (!pr.stack) return true
  const own = ownEntry(pr)
  return own?.needsRebase === false && blockerBelow(pr.stack, pr.number) === null
}

/** What waiting never solves: GitHub refuses auto-merge on a stack that holds one of these. */
const needsWork = (entry: StackEntry) =>
  entry.state === 'CLOSED' ||
  entry.isDraft ||
  entry.needsRebase !== false ||
  entry.mergeable !== 'MERGEABLE' ||
  entry.mergeStateStatus === 'UNKNOWN'

export function canEnableAutoMerge(pr: PullRequest): boolean {
  if (!pr.autoMergeAllowed || hidesOthers(pr) || pr.isDraft || mergeableNow(pr)) return false
  if (!pr.stack) return true
  const together = mergedTogether(pr.stack, pr.number)
  return pr.stack.viewerCanEnableAutoMerge && together.length > 0 && !together.some(needsWork)
}

/** In a stack, GitHub bypasses the rules only for the lowest pull request not merged yet. */
export function canBypass(pr: PullRequest): boolean {
  if (!pr.viewerCanMergeAsAdmin || hidesOthers(pr) || pr.isDraft || mergeableNow(pr)) return false
  if (!pr.stack) return true
  return mergedTogether(pr.stack, pr.number).length === 1 && ['BLOCKED', 'BEHIND'].includes(pr.mergeStateStatus)
}

/** "#7, #8 and #9". */
export function numbersOf(pulls: { number: number }[]): string {
  const names = pulls.map(({ number }) => `#${number}`)
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '')
}
