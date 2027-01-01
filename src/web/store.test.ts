import { assert, test } from 'orca/testing'
import type { PullRequest, WorkspaceRef } from '../protocol'
import { stackedPr, stackEntry } from '../test/fixtures'

// store.ts reads the frame's global `orca` when it loads
const sent: { name: string; input: unknown }[] = []
const offline = () => Promise.reject(new Error('offline'))
let answer: (name: string) => Promise<unknown> = offline
;(globalThis as { orca?: unknown }).orca = {
  plugin: {
    request: (name: string, input: unknown) => {
      sent.push({ name, input })
      return answer(name)
    }
  }
}
const {
  askConfirm,
  cancelConfirm,
  enableAutoMerge,
  mergeStacked,
  askedKeys,
  check,
  getState,
  isRemoving,
  loadFiles,
  openLightbox,
  readUnpushed,
  removeWorkspace,
  sameWorkspace,
  setState,
  setWorkspace
} = await import('./store')

const main = (...terminalIds: string[]): WorkspaceRef => ({
  id: null,
  branch: 'main',
  displayName: 'main',
  terminalIds
})

test("two repositories' main checkouts are different worktrees", () => {
  assert.equal(sameWorkspace(main('term_a'), main('term_b')), false)
})

test('a terminal opening or closing keeps the same worktree', () => {
  assert.equal(sameWorkspace(main('term_a'), main('term_a', 'term_c')), true)
  assert.equal(sameWorkspace(main('term_a', 'term_c'), main('term_c')), true)
})

test('another branch or name is another worktree', () => {
  assert.equal(sameWorkspace(main('term_a'), { ...main('term_a'), branch: 'feat/x' }), false)
  assert.equal(sameWorkspace(null, null), true)
  assert.equal(sameWorkspace(null, main()), false)
})

test('moving to another worktree closes the open images, a terminal opening does not', () => {
  setWorkspace(main('term_a'))
  openLightbox(['a.png'], 0)
  setWorkspace(main('term_a', 'term_c'))
  assert.notEqual(getState().lightbox, null)
  setWorkspace(main('term_b'))
  assert.equal(getState().lightbox, null)
})

test('a regular probe carries no undefined field: Orca refuses that input', async () => {
  setWorkspace(main('term_d'))
  sent.length = 0
  await check(false)
  const probe = sent.find((call) => call.name === 'pr.probe')
  assert.ok(probe)
  assert.equal(Object.values(probe.input as object).includes(undefined), false)
})

test('a failed removal frees its workspace and names it, wherever the focus went', async () => {
  const going = main('term_e')
  setWorkspace(going)
  const removal = removeWorkspace()
  assert.equal(isRemoving(going), true)
  setWorkspace({ id: null, branch: 'other', displayName: 'other', terminalIds: ['term_f'] })
  assert.equal(isRemoving(getState().workspace), false)
  await removal
  assert.equal(isRemoving(going), false)
  assert.ok(getState().notice?.text.includes(going.displayName))
})

test('a row shows the latest waiting question that names it, and none follows to another worktree', () => {
  const item = {
    kind: 'pr',
    repo: 'Acme/App',
    number: 13,
    title: 'x',
    state: 'OPEN',
    isDraft: false,
    stateReason: null
  }
  setWorkspace(main('term_e'))
  setState({
    questions: [
      {
        terminalId: 'term_e',
        askedAt: 2,
        text: 'Merge #13 now?',
        items: [{ ...item, kind: 'pr', state: 'OPEN' }]
      },
      {
        terminalId: 'term_f',
        askedAt: 1,
        text: 'Close #13?',
        items: [{ ...item, kind: 'pr', state: 'OPEN' }]
      }
    ]
  })
  assert.equal(askedKeys().get('acme/app#13')?.text, 'Merge #13 now?')
  setWorkspace(main('term_g'))
  assert.equal(askedKeys().size, 0)
})

