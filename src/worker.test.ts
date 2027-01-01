import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as worker from './worker.ts'

test("removing a workspace refuses the repository's main checkout before anything runs", async () => {
  const host = mockHost({
    results: {
      'workspace.list': {
        truncated: false,
        workspaces: [
          { id: 'wt-main', kind: 'worktree', name: 'main', path: '/', branch: 'main', projectId: 'p1', hostId: 'local' }
        ]
      },
      'project.list': {
        truncated: false,
        projects: [{ id: 'p1', name: 'repo', path: '/', kind: 'git', hostId: 'local' }]
      }
    }
  })
  const plugin = await mountWorker(worker, { host })
  const workspace = { id: 'wt-main', branch: 'main', displayName: 'main', terminalIds: [] }
  await assert.rejects(plugin.request('workspace.remove', { workspace }), /main checkout/)
})

test('nothing is claimed about a workspace on another host, nor about a branch never tied to the PR', async () => {
  const row = { kind: 'worktree', name: 'feat', path: '/', branch: 'feat', projectId: 'p1' }
  const host = mockHost({
    results: {
      'workspace.list': {
        truncated: false,
        workspaces: [
          { ...row, id: 'wt-ssh', hostId: 'ssh:box' },
          { ...row, id: 'wt-here', hostId: 'local' }
        ]
      },
      'project.list': { truncated: false, projects: [] }
    }
  })
  const plugin = await mountWorker(worker, { host })
  const ask = (id: string | null) =>
    plugin.request('pr.unpushed', {
      repo: 'acme/app',
      number: 1,
      headRefName: 'feat',
      workspace: id ? { id, branch: 'feat', displayName: 'feat', terminalIds: [] } : null,
      lookUp: false
    })
  assert.equal(await ask('wt-ssh'), null)
  assert.equal(await ask('wt-here'), null)
  assert.equal(await ask(null), null)
})
