/**
 * A store in one JSON file of the user's, such as a CLI's session, as `Store.file` returns it.
 * @module
 */
import * as Expiry from '../internal/Expiry.js'
import * as FileConnection from '../internal/FileConnection.js'
import * as Node from '../internal/Node.js'
import * as StoreValue from '../internal/StoreValue.js'
import type * as Store from '../Store.js'

export { WorkingDirectoryError } from '../internal/Node.js'

/**
 * Thrown by a read or a write of `Store.file` for a file that holds no valid JSON or no JSON
 * object, such as after a hand edit. Its message names the path and the fix, and quotes none of the
 * file, since the file holds tokens. The parser's own error quotes the text around the fault, which
 * can hold a token, so this error has no `cause`. Remove the file, and sign in again.
 *
 * @example
 * ```ts
 * import { Store } from 'accounts'
 *
 * await accounts.signOut().catch((error: unknown) => {
 *   if (error instanceof Store.InvalidFileError) console.error(error.message)
 * })
 * ```
 */
export class InvalidFileError extends Error {
  override readonly name = 'Store.InvalidFileError'

  constructor(options: { path: string }) {
    super(
      `Invalid file: ${options.path} holds no valid JSON. Remove the file, and sign in again.`,
    )
  }
}

/** Thrown inside `Store.file` when another process took over a write's lock, which then runs again. */
class LockLostError extends Error {
  override readonly name = 'Store.LockLostError'
}

/**
 * Thrown by `Store.file` at creation in a runtime without Node's built-in modules, which is one
 * without `process.getBuiltinModule`, such as a browser or React Native, and in a Cloudflare
 * Worker, whose `node:fs` keeps each file in the memory of one isolate. Run the program in Node,
 * Bun, or Deno, or use another store, such as `Store.workersKv` or a Durable Object in a Worker.
 *
 * @example
 * ```ts
 * import { Store } from 'accounts'
 *
 * try {
 *   Store.file('~/.config/my-cli/session.json')
 * } catch (error) {
 *   if (error instanceof Store.NodeRequiredError) console.error(error.message)
 * }
 * ```
 */
export class NodeRequiredError extends Error {
  override readonly name = 'Store.NodeRequiredError'

  constructor() {
    super(
      'Invalid runtime: the runtime has no file system that persists. Run the program in Node, or use another store.',
    )
  }
}

/**
 * Returns a store in one JSON file of the user's, such as a CLI's session.
 *
 * Without `path`, the file is the one that every CLI of the user shares: `id/store.json` in the
 * folder that the `TEMPO_HOME` environment variable names, or else `~/.tempo/id/store.json`. Each
 * instance saves its session under its own deployment, client ID, and chain, so the file holds the
 * sessions of several CLIs. An instance with a `cli:` client ID and no `store` uses that file with
 * no option. A CLI with a registered client ID passes `Store.file()` to `Accounts.create`, since
 * outside a browser, any other instance holds a session only with a store.
 *
 * Each write replaces the file atomically with mode `0600`, in a folder with mode `0700`, so a
 * crash leaves the earlier file and no other user reads it. Writes run in order. Each write reads
 * and replaces the file while it holds a lock file beside it, `<path>.lock`, so the writes of
 * several processes, such as two runs of a CLI, never overwrite each other. The lock file names its
 * process. If that process ended without releasing the lock, such as at Ctrl+C, the next write on
 * the same machine removes the lock at once. The next write also removes a lock older than 10
 * seconds, such as the lock of a container that shares the folder. Each write renames a temporary
 * file beside the file, `<path>.<uuid>.tmp`, over it, and a failed write removes that file. If a
 * process ends before its rename, such as at a crash, the next write removes its temporary file
 * once it is older than 10 seconds, since it holds the tokens. Each value is stored as ox's `Json`,
 * so a `bigint` survives. Every string can name an entry, including `constructor` and `__proto__`.
 *
 * Parallel calls to `getItem` in one turn share a file read. Each call returns an independent value.
 * A read skips an expired entry, and a write deletes the expired entries.
 * A removal of an absent entry, and a write of the value and
 * expiry that an entry holds, such as a second sign-out's, write nothing, and create no file or
 * folder. `takeItem` reads and deletes an entry under the lock, so of several processes on
 * the file, one takes each value. `lock` holds a lock file of its key beside the file,
 * `<path>.<SHA-256 of the key>.lock`, so the instances of several processes on the file send one
 * refresh. The hold renews the lock file for at most 30 seconds, so a slow refresh keeps it. The
 * lock of a process that ended goes at once to the next process on the same machine. The lock of a
 * stalled process goes to the next process 10 seconds after its last renewal.
 * If the signal already aborted, `lock` rejects with its reason without accessing the file system.
 * `connect` delivers each saved change to the other instances of the process on the file, also
 * through another store of its path, so a sign-out empties their sessions at once. Another process
 * reads the sign-out only from the file.
 *
 * A path that starts with `~/` starts in the user's home directory. A relative path starts in the
 * working directory at creation, so a later change of the working directory keeps the file. The first write creates the
 * file and its folders. Keep the file in the user's own folder, since it holds a refresh token and
 * an access key's private key.
 *
 * The Node modules load through `process.getBuiltinModule`, with no import, so each bundler builds a
 * browser bundle without them. In a runtime without them, such as a browser, the call throws, so the
 * instance never runs without its store. In a Cloudflare Worker, `node:fs` writes to the memory of
 * one isolate, which other isolates never read and an eviction drops, so the call throws there too.
 *
 * @throws {InvalidFileError} When a read or a write finds a file that holds no valid JSON object.
 * @throws {NodeRequiredError} When the runtime has no file system that persists, such as a browser
 *   or a Cloudflare Worker.
 * @throws {WorkingDirectoryError} For a relative path under a working directory whose name is not
 *   UTF-8, which the path would not keep. Pass an absolute path there.
 * @throws {TypeError} From `setItem`, for a value that holds a `CryptoKey`, which JSON keeps as `{}`. The
 *   write takes no lock and leaves the file as it was.
 *
 * @example
 * ```ts
 * import { Accounts, Store } from 'accounts'
 * import { device } from 'accounts/plugins'
 *
 * const accounts = Accounts.create({
 *   clientId: 'tempo-cli',
 *   plugins: [device({ onCode })],
 *   store: Store.file(),
 * })
 * ```
 */
