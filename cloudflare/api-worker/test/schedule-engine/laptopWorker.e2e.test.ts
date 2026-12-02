import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { unstable_startWorker } from 'wrangler'
import { ApiScheduleEngineStore, ScheduleShareApiError } from '../../../../schedule-engine-worker/src/api-store'

/**
 * The laptop worker's store against the real Worker in workerd: the service
 * functions are routed over HTTP behind `X-Service-Key`, and API errors reach
 * the worker with their code and message.
 */

const here = dirname(fileURLToPath(import.meta.url))
const SERVICE_KEY = 'e2e-engine-service-key'

type Worker = Awaited<ReturnType<typeof unstable_startWorker>>
let worker: Worker

beforeAll(async () => {
  worker = await unstable_startWorker({
    config: join(here, '..', '..', 'wrangler.toml'),
    env: 'staging',
    bindings: {
      AUTH_HASH_KEY: { type: 'plain_text', value: 'e2e-hash-key' },
      SERVICE_API_KEY: { type: 'plain_text', value: SERVICE_KEY },
    },
    dev: { persist: false, logLevel: 'error', server: { port: 0 }, inspector: false },
  })
  await worker.ready
}, 120_000)

afterAll(async () => {
  await worker?.dispose()
})

/** Routes the store's requests into the local Worker. */
function storeWith(key: string): ApiScheduleEngineStore {
  return new ApiScheduleEngineStore('http://localhost:8787', key, {
    fetch: async (url, init) => worker.fetch(url.replace('http://localhost:8787', 'http://api.test'), init as Parameters<Worker['fetch']>[1]) as unknown as Response,
  })
}

describe('the laptop worker store over HTTP', () => {
  test('reaches the worker functions with the service key', async () => {
    const store = storeWith(SERVICE_KEY)
    expect(await store.claimNext('e2e-laptop')).toBeNull()
    expect(await store.listJobs()).toEqual([])
    const failure = await store.fail('11111111-1111-4111-8111-111111111111', 'e2e-laptop', 'boom').catch((caught: unknown) => caught)
    expect(failure).toBeInstanceOf(ScheduleShareApiError)
    expect(failure).toMatchObject({ code: '42501', message: 'schedule_engine_job_not_claimed_by_worker', status: 401 })
  })

  test('is refused without the right key', async () => {
    const failure = await storeWith('wrong-key').claimNext('e2e-laptop').catch((caught: unknown) => caught)
    expect(failure).toBeInstanceOf(ScheduleShareApiError)
    expect(failure).toMatchObject({ code: '42501', status: 401 })
  })
})
