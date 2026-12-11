export type PatchRow =
  | { kind: 'hunk'; text: string }
  | { kind: 'add' | 'del' | 'context' | 'note'; oldLine: number | null; newLine: number | null; text: string }

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

/** Splits a unified diff into rows that carry their old and new line numbers, read from each hunk header. */
export function parsePatch(patch: string): PatchRow[] {
  let oldLine = 0
  let newLine = 0
  const lines = patch.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.map((line): PatchRow => {
    const hunk = HUNK.exec(line)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      return { kind: 'hunk', text: line }
    }
    const text = line.slice(1)
    if (line.startsWith('+')) return { kind: 'add', oldLine: null, newLine: newLine++, text }
    if (line.startsWith('-')) return { kind: 'del', oldLine: oldLine++, newLine: null, text }
    if (line.startsWith('\\')) return { kind: 'note', oldLine: null, newLine: null, text: line.slice(2) }
    return { kind: 'context', oldLine: oldLine++, newLine: newLine++, text }
  })
}
