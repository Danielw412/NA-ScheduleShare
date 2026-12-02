import { randomUUID } from 'node:crypto'
import type { ScenarioBackend } from '../support/scenario'

/**
 * Schedule fixtures for the sharing, reports, and settings tests. They write
 * classes and enrollments directly, because the enrollment RPCs belong to
 * another domain. Both backends end in the same rows:
 *  - Postgres: one `DO` block per fixture, with event logging suppressed; the
 *    `class_enrollments_copy_default_slots` trigger copies the class slots
 *    into each new enrollment (custom slots replace them afterwards).
 *  - SQLite: the same rows inserted one statement at a time, enrollment slots
 *    written explicitly.
 * Ids are deterministic per backend so the two transcripts line up.
 */

export type DayType = 'A' | 'B'
export type Slot = [DayType, number]
export type Term = 'full_year' | 'semester_1' | 'semester_2'

const counters = new WeakMap<ScenarioBackend, number>()

function nextId(backend: ScenarioBackend, prefix: string): string {
  const next = (counters.get(backend) ?? 0) + 1
  counters.set(backend, next)
  return `${prefix}-0000-4000-8000-${String(next).padStart(12, '0')}`
}

function literal(value: string | number | boolean | null): string {
  if (value === null) return 'null'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return `'${value.replace(/'/g, "''")}'`
}

/** Runs one Postgres `DO` block (event logging suppressed, literal SQL only) and the SQLite statements that produce the same rows. */
export async function quietly(backend: ScenarioBackend, pgStatements: string[], sqliteStatements: string[]): Promise<void> {
  const block = `do $fixture$ begin perform set_config('app.suppress_event_logs', 'on', true); ${pgStatements.join('; ')}; end $fixture$`
  await backend.sql({ pg: block, sqlite: sqliteStatements[0] ?? 'select 1' })
  for (const statement of sqliteStatements.slice(1)) await backend.sql({ pg: 'select 1', sqlite: statement })
}

export interface ClassOptions {
  course: string
  teacher: string
  slots: Slot[]
  term?: Term
  termPolicy?: 'full_year' | 'semester' | 'flexible_attendance'
  status?: 'active' | 'archived'
}

export interface ClassFixture {
  courseId: string
  classId: string
}

/** Inserts an approved course, one section of it, and the section's default slots. */
export async function addClass(backend: ScenarioBackend, options: ClassOptions): Promise<ClassFixture> {
  const courseId = nextId(backend, '70000000')
  const classId = nextId(backend, '71000000')
  const term = options.term ?? 'full_year'
  const policy = options.termPolicy ?? 'full_year'
  // Enrollments are only accepted while a section is active: archive it afterwards with `setClassStatus`.
  const status = options.status ?? 'active'
  const slotValues = (withIds: boolean) => options.slots
    .map(([day, period]) => withIds
      ? `(${literal(randomUUID())}, ${literal(classId)}, ${literal(day)}, ${period})`
      : `(${literal(classId)}, ${literal(day)}, ${period})`)
    .join(', ')
  const course = [literal(courseId), literal(options.course), literal(options.course.toLowerCase()), `'admin'`, literal(policy)].join(', ')
  await quietly(backend, [
    `insert into public.course_names (id, name, normalized_name, source, term_policy) values (${course})`,
    `insert into public.classes (id, course_name_id, teacher_last_name, default_academic_term, is_double_period, status)
     values (${literal(classId)}, ${literal(courseId)}, ${literal(options.teacher)}, ${literal(term)}, false, ${literal(status)})`,
    `insert into public.class_meeting_slots (class_id, day_type, period_number) values ${slotValues(false)}`,
  ], [
    `insert into course_names (id, name, normalized_name, source, term_policy) values (${course})`,
    `insert into classes (id, course_name_id, teacher_last_name, normalized_teacher_last_name, default_academic_term, is_double_period, status)
     values (${literal(classId)}, ${literal(courseId)}, ${literal(options.teacher)}, ${literal(options.teacher.toLowerCase())}, ${literal(term)}, 0, ${literal(status)})`,
    `insert into class_meeting_slots (id, class_id, day_type, period_number) values ${slotValues(true)}`,
  ])
  return { courseId, classId }
}

export interface EnrollOptions {
  term?: Term
  active?: boolean
  /** The enrollment's own slots; defaults to the class's slots (flexible-attendance courses only may differ). */
  slots?: Slot[]
  createdAt?: string
  updatedAt?: string
}

