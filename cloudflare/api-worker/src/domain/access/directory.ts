import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { isAdmin, requireActiveUser } from '../../core/guards'
import { charLength, normalizeSearch, PG_SPACE_CLASS, trimSpaces } from '../../core/normalize'
import type { PrivacySetting } from '../../tables/profiles'
import { compareText, containsLike, firstNamePart, pgLower } from './text'
import { createVisibilityIndex, hasActiveEnrollment, type AccessReason, type VisibilityIndex } from './visibility'

/**
 * Finding students: the signed-in directory searches and the narrow guest
 * first-name search.
 *
 * Without access to a student's schedule, the directory shows only their
 * first name, matches the name query only against that first name, and never
 * lets a course or teacher filter match them.
 */

const DIRECTORY_LIMIT = 200

export interface DirectoryFilters {
  nameQuery: string | null
  grade: number | null
  course: string | null
  teacher: string | null
}

interface DirectoryProfile {
  id: string
  full_name: string
  grade: number
  privacy_setting: PrivacySetting
}

interface DirectoryMatch {
  profile: DirectoryProfile
  displayName: string
  allowed: boolean
  reasonTo: AccessReason
}

interface EnrollmentNames {
  courses: string[]
  teachers: string[]
}

/** Course and teacher names (normalized) of every student's active enrollments. */
function activeEnrollmentNames(ctx: Ctx): Map<string, EnrollmentNames> {
  const rows = ctx.db.all<{ student_id: string; course: string; teacher: string }>(
    `SELECT enrollment.student_id, course_name.normalized_name AS course, class_record.normalized_teacher_last_name AS teacher
     FROM class_enrollments enrollment
     JOIN classes class_record ON class_record.id = enrollment.class_id
     JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE enrollment.active = 1`,
  )
  const byStudent = new Map<string, EnrollmentNames>()
  for (const row of rows) {
    let names = byStudent.get(row.student_id)
    if (!names) {
      names = { courses: [], teachers: [] }
      byStudent.set(row.student_id, names)
    }
    names.courses.push(row.course)
    names.teachers.push(row.teacher)
  }
  return byStudent
}

/** `count(distinct mine.class_id)` of active classes the actor shares with each other student (no meeting check). */
function sharedClassCounts(ctx: Ctx, actorId: string): Map<string, number> {
  const rows = ctx.db.all<{ student_id: string; shared: number }>(
    `SELECT theirs.student_id, count(DISTINCT mine.class_id) AS shared
     FROM class_enrollments mine
     JOIN class_enrollments theirs ON theirs.class_id = mine.class_id AND theirs.active = 1
     WHERE mine.student_id = ? AND mine.active = 1
     GROUP BY theirs.student_id`,
    actorId,
  )
  return new Map(rows.map((row) => [row.student_id, row.shared]))
}

/**
 * The shared body of `search_student_directory` and
 * `search_student_access_directory`: every other active student with a grade
 * who passes the filters, ordered by the shown name then id, at most 200.
 */
function searchDirectory(ctx: Ctx, actorId: string, index: VisibilityIndex, filters: DirectoryFilters): DirectoryMatch[] {
  const nameMatches = filters.nameQuery === null ? null : containsLike(normalizeSearch(filters.nameQuery))
  const courseMatches = filters.course === null ? null : containsLike(normalizeSearch(filters.course))
  const teacherMatches = filters.teacher === null ? null : containsLike(normalizeSearch(filters.teacher))
  const enrollmentNames = courseMatches || teacherMatches ? activeEnrollmentNames(ctx) : null

  const profiles = ctx.db.all<DirectoryProfile>(
    'SELECT id, full_name, grade, privacy_setting FROM profiles WHERE id <> ? AND grade IS NOT NULL',
    actorId,
  )
  const matches: DirectoryMatch[] = []
  for (const profile of profiles) {
    if (!index.isActive(profile.id)) continue
    const reasonTo = index.reasonTo(profile.id)
    const allowed = reasonTo !== 'private'
    const displayName = allowed ? profile.full_name : firstNamePart(profile.full_name)
    if (nameMatches && !nameMatches(normalizeSearch(displayName))) continue
    if (filters.grade !== null && profile.grade !== filters.grade) continue
    const names = enrollmentNames?.get(profile.id)
    if (courseMatches && !(allowed && names !== undefined && names.courses.some(courseMatches))) continue
    if (teacherMatches && !(allowed && names !== undefined && names.teachers.some(teacherMatches))) continue
    matches.push({ profile, displayName, allowed, reasonTo })
  }
  // order by 2 (the shown name), id; uuid order equals the order of their lowercase text.
  return matches
    .sort((left, right) => compareText(left.displayName, right.displayName) || compareText(left.profile.id, right.profile.id))
    .slice(0, DIRECTORY_LIMIT)
}

function requireDiscoveryAccess(ctx: Ctx): string {
  const actorId = requireActiveUser(ctx)
  if (!hasActiveEnrollment(ctx, actorId) && !isAdmin(ctx, actorId)) raise(SqlState.forbidden, 'schedule_required_for_discovery')
  return actorId
}

// ------------------------------------------------------------ student directory

export interface StudentDirectoryRow {
  student_id: string
  full_name: string
  grade: number
  privacy_setting: PrivacySetting
  shared_class_count: number
  can_view_schedule: boolean
}

