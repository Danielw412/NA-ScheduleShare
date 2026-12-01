// Exports the synthetic school (fixture.ts) into a new temporary directory and
// prints {"dir": ...}. The workerd rehearsal runs this in its own Node process,
// so the in-process Postgres (PGlite) and workerd never share one test worker.
// Usage: node --experimental-transform-types --disable-warning=ExperimentalWarning export-synthetic.mjs
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      const relative = specifier.startsWith('./') || specifier.startsWith('../')
      if (!relative || /\.[cm]?[jt]s$/.test(specifier)) throw error
      for (const candidate of [`${specifier}.ts`, `${specifier}/index.ts`]) {
        try {
          return nextResolve(candidate, context)
        } catch {
          // try the next form
        }
      }
      throw error
    }
  },
})

const { exportSynthetic, IDS, SAMPLE_PICTURES } = await import('./fixture.ts')
// The source's Storage snapshot holds the rehearsal's pictures, so the bundle's inventory can list them.
const bundle = await exportSynthetic({ pictures: Object.entries(SAMPLE_PICTURES).map(([key, bytes]) => ({ userId: IDS[key], bytes })) })
process.stdout.write(`${JSON.stringify({ dir: bundle.dir })}\n`)
