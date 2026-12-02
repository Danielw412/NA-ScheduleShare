/**
 * The Postgres enum types of the schedule tables, as TypeScript unions.
 * Labels are listed in enum declaration order.
 */

export const ACADEMIC_TERMS = ['full_year', 'semester_1', 'semester_2'] as const
/** `public.academic_term`. */
export type AcademicTerm = (typeof ACADEMIC_TERMS)[number]

export const DAY_TYPES = ['A', 'B'] as const
/** `public.day_type`. */
export type DayType = (typeof DAY_TYPES)[number]

export const CLASS_STATUSES = ['active', 'archived', 'merged'] as const
/** `public.class_status`. */
export type ClassStatus = (typeof CLASS_STATUSES)[number]

export const COURSE_NAME_STATUSES = ['active', 'disabled', 'merged'] as const
/** `public.course_name_status`. */
export type CourseNameStatus = (typeof COURSE_NAME_STATUSES)[number]

export const COURSE_TERM_POLICIES = [
  'full_year', 'semester', 'flexible_attendance', 'sectioned_attendance', 'lunch', 'variable_credit', 'versioned',
] as const
/**
 * `public.course_term_policy`. Its alphabetical order differs from the enum
 * order: never `ORDER BY` this column without an explicit `CASE`.
 */
export type CourseTermPolicy = (typeof COURSE_TERM_POLICIES)[number]

export const SCHEDULE_ACTIONS = [
  'class_added', 'class_removed', 'class_replaced', 'term_changed', 'meeting_slots_changed', 'admin_schedule_change',
] as const
/** `public.schedule_action`. Its alphabetical order differs from the enum order. */
export type ScheduleAction = (typeof SCHEDULE_ACTIONS)[number]

export const COURSE_NAME_SOURCES = ['approved', 'legacy', 'user', 'admin'] as const
/** `course_names.source` (a checked text column). */
export type CourseNameSource = (typeof COURSE_NAME_SOURCES)[number]

export const COURSE_ALIAS_SOURCES = ['admin', 'import_correction', 'migration', 'system'] as const
/** `course_name_aliases.source` (a checked text column). */
export type CourseAliasSource = (typeof COURSE_ALIAS_SOURCES)[number]

/** One meeting: a day type and a period (1 to 9), the shape `class_slots_json` returns. */
export interface MeetingSlot {
  day_type: DayType
  period_number: number
}
