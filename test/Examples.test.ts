/**
 * Tests the examples as a copy of each installs: the workspace installs the versions that the mobile
 * example's `package.json` names, so CI type-checks what an app installs, and Metro loads its
 * configuration, which bundles one build of Viem and of ox. Each Worker example bundles only the
 * plugins that it names. The CLI example keeps a returning user's session, and signs out offline.
 * The MCP example starts in workerd.
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Module from 'node:module'
import * as Os from 'node:os'
import * as Path from 'node:path'
import * as Esbuild from 'esbuild'
import { Address, Secp256k1 } from 'ox'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { KeyAuthorization } from 'ox/tempo'
import { describe, expect, onTestFinished, test } from 'vite-plus/test'
import { Accounts } from '../src/index.js'
import * as Session from '../src/Session.js'
import * as Store from '../src/Store.js'
import { wagmi } from '../src/wagmi/index.js'

/** The folder of the mobile example. */
const root = Path.resolve(import.meta.dirname, '../examples/mobile')

/**
 * The modules of the plugins that the root entry's `Accounts.create` adds. A Worker bundles each in
 * its one file, also those that a page loads from chunks of their own.
 */
const defaults =
  /^src\/(internal\/Default(Dialog|Mpp)|plugins\/(dialog|funding))\.ts$|^src\/mpp\//

/** The folder of each example. */
const examples = Path.resolve(import.meta.dirname, '../examples')

/** The manifest of a package. */
type Manifest = {
  dependencies?: Record<string, string> | undefined
  devDependencies?: Record<string, string> | undefined
  version: string
}

describe('examples/cli', () => {
  /**
   * Runs a command of the CLI example for a returning user, whose session an earlier `login` saved
   * to the file that every CLI of the user shares. Each request goes to a proxy that refuses it, so
   * no request leaves the machine, as offline. `options.preload` is the source of a module that runs
   * before the program, such as one that answers its requests. Returns the result, and whether the
   * file still holds the session.
   */
  async function run(
    command: string,
    options: { preload?: string | undefined } = {},
  ) {
    const home = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
    const file = Path.join(home, 'id', 'store.json')
    const key =
      'tempo-id:session:["https://id.tempo.xyz","cli:acme-example",42431]'
    const owner = Secp256k1.randomPrivateKey()
    const privateKey = Secp256k1.randomPrivateKey()
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
      chainId: 42431n,
      expiry: Math.floor(Date.now() / 1000) + 86_400,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    await Store.file(file).setItem(key, {
      state: {
        session: Session.from({
          accessKey: {
            account: Address.fromPublicKey(
              Secp256k1.getPublicKey({ privateKey: owner }),
            ),
            chainId: 42431,
            keyAuthorization: KeyAuthorization.toRpc(
              KeyAuthorization.from(authorization, { signature }),
            ),
            privateKey,
          },
          accessToken: 'access-token',
          expiresAt: Date.now() + 3_600_000,
          refreshToken: 'refresh-token',
          user: { email: 'user@example.com', id: 'user_1' },
        }),
      },
      version: 0,
    })
    const output = await Esbuild.build({
      bundle: true,
      conditions: ['src'],
      entryPoints: [Path.join(examples, 'cli', 'index.ts')],
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      write: false,
    })

    const proxy = 'http://127.0.0.1:9'
    const result = ChildProcess.spawnSync(
      process.execPath,
      [
        ...(options.preload
          ? [
              '--import',
              `data:text/javascript,${encodeURIComponent(options.preload)}`,
            ]
          : []),
        '--input-type=module',
        '-',
        command,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HTTP_PROXY: proxy,
          HTTPS_PROXY: proxy,
          http_proxy: proxy,
          https_proxy: proxy,
          // An inherited rule that matches Tempo ID would send its requests past the proxy.
          NO_PROXY: '',
          no_proxy: '',
          NODE_USE_ENV_PROXY: '1',
          TEMPO_HOME: home,
        },
        input: output.outputFiles[0]!.text,
        timeout: 10_000,
      },
    )
    const saved = (await Store.file(file).getItem(key)) as
      | { state: { session?: unknown } }
      | undefined
    Fs.rmSync(home, { force: true, recursive: true })
    if (result.error) throw result.error
    return { result, signedIn: saved?.state.session !== undefined }
  }

  test('login shows no code and sends no request for a returning user with a saved session', async () => {
    const { result } = await run('login')

    expect({
      status: result.status,
      stdout: result.stdout,
    }).toMatchInlineSnapshot(`
      {
        "status": 0,
        "stdout": "Already signed in as user@example.com. Run \`logout\` to sign in as another user.
      ",
      }
    `)
  }, 20_000)

  test('logout empties the saved session offline, and prints that the next logout revokes it, with no stack trace', async () => {
    const { result, signedIn } = await run('logout')

    expect({
      signedIn,
      status: result.status,
      stderr: result.stderr,
      stdout: result.stdout,
    }).toMatchInlineSnapshot(`
      {
        "signedIn": false,
        "status": 1,
        "stderr": "",
        "stdout": "Signed out on this device. Tempo ID did not answer the revocation. Run \`logout\` again to revoke the session.
      ",
      }
    `)
  }, 20_000)

  test('logout shows the refused redirect of the revocation, which a retry meets again, in place of the offline message', async () => {
    const { result, signedIn } = await run('logout', {
      preload: `globalThis.fetch = async () => new Response(null, { headers: { location: 'https://example.com/oauth2/revoke' }, status: 307 })`,
    })

    expect({
      refused: result.stderr.includes(
        "Refused redirect: the request goes only to the issuer's origin.",
      ),
      signedIn,
      status: result.status,
      stdout: result.stdout,
    }).toMatchInlineSnapshot(`
      {
        "refused": true,
        "signedIn": false,
        "status": 1,
        "stdout": "",
      }
    `)
  }, 20_000)
})

