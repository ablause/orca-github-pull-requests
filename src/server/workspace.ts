import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import type { HostMethods } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import type { WorkspaceRef } from '../protocol.ts'
import { run } from './exec.ts'

/** A terminal of a workspace, and the agent running in it when there is one. */
export type TerminalRow = { handle: string; agentIdentity?: string | null }
/** An agent as `orca agent list` gives it: a chat has a session to read and no terminal. */
export type AgentRow = { orcaSessionId?: string | null; kind?: string; worktreeId?: string }
type Workspace = HostMethods['workspace.list']['result']['workspaces'][number]
export type WorktreeRow = { id: string; path: string; branch: string; displayName: string; repoId: string | null }
export type Project = HostMethods['project.list']['result']['projects'][number]

async function orcaJson<T>(args: string[], timeoutMs = 15_000): Promise<T> {
  const out = JSON.parse(await run('orca', [...args, '--json'], { timeoutMs })) as {
    ok: boolean
    result?: T
    error?: { message: string }
  }
  if (!out.ok || !out.result) throw new Error(out.error?.message ?? `orca ${args.join(' ')} failed`)
  return out.result
}

/** Orca's lists change when terminals or worktrees open and close, not between two probes. */
function cached<T>(ttlMs: number, load: () => Promise<T>): (fresh?: boolean) => Promise<T> {
  let last: { at: number; value: Promise<T> } | null = null
  return (fresh = false) => {
    if (fresh || !last || Date.now() - last.at > ttlMs) {
      const value = load()
      last = { at: Date.now(), value }
      value.catch(() => {
        last = null
      })
    }
    return last.value
  }
}

/**
 * `orca agent list` stays: Orca's `agents.list` names a chat by the agent's own session, not the
 * Orca session `orca agent read` takes, and no host method reads a chat.
 */
export const agents = cached(10_000, () => orcaJson<{ agents: AgentRow[] }>(['agent', 'list']).then((r) => r.agents))

/**
 * The chats open in a workspace, by the session `orca agent read` takes. A chat is no terminal and
 * a bot's workspace is a folder no worktree lists, so only the workspace's own id finds them.
 */
export function chatSessions(rows: AgentRow[], workspace: WorkspaceRef): string[] {
  if (!workspace.id) return []
  return rows.flatMap((row) =>
    row.kind === 'chat' && row.worktreeId === workspace.id && row.orcaSessionId ? [row.orcaSessionId] : []
  )
}

/** Git and the files run on this machine: a workspace on an SSH host or a paired server is not here. */
const onThisMachine = (row: { hostId: string | null }) => row.hostId === null || row.hostId === 'local'

const shortBranch = (ref: string) => ref.replace(/^refs\/heads\//, '')

/** A project as `orca repo list` gives it: the host methods do not name a project's Git remote. */
export type RepoRow = { id: string; gitRemoteIdentity?: { canonicalKey?: string } | null }

/** The `owner/repo` of a project whose remote is on GitHub. */
export function githubRepoOf(repos: RepoRow[], projectId: string): string | null {
  const key = repos.find((repo) => repo.id === projectId)?.gitRemoteIdentity?.canonicalKey ?? ''
  return /^github\.com\/([^/]+\/[^/]+)$/i.exec(key)?.[1] ?? null
}

/** A worktree on another host: the branch it has checked out and the GitHub repository of its project. */
export type RemoteWorktree = { branch: string; repo: string | null }

/** One spelling per folder: a trailing slash, a symlink such as /tmp or a case difference on macOS do not make two. */
export async function samePath(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path))
}

/** An agent's TUI draws on the alternate screen, which `terminal.read` returns as rendered; a shell returns its scrollback, so a screen's worth is read. */
const SCREEN_LINES = 80
/** A terminal opened by `terminal.create` takes a moment to mount before it can be focused. */
const FOCUS_RETRIES = 5
const FOCUS_RETRY_MS = 200
/** A workspace missing from the list is read again at most this often, so a stale id does not reset the cache on every request. */
const REFRESH_MIN_MS = 2_000

