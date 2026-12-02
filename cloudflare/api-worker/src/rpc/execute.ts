import { createCtx, runCommitChecks, type Caller, type Clock, type Ctx } from '../core/context'
import { ApiError, SqlState, fromSqliteError } from '../core/errors'
import { Args } from '../core/values'
import type { Db } from '../db/types'
import type { RpcModule } from './registry'
import { originalSignatures } from './signatures'

export interface RpcRuntime {
  db: Db
  clock: Clock
  registry: RpcModule
  /** Test-only overrides for determinism. */
  now?: string
  newId?: () => string
  randomBytes?: (length: number) => Uint8Array
  /** See `Ctx.hashKey`. */
  hashKey?: string | null
}

const RPC_NAME = /^[a-z][a-z0-9_]{0,62}$/

/**
 * Executes one RPC exactly as PostgREST executed a Postgres function:
 * resolve the function, check the caller's role against its grants, run it in
 * a transaction that rolls back completely when it throws.
 */
export function executeRpc(runtime: RpcRuntime, caller: Caller, name: string, rawArgs: unknown): unknown {
  const definition = RPC_NAME.test(name) && Object.prototype.hasOwnProperty.call(runtime.registry, name) ? runtime.registry[name] : undefined
  if (!definition) {
    throw new ApiError('PGRST202', `Could not find the function public.${name} in the schema cache`)
  }
  if (!definition.roles.includes(caller.role)) {
    throw new ApiError(SqlState.forbidden, `permission denied for function ${name}`)
  }
  const args = new Args(name, rawArgs)
  // PostgREST resolved the function from the set of parameter names before running anything.
  assertSignature(name, args.names())
  return inTransaction(runtime, caller, (ctx) => {
    const result = definition.handler(ctx, args)
    args.assertNoUnknown()
    return result === undefined ? null : result
  })
}

/**
 * Rejects a call whose parameter names match no overload of the original
 * function: every name must be declared, and every parameter without a
 * default must be present. Functions that exist only in the port are checked
 * by `Args` as their parameters are read.
 */
function assertSignature(name: string, provided: readonly string[]): void {
  const overloads = originalSignatures[name]
  if (!overloads) return
  const matches = overloads.some((signature) =>
    provided.every((key) => signature.required.includes(key) || signature.optional.includes(key))
    && signature.required.every((key) => provided.includes(key)))
  if (!matches) {
    throw new ApiError('PGRST202', `Could not find the function public.${name}(${[...provided].sort().join(', ')}) in the schema cache`)
  }
}

/**
 * Runs server-internal work (auth, cron, Worker routes) with the same
 * transaction and error semantics as an RPC.
 */
export function inTransaction<T>(runtime: Omit<RpcRuntime, 'registry'>, caller: Caller, work: (ctx: Ctx) => T): T {
  const ctx = createCtx({
    db: runtime.db,
    caller,
    clock: runtime.clock,
    now: runtime.now,
    newId: runtime.newId,
    randomBytes: runtime.randomBytes,
    hashKey: runtime.hashKey,
  })
  try {
    return runtime.db.transaction(() => {
      const result = work(ctx)
      // An async handler would let the transaction commit before its work finished.
      if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
        throw new Error('Database work must be synchronous; a handler returned a promise.')
      }
      runCommitChecks(ctx)
      return result
    })
  } catch (error) {
    if (error instanceof ApiError) throw error
    const translated = fromSqliteError(error)
    if (translated) throw translated
    throw error
  }
}
