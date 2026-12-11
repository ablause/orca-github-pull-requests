import { assert, test } from 'orca/testing'
import { buildFileTree, type TreeNode } from './file-tree'

const shape = (nodes: TreeNode<{ filename: string }>[]): unknown[] =>
  nodes.map((n) => (n.kind === 'file' ? n.name : { [n.name]: shape(n.children) }))

test('the file tree lists folders before files, each by name', () => {
  const tree = buildFileTree([{ filename: 'README.md' }, { filename: 'src/b.ts' }, { filename: 'src/a.ts' }])
  assert.deepEqual(shape(tree), [{ src: ['a.ts', 'b.ts'] }, 'README.md'])
})

test('a folder holding a single folder is compacted into one row', () => {
  const tree = buildFileTree([
    { filename: 'src/web/views/list.ts' },
    { filename: 'src/web/views/issue.ts' },
    { filename: 'src/web/style.ts' }
  ])
  assert.deepEqual(shape(tree), [{ 'src/web': [{ views: ['issue.ts', 'list.ts'] }, 'style.ts'] }])
  const folder = tree[0]
  assert.equal(folder.kind === 'folder' && folder.path, 'src/web')
})
