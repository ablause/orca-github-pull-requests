import type { PullRequest } from '../protocol.ts'
import { unsure } from '../stack.ts'
import { lightFrom } from './probe.ts'
import { fetchPullRequest } from './pull-request.ts'

const SIZE = 30
/** Without a fingerprint to compare, a page this recent is served as is. */
const UNCHECKED_MS = 30_000
/**
 * A page whose stack was not read in full is asked again even when GitHub has nothing new: after
 * this long first, then twice as long each time.
 */
const RETRY_MS = 10_000
const RETRY_MAX_MS = 2 * 60_000

/**
 * Full PR pages, reused while the light probe's fingerprint says GitHub has nothing new: switching
 * back to a worktree costs a cheap probe instead of the large timeline query.
 */
type Page = { pr: PullRequest; fingerprint: string | null }

type Kept = {
  fingerprint: string | null
  /** When it was last asked for, and when it came: a failed read moves only the first. */
  at: number
  readAt: number
  data: PullRequest
  retryMs: number
  /** The probe's fingerprint this page was fetched for: the two differ while only the probe reads the stack. */
  askedFor: string | null
}

export function pullRequestCache(
  fingerprintOf: (repo: string, number: number) => string | null,
  fetch = fetchPullRequest,
  now = Date.now
) {
  const pages = new Map<string, Kept>()
  const inflight = new Map<string, Promise<Page>>()

  function remember(key: string, fingerprint: string | null, data: PullRequest, askedFor = fingerprint): void {
    const retryMs = (unsure(data) && pages.get(key)?.retryMs) || RETRY_MS
    pages.delete(key)
    pages.set(key, { fingerprint, at: now(), readAt: now(), data, retryMs, askedFor })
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

  /**
   * Lets the next read of a page whose stack is missing ask GitHub at once: the user pressed
   * Refresh at `since`. A page that came after that is the answer already.
   */
  function retry(repo: string, number: number, since: number): void {
    const hit = pages.get(`${repo}#${number}`)
    if (hit && unsure(hit.data) && hit.readAt < since) hit.retryMs = 0
  }

  /** The probe found something this page was not fetched for. */
  const isNews = (hit: Kept, fingerprint: string | null) =>
    fingerprint !== null && fingerprint !== hit.fingerprint && fingerprint !== hit.askedFor

  function isCurrent(hit: Kept, fingerprint: string | null): boolean {
    const age = now() - hit.at
    if (!unsure(hit.data)) return fingerprint ? hit.fingerprint === fingerprint : age < UNCHECKED_MS
    return age < hit.retryMs && !isNews(hit, fingerprint)
  }

  /** The page with the fingerprint it was fetched at, so a caller can tell a stale one. */
  function get(repo: string, number: number): Promise<Page> {
    const key = `${repo}#${number}`
    const fingerprint = fingerprintOf(repo, number)
    const hit = pages.get(key)
    if (hit && isCurrent(hit, fingerprint)) {
      return Promise.resolve({ pr: hit.data, fingerprint: hit.fingerprint })
    }
    let pending = inflight.get(key)
    if (!pending) {
      // counted before the answer, so that a failed read waits too; news GitHub may not show yet is asked again soon
      if (hit && unsure(hit.data)) {
        const again = hit.retryMs > 0 && !isNews(hit, fingerprint)
        const retryMs = again ? Math.min(hit.retryMs * 2, RETRY_MAX_MS) : RETRY_MS
        pages.set(key, { ...hit, at: now(), retryMs, askedFor: fingerprint })
      }
      // the page fingerprints its own state: a probe running beside it then finds it current
      pending = fetch(repo, number)
        .then(({ page, raw }) => {
          const own = lightFrom(raw).fingerprint
          remember(key, own, page, fingerprint ?? own)
          return { pr: page, fingerprint: own }
        })
        .finally(() => inflight.delete(key))
      inflight.set(key, pending)
    }
    return pending
  }

  return Object.assign(get, { peek, seed, retry })
}

/** Runs `work` over `items`, at most `limit` at a time. */
export async function eachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]!).catch(() => undefined)
  })
  await Promise.all(lanes)
}
