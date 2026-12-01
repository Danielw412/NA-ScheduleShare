// Runs tools/migrate/cli.ts on Node 22.18+ / 24 without a build step: Node strips the
// TypeScript types itself, and this hook resolves the extensionless relative imports
// the Worker source uses (`./bundle` -> `./bundle.ts`).
// Usage: pnpm migrate <command> ...   (see cli.ts)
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

const { main } = await import('./cli.ts')
process.exitCode = await main(process.argv.slice(2), process.env)
