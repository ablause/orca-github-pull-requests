import { assert, test } from 'orca/testing'
import type { PullRequest } from '../protocol.ts'
import { stackedPr, stackEntry } from '../test/fixtures.ts'
import { pullRequestCache } from './cache.ts'

test('a page whose stack was not read in full is asked again by itself, a whole one is kept', async () => {
  const pages = [
    stackedPr(2, [stackEntry(1), stackEntry(2, { needsRebase: null })]),
    stackedPr(2, [stackEntry(1), stackEntry(2)])
  ]
  let now = 0
  let asked = 0
  const fetch = (() => {
    asked++
    return Promise.resolve({ page: pages.shift() as PullRequest, raw: { headRefOid: 'x' } })
  }) as never
  const cache = pullRequestCache(
    () => JSON.stringify({ headRefOid: 'x', rollup: null }),
    fetch,
    () => now
  )
  const read = async () => (await cache('acme/app', 2)).pr.stack!.entries[1]!.needsRebase
  assert.equal(await read(), null)
  assert.equal(await read(), null)
  assert.equal(asked, 1)
  now = 20_000
  assert.equal(await read(), false)
  now = 600_000
  assert.equal(await read(), false)
  assert.equal(asked, 2)
})
