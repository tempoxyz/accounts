/**
 * Tests the size script, whose cases bundle the typical use of each browser entry from `src/`.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Path from 'node:path'
import * as Util from 'node:util'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'

/** The size script. */
const script = Path.resolve(import.meta.dirname, 'size.ts')

describe('size', () => {
  test('measures the initial load of a wagmi app, with the connector of `accounts/wagmi`', async () => {
    const result = await Util.promisify(ChildProcess.execFile)(
      'node',
      [script, '--inputs', 'accounts/wagmi'],
      { encoding: 'utf8' },
    ).catch((error: { stderr: string }) => ({ stdout: error.stderr }))
    const lines = result.stdout.split('\n')

    expect(lines[0]).toMatchInlineSnapshot(
      `"Initial load of \`accounts/wagmi\`, by package, before minification:"`,
    )
    expect(
      lines.some((line) => line.endsWith('src/wagmi/index.ts')),
    ).toMatchInlineSnapshot(`true`)
  }, 60_000)

  test('leaves the entry of another run in place, as a run in the same checkout writes it', async () => {
    // The entry that a run of the script before this change wrote, and that it still reads.
    const folder = Path.resolve(import.meta.dirname, '../node_modules/.size')
    const entry = Path.join(folder, 'app.js')
    Fs.mkdirSync(folder, { recursive: true })
    Fs.writeFileSync(entry, 'export const other = 1')
    onTestFinished(() => Fs.rmSync(folder, { force: true, recursive: true }))

    const result = await Util.promisify(ChildProcess.execFile)(
      'node',
      [script, '--inputs', 'accounts/hint'],
      { encoding: 'utf8' },
    )

    expect({
      entry: Fs.existsSync(entry) ? Fs.readFileSync(entry, 'utf8') : undefined,
      line: result.stdout.split('\n')[0],
    }).toMatchInlineSnapshot(`
      {
        "entry": "export const other = 1",
        "line": "Initial load of \`accounts/hint\`, by package, before minification:",
      }
    `)
  }, 60_000)
})