export function create(path?: string): Store.Store {
  // An instance reads a failed store read as no session. A page with this store thus restores no
  // session, and its sign-in fails only at the save, after Tempo ID spent the code.
  const modules = node()
  // A relative path resolves once, against the working directory at creation, so a program that
  // changes it later, such as for a subcommand, keeps one file. A path that starts with `~/`
  // resolves at each use, so a home directory that cannot be read fails only the read or write.
  const file = (() => {
    const file = path ?? Node.file(modules)
    if (file.startsWith('~/')) return file
    return Node.absolute(file, modules)
  })()

  // Writes run in order, so a later write never lands before an earlier one.
  let pending: Promise<unknown> = Promise.resolve()

  let batch:
    | {
        entries: ReturnType<typeof read>
        keys: Set<string>
        source: ReturnType<typeof readFile>
      }
    | undefined

  /** Reads the file once for each group of parallel callers. */
  async function readFile() {
    const { Fs } = node()
    const target = resolve()
    const text = await Fs.readFile(target, 'utf8').catch((error: unknown) => {
      if ((error as { code?: unknown }).code === 'ENOENT') return undefined
      throw error
    })
    return { target, text }
  }

  /** Decodes independent entries for each caller, even when reads share the file's text. */
  async function read(
    source = readFile(),
  ): Promise<Record<string, Expiry.Entry<unknown>>> {
    const { target, text } = await source
    const entries = (() => {
      if (text === undefined) return {}
      try {
        return StoreValue.decode(text)
      } catch {
        return undefined
      }
    })()
    // A value that parses but is no object, such as `null` or `[]`, would lose each write.
    if (
      typeof entries !== 'object' ||
      entries === null ||
      Array.isArray(entries)
    )
      throw new InvalidFileError({ path: target })
    // Only stored keys count as entries, and a write to `__proto__` must create an entry.
    Object.setPrototypeOf(entries, null)
    return entries as Record<string, Expiry.Entry<unknown>>
  }

  /** Returns the absolute path, with `~/` in place of the user's home directory. */
  function resolve() {
    if (!file.startsWith('~/')) return file
    return Node.absolute(file, node())
  }

  /**
   * Applies `fn` to the entries after every earlier write, and writes the file. The read and the
   * write hold the file's lock, so a write of another process, such as a second run of a CLI, never
   * lands between them and is never lost. A write that `options.skip` finds without effect on the
   * entries before the lock takes no lock, writes no file, and returns `undefined`. It still removes
   * the temporary files older than the stale lock, which can hold tokens. Returns the
   * result of `fn`, or `undefined` if another process took the lock over before the rename.
   */
  function update<value>(
    fn: (entries: Record<string, Expiry.Entry<unknown>>) => value,
    options: update.Options = {},
  ): Promise<value | undefined> {
    const next = pending
      .catch(() => undefined)
      .then(async () => {
        if (options.skip?.(await read())) {
          // A temporary file of a process that ended before its rename can hold a new refresh
          // token, so a skipped write, such as a second sign-out, removes it as a write does.
          await sweep(resolve())
          return undefined
        }
        const { Fs, Path } = node()
        const target = resolve()
        await Fs.mkdir(Path.dirname(target), { mode: 0o700, recursive: true })
        return await locked(target, async (check) => {
          const [entries] = await Promise.all([read(), sweep(target)])
          const result = fn(entries)
          for (const [key, entry] of Object.entries(entries))
            if (Expiry.expired(entry)) delete entries[key]
          // A rename replaces the file in one step, so a reader sees the earlier file or the new one.
          const temporary = `${target}.${crypto.randomUUID()}.tmp`
          const text = StoreValue.stringify(entries)
          // A failed write or rename removes the temporary file, which holds the tokens. A process
          // that paused past the stale lock can find its file removed by the new owner's sweep, so
          // a failure after a lost lock runs the write again, as a failed check does.
          await (async () => {
            await Fs.writeFile(temporary, text, { mode: 0o600 })
            await check()
            await Fs.rename(temporary, target)
          })().catch(async (error: unknown) => {
            await Fs.rm(temporary, { force: true }).catch(() => undefined)
            await check()
            throw error
          })
          // A process that took the lock over between the check and the rename read the earlier
          // file, and can return the same value, so this process returns `undefined` instead.
          return await check().then(
            () => result,
            () => undefined,
          )
        })
      })
    pending = next
    return next
  }

  return {
    // The instances of the process on the file hear each saved change of each other, also through
    // another store of its path, so a sign-out empties their sessions at once.
    connect(key, listener) {
      return FileConnection.get(Node.resolve(file, node()))(key, listener)
    },
    async getItem(key) {
      await pending.catch(() => undefined)
      // A restore reads the chain and the session together. Close the batch before the I/O
      // settles, so a later read sees a write of another process even while this read runs.
      if (!batch) {
        const source = readFile()
        batch = { entries: read(source), keys: new Set(), source }
        queueMicrotask(() => {
          batch = undefined
        })
      }
      // Decode the same bytes again only when two callers need independent copies of one value.
      const entries = batch.keys.has(key) ? read(batch.source) : batch.entries
      batch.keys.add(key)
      const entry = (await entries)[key]
      if (!entry || Expiry.expired(entry)) return undefined
      return entry.value
    },
    json: true,
    // Each process holds its own Web Locks, so the processes on the file, such as two runs of a CLI,
    // order their refreshes through a lock file of the key, and rotate a refresh token once.
    async lock(key, fn, options) {
      options?.signal?.throwIfAborted()
      const { Fs, Path } = node()
      // The hold awaits `fn`, which can change the working directory. The path is absolute, so its
      // release removes the same lock file.
      const target = resolve()
      await Fs.mkdir(Path.dirname(target), { mode: 0o700, recursive: true })
      const digest = new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)),
      )
      const hash = Array.from(digest, (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('')
      // `fn` receives the lock's check, so a holder that paused past a takeover writes nothing.
      return await locked(`${target}.${hash}`, (check) => fn(check), {
        renew: true,
        signal: options?.signal,
      })
    },
    removeItem: (key) =>
      update(
        (entries) => {
          delete entries[key]
        },
        // A removal of an absent entry changes nothing, such as a sign-in's removal of the
        // signed-out mark, which a first run of a CLI never wrote.
        { skip: (entries) => !(key in entries) },
      ),
    // The file has mode `0600` in a folder with mode `0700`, so only its user reads a private key in it.
    private: true,
    async setItem(key, value, options = {}) {
      // JSON keeps a non-extractable `CryptoKey` as `{}`, which signs nothing after a restore, so such a
      // value rejects before the lock, and the file keeps its entries.
      StoreValue.stringify(value)
      await update(
        (entries) => {
          entries[key] = { expiresAt: options.expiresAt, value }
        },
        // A write of the value and expiry that a live entry holds changes nothing, such as the
        // signed-out mark and the empty session of a second sign-out. The comparison reads the value
        // when the queued write runs, as the write does, so a change after the call persists.
        {
          skip: (entries) => {
            const entry = entries[key]
            return (
              !!entry &&
              !Expiry.expired(entry) &&
              entry.expiresAt === options.expiresAt &&
              StoreValue.stringify(entry.value) === StoreValue.stringify(value)
            )
          },
        },
      )
    },
    // A write that another process overtakes runs `fn` again on the new entries. A write whose lock
    // another process took over before the rename returns `undefined`. So at most one process
    // receives the value.
    takeItem: (key) =>
      update(
        (entries) => {
          const entry = entries[key]
          delete entries[key]
          if (!entry || Expiry.expired(entry)) return undefined
          return entry.value
        },
        { skip: (entries) => !(key in entries) },
      ),
    // The read and the write hold the file's lock, and a write whose lock another process took over
    // runs `fn` again on the new entries, so the write lands only on the value that `fn` read.
    async update(key, fn) {
      while (true) {
        const done = await update((entries) => {
          const entry = entries[key]
          const next = fn(
            entry && !Expiry.expired(entry) ? entry.value : undefined,
          )
          if (next.value === undefined) delete entries[key]
          else entries[key] = { expiresAt: next.expiresAt, value: next.value }
          return { result: next.result }
        })
        // Another process took the lock over before the rename, so its write runs on its own read.
        if (done) return done.result
      }
    },
  }
}

