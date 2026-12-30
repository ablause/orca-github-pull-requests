import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { PullRequest } from '../protocol.ts'
import { commitsOf, unpushedWork } from './unpushed.ts'

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'a',
  GIT_AUTHOR_EMAIL: 'a@example.com',
  GIT_COMMITTER_NAME: 'a',
  GIT_COMMITTER_EMAIL: 'a@example.com'
}

const roots: string[] = []
process.on('exit', () => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))
const folder = () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-unpushed-'))
  roots.push(root)
  return root
}

/** A clone on `feat` with one commit pushed, and the bare repository standing in for GitHub. */
function clone() {
  const root = folder()
  const github = join(root, 'github.git')
  const dir = join(root, 'work')
  const run = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env, stdio: 'pipe', maxBuffer: 2 * 33_000_000 })
      .toString()
      .trim()
  run(root, 'init', '-q', '--bare', '-b', 'main', github)
  run(root, 'clone', '-q', github, dir)
  const git = (...args: string[]) => run(dir, ...args)
  const commit = (file: string, text = file) => {
    appendFileSync(join(dir, file), `${text}\n`)
    git('add', file)
    git('commit', '-qm', `add ${text}`)
    return git('rev-parse', 'HEAD')
  }
  git('checkout', '-qB', 'main')
  commit('base')
  git('push', '-qu', 'origin', 'main')
  git('checkout', '-qb', 'feat')
  const head = commit('one')
  git('push', '-qu', 'origin', 'feat')
  return { root, github, dir, run, git, commit, head }
}

const nothingLoaded = null

/** The PR's page, as far as its commits go. */
const page = (headOid: string, oids: string[], commitCount = oids.length) =>
  ({
    headOid,
    commitCount,
    baseRefName: 'main',
    timeline: [{ kind: 'commits', id: 'c', commits: oids.map((oid) => ({ oid })) }]
  }) as unknown as PullRequest

test('everything sent says nothing, and an ignored file is not work', async () => {
  const { dir, git, head } = clone()
  assert.equal(await unpushedWork(dir, head, nothingLoaded), null)
  writeFileSync(join(dir, '.gitignore'), 'log\n')
  git('add', '.gitignore')
  git('commit', '-qm', 'ignore')
  git('push', '-q')
  writeFileSync(join(dir, 'log'), 'x')
  assert.equal(await unpushedWork(dir, git('rev-parse', 'HEAD'), nothingLoaded), null)
})

test('commits and files are counted apart, and a commit then a push clears them', async () => {
  const { dir, git, commit, head } = clone()
  commit('two')
  commit('three')
  appendFileSync(join(dir, 'one'), 'edited\n')
  writeFileSync(join(dir, 'new'), 'x')
  assert.deepEqual(await unpushedWork(dir, head, nothingLoaded), { commits: 2, changes: 2 })
  git('add', '-A')
  git('commit', '-qm', 'rest')
  assert.deepEqual(await unpushedWork(dir, head, nothingLoaded), { commits: 3, changes: 0 })
  git('push', '-q')
  // GitHub's answer is still the one from before the push
  assert.equal(await unpushedWork(dir, head, nothingLoaded), null)
})

test('an amended commit counts when its change differs, not when only its message does', async () => {
  const { dir, git, head } = clone()
  git('commit', '-q', '--amend', '-m', 'reworded')
  assert.equal(await unpushedWork(dir, head, nothingLoaded), null)
  appendFileSync(join(dir, 'one'), 'more\n')
  git('commit', '-qa', '--amend', '-m', 'more')
  assert.deepEqual(await unpushedWork(dir, head, nothingLoaded), { commits: 1, changes: 0 })
})

test('an amend that only moves whitespace is a change of its own', async () => {
  const { dir, git } = clone()
  writeFileSync(join(dir, 'a.py'), 'if x:\n    a()\n    b()\n')
  git('add', '.')
  git('commit', '-qm', 'python')
  git('push', '-q')
  const head = git('rev-parse', 'HEAD')
  writeFileSync(join(dir, 'a.py'), 'if x:\n    a()\nb()\n')
  git('commit', '-qa', '--amend', '--no-edit')
  assert.deepEqual(await unpushedWork(dir, head, nothingLoaded), { commits: 1, changes: 0 })
})

test("a rebase onto a newer base counts neither the base's commits nor the ones the PR holds", async () => {
  const { dir, git, commit, head } = clone()
  git('checkout', '-q', 'main')
  commit('elsewhere')
  git('push', '-q')
  git('checkout', '-q', 'feat')
  git('rebase', '-q', 'main')
  assert.equal(await unpushedWork(dir, head, nothingLoaded), null)
  commit('two')
  assert.deepEqual(await unpushedWork(dir, head, nothingLoaded), { commits: 1, changes: 0 })
})