const codeOf = (error: unknown) => (error as { code?: string }).code

const readText = (path: string) => readFile(path, 'utf8')

/** Orca's workspaces and terminals, through the plugin host. */
export function orcaWorkspaces(
  host: OrcaWorkerApi['host'],
  wait = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  read = readText,
  listRepos = () => orcaJson<{ repos: RepoRow[] }>(['repo', 'list']).then((r) => r.repos)
) {
  /** Every host's workspaces: only those on this machine have a folder to read. */
  const everywhere = cached(10_000, () => host.call('workspace.list', {}).then((r) => r.workspaces))
  const workspaces = (fresh = false) => everywhere(fresh).then((rows) => rows.filter(onThisMachine))
  let refreshedAt = 0
  /** The list read again for a workspace it lacks, unless it was just read. */
  const everywhereAgain = () => {
    if (Date.now() - refreshedAt < REFRESH_MIN_MS) return everywhere()
    refreshedAt = Date.now()
    return everywhere(true)
  }
  const repos = cached(60_000, listRepos)
  const projects = cached(60_000, () => host.call('project.list', {}).then((r) => r.projects.filter(onThisMachine)))

  const worktrees = async (fresh = false): Promise<WorktreeRow[]> =>
    (await workspaces(fresh)).flatMap((row: Workspace) =>
      row.kind === 'worktree' && row.branch !== null
        ? [
            {
              id: row.id,
              path: row.path,
              branch: shortBranch(row.branch),
              displayName: row.name,
              repoId: row.projectId ?? null
            }
          ]
        : []
    )

  /** Worktrees on this machine, the most recently active first. */
  async function recentWorktrees(): Promise<WorktreeRow[]> {
    const { workspaces: rows } = await host.call('workspace.list', { includeStatus: true })
    return rows
      .filter((row) => onThisMachine(row) && row.kind === 'worktree' && row.branch !== null)
      .sort((a, b) => (b.status?.lastActivityAt ?? 0) - (a.status?.lastActivityAt ?? 0))
      .map((row) => ({
        id: row.id,
        path: row.path,
        branch: shortBranch(row.branch!),
        displayName: row.name,
        repoId: row.projectId ?? null
      }))
  }

  /** The workspaces holding one of these terminals, among those a lookup by id or branch could not tell apart. */
  async function holdingTerminal(rows: Workspace[], terminalIds: string[]): Promise<Workspace | undefined> {
    const ids = new Set(terminalIds)
    for (const row of rows) {
      const listed = await host.call('terminal.list', { workspaceId: row.id }).catch(() => ({ terminals: [] }))
      if (listed.terminals.some((terminal) => ids.has(terminal.id))) return row
    }
    return undefined
  }

  /**
   * The workspace Orca has focused: by its id, else by one of its terminals, else by its branch
   * and name, on this machine first. One created since the list was read is not in it yet, so the
   * list is read again.
   */
  async function findWorkspace(workspace: WorkspaceRef): Promise<Workspace | undefined> {
    const byId = (rows: Workspace[]) => (workspace.id ? rows.find((row) => row.id === workspace.id) : undefined)
    const found = byId(await everywhere())
    if (found) return found
    const rows = await everywhereAgain()
    const again = byId(rows)
    if (again) return again
    const here = rows.filter(onThisMachine)
    const elsewhere = rows.filter((row) => !onThisMachine(row))
    return (
      (await byTraits(workspace, here, true)) ??
      (elsewhere.length > 0 ? byTraits(workspace, elsewhere, false) : undefined)
    )
  }

  /**
   * The workspace among `rows` holding one of its terminals, else the one with its branch and name.
   * On this machine, the only worktree on its branch is taken whatever its name; elsewhere the name must match.
   */
  async function byTraits(
    workspace: WorkspaceRef,
    rows: Workspace[],
    onlyOneWins: boolean
  ): Promise<Workspace | undefined> {
    const branch = shortBranch(workspace.branch)
    // a folder has no branch: its terminals are what tell one folder workspace from another
    const candidates = rows.filter((row) =>
      branch ? row.branch !== null && shortBranch(row.branch) === branch : row.kind === 'folder'
    )
    if (workspace.terminalIds.length > 0) {
      const holder = await holdingTerminal(candidates, workspace.terminalIds)
      if (holder) return holder
    }
    if (!branch) return undefined
    const named = candidates.filter((row) => row.name === workspace.displayName)
    return named[0] ?? (onlyOneWins && candidates.length === 1 ? candidates[0] : undefined)
  }

  /**
   * The folder of a workspace. A folder workspace without a terminal, a bot's home, has no folder
   * to read: its chats are found by its id, and its path would lend it the repository of whatever
   * folder holds it.
   */
  async function resolveWorkspaceDir(workspace: WorkspaceRef): Promise<string | null> {
    const row = await findWorkspace(workspace)
    if (!row || !onThisMachine(row) || (row.kind === 'folder' && workspace.terminalIds.length === 0)) return null
    return row.path
  }

  /** A worktree on an SSH host or a paired server, whose folder is not on this machine; null for any other. */
  async function remoteWorktree(workspace: WorkspaceRef): Promise<RemoteWorktree | null> {
    const row = await findWorkspace(workspace)
    if (!row || onThisMachine(row) || row.kind !== 'worktree' || row.branch === null) return null
    const repo = row.projectId ? githubRepoOf(await repos().catch(() => []), row.projectId) : null
    // the focused workspace's own branch is newer than a list read up to seconds ago
    return { branch: shortBranch(workspace.branch) || shortBranch(row.branch), repo }
  }

  /**
   * Whether the workspace is a bot's home: a folder holding a bot.json, with a terminal or not. It
   * lives inside Orca's own config, so the repository holding it is none of the bot's work.
   */
  async function isBotHome(workspace: WorkspaceRef): Promise<boolean> {
    const row = await findWorkspace(workspace)
    if (!row || !onThisMachine(row) || row.kind !== 'folder') return false
    return read(join(row.path, 'bot.json')).then(
      () => true,
      () => false
    )
  }

  /**
   * A repository's own checkout, as opposed to a worktree Orca made beside it. Whatever cannot be
   * told apart counts as one, since a main checkout is what must never be removed.
   */
  async function isMainCheckout(dir: string): Promise<boolean> {
    const here = await samePath(dir)
    const trees = await Promise.all(
      (await worktrees()).map(async (tree) => ({ tree, path: await samePath(tree.path) }))
    )
    const tree = trees.find((each) => each.path === here)?.tree
    if (!tree) return true
    const project = (await projects()).find((each) => each.id === tree.repoId)
    if (!project) return true
    return (await samePath(project.path)) === here
  }

  /** The terminals of every workspace in a folder; several folder workspaces can share one, and one removed since the list was read has none. */
  async function terminalsIn(dir: string, withAgents = false): Promise<TerminalRow[]> {
    const here = (await workspaces()).filter((row) => row.path === dir)
    const lists = await Promise.all(
      here.map(async ({ id }) => {
        const [{ terminals }, running] = await Promise.all([
          host.call('terminal.list', { workspaceId: id }).catch(() => ({ terminals: [] })),
          withAgents
            ? host
                .call('agents.list', { workspaceId: id })
                .then((r) => r.agents)
                .catch(() => [])
            : []
        ])
        const agentOf = new Map(running.flatMap((row) => (row.terminalId ? [[row.terminalId, row.agent]] : [])))
        return terminals.map((terminal) => ({ handle: terminal.id, agentIdentity: agentOf.get(terminal.id) ?? null }))
      })
    )
    return lists.flat()
  }

  /** Whether an agent is at work in a folder's workspace; a host that cannot say counts as no. */
  async function agentWorking(dir: string): Promise<boolean> {
    const here = (await workspaces().catch(() => [])).filter((row) => row.path === dir)
    const lists = await Promise.all(
      here.map(({ id }) => host.call('agents.list', { workspaceId: id }).catch(() => ({ agents: [] })))
    )
    return lists.some(({ agents }) => agents.some((agent) => agent.state === 'working'))
  }

  /** Shows a terminal's workspace and its tab in Orca, as clicking it does; a newer focus request can win. */
  async function showTerminal(handle: string, retries = 0): Promise<{ opened: boolean }> {
    for (let attempt = 0; ; attempt++) {
      try {
        const { focused } = await host.call('terminal.focus', { terminalId: handle })
        return { opened: focused }
      } catch (error) {
        if (codeOf(error) !== 'action_failed') throw error
        if (attempt >= retries) throw new Error('This terminal is closed.')
        await wait(FOCUS_RETRY_MS)
      }
    }
  }

  /** Reveals a worktree the way Orca does, by focusing one of its terminals; a new one is opened when it has none. */
  async function revealWorktree(tree: WorktreeRow, title: string): Promise<{ opened: boolean }> {
    const [terminal] = await terminalsIn(tree.path)
    if (terminal) return showTerminal(terminal.handle)
    const { terminalId } = await host.call('terminal.create', { workspaceId: tree.id, title })
    return showTerminal(terminalId, FOCUS_RETRIES)
  }

  /** What a terminal shows now. */
  async function screenOf(handle: string): Promise<string> {
    return (await host.call('terminal.read', { terminalId: handle, maxLines: SCREEN_LINES })).lines.join('\n')
  }

  return {
    worktrees,
    recentWorktrees,
    projects,
    resolveWorkspaceDir,
    remoteWorktree,
    isBotHome,
    isMainCheckout,
    terminalsIn,
    agentWorking,
    showTerminal,
    revealWorktree,
    screenOf
  }
}

