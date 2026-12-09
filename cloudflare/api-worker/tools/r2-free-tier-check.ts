/**
 * Checks, from Cloudflare's own records, that the account's R2 use is well
 * inside the free tier and that nothing about the bucket can make it
 * billable. Runs daily in GitHub Actions (.github/workflows/r2-free-tier.yml)
 * and by hand: `pnpm api:r2-check`.
 *
 * This is independent of the Worker's own limit (src/storage/budget.ts): it
 * counts every R2 operation on the account, including ones the Worker never
 * saw (the dashboard, other tools, other buckets), and it fails loudly so a
 * problem is noticed long before a charge.
 *
 * Fails (exit code 1) when, for the whole account:
 *   - Class A or Class B operations over the last 31 days, or storage in
 *     GB-month over the last 30 days, exceed half of the free tier;
 *   - any bucket's default storage class is not Standard (Infrequent Access
 *     has no free tier);
 *   - the ScheduleShare bucket can be read without the Worker (public r2.dev
 *     URL or a custom domain), has a lifecycle rule that moves objects to
 *     Infrequent Access, or is missing.
 *
 * Environment:
 *   CLOUDFLARE_API_TOKEN   read-only token: Account Analytics Read and Workers R2 Storage Read
 *   CLOUDFLARE_ACCOUNT_ID  the account that owns schedule-api.naclubs.net
 *   R2_CHECK_BUCKET        default na-scheduleshare-avatars
 * Prints counts and settings only; never the token.
 */

/** Kept equal to `R2_FREE_TIER` in src/storage/budget.ts (a test checks). */
export const FREE_TIER = { classAPerMonth: 1_000_000, classBPerMonth: 10_000_000, gbMonth: 10 } as const

/** Alert at this share of the free tier: the Worker itself stops at half, so more means usage from elsewhere. */
export const ALERT_SHARE = 0.5

const API = 'https://api.cloudflare.com/client/v4'
const DAY_MS = 24 * 60 * 60 * 1000

/** Operation classes from https://developers.cloudflare.com/r2/pricing/. */
const CLASS_A = new Set([
  'ListBuckets', 'PutBucket', 'ListObjects', 'ListObjectsV2', 'PutObject', 'CopyObject', 'CreateMultipartUpload', 'UploadPart',
  'UploadPartCopy', 'CompleteMultipartUpload', 'ListMultipartUploads', 'ListParts', 'LifecycleStorageTierTransition',
  'PutBucketEncryption', 'PutBucketCors', 'PutBucketLifecycleConfiguration',
])
const CLASS_B = new Set([
  'HeadBucket', 'HeadObject', 'GetObject', 'UsageSummary', 'GetBucketEncryption', 'GetBucketLocation', 'GetBucketCors',
  'GetBucketLifecycleConfiguration',
])
const FREE = new Set(['DeleteObject', 'DeleteObjects', 'DeleteBucket', 'AbortMultipartUpload'])

export type OperationClass = 'A' | 'B' | 'free'

/** An operation Cloudflare reports that is not in the published lists is counted as Class A, the costlier class. */
export function operationClass(actionType: string): OperationClass {
  if (FREE.has(actionType)) return 'free'
  if (CLASS_B.has(actionType)) return 'B'
  if (CLASS_A.has(actionType)) return 'A'
  return 'A'
}

export interface OperationTotal { actionType: string; requests: number }
export interface StorageSample { datetime: string; bucketName: string; payloadSize: number; metadataSize: number }

export interface UsageSummary {
  classA: number
  classB: number
  free: number
  unknownActions: string[]
  /** GB-month over the last 30 days: the average of each day's peak storage, summed over buckets. */
  gbMonth: number
  peakBytes: number
}

export function summarizeUsage(operations: OperationTotal[], storage: StorageSample[], now: Date): UsageSummary {
  const totals = { A: 0, B: 0, free: 0 }
  const unknown = new Set<string>()
  for (const operation of operations) {
    const kind = operationClass(operation.actionType)
    if (kind === 'A' && !CLASS_A.has(operation.actionType)) unknown.add(operation.actionType)
    totals[kind] += operation.requests
  }
  // Each day's peak per bucket, then summed over buckets (at least the true account peak).
  const since = now.getTime() - 30 * DAY_MS
  const peaks = new Map<string, number>()
  for (const sample of storage) {
    if (Date.parse(sample.datetime) < since) continue
    const key = `${sample.datetime.slice(0, 10)}|${sample.bucketName}`
    peaks.set(key, Math.max(peaks.get(key) ?? 0, sample.payloadSize + sample.metadataSize))
  }
  const perDay = new Map<string, number>()
  for (const [key, bytes] of peaks) {
    const day = key.slice(0, 10)
    perDay.set(day, (perDay.get(day) ?? 0) + bytes)
  }
  const dailyPeaks = [...perDay.values()]
  return {
    classA: totals.A,
    classB: totals.B,
    free: totals.free,
    unknownActions: [...unknown].sort(),
    gbMonth: dailyPeaks.reduce((sum, bytes) => sum + bytes, 0) / 30 / 1e9,
    peakBytes: Math.max(0, ...dailyPeaks),
  }
}

