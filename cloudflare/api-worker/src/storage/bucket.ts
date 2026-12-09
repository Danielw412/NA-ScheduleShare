import { backend, type AppEnv } from '../env'
import type { ListedObject, R2Decision, R2Refusal, R2Reservation } from './budget'

/**
 * The only way this Worker reaches R2 (`test/storage/bucket.test.ts` fails if
 * any other module touches the `AVATARS` binding).
 *
 * Every get, list and put is first reserved with the database, which refuses
 * it once a free-tier limit would be passed (`./budget.ts`). A refused
 * operation never reaches R2: it throws `StorageLimitError`, which callers
 * handle like any other storage failure, and the public routes turn into a
 * plain "try again later" answer. Deletes are free in R2 and are never refused.
 *
 * Every write is stored in the Standard storage class. Infrequent Access has
 * no free tier, so even a bucket whose default class was changed by mistake
 * cannot make an upload billable.
 */

export class StorageLimitError extends Error {
  constructor(readonly reason: R2Refusal) {
    super(`R2 free-tier limit reached (${reason}).`)
    this.name = 'StorageLimitError'
  }
}

export interface GuardedPutOptions extends Omit<R2PutOptions, 'storageClass'> {
  /** The account uploading a profile picture; its own daily limit applies. */
  uploader?: string
}

export interface GuardedBucket {
  get(key: string, options: R2GetOptions & { onlyIf: R2Conditional | Headers }): Promise<R2ObjectBody | R2Object | null>
  get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null>
  put(key: string, value: ArrayBuffer | ArrayBufferView, options?: GuardedPutOptions): Promise<R2Object | null>
  list(options?: R2ListOptions): Promise<R2Objects>
  delete(keys: string | string[]): Promise<void>
}

/** Where reservations are made: the database in the Worker, a stand-in in tests. */
export interface StorageBudget {
  reserve(request: R2Reservation): Promise<R2Decision>
  forget(keys: string[]): Promise<void>
}

export const STORAGE_CLASS = 'Standard'

async function admit(budget: StorageBudget, request: R2Reservation): Promise<void> {
  const decision = await budget.reserve(request)
  if (!decision.ok) throw new StorageLimitError(decision.reason)
}

export function guardBucket(bucket: R2Bucket, budget: StorageBudget): GuardedBucket {
  async function get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | R2Object | null> {
    await admit(budget, { kind: 'read' })
    return bucket.get(key, options as R2GetOptions & { onlyIf: R2Conditional | Headers })
  }
  return {
    get: get as GuardedBucket['get'],
    async put(key, value, options = {}) {
      const { uploader, ...rest } = options
      await admit(budget, { kind: 'write', key, bytes: value.byteLength, uploader: uploader ?? null })
      return bucket.put(key, value, { ...rest, storageClass: STORAGE_CLASS })
    },
    async list(options) {
      await admit(budget, { kind: 'list' })
      return bucket.list(options)
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys]
      if (list.length === 0) return
      await bucket.delete(list)
      await budget.forget(list)
    },
  }
}

export function databaseBudget(env: AppEnv): StorageBudget {
  return {
    reserve: (request) => backend(env, 'r2Reserve', request),
    forget: (keys) => backend(env, 'r2Forget', keys),
  }
}

/** The profile-picture and share-preview bucket, behind the free-tier guard. */
export function storage(env: AppEnv): GuardedBucket {
  return guardBucket(env.AVATARS, databaseBudget(env))
}

/** Listing pages read per daily reconciliation (1000 objects each). */
export const RECONCILE_MAX_PAGES = 20

/**
 * Daily: corrects the database's record of stored bytes from a listing of
 * the bucket, so drift (a write that failed after its reservation, a delete
 * whose record was lost, an object added outside the Worker) cannot
 * accumulate. Costs one Class A operation per 1000 objects. Also logs the
 * day's use. Never throws.
 */
export async function reconcileStoredObjects(env: AppEnv, bucket: GuardedBucket = storage(env)): Promise<{ pages: number; objects: number }> {
  let pages = 0
  let objects = 0
  try {
    const listedAt = await backend(env, 'r2ReconcileBegin')
    let cursor: string | undefined
    let after: string | null = null
    for (; pages < RECONCILE_MAX_PAGES; pages += 1) {
      const listing = await bucket.list({ cursor, limit: 1000 })
      const page: ListedObject[] = listing.objects.map((object) => ({ key: object.key, size: object.size }))
      const last: string | null = page.at(-1)?.key ?? after
      await backend(env, 'r2ReconcilePage', page, after, listing.truncated ? last : null, listedAt)
      objects += page.length
      if (!listing.truncated) {
        pages += 1
        break
      }
      cursor = listing.cursor
      after = last
    }
  } catch (error) {
    console.error(JSON.stringify({ event: 'r2_reconcile_failed', error_name: error instanceof Error ? error.name : 'UnknownError' }))
  }
  try {
    const usage = await backend(env, 'r2Usage')
    console.log(JSON.stringify({
      event: 'r2_usage', day: usage.day, class_a: usage.classA, class_b: usage.classB, refused: usage.refused,
      stored_bytes: usage.storedBytes, objects: usage.objects,
    }))
  } catch {
    // Reporting only.
  }
  return { pages, objects }
}
