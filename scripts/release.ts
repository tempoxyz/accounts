/**
 * Resolves the next `accounts` release for the Main workflow, from the squash commit titles on
 * `main` since the last release.
 *
 * - Each version is `<breaking>.<minor>.<time>`, such as `1.2.20261118194700`: `<time>` is the
 *   commit's UTC time, so a rerun of a commit resolves the same version. If `latest` holds the same
 *   or a later time in the same `<breaking>.<minor>`, `<time>` is one more than its time. No version
 *   is a prerelease, so a caret range resolves each later release.
 * - A `feat` title, or a title marked breaking, such as `feat!: …` or one whose commit says
 *   `BREAKING CHANGE:`, raises `<minor>`. No title raises `<breaking>`. A `dogfood: ` prefix is read
 *   past, so `dogfood: feat!: …` is breaking too.
 * - The first release of this scheme is `1.0.<time>`, after the `0.x` releases of
 *   `tempoxyz/accounts` and the `<breaking>.<time>.<n>` versions before it, such as
 *   `2.20261120231248.0`.
 * - `ci` and `test` commits change nothing that the package ships, so they release nothing alone. A
 *   later release's notes leave them out. A manual run of Main releases them anyway.
 * - Each release counts its commits from the `gitHead` that npm records for the last version. A rerun
 *   of a commit that npm already has resumes its release rather than publishing again.
 * - The notes list each `feat`, `fix`, `perf`, and breaking commit under its section, as the
 *   changesets releases did. Each entry is the pull request's past-tense description, which the
 *   squash commit's body holds, up to its first heading or bold line.
 * - It runs before the dependencies install, and reads only Node.js, git, gh, and npm.
 *
 * `node scripts/release.ts resolve` writes the version to `GITHUB_OUTPUT` and the notes to
 * `.tmp/release/notes.md`, or writes no version when the commit does not release.
 *
 * `node scripts/release.ts verify <pack>` fails unless the pack holds `accounts@$VERSION` with no
 * `publishConfig`, so Publish passes to npm only the configuration of its own job.
 *
 * @module
 */
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs'
import * as Module from 'node:module'

/** A commit since the last release. */
type Commit = { message: string; sha: string }

const title = /^(?:dogfood: )?(?<type>[a-z]+)(?:\([^)]*\))?(?<breaking>!)?: /

/**
 * A release version, such as `1.2.20261118194700`, the earlier `2.20261118194700.0`, or the
 * `0.x` `0.21.1`. The `1.0.0-alpha.…` versions don't match.
 */
const release = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9a-z]+)?$/

/** A version of this scheme, such as `1.2.20261118194700`. */
const channel = /^[1-9]\d*\.\d{1,13}\.\d{14}$/

/**
 * A version of the scheme before, `<breaking>.<time>.<n>`, such as `2.20261118194700.0`, or one
 * that it published under `alpha`, such as `1.20261118194700.0-86519034c`.
 */
const legacy = /^[1-9]\d*\.\d{14}\.\d+(?:-[0-9a-z]+)?$/

/**
 * Returns the version after `latest` that `commits` release, from the commit made at `time`, or
 * `undefined` when they release nothing. Without `base`, no commit raises `<breaking>` or `<minor>`.
 */