describe('examples/mcp', () => {
  test('starts in workerd, and serves the protected resource metadata', async () => {
    // Wrangler bundles a Worker in one file, with the conditions of workerd.
    const { outputFiles } = await Esbuild.build({
      bundle: true,
      conditions: ['src', 'workerd', 'worker', 'browser'],
      entryPoints: [Path.join(examples, 'mcp/server.ts')],
      external: ['node:*'],
      format: 'esm',
      logLevel: 'silent',
      mainFields: ['browser', 'module', 'main'],
      outfile: 'worker.js',
      platform: 'neutral',
      write: false,
    })
    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        bindings: {
          // mppx refuses a secret of fewer than 32 bytes.
          MPP_SECRET_KEY: 'a'.repeat(32),
          RECIPIENT: '0x000000000000000000000000000000000000dEaD',
          RESOURCE: 'https://mcp.example.com/mcp',
        },
        compatibilityDate: '2026-10-01',
        compatibilityFlags: ['nodejs_compat'],
        modules: true,
        script: outputFiles![0]!.text,
      }),
    )
    onTestFinished(() => miniflare.dispose())

    const response = await miniflare.dispatchFetch(
      'https://mcp.example.com/.well-known/oauth-protected-resource/mcp',
    )

    expect(await response.json()).toMatchInlineSnapshot(`
      {
        "authorization_servers": [
          "https://id.tempo.xyz",
        ],
        "bearer_methods_supported": [
          "header",
        ],
        "resource": "https://mcp.example.com/mcp",
        "resource_name": "Tempo ID example MCP server",
        "scopes_supported": [
          "openid",
          "email",
          "offline_access",
        ],
      }
    `)
  }, 60_000)
})

