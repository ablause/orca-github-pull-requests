import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { assert, test } from 'orca/testing'

// commands are looked up on the PATH read at import, so the stand-in for git goes first on it before that
const root = mkdtempSync(join(tmpdir(), 'orca-old-git-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
const git = (process.env.PATH ?? '')
  .split(delimiter)
  .map((dir) => join(dir, 'git'))
  .find(existsSync)!
const refused = join(root, 'refused')
/** Git 2.30 or so: it leaves at once, its input unread, on an option it does not know. */
writeFileSync(
  join(root, 'git'),
  `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --verbatim | --no-commit-header | --exclude-hidden* | --merge-base*) echo "$arg" >> '${refused}'; exit 129 ;;
  esac
done
unset GIT_NO_LAZY_FETCH
exec '${git}' "$@"
`,
  { mode: 0o755 }
)
process.env.PATH = [root, process.env.PATH].join(delimiter)
const { run } = await import('./exec.ts')
const { unpushedWork } = await import('./unpushed.ts')

test('a git older than 2.39 tells an amended commit from a reworded one, large patch included', async () => {
  const dir = join(root, 'work')
  const work = (...args: string[]) =>
    execFileSync(git, ['-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], { cwd: dir, stdio: 'pipe' })
      .toString()
      .trim()
  const large = 'a line of text\n'.repeat(30_000)
  execFileSync(git, ['init', '-q', dir])
  writeFileSync(join(dir, 'base'), 'base')
  work('add', '.')
  work('commit', '-qm', 'base')
  writeFileSync(join(dir, 'large'), large)
  work('add', '.')
  work('commit', '-qm', 'large')
  const head = work('rev-parse', 'HEAD')
  work('commit', '-q', '--amend', '-m', 'reworded')
  assert.equal(await unpushedWork(dir, head, null), null)
  writeFileSync(join(dir, 'large'), `${large}more\n`)
  work('commit', '-qa', '--amend', '--no-edit')
  assert.deepEqual(await unpushedWork(dir, head, null), { commits: 1, changes: 0 })
  assert.equal(existsSync(refused) && readFileSync(refused, 'utf8'), false)
})

test('a git that ignores GIT_NO_LAZY_FETCH still fetches nothing into a partial clone', async () => {
  const source = join(root, 'source')
  const partial = join(root, 'partial')
  const at = (dir: string, ...args: string[]) =>
    execFileSync(git, ['-C', dir, '-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], { stdio: 'pipe' })
      .toString()
      .trim()
  execFileSync(git, ['init', '-q', source])
  at(source, 'config', 'uploadpack.allowFilter', 'true')
  at(source, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  writeFileSync(join(source, 'one'), 'one')
  at(source, 'add', '.')
  at(source, 'commit', '-qm', 'one')
  execFileSync(git, ['clone', '-q', '--filter=blob:none', `file://${source}`, partial], { stdio: 'pipe' })
  writeFileSync(join(source, 'two'), 'two')
  at(source, 'add', '.')
  at(source, 'commit', '-qm', 'two')
  writeFileSync(join(partial, 'mine'), 'mine')
  at(partial, 'add', '.')
  at(partial, 'commit', '-qm', 'mine')
  const objects = () => at(partial, 'count-objects', '-v')
  const before = objects()
  assert.deepEqual(await unpushedWork(partial, at(source, 'rev-parse', 'HEAD'), null), { commits: null, changes: 0 })
  assert.equal(objects(), before)
})

test('a command that leaves its input unread fails on its own, not the worker with it', async () => {
  await assert.rejects(run('git', ['patch-id', '--verbatim'], { input: 'x'.repeat(400_000) }))
  // the broken pipe is heard after the command ended
  await new Promise((resolve) => setTimeout(resolve, 50))
})
