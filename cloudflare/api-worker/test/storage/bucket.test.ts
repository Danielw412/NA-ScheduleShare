import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { handleAvatars } from '../../src/routes/avatars'
import { previewBody, r2PreviewStore } from '../../src/share/previews'
import type { R2Decision, R2Reservation } from '../../src/storage/budget'
import { R2_LIMITS } from '../../src/storage/budget'
import { guardBucket, reconcileStoredObjects, storage, StorageLimitError, type StorageBudget } from '../../src/storage/bucket'
import { createFakeBucket, createWorkerHarness } from '../functions/support'

const here = dirname(fileURLToPath(import.meta.url))
const workerRoot = join(here, '..', '..')
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

/** A budget that answers from a script and records what was asked. */
function scriptedBudget(answer: (request: R2Reservation) => R2Decision = () => ({ ok: true })) {
  const reserved: R2Reservation[] = []
  const forgotten: string[][] = []
  const budget: StorageBudget = {
    reserve: async (request) => {
      reserved.push(request)
      return answer(request)
    },
    forget: async (keys) => { forgotten.push(keys) },
  }
  return { budget, reserved, forgotten }
}

/** An R2 stand-in that records the options of each write. */
function recordingBucket() {
  const fake = createFakeBucket()
  const putOptions: (R2PutOptions | undefined)[] = []
  const bucket = new Proxy(fake.bucket, {
    get(target, property, receiver) {
      if (property === 'put') {
        return (key: string, value: ArrayBuffer, options?: R2PutOptions) => {
          putOptions.push(options)
          return target.put(key, value, options)
        }
      }
      return Reflect.get(target, property, receiver)
    },
  })
  return { fake, bucket, putOptions }
}

describe('the guarded bucket', () => {
  test('reserves every get, list and write before it reaches R2', async () => {
    const { fake, bucket } = recordingBucket()
    const { budget, reserved } = scriptedBudget()
    const guarded = guardBucket(bucket, budget)
    await guarded.put('user/pictures/1', new ArrayBuffer(10), { uploader: 'user' })
    await guarded.get('user/pictures/1')
    await guarded.list({ prefix: 'user/' })
    expect(reserved).toEqual([
      { kind: 'write', key: 'user/pictures/1', bytes: 10, uploader: 'user' },
      { kind: 'read' },
      { kind: 'list' },
    ])
    expect(fake.operations).toEqual(['put user/pictures/1', 'get user/pictures/1', 'list user/'])
  })

  test('a refused operation never reaches R2', async () => {
    const { fake, bucket } = recordingBucket()
    const { budget } = scriptedBudget((request) => ({ ok: false, reason: request.kind === 'read' ? 'daily_reads' : 'daily_writes' }))
    const guarded = guardBucket(bucket, budget)
    await expect(guarded.get('a')).rejects.toMatchObject({ name: 'StorageLimitError', reason: 'daily_reads' })
    await expect(guarded.list()).rejects.toBeInstanceOf(StorageLimitError)
    await expect(guarded.put('a', new ArrayBuffer(1))).rejects.toMatchObject({ reason: 'daily_writes' })
    expect(fake.operations).toEqual([])
  })

  test('a reservation that cannot be made (database unreachable) also keeps the operation away from R2', async () => {
    const { fake, bucket } = recordingBucket()
    const guarded = guardBucket(bucket, { reserve: async () => { throw new Error('unreachable') }, forget: async () => undefined })
    await expect(guarded.put('a', new ArrayBuffer(1))).rejects.toThrow('unreachable')
    expect(fake.operations).toEqual([])
  })

  test('stores every write in the Standard class, whatever the caller passes', async () => {
    const { bucket, putOptions } = recordingBucket()
    const guarded = guardBucket(bucket, scriptedBudget().budget)
    // The options type has no storageClass; a cast is the only way to try.
    await guarded.put('a', new ArrayBuffer(1), { storageClass: 'InfrequentAccess' } as unknown as Parameters<typeof guarded.put>[2])
    await guarded.put('b', new ArrayBuffer(1), { httpMetadata: { contentType: 'image/png' } })
    expect(putOptions.map((options) => options?.storageClass)).toEqual(['Standard', 'Standard'])
    expect(putOptions[1]).not.toHaveProperty('uploader')
  })

  test('deletes are free: never reserved or refused, and recorded once R2 confirms them', async () => {
    const { fake, bucket } = recordingBucket()
    const { budget, reserved, forgotten } = scriptedBudget(() => ({ ok: false, reason: 'daily_writes' }))
    const guarded = guardBucket(bucket, budget)
    fake.seed('a')
    await guarded.delete('a')
    await guarded.delete([])
    expect(reserved).toEqual([])
    expect(forgotten).toEqual([['a']])
    fake.failing.add('delete')
    await expect(guarded.delete(['b'])).rejects.toThrow()
    expect(forgotten).toEqual([['a']])
  })

  test('a share preview is still answered when its storage is refused; it is rendered and not stored', async () => {
    const { fake, bucket } = recordingBucket()
    const store = r2PreviewStore(guardBucket(bucket, scriptedBudget(() => ({ ok: false, reason: 'daily_writes' })).budget))
    let renders = 0
    const share = { available: true, owner_name: 'Student', schedule: [] }
    const body = await previewBody(share, { store, render: async () => { renders += 1; return PNG.slice() } })
    expect(body).toEqual(PNG)
    expect(renders).toBe(1)
    expect(fake.operations).toEqual([])
  })
})