export type OrcaWorkspaces = ReturnType<typeof orcaWorkspaces>

/**
 * A path from the PR, normalized relative to the worktree. GitHub paths use forward slashes, so a
 * backslash, a parent segment, an absolute path or a leading dash (read as a CLI option) is refused.
 */
export function insideWorktree(dir: string, path: string): string | null {
  if (!path || path.startsWith('-') || path.includes('\\') || /^[a-z]:/i.test(path)) return null
  if (posix.isAbsolute(path) || win32.isAbsolute(path) || path.split('/').includes('..')) return null
  const rel = relative(dir, resolve(dir, path))
  return rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : null
}

/** `orca file open` stays: the host's `editor.open` takes no line, and a review comment opens at its line. */
export async function openFile(dir: string, path: string, line: number | null): Promise<{ opened: boolean }> {
  const target = insideWorktree(dir, path)
  if (!target) throw new Error('This path is outside the worktree.')
  const args = ['file', 'open', target, '--worktree', `path:${dir}`, '--focus']
  if (line && line > 0) args.push('--line', String(line))
  await orcaJson(args)
  return { opened: true }
}

/**
 * Removes a merged PR's worktree the way Orca's own "Delete Workspace" does: its archive hooks run,
 * uncommitted changes block it, and the local branch goes only when Git proves it merged. No host
 * method removes a workspace, so the CLI does.
 */
export async function removeWorktree(dir: string): Promise<void> {
  // archive hooks and stopping the workspace's terminals take longer than a list
  await orcaJson(['worktree', 'rm', '--worktree', `path:${dir}`, '--delete-branch', '--run-hooks'], 110_000)
}

/**
 * The agent to show for a worktree: the one whose question names the pull request, else its first
 * agent. A plain shell is no agent: the worktree itself is then what there is to open.
 */
export function agentTerminal(rows: TerminalRow[], asking: string[]): { terminalId: string | null; asking: boolean } {
  const agents = rows.flatMap((row) => (row.agentIdentity ? [row.handle] : []))
  const asker = agents.find((handle) => asking.includes(handle))
  return { terminalId: asker ?? agents[0] ?? null, asking: asker !== undefined }
}
