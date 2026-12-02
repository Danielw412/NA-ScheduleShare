import { expect, test } from 'vitest'
import { expandScheduleEngineFlexibleSections } from '../../src/domain/schedule-engine/workerInput'
import { Oracle } from '../support/oracle'
import { scenario } from '../support/scenario'
import { courseId, section, slots } from '../schedule/fixtures'
import { enroll, engineWorld } from './fixtures'

/**
 * Flexible-attendance expansion of the worker input, ported from
 * supabase/tests/database/schedule_engine_flexible_patterns.test.sql.
 */

type Section = Record<string, unknown> & { class_id: string; academic_term: string; meeting_slots: { day_type: string; period_number: number }[] }

/** The synthetic payload of the pgTAP test. */
const PAYLOAD = {
  job: { id: 'test-job' },
  available_sections: [
    { course_id: 'study-course', course_name: 'Study Hall - NASH', course_term_policy: 'flexible_attendance', class_id: 'study-p3', teacher_last_name: 'N/A', default_academic_term: 'semester_1', academic_term: 'semester_1', is_double_period: false, meeting_slots: slots('A3', 'B3'), active_enrollment_count: 0, pattern_source: 'section_default' },
    { course_id: 'study-course', course_name: 'Study Hall - NASH', course_term_policy: 'flexible_attendance', class_id: 'study-p7', teacher_last_name: 'N/A', default_academic_term: 'full_year', academic_term: 'full_year', is_double_period: false, meeting_slots: slots('B7'), active_enrollment_count: 0, pattern_source: 'section_default' },
    { course_id: 'gym-course', course_name: 'Gym', course_term_policy: 'flexible_attendance', class_id: 'gym-p3', teacher_last_name: 'Winters', default_academic_term: 'full_year', academic_term: 'full_year', is_double_period: false, meeting_slots: slots('B3'), active_enrollment_count: 1, pattern_source: 'section_default' },
    { course_id: 'gym-course', course_name: 'Gym', course_term_policy: 'flexible_attendance', class_id: 'gym-p3', teacher_last_name: 'Winters', default_academic_term: 'full_year', academic_term: 'full_year', is_double_period: false, meeting_slots: slots('B3'), active_enrollment_count: 4, pattern_source: 'existing_enrollment' },
    { course_id: 'calc-course', course_name: 'AP Calculus AB', course_term_policy: 'full_year', class_id: 'calc-p2', teacher_last_name: 'Solenday', default_academic_term: 'full_year', academic_term: 'full_year', is_double_period: false, meeting_slots: slots('A2', 'B2'), active_enrollment_count: 0, pattern_source: 'section_default' },
  ],
}

test('expansion generates every legal flexible pattern once (pgTAP assertions)', () => {
  const expanded = expandScheduleEngineFlexibleSections(PAYLOAD) as { job: { id: string }; available_sections: Section[] }
  const sections = expanded.available_sections
  const matching = (classId: string, term?: string, codes?: string[]) => sections.filter((entry) => entry.class_id === classId
    && (term === undefined || entry.academic_term === term)
    && (codes === undefined || JSON.stringify(entry.meeting_slots) === JSON.stringify(slots(...codes))))

  expect(expanded.job.id).toBe('test-job')
  expect(sections).toHaveLength(15)
  expect(matching('study-p3')).toHaveLength(5)
  expect(matching('study-p3', 'full_year', ['A3'])).toHaveLength(1)
  expect(matching('study-p3', 'full_year', ['B3'])).toHaveLength(1)
  expect(matching('study-p3', 'semester_1', ['A3', 'B3'])).toHaveLength(1)
  expect(matching('study-p3', 'semester_2', ['A3', 'B3'])).toHaveLength(1)
  expect(matching('study-p3').flatMap((entry) => entry.meeting_slots).every((slot) => slot.period_number === 3)).toBe(true)
  expect(matching('study-p7')).toHaveLength(5)
  expect(matching('study-p7', 'semester_2', ['A7', 'B7'])).toHaveLength(1)
  expect(matching('gym-p3')).toHaveLength(4)
  expect(matching('gym-p3', 'full_year', ['B3'])[0]).toMatchObject({ active_enrollment_count: 4, pattern_source: 'existing_enrollment' })
  expect(matching('calc-p2')).toEqual([PAYLOAD.available_sections[4]])
  const keys = sections.map((entry) => `${String(entry.course_id)}|${entry.class_id}|${entry.academic_term}|${JSON.stringify(entry.meeting_slots)}`)
  expect(new Set(keys).size).toBe(keys.length)
  const flexible = sections.filter((entry) => entry.course_term_policy === 'flexible_attendance')
  const everyDaySamePeriod = (entry: Section) => entry.meeting_slots.length === 2
    && entry.meeting_slots.some((slot) => slot.day_type === 'A') && entry.meeting_slots.some((slot) => slot.day_type === 'B')
    && entry.meeting_slots[0].period_number === entry.meeting_slots[1].period_number
  expect(flexible.filter((entry) => entry.academic_term === 'full_year' && !(entry.meeting_slots.length === 1
    || (['study hall', 'study hall - nai', 'study hall - nash'].includes(String(entry.course_name).toLowerCase()) && everyDaySamePeriod(entry))))).toEqual([])
  expect(flexible.filter((entry) => String(entry.course_name).toLowerCase() === 'study hall - nash' && entry.academic_term === 'full_year' && everyDaySamePeriod(entry))).toHaveLength(2)
  expect(flexible.filter((entry) => entry.academic_term !== 'full_year' && !everyDaySamePeriod(entry))).toEqual([])
  expect(expandScheduleEngineFlexibleSections({ available_sections: {} }).available_sections).toEqual([])
})

