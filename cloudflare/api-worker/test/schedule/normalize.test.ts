import { describe, expect, test } from 'vitest'
import { ApiError } from '../../src/core/errors'
import { normalizeCourseDisplay, normalizeCourseMatch } from '../../src/domain/catalog/courses'
import { normalizeTeacherLastName } from '../../src/domain/schedule/teacher'
import { Oracle } from '../support/oracle'

function outcome(run: () => string): string {
  try {
    return run()
  } catch (error) {
    if (error instanceof ApiError) return `ERROR ${error.code} ${error.message}`
    throw error
  }
}

describe('normalizeCourseDisplay', () => {
  test('trims spaces and collapses Postgres whitespace without changing case', () => {
    expect(normalizeCourseDisplay('  AP   biology ')).toBe('AP biology')
    expect(normalizeCourseDisplay('a\tb\nc\r\nd')).toBe('a b c d')
    expect(normalizeCourseDisplay(null)).toBe('')
    expect(normalizeCourseDisplay(undefined)).toBe('')
    // trim() removes spaces only, so a leading tab becomes one leading space.
    expect(normalizeCourseDisplay('\tGym')).toBe(' Gym')
    // Postgres \s does not include the no-break spaces or U+FEFF, but does include U+2003 and U+0085.
    expect(normalizeCourseDisplay('a b')).toBe('a b')
    expect(normalizeCourseDisplay('a b﻿c')).toBe('a b﻿c')
    expect(normalizeCourseDisplay('a \u0085b')).toBe('a b')
  })
})

describe('normalizeCourseMatch', () => {
  test('turns whole-word roman numerals into digits', () => {
    expect(normalizeCourseMatch('Spanish II')).toBe('spanish 2')
    expect(normalizeCourseMatch('French   IV Honors')).toBe('french 4 honors')
    expect(normalizeCourseMatch('Latin VIII')).toBe('latin 8')
    expect(normalizeCourseMatch('v i')).toBe('5 1')
    expect(normalizeCourseMatch('AP English Language')).toBe('ap language')
    expect(normalizeCourseMatch(' ap  english language ')).toBe('ap language')
  })

  test('leaves numerals inside words alone (letters, digits and underscore are word characters)', () => {
    expect(normalizeCourseMatch('Civics')).toBe('civics')
    expect(normalizeCourseMatch('a_ii')).toBe('a_ii')
    expect(normalizeCourseMatch('iié')).toBe('iié')
    expect(normalizeCourseMatch('éi')).toBe('éi')
    expect(normalizeCourseMatch('1i')).toBe('1i')
    // Punctuation is a word boundary.
    expect(normalizeCourseMatch('Chemistry-II')).toBe('chemistry-2')
    expect(normalizeCourseMatch('(iii)')).toBe('(3)')
  })
})

describe('normalizeTeacherLastName', () => {
  test('keeps a single name and reduces "First Last" to the last name', () => {
    expect(normalizeTeacherLastName('  Smith ')).toBe('Smith')
    expect(normalizeTeacherLastName('José   García')).toBe('García')
    expect(normalizeTeacherLastName("o'brien-smith")).toBe("o'brien-smith")
    expect(normalizeTeacherLastName('Van Der Berg')).toBe('Van Der Berg')
    expect(normalizeTeacherLastName('N/A')).toBe('N/A')
  })

  test('rejects digits, commas, @, control characters, titles and lengths outside 2 to 120', () => {
    for (const input of ['Smith, Joe', 'R2D2', 'me@school', 'Mr. Smith', 'mrs smith', 'DR Who', 'Coach Carter', 'Professor X',
      'x\u0007y', 'A', '', null, 'B'.repeat(121), 'Jo A']) {
      expect(outcome(() => normalizeTeacherLastName(input)), String(input)).toBe('ERROR 23514 invalid_teacher_last_name')
    }
    // A title needs whitespace after it.
    expect(normalizeTeacherLastName('Mrsmith')).toBe('Mrsmith')
    expect(normalizeTeacherLastName('Drake')).toBe('Drake')
  })

  test('splits on Postgres whitespace only', () => {
    // A no-break space is not whitespace to Postgres: one word.
    expect(normalizeTeacherLastName('Ana Lopez')).toBe('Ana Lopez')
    // An em space is: two words.
    expect(normalizeTeacherLastName('Ana Lopez')).toBe('Lopez')
    // A leading tab becomes a leading space, which splits off an empty first word.
    expect(normalizeTeacherLastName('\tLopez')).toBe('Lopez')
  })
})

const DISPLAY_INPUTS = [
  '  Ébène  ÀB ', 'a b', 'a b', 'a\tb\nc', 'a\u000bb', 'a\u0085b', 'a b', 'a b', 'a b', 'a　b', 'a﻿b',
  '\tGym', ' \t x \t ', '', 'AP   Biology', 'straße', 'ǅemal',
]

const MATCH_INPUTS = [
  'Spanish II', 'French IV Honors', 'Latin VIII', 'v i', 'AP English Language', ' ap  english language ', 'Civics', 'a_ii', 'iié',
  'éi', '1i', 'i1', 'ii iii', 'viii', 'Chemistry-II', '(iii)', 'Ⅻ ii', 'iiß', 'ÉCOLE I', 'ix', 'xi', 'vi_', '٠i', 'i٠', 'ªi', 'ii²',
]

const TEACHER_INPUTS = [
  'Smith', '  Smith ', 'José   García', "o'brien-smith", 'Van Der Berg', 'N/A', 'Smith, Joe', 'R2D2', 'me@school', 'Mr. Smith',
  'mr smith', 'MRS Smith', 'Ms.Smith', 'Ms. Smith', 'Miss  Smith', 'Dr Who', 'dr.who', 'Prof Plum', 'Professor Plum', 'Coach Carter',
  'Mrsmith', 'Drake', 'Coaches', 'x\u0007y', 'x\u001fy', 'x\u007fy', 'x\u0085y', 'A', '', 'B'.repeat(120), 'B'.repeat(121), 'Jo A',
  'Ana Lopez', 'Ana Lopez', '\tLopez', 'Lopez\t', 'a\u000bb', 'Élodie Durand', 'ÉLODIE', 'Ms Smith', 'Ms Smith',
  '٣ Smith', 'Smith ١', 'Ｓｍｉｔｈ', 'ſmith', 'Mr　Kim',
]

describe('normalization matches the original database', () => {
  test.skipIf(process.env.ORACLE === '0')('for tricky inputs, including NULL', async () => {
    const oracle = await Oracle.open()
    try {
      const run = async (sql: string, input: string | null): Promise<string> => {
        try {
          const rows = await oracle.sql<{ value: string }>(sql, [input])
          return rows[0].value
        } catch (error) {
          const record = error as { code?: string; message?: string }
          return `ERROR ${record.code} ${record.message}`
        }
      }
      for (const input of [...DISPLAY_INPUTS, null]) {
        expect(normalizeCourseDisplay(input), `display ${JSON.stringify(input)}`)
          .toBe(await run('select private.normalize_course_display($1) as value', input))
      }
      for (const input of [...MATCH_INPUTS, null]) {
        expect(normalizeCourseMatch(input), `match ${JSON.stringify(input)}`)
          .toBe(await run('select private.normalize_course_match($1) as value', input))
      }
      for (const input of [...TEACHER_INPUTS, null]) {
        expect(outcome(() => normalizeTeacherLastName(input)), `teacher ${JSON.stringify(input)}`)
          .toBe(await run('select private.normalize_teacher_last_name($1) as value', input))
      }
    } finally {
      await oracle.close()
    }
  })
})
