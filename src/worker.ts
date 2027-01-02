// The plugin's worker: every GitHub call goes through `gh` with the signed-in account, from the
// focused workspace's folder. Orca transpiles this file when it loads: no build step.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Probe, ProbeTarget, WorkspaceRef } from './protocol.ts'
import { runAction } from './server/actions.ts'
import { fixPrompt, pushPrompt } from './server/fix.ts'
import { fetchImage } from './server/images.ts'
import { inbox } from './server/inbox.ts'
import { fetchIssue, runIssueAction } from './server/issue.ts'
import { mentionStore, referenceBook } from './server/mentions.ts'
import { DEFAULT_BRANCHES, prober } from './server/probe.ts'
import { QUESTION_TOOL, questionStore } from './server/questions.ts'
import { fileStore } from './server/pull-request.ts'
import { stackMerger } from './server/stack.ts'
import { unpushedWork } from './server/unpushed.ts'
import { eachLimited, pullRequestCache } from './server/cache.ts'
import { agents, agentTerminal, chatSessions, openFile, orcaWorkspaces, removeWorktree } from './server/workspace.ts'

/** `terminal.sendText` takes at most this many characters per call. */
const SEND_CHUNK = 4_000
const PASTE_START = '\u001b[200~'
const PASTE_END = '\u001b[201~'

const PREFETCH_EVERY_MS = 5 * 60_000
const PREFETCH_MAX = 12
const PREFETCH_YIELD_MS = 500
const QUESTIONS_KEY = 'questions'

/**
 * Agent TUIs read typed newlines as Enter, so a multi-line message goes in as one bracketed paste,
 * split across calls when it is long, and is submitted once at the end.
 */
async function sendToAgent(orca: OrcaWorkerApi, terminalId: string, text: string): Promise<{ accepted: boolean }> {
  // a log or comment carrying ESC[201~ would end the paste early and submit the rest line by line
  const safe = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
  const pasted = `${PASTE_START}${safe}${PASTE_END}`
  for (let at = 0; at < pasted.length; at += SEND_CHUNK) {
    const last = at + SEND_CHUNK >= pasted.length
    const text = pasted.slice(at, at + SEND_CHUNK)
    const { accepted } = await orca.host.call('terminal.sendText', { terminalId, text, enter: last })
    if (!accepted) return { accepted: false }
  }
  return { accepted: true }
}

