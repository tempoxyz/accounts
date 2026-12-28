/**
 * Tests the snippets of the documentation site as an app that copies them, in Node, from each page's
 * own source: the React Native component of the "Getting started" page renders, and the Expo
 * instance of the "Bind DPoP keys" page loads.
 * @module
 */
import * as Esbuild from 'esbuild'
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Path from 'node:path'
import { describe, expect, test } from 'vite-plus/test'

/** The folder of the web example, whose React and Viem the snippet uses. */
const web = Path.resolve(import.meta.dirname, '../examples/web')

/** The "Getting started" page. */
const page = Fs.readFileSync(
  Path.resolve(import.meta.dirname, '../site/src/pages/index.mdx'),
  'utf8',
)

/** The "Bind DPoP keys" page. */
const dpopPage = Fs.readFileSync(
  Path.resolve(
    import.meta.dirname,
    '../site/src/pages/docs/guides/api-authentication/bind-dpop-keys.mdx',
  ),
  'utf8',
)

/** The modules of a device, which load only in a native app. */
const device: Record<string, string> = {
  'expo-secure-store':
    'export async function getItemAsync() { return null }\nexport async function setItemAsync() {}\nexport async function deleteItemAsync() {}',
  'expo-web-browser':
    'export async function openAuthSessionAsync() { return { type: "cancel" } }',
  // React Native's views, as elements that a server render prints.
  'react-native':
    "import { createElement } from 'react'\nexport const Text = (props) => createElement('p', null, props.children)\nexport const Button = (props) => createElement('button', null, props.title)",
  'react-native-get-random-values': '',
}

describe('site/src/pages/index.mdx', () => {
  test('shows no sign-in on the first render of a returning user in the React Native walkthrough, while the session restores', async () => {
    const tab = page.split('<Tab title="React Native">')[1]!.split('</Tab>')[0]!
    // A code group holds the component beside the instance that it imports.
    const [, component, instance] =
      /```tsx \[App\.tsx\]\n([\s\S]*?)\n```\n\n```ts \[tempo\.config\.ts\]\n([\s\S]*?)\n```/.exec(
        tab,
      )!
    const files: Record<string, string> = {
      ...device,
      './App.js': component!,
      './tempo.config.js': instance!,
    }
    const html = await run({
      files,
      script: [
        "import { createElement } from 'react'",
        "import { renderToStaticMarkup } from 'react-dom/server'",
        "import { App } from './App.js'",
        'console.log(JSON.stringify(renderToStaticMarkup(createElement(App))))',
      ].join('\n'),
    })

    // The first render reads no store yet, so the status is `pending`.
    expect(html).toMatchInlineSnapshot(`""`)
  }, 20_000)
})

describe('site/src/pages/docs/guides/api-authentication/bind-dpop-keys.mdx', () => {
  test('creates the instance of the Expo snippet, with its DPoP key, in a bundle without top-level `await`, as Metro writes it', async () => {
    const snippet = [
      ...dpopPage.matchAll(/```ts \[tempo\.config\.ts\]\n([\s\S]*?)\n```/g),
    ]
      .map((match) => match[1]!)
      .find((text) => text.includes("from 'accounts/expo'"))

    const bound = await run({
      files: { ...device, './tempo.config.js': snippet! },
      script: [
        "import { accounts } from './tempo.config.js'",
        'void Promise.resolve(accounts).then((instance) =>',
        '  console.log(JSON.stringify(instance.config.dpop !== undefined)))',
      ].join('\n'),
    })

    expect(bound).toMatchInlineSnapshot(`true`)
  }, 20_000)
})

/**
 * Bundles `script` with `files` as a CommonJS script, runs it in Node, and returns the JSON that it
 * prints. As in a bundle of Metro, a module runs in a function that is not async, so esbuild refuses
 * a top-level `await`. Metro reads it as a call of a function `await`, which throws at the launch.
 */
async function run(options: run.Options): Promise<unknown> {
  const { files, script } = options
  const output = await Esbuild.build({
    bundle: true,
    conditions: ['src'],
    format: 'cjs',
    jsx: 'automatic',
    logLevel: 'silent',
    platform: 'node',
    plugins: [
      {
        name: 'page',
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) =>
            args.path in files
              ? { namespace: 'page', path: args.path }
              : undefined,
          )
          build.onLoad({ filter: /.*/, namespace: 'page' }, (args) => ({
            contents: files[args.path]!,
            loader: 'tsx',
            resolveDir: web,
          }))
        },
      },
    ],
    stdin: { contents: script, resolveDir: web },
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

  return JSON.parse(result.stdout)
}

declare namespace run {
  type Options = {
    /** The source of each module that the bundle takes from a page or this file, by its import. */
    files: Record<string, string>
    /** The entry of the bundle, which prints one JSON value. */
    script: string
  }
}
