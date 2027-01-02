import { assert, test } from 'orca/testing'
import { lightFrom, PROBE_QUERY, prober } from './probe.ts'
import { branchQuery } from './query.ts'

const state = {
  updatedAt: '2026-01-01T00:00:00Z',
  state: 'OPEN',
  isDraft: false,
  headRefOid: 'abc',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: null
}
const lastCommit = { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] }

test('a header page and the light probe fingerprint an unchanged PR the same way', () => {
  // the header's `commits` only counts them: the rollup lives under its `lastCommit` alias
  const header = lightFrom({ ...state, commits: { totalCount: 2 }, lastCommit })
  const probe = lightFrom({ ...state, commits: lastCommit })
  assert.equal(header.rollup, 'SUCCESS')
  assert.equal(header.fingerprint, probe.fingerprint)
})

test('the probe reads the rollup in the shape the header does', () => {
  // without `contexts`, GitHub can answer SUCCESS for a commit the header calls FAILURE
  assert.match(PROBE_QUERY, /statusCheckRollup \{ state contexts\(/)
})

test('a default branch asks only for its open PRs', () => {
  // a PR merged from `main` long ago would otherwise show in every checkout of `main`
  assert.ok(!/latest:|newest:/.test(branchQuery(false)))
  assert.match(branchQuery(true), /latest:/)
})

/** A GitHub answering a branch lookup from `answer`, counting the lookups. */
function remoteGitHub(answer: (branch: string) => unknown) {
  const asked: string[] = []
  const lookup = (async (repo: string, branch: string) => {
    asked.push(`${repo}@${branch}`)
    return answer(branch)
  }) as never
  return { probe: prober(lookup), asked }
}

test("a remote workspace's branch finds its pull request without a folder, and asks again only once stale", async () => {
  const light = lightFrom({ ...state, commits: lastCommit })
  const { probe, asked } = remoteGitHub(() => ({
    located: { repo: 'acme/app', number: 8 },
    repo: 'acme/app',
    light,
    page: null
  }))
  const found = await probe.remote('acme/app', 'feat/ssh', false)
  assert.equal(found.status, 'found')
  assert.equal(found.status === 'found' && found.number, 8)
  assert.equal(found.status === 'found' && found.fingerprint, light.fingerprint)
  await probe.remote('acme/app', 'feat/ssh', false)
  assert.deepEqual(asked, ['acme/app@feat/ssh'])
})

test('a remote branch without a pull request still names its repository, so its list shows', async () => {
  const { probe } = remoteGitHub((branch) => ({
    located: { repo: null, reason: 'No pull request for this branch.', branch },
    repo: 'acme/app',
    light: null,
    page: null
  }))
  const none = await probe.remote('acme/app', 'feat/none', false)
  assert.equal(none.status, 'none')
  assert.equal(none.repo, 'acme/app')
  assert.equal(none.branch, 'feat/none')
})

test('a remote lookup GitHub refuses says why and waits out the interval instead of retrying', async () => {
  const { probe, asked } = remoteGitHub(() => {
    throw new Error('Could not resolve to a Repository')
  })
  const first = await probe.remote('acme/gone', 'feat/x', false)
  assert.equal(first.status, 'none')
  assert.match(first.status === 'none' ? first.reason : '', /Could not resolve/)
  await probe.remote('acme/gone', 'feat/x', false)
  assert.equal(asked.length, 1)
})

test('what changes in the rest of a stack changes the fingerprint, alike for a header page and the probe', () => {
  const stackWith = (mergeStateStatus: string) => ({
    stack: { size: 2, entries: { nodes: [{ pullRequest: { state: 'OPEN', headRefOid: 'below', mergeStateStatus } }] } },
    stackAutoMerge: null,
    viewerCanEnableStackAutoMerge: true
  })
  const probe = (mergeStateStatus: string) =>
    lightFrom({ ...state, ...stackWith(mergeStateStatus), commits: lastCommit }).fingerprint
  const header = lightFrom({ ...state, ...stackWith('CLEAN'), commits: { totalCount: 2 }, lastCommit })
  assert.equal(header.fingerprint, probe('CLEAN'))
  assert.notEqual(probe('CLEAN'), probe('BLOCKED'))
})

test('mergeability is waited for only where GitHub computes it: never above a conflict', () => {
  const entry = (headRefOid: string, mergeable: string) => ({
    pullRequest: {
      state: 'OPEN',
      headRefOid,
      mergeable,
      mergeStateStatus: mergeable === 'UNKNOWN' ? 'UNKNOWN' : 'DIRTY'
    }
  })
  const read = (headRefOid: string, ...nodes: object[]) =>
    lightFrom({ ...state, headRefOid, stack: { entries: { nodes } }, commits: lastCommit })
  const stack = [entry('a', 'UNKNOWN'), entry('b', 'CONFLICTING'), entry('c', 'UNKNOWN')]
  const waits = (oid: string) => read(oid, ...stack).stacked.map(({ computing }) => computing)
  assert.deepEqual(waits('b'), [true, false])
  assert.equal(read('b', ...stack).aboveConflict, false)
  assert.equal(read('c', ...stack).aboveConflict, true)
  assert.equal(read('a', ...stack).aboveConflict, false)
})

test('auto-merge turned on or off makes the page stale, alike for a header page and the probe', () => {
  // GitHub leaves `updatedAt` as it was when auto-merge changes
  const autoMergeRequest = { mergeMethod: 'SQUASH', enabledBy: { login: 'octocat' } }
  const probe = (autoMergeRequest: object | null) =>
    lightFrom({ ...state, commits: lastCommit, autoMergeRequest }).fingerprint
  const header = lightFrom({ ...state, commits: { totalCount: 2 }, lastCommit, autoMergeRequest })
  assert.equal(header.fingerprint, probe(autoMergeRequest))
  assert.notEqual(probe(autoMergeRequest), probe(null))
  assert.ok(PROBE_QUERY.includes('autoMergeRequest { mergeMethod enabledBy { login } }'))
})