declare namespace update {
  type Options = {
    /**
     * Returns `true` for entries that the write leaves unchanged, such as a removal of an absent
     * entry, so the write takes no lock and writes no file. Absent, every write replaces the file.
     */
    skip?:
      | ((entries: Record<string, Expiry.Entry<unknown>>) => boolean)
      | undefined
  }
}

/**
 * Returns the Node modules that `Store.file` uses, or throws {@link NodeRequiredError} in a runtime
 * without them.
 */
function node() {
  const modules = Node.modules()
  if (!modules) throw new NodeRequiredError()
  return modules
}

/**
 * The lock files that this process holds, by token. A hold that another hold of this process took
 * over removes only its own entry, so the exit still removes the lock of the later hold.
 */
const held = new Map<string, string>()

/**
 * Registers, once per process, a listener of its `exit` that removes each lock file this process
 * still holds. The listener runs synchronously, so it reads and removes the files with `node:fs`.
 */
function onExit() {
  if (onExit.registered) return
  const process = Reflect.get(globalThis, 'process') as
    | Partial<Pick<NodeJS.Process, 'getBuiltinModule' | 'once'>>
    | undefined
  const Fs = process?.getBuiltinModule?.('node:fs')
  if (!Fs || typeof process?.once !== 'function') return
  onExit.registered = true
  process.once('exit', () => {
    for (const [token, lock] of held)
      try {
        // A lock that another process took over is that process's own, so it stays in place, and no
        // third process creates a lock while it is away.
        if (Fs.readFileSync(lock, 'utf8') !== token) continue
        // The lock moves aside before its removal, as in a takeover, so a lock that another process
        // creates between the read and the removal stays. A lock that another process took over in
        // between goes back, unless a third process holds the lock already.
        const moved = `${lock}.${crypto.randomUUID()}`
        Fs.renameSync(lock, moved)
        if (Fs.readFileSync(moved, 'utf8') !== token)
          try {
            Fs.linkSync(moved, lock)
          } catch {}
        Fs.rmSync(moved, { force: true })
      } catch {}
    held.clear()
  })
}
onExit.registered = false