export default function activate(orca: OrcaWorkerApi): void {
  const workspaces = orcaWorkspaces(orca.host)
  const { resolveWorkspaceDir } = workspaces
  const probe = prober()
  const files = fileStore()
  const stacks = stackMerger()
  const dashboard = inbox(workspaces)
  const pullRequest = pullRequestCache(probe.fingerprintOf)
  const book = referenceBook()
  const mentions = mentionStore(book, workspaces)

  /** The workspace probe, keeping the full page a branch lookup brings so `pr.get` reuses it. */
  async function probeWorkspace(dir: string, force: boolean, maxAgeMs?: number) {
    return seeded(await probe.workspace(dir, force, maxAgeMs))
  }
  function seeded(answer: Probe): Probe {
    if (answer.status === 'found' && answer.page) {
      pullRequest.seed(answer.repo, answer.number, answer.fingerprint, answer.page)
    }
    return answer
  }

  /** What the panel waits on: prefetching beside it slows its GitHub calls down. */
  let foreground = 0
  async function inForeground<T>(work: () => Promise<T>): Promise<T> {
    foreground++
    try {
      return await work()
    } finally {
      foreground--
    }
  }
  const panelIdle = async () => {
    while (foreground > 0) await new Promise((resolve) => setTimeout(resolve, PREFETCH_YIELD_MS))
  }

  let prefetchedAt = 0
  /** The worktrees last worked in, one at a time and only while the panel waits on nothing; a merged PR's page is not kept warm. */
  async function prefetch(): Promise<void> {
    const trees = (await workspaces.recentWorktrees())
      .filter((tree) => tree.branch && !DEFAULT_BRANCHES.has(tree.branch))
      .slice(0, PREFETCH_MAX)
    await eachLimited(trees, 1, async (tree) => {
      await panelIdle()
      const found = await probeWorkspace(tree.path, false)
      if (found.status !== 'found' || !probe.isOpen(found.repo, found.number)) return
      await panelIdle()
      await pullRequest(found.repo, found.number)
    })
  }

  const questions = questionStore({
    shelf: {
      read: () => orca.host.call('storage.get', { key: QUESTIONS_KEY }).then((stored) => stored.value),
      write: (list) => orca.host.call('storage.set', { key: QUESTIONS_KEY, value: list }).then(() => undefined)
    },
    book,
    terminalsIn: async (dir) => (await workspaces.terminalsIn(dir)).map((row) => row.handle),
    changed: () => orca.panels.post('questions.changed', {})
  })
  const logged =
    (label: string) =>
    (error: unknown): void =>
      orca.log(`${label} failed: ${String(error)}`)

  // returning nothing lets the call through at once: the question is recorded after the agent goes on
  orca.hooks.on('agent.tool.before', (event) => {
    if (event.tool !== QUESTION_TOOL || !event.terminalId) return
    void questions.ask(event.terminalId, event.input).catch(logged('question'))
  })
  orca.hooks.on('agent.tool.after', (event) => {
    if (event.tool !== QUESTION_TOOL || !event.terminalId) return
    void questions.answer(event.terminalId).catch(logged('answer'))
  })
  orca.events.on('agent.status.changed', (event) => {
    if (!event.terminalId) return
    const state = event.mainAgent?.state ?? event.state
    void questions.moved(event.terminalId, state, event.receivedAt).catch(logged('status'))
  })

  orca.panels.handle('pr.probe', ({ target, force, maxAgeMs }) =>
    inForeground(async () => {
      const askedAt = Date.now()
      const answer = await probeTarget(target, force, maxAgeMs)
      if (force && answer.status === 'found') pullRequest.retry(answer.repo, answer.number, askedAt)
      return answer
    })
  )
  async function probeTarget(target: ProbeTarget, force: boolean, maxAgeMs: number | null): Promise<Probe> {
    if (target.kind === 'pr') return probe.pullRequest(target.repo, target.number, force, maxAgeMs ?? undefined)
    if (await workspaces.isBotHome(target.workspace)) {
      return {
        status: 'none' as const,
        reason: "A bot's home: what its agents mention leads.",
        branch: null,
        repo: null,
        nextCheckMs: 60_000,
        checkedAt: Date.now()
      }
    }
    const dir = await resolveWorkspaceDir(target.workspace)
    if (!dir) {
      const remote = await workspaces.remoteWorktree(target.workspace)
      if (remote?.repo) return seeded(await probe.remote(remote.repo, remote.branch, force, maxAgeMs ?? undefined))
      if (remote) {
        return {
          status: 'none' as const,
          reason: "Could not find this project's GitHub repository.",
          branch: remote.branch,
          repo: null,
          nextCheckMs: 60_000,
          checkedAt: Date.now()
        }
      }
      return {
        status: 'none' as const,
        reason: target.workspace.branch ? 'Could not find this workspace folder.' : 'This workspace has no Git branch.',
        branch: target.workspace.branch,
        repo: null,
        nextCheckMs: 15_000,
        checkedAt: Date.now()
      }
    }
    const answer = await probeWorkspace(dir, force, maxAgeMs ?? undefined)
    if (answer.status !== 'found') return answer
    return { ...answer, mainCheckout: await workspaces.isMainCheckout(dir) }
  }
  /** The folder whose repository is the workspace's own: none for a bot's home, whose pull requests are what it mentions. */
  async function repoDir(workspace: WorkspaceRef): Promise<string | null> {
    if (await workspaces.isBotHome(workspace)) return null
    return resolveWorkspaceDir(workspace)
  }
  orca.panels.handle('pr.get', ({ repo, number }) => inForeground(() => pullRequest(repo, number)))
  orca.panels.handle('pr.cached', async ({ workspace }) => {
    const dir = await repoDir(workspace)
    const known = dir ? await probe.known(dir) : null
    return known ? pullRequest.peek(known.repo, known.number) : null
  })
  orca.panels.handle('pr.unpushed', async ({ repo, number, headRefName, workspace, lookUp }) => {
    const dir = await (workspace ? repoDir(workspace) : dashboard.worktreeOf(repo, headRefName))
    // a folder that left the branch, or whose branch the probe never tied to this PR, tells nothing about it
    if (dir && lookUp && !(await probe.known(dir))) await probeWorkspace(dir, false)
    const own = dir ? await probe.known(dir) : null
    if (!dir || own?.number !== number || own.repo.toLowerCase() !== repo.toLowerCase()) return null
    const page = pullRequest.peek(own.repo, number)?.pr ?? null
    const work = await unpushedWork(dir, probe.headOf(own.repo, number), page)
    if (!work) return null
    const tree = workspace ? undefined : (await workspaces.worktrees()).find((each) => each.path === dir)
    return { ...work, agentWorking: await workspaces.agentWorking(dir), elsewhere: tree?.displayName ?? null }
  })
  orca.panels.handle('sourceControl.open', async () => {
    // despite its name, this action only ever opens the view
    await orca.host.call('commands.run', { action: 'sidebar.sourceControl.toggle' })
    return null
  })
  orca.panels.handle('pr.prefetch', () => {
    if (Date.now() - prefetchedAt < PREFETCH_EVERY_MS) return { started: false }
    prefetchedAt = Date.now()
    void prefetch().catch((error: unknown) => orca.log(`prefetch failed: ${String(error)}`))
    return { started: true }
  })
  orca.panels.handle('pr.files', ({ repo, number }) => files.list(repo, number))
  orca.panels.handle('pr.patch', ({ repo, number, filename }) => files.patch(repo, number, filename))
  orca.panels.handle('pr.action', async ({ repo, number, action }) => ({
    message: await runAction(repo, number, action)
  }))
  orca.panels.handle('stack.merge', ({ repo, number, ...merge }) => stacks.start(repo, number, merge))
  orca.panels.handle('stack.outcome', ({ repo, number, uuid }) => stacks.follow(repo, number, uuid))
  orca.panels.handle('pr.fixPrompt', async ({ repo, number, target }) => ({
    text:
      target.kind === 'unpushed'
        ? pushPrompt((await pullRequest(repo, number)).pr)
        : await fixPrompt(repo, number, target)
  }))
  orca.panels.handle('pr.image', ({ url }) => fetchImage(url))
  orca.panels.handle('file.open', async ({ workspace, path, line }) => {
    const dir = await resolveWorkspaceDir(workspace)
    if (!dir) throw new Error('Could not find this workspace folder.')
    return openFile(dir, path, line)
  })
  orca.panels.handle('mentions.scan', async ({ workspace }) => {
    const dir = await resolveWorkspaceDir(workspace)
    const chats = chatSessions(await agents().catch(() => []), workspace)
    if (!dir && chats.length === 0) return { mentions: [] }
    const ownRepo = dir !== null && !(await workspaces.isBotHome(workspace))
    const key = dir ?? workspace.id ?? workspace.displayName
    return { mentions: await mentions.scan({ key, dir, chats, ownRepo }) }
  })
  orca.panels.handle('questions.get', async ({ workspace }) => {
    const dir = await resolveWorkspaceDir(workspace)
    return { questions: dir ? await questions.waiting(dir) : [] }
  })
  orca.panels.handle('pr.agent', async ({ repo, number, headRefName }) => {
    const dir = await dashboard.worktreeOf(repo, headRefName)
    if (!dir) return { terminalId: null, asking: false }
    const names = (item: { repo: string; number: number }) =>
      item.number === number && item.repo.toLowerCase() === repo.toLowerCase()
    const asking = (await questions.waiting(dir)).filter((each) => each.items.some(names))
    return agentTerminal(
      await workspaces.terminalsIn(dir, true),
      asking.map((each) => each.terminalId)
    )
  })
  orca.panels.handle('agent.open', ({ terminalId }) => workspaces.showTerminal(terminalId))
  orca.panels.handle('workspace.remove', async ({ workspace }) => {
    const dir = await resolveWorkspaceDir(workspace)
    if (!dir) throw new Error('Could not find this workspace folder.')
    if (await workspaces.isMainCheckout(dir))
      throw new Error("This is the repository's main checkout: it is never removed.")
    await removeWorktree(dir)
    return null
  })
  orca.panels.handle('agent.send', ({ terminalId, text }) => sendToAgent(orca, terminalId, text))
  orca.panels.handle('inbox.get', ({ force }) => dashboard.read(force))
  orca.panels.handle('repo.list', ({ repo, state, kind }) => dashboard.list(repo, state, kind))
  orca.panels.handle('issue.get', ({ repo, number }) => fetchIssue(repo, number))
  orca.panels.handle('issue.action', async ({ repo, number, action }) => ({
    message: await runIssueAction(repo, number, action)
  }))
  orca.panels.handle('inbox.open', ({ repo, number }) => dashboard.open(repo, number))
}
