/**
 * Tests of `Store.file` against files in a temporary directory.
 * @module
 */
import * as Esbuild from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { createHook } from 'node:async_hooks'
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs/promises'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { WebCryptoP256 } from 'ox'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import * as CliStore from '../internal/CliStore.js'
import * as Node from '../internal/Node.js'
import * as Session from '../Session.js'
import * as File from './File.js'

describe('Store.file', () => {
  test('behavior: parallel reads of the chain and session open the file once', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() => Fs.rm(directory, { force: true, recursive: true }))
    const store = File.create(Path.join(directory, 'store.json'))
    await store.setItem('session', { id: 'first' })
    let opens = 0
    const hook = createHook({
      init(_, type) {
        if (type === 'FILEHANDLE') opens++
      },
    })

    hook.enable()
    const [chain, session] = await Promise.all([
      store.getItem('session:chain'),
      store.getItem('session'),
    ]).finally(() => hook.disable())

    expect(opens).toMatchInlineSnapshot(`1`)
    expect(chain).toMatchInlineSnapshot(`undefined`)
    expect(session).toMatchInlineSnapshot(`
      {
        "id": "first",
      }
    `)
  })

  test('behavior: parallel reads of one entry return separate objects', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() => Fs.rm(directory, { force: true, recursive: true }))
    const store = File.create(Path.join(directory, 'store.json'))
    await store.setItem('session', { id: 'first' })

    const [first, second] = await Promise.all([
      store.getItem('session'),
      store.getItem('session'),
    ])

    expect(first === second).toMatchInlineSnapshot(`false`)
  })

  test('behavior: parallel reads of a deeply nested entry both return its value', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() => Fs.rm(directory, { force: true, recursive: true }))
    const path = Path.join(directory, 'store.json')
    const store = File.create(path)
    const nested = '{"child":'.repeat(1_800) + 'null' + '}'.repeat(1_800)
    await Fs.writeFile(path, '{"session":{"value":' + nested + '}}')

    const [first, second] = await Promise.all([
      store.getItem('session'),
      store.getItem('session'),
    ])

    expect(JSON.stringify(first)).toBe(nested)
    expect(JSON.stringify(second)).toBe(nested)
    expect(first === second).toMatchInlineSnapshot(`false`)
  })

  test('behavior: in a Worker with `nodejs_compat`, whose file system each isolate keeps in memory, creation throws NodeRequiredError', async () => {
    // A Worker's `node:fs` writes to memory of its isolate, which other isolates never read and
    // which an eviction drops, so a session there would vanish.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'neutral',
      stdin: {
        contents: [
          "import * as File from './File.ts'",
          'export default {',
          '  async fetch() {',
          '    try {',
          "      const store = File.create('/tmp/session.json')",
          "      await store.setItem('session', { refreshToken: 'refresh-token' })",
          "      return new Response('created')",
          '    } catch (error) {',
          "      return new Response(error.name + ': ' + error.message)",
          '    }',
          '  },',
          '}',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    // `no_global_navigator` removes `navigator`, so the check holds without it.
    const texts = await Promise.all(
      [['nodejs_compat'], ['nodejs_compat', 'no_global_navigator']].map(
        async (flags) => {
          const miniflare = new Miniflare(
            convertV4MiniflareOptions({
              compatibilityDate: '2026-10-01',
              compatibilityFlags: flags,
              modules: true,
              script: output.outputFiles[0]!.text,
            }),
          )
          onTestFinished(() => miniflare.dispose())
          const response = await miniflare.dispatchFetch('http://localhost/')
          return response.text()
        },
      ),
    )

    expect(texts).toMatchInlineSnapshot(`
      [
        "Store.NodeRequiredError: Invalid runtime: the runtime has no file system that persists. Run the program in Node, or use another store.",
        "Store.NodeRequiredError: Invalid runtime: the runtime has no file system that persists. Run the program in Node, or use another store.",
      ]
    `)
  })

  test('behavior: a stored string that ends with the bigint suffix or its escape reads back as written, beside a bigint, and fails no other key', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    const store = File.create(path)
    await store.setItem('siwe', {
      resources: [
        'x#__bigint',
        'x#__string',
        'x#__string#__bigint',
        '1#__bigint',
      ],
      statement: 'Sign in#__bigint',
    })
    await store.setItem('amount', 1n)

    // A file of an earlier version holds each string verbatim, also one that ends with the suffix
    // or its escape.
    const earlier = Path.join(directory, 'earlier.json')
    await Fs.writeFile(
      earlier,
      JSON.stringify({
        amount: { value: '2#__bigint' },
        other: { value: 'x#__bigint' },
        statement: { value: 'Sign in#__string' },
      }),
    )

    expect({
      amount: await store.getItem('amount'),
      earlier: {
        amount: await File.create(earlier).getItem('amount'),
        other: await File.create(earlier).getItem('other'),
        statement: await File.create(earlier).getItem('statement'),
      },
      siwe: await store.getItem('siwe'),
    }).toMatchInlineSnapshot(`
      {
        "amount": 1n,
        "earlier": {
          "amount": 2n,
          "other": "x#__bigint",
          "statement": "Sign in#__string",
        },
        "siwe": {
          "resources": [
            "x#__bigint",
            "x#__string",
            "x#__string#__bigint",
            "1#__bigint",
          ],
          "statement": "Sign in#__bigint",
        },
      }
    `)
    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('behavior: a stored `String` object that ends with the bigint suffix reads back as its string, and never as a bigint', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const store = File.create(Path.join(directory, 'store.json'))
    await store.setItem('boxed', { value: new String('5#__bigint') })

    const value = await store.getItem('boxed')

    expect(value).toMatchInlineSnapshot(`
      {
        "value": "5#__bigint",
      }
    `)
    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('behavior: a write to a damaged file rejects with the path and the fix, and quotes none of its tokens', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'session.json')
    const store = File.create(path)
    await store.setItem('session', {
      accessToken: 'access-token-secret',
      refreshToken: 'refresh-token-secret',
    })
    // A stray character where a value starts, such as from a hand edit, makes the parser quote the
    // characters around it.
    const text = await Fs.readFile(path, 'utf8')
    await Fs.writeFile(
      path,
      text.replace('"refreshToken":"', '"refreshToken":x"'),
    )

    const error = await store.setItem('session', undefined).then(
      () => undefined,
      (error: Error) => error,
    )

    expect({
      cause: error?.cause,
      message: error?.message.replace(directory, '<directory>'),
      name: error?.name,
    }).toMatchInlineSnapshot(`
      {
        "cause": undefined,
        "message": "Invalid file: <directory>/session.json holds no valid JSON. Remove the file, and sign in again.",
        "name": "Store.InvalidFileError",
      }
    `)
    await Fs.rm(directory, { force: true, recursive: true })
  })

  test.each(['null', '[]', '"session"'])(
    'behavior: a write to a file that holds %s rejects with InvalidFileError, and writes nothing',
    async (text) => {
      const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
      const path = Path.join(directory, 'session.json')
      await Fs.writeFile(path, text)
      const store = File.create(path)

      const error = await store.setItem('session', 'value').then(
        () => undefined,
        (error: Error) => error,
      )

      expect(error).toBeInstanceOf(File.InvalidFileError)
      expect(await Fs.readFile(path, 'utf8')).toBe(text)
      await Fs.rm(directory, { force: true, recursive: true })
    },
  )

  test('behavior: `update` writes each result on the value that its `fn` read, so concurrent updates of a key both land, and an insert of an absent value keeps the first one', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() => Fs.rm(directory, { force: true, recursive: true }))
    const store = File.create(Path.join(directory, 'store.json'))
    const other = File.create(Path.join(directory, 'store.json'))
    const add = (value: unknown) => {
      const next = ((value as number | undefined) ?? 0) + 1
      return { result: next, value: next }
    }
    const insert = (value: string) => (current: unknown) =>
      current === undefined
        ? { result: value, value }
        : { result: current, value: current }

    const counted = await Promise.all([
      store.update?.('count', add),
      other.update?.('count', add),
    ])
    const inserted = await Promise.all([
      store.update?.('key', insert('first')),
      other.update?.('key', insert('second')),
    ])

    // Either instance can take the lock first, so either insert can land. Both read the one that did.
    expect([
      [...counted].sort((a, b) => Number(a) - Number(b)),
      await store.getItem('count'),
      inserted[0] === inserted[1],
      (await store.getItem('key')) === inserted[0],
      ['first', 'second'].includes(inserted[0] as string),
    ]).toMatchInlineSnapshot(`
      [
        [
          1,
          2,
        ],
        2,
        true,
        true,
        true,
      ]
    `)
  })

  test('behavior: absent keys named constructor and toString create no file on removal or take', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() => Fs.rm(directory, { force: true, recursive: true }))
    const store = File.create(Path.join(directory, 'store.json'))

    await store.removeItem('constructor')
    await store.takeItem?.('toString')

    expect(await Fs.readdir(directory)).toMatchInlineSnapshot('[]')
  })

  test('behavior: a key named __proto__ survives a reopen and a write to another key', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() => Fs.rm(directory, { force: true, recursive: true }))
    const path = Path.join(directory, 'store.json')
    const store = File.create(path)

    await store.setItem('session', 'first')
    await store.setItem('__proto__', 'second')
    await store.setItem('session', 'third')

    expect(
      await File.create(path).takeItem?.('__proto__'),
    ).toMatchInlineSnapshot('"second"')
  })

  test('behavior: a removal of an absent entry writes no file, creates no folder, and leaves the file as it was', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const missing = Path.join(directory, 'missing', 'session.json')
    const path = Path.join(directory, 'session.json')
    const store = File.create(path)
    await store.setItem('session', 'value')
    const before = await Fs.stat(path)

    await File.create(missing).removeItem('tempo-id:signed-out')
    await store.removeItem('tempo-id:signed-out')
    const after = await Fs.stat(path)

    expect({
      folder: await Fs.stat(Path.dirname(missing)).then(
        () => true,
        () => false,
      ),
      replaced: after.ino !== before.ino,
      value: await store.getItem('session'),
    }).toMatchInlineSnapshot(`
      {
        "folder": false,
        "replaced": false,
        "value": "value",
      }
    `)
    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('behavior: a write of the value that an entry holds writes no file, so a second sign-out of a CLI leaves the file as it was', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    const create = () =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        store: File.create(path),
        url: 'http://127.0.0.1:9',
      })
    await create().signOut()
    // A file system can give a later file the inode of a removed one, so the change time tells a
    // replaced file too.
    const before = await Fs.stat(path, { bigint: true })

    // A second run of the CLI's logout finds the user signed out already.
    await create().signOut()
    const after = await Fs.stat(path, { bigint: true })

    expect({
      replaced: after.ino !== before.ino || after.ctimeNs !== before.ctimeNs,
      signedOut: await File.create(path).getItem(
        'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]:signed-out',
      ),
    }).toMatchInlineSnapshot(`
      {
        "replaced": false,
        "signedOut": true,
      }
    `)
    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('behavior: a write of the value that an entry holds persists a change that the value receives after the call, before the queued write', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    const store = File.create(path)
    await store.setItem('key', { amount: 1 })
    const value = { amount: 1 }

    const write = store.setItem('key', value)
    value.amount = 2
    await write

    expect(await File.create(path).getItem('key')).toMatchInlineSnapshot(`
      {
        "amount": 2,
      }
    `)
    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('behavior: a write of another expiry or another value replaces the file', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    const store = File.create(path)
    const stat = async () => {
      const { ctimeNs, ino } = await Fs.stat(path, { bigint: true })
      return `${ino}:${ctimeNs}`
    }
    const expiresAt = Date.now() + 60_000
    await store.setItem('key', { amount: 1n })
    const files = [await stat()]
    await store.setItem('key', { amount: 1n })
    files.push(await stat())
    await store.setItem('key', { amount: 1n }, { expiresAt })
    files.push(await stat())
    await store.setItem('key', { amount: 1n }, { expiresAt })
    files.push(await stat())
    await store.setItem('key', { amount: 2n }, { expiresAt })
    files.push(await stat())

    expect({
      replaced: files.slice(1).map((file, index) => file !== files[index]),
      value: await store.getItem('key'),
    }).toMatchInlineSnapshot(`
      {
        "replaced": [
          false,
          true,
          false,
          true,
        ],
        "value": {
          "amount": 2n,
        },
      }
    `)
    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('behavior: without a path, the file is `id/store.json` in the folder of `TEMPO_HOME`, or else in `~/.tempo`', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const before = { home: process.env.HOME, tempo: process.env.TEMPO_HOME }
    // Node reads the user's home directory from `HOME`, so the test writes no file of the user's.
    process.env.HOME = Path.join(directory, 'home')

    try {
      process.env.TEMPO_HOME = Path.join(directory, 'tempo')
      await File.create().setItem('named', true)
      // An empty value names no folder, as an absent one.
      process.env.TEMPO_HOME = ''
      await File.create().setItem('empty', true)
      delete process.env.TEMPO_HOME
      await File.create().setItem('absent', true)
    } finally {
      for (const [name, value] of [
        ['HOME', before.home],
        ['TEMPO_HOME', before.tempo],
      ] as const)
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
    }

    const files = (await Fs.readdir(directory, { recursive: true })).sort()
    expect(
      await Promise.all(
        files
          .filter((file) => file.endsWith('.json'))
          .map(async (file) => {
            const path = Path.join(directory, file)
            const [folder, stat, text] = await Promise.all([
              Fs.stat(Path.dirname(path)),
              Fs.stat(path),
              Fs.readFile(path, 'utf8'),
            ])
            return `${file} ${(folder.mode & 0o777).toString(8)} ${(stat.mode & 0o777).toString(8)} ${text}`
          }),
      ),
    ).toMatchInlineSnapshot(`
      [
        "home/.tempo/id/store.json 700 600 {"empty":{"value":true},"absent":{"value":true}}",
        "tempo/id/store.json 700 600 {"named":{"value":true}}",
      ]
    `)
    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('behavior: a process that exits while it holds a lock removes its lock file', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    // The process holds the lock of a key with a hold that never settles, such as a fill whose
    // transaction was never signed, and exits once nothing else keeps it alive.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as File from './File.ts'",
          `const store = File.create(${JSON.stringify(path)})`,
          'const held = Promise.withResolvers()',
          "void store.lock('key', () => { held.resolve(); return new Promise(() => {}) })",
          'await held.promise',
          "console.log((await import('node:fs')).readdirSync(" +
            JSON.stringify(directory) +
            ").filter((name) => name.endsWith('.lock')).length)",
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    const held = await new Promise<string>((resolve, reject) => {
      const child = ChildProcess.spawn(process.execPath, [
        '--input-type=module',
      ])
      let stderr = ''
      let stdout = ''
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
      })
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString()
      })
      child.on('close', (code) => {
        if (code === 0) resolve(stdout.trim())
        else reject(new Error(stderr))
      })
      child.stdin.end(output.outputFiles[0]!.text)
    })
    const locks = (await Fs.readdir(directory)).filter((name) =>
      name.endsWith('.lock'),
    )
    await Fs.rm(directory, { force: true, recursive: true })
    // The process held one lock file before it exited, and left none.
    expect({ held, locks }).toMatchInlineSnapshot(`
      {
        "held": "1",
        "locks": [],
      }
    `)
  })

  test('behavior: a process that a signal ends while it holds a lock removes its lock file, and ends by the signal', async () => {
    // A CLI that Ctrl+C or a service manager ends during a refresh never runs its `exit` listeners,
    // so without a signal listener its lock file stays, and the next run waits for the stale lock.
    const run = async (signal: 'SIGINT' | 'SIGTERM', handled: boolean) => {
      const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
      const path = Path.join(directory, 'store.json')
      const locks = () =>
        "(await import('node:fs')).readdirSync(" +
        JSON.stringify(directory) +
        ").filter((name) => name.endsWith('.lock')).length"
      const output = await Esbuild.build({
        bundle: true,
        format: 'esm',
        logLevel: 'silent',
        platform: 'node',
        stdin: {
          contents: [
            "import * as File from './File.ts'",
            `const store = File.create(${JSON.stringify(path)})`,
            // An app with its own listener handles the signal, and keeps the lock until it exits.
            ...(handled
              ? [
                  `process.once(${JSON.stringify(signal)}, async () => {`,
                  `  console.log('handled ' + ${locks()})`,
                  '  process.exit(0)',
                  '})',
                ]
              : []),
            'const held = Promise.withResolvers()',
            "void store.lock('key', () => { held.resolve(); return new Promise(() => {}) })",
            'await held.promise',
            // The interval keeps the process alive until the signal.
            'setInterval(() => {}, 1_000)',
            `console.log('held ' + ${locks()})`,
          ].join('\n'),
          loader: 'ts',
          resolveDir: import.meta.dirname,
        },
        write: false,
      })
      const result = await new Promise<{
        code: number | null
        signal: string | null
        stdout: string
      }>((resolve) => {
        const child = ChildProcess.spawn(process.execPath, [
          '--input-type=module',
        ])
        let stdout = ''
        child.stdout.once('data', () => child.kill(signal))
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString()
        })
        child.on('close', (code, signal) =>
          resolve({ code, signal, stdout: stdout.trim() }),
        )
        child.stdin.end(output.outputFiles[0]!.text)
      })
      const left = (await Fs.readdir(directory)).filter((name) =>
        name.endsWith('.lock'),
      ).length
      await Fs.rm(directory, { force: true, recursive: true })
      return { ...result, left }
    }

    const results = {
      SIGINT: await run('SIGINT', false),
      SIGTERM: await run('SIGTERM', false),
      handled: await run('SIGINT', true),
    }

    expect(results).toMatchInlineSnapshot(`
      {
        "SIGINT": {
          "code": null,
          "left": 0,
          "signal": "SIGINT",
          "stdout": "held 1",
        },
        "SIGTERM": {
          "code": null,
          "left": 0,
          "signal": "SIGTERM",
          "stdout": "held 1",
        },
        "handled": {
          "code": 0,
          "left": 0,
          "signal": null,
          "stdout": "held 1
      handled 1",
        },
      }
    `)
  })

  test('behavior: a process that exits while it holds a lock that it took over from its own earlier hold removes the lock file', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    // The first hold of the process goes stale, and a second hold of the same process takes its lock
    // over. The first hold then ends, and the process exits during the second, which never settles.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Fs from 'node:fs'",
          "import * as File from './File.ts'",
          `const store = File.create(${JSON.stringify(path)})`,
          `const directory = ${JSON.stringify(directory)}`,
          'const first = Promise.withResolvers()',
          'const firstHeld = Promise.withResolvers()',
          "const done = store.lock('key', () => { firstHeld.resolve(); return first.promise })",
          'await firstHeld.promise',
          "const lock = Fs.readdirSync(directory).find((name) => name.endsWith('.lock'))",
          'const past = new Date(Date.now() - 60_000)',
          'Fs.utimesSync(directory + "/" + lock, past, past)',
          'const secondHeld = Promise.withResolvers()',
          "void store.lock('key', () => { secondHeld.resolve(); return new Promise(() => {}) })",
          'await secondHeld.promise',
          'first.resolve()',
          'await done',
          "console.log(Fs.readdirSync(directory).filter((name) => name.endsWith('.lock')).length)",
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    const held = await new Promise<string>((resolve, reject) => {
      const child = ChildProcess.spawn(process.execPath, [
        '--input-type=module',
      ])
      let stderr = ''
      let stdout = ''
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
      })
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString()
      })
      child.on('close', (code) => {
        if (code === 0) resolve(stdout.trim())
        else reject(new Error(stderr))
      })
      child.stdin.end(output.outputFiles[0]!.text)
    })
    const locks = (await Fs.readdir(directory)).filter((name) =>
      name.endsWith('.lock'),
    )
    await Fs.rm(directory, { force: true, recursive: true })
    // The second hold held one lock file before the process exited, which left none.
    expect({ held, locks }).toMatchInlineSnapshot(`
      {
        "held": "1",
        "locks": [],
      }
    `)
  })

  test('behavior: a process that exits after another process took its lock over leaves that lock in place', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    // The hold of the process never settles, and another process takes its lock over. The process
    // then exits. A lock that the exit moved aside, even for a moment, would let a waiter of a third
    // process create its own lock meanwhile, and moving it changes its status change time.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Fs from 'node:fs'",
          "import * as File from './File.ts'",
          `const store = File.create(${JSON.stringify(path)})`,
          `const directory = ${JSON.stringify(directory)}`,
          'const held = Promise.withResolvers()',
          "void store.lock('key', () => { held.resolve(); return new Promise(() => {}) })",
          'await held.promise',
          "const lock = directory + '/' + Fs.readdirSync(directory).find((name) => name.endsWith('.lock'))",
          'Fs.rmSync(lock)',
          "Fs.writeFileSync(lock, 'successor', { flag: 'wx' })",
          'const { ctimeNs, ino } = Fs.statSync(lock, { bigint: true })',
          'console.log(JSON.stringify({ ctimeNs: String(ctimeNs), ino: String(ino) }))',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    const before = await new Promise<string>((resolve, reject) => {
      const child = ChildProcess.spawn(process.execPath, [
        '--input-type=module',
      ])
      let stderr = ''
      let stdout = ''
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
      })
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString()
      })
      child.on('close', (code) => {
        if (code === 0) resolve(stdout.trim())
        else reject(new Error(stderr))
      })
      child.stdin.end(output.outputFiles[0]!.text)
    })
    const locks = await Promise.all(
      (await Fs.readdir(directory))
        .filter((name) => name.endsWith('.lock'))
        .map(async (name) => {
          const lock = Path.join(directory, name)
          const { ctimeNs, ino } = await Fs.stat(lock, { bigint: true })
          return {
            content: await Fs.readFile(lock, 'utf8'),
            untouched:
              JSON.stringify({ ctimeNs: String(ctimeNs), ino: String(ino) }) ===
              before,
          }
        }),
    )
    await Fs.rm(directory, { force: true, recursive: true })
    // The lock of the other process stayed in place, and the exit never moved it.
    expect(locks).toMatchInlineSnapshot(`
      [
        {
          "content": "successor",
          "untouched": true,
        },
      ]
    `)
  })

  test('behavior: sends one refresh for two processes on one file, whose Web Locks span one process', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    await File.create(path).setItem(
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]',
      {
        state: {
          session: Session.from({
            accessToken: 'access-token',
            expiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-token',
            user: { email: 'user@example.com', id: 'user_1' },
          }),
        },
        version: 0,
      },
    )
    // Each process runs Node with its global `navigator`, whose Web Locks span only that process.
    // `fetch` records each request, and answers the refresh with new tokens after 200 milliseconds.
    const output = await Esbuild.build({
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      stdin: {
        contents: [
          "import * as Fs from 'node:fs/promises'",
          "import * as Path from 'node:path'",
          "import * as Accounts from '../Accounts.ts'",
          "import * as Store from '../Store.ts'",
          'const requests = []',
          `const path = ${JSON.stringify(path)}`,
          'const accounts = Accounts.create({',
          '  chain: 1337,',
          "  clientId: 'https://app.example.com',",
          '  async fetch(input, init) {',
          "    const token = new URLSearchParams(String(init?.body)).get('refresh_token')",
          "    requests.push(new URL(String(input)).pathname + ' ' + token)",
          '    await new Promise((resolve) => setTimeout(resolve, 200))',
          "    return Response.json({ access_token: 'access-token-1', expires_in: 3600, refresh_token: 'refresh-token-1', token_type: 'Bearer' })",
          '  },',
          '  store: Store.file(path),',
          "  url: 'http://127.0.0.1:9',",
          '})',
          'await accounts.session.get()',
          // Both processes refresh once both hold the stored session. The wait ends after 10 seconds.
          "await Fs.writeFile(Path.join(Path.dirname(path), 'ready-' + crypto.randomUUID()), '')",
          'for (let attempt = 0; ; attempt++) {',
          "  const ready = (await Fs.readdir(Path.dirname(path))).filter((name) => name.startsWith('ready-'))",
          '  if (ready.length === 2) break',
          "  if (attempt > 1_000) throw new Error('The other process never loaded the session.')",
          '  await new Promise((resolve) => setTimeout(resolve, 10))',
          '}',
          'const session = await accounts.session.refresh()',
          'console.log(JSON.stringify({ refreshToken: session?.refreshToken, requests }))',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    const run = () =>
      new Promise<string>((resolve, reject) => {
        const child = ChildProcess.spawn(process.execPath, [
          '--input-type=module',
        ])
        let stderr = ''
        let stdout = ''
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString()
        })
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString()
        })
        child.on('close', (code) => {
          if (code === 0) resolve(stdout)
          else reject(new Error(stderr))
        })
        child.stdin.end(output.outputFiles[0]!.text)
      })

    const results = await Promise.all([run(), run()])
    await Fs.rm(directory, { force: true, recursive: true })

    const parsed = results.map(
      (result) =>
        JSON.parse(result) as { refreshToken: string; requests: string[] },
    )
    expect({
      refreshTokens: parsed.map((result) => result.refreshToken),
      requests: parsed.flatMap((result) => result.requests),
    }).toMatchInlineSnapshot(`
      {
        "refreshTokens": [
          "refresh-token-1",
          "refresh-token-1",
        ],
        "requests": [
          "/oauth2/token refresh-token",
        ],
      }
    `)
  }, 60_000)

  test('behavior: lock keeps a hold longer than the stale lock from the lock of another store of the file', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    const first = File.create(path)
    const second = File.create(path)
    const events: string[] = []
    let holding = () => {}
    const holds = new Promise<void>((resolve) => (holding = resolve))

    // The first hold lasts longer than the 10 seconds after which a lock without renewal is stale.
    const held = first.lock!('session', async () => {
      const started = Date.now()
      events.push('first start')
      holding()
      await expect
        .poll(() => Date.now() - started, { interval: 500, timeout: 15_000 })
        .toBeGreaterThan(10_500)
      events.push('first end')
    })
    await holds
    await second.lock!('session', () => {
      events.push('second start')
      return Promise.resolve()
    })
    await held
    await Fs.rm(directory, { force: true, recursive: true })

    expect(events).toMatchInlineSnapshot(`
      [
        "first start",
        "first end",
        "second start",
      ]
    `)
  }, 30_000)

  test('error: an already aborted lock rejects with the signal reason even when the store directory is a file', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    onTestFinished(() => Fs.rm(directory, { force: true, recursive: true }))
    const path = Path.join(directory, 'blocked')
    await Fs.writeFile(path, '')
    const store = File.create(Path.join(path, 'store.json'))
    const signal = AbortSignal.abort(new Error('gave up'))

    const result = store.lock!('session', () => Promise.resolve('held'), {
      signal,
    })

    const error = await result.catch((error: unknown) => error)
    expect(error === signal.reason).toMatchInlineSnapshot(`true`)
  })

  test('behavior: an aborted signal ends the wait for the lock that another store of the file holds, which then runs no fn', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    const first = File.create(path)
    const second = File.create(path)
    const events: string[] = []
    const release = Promise.withResolvers<void>()
    const holding = Promise.withResolvers<void>()
    const held = first.lock!('session', async () => {
      events.push('first start')
      holding.resolve()
      await release.promise
      events.push('first end')
    })
    await holding.promise

    const controller = new AbortController()
    const waiting = second.lock!(
      'session',
      () => {
        events.push('second start')
        return Promise.resolve()
      },
      { signal: controller.signal },
    )
    controller.abort(new Error('gave up'))
    const error = await waiting.catch((error: Error) => error.message)
    release.resolve()
    await held
    // A waiter that kept polling would take the lock once the first store ends it.
    await new Promise((resolve) => setTimeout(resolve, 200))
    await Fs.rm(directory, { force: true, recursive: true })

    expect({ error, events }).toMatchInlineSnapshot(`
      {
        "error": "gave up",
        "events": [
          "first start",
          "first end",
        ],
      }
    `)
  })

  test('behavior: lock removes the lock file of a relative path after its hold changes the working directory', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const other = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const cwd = process.cwd()
    process.chdir(directory)
    const store = File.create('store.json')

    await store.lock!('session', () => {
      process.chdir(other)
      return Promise.resolve()
    })
    process.chdir(cwd)
    const names = await Fs.readdir(directory)
    await Fs.rm(directory, { force: true, recursive: true })
    await Fs.rm(other, { force: true, recursive: true })

    expect(
      names.filter((name) => name.endsWith('.lock')),
    ).toMatchInlineSnapshot(`[]`)
  })

  test('behavior: a relative path under a working directory whose name is not UTF-8 throws, and writes no file', async () => {
    const directory = await Fs.realpath(
      await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-')),
    )
    // The working directory is the byte 0xff, which decodes as U+FFFD, beside a folder that U+FFFD names.
    const bad = Buffer.concat([
      Buffer.from(`${directory}/`),
      Buffer.from([0xff]),
    ])
    await Fs.mkdir(bad)
    await Fs.mkdir(Path.join(directory, '\uFFFD'))
    await Fs.symlink(bad, Path.join(directory, 'link'))
    const cwd = process.cwd()
    process.chdir(Path.join(directory, 'link'))
    const error = (() => {
      try {
        File.create('store.json')
        return undefined
      } catch (error) {
        return error
      } finally {
        process.chdir(cwd)
      }
    })()
    const files = {
      bad: await Fs.readdir(bad),
      other: await Fs.readdir(Path.join(directory, '\uFFFD')),
    }
    await Fs.rm(directory, { force: true, recursive: true })

    expect(error).toBeInstanceOf(File.WorkingDirectoryError)
    expect((error as Error).message).toMatchInlineSnapshot(
      `"Relative path: store.json needs an absolute path, since the name of the working directory is not UTF-8."`,
    )
    expect(files).toMatchInlineSnapshot(`
      {
        "bad": [],
        "other": [],
      }
    `)
  })

  test('behavior: a relative path names the file of the working directory at creation, also after the program changes it', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const other = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const cwd = process.cwd()
    process.chdir(directory)
    const store = File.create('store.json')
    await store.setItem('session', 'session-1')

    process.chdir(other)
    const value = await store.getItem('session')
    await store.setItem('chain', 'chain-1')
    process.chdir(cwd)
    const files = {
      directory: await Fs.readdir(directory),
      other: await Fs.readdir(other),
    }
    await Fs.rm(directory, { force: true, recursive: true })
    await Fs.rm(other, { force: true, recursive: true })

    expect({ files, value }).toMatchInlineSnapshot(`
      {
        "files": {
          "directory": [
            "store.json",
          ],
          "other": [],
        },
        "value": "session-1",
      }
    `)
  })

  test('behavior: a sign-out of one instance empties the session of the other instances in the process on the file, of one store or of another store of its path', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    const name =
      'tempo-id:session:["http://127.0.0.1:9","https://app.example.com",1337]'
    await File.create(path).setItem(name, {
      state: {
        session: Session.from({
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const create = (store: ReturnType<typeof File.create>) =>
      Accounts.create({
        chain: 1337,
        clientId: 'https://app.example.com',
        store,
        url: 'http://127.0.0.1:9',
      })
    const store = File.create(path)
    const first = create(store)
    const second = create(store)
    const third = create(File.create(path))
    await Promise.all(
      [first, second, third].map((accounts) => accounts.session.get()),
    )

    // Nothing listens at Tempo ID's URL, so the revocation fails, but the sign-out empties the store.
    await first.signOut().catch(() => undefined)

    // Each session reads the sign-out in a later microtask, after the save of the empty session.
    const read = async () =>
      (await Promise.all([second.session.get(), third.session.get()])).map(
        (session) => session?.refreshToken ?? null,
      )
    await expect.poll(read, { timeout: 1_000 }).toEqual([null, null])

    expect(await read()).toMatchInlineSnapshot(`
      [
        null,
        null,
      ]
    `)
    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('behavior: takeItem returns a value once across two stores of one file, such as of two processes', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'session.json')
    const first = File.create(path)
    const second = File.create(path)
    await first.setItem('challenge', 'value')

    const taken = await Promise.all(
      [first, second, first, second].map((store) =>
        Promise.resolve(store.takeItem?.('challenge')),
      ),
    )

    expect({
      after: await second.getItem('challenge'),
      taken: taken.filter((value) => value !== undefined),
    }).toMatchInlineSnapshot(`
      {
        "after": undefined,
        "taken": [
          "value",
        ],
      }
    `)
    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('error: a non-extractable CryptoKey, as a browser access key, rejects before it takes the lock, and leaves the folder as it was', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    const store = File.create(path)
    const keyPair = await WebCryptoP256.createKeyPair()
    // Another process holds the lock, so a write that takes it waits instead of rejecting.
    await Fs.writeFile(`${path}.lock`, 'other')

    const error = await store
      .setItem('session', { accessKey: { keyPair } })
      .then(
        () => undefined,
        (error: Error) => error,
      )

    expect({
      files: (await Fs.readdir(directory)).sort(),
      message: String(error),
    }).toMatchInlineSnapshot(`
      {
        "files": [
          "store.json.lock",
        ],
        "message": "TypeError: Unserializable value: a non-extractable access key has no JSON form. In a browser, keep the session in the default store.",
      }
    `)

    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('error: a CryptoKey that the value receives after the call, before the queued write, rejects the write, and leaves no file', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    const store = File.create(path)
    const keyPair = await WebCryptoP256.createKeyPair()
    const value: { accessKey?: unknown } = {}

    const write = store.setItem('session', value)
    value.accessKey = { keyPair }
    const error = await write.then(
      () => undefined,
      (error: Error) => error,
    )

    expect({
      files: (await Fs.readdir(directory)).sort(),
      message: String(error),
    }).toMatchInlineSnapshot(`
      {
        "files": [],
        "message": "TypeError: Unserializable value: a non-extractable access key has no JSON form. In a browser, keep the session in the default store.",
      }
    `)

    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('behavior: a write removes the temporary file of a write that ended before its rename, with the tokens that it held', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    const store = File.create(path)
    await store.setItem('session', { refreshToken: 'refresh-token-secret' })
    // A process that ended between its write and its rename, such as at Ctrl-C, left its file.
    const stale = `${path}.${crypto.randomUUID()}.tmp`
    await Fs.writeFile(
      stale,
      '{"session":{"value":{"refreshToken":"refresh-token-secret"}}}',
      { mode: 0o600 },
    )
    const past = new Date(Date.now() - 60_000)
    await Fs.utimes(stale, past, past)

    await store.removeItem('session')

    expect((await Fs.readdir(directory)).sort()).toMatchInlineSnapshot(`
      [
        "store.json",
      ]
    `)

    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('behavior: a write of the value that an entry holds removes the temporary file of a write that ended before its rename, with the tokens that it held', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    const store = File.create(path)
    await store.setItem('signed-out', true)
    // A sign-in that ended between its write and its rename, such as at Ctrl-C, left its file.
    const stale = `${path}.${crypto.randomUUID()}.tmp`
    await Fs.writeFile(
      stale,
      '{"session":{"value":{"refreshToken":"refresh-token-secret"}}}',
      { mode: 0o600 },
    )
    const past = new Date(Date.now() - 60_000)
    await Fs.utimes(stale, past, past)

    // A later sign-out writes the signed-out mark that the file holds.
    await store.setItem('signed-out', true)

    expect((await Fs.readdir(directory)).sort()).toMatchInlineSnapshot(`
      [
        "store.json",
      ]
    `)
    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('behavior: a write keeps a temporary file younger than the stale lock, which another process can still rename', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    const store = File.create(path)
    const recent = `${path}.00000000-0000-4000-8000-000000000000.tmp`
    await Fs.writeFile(recent, '{}', { mode: 0o600 })

    await store.setItem('session', { refreshToken: 'refresh-token-secret' })

    expect((await Fs.readdir(directory)).sort()).toMatchInlineSnapshot(`
      [
        "store.json",
        "store.json.00000000-0000-4000-8000-000000000000.tmp",
      ]
    `)

    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('behavior: a write succeeds when a stale temporary file cannot be removed, such as a folder of that name', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const path = Path.join(directory, 'store.json')
    const store = File.create(path)
    const stuck = `${path}.00000000-0000-4000-8000-000000000000.tmp`
    await Fs.mkdir(stuck)
    const past = new Date(Date.now() - 60_000)
    await Fs.utimes(stuck, past, past)

    const error = await store
      .setItem('session', { refreshToken: 'refresh-token-secret' })
      .then(
        () => undefined,
        (error: Error) => error.name,
      )

    expect(error).toMatchInlineSnapshot(`undefined`)

    await Fs.rm(directory, { force: true, recursive: true })
  })

  test('behavior: lock removes the lock file of a `~/` path under a relative `HOME` after its hold changes the working directory', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const other = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const before = process.env.HOME
    const cwd = process.cwd()
    process.chdir(directory)
    process.env.HOME = 'home'
    try {
      const store = File.create('~/store.json')
      await store.lock!('session', () => {
        process.chdir(other)
        return Promise.resolve()
      })
    } finally {
      process.chdir(cwd)
      if (before === undefined) delete process.env.HOME
      else process.env.HOME = before
    }
    const names = await Fs.readdir(Path.join(directory, 'home'))
    await Fs.rm(directory, { force: true, recursive: true })
    await Fs.rm(other, { force: true, recursive: true })

    expect(
      names.filter((name) => name.endsWith('.lock')),
    ).toMatchInlineSnapshot(`[]`)
  })

  test('behavior: the store of a `cli:` instance under a relative `TEMPO_HOME` keeps the file of its creation after the CLI changes the working directory', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const other = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const before = process.env.TEMPO_HOME
    const cwd = process.cwd()
    process.chdir(directory)
    process.env.TEMPO_HOME = '.tempo'
    try {
      const store = CliStore.get('cli:acme-deploy')!
      process.chdir(other)
      await store.setItem('session', 'session-1')
    } finally {
      process.chdir(cwd)
      if (before === undefined) delete process.env.TEMPO_HOME
      else process.env.TEMPO_HOME = before
    }
    const files = {
      directory: (await Fs.readdir(directory, { recursive: true })).sort(),
      other: (await Fs.readdir(other, { recursive: true })).sort(),
    }
    await Fs.rm(directory, { force: true, recursive: true })
    await Fs.rm(other, { force: true, recursive: true })

    expect(files).toMatchInlineSnapshot(`
      {
        "directory": [
          ".tempo",
          ".tempo/id",
          ".tempo/id/store.json",
        ],
        "other": [],
      }
    `)
  })

  test('behavior: the store of a `cli:` instance under a relative `TEMPO_HOME` and a working directory whose name is not UTF-8 fails each call, also after the CLI changes the working directory', async () => {
    const directory = await Fs.realpath(
      await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-')),
    )
    const other = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    // The working directory is the byte 0xff, which decodes as U+FFFD, beside a folder that U+FFFD names.
    const bad = Buffer.concat([
      Buffer.from(`${directory}/`),
      Buffer.from([0xff]),
    ])
    await Fs.mkdir(bad)
    await Fs.mkdir(Path.join(directory, '\uFFFD'))
    await Fs.symlink(bad, Path.join(directory, 'link'))
    const before = process.env.TEMPO_HOME
    const cwd = process.cwd()
    process.chdir(Path.join(directory, 'link'))
    process.env.TEMPO_HOME = '.tempo'
    const error = await (async () => {
      try {
        const store = CliStore.get('cli:acme-deploy')!
        process.chdir(other)
        await store.setItem('session', 'session-1')
        return undefined
      } catch (error) {
        return error
      } finally {
        process.chdir(cwd)
        if (before === undefined) delete process.env.TEMPO_HOME
        else process.env.TEMPO_HOME = before
      }
    })()
    const files = {
      bad: await Fs.readdir(bad),
      other: await Fs.readdir(other),
    }
    await Fs.rm(directory, { force: true, recursive: true })
    await Fs.rm(other, { force: true, recursive: true })

    expect(error).toBeInstanceOf(File.WorkingDirectoryError)
    expect(files).toMatchInlineSnapshot(`
      {
        "bad": [],
        "other": [],
      }
    `)
  })

  test('behavior: a path keeps its `..` after a symlink, so the OS follows the symlink first', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    await Fs.mkdir(Path.join(directory, 'p'))
    await Fs.mkdir(Path.join(directory, 'q', 'sub'), { recursive: true })
    await Fs.symlink(
      Path.join(directory, 'q', 'sub'),
      Path.join(directory, 'p', 'link'),
    )
    const store = File.create(`${directory}/p/link/../store.json`)
    await store.setItem('session', 'session-1')
    const files = {
      p: (await Fs.readdir(Path.join(directory, 'p'))).sort(),
      q: (await Fs.readdir(Path.join(directory, 'q'))).sort(),
    }
    await Fs.rm(directory, { force: true, recursive: true })

    expect(files).toMatchInlineSnapshot(`
      {
        "p": [
          "link",
        ],
        "q": [
          "store.json",
          "sub",
        ],
      }
    `)
  })

  test('behavior: a `~/` path folds its `..` in the home directory, as before, also after a symlink', async () => {
    const directory = await Fs.realpath(
      await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-')),
    )
    await Fs.mkdir(Path.join(directory, 'home'))
    await Fs.mkdir(Path.join(directory, 'q', 'sub'), { recursive: true })
    await Fs.symlink(
      Path.join(directory, 'q', 'sub'),
      Path.join(directory, 'home', 'link'),
    )
    const before = process.env.HOME
    process.env.HOME = Path.join(directory, 'home')
    try {
      await File.create('~/link/../store.json').setItem('session', 'session-1')
    } finally {
      if (before === undefined) delete process.env.HOME
      else process.env.HOME = before
    }
    const files = {
      home: (await Fs.readdir(Path.join(directory, 'home'))).sort(),
      q: (await Fs.readdir(Path.join(directory, 'q'))).sort(),
    }
    await Fs.rm(directory, { force: true, recursive: true })

    expect(files).toMatchInlineSnapshot(`
      {
        "home": [
          "link",
          "store.json",
        ],
        "q": [
          "sub",
        ],
      }
    `)
  })

  test('behavior: the connection key of a path through a folder whose name is not UTF-8 names no other folder', async () => {
    const node = { Os, Path }
    const directory = await Fs.realpath(
      await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-')),
    )
    // A folder whose name is the byte 0xff, which decodes as U+FFFD, beside a folder that U+FFFD names.
    await Fs.mkdir(
      Buffer.concat([Buffer.from(`${directory}/`), Buffer.from([0xff])]),
    )
    await Fs.mkdir(Path.join(directory, '\uFFFD'))
    await Fs.mkdir(Path.join(directory, 'other'))
    await Fs.mkdir(Path.join(directory, 'p'))
    await Fs.symlink(
      Buffer.concat([Buffer.from(`${directory}/`), Buffer.from([0xff])]),
      Path.join(directory, 'p', 'bad'),
    )
    await Fs.symlink(
      Path.join(directory, 'other'),
      Path.join(directory, '\uFFFD', 'x'),
    )
    const key = (path: string) => Node.resolve(`${directory}/${path}`, node)
    const other = key('p/bad/x/store.json') === key('other/store.json')
    await Fs.rm(directory, { force: true, recursive: true })

    expect(other).toBe(false)
  })

  test('behavior: a `..` after a symlink to a folder whose name is not UTF-8 keys the parent of its target', async () => {
    const node = { Os, Path }
    const directory = await Fs.realpath(
      await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-')),
    )
    // `p/bad` links to `q/<0xff>`, so `p/bad/..` is `q` for the OS.
    await Fs.mkdir(Path.join(directory, 'p'))
    await Fs.mkdir(Path.join(directory, 'q'))
    await Fs.mkdir(
      Buffer.concat([Buffer.from(`${directory}/q/`), Buffer.from([0xff])]),
    )
    await Fs.symlink(
      Buffer.concat([Buffer.from(`${directory}/q/`), Buffer.from([0xff])]),
      Path.join(directory, 'p', 'bad'),
    )
    const key = (path: string) => Node.resolve(`${directory}/${path}`, node)
    const keys = {
      q: key('p/bad/../store.json') === key('q/store.json'),
      p: key('p/bad/../store.json') === key('p/store.json'),
    }
    await Fs.rm(directory, { force: true, recursive: true })

    expect(keys).toMatchInlineSnapshot(`
      {
        "p": false,
        "q": true,
      }
    `)
  })

  test('behavior: a `~/` path with a second separator stays in the home directory', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    const before = process.env.HOME
    process.env.HOME = directory
    try {
      const store = File.create('~//store.json')
      await store.setItem('session', 'session-1')
      expect(await store.getItem('session')).toBe('session-1')
    } finally {
      if (before === undefined) delete process.env.HOME
      else process.env.HOME = before
    }
    const names = await Fs.readdir(directory)
    await Fs.rm(directory, { force: true, recursive: true })

    expect(names).toMatchInlineSnapshot(`
      [
        "store.json",
      ]
    `)
  })

  test('behavior: a Windows path with a drive and no separator resolves against the working directory of its drive', () => {
    const path = Node.absolute('C:store.json', { Os, Path: Path.win32 })

    expect({
      drives: path.split('C:').length - 1,
      file: path.endsWith('\\store.json'),
    }).toMatchInlineSnapshot(`
      {
        "drives": 1,
        "file": true,
      }
    `)
  })

  test('behavior: a write removes a stale temporary file of a path with a `..` after a symlink', async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-'))
    await Fs.mkdir(Path.join(directory, 'p'))
    await Fs.mkdir(Path.join(directory, 'q', 'sub'), { recursive: true })
    await Fs.symlink(
      Path.join(directory, 'q', 'sub'),
      Path.join(directory, 'p', 'link'),
    )
    const temporary = Path.join(
      directory,
      'q',
      `store.json.${crypto.randomUUID()}.tmp`,
    )
    await Fs.writeFile(temporary, '{}')
    await Fs.utimes(temporary, new Date(0), new Date(0))
    const store = File.create(`${directory}/p/link/../store.json`)
    await store.setItem('session', 'session-1')
    const names = (await Fs.readdir(Path.join(directory, 'q'))).sort()
    await Fs.rm(directory, { force: true, recursive: true })

    expect(names).toMatchInlineSnapshot(`
      [
        "store.json",
        "sub",
      ]
    `)
  })

  test("behavior: the connection key of a path names the file that the OS opens, after an ordinary folder's `..` and a symlink's, also before a write creates a folder of the path, and keeps the name of a symlinked file, which a write replaces", async () => {
    const node = { Os, Path }
    const directory = await Fs.realpath(
      await Fs.mkdtemp(Path.join(Os.tmpdir(), 'accounts-')),
    )
    await Fs.mkdir(Path.join(directory, 'p'))
    await Fs.mkdir(Path.join(directory, 'q', 'sub'), { recursive: true })
    await Fs.symlink(
      Path.join(directory, 'q', 'sub'),
      Path.join(directory, 'p', 'link'),
    )
    const key = (path: string) => Node.resolve(`${directory}/${path}`, node)
    const keys = {
      dot: key('p//./store.json') === key('p/store.json'),
      folder: key('p/../store.json') === key('store.json'),
      link: key('p/link/../store.json') === key('q/store.json'),
      linked: key('p/link/store.json') === key('q/sub/store.json'),
      missing: key('p/new/../store.json') === key('p/store.json'),
    }
    // A write creates the missing folder, so the key of a symlink after its `..` stays the same.
    const created = key('p/new/../link/store.json')
    await File.create(`${directory}/p/new/../link/store.json`).setItem(
      'session',
      'session-1',
    )
    const mkdir = {
      created: (await Fs.stat(Path.join(directory, 'p', 'new'))).isDirectory(),
      same: key('p/new/../link/store.json') === created,
      target: created === key('q/sub/store.json'),
    }
    // A write renames a new file over a symlinked file, so the key of the file stays its own.
    await Fs.writeFile(Path.join(directory, 'q', 'target.json'), '{}')
    await Fs.symlink(
      Path.join(directory, 'q', 'target.json'),
      Path.join(directory, 'p', 'store.json'),
    )
    const before = key('p/store.json')
    await File.create(`${directory}/p/store.json`).setItem(
      'session',
      'session-1',
    )
    const file = {
      replaced: !(
        await Fs.lstat(Path.join(directory, 'p', 'store.json'))
      ).isSymbolicLink(),
      same: key('p/store.json') === before,
    }
    await Fs.rm(directory, { force: true, recursive: true })

    expect({ ...keys, file, mkdir }).toMatchInlineSnapshot(`
      {
        "dot": true,
        "file": {
          "replaced": true,
          "same": true,
        },
        "folder": true,
        "link": true,
        "linked": true,
        "missing": true,
        "mkdir": {
          "created": true,
          "same": true,
          "target": true,
        },
      }
    `)
  })

  test('behavior: on Windows, the connection key of a path folds its `..` and names its root with `\\` for each spelling', () => {
    const node = { Os, Path: Path.win32 }

    expect({
      drive:
        Node.resolve('C:/x/store.json', node) ===
        Node.resolve('C:\\x\\store.json', node),
      parent:
        Node.resolve('C:\\a\\..\\store.json', node) ===
        Node.resolve('C:\\store.json', node),
      unc: Node.resolve('//server/share/store.json', node),
      uncDoubled:
        Node.resolve('//server//share/store.json', node) ===
        Node.resolve('//server/share/store.json', node),
    }).toMatchInlineSnapshot(`
      {
        "drive": true,
        "parent": true,
        "unc": "\\\\server\\share\\store.json",
        "uncDoubled": true,
      }
    `)
  })
})