/**
 * Runs `fn` while this process holds the lock of the file at `target`: a file beside it, which an
 * exclusive create makes in one step, and which holds a token of its owner. `fn` calls `check`
 * before it replaces the file, which throws {@link LockLostError} when another process took the
 * lock over, and the write then runs again. Another process takes the lock over once {@link ended}
 * reports that its process ended, or once the lock is older than {@link staleLock}.
 */
async function locked<value>(
  target: string,
  fn: (check: () => Promise<void>) => Promise<value>,
  options: locked.Options = {},
): Promise<value> {
  const { Fs } = node()
  const lock = `${target}.lock`
  // The wait times out per holder, so a wait behind several live holders lasts until its turn.
  let started = Date.now()
  let holder: string | undefined
  const self = await owner()

  while (true) {
    // A waiter that gave up takes no lock, and schedules no further attempt.
    options.signal?.throwIfAborted()
    const id = crypto.randomUUID()
    const token = self ? `${id} ${self.pid} ${self.machine}` : id
    const acquired = await Fs.writeFile(lock, token, {
      flag: 'wx',
      mode: 0o600,
    }).then(
      () => true,
      (error: unknown) => {
        if ((error as { code?: unknown }).code === 'EEXIST') return false
        throw error
      },
    )

    if (acquired) {
      const owned = async () =>
        (await Fs.readFile(lock, 'utf8').catch(() => undefined)) === token
      // An attempt in flight at the abort can still take the lock, which then goes back at once, so
      // a waiter that gave up runs no fn and holds no lock.
      if (options.signal?.aborted) {
        if (await owned()) await Fs.rm(lock, { force: true })
        options.signal.throwIfAborted()
      }
      // A hold that renews its lock, such as a refresh, can outlast `staleLock`. Its lock's age
      // restarts while the hold runs, for at most `lease`, so no other process takes over a live
      // hold, and a stalled or crashed hold releases the lock to the next process.
      const acquiredAt = Date.now()
      const renewal = options.renew
        ? setInterval(() => {
            if (Date.now() - acquiredAt > lease) return
            void owned()
              .then(async (held) => {
                if (!held) return
                const now = new Date()
                await Fs.utimes(lock, now, now)
              })
              // A failed renewal leaves the lock, which goes stale after `staleLock`.
              .catch(() => undefined)
          }, staleLock / 4)
        : undefined
      // The renewal keeps no process alive, such as a CLI whose last fill was never signed, so the
      // process exits once `fn` waits on nothing else.
      ;(renewal as { unref?: () => void } | undefined)?.unref?.()
      // A process that exits during the hold, such as a CLI whose last fill was never signed, removes
      // its lock file on exit, so its next run waits on no stale lock.
      held.set(token, lock)
      onExit()
      try {
        return await fn(async () => {
          if (!(await owned())) throw new LockLostError()
        })
      } catch (error) {
        if (error instanceof LockLostError) continue
        throw error
      } finally {
        clearInterval(renewal)
        // A lock that another process took over is that process's own.
        if (await owned()) await Fs.rm(lock, { force: true })
        held.delete(token)
      }
    }

    // One handle reads the lock's age and its token, so both belong to one file, also when another
    // process replaces the lock between the two reads.
    const current = await (async () => {
      const handle = await Fs.open(lock, 'r').catch(() => undefined)
      if (!handle) return undefined
      try {
        const stat = await handle.stat()
        const token = await handle.readFile('utf8')
        return {
          // The lock of an ended process goes at once, as a stale lock does.
          stale:
            Date.now() - stat.mtimeMs > staleLock ||
            ended(token, { machine: self?.machine }),
          token,
        }
      } catch {
        return undefined
      } finally {
        await handle.close()
      }
    })()
    if (current?.stale) {
      await takeOver(lock, { token: current.token })
      continue
    }
    if (current && current.token !== holder) {
      holder = current.token
      started = Date.now()
    }
    // A renewed lock goes stale at most `staleLock` after its `lease`, so its waiter waits longer.
    if (Date.now() - started > (options.renew ? lease : 0) + 2 * staleLock)
      throw new Error(
        `Timed out on the lock of ${target}. Remove ${lock} if no other process uses the file.`,
      )
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

declare namespace locked {
  type Options = {
    /**
     * Whether the hold restarts the lock's age while it runs, for at most `lease`, so a hold
     * longer than `staleLock` keeps the lock. A waiting process waits `lease` longer. Defaults
     * to `false`.
     */
    renew?: boolean | undefined
    /** Ends the wait for the lock once it aborts, before the next attempt. */
    signal?: AbortSignal | undefined
  }
}

/**
 * Returns the ID of this process, and the machine on which the ID names it. Containers and other
 * machines can share the folder, and each counts its own process IDs, also machines with the same
 * hostname. So the machine holds the hostname and the boot: on Linux the boot ID and the PID
 * namespace, elsewhere the second of the boot. Returns `undefined` where the runtime names no
 * process, where Linux hides the boot or the namespace, and in Deno, which would prompt for the
 * permissions of these reads and of the check of the process. The lock then ends only by its age.
 */
async function owner(): Promise<owner.ReturnType> {
  const { Fs, Os } = node()
  const process = Reflect.get(globalThis, 'process') as
    | Partial<Pick<NodeJS.Process, 'pid' | 'platform'>>
    | undefined
  if (!process?.pid || 'Deno' in globalThis) return undefined
  try {
    const parts =
      process.platform === 'linux'
        ? await Promise.all([
            Fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
            Fs.readlink('/proc/self/ns/pid'),
          ])
        : // Two processes that read it in different seconds can differ by one, and then wait for the age.
          [String(Math.round(Date.now() / 1000 - Os.uptime()))]
    const machine = [Os.hostname(), ...parts].map((part) => part.trim())
    return { machine: machine.join(' '), pid: process.pid }
  } catch {
    return undefined
  }
}

declare namespace owner {
  type ReturnType =
    | {
        /** The machine of the process ID. Only processes with the same machine check each other. */
        machine: string
        /** The process ID. */
        pid: number
      }
    | undefined
}

/**
 * Returns whether the process that `token` names ended. Returns `false` for a token without a process
 * ID, such as of an earlier version, and for a process ID of another machine. Also returns `false`
 * for a process ID that a later process reuses, and where the runtime refuses the check.
 */
function ended(token: string, options: ended.Options) {
  const [, pid, machine] = /^\S+ (\d+) (.+)$/s.exec(token) ?? []
  if (!pid || machine !== options.machine) return false
  const process = Reflect.get(globalThis, 'process') as
    | Partial<Pick<NodeJS.Process, 'kill'>>
    | undefined
  try {
    // The signal 0 checks that the process exists, and sends nothing.
    process?.kill?.(Number(pid), 0)
    return false
  } catch (error) {
    return (error as { code?: unknown }).code === 'ESRCH'
  }
}

declare namespace ended {
  type Options = {
    /** The machine of this process, from {@link owner}. Absent, no process ID can be checked. */
    machine: string | undefined
  }
}

/**
 * Removes the stale lock whose token is `options.token`, or the lock of an ended process. The rename
 * moves one file in one step, so of two processes that found the lock stale, only one moves it. A
 * lock that another process created since holds another token, so it goes back in place.
 */
async function takeOver(lock: string, options: takeOver.Options) {
  const { Fs } = node()
  const moved = `${lock}.${crypto.randomUUID()}`
  const renamed = await Fs.rename(lock, moved).then(
    () => true,
    () => false,
  )
  if (!renamed) return
  if (
    (await Fs.readFile(moved, 'utf8').catch(() => undefined)) !== options.token
  )
    // A link fails when a third process holds the lock already. Its owner's check then fails.
    await Fs.link(moved, lock).catch(() => undefined)
  await Fs.rm(moved, { force: true })
}

declare namespace takeOver {
  type Options = {
    /** The token that the lock held when the process found it stale, or its owner ended. */
    token: string
  }
}

/**
 * Removes each temporary file of `target` older than {@link staleLock}, which a write that ended
 * before its rename left, such as at a crash. Each holds the tokens and private keys of the file. The
 * caller holds the lock, so a newer file belongs to a process that lost its lock, and stays. A process
 * that paused past the stale lock runs its write again once its file is gone. A file that the sweep
 * cannot remove stays, and fails no write.
 */
async function sweep(target: string) {
  const { Fs, Path } = node()
  const folder = Path.dirname(target)
  const names = await Fs.readdir(folder).catch(() => [])
  const prefix = `${Path.basename(target)}.`
  await Promise.all(
    names
      .filter(
        (name) =>
          name.startsWith(prefix) &&
          temporaryName.test(name.slice(prefix.length)),
      )
      .map(async (name) => {
        // The name joins the folder as a string, which keeps a `..` after a symlink of the path.
        const file = `${folder}${Path.sep}${name}`
        const stat = await Fs.stat(file).catch(() => undefined)
        if (stat && Date.now() - stat.mtimeMs > staleLock)
          // A file that stays, such as one that another program holds open, fails no write.
          await Fs.rm(file, { force: true }).catch(() => undefined)
      }),
  )
}

/** The suffix of a temporary file of `Store.file` after the file's name: a UUID and `.tmp`. */
const temporaryName =
  /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.tmp$/

/**
 * Milliseconds that a hold of `lock` renews its lock file, as the lease of `Store.redis`. A hold
 * that runs longer loses the lock `staleLock` later, so a stalled refresh blocks no process forever.
 */
const lease = 30_000

/** The age in milliseconds after which a lock of `Store.file` is stale. A write holds it for less. */
const staleLock = 10_000