function next(
  latest: string,
  commits: readonly Commit[],
  time: Date,
  options: { base?: string | undefined; force?: boolean | undefined } = {},
): string | undefined {
  const { base, force = false } = options
  const match = release.exec(latest)
  if (!match || latest.startsWith('0.0.0'))
    throw new Error(`npm's latest version ${latest} is not a release version.`)
  const releasing = commits.filter((commit) => {
    const type = title.exec(subject(commit))?.groups?.type
    return type !== 'ci' && type !== 'test'
  })
  if (releasing.length === 0 && !force) return undefined

  // Without the commit of `latest`, such as the `1.x` releases from `tempoxyz/accounts2`'s private
  // history, the commits since it are unknown, so `<breaking>` and `<minor>` stay.
  const known = base ? commits : []
  const at = Number(timestamp(time))
  // The `0.x` and `<breaking>.<time>.<n>` releases came before this scheme, so its first release is
  // `1.0` whatever its commits.
  if (!channel.test(latest)) return `1.0.${at}`

  const major = Number(match[1])
  const minor = Number(match[2])
  // A breaking commit raises `<minor>` like a `feat`, so no title raises `<breaking>`.
  if (
    known.some(
      (commit) =>
        breaking(commit) ||
        title.exec(subject(commit))?.groups?.type === 'feat',
    )
  )
    return `${major}.${minor + 1}.${at}`
  // npm refuses a version twice, and a later version must sort above `latest`, so a release in the
  // same second as `latest` raises its time by one.
  return `${major}.${minor}.${Math.max(at, Number(match[3]) + 1)}`
}

/** Returns `time` in UTC as `YYYYMMDDHHMMSS`. */
function timestamp(time: Date): string {
  return time.toISOString().replace(/\D/g, '').slice(0, 14)
}

/**
 * Returns the release notes for `commits`, as the changesets releases read: one entry per `feat`,
 * `fix`, `perf`, or breaking commit under a heading per section, newest first. GitHub links each
 * `(#123)` to its pull request.
 */
function notes(commits: readonly Commit[]): string {
  const blocks = sections.flatMap((heading) => {
    const items = commits
      .filter((commit) => section(commit) === heading)
      .map((commit) => {
        // An entry can span lines, such as a code block, which stays inside its bullet.
        const [first, ...rest] = entry(commit).split('\n')
        return [
          `- ${first} (${reference(commit)})`,
          ...rest.map((line) => (line ? `  ${line}` : '')),
        ].join('\n')
      })
    return items.length === 0 ? [] : [`### ${heading}\n\n${items.join('\n')}`]
  })
  // A release of only other commits, such as `chore` or a forced `ci`, lists their titles, so its
  // notes are never empty.
  if (blocks.length === 0)
    return `${commits.map((commit) => `- ${subject(commit)} (${commit.sha.slice(0, 7)})`).join('\n')}\n`
  return `${blocks.join('\n\n')}\n`
}

