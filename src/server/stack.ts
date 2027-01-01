import type { MergeMethod, MergeOutcome, PullRequest, Stack, StackEntry, StackPlan } from '../protocol.ts'
import { mergedTogether, numbersOf } from '../stack.ts'
import { gh, GhError, graphql } from './gh.ts'
import { STACK_FIELDS } from './query.ts'

// GraphQL payloads are mapped field by field below
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = any

const ROLLUP: Record<string, StackEntry['checks']> = {
  SUCCESS: 'success',
  FAILURE: 'failure',
  ERROR: 'failure',
  PENDING: 'pending',
  EXPECTED: 'pending'
}

const FAILING = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'])
const RUNNING = new Set(['IN_PROGRESS', 'QUEUED', 'PENDING', 'WAITING', 'REQUESTED', 'EXPECTED'])

/** As the pull request's own page counts them: a cancelled run fails GitHub's rollup, not the page. */
function checksOf(rollup: Raw): StackEntry['checks'] {
  const { checkRunCountsByState: runs, statusContextCountsByState: statuses } = rollup?.contexts ?? {}
  if (!runs && !statuses) return ROLLUP[rollup?.state] ?? 'none'
  const counted = [...(runs ?? []), ...(statuses ?? [])].filter(({ count }: Raw) => count > 0)
  if (counted.some(({ state }) => FAILING.has(state))) return 'failure'
  if (counted.some(({ state }) => RUNNING.has(state))) return 'pending'
  return counted.length ? 'success' : 'none'
}

/**
 * Asks with the stack's fields, then without them: when GitHub cannot answer for stacks, the rest
 * of the page still loads, its `stack` left undefined.
 */
export async function withStack<T>(query: string, variables: Record<string, string | number>, ask = graphql) {
  try {
    return await ask<T>(query, variables)
  } catch (error) {
    const plain = query.replace(STACK_FIELDS, '')
    if (plain === query || /rate limit/i.test(String(error))) throw error
    return ask<T>(plain, variables).catch(() => {
      throw error
    })
  }
}

/** Whether a pull request whose stack could not be read is in one, asked of GitHub's other API. */
export async function stackMembership(
  repo: string,
  number: number,
  call: (args: string[]) => Promise<string> = gh
): Promise<PullRequest['stackUnread']> {
  try {
    const answer = await call(['api', `repos/${repo}/pulls/${number}`, '--jq', '.stack != null'])
    return answer.trim() === 'false' ? null : 'stacked'
  } catch {
    return 'unknown'
  }
}

const pullsOf = (stack: Raw): Raw[] => (stack.entries.nodes as Raw[]).map((entry) => entry.pullRequest)

/** The stack of a header page; `outdated` holds the numbers of those that lack commits of the one below, null when untold. */
export function stackOf(pr: Raw, outdated: ReadonlySet<number> | null): Stack | null {
  if (!pr.stack) return null
  const auto = pr.stackAutoMerge
  return {
    size: pr.stack.size,
    baseRefName: pr.stack.baseRefName,
    entries: pullsOf(pr.stack).map((raw, at) => ({
      number: raw.number,
      title: raw.title,
      state: raw.state,
      isDraft: raw.isDraft,
      headOid: raw.headRefOid,
      headRefName: raw.headRefName,
      mergeable: raw.mergeable,
      mergeStateStatus: raw.mergeStateStatus,
      reviewDecision: raw.reviewDecision ?? null,
      checks: checksOf(raw.commits.nodes[0]?.commit.statusCheckRollup),
      needsRebase: outdated ? outdated.has(raw.number) : at > 0 && raw.state === 'OPEN' ? null : false
    })),
    autoMerge: auto
      ? { method: auto.mergeMethod, by: auto.enabledBy?.login ?? null, number: auto.pullRequest.number }
      : null,
    viewerCanEnableAutoMerge: pr.viewerCanEnableStackAutoMerge
  }
}

/**
 * The pull requests that lack commits of the one below them. GitHub refuses to merge them, yet
 * reports each one as mergeable. Null when the comparison fails twice.
 */
export async function outdatedIn(repo: string, stack: Raw | null, ask = graphql): Promise<Set<number> | null> {
  const pulls = stack ? pullsOf(stack) : []
  const pairs = pulls.flatMap((above, at) => {
    const below = pulls[at - 1]
    return below?.state === 'OPEN' && above.state === 'OPEN' ? [{ below, above }] : []
  })
  if (pairs.length === 0) return new Set()
  const [owner, name] = repo.split('/') as [string, string]
  const variables: Record<string, string> = { owner, name }
  const compared = pairs.map(({ below, above }, at) => {
    variables[`b${at}`] = `refs/heads/${below.headRefName}`
    variables[`h${at}`] = above.headRefOid
    return `p${at}: ref(qualifiedName: $b${at}) { compare(headRef: $h${at}) { behindBy } }`
  })
  const declared = Object.keys(variables).map((key) => `$${key}: String!`)
  const query = `query (${declared.join(', ')}) { repository(owner: $owner, name: $name) { ${compared.join(' ')} } }`
  const compare = () => ask<{ repository: Raw }>(query, variables)
  const answer = await compare()
    .catch(compare)
    .catch(() => null)
  if (!answer) return null
  return new Set(
    pairs.flatMap(({ above }, at) => (answer.repository[`p${at}`]?.compare?.behindBy ? [above.number] : []))
  )
}

const PLAN_QUERY = `
query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id headRefOid
      stack { baseRefName entries(first: 50) { nodes { pullRequest { number state headRefOid } } } }
    }
  }
}`

