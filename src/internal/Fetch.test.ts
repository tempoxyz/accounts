/**
 * Tests of the base URL that a relative URL of a request resolves against. Each program sets the
 * page's URL and the document's base URL in a process of its own, so no test shares them.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Esbuild from 'esbuild'
import { describe, expect, test } from 'vite-plus/test'

describe('baseUrl', () => {
  /** Returns the base URL of a page at `page` whose document has the base URL `base`. */
  async function run(options: { base?: string; page?: string }) {
    const { base, page } = options
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Fetch from './Fetch.ts'",
          ...(page
            ? [`globalThis.location = new URL(${JSON.stringify(page)})`]
            : []),
          ...(base
            ? [`globalThis.document = { baseURI: ${JSON.stringify(base)} }`]
            : []),
          "console.log(Fetch.baseUrl() ?? 'none')",
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })

    const result = ChildProcess.spawnSync(
      process.execPath,
      ['--input-type=module'],
      { encoding: 'utf8', input: output.outputFiles[0]!.text, timeout: 15_000 },
    )
    return result.stdout.trim()
  }

  const page = 'https://app.example.com/users/42'
  const cases = [
    ['no page', {}, 'none'],
    ['a worker, which has no document', { page }, page],
    [
      'a base URL of the origin of the page',
      { base: 'https://app.example.com/', page },
      'https://app.example.com/',
    ],
    [
      'a base URL of another origin',
      { base: 'https://cdn.example.com/', page },
      page,
    ],
    [
      'a scheme without an origin, whose hosts compare as equal',
      { base: 'app://other.example/', page: 'app://app.example/users/42' },
      'app://app.example/users/42',
    ],
  ] as const

  for (const [name, options, expected] of cases)
    test(`returns ${expected} for ${name}`, async () => {
      const result = await run(options)

      expect(result).toBe(expected)
    }, 20_000)
})