export interface BucketSettings {
  name: string
  storageClass: string | null
  /** Public r2.dev access. */
  publicDevUrl: boolean | null
  customDomains: string[] | null
  /** Lifecycle rules that move objects to another storage class. */
  classTransitions: number | null
}

export interface Finding { level: 'fail' | 'warn' | 'ok'; message: string }

export function evaluate(usage: UsageSummary, buckets: BucketSettings[], expectedBucket: string, share = ALERT_SHARE): Finding[] {
  const findings: Finding[] = []
  const percent = (value: number, limit: number) => `${((value / limit) * 100).toFixed(1)}% of the free tier`
  const measures: [string, number, number, string][] = [
    ['Class A operations (last 31 days)', usage.classA, FREE_TIER.classAPerMonth, usage.classA.toLocaleString('en-US')],
    ['Class B operations (last 31 days)', usage.classB, FREE_TIER.classBPerMonth, usage.classB.toLocaleString('en-US')],
    ['Storage (GB-month, last 30 days)', usage.gbMonth, FREE_TIER.gbMonth, usage.gbMonth.toFixed(3)],
  ]
  for (const [label, value, limit, shown] of measures) {
    findings.push({ level: value > limit * share ? 'fail' : 'ok', message: `${label}: ${shown}, ${percent(value, limit)}` })
  }
  if (usage.unknownActions.length > 0) {
    findings.push({ level: 'warn', message: `Unlisted R2 operations counted as Class A: ${usage.unknownActions.join(', ')}` })
  }
  for (const bucket of buckets) {
    if (bucket.storageClass !== null && bucket.storageClass !== 'Standard') {
      findings.push({ level: 'fail', message: `Bucket ${bucket.name} stores new objects as ${bucket.storageClass}; only Standard storage is free.` })
    }
    if (bucket.name !== expectedBucket) {
      findings.push({ level: 'warn', message: `Bucket ${bucket.name} also uses this account's free tier.` })
    }
  }
  const ours = buckets.find((bucket) => bucket.name === expectedBucket)
  if (!ours) {
    findings.push({ level: 'fail', message: `Bucket ${expectedBucket} was not found in this account.` })
    return findings
  }
  if (ours.publicDevUrl === true) findings.push({ level: 'fail', message: `Bucket ${expectedBucket} has its public r2.dev URL enabled; reads would bypass the Worker's limits.` })
  if (ours.customDomains && ours.customDomains.length > 0) {
    findings.push({ level: 'fail', message: `Bucket ${expectedBucket} is served on ${ours.customDomains.join(', ')}; reads would bypass the Worker's limits.` })
  }
  if (ours.classTransitions && ours.classTransitions > 0) {
    findings.push({ level: 'fail', message: `Bucket ${expectedBucket} has lifecycle rules that move objects out of Standard storage.` })
  }
  for (const [value, what] of [[ours.storageClass, 'default storage class'], [ours.publicDevUrl, 'public r2.dev setting'], [ours.customDomains, 'custom domains'], [ours.classTransitions, 'lifecycle rules']] as const) {
    if (value === null) findings.push({ level: 'fail', message: `Could not read the ${what} of ${expectedBucket}; check the token's R2 read permission.` })
  }
  return findings
}

// ---------------------------------------------------------------- Cloudflare API

interface Envelope<T> { success: boolean; result: T; errors?: { code: number; message: string }[] }

async function api<T>(token: string, path: string): Promise<T> {
  const response = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) })
  const body = await response.json() as Envelope<T>
  if (!response.ok || !body.success) {
    const errors = (body.errors ?? []).map((error) => `${error.code} ${error.message}`).join('; ')
    throw new Error(`Cloudflare API ${path.replace(/\/accounts\/[^/]+/, '/accounts/<account>')} failed: HTTP ${response.status} ${errors}`)
  }
  return body.result
}

async function optional<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read()
  } catch {
    return null
  }
}

const USAGE_QUERY = `query R2FreeTier($accountTag: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      operations: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $start, datetime_leq: $end }) {
        sum { requests }
        dimensions { actionType }
      }
      storage: r2StorageAdaptiveGroups(limit: 10000, filter: { datetime_geq: $start, datetime_leq: $end }, orderBy: [datetime_DESC]) {
        max { payloadSize metadataSize }
        dimensions { datetime bucketName }
      }
    }
  }
}`

