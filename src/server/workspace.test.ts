import { assert, test } from 'orca/testing'
import { agentTerminal, chatSessions, insideWorktree, orcaWorkspaces } from './workspace.ts'

test('a PR file opens only inside its worktree', () => {
  assert.equal(insideWorktree('/repo', 'src/app.ts'), 'src/app.ts')
  assert.equal(insideWorktree('/repo', 'src/./lib/app.ts'), 'src/lib/app.ts')
  assert.equal(insideWorktree('/repo', 'src/lib/../app.ts'), null)
  assert.equal(insideWorktree('/repo', '../etc/passwd'), null)
  assert.equal(insideWorktree('/repo', 'src/../../etc'), null)
  assert.equal(insideWorktree('/repo', '/etc/passwd'), null)
  assert.equal(insideWorktree('/repo', 'C:\\Windows\\win.ini'), null)
  assert.equal(insideWorktree('/repo', '\\\\server\\share'), null)
  assert.equal(insideWorktree('/repo', ''), null)
  assert.equal(insideWorktree('/repo', '..\\..\\etc'), null)
  assert.equal(insideWorktree('/repo', '--help'), null)
  assert.equal(insideWorktree('/repo', '..notes.md'), '..notes.md')
})

test('the agent of a worktree is the one asking about the pull request, then its first agent', () => {
  const rows = [
    { handle: 'term_shell', agentIdentity: null },
    { handle: 'term_a', agentIdentity: 'claude' },
    { handle: 'term_b', agentIdentity: 'claude' }
  ]
  assert.deepEqual(agentTerminal(rows, ['term_b']), { terminalId: 'term_b', asking: true })
  assert.deepEqual(agentTerminal(rows, []), { terminalId: 'term_a', asking: false })
  // a question from a terminal that is not an agent of this worktree changes nothing
  assert.deepEqual(agentTerminal(rows, ['term_elsewhere']), { terminalId: 'term_a', asking: false })
})

test('a worktree with only a shell has no agent to open', () => {
  assert.deepEqual(agentTerminal([{ handle: 'term_shell' }], ['term_shell']), { terminalId: null, asking: false })
  assert.deepEqual(agentTerminal([], []), { terminalId: null, asking: false })
})

test('a bot has no terminal and no branch: its chats are found by its workspace', () => {
  const bot = { id: 'folder:bot-a', branch: '', displayName: 'Dependency updates', terminalIds: [] }
  const rows = [
    { kind: 'chat', worktreeId: 'folder:bot-a', orcaSessionId: 'chat-a' },
    { kind: 'chat', worktreeId: 'folder:bot-b', orcaSessionId: 'chat-b' },
    // a terminal agent is read from its screen, and a chat Orca gives no session cannot be read
    { kind: 'terminal', worktreeId: 'folder:bot-a', orcaSessionId: null },
    { kind: 'chat', worktreeId: 'folder:bot-a', orcaSessionId: null }
  ]
  assert.deepEqual(chatSessions(rows, bot), ['chat-a'])
  assert.deepEqual(chatSessions(rows, { ...bot, id: null }), [])
})

function stubHost(calls: Record<string, (params: { workspaceId?: string }) => unknown>) {
  return { call: async (method: string, params: { workspaceId?: string }) => calls[method]!(params) } as never
}

const host = stubHost({
  'workspace.list': () => ({
    truncated: false,
    workspaces: [
      { id: 'wt-a', kind: 'worktree', name: 'Feature', path: '/work/a', branch: 'feat/a', hostId: 'local' },
      { id: 'folder:bot', kind: 'folder', name: 'Bot', path: '/home/bot', branch: null, hostId: null },
      { id: 'wt-ssh', kind: 'worktree', name: 'Remote', path: '/work/a', branch: 'feat/a', hostId: 'ssh:box' }
    ]
  }),
  'terminal.list': ({ workspaceId }) => ({
    truncated: false,
    terminals: workspaceId === 'wt-a' ? [{ id: 'term_shell' }, { id: 'term_agent' }] : []
  }),
  'agents.list': ({ workspaceId }) => ({
    agents:
      workspaceId === 'wt-a'
        ? [
            { terminalId: 'term_agent', agent: 'claude' },
            { terminalId: null, agent: 'claude' }
          ]
        : []
  })
})

test('a workspace is found by its id, and a bot folder without a terminal has no folder to read', async () => {
  const orca = orcaWorkspaces(host)
  const ref = { branch: 'feat/a', displayName: 'Feature', terminalIds: [] }
  assert.equal(await orca.resolveWorkspaceDir({ ...ref, id: 'wt-a' }), '/work/a')
  assert.equal(await orca.resolveWorkspaceDir({ ...ref, id: 'folder:bot' }), null)
  assert.equal(await orca.resolveWorkspaceDir({ ...ref, id: 'folder:bot', terminalIds: ['term_x'] }), '/home/bot')
  assert.equal(await orca.resolveWorkspaceDir({ ...ref, id: null }), null)
})

test('the terminals of a folder on this machine, with the agent each one runs', async () => {
  const orca = orcaWorkspaces(host)
  assert.deepEqual(await orca.terminalsIn('/work/a', true), [
    { handle: 'term_shell', agentIdentity: null },
    { handle: 'term_agent', agentIdentity: 'claude' }
  ])
  assert.deepEqual(await orca.worktrees(), [
    { id: 'wt-a', path: '/work/a', branch: 'feat/a', displayName: 'Feature', repoId: null }
  ])
})
