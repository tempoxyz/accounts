/**
 * Tests which reads of a tab keep and remove the cookies of the session hint around a sign-in that
 * leaves the page.
 * @module
 */
import { describe, expect, test } from 'vite-plus/test'
import * as Hint from './Hint.js'
import * as SessionHint from './SessionHint.js'

describe('SessionHint.create', () => {
  test('keeps the hint of a sign-in that left while another tab, or a late read of the page, finds no session', () => {
    const { has, load } = browser()
    const tab = new Map<string, string>()

    const page = load(tab)
    page.leave()
    page.remove()
    const late = has()
    load(new Map()).remove()

    expect({ late, other: has() }).toMatchInlineSnapshot(`
      {
        "late": true,
        "other": true,
      }
    `)
  })

  test('removes the hint at a return of the tab without a session, and keeps one hint at a return with a session', () => {
    const { has, load } = browser()
    const tab = new Map<string, string>()

    load(tab).leave()
    load(tab).remove()
    const signedOut = has()
    load(tab).leave()
    const returned = load(tab)
    returned.set()
    const signedIn = has()
    returned.remove()

    expect({ after: has(), signedIn, signedOut }).toMatchInlineSnapshot(`
      {
        "after": false,
        "signedIn": true,
        "signedOut": false,
      }
    `)
  })

  test('keeps the hint of a sign-in that left one tab at the return of another tab without a session', () => {
    const { has, load } = browser()
    const first = new Map<string, string>()
    const second = new Map<string, string>()

    load(first).leave()
    load(first).leave()
    load(second).leave()
    load(first).remove()
    const pending = has()
    load(second).remove()

    expect({ pending, settled: has() }).toMatchInlineSnapshot(`
      {
        "pending": true,
        "settled": false,
      }
    `)
  })

  test('never throws on a page that refuses its cookies and its storage', () => {
    const refuse = () => {
      throw new DOMException('The operation is insecure.', 'SecurityError')
    }
    const hint = SessionHint.create({
      page: {
        document: Object.defineProperty({ cookie: '' }, 'cookie', {
          get: refuse,
          set: refuse,
        }),
        load: '1',
        storage: refuse,
      },
    })

    expect([hint.leave(), hint.set(), hint.remove()]).toMatchInlineSnapshot(`
      [
        undefined,
        undefined,
        undefined,
      ]
    `)
  })
})

/** Returns the cookies that the tabs of a browser share, and a function that loads a page in a tab. */
function browser() {
  const cookies = new Map<string, string>()
  const document = {
    get cookie() {
      return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ')
    },
    set cookie(assignment: string) {
      const [pair, ...attributes] = assignment.split('; ')
      const [name, value] = pair!.split('=')
      if (attributes.includes('Max-Age=0')) cookies.delete(name!)
      else cookies.set(name!, value!)
    },
  }
  let loads = 0
  return {
    has: () => Hint.has(document.cookie),
    load: (tab: Map<string, string>) => {
      loads += 1
      const load = String(loads)
      return SessionHint.create({
        page: {
          document,
          load,
          storage: () => ({
            getItem: (key) => tab.get(key) ?? null,
            removeItem: (key) => void tab.delete(key),
            setItem: (key, value) => void tab.set(key, value),
          }),
        },
      })
    },
  }
}