/** Opens a picked PR whose worker cache holds a page at `cached`, while the probe reads `current`. */
async function pick(cached: string, current: string): Promise<number> {
  const page = (fingerprint: string) => ({
    pr: { repo: 'Acme/App', number: 7, title: fingerprint } as PullRequest,
    fingerprint
  })
  const pages = [page(cached), page(current)]
  answer = (name) => {
    if (name === 'pr.get') return Promise.resolve(pages.shift())
    if (name === 'pr.probe') {
      return Promise.resolve({
        status: 'found',
        repo: 'Acme/App',
        number: 7,
        fingerprint: current,
        nextCheckMs: 5_000,
        checkedAt: 0
      })
    }
    return offline()
  }
  setWorkspace(main(`term_${cached}_${current}`))
  setState({ view: { kind: 'pr', repo: 'Acme/App', number: 7 } })
  sent.length = 0
  await check(true)
  answer = offline
  return sent.filter((call) => call.name === 'pr.get').length
}

test('a picked PR whose cached page predates its probe is fetched again', async () => {
  assert.equal(await pick('before-comment', 'after-comment'), 2)
  assert.equal(getState().pr?.title, 'after-comment')
})

test('a picked PR whose cached page is current is fetched once', async () => {
  assert.equal(await pick('same', 'same'), 1)
  assert.equal(getState().pr?.title, 'same')
})

/**
 * An ordinary PR of the workspace whose page GitHub gives late, or not at all, checked every 5 seconds.
 * The worker keeps its probe's answer until told to forget it or asked for a fresh one.
 */
function latePage(branch: string) {
  const github = { probe: 'off', page: 'off', lost: false }
  let cached: string | null = null
  const probed = () => {
    if (cached === null || (sent.at(-1)!.input as { maxAgeMs?: number }).maxAgeMs === 0) cached = github.probe
    return cached
  }
  answer = (name) =>
    name === 'pr.get' && !github.lost
      ? Promise.resolve({
          pr: { repo: 'acme/app', number: 8, title: github.page, headOid: 'x' },
          fingerprint: github.page
        })
      : name === 'pr.probe'
        ? Promise.resolve({
            status: 'found',
            repo: 'acme/app',
            number: 8,
            fingerprint: probed(),
            nextCheckMs: 5_000,
            checkedAt: 0
          })
        : offline()
  setWorkspace(main(branch))
  const realNow = Date.now
  let clock = realNow()
  Date.now = () => clock
  const poll = async (ms: number) => {
    sent.length = 0
    for (const end = clock + ms; clock < end; clock += 5_000) await check(false)
    return sent.filter((call) => call.name === 'pr.get').length
  }
  const done = () => {
    Date.now = realNow
    answer = offline
  }
  const forget = () => (cached = null)
  return { github, forget, poll, done }
}

test('a change whose page is lost or late is asked for again by itself, less and less often', async () => {
  for (const lost of [true, false]) {
    const { github, forget, poll, done } = latePage(`term_late_${lost}`)
    await poll(5_000)
    assert.equal(await poll(60_000), 0)
    github.probe = 'on'
    forget()
    github.lost = lost
    const asked = await poll(10 * 60_000)
    assert.ok(asked > 1 && asked <= 9, `${asked} pages in 10 minutes`)
    assert.equal(getState().pr?.title, 'off')
    github.page = 'on'
    github.lost = false
    await poll(2 * 60_000 + 5_000)
    assert.equal(getState().pr?.title, 'on')
    assert.equal(await poll(10 * 60_000), 0)
    done()
  }
})

test('a page newer than the last probe is settled by one more probe, never fetched again', async () => {
  const { github, poll, done } = latePage('term_newer')
  github.page = 'on'
  await poll(5_000)
  github.probe = 'on'
  assert.equal(await poll(60 * 60_000), 0)
  assert.equal(sent.filter((call) => (call.input as { maxAgeMs?: number }).maxAgeMs === 0).length, 1)
  done()
})

