import seed from '../../../src/db/migrations/0003_seed'
import type { CourseRecord, Grade } from '../../../src/functions/scheduleImport/core'

/**
 * Inputs for the course-matching golden test: the seeded course catalogue
 * (with a few aliases added) and screenshot course names of every kind the
 * matcher treats differently.
 */

/** Every active course name in the seed migration. */
export function seededCatalog(): CourseRecord[] {
  const rows = [...seed.matchAll(/\('([0-9a-f-]{36})', '((?:[^']|'')+)', '(?:[^']|'')+', 'active'/g)]
  return rows.map((match, index) => {
    const name = match[2].replace(/''/g, "'")
    return {
      id: match[1],
      name,
      term_policy: 'full_year',
      // Every seventh course gets aliases, so the alias path is exercised.
      aliases: index % 7 === 0 ? [`${name} (S1)`, name.replace(/\band\b/gi, '&').toUpperCase()] : [],
    }
  })
}

export const SOURCES: string[] = [
  // Names as the portal prints them.
  'AP Biology (CHS)', 'Hon English 10', 'Acad Chemistry', 'Pre-Calc Hon', 'Amer History', 'Spanish 3', 'Health/PE 10',
  'Health & P.E. 9', 'Health and Physical Education', 'Comp Sci Principles', 'AP Comp Sci A', 'Mod World History',
  'Bio Hon', 'Chem Acad', 'Environment Science', 'AP Lang', 'AP Calc BC', 'Calc 3', 'Precalc', 'Pre Calc', 'Algebra 2',
  'Geometry', 'English 9', 'English 12 (FY)', 'Gym', 'Lunch', 'Lunch - NAI', 'Lunch NASH', 'Study Hall', 'Study Hall - NASH',
  'Study Hall NAI (Sem 1)', 'Wellness for Life (S2) 3', 'Honors Music Production 3', 'Business Communications', 'Business Mgmt',
  // Cut off by the portal.
  'Honors Music Prod...', 'Business Comm…', 'AP Environmental Sci....', 'Intro to Engin...', 'Hon...', 'A...',
  // Exact catalogue names in other spellings.
  'ap biology', 'AP  BIOLOGY', '  Physics  ', 'physics', 'P.H.Y.S.I.C.S',
  // Ambiguous, unknown and degenerate input.
  'Art', 'Music', 'Science', 'Math', 'History', 'Counselor', 'Homeroom', 'Advisory', 'Zzyzx Studies', 'x', '', '   ', '()', '(S1)',
  // Accents, symbols and long input.
  'Français 2', 'Español III', 'Señor Lab', 'Chem & Bio', 'Art/Design', `Introduction ${'very '.repeat(20)}long course`,
]

export const GRADES: (Grade | undefined)[] = [undefined, 9, 12]

export function caseKey(source: string, grade: Grade | undefined): string {
  return `${grade ?? 'none'}|${source}`
}

/** What the test compares: the decision, the chosen course, the exact score, and the alternatives in order. */
export function summarize(match: { kind: string; course: CourseRecord | null; score: number; alternatives: CourseRecord[] }) {
  return { kind: match.kind, course: match.course?.id ?? null, score: match.score, alternatives: match.alternatives.map((course) => course.id) }
}
