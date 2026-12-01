import type { ScenarioBackend, TestUser } from '../support/scenario'

/**
 * Classes and enrollments for the access scenarios, written directly into
 * both databases. The enrollment functions belong to another domain; the
 * visibility rules only read these tables.
 *
 * On Postgres everything is inserted in one `do` block, so the deferred
 * schedule validation sees the final rows, with activity logging switched
 * off. The enrollment trigger copies the class's default slots; a custom
 * pattern replaces them. On SQLite the same final rows are inserted
 * explicitly.
 */

export type DayType = 'A' | 'B'
export type AcademicTerm = 'full_year' | 'semester_1' | 'semester_2'
export type TermPolicy = 'full_year' | 'semester' | 'flexible_attendance' | 'sectioned_attendance' | 'lunch' | 'variable_credit' | 'versioned'

export interface Slot {
  day: DayType
  period: number
}

export interface CourseFixture {
  id: string
  /** Already in display form, for example `Access Biology`. */
  name: string
  termPolicy?: TermPolicy
}

export interface ClassFixture {
  id: string
  courseId: string
  /** A single capitalized word, which teacher normalization keeps unchanged. */
  teacher: string
  term?: AcademicTerm
  status?: 'active' | 'archived'
  doublePeriod?: boolean
  slots: Slot[]
}

export interface EnrollmentFixture {
  id: string
  student: TestUser | string
  classId: string
  term?: AcademicTerm
  active?: boolean
  /** The student's own pattern; defaults to the class's slots. */
  slots?: Slot[]
}

export interface Arrangement {
  courses?: CourseFixture[]
  classes?: ClassFixture[]
  enrollments?: EnrollmentFixture[]
}

/** Deterministic ids: `id('c', 1)` is `00000000-0000-4000-8000-c00000000001`. */
export function fixtureId(prefix: 'a' | 'b' | 'c' | 'e', index: number): string {
  return `00000000-0000-4000-8000-${prefix}${String(index).padStart(11, '0')}`
}

function studentId(student: TestUser | string): string {
  return typeof student === 'string' ? student : student.id
}

/** A SQL literal for a fixture value (fixtures are constants written in this file's callers, never user input). */
function literal(value: string | number | boolean): string {
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return `'${value.replace(/'/g, "''")}'`
}

function postgresArrangement(arrangement: Arrangement): string {
  const statements: string[] = [`perform set_config('app.suppress_event_logs', 'on', true);`]
  for (const course of arrangement.courses ?? []) {
    statements.push(`insert into public.course_names (id, name, normalized_name, source, term_policy) values (${literal(course.id)}, ${literal(course.name)}, ${literal(course.name.toLowerCase())}, 'admin', ${literal(course.termPolicy ?? 'full_year')}::public.course_term_policy);`)
  }
  for (const record of arrangement.classes ?? []) {
    statements.push(`insert into public.classes (id, course_name_id, teacher_last_name, default_academic_term, is_double_period, status) values (${literal(record.id)}, ${literal(record.courseId)}, ${literal(record.teacher)}, ${literal(record.term ?? 'full_year')}::public.academic_term, ${literal(record.doublePeriod ?? false)}, ${literal(record.status ?? 'active')}::public.class_status);`)
    for (const slot of record.slots) {
      statements.push(`insert into public.class_meeting_slots (class_id, day_type, period_number) values (${literal(record.id)}, ${literal(slot.day)}::public.day_type, ${slot.period});`)
    }
  }
  for (const enrollment of arrangement.enrollments ?? []) {
    statements.push(`insert into public.class_enrollments (id, student_id, class_id, academic_term, active) values (${literal(enrollment.id)}, ${literal(studentId(enrollment.student))}, ${literal(enrollment.classId)}, ${literal(enrollment.term ?? 'full_year')}::public.academic_term, ${literal(enrollment.active ?? true)});`)
    if (enrollment.slots) {
      statements.push(`delete from public.class_enrollment_meeting_slots where enrollment_id = ${literal(enrollment.id)};`)
      for (const slot of enrollment.slots) {
        statements.push(`insert into public.class_enrollment_meeting_slots (enrollment_id, day_type, period_number) values (${literal(enrollment.id)}, ${literal(slot.day)}::public.day_type, ${slot.period});`)
      }
    }
  }
  return `do $fixture$ begin\n${statements.join('\n')}\nend $fixture$;`
}