/** What differs between the merge the user confirmed and the one GitHub would do now; null when nothing. */
export function planChange(seen: StackPlan, now: StackPlan | null): string | null {
  if (!now) return 'This pull request left its stack'
  if (now.baseRefName !== seen.baseRefName) return `The stack now targets ${now.baseRefName}`
  if (numbersOf(now.pulls) !== numbersOf(seen.pulls)) return 'The stack changed'
  const moved = now.pulls.filter((pull, at) => pull.headOid !== seen.pulls[at]!.headOid)
  return moved.length ? `The commits of ${numbersOf(moved)} changed` : null
}

/** The node id of a stacked pull request, once GitHub still holds exactly what the user confirmed. */
async function confirmed(repo: string, number: number, seen: StackPlan, ask: typeof graphql): Promise<string> {
  const [owner, name] = repo.split('/') as [string, string]
  const { repository } = await ask<{ repository: Raw }>(PLAN_QUERY, { owner, name, number })
  const pr = repository.pullRequest
  const now = pr.stack && {
    baseRefName: pr.stack.baseRefName,
    pulls: mergedTogether({ entries: pullsOf(pr.stack) } as Stack, number).map((entry: Raw) => ({
      number: entry.number,
      headOid: entry.headRefOid
    }))
  }
  const change = planChange(seen, now)
  if (change) throw new GhError(`${change} since the panel loaded. Nothing was merged: read the stack again first.`)
  return pr.id
}

type Answer = {
  status?: string
  message?: string
  details?: {
    message?: string
    uuid?: string
    merge_method?: string
    expected_head_sha?: string
    bypass_rules?: boolean
  }
}

const parsed = (body: string): Answer | null => {
  try {
    return JSON.parse(body) as Answer
  } catch {
    return null
  }
}

/** GitHub, or what stands before it, broke: nothing tells whether the request went through. */
const isOutage = (error: unknown) => error instanceof GhError && /HTTP 5\d\d/.test(error.message)

function outcomeOf(answer: Answer, uuid: string | null, refused = false): MergeOutcome {
  const reason = answer.details?.message ?? answer.message ?? 'GitHub gave no reason'
  if (answer.status === 'merged' || answer.status === 'enqueued') return { status: answer.status }
  if (answer.status === 'pending' && uuid) return { status: 'pending', uuid }
  return { status: refused || answer.status === 'failed' ? 'failed' : 'unknown', reason }
}

const POLL_MS = 1_500
/** One request of the panel waits this long at most, then asks again. */
const POLLS = 15
const POLLING_MS = 30_000

/**
 * Merges stacked pull requests: `gh pr merge` cannot, only GitHub's asynchronous API does. It
 * accepts the merge first and does it after, so the outcome is asked for until it is final.
 */
export function stackMerger(
  call: typeof gh = gh,
  ask: typeof graphql = graphql,
  wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
) {
  async function start(
    repo: string,
    number: number,
    { method, admin, plan }: { method: MergeMethod; admin: boolean; plan: StackPlan }
  ): Promise<MergeOutcome> {
    await confirmed(repo, number, plan, ask)
    const args = ['api', '-X', 'PUT', `repos/${repo}/pulls/${number}/merge-async`]
    args.push('-f', `merge_method=${method.toLowerCase()}`, '-F', `bypass_rules=${admin}`)
    // GitHub cancels the merge if a commit lands here meanwhile, and refuses it if one lands below
    const head = plan.pulls.at(-1)?.headOid ?? ''
    args.push('-f', `sha=${head}`)
    try {
      const answer = parsed(await call(args, { timeoutMs: 60_000 }))
      return outcomeOf(answer ?? {}, answer?.details?.uuid ?? null)
    } catch (error) {
      // a refusal comes as an HTTP error whose body holds the reason, or the merge already on its way
      const answer = error instanceof GhError && !isOutage(error) ? parsed(error.body) : null
      if (!answer) return { status: 'unknown', reason: String((error as Error).message) }
      const { uuid, merge_method, expected_head_sha, bypass_rules } = answer.details ?? {}
      const same = merge_method === method.toLowerCase() && expected_head_sha === head && bypass_rules === admin
      if (uuid && !same)
        return { status: 'failed', reason: 'another merge of it, with other options, is already running.' }
      return outcomeOf(answer, uuid ?? null, true)
    }
  }

  async function follow(repo: string, number: number, uuid: string): Promise<MergeOutcome> {
    const until = Date.now() + POLLING_MS
    for (let poll = 0; poll < POLLS && Date.now() < until; poll++) {
      await wait(POLL_MS)
      const body = await call(['api', `repos/${repo}/pulls/${number}/merge-async/${uuid}`]).catch((error: unknown) => {
        if (isOutage(error)) return ''
        throw error
      })
      const outcome = outcomeOf(parsed(body) ?? {}, uuid)
      if (outcome.status !== 'pending' && outcome.status !== 'unknown') return outcome
    }
    return { status: 'pending', uuid }
  }

  async function enableAutoMerge(repo: string, number: number, method: MergeMethod, plan: StackPlan): Promise<string> {
    const id = await confirmed(repo, number, plan, ask)
    await ask(
      `mutation ($id: ID!, $method: PullRequestMergeMethod!, $head: GitObjectID!) {
        enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method, expectedHeadOid: $head, includeStack: true }) { clientMutationId }
      }`,
      { id, method, head: plan.pulls.at(-1)?.headOid ?? '' }
    )
    return `Auto-merge enabled for ${numbersOf(plan.pulls)}`
  }

  async function disableAutoMerge(id: string): Promise<string> {
    await ask(
      'mutation ($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id, includeStack: true }) { clientMutationId } }',
      { id }
    )
    return 'Auto-merge disabled'
  }

  return { start, follow, enableAutoMerge, disableAutoMerge }
}