test('a page still awaited asks GitHub nothing more while the list is open', async () => {
  const { github, poll, done } = latePage('term_list')
  github.page = 'on'
  await poll(5_000)
  setState({ view: { kind: 'list' } })
  await poll(60 * 60_000)
  assert.equal(sent.filter((call) => (call.input as { maxAgeMs?: number }).maxAgeMs === 0).length, 0)
  done()
})

test('a change whose page was lost is asked for on the way back to its worktree', async () => {
  const { github, forget, poll, done } = latePage('term_back')
  await poll(5_000)
  github.probe = 'on'
  forget()
  github.lost = true
  await poll(5_000)
  setWorkspace(main('term_elsewhere'))
  setWorkspace(main('term_back'))
  assert.equal(getState().pr?.title, 'off')
  github.page = 'on'
  github.lost = false
  await poll(5_000)
  assert.equal(getState().pr?.title, 'on')
  done()
})

const openPr = (number: number, state = 'OPEN') =>
  ({ repo: 'acme/app', number, headRefName: 'feat', state }) as PullRequest
const work = { commits: 2, changes: 0, agentWorking: false, elsewhere: null }

test('unpushed work follows the PR on screen: a late answer never lands on another workspace', async () => {
  setWorkspace(main('term_h'))
  setState({ pr: openPr(1) })
  let release = (_: unknown): void => undefined
  answer = (name) => (name === 'pr.unpushed' ? new Promise((resolve) => (release = resolve)) : offline())
  const late = readUnpushed()
  setWorkspace(main('term_i'))
  setState({ pr: openPr(2) })
  release(work)
  await late
  assert.equal(getState().unpushed, null)
  // and the next one is read at once
  answer = () => Promise.resolve(work)
  await readUnpushed()
  assert.deepEqual(getState().unpushed, work)
  answer = offline
})

test('unpushed work is no longer claimed once it cannot be read, nor once the PR is merged', async () => {
  setWorkspace(main('term_j'))
  setState({ pr: openPr(1), unpushed: work })
  await readUnpushed(true)
  assert.equal(getState().unpushed, null)
  setState({ pr: openPr(1, 'MERGED'), unpushed: work })
  sent.length = 0
  await readUnpushed(true)
  assert.equal(getState().unpushed, null)
  assert.equal(sent.length, 0)
})

test('a PR from the list is asked about without the focused workspace, which is not its own', async () => {
  setWorkspace(main('term_k'))
  setState({ view: { kind: 'pr', repo: 'acme/app', number: 3 }, pr: openPr(3) })
  sent.length = 0
  await readUnpushed(true)
  assert.equal((sent[0]?.input as { workspace: unknown }).workspace, null)
})

/** Answers each read of the workspace when told to, in any order; every other request is kept in `sent`. */
function heldReads() {
  const held: ((value: unknown) => void)[] = []
  answer = (name) =>
    name === 'pr.unpushed'
      ? new Promise((resolve) => held.push(resolve))
      : name === 'pr.action'
        ? Promise.resolve({ message: '' })
        : offline()
  sent.length = 0
  return held
}
const settle = () => new Promise((resolve) => setTimeout(resolve))
const actions = () => sent.filter((call) => call.name === 'pr.action')

test('Merge, Cancel, Merge: the first read ending neither arms the second press nor loses the answer', async () => {
  setWorkspace(main('term_l'))
  setState({ pr: openPr(1) })
  const held = heldReads()
  void askConfirm('merge')
  cancelConfirm()
  const second = askConfirm('merge')
  held[0]!(null)
  await settle()
  assert.deepEqual(getState().confirm, { kind: 'merge', reading: true })
  held[1]!(work)
  assert.equal(await second, true)
  assert.deepEqual(getState().confirm, { kind: 'merge', reading: false })
  assert.deepEqual(getState().unpushed, work)
  answer = offline
})

