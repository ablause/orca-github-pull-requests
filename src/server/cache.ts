import type { PullRequest } from '../protocol.ts'
import { unsure } from '../stack.ts'
import { lightFrom } from './probe.ts'
import { fetchPullRequest } from './pull-request.ts'

const SIZE = 30
/** Without a fingerprint to compare, a page this recent is served as is. */
const UNCHECKED_MS = 30_000
/** A page whose stack was not read in full is asked again after this, even when GitHub has nothing new. */
const UNSURE_MS = 10_000

/**
 * Full PR pages, reused while the light probe's fingerprint says GitHub has nothing new: switching
 * back to a worktree costs a cheap probe instead of the large timeline query.
 */
type Page = { pr: PullRequest; fingerprint: string | null }

export function pullRequestCache(
  fingerprintOf: (repo: string, number: number) => string | null,
  fetch = fetchPullRequest,
  now = Date.now
) {
  const pages = new Map<string, { fingerprint: string | null; at: number; data: PullRequest }>()
  const inflight = new Map<string, Promise<Page>>()

  function remember(key: string, fingerprint: string | null, data: PullRequest): void {
    pages.delete(key)
    pages.set(key, { fingerprint, at: now(), data })
    if (pages.size > SIZE) pages.delete(pages.keys().next().value!)
  }

  /** A full page another query already brought, such as the branch lookup's. */
  function seed(repo: string, number: number, fingerprint: string, data: PullRequest): void {
    remember(`${repo}#${number}`, fingerprint, data)
  }

  /** The last full page of a PR, however old, with the fingerprint it was fetched at. */
  function peek(repo: string, number: number): { pr: PullRequest; fingerprint: string } | null {
    const hit = pages.get(`${repo}#${number}`)
    return hit?.fingerprint ? { pr: hit.data, fingerprint: hit.fingerprint } : null
  }

  /** The page with the fingerprint it was fetched at, so a caller can tell a stale one. */
  function get(repo: string, number: number): Promise<Page> {
    const key = `${repo}#${number}`
    const fingerprint = fingerprintOf(repo, number)
    const hit = pages.get(key)
    const age = hit ? now() - hit.at : 0
    const current = hit && (fingerprint ? hit.fingerprint === fingerprint : age < UNCHECKED_MS)
    if (current && (age < UNSURE_MS || !unsure(hit.data))) {
      return Promise.resolve({ pr: hit.data, fingerprint: hit.fingerprint })
    }
    let pending = inflight.get(key)
    if (!pending) {
      // the page fingerprints its own state: a probe running beside it then finds it current
      pending = fetch(repo, number)
        .then(({ page, raw }) => {
          const fingerprint = lightFrom(raw).fingerprint
          remember(key, fingerprint, page)
          return { pr: page, fingerprint }
        })
        .finally(() => inflight.delete(key))
      inflight.set(key, pending)
    }
    return pending
  }

  return Object.assign(get, { peek, seed })
}

/** Runs `work` over `items`, at most `limit` at a time. */
export async function eachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]!).catch(() => undefined)
  })
  await Promise.all(lanes)
}