async function sqliteArrangement(backend: ScenarioBackend, arrangement: Arrangement): Promise<void> {
  const run = (sqlite: string, params: unknown[]) => backend.sql({ pg: 'select 1', sqlite }, params)
  const classSlots = new Map<string, Slot[]>()
  for (const course of arrangement.courses ?? []) {
    await run(
      `INSERT INTO course_names (id, name, normalized_name, source, term_policy) VALUES (?, ?, ?, 'admin', ?)`,
      [course.id, course.name, course.name.toLowerCase(), course.termPolicy ?? 'full_year'],
    )
  }
  for (const record of arrangement.classes ?? []) {
    classSlots.set(record.id, record.slots)
    await run(
      `INSERT INTO classes (id, course_name_id, teacher_last_name, normalized_teacher_last_name, default_academic_term, is_double_period, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [record.id, record.courseId, record.teacher, record.teacher.toLowerCase(), record.term ?? 'full_year', record.doublePeriod ? 1 : 0, record.status ?? 'active'],
    )
    for (const slot of record.slots) {
      await run('INSERT INTO class_meeting_slots (class_id, day_type, period_number) VALUES (?, ?, ?)', [record.id, slot.day, slot.period])
    }
  }
  for (const enrollment of arrangement.enrollments ?? []) {
    await run(
      'INSERT INTO class_enrollments (id, student_id, class_id, academic_term, active) VALUES (?, ?, ?, ?, ?)',
      [enrollment.id, studentId(enrollment.student), enrollment.classId, enrollment.term ?? 'full_year', enrollment.active === false ? 0 : 1],
    )
    const slots = enrollment.slots ?? classSlots.get(enrollment.classId) ?? await existingClassSlots(backend, enrollment.classId)
    for (const slot of slots) {
      await run('INSERT INTO class_enrollment_meeting_slots (enrollment_id, day_type, period_number) VALUES (?, ?, ?)', [enrollment.id, slot.day, slot.period])
    }
  }
}

async function existingClassSlots(backend: ScenarioBackend, classId: string): Promise<Slot[]> {
  const rows = await backend.sql<{ day: DayType; period: number }>(
    { pg: 'select 1', sqlite: 'SELECT day_type AS day, period_number AS period FROM class_meeting_slots WHERE class_id = ?' },
    [classId],
  )
  return rows.map((row) => ({ day: row.day, period: row.period }))
}

/** Inserts courses, classes with their meeting slots, and enrollments with their slots on the current backend. */
export async function arrange(backend: ScenarioBackend, arrangement: Arrangement): Promise<void> {
  if (backend.kind === 'oracle') {
    await backend.sql({ pg: postgresArrangement(arrangement), sqlite: '' })
  } else {
    await sqliteArrangement(backend, arrangement)
  }
}

/** Runs one fixture change on both databases with activity logging off on Postgres (the port's raw SQL logs nothing). */
export async function fixtureSql(backend: ScenarioBackend, statements: { pg: string; sqlite: string }, params: unknown[] = []): Promise<void> {
  if (backend.kind === 'oracle') {
    await backend.sql({ pg: `do $fixture$ begin perform set_config('app.suppress_event_logs', 'on', true); ${statements.pg} end $fixture$;`, sqlite: '' })
  } else {
    await backend.sql(statements, params)
  }
}

/** Sets a student's privacy directly, as an out-of-band fixture change. */
export async function setPrivacy(backend: ScenarioBackend, user: TestUser, privacy: 'private' | 'classmates' | 'school'): Promise<void> {
  await fixtureSql(backend, {
    pg: `update public.profiles set privacy_setting = ${literal(privacy)}::public.privacy_setting where id = ${literal(user.id)};`,
    sqlite: 'UPDATE profiles SET privacy_setting = ? WHERE id = ?',
  }, [privacy, user.id])
}

/** Suspends or reinstates an account directly. */
export async function setSuspended(backend: ScenarioBackend, user: TestUser, suspended: boolean): Promise<void> {
  await fixtureSql(backend, {
    pg: suspended
      ? `update private.account_moderation set suspended_at = now(), suspension_reason = 'Fixture' where user_id = ${literal(user.id)};`
      : `update private.account_moderation set suspended_at = null, suspension_reason = null where user_id = ${literal(user.id)};`,
    sqlite: suspended
      ? `UPDATE account_moderation SET suspended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), suspension_reason = 'Fixture' WHERE user_id = ?`
      : 'UPDATE account_moderation SET suspended_at = NULL, suspension_reason = NULL WHERE user_id = ?',
  }, [user.id])
}

/** Marks an account deleted directly. */
export async function setDeleted(backend: ScenarioBackend, user: TestUser): Promise<void> {
  await fixtureSql(backend, {
    pg: `update private.account_moderation set deleted_at = now() where user_id = ${literal(user.id)};`,
    sqlite: `UPDATE account_moderation SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE user_id = ?`,
  }, [user.id])
}

/** Activates or deactivates one enrollment directly. */
export async function setEnrollmentActive(backend: ScenarioBackend, enrollmentId: string, active: boolean): Promise<void> {
  await fixtureSql(backend, {
    pg: `update public.class_enrollments set active = ${literal(active)} where id = ${literal(enrollmentId)};`,
    sqlite: 'UPDATE class_enrollments SET active = ? WHERE id = ?',
  }, [active ? 1 : 0, enrollmentId])
}

/** The slot list for a class meeting on both days at one period. */
export function everyDay(period: number): Slot[] {
  return [{ day: 'A', period }, { day: 'B', period }]
}
