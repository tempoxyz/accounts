/**
 * Node's built-in modules of a file store, read with no import. The module imports nothing, so a
 * browser bundle holds no `node:` module.
 * @module
 */

/** The part of Node's `process` that the module reads, which Bun and Deno provide too. */
type Process = Partial<Pick<NodeJS.Process, 'env' | 'getBuiltinModule'>>

/**
 * Returns the value of the environment variable `name`, or `undefined` for an absent or empty one,
 * and in a runtime without Node's `process`, such as a browser.
 */
export function env(name: string) {
  const process = Reflect.get(globalThis, 'process') as Process | undefined
  return process?.env?.[name] || undefined
}

/**
 * Returns the path of the file that every CLI of the user shares: `id/store.json` in the folder that
 * the `TEMPO_HOME` environment variable names, or else in `~/.tempo`. Tempo's own CLIs resolve
 * their folder the same way, so one variable moves each file of theirs.
 */
export function file(node: Pick<Modules, 'Os' | 'Path'>) {
  const { Os, Path } = node
  return Path.join(
    env('TEMPO_HOME') ?? Path.join(Os.homedir(), '.tempo'),
    'id',
    'store.json',
  )
}

/** The Node modules that `Store.file` uses. */
type Modules = NonNullable<ReturnType<typeof modules>>

/**
 * Returns the Node modules that `Store.file` uses, or `undefined` in a runtime without them, such
 * as a browser or React Native, and in a Cloudflare Worker. `getBuiltinModule` loads them at first
 * use with no import, so a bundler never resolves a `node:` module, and a browser bundle builds
 * without them.
 */
export function modules() {
  const process = Reflect.get(globalThis, 'process') as Process | undefined
  if (typeof process?.getBuiltinModule !== 'function') return undefined
  // With `nodejs_compat`, a Worker's `node:fs` keeps its files in the memory of one isolate, which
  // other isolates never read and an eviction drops. A file there would lose each session.
  if (worker()) return undefined
  const loaded = {
    Fs: process.getBuiltinModule('node:fs/promises'),
    Os: process.getBuiltinModule('node:os'),
    Path: process.getBuiltinModule('node:path'),
  }
  // A partial Node layer can hold the loader, which returns no module that it lacks.
  if (!loaded.Fs || !loaded.Os || !loaded.Path) return undefined
  return loaded
}

/**
 * Returns the absolute form of `path`, with the user's home directory in place of a leading `~/`,
 * as `Store.file` reads and writes it. The working directory goes in front of another path, which
 * keeps its `..` and its separators, so the OS follows a symlink before a `..` as for the path
 * itself. A `~/` path joins the home directory and folds its `..` there, as it always has, so an
 * existing file keeps its path. Throws when the home directory cannot be read, such as for a user
 * without a passwd entry and without `HOME`, and for a relative path under a working directory whose
 * name is not UTF-8, since its decoded name may name another folder.
 */
export function absolute(path: string, node: Pick<Modules, 'Os' | 'Path'>) {
  const { Os, Path } = node
  const full = path.startsWith('~/')
    ? Path.join(Os.homedir(), path.slice(2))
    : path
  if (Path.isAbsolute(full)) return full
  // A Windows path with a drive and no separator, such as `C:store.json`, names a file of the
  // working directory of its drive, which only `Path.resolve` reads.
  if (Path.parse(full).root) return Path.resolve(full)
  const cwd = process.cwd()
  // A working directory whose name is not UTF-8 decodes with U+FFFD, which may name another
  // folder. A relative path there would follow each later change of the working directory.
  if (cwd.includes('\uFFFD') && !same(cwd, '.'))
    throw new WorkingDirectoryError({ path: full })
  return `${cwd}${Path.sep}${full}`
}

/**
 * Returns whether the runtime is a Cloudflare Worker, whose Node modules describe no machine. workerd
 * defines `WebSocketPair` under each flag, and `navigator` only under `global_navigator`.
 */
export function worker() {
  return (
    typeof Reflect.get(globalThis, 'WebSocketPair') === 'function' ||
    (Reflect.get(globalThis, 'navigator') as Navigator | undefined)
      ?.userAgent === 'Cloudflare-Workers'
  )
}

/** Thrown for a relative path under a working directory whose name is not UTF-8. */
export class WorkingDirectoryError extends Error {
  override readonly name = 'Store.WorkingDirectoryError'

  constructor(options: { path: string }) {
    super(
      `Relative path: ${options.path} needs an absolute path, since the name of the working directory is not UTF-8.`,
    )
  }
}

/** Whether `a` and `b` name one existing file. */
function same(a: string, b: string) {
  const process = Reflect.get(globalThis, 'process') as Process | undefined
  const Fs = process?.getBuiltinModule?.('node:fs')
  if (!Fs) return false
  try {
    const [x, y] = [Fs.statSync(a), Fs.statSync(b)]
    return x.dev === y.dev && x.ino === y.ino
  } catch {
    return false
  }
}

/**
 * Returns the key of `path` in the registry that connects the stores of one file: the file that the
 * OS opens for it, so each spelling of one file keys one file. Windows folds each `..` before it
 * reads a folder, so its key is the normalized path. Elsewhere a `..` follows a symlink, so the key
 * takes each folder of the path in turn, as the real path of the folder when it exists. A folder
 * that a write creates later holds no symlink, so its `..` names its parent, and a symlink after
 * it keys its target before and after the write. The key keeps the file's own name, also of a
 * symlink, since a write renames a new file over it, which replaces the symlink. The key spells
 * each byte of the path as one character, so a folder whose name is not UTF-8 keys its own bytes.
 */
export function resolve(path: string, node: Pick<Modules, 'Os' | 'Path'>) {
  const { Path } = node
  const full = absolute(path, node)
  if (Path.sep === '\\') return Path.resolve(full)
  const process = Reflect.get(globalThis, 'process') as Process | undefined
  // The native `realpath` of the OS follows a symlink before a `..`, which Node's own folds first.
  const realpath = process?.getBuiltinModule?.('node:fs')?.realpathSync.native
  // `Buffer` loads like the other modules, since a runtime may keep the global from this module.
  const Buffer = process?.getBuiltinModule?.('node:buffer')?.Buffer
  if (!realpath || !Buffer) return Path.resolve(full)
  // Each byte as one character, since a UTF-8 decode of a name that is not UTF-8 names another
  // folder. `realpath` reads the bytes back.
  const bytes = (text: string) => Buffer.from(text).toString('latin1')
  const { root } = Path.parse(full)
  const segments = full.slice(root.length).split('/')
  const name = segments.pop()!
  // `folder` is a real path, or one under it that does not exist yet, so a `..` after it names its
  // parent.
  let folder = bytes(root)
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      folder = Path.dirname(folder)
      continue
    }
    const next = Path.join(folder, bytes(segment))
    try {
      folder = realpath(Buffer.from(next, 'latin1'), {
        encoding: 'buffer',
      }).toString('latin1')
    } catch {
      folder = next
    }
  }
  return Path.join(folder, bytes(name))
}
