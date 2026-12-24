import { mkdir, mkdtemp, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, hostError, test } from 'orca/testing'
import { agentTerminal, chatSessions, githubRepoOf, insideWorktree, orcaWorkspaces, samePath } from './workspace.ts'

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

type Params = { workspaceId?: string; terminalId?: string; maxLines?: number; title?: string }

/** A host answering each method from a function of its params, recording every call. */
function stubHost(answers: Record<string, (params: Params) => unknown>) {
  const calls: { method: string; params: Params }[] = []
  const host = {
    call: async (method: string, params: Params) => {
      calls.push({ method, params })
      const answer = answers[method]
      if (!answer) throw hostError('unknown_method', method)
      return answer(params)
    }
  } as never
  return { host, calls }
}

const noWait = async () => undefined

const WORKSPACES = [
  { id: 'wt-a', kind: 'worktree', name: 'Feature', path: '/work/a', branch: 'refs/heads/feat/a', hostId: 'local' },
  { id: 'wt-a2', kind: 'worktree', name: 'Other', path: '/work/a2', branch: 'feat/a', hostId: 'local' },
  {
    id: 'wt-main',
    kind: 'worktree',
    name: 'main',
    path: '/work/repo',
    branch: 'main',
    projectId: 'p1',
    hostId: 'local'
  },
  { id: 'folder:bot', kind: 'folder', name: 'Bot', path: '/home/bot', branch: null, hostId: null },
  { id: 'folder:shared', kind: 'folder', name: 'Shared', path: '/home/shared', branch: null, hostId: 'local' },
  {
    id: 'wt-ssh',
    kind: 'worktree',
    name: 'Remote',
    path: '/work/a',
    branch: 'refs/heads/feat/a',
    projectId: 'p-ssh',
    hostId: 'ssh:box'
  }
]
const TERMINALS: Record<string, { id: string }[]> = {
  'wt-a': [{ id: 'term_shell' }, { id: 'term_agent' }],
  'wt-a2': [{ id: 'term_other' }],
  'folder:shared': [{ id: 'term_shared' }]
}

function workspaceHost(overrides: Record<string, (params: Params) => unknown> = {}) {
  return stubHost({
    'workspace.list': () => ({ truncated: false, workspaces: WORKSPACES }),
    'project.list': () => ({ truncated: false, projects: [] }),
    'terminal.list': ({ workspaceId }) => ({ truncated: false, terminals: TERMINALS[workspaceId!] ?? [] }),
    'agents.list': ({ workspaceId }) => ({
      agents:
        workspaceId === 'wt-a'
          ? [
              { terminalId: 'term_agent', agent: 'claude' },
              { terminalId: null, agent: 'claude' }
            ]
          : []
    }),
    ...overrides
  })
}

const ref = (fields: Partial<{ id: string | null; branch: string; displayName: string; terminalIds: string[] }>) => ({
  id: null,
  branch: '',
  displayName: '',
  terminalIds: [],
  ...fields
})

test('a workspace is found by its id, and a bot folder without a terminal has no folder to read', async () => {
  const orca = orcaWorkspaces(workspaceHost().host, noWait)
  assert.equal(await orca.resolveWorkspaceDir(ref({ id: 'wt-a', branch: 'feat/a' })), '/work/a')
  assert.equal(await orca.resolveWorkspaceDir(ref({ id: 'folder:bot' })), null)
  assert.equal(
    await orca.resolveWorkspaceDir(ref({ id: 'folder:shared', terminalIds: ['term_shared'] })),
    '/home/shared'
  )
})

test('a workspace whose id the list does not know is found by its terminals, then by its branch and name', async () => {
  const orca = orcaWorkspaces(workspaceHost().host, noWait)
  // two worktrees on one branch: the terminal tells them apart, whatever the name says
  const onBranch = { id: 'unknown', branch: 'feat/a', displayName: 'Feature' }
  assert.equal(await orca.resolveWorkspaceDir(ref({ ...onBranch, terminalIds: ['term_other'] })), '/work/a2')
  assert.equal(await orca.resolveWorkspaceDir(ref(onBranch)), '/work/a')
  assert.equal(await orca.resolveWorkspaceDir(ref({ branch: 'refs/heads/feat/a', displayName: 'Other' })), '/work/a2')
  // a branch two worktrees share, with no name to pick one, finds none
  assert.equal(await orca.resolveWorkspaceDir(ref({ branch: 'feat/a', displayName: 'Nope' })), null)
  assert.equal(await orca.resolveWorkspaceDir(ref({ branch: 'main', displayName: 'Nope' })), '/work/repo')
  // a folder has no branch: only its terminals find it
  assert.equal(await orca.resolveWorkspaceDir(ref({ terminalIds: ['term_shared'] })), '/home/shared')
  assert.equal(await orca.resolveWorkspaceDir(ref({ terminalIds: ['term_gone'] })), null)
})

