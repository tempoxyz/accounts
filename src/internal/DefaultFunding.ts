/**
 * The funding plugin of an instance that receives no `funding` plugin. It loads `funding` from its
 * own chunk on the first call of `open` or `preload`, so an app that opens no deposit page loads
 * none of the funding flow at startup.
 * @module
 */
import * as Plugin from '../Plugin.js'
import type { funding } from '../plugins/funding.js'
import * as FundingReturn from './FundingReturn.js'

/** The funding plugin, with its default options. */
export type Funding = ReturnType<typeof funding>

/** The actions of the funding plugin. */
type Actions = ReturnType<NonNullable<Funding['actions']>>

/**
 * Returns the funding plugin, whose module loads on the first call of `open` or `preload`.
 * `complete` runs synchronously from the return URL without loading the plugin module.
 */
export function plugin(): Funding {
  let loading: Promise<Funding> | undefined
  let loaded_plugin: Funding | undefined

  /** Loads the funding plugin once. A failed load lets the next call try again. */
  function load() {
    loading ??= import('../plugins/funding.js')
      .then((module) => (loaded_plugin = module.funding()))
      .catch((error: unknown) => {
        loading = undefined
        throw error
      })
    return loading
  }

  return Plugin.from({
    actions: (context) => {
      let actions: Promise<Actions> | undefined

      /** Returns the actions of the loaded plugin, created once for this instance. */
      function get() {
        actions ??= load()
          .then((loaded) => loaded.actions!(context))
          .catch((error: unknown) => {
            actions = undefined
            throw error
          })
        return actions
      }

      return {
        complete: (parameters?: funding.complete.Parameters) =>
          FundingReturn.complete(context.config, parameters),
        open: async (parameters?: funding.open.Parameters) =>
          (await get()).open(parameters),
        preload: async (parameters?: funding.preload.Parameters) =>
          (await get()).preload(parameters),
      } satisfies Actions
    },
    hooks: {
      afterSignOut(context) {
        if (loaded_plugin) return loaded_plugin.hooks?.afterSignOut?.(context)
        void loading?.then(
          (loaded) => loaded.hooks?.afterSignOut?.(context),
          () => undefined,
        )
      },
      beforeSignOut(context) {
        if (loaded_plugin) return loaded_plugin.hooks?.beforeSignOut?.(context)
        void loading?.then(
          (loaded) => loaded.hooks?.beforeSignOut?.(context),
          () => undefined,
        )
      },
    },
    id: 'funding',
  }) as Funding
}
