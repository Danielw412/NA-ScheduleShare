import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [{
    // Fonts and the generic share preview are Data modules in the Worker bundle (`[[rules]]` in wrangler.toml); load them the same way on Node.
    name: 'load-data-module-as-array-buffer',
    enforce: 'pre',
    async load(id) {
      const path = id.split('?')[0]
      if (!path.endsWith('.woff2') && !path.endsWith('.png')) return null
      const nodeFs = 'node:fs'
      const { readFileSync } = await import(nodeFs)
      const base64 = readFileSync(path).toString('base64')
      return `const binary = atob(${JSON.stringify(base64)});
const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
export default bytes.buffer;`
    },
  }],
  resolve: {
    alias: {
      // The workerd build imports its WASM as a module; on Node the same renderer loads from disk.
      '@cf-wasm/resvg/workerd': '@cf-wasm/resvg/node',
    },
  },
  test: {
    environment: 'node',
    include: ['cloudflare/api-worker/test/**/*.test.ts'],
    globalSetup: ['cloudflare/api-worker/test/support/globalSetup.ts'],
    testTimeout: 60_000,
  },
})