test('a workspace missing from the list reads it again at most once in a short while', async () => {
  const { host, calls } = workspaceHost()
  const orca = orcaWorkspaces(host, noWait)
  for (let i = 0; i < 4; i++) await orca.resolveWorkspaceDir(ref({ id: 'on-another-host' }))
  assert.equal(calls.filter((call) => call.method === 'workspace.list').length, 2)
})

test('worktrees on this machine, with their short branch names', async () => {
  const orca = orcaWorkspaces(workspaceHost().host, noWait)
  const trees = await orca.worktrees()
  assert.deepEqual(
    trees.map((tree) => [tree.id, tree.branch]),
    [
      ['wt-a', 'feat/a'],
      ['wt-a2', 'feat/a'],
      ['wt-main', 'main']
    ]
  )
})

test('the terminals of a folder, with the agent each runs, survive a workspace that is gone', async () => {
  const orca = orcaWorkspaces(workspaceHost().host, noWait)
  assert.deepEqual(await orca.terminalsIn('/work/a', true), [
    { handle: 'term_shell', agentIdentity: null },
    { handle: 'term_agent', agentIdentity: 'claude' }
  ])
  const gone = workspaceHost({
    'agents.list': () => {
      throw hostError('invalid_params', 'no workspace has this id')
    },
    'terminal.list': ({ workspaceId }) => {
      if (workspaceId === 'wt-a') throw hostError('action_failed', 'gone')
      return { truncated: false, terminals: TERMINALS[workspaceId!] ?? [] }
    }
  })
  const survived = orcaWorkspaces(gone.host, noWait)
  assert.deepEqual(await survived.terminalsIn('/work/a', true), [])
  assert.deepEqual(await survived.terminalsIn('/home/shared', true), [{ handle: 'term_shared', agentIdentity: null }])
})

test('a terminal is read a screen at a time, not its whole scrollback', async () => {
  const { host, calls } = workspaceHost({ 'terminal.read': () => ({ lines: ['a', 'b'], truncated: false }) })
  assert.equal(await orcaWorkspaces(host, noWait).screenOf('term_agent'), 'a\nb')
  const [read] = calls.filter((call) => call.method === 'terminal.read')
  assert.ok(read && read.params.maxLines !== undefined && read.params.maxLines <= 120)
})

test('a terminal just opened is focused once it mounts, and a lost focus race says so', async () => {
  let refusals = 2
  const { host, calls } = workspaceHost({
    'terminal.create': () => ({ terminalId: 'term_new' }),
    'terminal.focus': () => {
      if (refusals-- > 0) throw hostError('action_failed', 'no live terminal has this id')
      return { focused: true }
    }
  })
  const orca = orcaWorkspaces(host, noWait)
  const bare = { id: 'wt-main', path: '/work/repo', branch: 'main', displayName: 'main', repoId: 'p1' }
  assert.deepEqual(await orca.revealWorktree(bare, 'PR #1'), { opened: true })
  assert.equal(calls.filter((call) => call.method === 'terminal.focus').length, 3)

  const lost = workspaceHost({ 'terminal.focus': () => ({ focused: false }) })
  const tree = { id: 'wt-a', path: '/work/a', branch: 'feat/a', displayName: 'Feature', repoId: null }
  assert.deepEqual(await orcaWorkspaces(lost.host, noWait).revealWorktree(tree, 'PR #1'), { opened: false })
})

test('a closed terminal is reported at once, without waiting for it to mount', async () => {
  const { host, calls } = workspaceHost({
    'terminal.focus': () => {
      throw hostError('action_failed', 'no live terminal has this id')
    }
  })
  await assert.rejects(orcaWorkspaces(host, noWait).showTerminal('term_gone'), /This terminal is closed/)
  assert.equal(calls.filter((call) => call.method === 'terminal.focus').length, 1)
})

