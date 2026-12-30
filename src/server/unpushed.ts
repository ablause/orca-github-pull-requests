import type { PullRequest, Unpushed } from '../protocol.ts'
import { run } from './exec.ts'

/**
 * An agent may be running git in the same folder: these reads take no lock it would trip on, write
 * nothing, and never fetch an object a partial clone lacks, which an older git only refuses as
 * a forbidden protocol. Null when git could not answer. File contents pass through as bytes:
 * decoded as UTF-8, two different ones could read the same.
 */
function read(dir: string, args: string[], input?: string): Promise<string[] | null> {
  const env = { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' }
  return run('git', ['-C', dir, '-c', 'protocol.allow=never', ...args], {
    timeoutMs: 5_000,
    env,
    input,
    encoding: 'latin1'
  }).then(
    (out) => out.split('\n').filter(Boolean),
    () => null
  )
}

const oidsOf = (page: PullRequest): string[] =>
  page.timeline.flatMap((entry) => (entry.kind === 'commits' ? entry.commits.map((commit) => commit.oid) : []))

/** Every commit of a PR, or null when its page does not hold them all. */
export function commitsOf(page: PullRequest): Set<string> | null {
  const oids = new Set(oidsOf(page))
  return oids.size >= page.commitCount ? oids : null
}

/**
 * The change each commit makes, by its oid, whitespace included and wherever it sits in the file:
 * what `git patch-id --verbatim` compares, which git lacks before 2.39. A binary file counts by the
 * blobs it goes from and to, never by its content. A merge has no change of its own.
 */
async function changesOf(dir: string, oids: string[]): Promise<Map<string, string> | null> {
  if (oids.length === 0) return new Map()
  const args = ['diff-tree', '--stdin', '--root', '-r', '-p', '--full-index', '--no-ext-diff', '--no-textconv']
  const lines = await read(dir, args, `${oids.join('\n')}\n`)
  if (!lines) return null
  const changes = new Map<string, string[]>()
  let change: string[] = []
  lines.forEach((line, at) => {
    if (/^[0-9a-f]{40,64}$/.test(line)) changes.set(line, (change = []))
    // a text file's blobs differ once the base changed it elsewhere: its lines tell
    else if (line.startsWith('index ') && lines[at + 1]?.startsWith('--- ')) return
    else change.push(line.startsWith('@@ ') ? '@@' : line)
  })
  return new Map([...changes].map(([oid, change]) => [oid, change.join('\n')]))
}

/** The commits the PR holds and the folder's branch does not, without the base's; `complete` when git has them all here. */
async function onlyInPullRequest(
  dir: string,
  headOid: string,
  page: PullRequest | null,
  baseRefName: string | undefined
): Promise<{ oids: string[]; complete: boolean } | null> {
  const all = page && commitsOf(page)
  if (all) {
    const [here, apart] = await Promise.all([
      read(dir, ['rev-list', '--ignore-missing', '--no-walk', ...all]),
      read(dir, ['rev-list', '--ignore-missing', ...all, '--not', 'HEAD'])
    ])
    return here && apart && { oids: apart.filter((oid) => all.has(oid)), complete: here.length === all.size }
  }
  // unlike the one of `--remotes`, this `*` stops at a slash: `fix/main` is not the base `main`
  const base = baseRefName
    ? await read(dir, ['for-each-ref', '--format=%(objectname)', `refs/remotes/*/${baseRefName}`])
    : []
  const oids = base && (await read(dir, ['rev-list', '--no-merges', headOid, '--not', 'HEAD', ...base]))
  return oids && { oids, complete: true }
}

/**
 * The commits neither the PR nor a remote-tracking branch has, newest first, without those whose
 * files the PR's last commit already holds. Null when git could not list them.
 */
async function onlyHere(dir: string, headOid: string, page: PullRequest | null): Promise<string[] | null> {
  // GitHub's last commit may not be here while the ones before it are
  const sent = page ? oidsOf(page) : []
  const list = async (...held: string[]) => {
    // a push moves a remote-tracking branch, whatever name it went under and before GitHub's answer shows it
    const range = ['HEAD', '--not', '--remotes', headOid, ...sent, ...held]
    const lines = await read(dir, ['rev-list', '--ignore-missing', '--format=%H %T', ...range])
    return (
      lines && lines.filter((line) => !line.startsWith('commit ')).map((line) => line.split(' ') as [string, string])
    )
  }
  const commits = await list()
  if (!commits?.length) return commits && []
  const tree = (await read(dir, ['rev-parse', '--verify', '-q', `${headOid}^{tree}`]))?.[0]
  // squashed or reordered here, the same work comes to the same files
  const same = commits.find((commit) => commit[1] === tree)
  const left = same ? await list(same[0]) : commits
  return left && left.map(([oid]) => oid)
}

/** How many commits never reached GitHub; null when what some hold could not be compared, 'unread' when git gave none. */
async function unpushedCommits(
  dir: string,
  headOid: string,
  shown: PullRequest | null
): Promise<number | null | 'unread'> {
  // a page from before the last push tells nothing about the PR as it is
  const page = shown?.headOid === headOid ? shown : null
  const local = await onlyHere(dir, headOid, page)
  if (!local) return 'unread'
  if (local.length === 0) return 0
  // a rebase or a reworded commit is new to git, but the PR already holds the same change
  const theirs = await onlyInPullRequest(dir, headOid, page, shown?.baseRefName)
  if (!theirs) return null
  if (theirs.oids.length === 0) return theirs.complete ? local.length : null
  const [held, mine] = await Promise.all([changesOf(dir, theirs.oids), changesOf(dir, local)])
  if (!held || !mine) return null
  const known = new Set(held.values())
  const left = local.filter((oid) => !known.has(mine.get(oid) ?? '')).length
  // a commit GitHub has and git does not here may be one of these, rebased or reworded elsewhere
  return left && !theirs.complete ? null : left
}

/** What a folder on the PR's branch holds that GitHub does not; null when nothing. Rejects when git could not tell. */
export async function unpushedWork(
  dir: string,
  headOid: string | null,
  page: PullRequest | null
): Promise<Pick<Unpushed, 'commits' | 'changes'> | null> {
  const [commits, status] = await Promise.all([
    headOid ? unpushedCommits(dir, headOid, page) : 0,
    read(dir, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=dirty'])
  ])
  const changes = status?.length ?? 0
  if (!changes && (commits === 'unread' || (commits === 0 && !status))) {
    throw new Error('Git could not read this workspace.')
  }
  const work = { commits: commits === 'unread' ? null : commits, changes }
  return work.commits !== 0 || work.changes ? work : null
}