test('a second press waits for the newest read, even one something else asked for', async () => {
  setWorkspace(main('term_m'))
  setState({ pr: openPr(1) })
  const held = heldReads()
  const asked = askConfirm('bypass')
  const newer = readUnpushed(true)
  held[0]!(null)
  await settle()
  assert.equal(getState().confirm?.reading, true)
  held[1]!(work)
  await Promise.all([asked, newer])
  assert.equal(getState().confirm?.reading, false)
  assert.deepEqual(getState().unpushed, work)
  answer = offline
})

test('auto-merge reads the workspace again, and asks a second press only when work would be left out', async () => {
  setWorkspace(main('term_n'))
  setState({ pr: openPr(1), unpushed: null })
  let held = heldReads()
  let pressed = enableAutoMerge('SQUASH')
  assert.equal(actions().length, 0)
  held[0]!(work)
  await pressed
  assert.equal(actions().length, 0)
  assert.deepEqual(getState().confirm, { kind: 'autoMerge', reading: false })
  // Cancel disarms it: the next press reads and asks again
  cancelConfirm()
  pressed = enableAutoMerge('SQUASH')
  held[1]!(work)
  await pressed
  assert.equal(actions().length, 0)
  void enableAutoMerge('SQUASH')
  await settle()
  assert.equal(actions().length, 1)
  assert.equal(getState().confirm, null)

  setWorkspace(main('term_o'))
  setState({ pr: openPr(1), busy: null })
  held = heldReads()
  pressed = enableAutoMerge('SQUASH')
  held[0]!(null)
  await settle()
  assert.equal(actions().length, 1)
  answer = offline
})

test('auto-merge asks a second press when the workspace could not be read, and says why', async () => {
  setWorkspace(main('term_r'))
  setState({ pr: openPr(1), busy: null, notice: null })
  heldReads()
  const act = answer
  answer = (name) => (name === 'pr.unpushed' ? offline() : act(name))
  await enableAutoMerge('SQUASH')
  assert.equal(actions().length, 0)
  assert.match(getState().notice?.text ?? '', /could not be read/)
  await enableAutoMerge('SQUASH')
  assert.equal(actions().length, 1)
  answer = offline
})

test("a press on one PR never acts on the next one the workspace's branch brings", async () => {
  const found = (number: number) => ({
    status: 'found',
    repo: 'acme/app',
    number,
    page: openPr(number),
    fingerprint: `f${number}`,
    nextCheckMs: 5_000,
    checkedAt: 0
  })
  let shown = 1
  const held: ((value: unknown) => void)[] = []
  answer = (name) =>
    name === 'pr.probe'
      ? Promise.resolve(found(shown))
      : name === 'pr.unpushed'
        ? new Promise((resolve) => held.push(resolve))
        : offline()
  setWorkspace(main('term_s'))
  await check(false)
  assert.equal(getState().pr?.number, 1)
  setState({ busy: null })
  sent.length = 0
  const pressed = enableAutoMerge('SQUASH')
  shown = 2
  await check(false)
  assert.equal(getState().pr?.number, 2)
  held.forEach((release) => release(null))
  await pressed
  assert.equal(getState().confirm, null)
  assert.equal(actions().length, 0)
  answer = offline
})

test('auto-merge cancelled while the workspace is read, or left for another PR, never goes on', async () => {
  for (const leave of [cancelConfirm, () => setWorkspace(main('term_q'))]) {
    setWorkspace(main('term_p'))
    setState({ pr: openPr(1), busy: null })
    const held = heldReads()
    const pressed = enableAutoMerge('SQUASH')
    leave()
    held[0]!(null)
    await pressed
    assert.equal(actions().length, 0)
  }
  answer = offline
})

const pair = () => [stackEntry(1), stackEntry(2), stackEntry(3)]

