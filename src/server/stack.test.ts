import { assert, test } from 'orca/testing'
import type { StackPlan } from '../protocol.ts'
import { GhError } from './gh.ts'
import { outdatedIn, planChange, stackMerger, stackOf } from './stack.ts'

const plan: StackPlan = {
  baseRefName: 'main',
  pulls: [
    { number: 1, headOid: 'a' },
    { number: 2, headOid: 'b' }
  ]
}
const node = (number: number, headRefOid: string, state = 'OPEN') => ({
  pullRequest: { number, state, headRefOid, headRefName: `feat/${number}` }
})
const stack = { baseRefName: 'main', entries: { nodes: [node(1, 'a'), node(2, 'b'), node(3, 'c')] } }

/** GitHub holding `now` as the stack and giving `answers` to the merge calls, in order. */
function github(answers: (string | Error)[], now: unknown = stack) {
  const calls: string[][] = []
  const call = (args: string[]) => {
    calls.push(args)
    const next = answers.shift()
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? '')
  }
  const ask = (() => Promise.resolve({ repository: { pullRequest: { id: 'PR_2', stack: now } } })) as never
  return { merger: stackMerger(call, ask, () => Promise.resolve()), calls }
}
const merge = { method: 'SQUASH' as const, admin: false, plan }
const answer = (status: string, details: object) => JSON.stringify({ status, details })

test('a confirmed merge names its last commit and hands back the id to follow it with', async () => {
  const { merger, calls } = github([answer('pending', { message: 'Merge request enqueued.', uuid: 'u1' })])
  assert.deepEqual(await merger.start('acme/app', 2, merge), { status: 'pending', uuid: 'u1' })
  assert.ok(calls[0]!.includes('repos/acme/app/pulls/2/merge-async'))
  for (const field of ['sha=b', 'merge_method=squash', 'bypass_rules=false']) assert.ok(calls[0]!.includes(field))
})

