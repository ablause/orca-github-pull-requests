// What the status card says in one line, and what each row of a stack says while a merge is confirmed.
import type { PullRequest, Stack, StackEntry, Unpushed } from '../protocol'
import {
  BLOCKED,
  type Block,
  blockerBelow,
  blockOf,
  CHECKING,
  concernBelow,
  concernOf,
  mergeableNow,
  mergedTogether,
  ownEntry
} from '../stack'
import type { IconName } from '../web/icon'
import { plural, type Tone } from './format'

const labelOf = ({ entry, concern }: { entry: StackEntry; concern: Block }) => `${concern.label} on #${entry.number}`

/** What the merge of `number` does to one row, and the problem it goes ahead with. */
export function confirmedAs(stack: Stack, entry: StackEntry, number: number): Block[] {
  const problem = blockOf(entry) ?? concernOf(entry)
  if (!mergedTogether(stack, number).includes(entry)) {
    return [entry.state === 'CLOSED' && problem ? problem : { tone: 'neutral', label: 'Stays open' }]
  }
  return [{ tone: 'success', label: 'Will merge' }, ...(problem ? [problem] : [])]
}

/** The one line a reader needs first: what stands between this PR and its merge, worst first. */
export function summaryOf(
  pr: PullRequest,
  unpushed: Unpushed | null,
  unpushedBelow: { number: number }[]
): { tone: Tone; icon: IconName; label: string } {
  const failing = pr.checks.filter((c) => c.status === 'failure').length
  const running = pr.checks.filter((c) => c.status === 'pending' || c.status === 'queued').length
  const unresolved = pr.threads.filter((t) => !t.isResolved).length
  if (pr.state === 'MERGED')
    return { tone: 'done', icon: 'gitMerge', label: `Merged${pr.mergedBy ? ` by ${pr.mergedBy}` : ''}` }
  if (pr.state === 'CLOSED') return { tone: 'danger', icon: 'gitPullRequestClosed', label: 'Closed without merging' }
  if (pr.isDraft) return { tone: 'neutral', icon: 'gitPullRequestDraft', label: 'Draft' }
  if (pr.mergeable === 'CONFLICTING') return { tone: 'danger', icon: 'circleAlert', label: 'Merge conflicts' }
  if (failing) return { tone: 'danger', icon: 'circleX', label: `${plural(failing, 'check')} failing` }
  if (pr.reviewDecision === 'CHANGES_REQUESTED')
    return { tone: 'danger', icon: 'circleAlert', label: 'Changes requested' }
  const below = pr.stack && blockerBelow(pr.stack, pr.number)
  const concern = pr.stack && !below ? concernBelow(pr.stack, pr.number) : null
  if (concern?.concern.tone === 'danger') return { ...concern.concern, icon: 'circleX', label: labelOf(concern) }
  // before what a push starts again: an update of the branch, the checks, a review
  if (unpushed)
    return {
      tone: 'warning',
      icon: 'circleAlert',
      label: unpushed.commits === null && !unpushed.changes ? 'Maybe unpushed' : 'Unpushed work'
    }
  if (unpushedBelow[0])
    return { tone: 'warning', icon: 'circleAlert', label: `Unpushed work in #${unpushedBelow[0].number}` }
  if (below?.block.label === CHECKING)
    return { tone: 'neutral', icon: 'loaderCircle', label: `Checking #${below.entry.number}` }
  if (below) {
    const reason = below.block.label === BLOCKED ? 'branch rules' : below.block.label.toLowerCase()
    const label = `Blocked by #${below.entry.number}: ${reason}`
    return { tone: 'warning', icon: 'circleAlert', label }
  }
  if (ownEntry(pr)?.needsRebase) return { tone: 'warning', icon: 'circleAlert', label: 'Needs a rebase' }
  if (pr.mergeStateStatus === 'BEHIND') return { tone: 'warning', icon: 'circleAlert', label: 'Out of date with base' }
  if (pr.stackUnread) return { tone: 'warning', icon: 'circleAlert', label: 'Stack not read' }
  if (concern) return { ...concern.concern, icon: 'circleAlert', label: labelOf(concern) }
  if (running) return { tone: 'warning', icon: 'loaderCircle', label: `${plural(running, 'check')} running` }
  if (pr.reviewDecision === 'REVIEW_REQUIRED') return { tone: 'warning', icon: 'circleDot', label: 'Review required' }
  if (unresolved)
    return { tone: 'warning', icon: 'messageSquare', label: plural(unresolved, 'unresolved conversation') }
  if (mergeableNow(pr)) return { tone: 'success', icon: 'circleCheck', label: 'Ready to merge' }
  if (pr.mergeable === 'UNKNOWN' || ownEntry(pr)?.needsRebase === null)
    return { tone: 'neutral', icon: 'loaderCircle', label: 'Checking mergeability' }
  return { tone: 'warning', icon: 'circleAlert', label: 'Blocked by branch rules' }
}
