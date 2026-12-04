import { isAbsolute, posix, relative, resolve, sep, win32 } from 'node:path'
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

/** Orca's workspaces and terminals, through the plugin host. */
export function orcaWorkspaces(host: OrcaWorkerApi['host']) {
  const workspaces = cached(10_000, () =>
    host.call('workspace.list', {}).then((r) => r.workspaces.filter(onThisMachine))
  )
  const projects = () => host.call('project.list', {}).then((r) => r.projects.filter(onThisMachine))

  const worktrees = async (fresh = false): Promise<WorktreeRow[]> =>
    (await workspaces(fresh)).flatMap((row: Workspace) =>
      row.kind === 'worktree' && row.branch !== null
        ? [{ id: row.id, path: row.path, branch: row.branch, displayName: row.name, repoId: row.projectId ?? null }]
        : []
    )

  /**
   * The folder of a workspace; one created since the list was read is not in it yet, so it is read
   * again once. A folder workspace without a terminal, a bot's home, has no folder to read: its
   * chats are found by its id, and its path would lend it the repository of whatever folder holds it.
   */
  async function resolveWorkspaceDir(workspace: WorkspaceRef): Promise<string | null> {
    if (!workspace.id) return null
    const find = (rows: Workspace[]) => rows.find((row) => row.id === workspace.id)
    const row = find(await workspaces()) ?? find(await workspaces(true))
    if (!row || (row.kind === 'folder' && workspace.terminalIds.length === 0)) return null
    return row.path
  }

  /** A repository's own checkout, as opposed to a worktree Orca made beside it; a folder outside every worktree counts as one. */
  async function isMainCheckout(dir: string): Promise<boolean> {
    if (!(await worktrees()).some((tree) => tree.path === dir)) return true
    return (await projects()).some((project) => project.path === dir)
  }

  /** The terminals of every workspace in a folder; several folder workspaces can share one. */
  async function terminalsIn(dir: string, withAgents = false): Promise<TerminalRow[]> {
    const here = (await workspaces()).filter((row) => row.path === dir)
    const lists = await Promise.all(
      here.map(async ({ id }) => {
        const [{ terminals }, running] = await Promise.all([
          host.call('terminal.list', { workspaceId: id }),
          withAgents ? host.call('agents.list', { workspaceId: id }).then((r) => r.agents) : []
        ])
        const agentOf = new Map(running.flatMap((row) => (row.terminalId ? [[row.terminalId, row.agent]] : [])))
        return terminals.map((terminal) => ({ handle: terminal.id, agentIdentity: agentOf.get(terminal.id) ?? null }))
      })
    )
    return lists.flat()
  }

  /** Shows a terminal's workspace and its tab in Orca, as clicking it does. */
  async function showTerminal(handle: string): Promise<{ opened: boolean }> {
    try {
      await host.call('terminal.focus', { terminalId: handle })
    } catch (error) {
      if ((error as { code?: string }).code === 'action_failed') throw new Error('This terminal is closed.')
      throw error
    }
    return { opened: true }
  }

  /** Reveals a worktree the way Orca does, by focusing one of its terminals; a new one is opened when it has none. */
  async function revealWorktree(tree: WorktreeRow, title: string): Promise<void> {
    const [terminal] = await terminalsIn(tree.path).catch(() => [])
    const terminalId =
      terminal?.handle ?? (await host.call('terminal.create', { workspaceId: tree.id, title })).terminalId
    await showTerminal(terminalId)
  }

  /** What a terminal shows now, as rendered on its screen. */
  async function screenOf(handle: string): Promise<string> {
    return (await host.call('terminal.read', { terminalId: handle })).lines.join('\n')
  }

  return {
    worktrees,
    projects,
    resolveWorkspaceDir,
    isMainCheckout,
    terminalsIn,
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
