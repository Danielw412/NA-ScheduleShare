// Renders the generic "unavailable" share preview that the Worker serves for
// every unknown, revoked or malformed share link, and writes it to
// src/share/unavailable-preview.png (bundled as a Data module).
//
//   node cloudflare/api-worker/scripts/render-unavailable-share-preview.mjs
//
// Uses the Worker's own renderer (src/share/render.ts) through the
// @cf-wasm/resvg Node adapter. Run it again after changing the picture or
// PREVIEW_RENDERER_VERSION; test/share/previews.test.ts fails until you do.
// Needs Node 22.18+ (TypeScript type stripping and module.registerHooks).

import { readFileSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    // The Worker imports the workerd build; Node loads the same WASM renderer from disk.
    if (specifier === '@cf-wasm/resvg/workerd') return nextResolve('@cf-wasm/resvg/node', context)
    // The Worker sources use extensionless relative imports (bundler resolution).
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts') && !/\.[a-z0-9]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    // Fonts are Data modules in the Worker: an ArrayBuffer default export.
    if (url.endsWith('.woff2')) {
      const base64 = readFileSync(fileURLToPath(url)).toString('base64')
      return {
        format: 'module',
        shortCircuit: true,
        source: `const bytes = Uint8Array.from(atob(${JSON.stringify(base64)}), (character) => character.charCodeAt(0)); export default bytes.buffer;`,
      }
    }
    return nextLoad(url, context)
  },
})

const shareDirectory = new URL('../src/share/', import.meta.url)
const { genericShare } = await import(new URL('data.ts', shareDirectory).href)
const { renderPreviewPng } = await import(new URL('render.ts', shareDirectory).href)

const output = fileURLToPath(new URL('unavailable-preview.png', shareDirectory))
const png = await renderPreviewPng(genericShare)
writeFileSync(output, png)
console.log(`Wrote ${png.byteLength} bytes to ${output}`)
