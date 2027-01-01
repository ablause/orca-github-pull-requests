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

/** A pull request whose stack GitHub cannot describe, read every 5 seconds as the panel does. */
function unreadable() {
  const clock = { now: 0 }
  const asked: number[] = []
  const github = { down: true, probe: 'x', page: 'x', lost: false }
  const print = (headRefOid: string) => JSON.stringify({ headRefOid, rollup: null })
  const fetch = (() => {
    asked.push(clock.now)
    if (github.lost) return Promise.reject(new Error('offline'))
    const pr = stackedPr(2, [stackEntry(1), stackEntry(2)])
    const page = github.down ? { ...pr, stack: null, stackUnread: 'stacked', headOid: github.page } : pr
    return Promise.resolve({ page, raw: { headRefOid: github.down ? github.page : github.probe } })
  }) as never
  const cache = pullRequestCache(
    () => print(github.probe),
    fetch,
    () => clock.now
  )
  const read = () => cache('acme/app', 2).then(({ pr }) => pr.stack !== null)
  const poll = async (ms: number) => {
    let shown = false
    for (const end = clock.now + ms; clock.now < end; clock.now += 5_000) shown = await read().catch(() => false)
    return shown
  }
  return { clock, asked, github, cache, read, poll }
}

test('a stack GitHub cannot describe is asked for less and less often, and never given up on', async () => {
  const { asked, github, poll } = unreadable()
  await poll(10 * 60_000)
  assert.ok(asked.length <= 9, `${asked.length} pages in 10 minutes`)
  github.down = false
  assert.equal(await poll(2 * 60_000 + 5_000), true)
  const settled = asked.length
  await poll(10 * 60_000)
  assert.equal(asked.length, settled)
})

test('failed reads of that page wait as long between them', async () => {
  const { asked, github, poll } = unreadable()
  await poll(5_000)
  github.lost = true
  await poll(10 * 60_000)
  assert.ok(asked.length <= 9, `${asked.length} pages in 10 minutes`)
})

test('Refresh asks for the stack at once, and so does a probe that finds something new, once', async () => {
  const { clock, asked, github, cache, read, poll } = unreadable()
  await poll(10 * 60_000)
  const before = asked.length
  await read()
  assert.equal(asked.length, before)
  // the page came after the press: it is the answer
  cache.retry('acme/app', 2, asked.at(-1)!)
  await read()
  assert.equal(asked.length, before)
  // a read that failed after the press is not
  const pressedAt = clock.now
  clock.now += 2 * 60_000
  github.lost = true
  await read().catch(() => undefined)
  github.lost = false
  cache.retry('acme/app', 2, pressedAt)
  await read()
  assert.equal(asked.length, before + 2)
  // the probe reads the stack again while the page still cannot
  github.probe = 'y'
  await read()
  assert.equal(asked.length, before + 3)
  await read()
  assert.equal(asked.length, before + 3)
})

test('a push is shown soon even when its page is first lost, or older than the probe', async () => {
  for (const lost of [true, false]) {
    const { clock, github, cache, poll } = unreadable()
    await poll(10 * 60_000)
    github.probe = 'y'
    github.lost = lost
    await cache('acme/app', 2).catch(() => undefined)
    github.lost = false
    github.page = 'y'
    clock.now += 10_000
    assert.equal((await cache('acme/app', 2)).pr.headOid, 'y')
  }
})
