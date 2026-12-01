import type { Ctx, Role } from '../core/context'
import type { Args } from '../core/values'

/**
 * One callable API function. `roles` reproduces the Postgres EXECUTE grants
 * of the original `public.<name>` function: a caller whose role is not listed
 * is rejected before the handler runs.
 */
export interface RpcDefinition {
  roles: readonly Role[]
  /**
   * Runs inside one transaction and must be synchronous (never `async`: a
   * returned promise is rejected, because the transaction would commit before
   * the work finished). Returns the JSON the API responds with: an array of
   * row objects for `returns table`/`setof`, a scalar, an object, or null
   * for `void`.
   */
  handler: (ctx: Ctx, args: Args) => JsonResult
}

/** A JSON-serializable result. Deliberately not `unknown`, so a `Promise` does not type-check. */
export type JsonResult = string | number | boolean | null | undefined | void | JsonResult[] | { [key: string]: unknown } | object

/** A domain module's exported map of RPC name to definition. */
export type RpcModule = Record<string, RpcDefinition>

/** Role sets matching the grant combinations the original functions used. */
export const Roles = {
  anyone: ['anon', 'authenticated', 'service'],
  /** Signed-out visitors only. */
  anon: ['anon'],
  anonOrUser: ['anon', 'authenticated'],
  anonOrService: ['anon', 'service'],
  user: ['authenticated'],
  userOrService: ['authenticated', 'service'],
  service: ['service'],
} as const satisfies Record<string, readonly Role[]>

export function mergeRpcModules(modules: Record<string, RpcModule>): RpcModule {
  const merged: RpcModule = {}
  for (const [moduleName, module] of Object.entries(modules)) {
    for (const [name, definition] of Object.entries(module)) {
      if (merged[name]) throw new Error(`RPC ${name} is registered twice (second registration in ${moduleName}).`)
      merged[name] = definition
    }
  }
  return merged
}
