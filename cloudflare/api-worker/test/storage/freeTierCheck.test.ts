import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { describe, expect, test } from 'vitest'
import { R2_FREE_TIER, R2_SHARE_OF_FREE_TIER } from '../../src/storage/budget'
import { ALERT_SHARE, evaluate, FREE_TIER, operationClass, summarizeUsage, type BucketSettings } from '../../tools/r2-free-tier-check'

const NOW = new Date('2026-12-01T12:00:00.000Z')
const SAFE_BUCKET: BucketSettings = { name: 'na-scheduleshare-avatars', storageClass: 'Standard', publicDevUrl: false, customDomains: [], classTransitions: 0 }
const failures = (findings: ReturnType<typeof evaluate>) => findings.filter((finding) => finding.level === 'fail').map((finding) => finding.message)

describe('the daily R2 free-tier check', () => {
  test('uses the same free tier as the Worker, and alerts no later than the Worker stops', () => {
    expect(FREE_TIER).toEqual({ classAPerMonth: R2_FREE_TIER.classAPerMonth, classBPerMonth: R2_FREE_TIER.classBPerMonth, gbMonth: R2_FREE_TIER.storedBytes / 1e9 })
    expect(ALERT_SHARE).toBeLessThanOrEqual(R2_SHARE_OF_FREE_TIER)
  })

  test('classifies operations as published, deletes as free, and anything unknown as Class A', () => {
    expect(['PutObject', 'ListObjects', 'CopyObject', 'ListBuckets'].map(operationClass)).toEqual(['A', 'A', 'A', 'A'])
    expect(['GetObject', 'HeadObject', 'HeadBucket'].map(operationClass)).toEqual(['B', 'B', 'B'])
    expect(['DeleteObject', 'DeleteObjects', 'AbortMultipartUpload'].map(operationClass)).toEqual(['free', 'free', 'free'])
    expect(operationClass('SomeNewOperation')).toBe('A')
  })

  test('computes GB-month as the average of daily peaks over 30 days, across buckets', () => {
    const sample = (datetime: string, bucketName: string, payloadSize: number) => ({ datetime, bucketName, payloadSize, metadataSize: 0 })
    const summary = summarizeUsage(
      [{ actionType: 'PutObject', requests: 10 }, { actionType: 'GetObject', requests: 50 }, { actionType: 'DeleteObject', requests: 7 }, { actionType: 'Mystery', requests: 2 }],
      [
        sample('2026-11-30T01:00:00Z', 'a', 1e9), sample('2026-11-30T05:00:00Z', 'a', 3e9), sample('2026-11-30T05:00:00Z', 'b', 3e9),
        sample('2026-12-01T01:00:00Z', 'a', 6e9),
        // Older than 30 days: not in this month's average.
        sample('2026-10-01T01:00:00Z', 'a', 900e9),
      ],
      NOW,
    )
    expect(summary).toEqual({ classA: 12, classB: 50, free: 7, unknownActions: ['Mystery'], gbMonth: (6 + 6) / 30, peakBytes: 6e9 })
  })

  test('passes a quiet account with a safely configured bucket', () => {
    const findings = evaluate(summarizeUsage([{ actionType: 'PutObject', requests: 100 }], [], NOW), [SAFE_BUCKET], SAFE_BUCKET.name)
    expect(failures(findings)).toEqual([])
  })

  test('fails above half of any free allowance', () => {
    const busy = { classA: 500_001, classB: 5_000_001, free: 0, unknownActions: [], gbMonth: 5.01, peakBytes: 0 }
    expect(failures(evaluate(busy, [SAFE_BUCKET], SAFE_BUCKET.name))).toHaveLength(3)
    const atHalf = { ...busy, classA: 500_000, classB: 5_000_000, gbMonth: 5 }
    expect(failures(evaluate(atHalf, [SAFE_BUCKET], SAFE_BUCKET.name))).toEqual([])
  })

  test('fails on any bucket setting that could cost money or bypass the Worker', () => {
    const quiet = summarizeUsage([], [], NOW)
    const check = (bucket: Partial<BucketSettings>, others: BucketSettings[] = []) => failures(evaluate(quiet, [{ ...SAFE_BUCKET, ...bucket }, ...others], SAFE_BUCKET.name))
    expect(check({ storageClass: 'InfrequentAccess' })).toHaveLength(1)
    expect(check({ publicDevUrl: true })).toHaveLength(1)
    expect(check({ customDomains: ['cdn.example.com'] })).toHaveLength(1)
    expect(check({ classTransitions: 1 })).toHaveLength(1)
    // A setting the token could not read is a failure, not a pass.
    expect(check({ publicDevUrl: null })).toHaveLength(1)
    // Another bucket in Infrequent Access fails too; one in Standard is only a warning.
    expect(check({}, [{ name: 'other', storageClass: 'InfrequentAccess', publicDevUrl: null, customDomains: null, classTransitions: null }])).toHaveLength(1)
    expect(check({}, [{ name: 'other', storageClass: 'Standard', publicDevUrl: null, customDomains: null, classTransitions: null }])).toEqual([])
    expect(failures(evaluate(quiet, [], SAFE_BUCKET.name))).toEqual([`Bucket ${SAFE_BUCKET.name} was not found in this account.`])
  })

  test('runs daily in GitHub Actions with a read-only token', () => {
    const workflow = readFileSync(new URL('../../../../.github/workflows/r2-free-tier.yml', import.meta.url), 'utf8')
    expect(workflow).toMatch(/schedule:\s*\n\s*- cron:/)
    expect(workflow).toContain('cloudflare/api-worker/tools/r2-free-tier-check.ts')
    expect(workflow).toContain('secrets.CLOUDFLARE_R2_MONITOR_TOKEN')
    expect(workflow).not.toContain('secrets.CLOUDFLARE_API_TOKEN')
  })
})
