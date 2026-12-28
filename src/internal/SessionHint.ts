/**
 * Keeps the cookies of the session hint for one instance on a page. The hint itself marks a browser
 * whose instance holds a session. A second cookie marks a sign-in that left the page, so the read of
 * another tab, which finds no session, never removes the hint that the return needs.
 * @module
 */
import * as Hint from './Hint.js'

/**
 * Creates the hint of one instance. A page without access to cookies or to `sessionStorage` keeps
 * what it can, so no call throws.
 */
export function create(options: create.Options): create.ReturnType {
  const { cookie, page } = options
  const key = `tempo-id:hint:${cookie ?? Hint.cookie}`

  /** Writes a cookie. A page can refuse it, such as a sandboxed frame. */
  function write(value: string) {
    try {
      page.document.cookie = value
    } catch {
      // The hint is a guess, so the page works without it.
    }
  }

  // The tab keeps the load that left, so only a later load of the same tab counts as the return. A
  // read that settles while the page leaves, and a load of another tab, leave the cookie in place.
  function settle() {
    try {
      const left = page.storage().getItem(key)
      if (left === null || left === page.load) return
      page.storage().removeItem(key)
    } catch {
      return
    }
    write(Hint.expire({ cookie, pending: true }))
  }

  return {
    leave() {
      try {
        page.storage().setItem(key, page.load)
      } catch {
        // Without the tab's entry, the cookie lapses on its own.
      }
      write(Hint.serialize({ cookie, pending: true }))
    },
    remove() {
      write(Hint.expire({ cookie }))
      settle()
    },
    set() {
      write(Hint.serialize({ cookie }))
      settle()
    },
  }
}

export declare namespace create {
  type Options = {
    /** The cookie's name. Defaults to `tempo_session`. */
    cookie?: string | undefined
    /** The page that holds the cookies. */
    page: Page
  }

  /** The parts of a page that the hint uses. */
  type Page = {
    /** The document, whose `cookie` takes one assignment at a time. */
    document: { cookie: string }
    /** Names this load of the page, and no other one of the tab. */
    load: string
    /** Returns the storage of the tab, which can throw. */
    storage: () => Pick<Storage, 'getItem' | 'removeItem' | 'setItem'>
  }

  type ReturnType = {
    /** Marks a sign-in that leaves the page, until the tab returns, for an hour at most. */
    leave: () => void
    /** Removes the hint, and at the tab's return the mark of the sign-in that left. */
    remove: () => void
    /** Sets the hint, and at the tab's return removes the mark of the sign-in that left. */
    set: () => void
  }
}
