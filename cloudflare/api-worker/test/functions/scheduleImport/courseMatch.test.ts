import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { findCourseMatch } from '../../../src/functions/scheduleImport/core'
import { caseKey, GRADES, seededCatalog, SOURCES, summarize } from './courseMatchCases'

/**
 * The matcher was rewritten for speed when the importer moved into the
 * Worker (remembered name profiles, a typed edit-distance table, remembered
 * results per catalogue). `courseMatch.golden.json` was produced by the
 * original Edge Function implementation for every case below, so any change
 * in a decision, a score or the order of alternatives fails here.
 */
const golden = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'courseMatch.golden.json'), 'utf8')) as Record<string, unknown>

describe('course matching', () => {
  it('decides, scores and ranks exactly as the original importer did', () => {
    const catalog = seededCatalog()
    expect(catalog.length).toBeGreaterThan(300)
    const differences: string[] = []
    for (const grade of GRADES) {
      for (const source of SOURCES) {
        const key = caseKey(source, grade)
        const actual = summarize(findCourseMatch(source, catalog, grade))
        if (JSON.stringify(actual) !== JSON.stringify(golden[key])) differences.push(`${key}: ${JSON.stringify(actual)} != ${JSON.stringify(golden[key])}`)
      }
    }
    expect(differences).toEqual([])
    expect(Object.keys(golden)).toHaveLength(GRADES.length * SOURCES.length)
  })

  it('gives the same answer when asked again, and callers cannot alter a remembered answer', () => {
    const catalog = seededCatalog()
    const first = findCourseMatch('Art', catalog, 10)
    const expected = summarize(first)
    first.alternatives.length = 0
    first.kind = 'matched'
    expect(summarize(findCourseMatch('Art', catalog, 10))).toEqual(expected)
    // A different catalogue (another request) is matched from scratch.
    expect(findCourseMatch('Art', [{ id: '11111111-1111-4111-8111-111111111111', name: 'Art', term_policy: 'full_year' }], 10))
      .toMatchObject({ kind: 'matched', score: 1 })
  })

  it('handles names longer than the reusable edit-distance row', () => {
    const long = `Seminar ${'x'.repeat(400)}`
    const catalog = [
      { id: '11111111-1111-4111-8111-111111111111', name: long, term_policy: 'full_year' as const },
      { id: '22222222-2222-4222-8222-222222222222', name: `${long}y`, term_policy: 'full_year' as const },
    ]
    expect(findCourseMatch(long, catalog).course?.id).toBe('11111111-1111-4111-8111-111111111111')
    expect(findCourseMatch(`${long}y`, catalog).course?.id).toBe('22222222-2222-4222-8222-222222222222')
  })
})
