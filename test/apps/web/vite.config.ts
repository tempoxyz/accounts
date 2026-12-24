/**
 * Serves and builds the web test app with React. The server answers every path with the app's entry,
 * and sends `Cross-Origin-Opener-Policy: same-origin` with the pages that a spec needs it on. The
 * build reads the component of the guide page from the guide's own source.
 * @module
 */
import react from '@vitejs/plugin-react'
import * as Fs from 'node:fs'
import * as Path from 'node:path'
import { defineConfig, type Plugin } from 'vite'

/** The paths whose pages sever a popup's handle to them. */
const isolated = ['/isolated/', '/severed/']

/** Sends `Cross-Origin-Opener-Policy: same-origin` with each page of `isolated`. */
const crossOriginOpenerPolicy: Plugin = {
  configurePreviewServer(server) {
    server.middlewares.use((request, response, next) => {
      const { pathname } = new URL(request.url ?? '/', 'http://localhost')
      if (isolated.includes(pathname))
        response.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
      next()
    })
  },
  name: 'cross-origin-opener-policy',
}

/**
 * Serves `virtual:guide/Authorize.tsx`: the `Authorize` component of the first-party use case of the
 * "Authorize access keys" guide. Its `tempo.config.js` is the guide page's instance.
 */
const guide: Plugin = {
  enforce: 'pre',
  load(id) {
    if (id !== guideComponent) return undefined
    const page = Path.join(
      import.meta.dirname,
      '../../../site/src/pages/docs/guides/access-keys/authorize-access-keys.mdx',
    )
    this.addWatchFile(page)
    const [, section] = Fs.readFileSync(page, 'utf8').split(
      '\n### Authorize with no page in a first-party app\n',
    )
    const component = section?.match(
      /```tsx \[Authorize\.tsx\]\n([\s\S]*?)\n```/,
    )?.[1]
    if (!component)
      throw new Error(
        `${page} holds no \`Authorize.tsx\` for a first-party app. Name its heading and its file here.`,
      )
    return component
  },
  name: 'guide',
  resolveId(id, importer) {
    if (id === 'virtual:guide/Authorize.tsx') return guideComponent
    if (importer === guideComponent && id === './tempo.config.js')
      return Path.join(import.meta.dirname, 'pages/Guide.config.ts')
    return undefined
  },
}

/** The path of the guide's component, beside the guide page, so its imports resolve from there. */
const guideComponent = Path.join(import.meta.dirname, 'pages/Authorize.tsx')

export default defineConfig({
  plugins: [crossOriginOpenerPolicy, guide, react()],
})
