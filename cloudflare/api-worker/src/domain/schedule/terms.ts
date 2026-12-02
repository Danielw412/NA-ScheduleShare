import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import type { AcademicTerm, CourseTermPolicy } from './types'

/**
 * Academic-term rules. Terms may be NULL where the original accepted a NULL
 * argument; comparisons then follow SQL: a NULL comparison is never true.
 */

/**
 * `private.terms_overlap(left, right)`: `left = 'full_year' or right =
 * 'full_year' or left = right`, with SQL three-valued logic (NULL when the
 * answer depends on a NULL term). Callers treat NULL as false.
 */
export function termsOverlap(left: AcademicTerm | null, right: AcademicTerm | null): boolean | null {
  if (left === 'full_year' || right === 'full_year') return true
  if (left === null || right === null) return null
  return left === right
}

/** `a <> b` where NULL makes the condition unknown (false in an IF). */
export function termDiffers(left: AcademicTerm | null, right: AcademicTerm | null): boolean {
  return left !== null && right !== null && left !== right
}

/**
 * `private.assert_enrollment_term_allowed(class_id, term)`: a full-year
 * course is always taken for the full year; semester, variable-credit and
 * versioned courses are taken in their section's own term.
 */
export function assertEnrollmentTermAllowed(ctx: Ctx, classId: string | null, requestedTerm: AcademicTerm | null): void {
  const row = classId === null ? undefined : ctx.db.get<{ default_academic_term: AcademicTerm; term_policy: CourseTermPolicy }>(
    `SELECT class_record.default_academic_term, course_name.term_policy
     FROM classes class_record JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE class_record.id = ?`,
    classId,
  )
  if (!row) raise(SqlState.notFound, 'class_not_found')
  if (row.term_policy === 'full_year' && termDiffers(requestedTerm, 'full_year')) {
    raise(SqlState.check, 'full_year_course_requires_full_year')
  }
  if ((row.term_policy === 'semester' || row.term_policy === 'variable_credit' || row.term_policy === 'versioned')
    && termDiffers(requestedTerm, row.default_academic_term)) {
    raise(SqlState.check, 'class_term_locked')
  }
}
