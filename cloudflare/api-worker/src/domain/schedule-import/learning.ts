import type { Ctx } from '../../core/context'
import { charLength, PG_SPACE_CLASS, pgLower } from '../../core/normalize'
import { upsertCourseNameAlias } from '../catalog/aliases'
import { normalizeCourseDisplay } from '../catalog/courses'
import { jsonbField, jsonbFieldText, jsonbTypeof } from '../schedule-engine/jsonb'
import { coalesceJsonb, jsonbPath } from './jsonb'

/**
 * Learning course-name aliases from a reviewed import: when the importer read
 * a course name the student then corrected to a catalogue course, that
 * spelling becomes an alias of the course.
 */

/**
 * `private.import_slot_key(slots)`: a canonical text key for a slot list,
 * such as `A01,B01`. Only A/B slots with a single-digit period 1 to 9 count;
 * anything that is not an array gives `''`.
 */
export function importSlotKey(slots: unknown): string {
  if (jsonbTypeof(slots) !== 'array') return ''
  const keys = (slots as unknown[]).flatMap((slot) => {
    const day = jsonbFieldText(slot, 'day_type')
    const period = jsonbFieldText(slot, 'period_number')
    if ((day !== 'A' && day !== 'B') || period === null || !/^[1-9]$/.test(period)) return []
    return [{ day, period: Number(period) }]
  })
  keys.sort((left, right) => (left.day === right.day ? left.period - right.period : left.day < right.day ? -1 : 1))
  return keys.map((key) => `${key.day}${String(key.period).padStart(2, '0')}`).join(',')
}

const SPACE = `[${PG_SPACE_CLASS}]`

/**
 * `~* '^(9th|10th|11th|12th)[[:space:]]+grade|^grade[[:space:]]+(9|10|11|12)$|^(counselor|case[[:space:]]*manager|attendance)$'`:
 * grade-level and staff labels that are not courses. Without the `u` flag,
 * JavaScript's case-insensitive matching never maps a non-ASCII character
 * onto an ASCII letter, which matches Postgres (it folds only the pattern's
 * own letters).
 */
const NOT_A_COURSE = new RegExp(`^(9th|10th|11th|12th)${SPACE}+grade|^grade${SPACE}+(9|10|11|12)$|^(counselor|case${SPACE}*manager|attendance)$`, 'i')

/** `course_name_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`. */
const VERSIONED_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Whether a source name was cut off by the importer (`~ '(\.\.\.|…)$'`). */
function isTruncated(name: string): boolean {
  return name.endsWith('...') || name.endsWith('…')
}

/** The one catalogue course a source row was corrected to, or null when none or several match. */
function correctedCourseFor(correctedRows: unknown[], sourceSlots: string, sourceTerm: string, sourceTeacher: string): string | null {
  const candidates = new Set<string>()
  for (const corrected of correctedRows) {
    const courseNameId = jsonbFieldText(corrected, 'course_name_id')
    if (courseNameId === null || !VERSIONED_UUID.test(courseNameId)) continue
    if (importSlotKey(jsonbField(corrected, 'meeting_slots')) !== sourceSlots) continue
    const correctedTerm = jsonbFieldText(corrected, 'academic_term')
    if (!(sourceTerm === 'unknown' || correctedTerm === sourceTerm || (sourceTerm === 'full_year' && correctedTerm === 'full_year'))) continue
    const correctedTeacher = pgLower(jsonbFieldText(corrected, 'teacher_last_name') ?? '')
    if (!(sourceTeacher === '' || sourceTeacher === 'n/a' || correctedTeacher === sourceTeacher)) continue
    // `count(distinct ...::uuid)`: the same uuid in another letter case is one candidate.
    candidates.add(courseNameId.toLowerCase())
  }
  if (candidates.size !== 1) return null
  const [only] = candidates
  return only
}

/**
 * `private.learn_course_aliases_from_import_metadata(actor_id, import_id, import_metadata)`:
 * for every row the importer read (`selected_review_rows` of the backend
 * details, falling back to the two older metadata layouts), finds the single
 * corrected course with the same slots, a compatible term and teacher, and
 * records the source name as an `import_correction` alias of that course.
 * Grade labels, staff labels and truncated names are skipped. Returns how
 * many aliases were stored or refreshed.
 */
export function learnCourseAliasesFromImportMetadata(ctx: Ctx, actorId: string | null, importId: string | null, importMetadata: unknown): number {
  const sourceRows = coalesceJsonb(
    jsonbPath(importMetadata, ['backend_import_details', 'what_was_read', 'selected_review_rows']),
    jsonbPath(importMetadata, ['original_importer_read', 'selected_review_rows']),
    jsonbPath(importMetadata, ['what_was_read', 'selected_review_rows']),
    [],
  )
  const correctedRows = coalesceJsonb(jsonbField(importMetadata, 'corrected_to'), [])
  if (jsonbTypeof(sourceRows) !== 'array' || jsonbTypeof(correctedRows) !== 'array') return 0

  let learned = 0
  for (const sourceRow of sourceRows as unknown[]) {
    const sourceName = normalizeCourseDisplay(jsonbFieldText(sourceRow, 'source_course_name'))
    const length = charLength(sourceName)
    if (length < 2 || length > 160) continue
    if (NOT_A_COURSE.test(sourceName) || isTruncated(sourceName)) continue

    const sourceTerm = jsonbFieldText(sourceRow, 'term') ?? 'unknown'
    const sourceTeacher = pgLower(jsonbFieldText(sourceRow, 'teacher_last_name') ?? '')
    const sourceSlots = importSlotKey(jsonbField(sourceRow, 'meeting_slots'))
    if (sourceSlots === '') continue

    const targetCourseId = correctedCourseFor(correctedRows as unknown[], sourceSlots, sourceTerm, sourceTeacher)
    if (targetCourseId === null) continue

    const aliasId = upsertCourseNameAlias(ctx, targetCourseId, sourceName, 'import_correction', importId, actorId, true)
    if (aliasId !== null) learned += 1
  }
  return learned
}
