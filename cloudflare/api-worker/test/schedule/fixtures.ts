import type { ScenarioBackend, TestUser } from '../support/scenario'

/**
 * Shared helpers for the schedule scenarios. Catalogue ids differ per
 * backend, so courses are looked up by normalized name; sections are created
 * through the API by an organizer account so both backends log the same
 * events.
 */

export type Slot = { day_type: 'A' | 'B'; period_number: number }

export function slots(...codes: string[]): Slot[] {
  return codes.map((code) => ({ day_type: code[0] as 'A' | 'B', period_number: Number(code.slice(1)) }))
}

export async function courseId(backend: ScenarioBackend, normalizedName: string): Promise<string> {
  const rows = await backend.sql<{ id: string }>(
    { pg: 'select id::text as id from public.course_names where normalized_name = $1', sqlite: 'select id from course_names where normalized_name = ?' },
    [normalizedName],
  )
  if (rows.length !== 1) throw new Error(`course ${normalizedName} not found`)
  return rows[0].id
}

export async function classOfEnrollment(backend: ScenarioBackend, enrollmentId: string): Promise<string> {
  const rows = await backend.sql<{ class_id: string }>(
    { pg: 'select class_id::text as class_id from public.class_enrollments where id = $1', sqlite: 'select class_id from class_enrollments where id = ?' },
    [enrollmentId],
  )
  return rows[0].class_id
}

export interface SectionInput {
  course: string
  teacher: string
  term: 'full_year' | 'semester_1' | 'semester_2'
  slots: Slot[]
}

/**
 * Creates (or reuses) a section through `create_class_and_enroll` as the
 * organizer, then drops the organizer's enrollment. Returns the class id.
 */
export async function section(backend: ScenarioBackend, organizer: TestUser, input: SectionInput): Promise<string> {
  const enrollmentId = await backend.as(organizer).rpc<string>('create_class_and_enroll', {
    p_course_name_id: await courseId(backend, input.course),
    p_new_course_name: null,
    p_teacher_last_name: input.teacher,
    p_academic_term: input.term,
    p_is_double_period: input.slots.length > 2 || new Set(input.slots.map((slot) => slot.day_type)).size < input.slots.length,
    p_meeting_slots: input.slots,
    p_confirmed_no_course_match: false,
  })
  const classId = await classOfEnrollment(backend, enrollmentId)
  await backend.as(organizer).rpc('remove_enrollment', { p_enrollment_id: enrollmentId })
  return classId
}

const EVENT_COLUMNS = 'e.event_type, e.log_category, e.actor_user_id, e.subject_user_id, e.target_type, e.target_id, e.result, e.metadata, e.actor_name, e.subject_name'

/**
 * Activity-log rows (except account creation), in an order that does not
 * depend on random ids: rows written by one call share a timestamp.
 */
export const EVENTS = {
  pg: `select ${EVENT_COLUMNS} from public.event_logs e
       left join public.classes c on e.target_type = 'class' and c.id::text = e.target_id
       where e.event_type not in ('redundant_logs_pruned', 'account_created')
       order by e.created_at, e.event_type, e.subject_user_id nulls first, c.default_academic_term nulls first,
         coalesce(e.metadata ->> 'enrollment_academic_term', ''), coalesce(e.metadata ->> 'course_name', ''),
         coalesce(e.metadata ->> 'teacher_last_name', '')`,
  sqlite: `select ${EVENT_COLUMNS} from event_logs e
       left join classes c on e.target_type = 'class' and c.id = e.target_id
       where e.event_type not in ('redundant_logs_pruned', 'account_created')
       order by e.created_at, e.event_type, e.subject_user_id nulls first, c.default_academic_term nulls first,
         coalesce(e.metadata ->> 'enrollment_academic_term', ''), coalesce(e.metadata ->> 'course_name', ''),
         coalesce(e.metadata ->> 'teacher_last_name', '')`,
}

/** Schedule history rows in a deterministic order. */
export const HISTORY = {
  pg: `select student_id, action::text as action, previous_value, new_value, changed_by from public.schedule_change_history
       order by created_at, student_id, action::text, coalesce(new_value ->> 'academic_term', previous_value ->> 'academic_term'),
         coalesce(new_value ->> 'course_name', previous_value ->> 'course_name')`,
  sqlite: `select student_id, "action" as action, previous_value, new_value, changed_by from schedule_change_history
       order by created_at, student_id, "action", coalesce(new_value ->> 'academic_term', previous_value ->> 'academic_term'),
         coalesce(new_value ->> 'course_name', previous_value ->> 'course_name')`,
}

/** One student's enrollments with their own slots, as `term:active:course:slots`. */
export async function schedule(backend: ScenarioBackend, student: TestUser): Promise<string[]> {
  const rows = await backend.inspect<{ entry: string }>(`schedule of ${student.name}`, {
    pg: `select e.academic_term::text || ':' || (case when e.active then 'active' else 'inactive' end) || ':' || cn.name || ':' || c.teacher_last_name || ':'
              || coalesce((select string_agg(s.day_type::text || s.period_number::text, ',' order by s.day_type, s.period_number)
                           from public.class_enrollment_meeting_slots s where s.enrollment_id = e.id), '') as entry
         from public.class_enrollments e join public.classes c on c.id = e.class_id join public.course_names cn on cn.id = c.course_name_id
         where e.student_id = $1 order by 1`,
    sqlite: `select e.academic_term || ':' || (case when e.active = 1 then 'active' else 'inactive' end) || ':' || cn.name || ':' || c.teacher_last_name || ':'
              || coalesce((select group_concat(x.code, ',') from (select s.day_type || s.period_number as code
                           from class_enrollment_meeting_slots s where s.enrollment_id = e.id order by s.day_type, s.period_number) x), '') as entry
         from class_enrollments e join classes c on c.id = e.class_id join course_names cn on cn.id = c.course_name_id
         where e.student_id = ? order by 1`,
  }, [student.id])
  return rows.map((row) => row.entry)
}

/** Default slots of the sections of one course, as `term:teacher:double:slots`. */
export async function sections(backend: ScenarioBackend, normalizedCourse: string): Promise<string[]> {
  const rows = await backend.inspect<{ entry: string }>(`sections of ${normalizedCourse}`, {
    pg: `select c.default_academic_term::text || ':' || c.teacher_last_name || ':' || c.normalized_teacher_last_name || ':' || c.status::text || ':'
              || (case when c.is_double_period then 'double' else 'single' end) || ':'
              || coalesce((select string_agg(s.day_type::text || s.period_number::text, ',' order by s.day_type, s.period_number)
                           from public.class_meeting_slots s where s.class_id = c.id), '') as entry
         from public.classes c join public.course_names cn on cn.id = c.course_name_id where cn.normalized_name = $1 order by 1`,
    sqlite: `select c.default_academic_term || ':' || c.teacher_last_name || ':' || c.normalized_teacher_last_name || ':' || c.status || ':'
              || (case when c.is_double_period = 1 then 'double' else 'single' end) || ':'
              || coalesce((select group_concat(x.code, ',') from (select s.day_type || s.period_number as code
                           from class_meeting_slots s where s.class_id = c.id order by s.day_type, s.period_number) x), '') as entry
         from classes c join course_names cn on cn.id = c.course_name_id where cn.normalized_name = ? order by 1`,
  }, [normalizedCourse])
  return rows.map((row) => row.entry)
}