test('the main checkout is told apart from a worktree whatever the spelling of its path', async () => {
  const root = await samePath(await mkdtemp(join(tmpdir(), 'orca-gh-main-')))
  const repo = join(root, 'repo')
  const tree = join(root, 'tree')
  await mkdir(repo)
  await mkdir(tree)
  await symlink(repo, join(root, 'link'))
  const host = (projectPath: string, treePath: string, projectId = 'p1') =>
    stubHost({
      'workspace.list': () => ({
        truncated: false,
        workspaces: [
          { id: 'main', kind: 'worktree', name: 'main', path: repo, branch: 'main', projectId, hostId: 'local' },
          { id: 'feat', kind: 'worktree', name: 'feat', path: treePath, branch: 'feat', projectId, hostId: 'local' }
        ]
      }),
      'project.list': () => ({
        truncated: false,
        projects: [{ id: 'p1', path: projectPath, kind: 'git', hostId: 'local' }]
      })
    }).host

  for (const projectPath of [repo, `${repo}/`, join(root, 'link')]) {
    const orca = orcaWorkspaces(host(projectPath, tree), noWait)
    assert.equal(await orca.isMainCheckout(repo), true, projectPath)
    assert.equal(await orca.isMainCheckout(tree), false, projectPath)
  }
  // a worktree whose project Orca does not list cannot be told apart, so it is kept as a main checkout
  assert.equal(await orcaWorkspaces(host(repo, tree, 'p-unknown'), noWait).isMainCheckout(tree), true)
})

test("a bot's home is a folder holding a bot.json, whether a terminal is open in it or not", async () => {
  const read = async (path: string) => {
    if (path !== join('/home/bot', 'bot.json')) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    return '{}'
  }
  const orca = orcaWorkspaces(workspaceHost().host, noWait, read)
  assert.equal(await orca.isBotHome(ref({ id: 'folder:bot' })), true)
  assert.equal(await orca.isBotHome(ref({ id: 'folder:bot', terminalIds: ['term_bot'] })), true)
  // a worktree, or a folder without bot.json, is no bot's home
  assert.equal(await orca.isBotHome(ref({ id: 'wt-a', branch: 'feat/a' })), false)
  assert.equal(await orca.isBotHome(ref({ id: 'folder:shared', terminalIds: ['term_shared'] })), false)
})

const REPOS = [
  { id: 'p-ssh', gitRemoteIdentity: { canonicalKey: 'github.com/acme/app' } },
  { id: 'p-gitlab', gitRemoteIdentity: { canonicalKey: 'gitlab.com/acme/app' } },
  { id: 'p-none', gitRemoteIdentity: null }
]

test("a project's GitHub repository is read from its remote, and any other remote has none", () => {
  assert.equal(githubRepoOf(REPOS, 'p-ssh'), 'acme/app')
  assert.equal(githubRepoOf(REPOS, 'p-gitlab'), null)
  assert.equal(githubRepoOf(REPOS, 'p-none'), null)
  assert.equal(githubRepoOf(REPOS, 'p-unknown'), null)
})

test('a worktree on an SSH host has no folder here: its branch and repository come from Orca', async () => {
  const orca = orcaWorkspaces(workspaceHost().host, noWait, undefined, async () => REPOS)
  const remote = ref({ id: 'wt-ssh', branch: 'feat/a', displayName: 'Remote' })
  assert.equal(await orca.resolveWorkspaceDir(remote), null)
  assert.deepEqual(await orca.remoteWorktree(remote), { branch: 'feat/a', repo: 'acme/app' })
  // its path is a folder on the SSH host, even when one on this machine has the same name
  assert.equal(await orca.isBotHome(remote), false)
})

test('a worktree on this machine is read from its folder as before, even with a remote one on its branch', async () => {
  const orca = orcaWorkspaces(workspaceHost().host, noWait, undefined, async () => REPOS)
  const local = ref({ id: 'wt-a', branch: 'feat/a', displayName: 'Feature' })
  assert.equal(await orca.resolveWorkspaceDir(local), '/work/a')
  assert.equal(await orca.remoteWorktree(local), null)
  // with no id, this machine's worktrees are matched first, by name
  assert.equal(await orca.resolveWorkspaceDir(ref({ branch: 'feat/a', displayName: 'Other' })), '/work/a2')
  assert.deepEqual(await orca.remoteWorktree(ref({ branch: 'feat/a', displayName: 'Remote' })), {
    branch: 'feat/a',
    repo: 'acme/app'
  })
})

test('a remote worktree whose project Orca cannot name still says which branch it has', async () => {
  const orca = orcaWorkspaces(workspaceHost().host, noWait, undefined, async () => {
    throw new Error('orca repo list failed')
  })
  assert.deepEqual(await orca.remoteWorktree(ref({ id: 'wt-ssh' })), { branch: 'feat/a', repo: null })
})