describe('examples/mobile', () => {
  test('installs a version of each dependency within the range that the example names', () => {
    const manifest = read(Path.join(root, 'package.json'))
    const require = Module.createRequire(Path.join(root, 'package.json'))
    const ranges = { ...manifest.dependencies, ...manifest.devDependencies }

    const outside = Object.entries(ranges)
      .filter(([name]) => name !== 'accounts')
      .map(([name, range]) => {
        const { version } = read(require.resolve(`${name}/package.json`))
        return { name, range, version }
      })
      .filter((entry) => !satisfies(entry.version, entry.range))

    expect(outside).toMatchInlineSnapshot(`[]`)
  })

  test("loads the Metro configuration through Metro's loader, which Expo's start runs", () => {
    // Expo starts the Metro that it depends on, so the test loads that Metro.
    const metro = Module.createRequire(
      Module.createRequire(Path.join(root, 'package.json')).resolve(
        'expo/package.json',
      ),
    ).resolve('metro-config')

    const output = ChildProcess.execFileSync(
      process.execPath,
      [
        '-e',
        `require(${JSON.stringify(metro)}).loadConfig({ cwd: process.cwd() }).then((config) => console.log(typeof config.resolver.resolveRequest))`,
      ],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )

    expect(output.trim()).toMatchInlineSnapshot(`"function"`)
  })

  test.each([
    ['the example', () => Path.join(root, 'metro.config.mts')],
    [
      'the "Getting started" page',
      () => {
        const page = Fs.readFileSync(
          Path.resolve(root, '../../site/src/pages/index.mdx'),
          'utf8',
        )
        const source = /```js \[metro\.config\.js\]\n([\s\S]*?)\n```/.exec(
          page,
        )![1]!
        const folder = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'accounts-'))
        const file = Path.join(folder, 'metro.config.cjs')
        // The page's file sits in the app's folder, where Node resolves its import.
        Fs.writeFileSync(
          file,
          [
            `__dirname = ${JSON.stringify(root)}`,
            `require = require('node:module').createRequire(${JSON.stringify(Path.join(root, 'package.json'))})`,
            source,
          ].join('\n'),
        )
        onTestFinished(() => Fs.rmSync(folder, { recursive: true }))
        return file
      },
    ],
  ] as const)(
    "bundles one build of Viem and of ox with the Metro configuration of %s, so an app matches an action's error by its class",
    (_, config) => {
      // Metro finds only files of the app's folder, and `.expo` is the folder that Git ignores.
      Fs.mkdirSync(Path.join(root, '.expo'), { recursive: true })
      const folder = Fs.mkdtempSync(Path.join(root, '.expo', 'metro-'))
      onTestFinished(() => Fs.rmSync(folder, { recursive: true }))
      const entry = Path.join(folder, 'index.js')
      Fs.writeFileSync(
        entry,
        [
          "import { Hex } from 'ox'",
          "import * as Hex_subpath from 'ox/Hex'",
          "import { BaseError, createClient, http } from 'viem'",
          "import { Actions } from 'viem/tempo'",
          "import { tempoLocalnet } from 'viem/tempo/chains'",
          "const address = '0x20c0000000000000000000000000000000000000'",
          "const client = createClient({ chain: tempoLocalnet, transport: http('http://127.0.0.1:9', { retryCount: 0 }) })",
          'Actions.token.getBalance(client, { account: address, token: address }).catch((error) =>',
          '  console.log(JSON.stringify({ error: error instanceof BaseError, ox: Hex.IntegerOutOfRangeError === Hex_subpath.IntegerOutOfRangeError })),',
          ')',
        ].join('\n'),
      )
      const expo = Module.createRequire(
        Module.createRequire(Path.join(root, 'package.json')).resolve(
          'expo/package.json',
        ),
      )
      const bundle = Path.join(folder, 'bundle.js')

      // Node runs the bundle, so it leaves out React Native's own setup.
      ChildProcess.execFileSync(
        process.execPath,
        [
          '-e',
          `const Metro = require(${JSON.stringify(expo.resolve('@expo/metro/metro'))})
          Metro.loadConfig({ config: ${JSON.stringify(config())} }).then((config) =>
            Metro.runBuild(
              { ...config, serializer: { ...config.serializer, getModulesRunBeforeMainModule: () => [], getPolyfills: () => [] } },
              { dev: false, entry: ${JSON.stringify(entry)}, minify: false, out: ${JSON.stringify(bundle)}, platform: 'ios' },
            ),
          )`,
        ],
        { cwd: root, stdio: ['ignore', 'ignore', 'pipe'], timeout: 90_000 },
      )
      const output = ChildProcess.execFileSync(process.execPath, [bundle], {
        encoding: 'utf8',
        timeout: 10_000,
      })

      expect(JSON.parse(output)).toMatchInlineSnapshot(`
        {
          "error": true,
          "ox": true,
        }
      `)
    },
    120_000,
  )

  test('shows no sign-in on the first render of a returning user, while the session restores', async () => {
    // The first render reads no secure store yet, so the status is `pending`. A sign-in there would
    // show a returning user a screen that the restore then replaces.
    const output = await Esbuild.build({
      // React and its server renderer from the web example, so the render uses one copy of React.
      alias: {
        react: Path.resolve(root, '../web/node_modules/react'),
        'react-dom': Path.resolve(root, '../web/node_modules/react-dom'),
      },
      bundle: true,
      conditions: ['src'],
      format: 'cjs',
      jsx: 'automatic',
      logLevel: 'silent',
      platform: 'node',
      plugins: [
        {
          name: 'device',
          setup(build) {
            build.onResolve(
              {
                filter:
                  /^(react-native|react-native-get-random-values|expo-secure-store|expo-web-browser)$/,
              },
              (args) => ({ namespace: 'device', path: args.path }),
            )
            build.onLoad({ filter: /.*/, namespace: 'device' }, (args) => ({
              contents: (
                {
                  'expo-secure-store':
                    'export async function getItemAsync() { return null }\nexport async function setItemAsync() {}\nexport async function deleteItemAsync() {}',
                  'expo-web-browser':
                    'export async function openAuthSessionAsync() { return { type: "cancel" } }',
                  // React Native's views, as elements that a server render prints.
                  'react-native':
                    "import { createElement } from 'react'\nexport const SafeAreaView = (props) => createElement('main', null, props.children)\nexport const Text = (props) => createElement('p', null, props.children)\nexport const Button = (props) => createElement('button', null, props.title)",
                  'react-native-get-random-values': '',
                } as Record<string, string>
              )[args.path]!,
              loader: 'js',
            }))
          },
        },
      ],
      stdin: {
        contents: [
          "import { createElement } from 'react'",
          "import { renderToStaticMarkup } from 'react-dom/server'",
          "import { App } from './App.tsx'",
          'console.log(JSON.stringify(renderToStaticMarkup(createElement(App))))',
        ].join('\n'),
        loader: 'tsx',
        resolveDir: root,
      },
      write: false,
    })

    // `spawnSync` blocks the test's timeout, so the child has a timeout of its own.
    const result = ChildProcess.spawnSync(process.execPath, [], {
      encoding: 'utf8',
      input: output.outputFiles[0]!.text,
      timeout: 10_000,
    })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(result.stderr)

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`""`)
  }, 20_000)

  test('bundles none of the default plugins of the root entry, since Metro holds each dynamic import in the one bundle of the app', async () => {
    // Metro bundles an app in one file, with the `react-native` condition, and loads no chunk on
    // demand, so a module that a dynamic import reaches adds to each launch. Metro removes no unused
    // export and reads no `sideEffects`, so each module that an import reaches adds to the bundle,
    // also each plugin that an entry re-exports.
    const { metafile } = await Esbuild.build({
      bundle: true,
      conditions: ['src', 'react-native'],
      entryPoints: [Path.join(root, 'App.tsx')],
      format: 'esm',
      ignoreAnnotations: true,
      jsx: 'automatic',
      logLevel: 'silent',
      metafile: true,
      // An output file, which `write: false` keeps in memory, holds the bytes of each module.
      outfile: 'index.js',
      platform: 'neutral',
      plugins: [
        {
          name: 'external',
          // The check reads only the package's own modules, so every other package stays external.
          setup: (build) =>
            build.onResolve({ filter: /^[^./]/ }, (args) =>
              /^accounts(\/|$)/.test(args.path)
                ? undefined
                : { external: true },
            ),
        },
      ],
      treeShaking: false,
      write: false,
    })

    // A module that the bundle reaches holds bytes of the output.
    const modules = Object.values(metafile.outputs)
      .flatMap((output) =>
        Object.entries(output.inputs)
          .filter(([, input]) => input.bytesInOutput > 0)
          .map(([input]) => input),
      )
      .map((input) =>
        Path.relative(
          Path.join(examples, '..'),
          Path.resolve(process.cwd(), input),
        ),
      )
      .filter((input) => defaults.test(input))

    expect(modules).toMatchInlineSnapshot(`[]`)
  }, 20_000)

  test("installs `crypto.getRandomValues` before each plugin's own entry loads, which an app can import before any other entry", async () => {
    // React Native holds no `crypto` until `react-native-get-random-values` installs it, and
    // `@noble/hashes` reads `globalThis.crypto` once, as it loads. So each entry that Metro reads
    // through the `react-native` condition installs it before it loads `ox`.
    const manifest = JSON.parse(
      Fs.readFileSync(Path.join(examples, '../package.json'), 'utf8'),
    ) as { exports: Record<string, unknown> }
    const entries = Object.keys(manifest.exports).filter((entry) =>
      /^\.\/plugins\/[a-z]+$/.test(entry),
    )

    const failures: Record<string, string> = {}
    for (const entry of entries) {
      // Metro reads the `react-native` condition and no `node` one, so `@noble/hashes` reads
      // `globalThis.crypto` in place of `node:crypto`.
      const output = await Esbuild.build({
        bundle: true,
        conditions: ['react-native'],
        external: ['node:*'],
        format: 'esm',
        ignoreAnnotations: true,
        logLevel: 'silent',
        mainFields: ['react-native', 'module', 'main'],
        platform: 'neutral',
        plugins: [
          {
            name: 'device',
            setup(build) {
              build.onResolve(
                { filter: /^react-native-get-random-values$/ },
                (args) => ({ namespace: 'device', path: args.path }),
              )
              build.onLoad({ filter: /.*/, namespace: 'device' }, () => ({
                contents:
                  "import { webcrypto } from 'node:crypto'\nglobalThis.crypto = { getRandomValues: (array) => webcrypto.getRandomValues(array) }",
                loader: 'js',
              }))
            },
          },
        ],
        stdin: {
          contents: [
            `import 'accounts/${entry.slice(2)}'`,
            "import { Secp256k1 } from 'ox'",
            'Secp256k1.randomPrivateKey()',
          ].join('\n'),
          loader: 'ts',
          resolveDir: Path.join(examples, '..'),
        },
        treeShaking: false,
        write: false,
      })

      // React Native's global scope, which holds no `crypto`.
      const result = ChildProcess.spawnSync(
        process.execPath,
        ['--input-type=module'],
        {
          encoding: 'utf8',
          input: `delete globalThis.crypto\n${output.outputFiles[0]!.text}`,
          timeout: 10_000,
        },
      )
      if (result.error) throw result.error
      if (result.status !== 0)
        failures[entry] =
          /Error: (.*)/.exec(result.stderr)?.[1] ?? result.stderr
    }

    expect(entries.length).toBe(13)
    expect(failures).toMatchInlineSnapshot(`{}`)
  }, 120_000)
})

