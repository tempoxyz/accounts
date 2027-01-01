/**
 * Tests guest sessions in a browser page: a selection of "Continue as guest" on a store that keeps
 * its values only in the page, such as `Store.memory`, rejects before it creates a guest account,
 * since a page load would lose its key pair and its funds. The sign-in and the payment page thus offer
 * no guest on such a store.
 * @module
 */
import Esbuild from 'esbuild'
import * as Playwright from '../Playwright.js'
import { expect, test } from '../Playwright.js'

/** The origin of Tempo ID in the tests that read only its requests. */
const issuer = 'https://id.example.com'

/** The origin of the page, which the test serves itself. */
const origin = 'https://app.example.com'

test.describe('guest', () => {
  test('rejects a guest sign-in on `Store.memory` in a page, and creates no guest session', async ({
    capture,
    page,
  }) => {
    // The page bundles the package, and starts the guest session of an instance with `guest: true`,
    // as a sign-in that selects "Continue as guest" does. The start sends no request.
    const output = await Esbuild.build({
      bundle: true,
      format: 'iife',
      logLevel: 'silent',
      platform: 'browser',
      stdin: {
        contents: [
          "import * as Accounts from '../../src/Accounts.ts'",
          "import * as SignIn from '../../src/internal/SignIn.ts'",
          "import * as Plugin from '../../src/Plugin.ts'",
          "import * as Store from '../../src/Store.ts'",
          'const accounts = Accounts.create({',
          "  clientId: 'https://app.example.com',",
          '  guest: true,',
          '  plugins: [',
          '    Plugin.from({',
          '      actions: (context) => ({',
          '        guest: () => SignIn.guest(context, { change: context.session.change() }),',
          '      }),',
          "      id: 'pick',",
          '    }),',
          '  ],',
          '  store: Store.memory(),',
          "  url: 'http://127.0.0.1:9',",
          '})',
          'window.outcome = (async () => {',
          '  const error = await accounts.pick.guest().then(',
          '    () => undefined,',
          '    (error) => error.message,',
          '  )',
          '  return {',
          '    address: (await accounts.guest.get()) ?? null,',
          '    error,',
          '    session: (await accounts.session.get()) ?? null,',
          '  }',
          '})()',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    await page.route(`${origin}/`, (route) =>
      route.fulfill({
        body: '<!doctype html><title>Guest</title>',
        contentType: 'text/html',
      }),
    )
    await page.goto(`${origin}/`)

    await test.step('rejects the sign-in before it creates a guest account', async () => {
      await page.addScriptTag({ content: output.outputFiles[0]!.text })
      const outcome = await page.evaluate(
        () => (window as unknown as { outcome: Promise<unknown> }).outcome,
      )

      expect(outcome).toEqual({
        address: null,
        error:
          'Invalid `store`: it keeps the guest account only in the page, which a page load loses with its funds. Use a store that persists, such as the default IndexedDB store.',
        session: null,
      })
      await capture('refused guest sign-in')
    })
  })

  for (const { expected, name, store } of [
    {
      expected: null,
      name: 'offers no guest on `Store.memory` in a page',
      store: 'Store.memory()',
    },
    {
      expected: 'offer',
      name: 'offers a guest on the default store in a page',
      store: 'undefined',
    },
  ] as const)
    test(name, async ({ capture, context, page }) => {
      const output = await Esbuild.build({
        bundle: true,
        format: 'iife',
        logLevel: 'silent',
        platform: 'browser',
        stdin: {
          contents: [
            "import * as Accounts from '../../src/Accounts.ts'",
            "import * as Store from '../../src/Store.ts'",
            "import { dialog } from '../../src/plugins/dialog.ts'",
            'const accounts = Accounts.create({',
            '  guest: true,',
            "  plugins: [dialog({ mode: 'popup' })],",
            '  store: ' + store + ',',
            "  url: '" + issuer + "',",
            '})',
            'const actions = {',
            "  Pay: () => accounts.pay({ amount: '1', mode: 'popup', to: '0x000000000000000000000000000000000000dEaD', token: 'ousd' }),",
            "  'Sign in': () => accounts.dialog.signIn({ accessKey: false }),",
            '}',
            'for (const [name, action] of Object.entries(actions)) {',
            "  const button = document.createElement('button')",
            '  button.textContent = name',
            '  button.onclick = () => void action().catch(() => {})',
            '  document.body.append(button)',
            '}',
          ].join('\n'),
          loader: 'ts',
          resolveDir: import.meta.dirname,
        },
        write: false,
      })
      // The test reads only the request of each popup, so a blank page answers it.
      for (const url of [`${origin}/`, `${issuer}/**`])
        await context.route(url, (route) =>
          route.fulfill({
            body: '<!doctype html><title>Guest</title>',
            contentType: 'text/html',
          }),
        )

      for (const action of ['Sign in', 'Pay'])
        await test.step(action, async () => {
          await page.goto(`${origin}/`)
          await page.addScriptTag({ content: output.outputFiles[0]!.text })
          const popup = await Playwright.popup(page, {
            open: () => page.getByRole('button', { name: action }).click(),
          })
          await popup.waitForURL(`${issuer}/**`)

          expect(new URL(popup.url()).searchParams.get('guest')).toBe(expected)
          await capture(action)
          await popup.close()
        })
    })
})