test('after a squash merge nothing is left, with the branch gone from GitHub too', async () => {
  const { dir, git, head } = clone()
  git('checkout', '-q', 'main')
  git('merge', '-q', '--squash', 'feat')
  git('commit', '-qm', 'squashed')
  git('push', '-q')
  git('push', '-q', 'origin', ':feat')
  git('checkout', '-q', 'feat')
  assert.equal(await unpushedWork(dir, head, nothingLoaded), null)
})

test('a push under another name counts as sent', async () => {
  const { dir, git, commit, head } = clone()
  commit('two')
  git('push', '-q', 'origin', 'feat:renamed')
  assert.equal(await unpushedWork(dir, head, nothingLoaded), null)
})

test("a fork's branch pushed by URL has no remote-tracking branch: GitHub's last commit tells", async () => {
  const { root, dir, run, git, commit } = clone()
  const fork = join(root, 'fork.git')
  run(root, 'init', '-q', '--bare', fork)
  git('checkout', '-qb', 'patch', 'main')
  const pushed = commit('patch')
  git('push', '-q', fork, 'patch')
  assert.equal(await unpushedWork(dir, pushed, nothingLoaded), null)
  commit('later')
  assert.deepEqual(await unpushedWork(dir, pushed, nothingLoaded), { commits: 1, changes: 0 })
})

test("a fork's commits already in the PR are sent, even once GitHub added one not fetched here", async () => {
  const { root, dir, run, git, commit } = clone()
  const fork = join(root, 'fork.git')
  const other = join(root, 'other')
  run(root, 'init', '-q', '--bare', fork)
  git('checkout', '-qb', 'patch', 'main')
  const pushed = [commit('one'), commit('two'), commit('three')]
  git('push', '-q', fork, 'patch')
  run(root, 'clone', '-q', '-b', 'patch', fork, other)
  run(other, 'commit', '-q', '--allow-empty', '-m', 'updated on GitHub')
  const added = run(other, 'rev-parse', 'HEAD')
  assert.equal(await unpushedWork(dir, added, page(added, [...pushed, added])), null)
  // the last one reworded elsewhere: the PR holds its change, which git cannot tell from here
  run(other, 'reset', '-q', '--hard', pushed[2]!)
  run(other, 'commit', '-q', '--amend', '-m', 'reworded elsewhere')
  const reworded = run(other, 'rev-parse', 'HEAD')
  const uncounted = { commits: null, changes: 0 }
  assert.deepEqual(await unpushedWork(dir, reworded, page(reworded, [...pushed.slice(0, 2), reworded])), uncounted)
})

test("a PR's branch that ends like the base is not taken for it", async () => {
  const { dir, git, commit } = clone()
  git('checkout', '-qb', 'fix/main', 'main')
  commit('two')
  git('push', '-q', 'origin', 'fix/main')
  const head = git('rev-parse', 'HEAD')
  git('commit', '-q', '--amend', '-m', 'reworded')
  assert.equal(await unpushedWork(dir, head, page(head, [head], 200)), null)
  // the same files would hide the comparison: a later commit makes them differ
  commit('three')
  git('reset', '-q', '--soft', 'HEAD~2')
  git('reset', '-q', '--', 'two')
  git('commit', '-qm', 'three first')
  git('add', 'two')
  git('commit', '-qm', 'then two')
  assert.deepEqual(await unpushedWork(dir, head, page(head, [head], 200)), { commits: 1, changes: 0 })
})

/** `feat` moved on GitHub by a commit this clone does not have, nor hears of. */
function updatedOnGitHub() {
  const repo = clone()
  const other = join(repo.root, 'other')
  repo.run(repo.root, 'clone', '-q', '-b', 'feat', repo.github, other)
  repo.run(other, 'commit', '-q', '--allow-empty', '-m', 'updated on GitHub')
  repo.run(other, 'push', '-q')
  return { ...repo, headOid: repo.run(other, 'rev-parse', 'HEAD') }
}

test("a last commit made on GitHub and not fetched is judged from the PR's own commits", async () => {
  const { dir, git, commit, head, headOid } = updatedOnGitHub()
  assert.equal(await unpushedWork(dir, headOid, nothingLoaded), null)
  const mine = commit('two')
  // the commit missing here could be this one, reworded elsewhere
  assert.deepEqual(await unpushedWork(dir, headOid, page(headOid, [head, headOid])), { commits: null, changes: 0 })
  git('reset', '-q', '--hard', head)
  git('commit', '-q', '--amend', '-m', 'the PR has this change')
  assert.equal(await unpushedWork(dir, headOid, page(headOid, [head, headOid])), null)
  git('reset', '-q', '--hard', mine)
  git('fetch', '-q')
  assert.deepEqual(await unpushedWork(dir, headOid, page(headOid, [head, headOid])), { commits: 1, changes: 0 })
})

