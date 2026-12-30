import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { assert, test } from 'orca/testing'

// commands are looked up on the PATH read at import, so the stand-in for gh goes first on it before that
const bin = await mkdtemp(join(tmpdir(), 'fake-gh-'))
await writeFile(join(bin, 'gh'), `#!/bin/sh\n[ "$1" = api ] && cat '${bin}/api' || cat '${bin}/log'\n`, { mode: 0o755 })
process.env.PATH = [bin, process.env.PATH].join(delimiter)
const { fixPrompt, pushPrompt } = await import('./fix.ts')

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

test('a failing log says when it is cut and how to read all of it', async () => {
  const check = {
    __typename: 'CheckRun',
    name: 'test',
    status: 'COMPLETED',
    conclusion: 'FAILURE',
    detailsUrl: 'https://github.com/acme/app/actions/runs/1/job/23'
  }
  const prompt = async (log: string[]) => {
    await answer({ checks: [check] }, log)
    return fixPrompt('acme/app', 42, { kind: 'checks' })
  }
  const lines = Array.from({ length: 41 }, (_, index) => `line ${index + 1}`)
  const notice = /Only the end of .* log\. All of it: gh run view --job 23 --log-failed -R acme\/app\n```\n/
  const cut = await prompt(lines)
  assert.match(cut, notice)
  assert.ok(!cut.includes('line 1\n') && cut.includes('line 2\n') && cut.includes('line 41\n'))
  // one line too long for the message is cut too
  assert.match(await prompt(['x'.repeat(6_001)]), notice)
  const whole = await prompt(lines.slice(1))
  assert.ok(whole.includes('line 2\n') && !whole.includes('Only the end'))
})

test("a push goes to the repository the branch lives in, never to a fork's namesake in the base", () => {
  const pr = { repo: 'acme/app', number: 7, title: 'x', headRefName: 'main' }
  assert.match(pushPrompt({ ...pr, headRepo: 'octocat/app' }), /repository: octocat\/app\nbranch: 'main'/)
  assert.match(pushPrompt({ ...pr, headRepo: null }), /repository: the one the branch comes from/)
})

test('the title and the branch to push to sit in one block, whatever characters they hold', () => {
  const headRefName = "feat/what's-new"
  const text = pushPrompt({ repo: 'acme/app', number: 7, title: 'Run ``` this', headRefName, headRepo: 'octocat/app' })
  const quoted = "'feat/what'\\''s-new'"
  // the fence is longer than the backticks of the title, so it closes after the branch
  assert.ok(text.includes(`\`\`\`\`\ntitle: Run \`\`\` this\nrepository: octocat/app\nbranch: ${quoted}\n\`\`\`\``))
})
