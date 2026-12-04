import { assert, test } from 'orca/testing'
import { lightFrom, PROBE_QUERY } from './probe.ts'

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
