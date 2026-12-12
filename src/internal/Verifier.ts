/**
 * Keeps the part of a redirect's state that redeems its code in the tab's `sessionStorage`, beside
 * the default IndexedDB store: its `state`, redirect URI, PKCE verifier, the instance's configured
 * chain, and whether it authorizes an access key. The callback page reads it at once, so the code exchange starts before
 * IndexedDB's first read, which waits behind the page's first tasks. It holds no material of an
 * access key. With a custom `store`, the tab keeps only the redirect's `state`, its app, its chain,
 * the instance's configured chain, and its redirect URI, so the callback knows that this tab started the redirect.
 * @module
 */
/* istanbul ignore file -- `sessionStorage` exists only in a browser. */
import type { Config } from '../Accounts.js'
import * as InstanceChain from './InstanceChain.js'
import type * as Pending from './Pending.js'
import * as Request from './Request.js'

/** The part of a redirect's state that redeems its code. */
export type Ticket = {
  /**
   * Whether the redirect authorizes an access key, whose material only the instance's store holds.
   */
  accessKey: boolean
  /** The chain of the instance that started the redirect. */
  chainId?: number | undefined
  /** The app that started the redirect. */
  clientId?: string | undefined
  /**
   * The configured chain of the instance that started the redirect, which `switchChain` never
   * changes. Absent in a ticket that an earlier version saved.
   */
  configured?: number | undefined
  /** The origin of the Tempo ID deployment of the instance that started the redirect. */
  issuer?: string | undefined
  /** Where Tempo ID redirects back to. The code exchange repeats it. */
  redirectUri: string
  /** The normalized configured resources of the instance that started the redirect, if any. */
  resources?: readonly string[] | undefined
  /**
   * `true` when the redirect requested `prompt=none`, `false` for an interactive redirect, or
   * absent in a ticket that an earlier version saved.
   */
  silent?: boolean | undefined
  /** The value that the callback must echo. */
  state: string
  /** The PKCE verifier that redeems the code. */
  verifier: string
}

/**
 * Keeps the ticket of `pending` for the tab. With a `store` of its own, the instance keeps only the
 * mark of the redirect: its `state`, app, chain, the instance's configured chain, and redirect URI.
 */
export function save(
  auth: Config,
  pending: Pending.Addressed | Pending.Pending | Pending.WithoutAccessKey,
) {
  const storage = tab()
  if (!storage) return
  const resources = resourcesOf(auth)
  try {
    if (auth.store)
      storage.setItem(
        markKey,
        JSON.stringify({
          chainId: pending.chainId,
          clientId: pending.clientId,
          configured: configuredOf(auth),
          issuer: pending.issuer,
          redirectUri: pending.redirectUri,
          ...(resources.length > 0 ? { resources } : {}),
          ...(pending.silent !== undefined ? { silent: pending.silent } : {}),
          state: pending.state,
        } satisfies Mark),
      )
    else storage.setItem(storageKey, JSON.stringify(ticket(auth, pending)))
  } catch {
    // A full or blocked storage leaves the callback to read the instance's store.
  }
}

/**
 * Returns the mark of the redirect of `state` that the tab started for the instance with a `store`
 * of its own, and removes it. The instance is the mark's app on its configured chain, also after
 * `switchChain`. Returns `undefined` without one, and for an instance without a `store`, which keeps
 * a ticket.
 */
export function started(
  auth: Config,
  options: { state: string | undefined },
): Mark | undefined {
  if (!auth.store || options.state === undefined) return undefined
  const storage = tab()
  if (!storage) return undefined
  try {
    const value = storage.getItem(markKey)
    if (!value) return undefined
    const mark = JSON.parse(value) as Mark
    // A mark of an earlier version names no Tempo ID deployment, so no instance owns it.
    if (mark.issuer === undefined) storage.removeItem(markKey)
    // Another instance of the page, such as one of another app or chain, keeps its own redirect's
    // mark.
    if (!owns(auth, mark) || mark.state !== options.state) return undefined
    storage.removeItem(markKey)
    return mark
  } catch {
    return undefined
  }
}

/** Returns the tab's ticket and removes it, or `undefined` without one. */
export function take(auth: Config): Ticket | undefined {
  const storage = session(auth)
  if (!storage) return undefined
  try {
    const value = storage.getItem(storageKey)
    if (!value) return undefined
    const ticket = JSON.parse(value) as Ticket
    // A ticket of an earlier version names no Tempo ID deployment, so no instance redeems it.
    if (ticket.issuer === undefined) storage.removeItem(storageKey)
    // Another instance of the page, such as one of another app, keeps its own redirect's ticket.
    if (!owns(auth, ticket)) return undefined
    storage.removeItem(storageKey)
    return ticket
  } catch {
    return undefined
  }
}

