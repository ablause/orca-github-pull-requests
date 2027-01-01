import { assert, test } from 'orca/testing'
import { standingOf } from '../stack'
import { stackedPr, stackEntry } from '../test/fixtures'
import { confirmedAs, summaryOf } from './summary'

const failing = { mergeStateStatus: 'UNSTABLE', checks: 'failure' as const }
const headline = (...args: Parameters<typeof stackedPr>) => {
  const { label, tone } = summaryOf(stackedPr(...args), null, [])
  return [label, tone]
}

test('the headline names a problem below that GitHub lets through, the worst one first', () => {
  const running = stackEntry(1, { mergeStateStatus: 'UNSTABLE', checks: 'pending' })
  assert.deepEqual(headline(2, [stackEntry(1, failing), stackEntry(2)]), ['Checks failing on #1', 'danger'])
  assert.deepEqual(headline(2, [running, stackEntry(2)]), ['Checks running on #1', 'warning'])
  assert.deepEqual(headline(3, [running, stackEntry(2, failing), stackEntry(3)]), ['Checks failing on #2', 'danger'])
  assert.deepEqual(headline(2, [stackEntry(1, { reviewDecision: 'CHANGES_REQUESTED' }), stackEntry(2)]), [
    'Changes requested on #1',
    'danger'
  ])
  // one that blocks the merge comes before one that does not, and one above changes nothing
  const draft = stackEntry(2, { isDraft: true })
  assert.deepEqual(headline(3, [stackEntry(1, failing), draft, stackEntry(3)])[0], 'Blocked by #2: draft')
  assert.deepEqual(headline(1, [stackEntry(1), stackEntry(2, failing)]), ['Ready to merge', 'success'])
})

test('the confirmation keeps the problem of each one it merges in sight', () => {
  const { stack } = stackedPr(2, [stackEntry(1, failing), stackEntry(2), stackEntry(3, failing)])
  const shown = stack!.entries.map((entry) => confirmedAs(stack!, entry, 2).map(({ label }) => label))
  assert.deepEqual(shown, [['Will merge', 'Checks failing'], ['Will merge'], ['Stays open']])
  assert.equal(standingOf(stack!, stack!.entries[0]!).tone, 'danger')
})

test('a closed pull request the merge leaves out still reads as closed', () => {
  const { stack } = stackedPr(1, [stackEntry(1), stackEntry(2, { state: 'CLOSED' }), stackEntry(3)])
  const shown = stack!.entries.map((entry) => confirmedAs(stack!, entry, 1).map(({ label }) => label))
  assert.deepEqual(shown, [['Will merge'], ['Closed'], ['Stays open']])
})

test('a stack GitHub did not describe is said, never passed off as a pull request alone', () => {
  const pr = stackedPr(2, [stackEntry(1), stackEntry(2)], { stack: null, stackUnread: 'stacked' })
  assert.equal(summaryOf(pr, null, []).label, 'Stack not read')
  assert.equal(summaryOf({ ...pr, stackUnread: 'unknown' }, null, []).label, 'Stack not read')
  assert.equal(summaryOf({ ...pr, stackUnread: null }, null, []).label, 'Ready to merge')
})