test('nothing is asked of GitHub when the stack is no longer the one confirmed', async () => {
  const changed: [unknown, RegExp][] = [
    [null, /left its stack/],
    [{ ...stack, baseRefName: 'next' }, /now targets next/],
    [{ ...stack, entries: { nodes: [node(1, 'late'), node(2, 'b')] } }, /commits of #1 changed/],
    [{ ...stack, entries: { nodes: [node(1, 'a', 'MERGED'), node(2, 'b')] } }, /stack changed/],
    [{ ...stack, entries: { nodes: [node(1, 'a'), node(9, 'z'), node(2, 'b')] } }, /stack changed/]
  ]
  for (const [now, why] of changed) {
    const { merger, calls } = github([], now)
    await assert.rejects(merger.start('acme/app', 2, merge), why)
    await assert.rejects(merger.enableAutoMerge('acme/app', 2, 'SQUASH', plan), /Nothing was merged/)
    assert.equal(calls.length, 0)
  }
  assert.equal(planChange(plan, plan), null)
})

test("a refusal gives GitHub's reason, and a merge already on its way is followed", async () => {
  const refused = new GhError(
    'gh: HTTP 400',
    answer('failed', { message: 'Rules can only be bypassed at the bottom.' })
  )
  assert.deepEqual(await github([refused]).merger.start('acme/app', 2, merge), {
    status: 'failed',
    reason: 'Rules can only be bypassed at the bottom.'
  })
  const denied = new GhError('gh: Forbidden (HTTP 403)', JSON.stringify({ message: 'Forbidden', status: '403' }))
  assert.deepEqual(await github([denied]).merger.start('acme/app', 2, merge), { status: 'failed', reason: 'Forbidden' })
  const running = new GhError(
    'gh: HTTP 409',
    answer('pending', { uuid: 'u0', merge_method: 'squash', expected_head_sha: 'b', bypass_rules: false })
  )
  assert.deepEqual(await github([running]).merger.start('acme/app', 2, merge), { status: 'pending', uuid: 'u0' })
  const other = await github([running]).merger.start('acme/app', 2, { ...merge, method: 'MERGE' })
  assert.equal(other.status, 'failed')
})

test('an answer that is no refusal leaves the outcome unknown', async () => {
  const broken = new GhError('gh: Server Error (HTTP 502)', JSON.stringify({ message: 'Server Error' }))
  for (const lost of [broken, new GhError('gh timed out after 60000 ms'), '{}']) {
    const outcome = await github([lost]).merger.start('acme/app', 2, merge)
    assert.equal(outcome.status, 'unknown')
  }
  // once accepted, one failed read does not end the wait
  const { merger } = github([broken, answer('merged', { sha: 'm' })])
  assert.deepEqual(await merger.follow('acme/app', 2, 'u1'), { status: 'merged' })
})

test('an accepted merge is followed to its end, which can be a failure', async () => {
  const waiting = answer('pending', { message: 'Merge request is in progress.', uuid: 'u1' })
  const end = (last: string) => github([waiting, waiting, last]).merger.follow('acme/app', 2, 'u1')
  assert.deepEqual(await end(answer('merged', { sha: 'm' })), { status: 'merged' })
  assert.deepEqual(await end(answer('enqueued', { message: 'Queued.' })), { status: 'enqueued' })
  assert.deepEqual(await end(answer('failed', { message: 'Required status check is failing.' })), {
    status: 'failed',
    reason: 'Required status check is failing.'
  })
  assert.deepEqual(await github(Array(40).fill(waiting)).merger.follow('acme/app', 2, 'u1'), {
    status: 'pending',
    uuid: 'u1'
  })
})

test('the ones lacking commits of the one below are found, among the open ones', async () => {
  let sent: Record<string, unknown> = {}
  const ask = ((_: string, variables: Record<string, unknown>) => {
    sent = variables
    return Promise.resolve({ repository: { p0: { compare: { behindBy: 0 } }, p1: { compare: { behindBy: 2 } } } })
  }) as never
  const nodes = [node(1, 'a', 'MERGED'), node(2, 'b'), node(3, 'c'), node(4, 'd')]
  assert.deepEqual([...(await outdatedIn('acme/app', { entries: { nodes } }, ask))!], [4])
  assert.deepEqual(sent, {
    owner: 'acme',
    name: 'app',
    b0: 'refs/heads/feat/2',
    h0: 'c',
    b1: 'refs/heads/feat/3',
    h1: 'd'
  })
  const offline = (() => Promise.reject(new Error('offline'))) as never
  assert.equal(await outdatedIn('acme/app', { entries: { nodes } }, offline), null)
})

test('auto-merge covers the stack, tied to the commit confirmed, and goes the same way', async () => {
  const sent: { query: string; variables: object }[] = []
  const ask = ((query: string, variables: object) => {
    sent.push({ query, variables })
    return Promise.resolve({ repository: { pullRequest: { id: 'PR_2', stack } } })
  }) as never
  const merger = stackMerger(() => Promise.reject(new Error('no merge')), ask)
  assert.equal(await merger.enableAutoMerge('acme/app', 2, 'SQUASH', plan), 'Auto-merge enabled for #1 and #2')
  await merger.disableAutoMerge('PR_2')
  assert.deepEqual(sent[1]!.variables, { id: 'PR_2', method: 'SQUASH', head: 'b' })
  for (const { query } of sent.slice(1)) assert.match(query, /includeStack: true/)
})

test('the checks of a stack are counted as on the page of each one: a cancelled run fails nothing', () => {
  const read = (state: string, ...runs: string[]) => {
    const contexts = {
      checkRunCountsByState: runs.map((state) => ({ state, count: 1 })),
      statusContextCountsByState: []
    }
    const commits = { nodes: [{ commit: { statusCheckRollup: { state, contexts } } }] }
    const nodes = [{ pullRequest: { ...node(1, 'a').pullRequest, commits } }]
    return stackOf({ stack: { size: 1, baseRefName: 'main', entries: { nodes } } }, new Set())!.entries[0]!.checks
  }
  assert.equal(read('FAILURE', 'CANCELLED', 'SUCCESS'), 'success')
  assert.equal(read('FAILURE', 'TIMED_OUT', 'IN_PROGRESS'), 'failure')
  assert.equal(read('PENDING', 'SUCCESS', 'QUEUED'), 'pending')
})
