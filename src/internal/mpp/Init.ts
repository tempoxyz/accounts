/**
 * The copy of a request's `init`, which a payment reads once. It imports nothing, so the default MPP
 * plugin adds only these functions to the initial load.
 * @module
 */

/**
 * The members of a `RequestInit` that `Request` or the runtime's `fetch` reads, also where a proxy
 * lists none of them. A read of one that throws rejects the request, as `fetch` does, so a
 * `dispatcher` that throws never sends through the default one. They read in the order of the
 * dictionary that `Request` reads, as a getter can answer from a member read before it.
 */
const requestMembers = [
  'body',
  'cache',
  'credentials',
  'dispatcher',
  'duplex',
  'headers',
  'integrity',
  'keepalive',
  'method',
  'mode',
  'priority',
  'redirect',
  'referrer',
  'referrerPolicy',
  'signal',
  'window',
] as const

/** The other members that a session manager reads, in alphabetical order. */
const sessionMembers = ['context', 'onReceipt', 'orderChallenges'] as const

/**
 * Returns the members of `init` for a copy of it. A spread drops inherited and non-enumerable
 * members, such as the `method` and `body` of the request, or a refusal of a payment method in
 * `Accept-Payment`. The copy reads each member that `Request` reads once, as `fetch` does, so a
 * getter that answers differently on each read gives the copy one value. It also takes each other
 * member that a spread takes, and each other data member of `init` and its prototypes, such as the
 * `cf` option of the runtime's `fetch`. For a session manager, it also reads
 * {@link sessionMembers}. It skips unrelated inherited getters, since a getter of a `Request` subclass can throw.
 */
export function membersOf(
  init: RequestInit | undefined,
  options: membersOf.Options = {},
): RequestInit {
  const members: Record<PropertyKey, unknown> = {}
  if (!init) return members

  const read = new Set<PropertyKey>()
  // The members that read `undefined`, which the copy keeps only where `init` holds them.
  const absent = new Set<PropertyKey>()
  // A key such as `__proto__` is a member of the copy, not its prototype.
  const define = (key: PropertyKey, value: unknown) =>
    Object.defineProperty(members, key, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    })
  const copy = (key: PropertyKey, value: unknown) => {
    read.add(key)
    if (value === undefined) absent.add(key)
    else define(key, value)
  }
  for (const key of requestMembers)
    // A getter reads with `init` as its receiver, as `Request` reads it.
    copy(key, (init as Record<PropertyKey, unknown>)[key])
  if (options.session)
    for (const key of sessionMembers) copy(key, Reflect.get(init, key))
  // A proxy can give a cycle of prototypes, so the walk visits each object once.
  const visited = new Set<object>()
  for (
    let object: object | null = init;
    object && object !== Object.prototype && !visited.has(object);
    object = prototypeOf(object)
  ) {
    visited.add(object)
    for (const key of Reflect.ownKeys(object)) {
      if (key === 'constructor') continue
      const own = object === init
      if (read.has(key)) {
        // An own member of `init` that reads `undefined` stays in the copy, as a spread keeps it,
        // so it shadows a member of `Object.prototype`, such as a `dispatcher` that `Request`
        // would read there.
        if (
          own &&
          absent.has(key) &&
          Reflect.getOwnPropertyDescriptor(object, key)?.enumerable
        )
          define(key, undefined)
        continue
      }
      const descriptor = Reflect.getOwnPropertyDescriptor(object, key)
      // A spread reads each own enumerable member of `init`, a getter too.
      if (own && descriptor?.enumerable) {
        const value = (init as Record<PropertyKey, unknown>)[key]
        copy(key, value)
        if (value === undefined) define(key, undefined)
      }
      // A nearer accessor shadows a data member of a farther prototype.
      else if (!descriptor || !('value' in descriptor)) read.add(key)
      // A data member reads through `init`, so a proxy can answer it as `fetch` would read it. The
      // copy skips one that throws, since `fetch` reads no inherited member outside `Request`'s.
      else {
        read.add(key)
        try {
          copy(key, (init as Record<PropertyKey, unknown>)[key])
        } catch {}
      }
    }
  }
  return members
}

export declare namespace membersOf {
  type Options = {
    /** Whether a session manager reads `init`, with its own members such as `onReceipt`. */
    session?: boolean | undefined
  }
}

/** Returns the prototype of `object`, or `null` when a proxy refuses to give it. */
function prototypeOf(object: object): object | null {
  try {
    return Object.getPrototypeOf(object)
  } catch {
    return null
  }
}
