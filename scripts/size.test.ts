/**
 * Tests the size script, whose cases bundle the typical use of each browser entry from `src/`.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Path from 'node:path'
import * as Util from 'node:util'
import { describe, expect, test } from 'vite-plus/test'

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
})
