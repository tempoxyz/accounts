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
  // other isolates never read and an eviction drops. A file there would lose each session. workerd
  // defines `WebSocketPair` under each flag, and `navigator` only under `global_navigator`.
  if (
    typeof Reflect.get(globalThis, 'WebSocketPair') === 'function' ||
    (Reflect.get(globalThis, 'navigator') as Navigator | undefined)
      ?.userAgent === 'Cloudflare-Workers'
  )
    return undefined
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
 * as `Store.file` reads and writes it. The working directory or the home directory goes in front
 * of the path, which keeps its `..` and its separators, so the OS follows a symlink before a `..`
 * as for the path itself. Throws when the home directory cannot be read, such as for a user without
 * a passwd entry and without `HOME`.
 */
export function absolute(path: string, node: Pick<Modules, 'Os' | 'Path'>) {
  const { Os, Path } = node
  const full = path.startsWith('~/')
    ? `${Os.homedir()}${Path.sep}${path.slice(2)}`
    : path
  if (Path.isAbsolute(full)) return full
  // A Windows path with a drive and no separator, such as `C:store.json`, names a file of the
  // working directory of its drive, which only `Path.resolve` reads.
  if (Path.parse(full).root) return Path.resolve(full)
  return `${process.cwd()}${Path.sep}${full}`
}

/**
 * Returns the key of `path` in the registry that connects the stores of one file: its absolute
 * form without repeated separators and `.` segments. It keeps each `..`, which names another
 * file after a symlink, as for the file itself.
 */
export function resolve(path: string, node: Pick<Modules, 'Os' | 'Path'>) {
  const { Path } = node
  const full = absolute(path, node)
  const { root } = Path.parse(full)
  // Windows reads `/` as a separator too.
  const separator = Path.sep === '\\' ? /[\\/]+/ : /\/+/
  const segments = full
    .slice(root.length)
    .split(separator)
    .filter((segment) => segment !== '' && segment !== '.')
  // A root also keys by `Path.sep`, so `C:/` and `C:\` key one file, as do the spellings of a
  // UNC root.
  const base = Path.sep === '\\' ? root.replaceAll('/', '\\') : root
  return `${base}${segments.join(Path.sep)}`
}
