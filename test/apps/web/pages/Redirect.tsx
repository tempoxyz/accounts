/**
 * The redirect page of the web test app, at `/redirect/`: a sign-in that leaves the page for Tempo
 * ID's sign-in, and returns to it. The page is its own redirect URI, which Tempo ID matches exactly,
 * so the page returns without its query. A query thus sets only the request items of "Sign in", which
 * Tempo ID holds until the return. `useSession` completes the callback as the page loads. With
 * `memory` under `tempo-id-test:store` in the tab's `sessionStorage`, the instance keeps its state
 * in `Store.memory`, which "Sign in" refuses, since each page load empties it. With `lossy`, a
 * store that a page load empties without `local` keeps it, which the return then lacks. A query under
 * `tempo-id-test:redirect-query` extends the redirect URI, such as `?error=app_notice`. "Switch to
 * the second chain" selects the chain of the second node, which a `lossy` store loses at the return.
 * With `lossy` under `tempo-id-test:second`, a second instance of the app on that chain completes
 * each page load first. With `shared` there, a second instance of the app on the default store reads
 * the session at once with the page's own. With `redis`, the instance keeps its state in
 * `Store.redis`, whose client runs each command in the origin's `localStorage` under one lock of all its tabs, so a `GETDEL` of
 * one tab is atomic. With `1` under `tempo-id-test:par` in the tab's `sessionStorage`, the
 * redirect plugin pushes each authorization request through `/oauth2/par`. With `1` under
 * `tempo-id-test:hint`, the instance keeps the session hint, and the page creates the instance only
 * with the hint, or once the visitor presses "Continue". "Sign in silently, then
 * move Tempo ID" starts at a closed port and moves the instance's `url` back to Tempo ID while the
 * sign-in reads the store. "Sign in silently, then change the redirect URI" adds `?moved=1` to the
 * instance's `redirectUri` while the sign-in reads the store. "Leave for the sign-in page" leaves
 * with `redirect.login` for the suite's chain, which returns to the page with no code.
 * @module
 */
import { Accounts, Store } from 'accounts'
import { Hint } from 'accounts/hint'
import { redirect } from 'accounts/plugins'
import { tempoDevnet } from 'viem/tempo/chains'
import * as App from '../App.js'

/** Creates the page's instance, and renders the page. */
export async function start() {
  const hinted = setting('tempo-id-test:hint') === '1'
  if (hinted && !Hint.has(document.cookie)) await visitor()

  const mode = setting('tempo-id-test:second')
  await second(mode)

  const { accessKey, ...options } = await App.options()
  const accounts = Accounts.create({
    ...options,
    ...(hinted ? { hint: { cookie: true as const } } : {}),
    // An app can name the access key only in its sign-in, so a renewal derives it from the session.
    ...(App.query.get('signInKey') === '1' ? {} : { accessKey }),
    plugins: [
      redirect(setting('tempo-id-test:par') === '1' ? { par: true } : {}),
      ...App.plugins(),
    ],
    redirectUri: `${window.location.origin}/redirect/${setting('tempo-id-test:redirect-query') ?? ''}`,
    ...store(setting('tempo-id-test:store')),
  })
  if (mode === 'shared') await share(accounts)

  App.mount(accounts, {
    actions: {
      // Leaves for Tempo ID's sign-in page, which returns to this page with a session.
      'Leave for the sign-in page': () =>
        Promise.resolve(accounts.redirect.login({ chain: 'local' })),
      Prefetch: () => accounts.redirect.prefetch(),
      'Sign in': async () =>
        App.describe(
          await accounts.redirect.signIn({
            ...App.request(),
            ...App.funding(),
          }),
        ),
      'Sign in silently': async () =>
        App.describe(await accounts.redirect.signIn({ prompt: 'none' })),
      // Changes the redirect URI while the silent sign-in reads the store.
      'Sign in silently, then change the redirect URI': async () => {
        const signIn = accounts.redirect.signIn({ prompt: 'none' })
        accounts.config.redirectUri = `${accounts.config.redirectUri}?moved=1`
        return App.describe(await signIn)
      },
      // Starts at a closed port, then moves Tempo ID back to the test server while the silent
      // sign-in reads the store.
      'Sign in silently, then move Tempo ID': async () => {
        const target = accounts.config.url
        accounts.config.url = 'http://127.0.0.1:9'
        const signIn = accounts.redirect.signIn({ prompt: 'none' })
        accounts.config.url = target
        return App.describe(await signIn)
      },
      'Switch to the second chain': () =>
        accounts.switchChain({ chainId: tempoDevnet.id }),
    },
  })
}