describe('examples/wagmi', () => {
  test('creates its instance with `wagmi()` alone, which adds the Viem client of `viem()`', () => {
    // The example, its demo, and its guide, which each create the instance of the wagmi app.
    const files = [
      'examples/wagmi/main.tsx',
      'site/src/demos/Wagmi.tsx',
      'site/src/pages/docs/guides/wagmi.mdx',
    ]
    const accounts = Accounts.create({
      chain: 'testnet',
      // The page's origin, which a browser takes as the client ID.
      clientId: 'https://app.example',
      plugins: [wagmi()],
    })

    const calls = Object.fromEntries(
      files.map((file) => [
        file,
        Fs.readFileSync(
          Path.resolve(import.meta.dirname, '..', file),
          'utf8',
        ).match(/\bviem\(\)/g)?.length ?? 0,
      ]),
    )

    expect(accounts.viem.chain.id).toMatchInlineSnapshot(`42431`)
    expect(calls).toMatchInlineSnapshot(`
      {
        "examples/wagmi/main.tsx": 0,
        "site/src/demos/Wagmi.tsx": 0,
        "site/src/pages/docs/guides/wagmi.mdx": 0,
      }
    `)
  })
})

describe('examples/backend', () => {
  test('answers a payment of a session after its first payment failed, since each request creates its instance', async () => {
    const owner = Secp256k1.randomPrivateKey()
    const privateKey = Secp256k1.randomPrivateKey()
    // The chain does not hold the access key yet, so each transaction attaches its key authorization.
    const authorization = KeyAuthorization.from({
      address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
      chainId: 42431n,
      expiry: Math.floor(Date.now() / 1000) + 86_400,
      type: 'secp256k1',
    })
    const signature = Secp256k1.sign({
      payload: KeyAuthorization.getSignPayload(authorization),
      privateKey: owner,
    })
    const session = {
      accessKey: {
        account: Address.fromPublicKey(
          Secp256k1.getPublicKey({ privateKey: owner }),
        ),
        chainId: 42431,
        keyAuthorization: KeyAuthorization.toRpc(
          KeyAuthorization.from(authorization, { signature }),
        ),
        privateKey,
      },
      accessToken: 'access-token',
      expiresAt: Date.now() + 3_600_000,
      user: { email: 'user@example.com', id: 'user_1' },
    }
    // The Worker of the example, with a route that saves a session in its Durable Objects.
    const output = await Esbuild.build({
      bundle: true,
      conditions: ['src', 'workerd', 'worker', 'browser'],
      external: ['cloudflare:workers'],
      format: 'esm',
      logLevel: 'silent',
      platform: 'browser',
      stdin: {
        contents: [
          "import { Accounts, Sessions } from 'accounts/cloudflare'",
          "import { backend } from 'accounts/plugins'",
          "import app, { SESSIONS } from './worker.ts'",
          'export { SESSIONS }',
          'export default {',
          '  async fetch(request, env, context) {',
          "    if (new URL(request.url).pathname !== '/session') return app.fetch(request, env, context)",
          '    const accounts = Accounts.create({',
          "      chain: 'testnet',",
          '      clientId: env.APP_URL,',
          '      plugins: [backend({ sessions: Sessions.durableObject(env.SESSIONS) })],',
          '    })',
          '    return Response.json(await accounts.backend.save({ session: await request.json() }))',
          '  },',
          '}',
        ].join('\n'),
        loader: 'ts',
        resolveDir: Path.join(examples, 'backend'),
      },
      write: false,
    })
    // Each request to the chain receives 401 at once, so a fill fails fast, and no transaction signs.
    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        bindings: { APP_URL: 'http://localhost:5191' },
        compatibilityDate: '2026-10-01',
        compatibilityFlags: ['nodejs_compat'],
        durableObjects: {
          SESSIONS: { className: 'SESSIONS', useSQLite: true },
        },
        modules: true,
        outboundService: () =>
          Response.json({ error: 'unauthorized' }, { status: 401 }),
        script: output.outputFiles[0]!.text,
      }),
    )
    onTestFinished(() => miniflare.dispose())
    const { id } = (await (
      await miniflare.dispatchFetch('http://localhost:5191/session', {
        body: JSON.stringify(session),
        method: 'POST',
      })
    ).json()) as { id: string }

    // A payment that waits on an earlier request's hold never answers, so the test then times out.
    const pay = async () => {
      const response = await miniflare.dispatchFetch(
        'http://localhost:5191/pay',
        {
          headers: {
            cookie: `__Host-tempo-id.sid=${id}`,
            origin: 'http://localhost:5191',
          },
          method: 'POST',
        },
      )
      await response.body?.cancel()
      return response.status
    }
    const first = await pay()
    const second = await pay()

    expect([first, second]).toMatchInlineSnapshot(`
      [
        500,
        500,
      ]
    `)
  }, 60_000)
})

