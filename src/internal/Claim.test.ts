/** Tests the claim of a configurable account: its bundle boundaries. @module */
import * as Path from 'node:path'
import * as Util from 'node:util'
import { rolldown } from 'vite/rolldown'
import { describe, expect, test } from 'vite-plus/test'

describe('from', () => {
  test('loads no module with a dynamic import that the root entry imports statically, so a bundler logs no warning', async () => {
    const logs: string[] = []
    const build = await rolldown({
      input: 'entry',
      onLog: (_level, log) => {
        if (log.code === 'INEFFECTIVE_DYNAMIC_IMPORT')
          logs.push(
            /src\/\S+\.ts/.exec(Util.stripVTControlCharacters(log.message))![0],
          )
      },
      platform: 'browser',
      plugins: [
        {
          load: (id) =>
            id === 'entry'
              ? `export { Accounts } from ${JSON.stringify(Path.join(import.meta.dirname, '..', 'index.ts'))}`
              : undefined,
          name: 'entry',
          resolveId: (id) => (id === 'entry' ? id : undefined),
        },
      ],
    })
    await build.generate({ format: 'esm' })
    await build.close()

    expect(logs).toMatchInlineSnapshot(`[]`)
  })
})
