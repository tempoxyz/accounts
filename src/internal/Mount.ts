/**
 * The wait of the dialog's preload for the page's mount: the reads and authorizations that the page
 * starts as it renders, such as a restore at mount.
 * @module
 */
import type * as Plugin from '../Plugin.js'

/**
 * Resolves once the page loaded and its main thread is idle (within 1 second), so the
 * authorizations that the page starts as it renders, such as a restore at mount, already run.
 */
export async function rendered() {
  if (document.readyState !== 'complete')
    await new Promise((resolve) =>
      window.addEventListener('load', resolve, { once: true }),
    )
  await idle()
}

/**
 * Resolves once the page rendered, and no `session.get` and no authorization of `session` runs.
 * A page can start its restore after a read, such as a `session.get` with `reauthorize` after
 * a first `session.get`. The idle main thread can come while that first read waits for the
 * store, so the wait ends only at an idle main thread after the last read and authorization.
 */
export async function settled(
  session: Pick<Plugin.Context['session'], 'reads' | 'settled'>,
  options: settled.Options = {},
) {
  const { rendered: rendered_ = rendered, tick = idle } = options
  await rendered_()
  while (true) {
    const read = await session.reads()
    const authorized = await session.settled()
    if (!read && !authorized) return
    // The page starts its next read or authorization after the last one ends, such as on its
    // next task, so the wait checks again at the next idle main thread.
    await tick()
  }
}

export declare namespace settled {
  type Options = {
    /** Resolves once the page rendered. Defaults to {@link rendered}. */
    rendered?: (() => Promise<void>) | undefined
    /** Resolves at the next idle main thread. Defaults to an idle callback within 1 second. */
    tick?: (() => Promise<void>) | undefined
  }
}

/** Resolves once the main thread is idle, within 1 second. */
function idle() {
  return new Promise<void>((resolve) => {
    if (typeof requestIdleCallback === 'function')
      requestIdleCallback(() => resolve(), { timeout: 1_000 })
    else setTimeout(resolve, 0)
  })
}