test('commits that cannot be compared are told without a count', async () => {
  const { dir, commit, head, headOid } = updatedOnGitHub()
  commit('two')
  assert.deepEqual(await unpushedWork(dir, headOid, nothingLoaded), { commits: null, changes: 0 })
  // a page older than the last commit, or one that does not hold every commit
  assert.deepEqual(await unpushedWork(dir, headOid, page(head, [head])), { commits: null, changes: 0 })
  writeFileSync(join(dir, 'new'), 'x')
  assert.deepEqual(await unpushedWork(dir, headOid, page(headOid, [head, headOid], 3)), { commits: null, changes: 1 })
})

test('commits squashed here hold nothing new when they come to the files GitHub has', async () => {
  const { dir, git, commit } = clone()
  commit('two')
  git('push', '-q')
  const head = git('rev-parse', 'HEAD')
  git('reset', '-q', '--soft', 'main')
  git('commit', '-qm', 'squashed')
  assert.equal(await unpushedWork(dir, head, nothingLoaded), null)
  // what comes on top counts alone
  commit('three')
  assert.deepEqual(await unpushedWork(dir, head, nothingLoaded), { commits: 1, changes: 0 })
})

/** Over what a git command may print here. */
const LARGE = 33_000_000

test('a large file hides no commit, sent or not', async () => {
  const { dir, git } = clone()
  writeFileSync(join(dir, 'video'), randomBytes(LARGE))
  git('add', '.')
  git('commit', '-qm', 'video')
  const head = git('rev-parse', 'HEAD~1')
  assert.deepEqual(await unpushedWork(dir, head, nothingLoaded), { commits: 1, changes: 0 })
  git('push', '-q')
  const pushed = git('rev-parse', 'HEAD')
  git('commit', '-q', '--amend', '-m', 'reworded')
  assert.equal(await unpushedWork(dir, pushed, nothingLoaded), null)
  writeFileSync(join(dir, 'video'), randomBytes(1_000))
  git('commit', '-qa', '--amend', '--no-edit')
  assert.deepEqual(await unpushedWork(dir, pushed, nothingLoaded), { commits: 1, changes: 0 })
})

test("a large change on the base does not hide a commit made before Update branch's merge is pulled", async () => {
  const { root, github, dir, run, git, commit, head } = clone()
  const other = join(root, 'other')
  run(root, 'clone', '-q', github, other)
  writeFileSync(join(other, 'dump.sql'), 'insert\n'.repeat(LARGE / 7))
  run(other, 'add', '.')
  run(other, 'commit', '-qm', 'dump')
  run(other, 'push', '-q')
  run(other, 'checkout', '-q', 'feat')
  run(other, 'merge', '-q', '--no-edit', 'main')
  run(other, 'push', '-q')
  git('fetch', '-q')
  const headOid = git('rev-parse', 'origin/feat')
  commit('two')
  const work = { commits: 1, changes: 0 }
  assert.deepEqual(await unpushedWork(dir, headOid, page(headOid, [head, headOid])), work)
  // the page does not hold every commit: the base's are left out by its branch
  assert.deepEqual(await unpushedWork(dir, headOid, page(headOid, [headOid], 200)), work)
  // without a page its base is unknown, and the dump is too large to compare
  assert.deepEqual(await unpushedWork(dir, headOid, nothingLoaded), { commits: null, changes: 0 })
})

test('two contents that are no UTF-8 are not taken for the same', async () => {
  const { dir, git } = clone()
  const write = (byte: number) => writeFileSync(join(dir, 'latin'), Buffer.from([0x61, byte, 0x0a]))
  write(0xe9)
  git('add', '.')
  git('commit', '-qm', 'latin')
  git('push', '-q')
  const head = git('rev-parse', 'HEAD')
  write(0xe8)
  git('commit', '-qa', '--amend', '--no-edit')
  assert.deepEqual(await unpushedWork(dir, head, nothingLoaded), { commits: 1, changes: 0 })
})

test('a folder git cannot read is told apart from one with nothing left', async () => {
  const root = folder()
  await assert.rejects(unpushedWork(root, 'a'.repeat(40), nothingLoaded))
  rmSync(root, { recursive: true })
  await assert.rejects(unpushedWork(root, 'a'.repeat(40), nothingLoaded))
})

test('reading writes nothing in the checkout, its index included, even while an agent holds the lock', async () => {
  const { dir, commit, head } = clone()
  commit('two')
  const index = join(dir, '.git', 'index')
  // a touched file makes a plain `git status` refresh the index
  appendFileSync(join(dir, 'one'), '')
  writeFileSync(join(dir, '.git', 'index.lock'), '')
  const before = statSync(index).mtimeMs
  assert.deepEqual(await unpushedWork(dir, head, nothingLoaded), { commits: 1, changes: 0 })
  assert.equal(statSync(index).mtimeMs, before)
})

test("a PR's commits are known only when its page holds them all", () => {
  assert.deepEqual(commitsOf(page('b', ['a', 'b'])), new Set(['a', 'b']))
  assert.equal(commitsOf(page('b', ['a', 'b'], 3)), null)
})