const oracleEnabled = process.env.ORACLE !== '0'

test.runIf(oracleEnabled)('expansion matches private.expand_schedule_engine_flexible_sections exactly', async () => {
  const oracle = await Oracle.open()
  try {
    const malformed = {
      job: { id: 'other' },
      available_sections: [
        { course_id: 'x', course_name: 'Study Hall', course_term_policy: 'flexible_attendance', class_id: 'x1', academic_term: 'full_year', meeting_slots: [{ day_type: 'A', period_number: '4' }, { period_number: 12 }, 5, { day_type: 'B', period_number: 4 }], active_enrollment_count: 'many', pattern_source: 'existing_enrollment', extra: { kept: [1, null] } },
        { course_id: 'x', course_name: 'Study Hall', course_term_policy: 'flexible_attendance', class_id: 'x1', academic_term: 'full_year', meeting_slots: [{ day_type: 'A', period_number: 4 }], active_enrollment_count: 2 },
        { course_id: 'y', course_name: 'Ünïcode Course', course_term_policy: 'flexible_attendance', class_id: 'y1', teacher_last_name: 'Zed', meeting_slots: [{ day_type: 'B', period_number: 9 }] },
        { course_id: 'y', course_name: 'Ünïcode Course', class_id: 'y2', teacher_last_name: 'Abe' },
      ],
    }
    for (const payload of [PAYLOAD, malformed, { available_sections: {} }, { other: true }]) {
      const rows = await oracle.sql<{ result: unknown }>('select private.expand_schedule_engine_flexible_sections($1::jsonb) as result', [JSON.stringify(payload)])
      expect(expandScheduleEngineFlexibleSections(JSON.parse(JSON.stringify(payload)))).toEqual(rows[0].result)
    }
  } finally {
    await oracle.close()
  }
})

scenario('the worker input expands Study Hall and Gym sections into their legal patterns', async (backend) => {
  const { organizer, owner, other, enrollments, classes } = await engineWorld(backend)
  const studyHall = await courseId(backend, 'study hall - nash')
  await section(backend, organizer, { course: 'study hall - nash', teacher: 'N/A', term: 'semester_1', slots: slots('A8', 'B8') })
  // A second student attends Gym on B days, so two observed patterns exist next to the section default.
  await enroll(backend, other, classes.gym, 'full_year', slots('B5'))
  const jobId = await backend.as(owner).rpc<string>('create_schedule_engine_job', {
    p_replacements: { enrollment_ids: [enrollments.chemistry], replacement_course_ids: [studyHall] }, p_email_notification: false,
  })
  await backend.service.rpc('claim_next_schedule_engine_job', { p_worker_id: 'worker-one' })
  const input = await backend.service.rpc<{ available_sections: Section[] }>('get_schedule_engine_worker_input', { p_job_id: jobId, p_worker_id: 'worker-one' })
  const study = input.available_sections.filter((entry) => entry.course_name === 'Study Hall - NASH')
  expect(study.map((entry) => `${entry.academic_term}:${entry.meeting_slots.map((slot) => slot.day_type + slot.period_number).join(',')}`)).toEqual([
    'full_year:A8,B8', 'full_year:A8', 'full_year:B8', 'semester_1:A8,B8', 'semester_2:A8,B8',
  ])
  const gym = input.available_sections.filter((entry) => entry.class_id === classes.gym)
  expect(gym.map((entry) => `${entry.academic_term}:${entry.meeting_slots.map((slot) => slot.day_type + slot.period_number).join(',')}:${String(entry.pattern_source)}:${String(entry.active_enrollment_count)}`)).toEqual([
    'full_year:A5:existing_enrollment:1', 'full_year:B5:existing_enrollment:1', 'semester_1:A5,B5:section_default:2', 'semester_2:A5,B5:section_default:0',
  ])
})