test('a stacked merge says merged only once GitHub did it, and gives its reason when it did not', async () => {
  setWorkspace(main('term_t'))
  const outcomes = [{ status: 'pending', uuid: 'u1' }, { status: 'merged' }]
  const run = async () => {
    const view = { kind: 'pr' as const, repo: 'acme/app', number: 2 }
    setState({ view, pr: stackedPr(2, pair()), busy: null, notice: null })
    sent.length = 0
    await mergeStacked(getState().pr!, 'SQUASH', false)
    return getState().notice
  }
  answer = (name) => {
    if (!name.startsWith('stack.')) return offline()
    assert.equal(getState().notice, null)
    assert.equal(getState().busy, 'Merging #1 and #2')
    return Promise.resolve(name === 'stack.merge' ? { status: 'pending', uuid: 'u1' } : outcomes.shift())
  }
  assert.deepEqual(await run(), { tone: 'success', text: 'Merged #1 and #2 into main' })
  assert.equal(sent.filter((call) => call.name === 'stack.outcome').length, 2)
  assert.equal(getState().busy, null)

  outcomes.push({ status: 'failed', reason: 'Required status check is failing.' } as never)
  const failed = await run()
  assert.equal(failed?.tone, 'danger')
  assert.match(failed?.text ?? '', /did not merge #1 and #2: Required status check is failing/)

  // accepted, then out of reach: neither merged nor refused is claimed
  answer = (name) => (name === 'stack.merge' ? Promise.resolve({ status: 'pending', uuid: 'u1' }) : offline())
  assert.equal((await run())?.tone, 'warning')
  answer = offline
})

test('a page that changes what the second press merges takes the first press back', async () => {
  const show = (pr: PullRequest) => {
    answer = (name) =>
      name === 'pr.get'
        ? Promise.resolve({ pr, fingerprint: 'f' })
        : name === 'pr.probe'
          ? Promise.resolve({ status: 'found', ...pr, fingerprint: 'f', nextCheckMs: 5_000, checkedAt: 0 })
          : name === 'pr.unpushed'
            ? Promise.resolve(null)
            : offline()
    return check(true)
  }
  setWorkspace(main('term_u'))
  await show(stackedPr(2, pair()))
  await askConfirm('merge')
  await show(stackedPr(2, pair(), { title: 'same stack' }))
  assert.equal(getState().confirm?.kind, 'merge')
  await show(stackedPr(2, [stackEntry(1, { headOid: 'late' }), stackEntry(2)]))
  assert.equal(getState().confirm, null)
  assert.match(getState().notice?.text ?? '', /stack changed/)
  answer = offline
})

test('auto-merge on a stack shows what it merges before a second press sends exactly that', async () => {
  setWorkspace(main('term_v'))
  setState({ pr: stackedPr(2, pair()), busy: null })
  answer = (name) => (name === 'pr.unpushed' ? Promise.resolve(null) : offline())
  sent.length = 0
  await enableAutoMerge('SQUASH')
  assert.equal(actions().length, 0)
  await enableAutoMerge('SQUASH')
  const { action } = actions()[0]!.input as { action: { plan: { pulls: { number: number }[] } } }
  assert.deepEqual(
    action.plan.pulls.map(({ number }) => number),
    [1, 2]
  )
  answer = offline
})

test('work not pushed below in the stack is looked for and warned about, never the work above', async () => {
  setWorkspace(main('term_w'))
  setState({ pr: stackedPr(2, [stackEntry(9, { state: 'MERGED' }), ...pair()]) })
  sent.length = 0
  answer = () => Promise.resolve((sent.at(-1)!.input as { number: number }).number === 1 ? work : null)
  await readUnpushed(true)
  assert.deepEqual(
    sent.map(({ input }) => {
      const { number, workspace } = input as { number: number; workspace: unknown }
      return [number, workspace !== null]
    }),
    [
      [2, true],
      [1, false]
    ]
  )
  assert.equal(getState().unpushed, null)
  assert.deepEqual(getState().unpushedBelow, [{ number: 1, work }])
  answer = offline
})

test('a stacked merge whose outcome is unknown is neither merged nor refused', async () => {
  setWorkspace(main('term_x'))
  setState({ view: { kind: 'pr', repo: 'acme/app', number: 2 }, pr: stackedPr(2, pair()), busy: null, notice: null })
  answer = (name) =>
    name === 'stack.merge' ? Promise.resolve({ status: 'unknown', reason: 'Server Error (HTTP 502)' }) : offline()
  await mergeStacked(getState().pr!, 'SQUASH', false)
  assert.equal(getState().notice?.tone, 'warning')
  assert.match(getState().notice?.text ?? '', /may have merged #1 and #2/)
  answer = offline
})

test('a stack not read in full is asked for again at the next check, without a press on Refresh', async () => {
  const pages = [stackedPr(2, [stackEntry(1), stackEntry(2, { needsRebase: null })]), stackedPr(2, pair())]
  answer = (name) =>
    name === 'pr.get'
      ? Promise.resolve({ pr: pages.length > 1 ? pages.shift() : pages[0], fingerprint: 'f' })
      : name === 'pr.probe'
        ? Promise.resolve({
            status: 'found',
            repo: 'acme/app',
            number: 2,
            fingerprint: 'f',
            nextCheckMs: 5_000,
            checkedAt: 0
          })
        : offline()
  setWorkspace(main('term_y'))
  setState({ view: { kind: 'pr', repo: 'acme/app', number: 2 } })
  await check(false)
  assert.equal(getState().pr?.stack?.entries[1]?.needsRebase, null)
  await check(false)
  assert.equal(getState().pr?.stack?.entries[1]?.needsRebase, false)
  sent.length = 0
  await check(false)
  assert.equal(sent.filter((call) => call.name === 'pr.get').length, 0)
  answer = offline
})

test('a problem that appears below takes the first press back', async () => {
  setWorkspace(main('term_z'))
  let pr = stackedPr(2, pair())
  answer = (name) =>
    name === 'pr.get'
      ? Promise.resolve({ pr, fingerprint: 'f' })
      : name === 'pr.probe'
        ? Promise.resolve({ status: 'found', ...pr, fingerprint: 'f', nextCheckMs: 5_000, checkedAt: 0 })
        : name === 'pr.unpushed'
          ? Promise.resolve(null)
          : offline()
  await check(true)
  await askConfirm('merge')
  pr = stackedPr(2, [stackEntry(1, { mergeStateStatus: 'UNSTABLE', checks: 'failure' }), stackEntry(2)])
  await check(true)
  assert.equal(getState().confirm, null)
  answer = offline
})

test('asking again for a stack does not fetch the changed files again, Refresh does', async () => {
  let fingerprint = 'f'
  let lost = false
  let pr = stackedPr(2, pair(), { stack: null, stackUnread: 'stacked' })
  answer = (name) =>
    name === 'pr.get' && !lost
      ? Promise.resolve({ pr, fingerprint })
      : name === 'pr.probe'
        ? Promise.resolve({
            status: 'found',
            repo: 'acme/app',
            number: 2,
            fingerprint,
            nextCheckMs: 5_000,
            checkedAt: 0
          })
        : name === 'pr.files'
          ? Promise.resolve({ files: [], truncated: false })
          : offline()
  setWorkspace(main('term_files'))
  setState({ view: { kind: 'pr', repo: 'acme/app', number: 2 } })
  await check(false)
  await loadFiles()
  const fetched = async (force: boolean) => {
    sent.length = 0
    await check(force)
    return sent.filter((call) => call.name === 'pr.files').length
  }
  assert.equal(await fetched(false), 0)
  assert.equal(await fetched(true), 1)
  // a page that lagged behind its probe brings the new commit later
  pr = { ...pr, headOid: 'pushed' }
  assert.equal(await fetched(false), 1)
  assert.equal(await fetched(false), 0)
  // a change whose page was lost still brings its files with the next page
  fingerprint = 'g'
  lost = true
  assert.equal(await fetched(false), 0)
  lost = false
  assert.equal(await fetched(false), 1)
  assert.equal(await fetched(false), 0)
  answer = offline
})