/** Enrolls a student in a section with explicit attendance slots. Returns the enrollment id. */
export async function enroll(backend: ScenarioBackend, studentId: string, classFixture: ClassFixture, classSlots: Slot[], options: EnrollOptions = {}): Promise<string> {
  const enrollmentId = nextId(backend, '73000000')
  const term = options.term ?? 'full_year'
  const active = options.active ?? true
  const slots = options.slots ?? classSlots
  const timestamps = (sqlite: boolean) => {
    const columns = [options.createdAt ? 'created_at' : null, options.updatedAt ? 'updated_at' : null].filter((value) => value !== null)
    const values = [options.createdAt, options.updatedAt].filter((value): value is string => value !== undefined)
      .map((value) => (sqlite ? literal(value) : `${literal(value)}::timestamptz`))
    return { columns: columns.map((column) => `, ${column}`).join(''), values: values.map((value) => `, ${value}`).join('') }
  }
  const pg = timestamps(false)
  const lite = timestamps(true)
  const pgStatements = [
    `insert into public.class_enrollments (id, student_id, class_id, academic_term, active${pg.columns})
     values (${literal(enrollmentId)}, ${literal(studentId)}, ${literal(classFixture.classId)}, ${literal(term)}, ${literal(active)}${pg.values})`,
  ]
  if (options.slots) {
    pgStatements.push(`delete from public.class_enrollment_meeting_slots where enrollment_id = ${literal(enrollmentId)}`)
    pgStatements.push(`insert into public.class_enrollment_meeting_slots (enrollment_id, day_type, period_number) values ${slots
      .map(([day, period]) => `(${literal(enrollmentId)}, ${literal(day)}, ${period})`).join(', ')}`)
  }
  await quietly(backend, pgStatements, [
    `insert into class_enrollments (id, student_id, class_id, academic_term, active${lite.columns})
     values (${literal(enrollmentId)}, ${literal(studentId)}, ${literal(classFixture.classId)}, ${literal(term)}, ${active ? 1 : 0}${lite.values})`,
    `insert into class_enrollment_meeting_slots (id, enrollment_id, day_type, period_number) values ${slots
      .map(([day, period]) => `(${literal(randomUUID())}, ${literal(enrollmentId)}, ${literal(day)}, ${period})`).join(', ')}`,
  ])
  return enrollmentId
}

/** A class plus enrollments for each student, all on the class's default slots. */
export async function sharedClass(backend: ScenarioBackend, options: ClassOptions, studentIds: string[]): Promise<ClassFixture> {
  const fixture = await addClass(backend, { ...options, status: 'active' })
  for (const studentId of studentIds) await enroll(backend, studentId, fixture, options.slots, { term: options.term })
  if (options.status && options.status !== 'active') await setClassStatus(backend, fixture.classId, options.status)
  return fixture
}

/** Changes a section's status without logging (enrollments may only be added while it is active). */
export async function setClassStatus(backend: ScenarioBackend, classId: string, status: 'active' | 'archived'): Promise<void> {
  await quietly(
    backend,
    [`update public.classes set status = ${literal(status)} where id = ${literal(classId)}`],
    [`update classes set status = ${literal(status)} where id = ${literal(classId)}`],
  )
}

/** Sets enrollment activity for one student without logging. */
export async function setEnrollmentsActive(backend: ScenarioBackend, studentId: string, active: boolean): Promise<void> {
  await quietly(
    backend,
    [`update public.class_enrollments set active = ${literal(active)} where student_id = ${literal(studentId)}`],
    [`update class_enrollments set active = ${active ? 1 : 0} where student_id = ${literal(studentId)}`],
  )
}

/**
 * Replaces a share token with a known value without logging. Tokens are
 * random per backend, and call labels (which include the arguments) are
 * compared verbatim, so later calls must use the same token on both backends.
 */
export async function pinShareToken(backend: ScenarioBackend, ownerId: string, token: string): Promise<void> {
  await quietly(
    backend,
    [`update public.schedule_share_links set token = ${literal(token)} where owner_id = ${literal(ownerId)}`],
    [`update schedule_share_links set token = ${literal(token)} where owner_id = ${literal(ownerId)}`],
  )
}

/** Sets a profile's directory privacy without logging. */
export async function setPrivacy(backend: ScenarioBackend, userId: string, privacy: 'private' | 'classmates' | 'school'): Promise<void> {
  await quietly(
    backend,
    [`update public.profiles set privacy_setting = ${literal(privacy)} where id = ${literal(userId)}`],
    [`update profiles set privacy_setting = ${literal(privacy)} where id = ${literal(userId)}`],
  )
}

/** Privileged single-statement update on both backends (Postgres `$n`, SQLite `?` placeholders). */
export async function exec(backend: ScenarioBackend, pg: string, sqlite: string, params: unknown[] = []): Promise<void> {
  await backend.sql({ pg, sqlite }, params)
}

/** An ISO timestamp `days` days before the current time. */
export function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString()
}