/**
 * Returns whether the redirect of `pending` belongs to the instance of `auth`: its app, its chain,
 * its Tempo ID deployment, and its configured resources. A redirect that names the configured chain of the instance that
 * started it compares that chain, since `switchChain`, also in another tab, changes the selected
 * chain before the return. A redirect of an earlier version names no Tempo ID deployment, and
 * belongs to no instance, since instances of one app and chain on two deployments that share a
 * store each redeem its code at their own deployment. Its sign-in starts again.
 */
export function owns(
  auth: Config,
  pending: {
    chainId?: number | undefined
    clientId?: string | undefined
    configured?: number | undefined
    issuer?: string | undefined
    resources?: readonly string[] | undefined
  },
): boolean {
  const chain =
    pending.configured === undefined
      ? (pending.chainId ?? auth.chainId) === auth.chainId
      : pending.configured === configuredOf(auth)
  const pendingResources = pending.resources ?? []
  const ownResources = resourcesOf(auth)
  const sameResources =
    pendingResources.length === ownResources.length &&
    pendingResources.every((entry, index) => entry === ownResources[index])
  return (
    (pending.clientId ?? auth.clientId) === auth.clientId &&
    chain &&
    pending.issuer === issuerOf(auth) &&
    sameResources
  )
}

/** Returns the origin of the instance's Tempo ID deployment, which a redirect names as `issuer`. */
export function issuerOf(auth: Config): string {
  // Stored sessions and pending requests have always belonged to the transport origin.
  return new URL(auth.url).origin
}

/**
 * Returns the normalized configured resources of `auth`, sorted and deduplicated, or empty when
 * none are configured.
 */
export function resourcesOf(auth: Config): readonly string[] {
  const entries = Request.resources(auth)
  return entries.length > 0 ? [...new Set(entries)].sort() : []
}

/** Returns the ticket of `pending`, without the material of its access key. */
function ticket(
  auth: Config,
  pending: Pending.Addressed | Pending.Pending | Pending.WithoutAccessKey,
): Ticket {
  const resources = resourcesOf(auth)
  return {
    accessKey: pending.accessKey !== false,
    chainId: pending.chainId,
    clientId: pending.clientId,
    configured: configuredOf(auth),
    issuer: pending.issuer,
    redirectUri: pending.redirectUri,
    ...(resources.length > 0 ? { resources } : {}),
    ...(pending.silent !== undefined ? { silent: pending.silent } : {}),
    state: pending.state,
    verifier: pending.verifier,
  }
}

/**
 * Returns the tab's `sessionStorage`, or `undefined` for an instance with a `store` of its own,
 * which then holds the verifier alone, and where the browser blocks storage.
 */
function session(auth: Config) {
  if (auth.store) return undefined
  return tab()
}

/** Returns the tab's `sessionStorage`, or `undefined` where the browser blocks storage. */
function tab() {
  try {
    return typeof sessionStorage === 'undefined' ? undefined : sessionStorage
  } catch {
    return undefined
  }
}

/** The mark of a redirect that an instance with a `store` of its own started in the tab. */
export type Mark = {
  /** The chain of the instance that started the redirect. */
  chainId?: number | undefined
  /** The app that started the redirect. */
  clientId?: string | undefined
  /**
   * The configured chain of the instance that started the redirect, which `switchChain` never
   * changes. Absent in a mark that an earlier version saved.
   */
  configured?: number | undefined
  /** The origin of the Tempo ID deployment of the instance that started the redirect. */
  issuer?: string | undefined
  /**
   * Where Tempo ID redirects back to. Its own query parameters are the app's, not the callback's.
   * Absent in a mark that an earlier version saved.
   */
  redirectUri?: string | undefined
  /** The normalized configured resources of the instance that started the redirect, if any. */
  resources?: readonly string[] | undefined
  /**
   * `true` when the redirect requested `prompt=none`, `false` for an interactive redirect, or
   * absent in a mark that an earlier version saved.
   */
  silent?: boolean | undefined
  /** The value that the callback must echo. */
  state: string
}

/**
 * Returns the configured chain of the instance of `auth`, or its chain for a configuration that
 * `Accounts.create` did not build.
 */
export function configuredOf(auth: Config): number {
  const chainId = (auth as Record<symbol, unknown>)[InstanceChain.configured]
  return typeof chainId === 'number' ? chainId : auth.chainId
}

/** Where a redirect of an instance with a `store` of its own keeps its mark in `sessionStorage`. */
const markKey = 'tempo-id:redirect:started'

/** Where a redirect keeps its ticket in `sessionStorage`. */
const storageKey = 'tempo-id:redirect'
