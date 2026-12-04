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
