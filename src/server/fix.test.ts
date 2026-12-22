import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { assert, test } from 'orca/testing'

// commands are looked up on the PATH read at import, so the stand-in for gh goes first on it before that
const bin = await mkdtemp(join(tmpdir(), 'fake-gh-'))
await writeFile(join(bin, 'gh'), `#!/bin/sh\n[ "$1" = api ] && cat '${bin}/api' || cat '${bin}/log'\n`, { mode: 0o755 })
process.env.PATH = [bin, process.env.PATH].join(delimiter)
const { fixPrompt } = await import('./fix.ts')

async function answer(pullRequest: { checks?: unknown[]; threads?: unknown[] }, log: string[] = []) {
  const commit = { statusCheckRollup: { contexts: { nodes: pullRequest.checks ?? [] } } }
  const pr = {
    title: 'feat: add the thing',
    baseRefName: 'main',
    headRefName: 'feat/thing',
    commits: { nodes: [{ commit }] },
    reviewThreads: { nodes: pullRequest.threads ?? [] }
  }
  await writeFile(join(bin, 'api'), JSON.stringify({ data: { repository: { pullRequest: pr } } }))
  await writeFile(join(bin, 'log'), log.map((line) => `test\tRun tests\t2026-01-01T00:00:00.0Z ${line}\n`).join(''))
}

test('review conversations are answered in the agent chat, never on GitHub', async () => {
  const comment = { author: { login: 'octocat' }, authorAssociation: 'OWNER', body: 'Rename this.', diffHunk: '+a' }
  await answer({ threads: [{ id: 'T_1', isResolved: false, path: 'a.ts', line: 1, comments: { nodes: [comment] } }] })
  const prompt = await fixPrompt('acme/app', 42, { kind: 'threads' })
  assert.match(prompt, /Tell me here where you disagree and why\./)
  assert.match(prompt, /Do not reply to or resolve the conversations on GitHub\./)
})