describe('examples/* (Workers)', () => {
  test('bundles none of the default plugins of the root entry in a Worker that names its plugins', async () => {
    // Each example with a Wrangler configuration is a Worker, whose `main` names its entry.
    const workers: readonly (readonly [name: string, main: string])[] =
      Fs.readdirSync(examples)
        .filter((name) =>
          Fs.existsSync(Path.join(examples, name, 'wrangler.jsonc')),
        )
        .map((name) => {
          const config = Fs.readFileSync(
            Path.join(examples, name, 'wrangler.jsonc'),
            'utf8',
          )
          const main = /"main":\s*"([^"]+)"/.exec(config)?.[1]
          if (!main)
            throw new Error(`examples/${name}/wrangler.jsonc names no main.`)
          return [name, main] as const
        })

    const bundled = await Promise.all(
      workers.map(async ([name, main]) => {
        // Wrangler bundles a Worker in one file, with the conditions of workerd.
        const { metafile } = await Esbuild.build({
          bundle: true,
          conditions: ['src', 'workerd', 'worker', 'browser'],
          entryPoints: [Path.join(examples, name, main)],
          format: 'esm',
          logLevel: 'silent',
          metafile: true,
          // An output file, which `write: false` keeps in memory, holds the bytes of each module.
          outfile: 'worker.js',
          platform: 'neutral',
          plugins: [
            {
              name: 'external',
              // The check reads only the package's own modules, so every other package stays external.
              setup: (build) =>
                build.onResolve({ filter: /^[^./]/ }, (args) =>
                  /^accounts(\/|$)/.test(args.path)
                    ? undefined
                    : { external: true },
                ),
            },
          ],
          write: false,
        })
        // A module that tree-shaking drops holds no bytes of the output.
        const modules = Object.values(metafile.outputs)
          .flatMap((output) =>
            Object.entries(output.inputs)
              .filter(([, input]) => input.bytesInOutput > 0)
              .map(([input]) => input),
          )
          .map((input) =>
            Path.relative(
              Path.join(examples, '..'),
              Path.resolve(process.cwd(), input),
            ),
          )
          .filter((input) => defaults.test(input))
        return [name, modules] as const
      }),
    )

    expect(Object.fromEntries(bundled)).toMatchInlineSnapshot(`
      {
        "authenticated-api": [],
        "backend": [],
        "mcp": [],
        "mpp-charge": [],
        "mpp-session": [],
        "mpp-subscription": [],
        "siwe": [],
        "siwe-pay": [],
        "sponsored-self-hosted": [],
        "sponsored-tempo-api": [],
      }
    `)
  }, 60_000)
})