/**
 * With `mode` `lossy`, completes the page load with a second instance of the app on the second chain,
 * whose store a page load empties too, before the page's own instance. Writes its outcome under
 * `tempo-id-test:second-outcome` in the tab's `sessionStorage`.
 */
async function second(mode: string | null) {
  if (mode !== 'lossy') return
  const accounts = Accounts.create({
    ...(await App.options()),
    chain: tempoDevnet.id,
    plugins: [redirect()],
    redirectUri: `${window.location.origin}/redirect/`,
    ...store(mode),
  })
  const outcome = await accounts.session.get().then(
    (session) => (session ? 'signedIn' : 'signedOut'),
    (error: unknown) =>
      error instanceof Accounts.RequestError ? error.code : 'error',
  )
  sessionStorage.setItem('tempo-id-test:second-outcome', outcome)
}

/** Returns the item `key` of the tab's `sessionStorage`, or `null` where the browser blocks storage. */
function setting(key: string) {
  try {
    return sessionStorage.getItem(key)
  } catch {
    return null
  }
}

/**
 * Reads the session at once in `accounts` and in a second instance of the app on the default store, as
 * two components of one page do. Writes the email that each read returns under
 * `tempo-id-test:second-outcome` in the tab's `sessionStorage`, with `null` for no session.
 */
async function share(accounts: App.Instance) {
  const { accessKey: _, ...options } = await App.options()
  const other = Accounts.create({
    ...options,
    plugins: [redirect()],
    redirectUri: `${window.location.origin}/redirect/`,
  })
  const emails = await Promise.all(
    [accounts, other].map(
      async ({ session }) => (await session.get())?.user.email ?? null,
    ),
  )
  sessionStorage.setItem('tempo-id-test:second-outcome', JSON.stringify(emails))
}

/**
 * Returns the store of `mode`: `Store.memory` for `memory`, the same store without `local` for
 * `lossy`, which a page load empties too, `Store.redis` for `redis`, or none for the default store.
 */
function store(mode: string | null) {
  if (mode === 'memory') return { store: Store.memory() }
  if (mode === 'lossy')
    return { store: Store.from({ ...Store.memory(), local: false }) }
  if (mode === 'redis') return { store: Store.redis({ sendCommand }) }
  return {}
}

/**
 * Shows a visitor without the session hint a "Continue" button, and resolves once the visitor presses
 * it, as an app that loads its instance only for a returning visitor does.
 */
async function visitor() {
  const button = document.createElement('button')
  button.textContent = 'Continue'
  button.type = 'button'
  document.body.append(button)
  await new Promise<void>((resolve) => {
    button.addEventListener('click', () => resolve(), { once: true })
  })
  button.remove()
}

/**
 * Runs the Redis command `args` in the origin's `localStorage`, under the lock that each tab of the
 * origin takes, as a Redis server runs one command at a time. Each command and its reply take
 * `latency`, as on a network, so the commands of two tabs that load at once interleave.
 */
async function sendCommand(args: readonly string[]) {
  await new Promise((resolve) => setTimeout(resolve, latency))
  const reply = await navigator.locks.request('tempo-id-test:redis', () => {
    const [command, key = '', value = ''] = args
    const item = `tempo-id-test:redis:${key}`
    const stored = localStorage.getItem(item)
    if (command === 'DEL') localStorage.removeItem(item)
    if (command === 'GETDEL') localStorage.removeItem(item)
    if (command === 'SET') localStorage.setItem(item, value)
    if (command === 'DEL') return stored === null ? 0 : 1
    if (command === 'SET') return 'OK'
    return stored
  })
  await new Promise((resolve) => setTimeout(resolve, latency))
  return reply
}

/** The time that a Redis command, or its reply, takes in one direction, in milliseconds. */
const latency = 200
