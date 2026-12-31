import { assert, test } from 'orca/testing'
import {
  blockerBelow,
  canBypass,
  canEnableAutoMerge,
  mergeableNow,
  mergedTogether,
  numbersOf,
  planOf,
  standingOf
} from './stack'
import { stackedPr, stackEntry } from './test/fixtures'

const BLOCKED = { mergeStateStatus: 'BLOCKED' }

test('merging one takes those below it that are not merged yet, and none above', () => {
  const { stack } = stackedPr(3, [stackEntry(1, { state: 'MERGED' }), stackEntry(2), stackEntry(3), stackEntry(4)])
  assert.deepEqual(planOf(stack!, 3), {
    baseRefName: 'main',
    pulls: [
      { number: 2, headOid: 'head2' },
      { number: 3, headOid: 'head3' }
    ]
  })
  assert.equal(numbersOf(mergedTogether(stack!, 4)), '#2, #3 and #4')
  assert.deepEqual(mergedTogether(stack!, 9), [])
})

test('GitHub calls each one clean, yet nothing above one that cannot merge is ready', () => {
  const blocked: [Parameters<typeof stackEntry>[1], string][] = [
    [{ state: 'CLOSED' }, 'Closed'],
    [{ isDraft: true }, 'Draft'],
    [{ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }, 'Conflicts'],
    [{ needsRebase: true }, 'Needs a rebase'],
    [{ needsRebase: null }, 'Checking'],
    [{ ...BLOCKED, checks: 'failure' }, 'Checks failing'],
    [{ ...BLOCKED, checks: 'pending' }, 'Checks running'],
    [{ ...BLOCKED, reviewDecision: 'CHANGES_REQUESTED' }, 'Changes requested'],
    [{ ...BLOCKED, reviewDecision: 'REVIEW_REQUIRED' }, 'Review required'],
    [{ mergeStateStatus: 'BEHIND' }, 'Out of date'],
    [{ mergeStateStatus: 'UNKNOWN' }, 'Checking'],
    [BLOCKED, 'Blocked']
  ]
  for (const [state, label] of blocked) {
    const pr = stackedPr(3, [stackEntry(1), stackEntry(2, state), stackEntry(3)])
    const stack = pr.stack!
    assert.equal(mergeableNow(pr), false, label)
    assert.equal(blockerBelow(stack, 3)?.entry.number, 2)
    assert.equal(blockerBelow(stack, 3)?.block.label, label)
    assert.deepEqual(
      stack.entries.map((entry) => standingOf(stack, entry).label),
      ['Ready', label, 'Waits for #2']
    )
  }
})

test('a check that fails without being required blocks nothing, and one blocked above does not count', () => {
  const unstable = stackEntry(1, { mergeStateStatus: 'UNSTABLE', checks: 'failure' })
  const pr = stackedPr(2, [unstable, stackEntry(2), stackEntry(3, BLOCKED)])
  assert.equal(mergeableNow(pr), true)
})

test('one that lacks commits of the one below is not ready itself', () => {
  assert.equal(mergeableNow(stackedPr(2, [stackEntry(1), stackEntry(2, { needsRebase: true })])), false)
})

test('the bypass is offered only on the lowest one left, where rules are what blocks', () => {
  const entries = [stackEntry(1, { state: 'MERGED' }), stackEntry(2, BLOCKED), stackEntry(3, BLOCKED)]
  assert.equal(canBypass(stackedPr(2, entries)), true)
  assert.equal(canBypass(stackedPr(3, entries)), false)
  const conflict = [stackEntry(1, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }), stackEntry(2)]
  assert.equal(canBypass(stackedPr(1, conflict)), false)
  assert.equal(canBypass(stackedPr(2, entries, { stack: null, mergeStateStatus: 'DIRTY' })), true)
})

test('auto-merge is offered on a stack that only waits, not on one GitHub refuses it for', () => {
  const above = stackEntry(2)
  assert.equal(canEnableAutoMerge(stackedPr(2, [stackEntry(1, BLOCKED), above])), true)
  // nothing to wait for
  assert.equal(canEnableAutoMerge(stackedPr(2, [stackEntry(1), above])), false)
  for (const state of [
    { isDraft: true },
    { state: 'CLOSED' as const },
    { mergeable: 'CONFLICTING' },
    { mergeStateStatus: 'UNKNOWN', mergeable: 'UNKNOWN' }
  ]) {
    assert.equal(canEnableAutoMerge(stackedPr(2, [stackEntry(1, { ...BLOCKED, ...state }), above])), false)
  }
  const late = stackEntry(2, { needsRebase: true })
  assert.equal(canEnableAutoMerge(stackedPr(2, [stackEntry(1, BLOCKED), late])), false)
})