interface UsageResponse {
  data?: { viewer: { accounts: {
    operations: { sum: { requests: number }; dimensions: { actionType: string } }[]
    storage: { max: { payloadSize: number; metadataSize: number }; dimensions: { datetime: string; bucketName: string } }[]
  }[] } }
  errors?: { message: string }[] | null
}

async function readUsage(token: string, accountId: string, now: Date): Promise<{ operations: OperationTotal[]; storage: StorageSample[] }> {
  // GraphQL allows at most 31 days per query.
  const start = new Date(now.getTime() - 31 * DAY_MS + 60_000).toISOString()
  const response = await fetch(`${API}/graphql`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: USAGE_QUERY, variables: { accountTag: accountId, start, end: now.toISOString() } }),
    signal: AbortSignal.timeout(30_000),
  })
  const body = await response.json() as UsageResponse
  if (!response.ok || body.errors?.length || !body.data) {
    throw new Error(`Cloudflare analytics query failed: HTTP ${response.status} ${(body.errors ?? []).map((error) => error.message).join('; ')}`)
  }
  const account = body.data.viewer.accounts[0]
  if (!account) throw new Error('Cloudflare analytics returned no data for this account; check CLOUDFLARE_ACCOUNT_ID and the token.')
  return {
    operations: account.operations.map((row) => ({ actionType: row.dimensions.actionType, requests: row.sum.requests })),
    storage: account.storage.map((row) => ({
      datetime: row.dimensions.datetime, bucketName: row.dimensions.bucketName,
      payloadSize: row.max.payloadSize, metadataSize: row.max.metadataSize,
    })),
  }
}

interface BucketListing { buckets: { name: string; storage_class?: string }[] }

async function readBuckets(token: string, accountId: string, expected: string): Promise<BucketSettings[]> {
  const account = `/accounts/${encodeURIComponent(accountId)}`
  const { buckets } = await api<BucketListing>(token, `${account}/r2/buckets`)
  return Promise.all(buckets.map(async (bucket): Promise<BucketSettings> => {
    const path = `${account}/r2/buckets/${encodeURIComponent(bucket.name)}`
    const details = bucket.storage_class ? bucket : await optional(() => api<{ storage_class?: string }>(token, path))
    const settings: BucketSettings = {
      name: bucket.name,
      storageClass: details?.storage_class ?? null,
      publicDevUrl: null,
      customDomains: null,
      classTransitions: null,
    }
    if (bucket.name !== expected) return settings
    const managed = await optional(() => api<{ enabled: boolean }>(token, `${path}/domains/managed`))
    const custom = await optional(() => api<{ domains: { domain: string }[] }>(token, `${path}/domains/custom`))
    const lifecycle = await optional(() => api<{ rules?: { storageClassTransitions?: unknown[] }[] }>(token, `${path}/lifecycle`))
    settings.publicDevUrl = managed ? managed.enabled : null
    settings.customDomains = custom ? custom.domains.map((domain) => domain.domain) : null
    settings.classTransitions = lifecycle ? (lifecycle.rules ?? []).reduce((count, rule) => count + (rule.storageClassTransitions?.length ?? 0), 0) : null
    return settings
  }))
}

async function main(): Promise<number> {
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim()
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim()
  const expected = process.env.R2_CHECK_BUCKET?.trim() || 'na-scheduleshare-avatars'
  if (!token || !accountId) {
    console.error('Set CLOUDFLARE_API_TOKEN (Account Analytics Read, Workers R2 Storage Read) and CLOUDFLARE_ACCOUNT_ID.')
    return 1
  }
  const now = new Date()
  const [usage, buckets] = await Promise.all([readUsage(token, accountId, now), readBuckets(token, accountId, expected)])
  const summary = summarizeUsage(usage.operations, usage.storage, now)
  const findings = evaluate(summary, buckets, expected)
  for (const finding of findings) console.log(`${finding.level.toUpperCase().padEnd(4)} ${finding.message}`)
  const failed = findings.some((finding) => finding.level === 'fail')
  console.log(failed ? '\nR2 free-tier check FAILED. See docs: cloudflare/api-worker/README.md, "Staying on R2\'s free tier".' : '\nR2 free-tier check passed.')
  return failed ? 1 : 0
}

if (import.meta.url === new URL(`file://${process.argv[1]?.replace(/\\/g, '/').replace(/^(?=[A-Za-z]:)/, '/')}`).href) {
  main().then((code) => { process.exitCode = code }, (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
