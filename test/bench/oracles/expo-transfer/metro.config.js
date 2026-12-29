/**
 * The Metro config of the Expo oracle. A `.js` file, as the docs show: an app of npm fails to load
 * the TypeScript form.
 * @module
 */
const { getDefaultConfig } = require('expo/metro-config')

const config = getDefaultConfig(__dirname)

// ox ships each entry's TypeScript source, which Metro picks over its build. Each import of ox or Viem
// resolves to the CommonJS build, so the app bundles one build of each.
config.resolver.resolveRequest = (context, name, platform) =>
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

module.exports = config
