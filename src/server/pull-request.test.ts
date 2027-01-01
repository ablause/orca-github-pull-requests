import { assert, test } from 'orca/testing'
import { GhError } from './gh.ts'
import { stackMembership, withStack } from './stack.ts'
import { PULL_REQUEST_QUERY, STACK_FIELDS } from './query.ts'

/** GitHub refusing any query that holds the stack's fields. */
function withoutStacks() {
  const asked: string[] = []
  const ask = ((query: string) => {
    asked.push(query)
    return query.includes('stack')
      ? Promise.reject(new GhError("gh: Field 'stack' doesn't exist on type 'PullRequest'"))
      : Promise.resolve({ repository: { pullRequest: { number: 1 } } })
  }) as never
  return { ask, asked }
}

test('a stack GitHub cannot answer for does not take the pull request down with it', async () => {
  const { ask, asked } = withoutStacks()
  assert.deepEqual(await withStack(PULL_REQUEST_QUERY, {}, ask), { repository: { pullRequest: { number: 1 } } })
  assert.equal(asked.length, 2)
  assert.ok(asked[0]!.includes(STACK_FIELDS))
})

test('a failure of its own is reported as it came, and a rate limit is not asked about again', async () => {
  const gone = (() => Promise.reject(new GhError('Could not resolve to a Repository'))) as never
  await assert.rejects(withStack(PULL_REQUEST_QUERY, {}, gone), /Could not resolve/)
  let calls = 0
  const limited = (() => {
    calls++
    return Promise.reject(new GhError('GitHub rate limit reached, retrying after 10:00'))
  }) as never
  await assert.rejects(withStack(PULL_REQUEST_QUERY, {}, limited), /rate limit/)
  assert.equal(calls, 1)
})

test('only what GitHub answers elsewhere tells a pull request alone from one whose stack is missing', async () => {
  const says = (answer: string) => () => Promise.resolve(answer)
  assert.equal(await stackMembership('acme/app', 1, says('false\n')), null)
  assert.equal(await stackMembership('acme/app', 1, says('true\n')), 'stacked')
  assert.equal(await stackMembership('acme/app', 1, () => Promise.reject(new Error('offline'))), 'unknown')
})
