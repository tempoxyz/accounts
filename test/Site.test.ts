/**
 * Tests the snippets of the documentation site as an app that copies them: the React
 * Native component of the "Getting started" page renders in Node, from the page's own source, and
 * Metro resolves each import of a file in the React Native snippets.
 * @module
 */
import * as Esbuild from 'esbuild'
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Module from 'node:module'
import * as Path from 'node:path'
import { describe, expect, test } from 'vite-plus/test'

/** The folder of the web example, whose React and Viem the snippet uses. */
const web = Path.resolve(import.meta.dirname, '../examples/web')

/** The "Getting started" page. */
const page = Fs.readFileSync(
  Path.resolve(import.meta.dirname, '../site/src/pages/index.mdx'),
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

describe('site/src/pages', () => {
  test("imports each file of a React Native snippet by a name that Metro's resolver finds", () => {
    // The resolver of the Metro that Expo depends on.
    const resolver = [
      'expo/package.json',
      'metro-config',
      'metro',
      'metro-resolver',
    ].reduce(
      (from, name) => Module.createRequire(from).resolve(name),
      Path.resolve(import.meta.dirname, '../examples/mobile/package.json'),
    )
    const { resolve } = Module.createRequire(import.meta.url)(resolver) as {
      resolve: (context: object, name: string, platform: string) => unknown
    }
    const pages = Path.resolve(import.meta.dirname, '../site/src/pages')

    const imports = Fs.readdirSync(pages, {
      encoding: 'utf8',
      recursive: true,
    })
      .filter((file) => file.endsWith('.mdx'))
      .sort()
      .flatMap((file) => {
        const text = Fs.readFileSync(Path.join(pages, file), 'utf8')
        const snippets = [
          ...text.matchAll(/^```tsx?(?: \[[^\]]+\])?\n([\s\S]*?)\n```/gm),
        ].map((match) => match[1]!)
        return snippets
          .filter(
            (snippet) =>
              file === 'docs/guides/mobile.mdx' ||
              /from '(accounts\/expo|react-native)'/.test(snippet),
          )
          .flatMap((snippet) => [...snippet.matchAll(/from '(\.[^']+)'/g)])
          .map((match) => ({ file, name: match[1]! }))
      })
    const unresolved = imports.filter((entry) => {
      // Each file of the app is a TypeScript file.
      const path = Path.join('/app', entry.name.replace(/\.jsx?$/, ''))
      const files = [`${path}.ts`, `${path}.tsx`]
      const context = {
        assetExts: new Set(),
        doesFileExist: (file: string) => files.includes(file),
        fileSystemLookup: (file: string) =>
          files.includes(file)
            ? { exists: true, realPath: file, type: 'f' }
            : { exists: false },
        getPackage: () => null,
        getPackageForModule: () => null,
        mainFields: [],
        originModulePath: '/app/index.ts',
        preferNativePlatform: true,
        redirectModulePath: (file: string) => file,
        resolveAsset: () => undefined,
        sourceExts: ['ts', 'tsx', 'js', 'jsx'],
        unstable_conditionNames: [],
        unstable_conditionsByPlatform: {},
      }
      try {
        resolve(context, entry.name, 'android')
        return false
      } catch {
        return true
      }
    })

    expect(imports.length > 0).toMatchInlineSnapshot(`true`)
    expect(
      unresolved.map((entry) => `${entry.file} ${entry.name}`),
    ).toMatchInlineSnapshot(`[]`)
  })
})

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
      './tempo.config': instance!,
    }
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
      stdin: {
        contents: [
          "import { createElement } from 'react'",
          "import { renderToStaticMarkup } from 'react-dom/server'",
          "import { App } from './App.js'",
          'console.log(JSON.stringify(renderToStaticMarkup(createElement(App))))',
        ].join('\n'),
        resolveDir: web,
      },
      write: false,
    })

    // The first render reads no store yet, so the status is `pending`. `spawnSync` blocks the
    // test's timeout, so the child has a timeout of its own.
    const result = ChildProcess.spawnSync(process.execPath, [], {
      encoding: 'utf8',
      input: output.outputFiles[0]!.text,
      timeout: 10_000,
    })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(result.stderr)

    expect(JSON.parse(result.stdout)).toMatchInlineSnapshot(`""`)
  }, 20_000)
})