/** Returns the manifest at `path`. */
function read(path: string): Manifest {
  return JSON.parse(Fs.readFileSync(path, 'utf8')) as Manifest
}

/** Returns whether `version` is within `range`, a caret or a tilde range, as the examples name. */
function satisfies(version: string, range: string) {
  const [operator, floor] = [range[0], range.slice(1)]
  // A version with a prerelease or build part matches no range, as semver excludes prereleases.
  const parts = (value: string) =>
    /^\d+\.\d+\.\d+$/.test(value) ? value.split('.').map(Number) : []
  const [major, minor, patch] = parts(version)
  const [floorMajor, floorMinor, floorPatch] = parts(floor)
  if (major === undefined || minor === undefined || patch === undefined)
    return false
  if (
    floorMajor === undefined ||
    floorMinor === undefined ||
    floorPatch === undefined
  )
    return false
  const above =
    major > floorMajor ||
    (major === floorMajor &&
      (minor > floorMinor || (minor === floorMinor && patch >= floorPatch)))
  if (operator === '~')
    return above && major === floorMajor && minor === floorMinor
  if (operator !== '^') return version === range
  if (floorMajor > 0) return above && major === floorMajor
  // A caret range below 1.0.0 keeps the leftmost nonzero part, as semver does.
  if (floorMinor > 0) return above && major === 0 && minor === floorMinor
  return version === floor
}
