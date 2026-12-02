import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { charLength, normalizeSearch } from '../../core/normalize'
import { insertCourseName } from '../../tables/courseNames'
import { normalizeCourseDisplay } from '../catalog/courses'
import { compareCodePoints } from '../schedule/trigram'
import { COURSE_NAME_SOURCES } from '../schedule/types'

/**
 * `private.import_course_names(input_names, input_source)`: bulk-loads
 * approved course names. Names are display-normalized and deduplicated by
 * their search form (the first spelling wins); each is inserted active or,
 * when the search form already exists, renamed, reactivated and given the
 * new source. Names outside 2 to 120 characters are skipped. Returns the
 * number of rows inserted or updated. Internal: no API role could execute it.
 */
export function importCourseNames(ctx: Ctx, inputNames: (string | null)[] | null, inputSource: string | null = 'approved'): number {
  if (inputSource !== null && !(COURSE_NAME_SOURCES as readonly string[]).includes(inputSource)) raise(SqlState.check, 'invalid_course_name_source')

  // `distinct on (normalized_name) ... order by normalized_name, first_position`.
  const firstSpelling = new Map<string, string>()
  for (const value of inputNames ?? []) {
    const normalized = normalizeSearch(value)
    if (normalized === '' || firstSpelling.has(normalized)) continue
    firstSpelling.set(normalized, normalizeCourseDisplay(value))
  }
  const deduplicated = [...firstSpelling.entries()]
    .sort(([left], [right]) => compareCodePoints(left, right))
    .filter(([, displayName]) => charLength(displayName) >= 2 && charLength(displayName) <= 120)

  for (const [normalizedName, displayName] of deduplicated) {
    if (inputSource === null) raise(SqlState.notNull, 'null value in column "source" of relation "course_names" violates not-null constraint')
    insertCourseName(
      ctx,
      { name: displayName, normalized_name: normalizedName, status: 'active', source: inputSource },
      { onConflictNormalizedName: (_existing, excluded) => ({ name: excluded.name, status: 'active', source: excluded.source }) },
    )
  }
  return deduplicated.length
}
