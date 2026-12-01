import { raise, SqlState } from '../../core/errors'
import { charLength, PG_WHITESPACE } from '../../core/normalize'
import { normalizeCourseDisplay, PG_CONTROL_CHARACTER } from '../catalog/courses'

/**
 * Teacher titles that make a name invalid, matched case-insensitively at the
 * start: `~* '^(mr|mrs|ms|miss|dr|prof|professor|coach)\.?\s+'`. The case
 * alternatives are spelled out because Postgres folded only the pattern's own
 * letters (`s`/`S`), never other characters such as the long s.
 */
const TITLE_PREFIX = new RegExp(
  '^(?:[Mm][Rr]|[Mm][Rr][Ss]|[Mm][Ss]|[Mm][Ii][Ss][Ss]|[Dd][Rr]|[Pp][Rr][Oo][Ff]|[Pp][Rr][Oo][Ff][Ee][Ss][Ss][Oo][Rr]|[Cc][Oo][Aa][Cc][Hh])\\.?'
    + PG_WHITESPACE.source,
  'u',
)

function invalidTeacherLastName(): never {
  raise(SqlState.check, 'invalid_teacher_last_name')
}

/**
 * `private.normalize_teacher_last_name(value)`: the display form of a
 * teacher's last name. Names with digits, commas, `@`, control characters or
 * a leading title are rejected before a two-word "First Last" is reduced to
 * its second word, so "Smith, Joe" can never become "Joe". The result must be
 * 2 to 120 characters. Raises `invalid_teacher_last_name` (23514).
 */
export function normalizeTeacherLastName(value: string | null | undefined): string {
  let normalized = normalizeCourseDisplay(value)
  if (/[0-9,@]/.test(normalized) || PG_CONTROL_CHARACTER.test(normalized) || TITLE_PREFIX.test(normalized)) {
    invalidTeacherLastName()
  }
  const words = normalized.split(PG_WHITESPACE)
  if (words.length === 2) normalized = words[1]
  const length = charLength(normalized)
  if (length < 2 || length > 120) invalidTeacherLastName()
  return normalized
}
