import type { ClassMemberResult, ClassSearchResult, MeetingSlot, Profile, ScheduleEnrollment } from './domain'

const now = new Date().toISOString()

export const demoProfile: Profile = {
  id: '00000000-0000-4000-8000-000000000001',
  full_name: 'Jordan Smith',
  grade: 11,
  privacy_setting: 'classmates',
  onboarding_completed: true,
  students_visited_at: null,
  created_at: now,
  updated_at: now,
}

function bothDays(period: number): MeetingSlot[] {
  return [{ day_type: 'A', period_number: period }, { day_type: 'B', period_number: period }]
}

export const demoEnrollments: ScheduleEnrollment[] = [
  ['1', 'AP Language', 'Carter', bothDays(1), false],
  ['2', 'Academic Chemistry', 'Patel', bothDays(2), false],
  ['3', 'Honors Algebra 2', 'Rivera', bothDays(3), false],
  ['4', 'AP US History', 'Johnson', [...bothDays(4), ...bothDays(5)], true],
  ['5', 'Honors Spanish 3', 'Lopez', bothDays(7), false],
  ['6', 'Wind Ensemble', 'Kim', [{ day_type: 'A', period_number: 8 }], false],
  ['7', 'Lunch', 'N/A', bothDays(6), false],
  ['8', 'Physical Education', 'Novak', [{ day_type: 'B', period_number: 8 }], false],
].map(([id, courseName, teacherLastName, slots, isDouble]) => ({
  id: `10000000-0000-4000-8000-00000000000${id}`,
  class_id: `20000000-0000-4000-8000-00000000000${id}`,
  student_id: demoProfile.id,
  academic_term: 'full_year',
  active: true,
  created_at: now,
  updated_at: now,
  meeting_slots: slots as Array<{ day_type: 'A' | 'B'; period_number: number }>,
  class: {
    id: `20000000-0000-4000-8000-00000000000${id}`,
    course_name_id: `30000000-0000-4000-8000-00000000000${id}`,
    course_name: courseName as string,
    teacher_last_name: teacherLastName as string,
    default_academic_term: 'full_year',
    is_double_period: isDouble as boolean,
    meeting_slots: slots as Array<{ day_type: 'A' | 'B'; period_number: number }>,
  },
}))

/** Sections Jordan is not in, for the class browser. */
export const demoCatalog: ClassSearchResult[] = ([
  ['Academic Biology', 'Nguyen', 2], ['Academic Biology', 'Nguyen', 5], ['Academic Biology', 'Weiss', 7],
  ['AP Biology', 'Weiss', 3], ['AP Computer Science A', 'Okafor', 1], ['AP Computer Science A', 'Okafor', 8],
  ['AP Psychology', 'Brandt', 4], ['Ceramics 1', 'Moreau', 9], ['Honors Algebra 2', 'Rivera', 6],
  ['Honors Algebra 2', 'Sato', 2], ['Honors Precalculus', 'Sato', 4], ['Journalism', 'Carter', 9],
  ['Marketing', 'Doyle', 5], ['Orchestra', 'Kim', 7],
] satisfies Array<[string, string, number]>).map(([courseName, teacher, period], index) => ({
  id: `21000000-0000-4000-8000-0000000000${String(index + 10)}`,
  course_name_id: `31000000-0000-4000-8000-${courseName}`,
  course_name: courseName,
  teacher_last_name: teacher,
  default_academic_term: 'full_year',
  is_double_period: false,
  meeting_slots: bothDays(period),
  score: 50 - index,
}))

export const demoMembers: ClassMemberResult[] = ([
  ['Alex Morgan', 11, true], ['Dev Anand', 11, true], ['Lena Park', 10, true], ['Maya Torres', 11, false],
  ['Sam Rivera', 10, true], ['Taylor Reed', 11, true], ['Theo Walsh', 12, false],
] satisfies Array<[string, number, boolean]>).map(([fullName, grade, visible], index) => ({
  student_id: `40000000-0000-4000-8000-00000000000${index + 1}`,
  full_name: fullName,
  grade: grade as ClassMemberResult['grade'],
  privacy_setting: visible ? 'classmates' : 'private',
  can_view_schedule: visible,
}))
