/**
 * The Metro configuration of the mobile example. Metro 0.84 finds `metro.config.mts`, and Node
 * runs it as a TypeScript ES module, so the example needs no `metro.config.js`. Expo's `exports`
 * add `.js` to each subpath, so the import names `expo/metro-config` without an extension.
 * @module
 */
import { getDefaultConfig } from 'expo/metro-config'

const config = getDefaultConfig(import.meta.dirname)

/** Metro's resolver, which the configuration replaces for ox and Viem. */
type Resolver = NonNullable<typeof config.resolver.resolveRequest>

// ox ships each entry's TypeScript source beside a folder whose `package.json` points at the build.
// Metro reads that folder as the package, skips ox's `exports`, and picks the source, whose imports fail.
// The folders of Viem's entries, such as `viem/tempo`, name only the CommonJS build to Metro, while
// an import of `viem` picks the ES modules. So each import of either package resolves to the CommonJS
// build. The app then bundles one build of each, and matches an action's error with `instanceof`.
const resolveRequest: Resolver = (context, name, platform) =>
  context.resolveRequest(
    /^(ox|viem)(\/|$)/.test(name)
      ? {
          ...context,
          isESMImport: false,
          sourceExts: context.sourceExts.filter((ext) => ext !== 'ts'),
        }
      : context,
    name,
    platform,
  )

export default { ...config, resolver: { ...config.resolver, resolveRequest } }
