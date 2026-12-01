import type { Ctx } from '../../core/context'
import { collapseWhitespace, normalizeSearch, PG_WHITESPACE_RUN, pgLower, trimSpaces } from '../../core/normalize'
import type { CourseTermPolicy } from '../schedule/types'

/**
 * Course-name normalization and the course classification helpers every
 * schedule rule relies on.
 *
 * The whitespace class (`\s`, `[[:space:]]`) and case folding come from
 * `core/normalize.ts`. The other character classes reproduce the original
 * database's exactly, as measured against it:
 *  - word characters (`\w`, `\m`, `\M`): alphabetic characters, decimal
 *    digits (`\p{Nd}`) and underscore.
 *  - `[[:cntrl:]]`: the Unicode control characters (`\p{Cc}`).
 */

/** Postgres `[[:cntrl:]]`. */
export const PG_CONTROL_CHARACTER = /\p{Cc}/u

const PG_WORD_CHARACTER = '[\\p{Alphabetic}\\p{Nd}_]'

/** `regexp_replace(value, '\m<word>\M', replacement, 'g')`: replaces whole words only. */
export function replacePgWord(value: string, word: string, replacement: string): string {
  return value.replace(new RegExp(`(?<!${PG_WORD_CHARACTER})${word}(?!${PG_WORD_CHARACTER})`, 'gu'), replacement)
}

/** `private.normalize_course_display(value)`: `regexp_replace(trim(coalesce(value, '')), '\s+', ' ', 'g')`. */
export function normalizeCourseDisplay(value: string | null | undefined): string {
  return collapseWhitespace(value)
}

const ROMAN_NUMERALS: [string, string][] = [
  ['viii', '8'], ['vii', '7'], ['vi', '6'], ['iv', '4'], ['v', '5'], ['iii', '3'], ['ii', '2'], ['i', '1'],
]

/**
 * `private.normalize_course_match(value)`: the search form with whole-word
 * roman numerals I to VIII turned into digits, so "Spanish II" matches
 * "Spanish 2".
 */
export function normalizeCourseMatch(value: string | null | undefined): string {
  let normalized = normalizeSearch(value)
  for (const [numeral, digit] of ROMAN_NUMERALS) normalized = replacePgWord(normalized, numeral, digit)
  if (normalized === 'ap english language') normalized = 'ap language'
  return normalized
}

const TEACHER_NOT_APPLICABLE_COURSES = new Set([
  'lunch', 'lunch nai', 'lunch nash', 'study hall', 'study hall nai', 'study hall nash',
])

/**
 * `private.special_course_teacher_not_applicable(course_name_id)`: whether the
 * course is a Lunch or Study Hall, whose teacher is always `N/A`. False when
 * the course does not exist.
 */
export function specialCourseTeacherNotApplicable(ctx: Ctx, courseNameId: string | null): boolean {
  if (courseNameId === null) return false
  const name = ctx.db.value<string>('SELECT name FROM course_names WHERE id = ?', courseNameId)
  if (name === undefined) return false
  const comparable = pgLower(trimSpaces(name)).replace(/-/g, ' ').replace(PG_WHITESPACE_RUN, ' ')
  return TEACHER_NOT_APPLICABLE_COURSES.has(comparable)
}

function termPolicyByNormalizedName(ctx: Ctx, normalizedCourseName: string | null): CourseTermPolicy | undefined {
  if (normalizedCourseName === null) return undefined
  return ctx.db.value<CourseTermPolicy>('SELECT term_policy FROM course_names WHERE normalized_name = ?', normalizedCourseName)
}

/** `private.is_lunch_course(normalized_course_name)`: the catalogue entry with that normalized name is a Lunch. */
export function isLunchCourse(ctx: Ctx, normalizedCourseName: string | null): boolean {
  return termPolicyByNormalizedName(ctx, normalizedCourseName) === 'lunch'
}

/** `private.is_term_flexible_course(normalized_course_name)`: the catalogue entry uses flexible attendance (Gym, Study Hall). */
export function isTermFlexibleCourse(ctx: Ctx, normalizedCourseName: string | null): boolean {
  return termPolicyByNormalizedName(ctx, normalizedCourseName) === 'flexible_attendance'
}