/** Returns the pull request of `commit`, such as `#123`, or else its short SHA. */
function reference(commit: Commit): string {
  const pr = /\(#(\d+)\)$/.exec(subject(commit))?.[1]
  return pr ? `#${pr}` : commit.sha.slice(0, 7)
}

/**
 * Returns the entry of `commit`: its pull request's description, which the squash commit's body
 * holds, up to its first heading or bold line and without its trailers, such as `Co-authored-by:`. Without a
 * description, it is the title without its type and pull request number. The first paragraph is one
 * line, so the notes put the reference at the end of that paragraph.
 */
function entry(commit: Commit): string {
  const paragraphs = commit.message
    .trimEnd()
    .split(/\n[ \t]*\n/)
    .slice(1)
  // Git reads the last paragraph as trailers when each of its lines is `Token: value`.
  const trailers =
    paragraphs.length > 0 &&
    paragraphs
      .at(-1)!
      .split('\n')
      .every((line) => /^(?:BREAKING CHANGE|[A-Za-z][\w-]*): /.test(line))
  const kept = trailers ? paragraphs.slice(0, -1) : paragraphs
  // A squash of several authors puts a `---------` line before their trailers.
  if (trailers && /^-{3,}$/.test(kept.at(-1)?.trim() ?? '')) kept.pop()
  // Headed sections, such as `## How to test` or a bold `**How to test**` line, are for reviewers.
  const description = kept
    .join('\n\n')
    .split(/^(?:#{1,6} |\*\*[^*\n]+\*\*[ \t]*$)/m, 1)[0]!
    .trim()
  if (description) {
    const [first, ...rest] = description.split(/\n[ \t]*\n/)
    return [first!.replace(/\s*\n\s*/g, ' '), ...rest].join('\n\n')
  }
  const text = subject(commit)
    .replace(title, '')
    .replace(/ \(#\d+\)$/, '')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function subject(commit: Commit): string {
  return commit.message.split('\n', 1)[0]!.trim()
}

function breaking(commit: Commit): boolean {
  return (
    title.exec(subject(commit))?.groups?.breaking === '!' ||
    /^BREAKING[ -]CHANGE: /m.test(commit.message)
  )
}

/** The sections of the release notes, in the order that they appear. */
const sections = [
  'Breaking changes',
  'Features',
  'Fixes',
  'Performance',
] as const

/** Returns the section that lists `commit`, or `undefined` for a commit that the notes leave out, such as `chore` or `docs`. */
function section(commit: Commit): (typeof sections)[number] | undefined {
  if (breaking(commit)) return 'Breaking changes'
  const type = title.exec(subject(commit))?.groups?.type
  if (type === 'feat') return 'Features'
  if (type === 'fix') return 'Fixes'
  if (type === 'perf') return 'Performance'
  return undefined
}

function run(command: string, args: string[], cwd?: string): string {
  return ChildProcess.execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
  }).trim()
}

/**
 * Returns the release that npm took just before `latest`, from npm's `time` map of each version to
 * when it was published, among the versions of this scheme and the one before. Publish order decides, not the version, so a release from the same commit
 * second as `latest` counts as before it.
 */
export function previous(
  times: Readonly<Record<string, string>>,
  options: { latest: string },
): string | undefined {
  const { latest } = options
  const at = (version: string) => Date.parse(times[version]!)
  return Object.keys(times)
    .filter(
      (version) =>
        (channel.test(version) || legacy.test(version)) &&
        version !== latest &&
        at(version) < at(latest),
    )
    .sort((a, b) => at(a) - at(b))
    .at(-1)
}

/** Options for {@link resolve}. */
export type ResolveOptions = {
  /** The commit that npm's `latest` was published from, when known. */
  base?: string | undefined
  /** The repository's working directory. */
  cwd?: string | undefined
  /** Whether to release commits that change only CI or tests, as a manual run of Main does. */
  force?: boolean | undefined
  /** npm's `latest` version. */
  latest: string
  /** The commit of `main` to release. */
  sha: string
}

/**
 * Returns the version and release notes that `sha` publishes after `latest`, from the repository's
 * first-parent commits since `base`, or `undefined` when they change only CI or tests and `force` is
 * not set.
 */
export function resolve(
  options: ResolveOptions,
): { notes: string; version: string } | undefined {
  const { base, cwd, force, latest, sha } = options
  const commits = log(base, sha, cwd)
  const time = new Date(run('git', ['log', '-1', '--format=%cI', sha], cwd))
  const version = next(latest, commits, time, { base, force })
  if (!version) return undefined
  return { notes: notes(commits), version }
}

/** Options for {@link verify}. */
export type VerifyOptions = {
  /** The path of the pack, a gzipped tarball that `pnpm pack` wrote. */
  pack: string
  /** The version that the pack must hold. */
  version: string
}

/**
 * Checks the manifest of `pack` before npm publishes it. A `publishConfig` can set any npm
 * configuration for the publish, such as its proxy or registry, so the pack must hold none.
 *
 * It reads the manifest through the pacote of the npm on `PATH`, as `npm publish` does. pacote
 * removes the first directory of each entry, and a later entry of a path replaces an earlier one.
 *
 * @throws {Error} If the manifest is not `accounts@<version>`, or holds a `publishConfig`.
 */
export async function verify(options: VerifyOptions): Promise<void> {
  const { pack, version } = options
  const pacote = Module.createRequire(
    `${run('npm', ['root', '--global'])}/npm/`,
  )('pacote') as {
    manifest: (
      spec: string,
      options: { fullMetadata: boolean; fullReadJson: boolean },
    ) => Promise<{ name: string; publishConfig?: unknown; version: string }>
  }

  // The options are those of `npm publish`.
  const manifest = await pacote.manifest(pack, {
    fullMetadata: true,
    fullReadJson: true,
  })

  const id = `${manifest.name}@${manifest.version}`
  if (id !== `accounts@${version}`)
    throw new Error(`The pack holds ${id}, not accounts@${version}.`)
  if (Object.hasOwn(manifest, 'publishConfig'))
    throw new Error(
      'The pack holds a publishConfig, which npm reads as its configuration. Remove publishConfig from package.json.',
    )
}

function main() {
  const sha = process.env.GITHUB_SHA!
  const output = (line: string) =>
    Fs.appendFileSync(process.env.GITHUB_OUTPUT!, `${line}\n`)
  const summary = (line: string) =>
    Fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY!, `${line}\n`)

  // Only the tip of main releases, since the `latest` dist-tag follows each release: an older commit, such as
  // a rerun, would publish its code over a newer one. A newer release includes it.
  const tip = run('gh', [
    'api',
    `repos/${process.env.GITHUB_REPOSITORY}/commits/main`,
    '--jq',
    '.sha',
  ])
  if (tip !== sha)
    return summary(`Skipped \`${sha}\`, since main moved to \`${tip}\`.`)

  // Releases go under the `latest` dist-tag.
  const latest = run('npm', ['view', 'accounts', 'dist-tags.latest'])

  // A rerun after npm took this commit's version resumes that release: the GitHub release runs again,
  // and Publish skips the version that npm already has.
  if (head(latest) === sha) {
    const times = JSON.parse(
      run('npm', ['view', 'accounts', 'time', '--json']),
    ) as Record<string, string>
    const before = previous(times, { latest })
    write(latest, notes(log(before && head(before), sha)))
    return summary(
      `Resuming \`accounts@${latest}\`, which npm already has from this commit.`,
    )
  }

  const force = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch'
  const resolved = resolve({ base: head(latest), force, latest, sha })
  if (!resolved)
    return summary(
      `No release: the commits since \`${latest}\` change only CI or tests.`,
    )
  write(resolved.version, resolved.notes)
  summary(`Releasing \`accounts@${resolved.version}\` after \`${latest}\`.`)

  function write(version: string, notes: string) {
    Fs.mkdirSync('.tmp/release', { recursive: true })
    Fs.writeFileSync('.tmp/release/notes.md', notes)
    output(`version=${version}`)
  }
}

/**
 * Returns the commit that `version` was published from: the `gitHead` that Publish writes into the
 * manifest, or else the release's tag, which versions before that have.
 */
function head(version: string): string | undefined {
  const published = run('npm', ['view', `accounts@${version}`, 'gitHead'])
  // A version published from another repository's history, such as the `0.x` releases of
  // `tempoxyz/accounts`, records a commit that this clone lacks.
  if (/^[0-9a-f]{40}$/.test(published) && known(published)) return published
  const tag = ChildProcess.spawnSync(
    'git',
    [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/tags/accounts@${version}^{commit}`,
    ],
    { encoding: 'utf8' },
  )
  return tag.status === 0 ? tag.stdout.trim() : undefined
}

/** Returns whether this clone has the commit `sha`. */
function known(sha: string): boolean {
  return (
    ChildProcess.spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`])
      .status === 0
  )
}

/** Returns the first-parent commits after `base` up to `sha`, or only `sha` without a base. */
function log(base: string | undefined, sha: string, cwd?: string): Commit[] {
  const range = base ? [`${base}..${sha}`] : ['-1', sha]
  // Each message is read on its own, since a commit body can hold any separator.
  return run('git', ['rev-list', '--first-parent', ...range], cwd)
    .split('\n')
    .filter(Boolean)
    .map((hash) => ({
      message: run('git', ['log', '-1', '--format=%B', hash], cwd),
      sha: hash,
    }))
}

if (import.meta.main) {
  if (process.argv[2] === 'resolve') main()
  else if (process.argv[2] === 'verify' && process.argv[3])
    await verify({ pack: process.argv[3], version: process.env.VERSION! })
  else
    throw new Error(
      'Usage: node scripts/release.ts resolve | node scripts/release.ts verify <pack>',
    )
}
