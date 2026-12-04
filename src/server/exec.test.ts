import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { findCommand, stderrReason } from './exec.ts'

/** Orca's install folder on Windows: the app, with its CLI under `resources/bin`. */
async function install() {
  const root = await mkdtemp(join(tmpdir(), 'orca-install-'))
  const bin = join(root, 'resources', 'bin')
  await mkdir(bin, { recursive: true })
  await writeFile(join(root, 'orca.exe'), '')
  await writeFile(join(bin, 'orca.exe'), '')
  await writeFile(join(bin, 'orca.cmd'), '')
  return { root, bin, app: join(root, 'orca.exe') }
}

test('a command is found by its Windows extension, never as a batch file', async () => {
  const { bin } = await install()
  assert.equal(findCommand('orca', [bin], ['.exe']), join(bin, 'orca.exe'))
  assert.equal(findCommand('orca', [bin], ['']), null)
})

test('orca never names the app the worker runs in, even with its folder first on the PATH', async () => {
  const { root, bin, app } = await install()
  assert.equal(findCommand('orca', [root, bin], ['.exe'], app), join(bin, 'orca.exe'))
  assert.equal(findCommand('orca', [root], ['.exe'], app), null)
})

test('a crashed Node script names its error, not where it threw', () => {
  const stderr = [
    'node:internal/modules/cjs/loader:1575',
    '  throw err;',
    '  ^',
    '',
    "Error: Cannot find module 'C:\work\repo'",
    '    at Module._resolveFilename (node:internal/modules/cjs/loader:1572:15)'
  ].join('\r\n')
  assert.equal(stderrReason(stderr), "Error: Cannot find module 'C:\work\repo'")
  assert.equal(stderrReason('\nHTTP 404: Not Found\r\nmore'), 'HTTP 404: Not Found')
  assert.equal(stderrReason('  \n'), null)
})
