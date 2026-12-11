export type TreeFolder<F> = { kind: 'folder'; name: string; path: string; children: TreeNode<F>[] }
export type TreeFile<F> = { kind: 'file'; name: string; file: F }
export type TreeNode<F> = TreeFolder<F> | TreeFile<F>

/**
 * Groups changed files by folder, as Orca's and VS Code's Source control trees: folders first, then files, each by name,
 * and a folder holding a single folder is compacted into one row (`src/web/views`).
 */
export function buildFileTree<F extends { filename: string }>(files: F[]): TreeNode<F>[] {
  const root: TreeFolder<F> = { kind: 'folder', name: '', path: '', children: [] }
  for (const file of files) {
    const parts = file.filename.split('/')
    let folder = root
    for (const part of parts.slice(0, -1)) {
      const path = folder.path ? `${folder.path}/${part}` : part
      let next = folder.children.find((n): n is TreeFolder<F> => n.kind === 'folder' && n.name === part)
      if (!next) {
        next = { kind: 'folder', name: part, path, children: [] }
        folder.children.push(next)
      }
      folder = next
    }
    folder.children.push({ kind: 'file', name: parts[parts.length - 1], file })
  }
  return root.children.map(compact).sort(byKindThenName)
}

function compact<F>(node: TreeNode<F>): TreeNode<F> {
  if (node.kind === 'file') return node
  let folder = node
  while (folder.children.length === 1 && folder.children[0].kind === 'folder') {
    const only = folder.children[0]
    folder = { ...only, name: `${folder.name}/${only.name}` }
  }
  return { ...folder, children: folder.children.map(compact).sort(byKindThenName) }
}

function byKindThenName<F>(a: TreeNode<F>, b: TreeNode<F>): number {
  if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
  return a.name.localeCompare(b.name)
}

/** Every folder of the tree, outermost first, as the keys its rows fold under. */
export function folderPaths<F>(nodes: TreeNode<F>[]): string[] {
  return nodes.flatMap((node) => (node.kind === 'folder' ? [node.path, ...folderPaths(node.children)] : []))
}