describe('the routes at the limits', () => {
  async function upload(env: Parameters<typeof handleAvatars>[1], token: string) {
    const request = new Request('https://api.example/avatars/me', { method: 'PUT', headers: { Authorization: `Bearer ${token}` }, body: PNG.slice() })
    return (await handleAvatars(request, env, new URL(request.url)))!
  }

  test('an account that uploads too many pictures in a day is asked to wait, and nothing is left pending', async () => {
    const harness = createWorkerHarness()
    const student = harness.user('student@example.com')
    for (let index = 0; index < R2_LIMITS.uploadsPerAccountPerDay; index += 1) {
      expect((await upload(harness.env, student.token)).status).toBe(200)
    }
    const refused = await upload(harness.env, student.token)
    expect(refused.status).toBe(429)
    expect(await refused.json()).toMatchObject({ code: 'picture_upload_limit' })
    expect(harness.db.all(`SELECT object_key FROM _picture_writes WHERE state = 'uploading'`)).toEqual([])
    // The other pictures were replaced as usual: one picture stored for this account.
    expect([...harness.bucket.objects.keys()].filter((key) => key.startsWith(student.userId) && harness.bucket.objects.get(key)!.bytes.byteLength > 0)).toHaveLength(1)
    // Someone else is unaffected.
    const other = harness.user('other@example.com')
    expect((await upload(harness.env, other.token)).status).toBe(200)
  })

  test('uploads pause when stored bytes reach the cap, without touching R2', async () => {
    const harness = createWorkerHarness()
    const student = harness.user('student@example.com')
    harness.db.run(`INSERT INTO _r2_objects (key, bytes, recorded_at) VALUES ('filler', ?, '2026-12-01T00:00:00.000Z')`, R2_LIMITS.storedBytes)
    const operations = harness.bucket.operations.length
    const refused = await upload(harness.env, student.token)
    expect(refused.status).toBe(503)
    expect(await refused.json()).toMatchObject({ code: 'storage_limit' })
    expect(harness.bucket.operations.length).toBe(operations)
    expect(harness.db.all(`SELECT object_key FROM _picture_writes WHERE state = 'uploading'`)).toEqual([])
  })

  test('pictures stop loading (the site shows initials) once the day’s reads are used up', async () => {
    const harness = createWorkerHarness()
    const student = harness.user('student@example.com')
    expect((await upload(harness.env, student.token)).status).toBe(200)
    const read = async () => {
      const request = new Request(`https://api.example/avatars/${student.userId}`)
      return (await handleAvatars(request, harness.env, new URL(request.url)))!
    }
    expect((await read()).status).toBe(200)
    harness.db.run(`UPDATE _r2_usage SET class_b = ? WHERE subject = 'bucket'`, R2_LIMITS.classBPerDay)
    const operations = harness.bucket.operations.length
    const refused = await read()
    expect(refused.status).toBe(503)
    expect(refused.headers.get('Cache-Control')).toBe('no-store')
    expect(harness.bucket.operations.length).toBe(operations)
  })

  test('the daily reconciliation records what the bucket really holds, page by page', async () => {
    const harness = createWorkerHarness()
    for (let index = 0; index < 1500; index += 1) harness.bucket.seed(`share-previews/${String(index).padStart(4, '0')}.png`, new Date(), new Uint8Array(10))
    harness.db.run(`INSERT INTO _r2_objects (key, bytes, recorded_at) VALUES ('gone', 999999, '2026-01-01T00:00:00.000Z')`)
    expect(await reconcileStoredObjects(harness.env)).toEqual({ pages: 2, objects: 1500 })
    const ledger = harness.db.get<{ count: number; gone: number }>(`SELECT count(*) AS count, sum(key = 'gone') AS gone FROM _r2_objects`)
    expect(ledger).toEqual({ count: 1500, gone: 0 })
    // Each listing page was reserved like any other Class A operation.
    expect(harness.db.value<number>(`SELECT class_a FROM _r2_usage WHERE subject = 'bucket'`)).toBe(2)
  })

  test('the reconciliation stops quietly when the day’s writes are used up', async () => {
    const harness = createWorkerHarness()
    harness.db.run(`INSERT INTO _r2_usage (day, subject, class_a) VALUES (?, 'bucket', ?)`, new Date().toISOString().slice(0, 10), R2_LIMITS.classAPerDay)
    expect(await reconcileStoredObjects(harness.env)).toEqual({ pages: 0, objects: 0 })
    expect(harness.bucket.operations).toEqual([])
  })

  test('storage(env) is guarded by the database', async () => {
    const harness = createWorkerHarness()
    await storage(harness.env).put('x', new ArrayBuffer(3))
    expect(harness.db.all('SELECT key FROM _r2_objects')).toEqual([{ key: 'x' }])
  })
})

describe('nothing bypasses the guard', () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name)
      return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith('.ts') ? [path] : []
    })
  }

  test('only src/storage/bucket.ts touches the R2 binding', () => {
    const offenders = sourceFiles(join(workerRoot, 'src'))
      .filter((path) => /\bAVATARS\b/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(workerRoot, path).replace(/\\/g, '/'))
    expect(offenders).toEqual(['src/storage/bucket.ts'])
  })

  test('the Worker has no other R2 bucket and nothing chooses a storage class but the guard', () => {
    const config = readFileSync(join(workerRoot, 'wrangler.toml'), 'utf8')
    const bindings = [...config.matchAll(/\[\[(?:env\.\w+\.)?r2_buckets\]\]\s*\nbinding\s*=\s*"(\w+)"/g)].map((match) => match[1])
    expect(bindings).toEqual(['AVATARS', 'AVATARS'])
    expect(config).not.toMatch(/r2_buckets\s*=\s*\[/)
    const classChoices = sourceFiles(join(workerRoot, 'src'))
      .filter((path) => /storageClass|InfrequentAccess/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(workerRoot, path).replace(/\\/g, '/'))
    expect(classChoices).toEqual(['src/storage/bucket.ts'])
  })
})
