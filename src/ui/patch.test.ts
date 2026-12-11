import { assert, test } from 'orca/testing'
import { parsePatch } from './patch'

test('a patch row carries its old and new line numbers from the hunk header', () => {
  const rows = parsePatch(
    [
      '@@ -2,3 +2,3 @@ import x',
      ' keep',
      '-old',
      '+new',
      '@@ -40 +40,2 @@',
      '+added',
      '\\ No newline at end of file'
    ].join('\n')
  )
  assert.deepEqual(rows, [
    { kind: 'hunk', text: '@@ -2,3 +2,3 @@ import x' },
    { kind: 'context', oldLine: 2, newLine: 2, text: 'keep' },
    { kind: 'del', oldLine: 3, newLine: null, text: 'old' },
    { kind: 'add', oldLine: null, newLine: 3, text: 'new' },
    { kind: 'hunk', text: '@@ -40 +40,2 @@' },
    { kind: 'add', oldLine: null, newLine: 40, text: 'added' },
    { kind: 'note', oldLine: null, newLine: null, text: 'No newline at end of file' }
  ])
})

test('a patch ending with a newline gets no extra line', () => {
  assert.equal(parsePatch('@@ -1 +1 @@\n-a\n+b\n').length, 3)
})