/** `private.search_student_directory(name_query, grade_filter, class_filter, teacher_filter)`. */
export function searchStudentDirectory(ctx: Ctx, filters: DirectoryFilters): StudentDirectoryRow[] {
  const actorId = requireDiscoveryAccess(ctx)
  const index = createVisibilityIndex(ctx, actorId)
  const counts = sharedClassCounts(ctx, actorId)
  return searchDirectory(ctx, actorId, index, filters).map((match) => ({
    student_id: match.profile.id,
    full_name: match.displayName,
    grade: match.profile.grade,
    privacy_setting: match.profile.privacy_setting,
    shared_class_count: match.allowed ? counts.get(match.profile.id) ?? 0 : 0,
    can_view_schedule: match.allowed,
  }))
}

// ------------------------------------------------------------ access directory

export interface StudentAccessDirectoryRow extends StudentDirectoryRow {
  they_can_view_yours: string
  you_can_view_theirs: string
  outgoing_request_pending: boolean
}

/**
 * `private.search_student_access_directory(name_query, grade_filter, course_filter, teacher_filter)`:
 * the directory plus the access relationship in both directions.
 */
export function searchStudentAccessDirectory(ctx: Ctx, filters: DirectoryFilters): StudentAccessDirectoryRow[] {
  const actorId = requireDiscoveryAccess(ctx)
  const index = createVisibilityIndex(ctx, actorId)
  const counts = sharedClassCounts(ctx, actorId)
  const pendingOwners = new Set(ctx.db.all<{ owner_id: string }>(
    `SELECT owner_id FROM schedule_access_requests WHERE requester_id = ? AND status = 'pending'`,
    actorId,
  ).map((row) => row.owner_id))

  return searchDirectory(ctx, actorId, index, filters).map((match) => {
    const reasonFrom = index.reasonFrom(match.profile.id)
    return {
      student_id: match.profile.id,
      full_name: match.displayName,
      grade: match.profile.grade,
      privacy_setting: match.profile.privacy_setting,
      shared_class_count: match.allowed ? counts.get(match.profile.id) ?? 0 : 0,
      can_view_schedule: match.allowed,
      they_can_view_yours: reasonFrom === 'approved' ? 'approved_by_you' : reasonFrom === 'private' ? 'no_access' : reasonFrom,
      you_can_view_theirs: match.reasonTo === 'approved' ? 'approved_by_them' : match.reasonTo,
      outgoing_request_pending: match.reasonTo === 'private' && pendingOwners.has(match.profile.id),
    }
  })
}

// ------------------------------------------------------------ guest search

export interface GuestStudentRow {
  first_name: string
  last_initial: string
  display_name: string
}

/** `[[:alpha:]'-]+` under `C.UTF-8`: Unicode alphabetic characters, apostrophes and hyphens. */
const GUEST_QUERY_PATTERN = /^[\p{Alphabetic}'-]+$/u

/**
 * `private.guest_search_students(first_name_query, result_limit)`: signed-out
 * visitors may look up school-visible students by exact first name and see
 * only the first name and last initial.
 */
export function guestSearchStudents(ctx: Ctx, firstNameQuery: string | null, resultLimit: number | null): GuestStudentRow[] {
  const normalizedQuery = trimSpaces(firstNameQuery ?? '')
  const safeLimit = Math.min(Math.max(resultLimit ?? 12, 1), 20)
  const length = charLength(normalizedQuery)
  if (length < 2 || length > 40) raise(SqlState.invalidParameter, 'guest_first_name_query_length')
  if (!GUEST_QUERY_PATTERN.test(normalizedQuery)) raise(SqlState.invalidParameter, 'guest_first_name_query_invalid')

  const wanted = pgLower(normalizedQuery)
  const candidates = ctx.db.all<{ id: string; full_name: string }>(
    `SELECT p.id, p.full_name FROM profiles p
     JOIN account_moderation moderation ON moderation.user_id = p.id
     WHERE p.onboarding_completed = 1 AND p.grade IS NOT NULL AND p.privacy_setting = 'school'
       AND moderation.suspended_at IS NULL AND moderation.deleted_at IS NULL`,
  )
  return candidates
    .map((candidate) => ({ candidate, firstLower: pgLower(firstNamePart(candidate.full_name)) }))
    .filter((entry) => entry.firstLower === wanted)
    .sort((left, right) => compareText(left.firstLower, right.firstLower) || compareText(left.candidate.id, right.candidate.id))
    .slice(0, safeLimit)
    .map(({ candidate }) => guestRow(candidate.full_name))
}

/** `regexp_replace(value, '^.*\s+', '')`: everything up to the last run of (Postgres) whitespace removed. */
const THROUGH_LAST_WHITESPACE = new RegExp(`^[\\s\\S]*[${PG_SPACE_CLASS}]+`, 'u')

function guestRow(fullName: string): GuestStudentRow {
  const trimmed = trimSpaces(fullName)
  const firstName = trimmed.split(' ')[0]
  // left(regexp_replace(trim(full_name), '^.*\s+', ''), 1): the first character of the last word.
  const lastInitial = trimmed.includes(' ') ? Array.from(trimmed.replace(THROUGH_LAST_WHITESPACE, ''))[0] ?? '' : ''
  return {
    first_name: firstName,
    last_initial: lastInitial,
    display_name: trimmed.includes(' ') ? `${firstName} ${lastInitial}.` : firstName,
  }
}
