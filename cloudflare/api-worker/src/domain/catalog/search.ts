import type { Ctx } from '../../core/context'
import { requireActiveUser } from '../../core/guards'
import { normalizeSearch } from '../../core/normalize'
import { compareCodePoints, likeContains, realOutput, similarEnough, similarity } from '../schedule/trigram'
import type { CourseTermPolicy } from '../schedule/types'

/**
 * Course-name search for the Add Class dialog and the screenshot importer's
 * review step. Active courses match on their own normalized name or any of
 * their aliases (substring or pg_trgm similarity); the best-matching spelling
 * decides a course's score. Matching and ranking reproduce pg_trgm in
 * TypeScript (see `schedule/trigram.ts`).
 */

export interface CourseNameSearchResult {
  course_name_id: string
  course_name: string
  course_term_policy: CourseTermPolicy
  score: number
}

interface SearchableName {
  id: string
  name: string
  term_policy: CourseTermPolicy
  searchable_name: string
}

/** `left(value, 100)`: the first 100 characters. */
function firstCharacters(value: string, count: number): string {
  return [...value].slice(0, count).join('')
}

/**
 * `value like fragment || '%'`. A NUL character cannot occur in Postgres
 * text, so prefixing both sides with one anchors `likeContains` at the start
 * while `%`, `_` and `\` in `fragment` keep their LIKE meaning.
 */
function likeStartsWith(value: string, fragment: string): boolean {
  return likeContains(`\u0000${value}`, `\u0000${fragment}`)
}

/** Every active course under its own normalized name and under each of its aliases. */
function searchableNames(ctx: Ctx): SearchableName[] {
  return ctx.db.all<SearchableName>(
    `SELECT course.id, course.name, course.term_policy, course.normalized_name AS searchable_name
     FROM course_names course WHERE course.status = 'active'
     UNION ALL
     SELECT course.id, course.name, course.term_policy, alias_record.normalized_alias
     FROM course_names course JOIN course_name_aliases alias_record ON alias_record.course_name_id = course.id
     WHERE course.status = 'active'`,
  )
}

/**
 * The shared body of `private.search_course_names` and
 * `public.guest_search_course_names`. The score of one spelling is computed in
 * double precision and cast to `real` (`similarity(...) * 40` resolved as
 * `real * double precision`); a course keeps its best spelling's score.
 * `prefixBonus` is the signed-in search's extra 20 points for a spelling that
 * starts with the query.
 */
function findCourseNames(ctx: Ctx, searchQuery: string | null, resultLimit: number | null, prefixBonus: boolean): CourseNameSearchResult[] {
  const query = normalizeSearch(firstCharacters(searchQuery ?? '', 100))
  const best = new Map<string, CourseNameSearchResult>()
  for (const candidate of searchableNames(ctx)) {
    const name = candidate.searchable_name
    if (query !== '' && !likeContains(name, query) && !similarEnough(name, query)) continue
    const score = Math.fround(
      (query === '' ? 10 : similarity(name, query) * 40)
      + (name === query ? 50 : 0)
      + (prefixBonus && likeStartsWith(name, query) ? 20 : 0),
    )
    const current = best.get(candidate.id)
    if (!current || score > current.score) {
      best.set(candidate.id, { course_name_id: candidate.id, course_name: candidate.name, course_term_policy: candidate.term_policy, score })
    }
  }
  const results = [...best.values()].sort((left, right) => right.score - left.score || compareCodePoints(left.course_name, right.course_name))
  const limit = Math.min(Math.max(resultLimit ?? 20, 1), 50)
  return results.slice(0, limit).map((result) => ({ ...result, score: realOutput(result.score) }))
}

/** `private.search_course_names(search_query, result_limit)`: catalogue search for signed-in students. */
export function searchCourseNames(ctx: Ctx, searchQuery: string | null, resultLimit: number | null): CourseNameSearchResult[] {
  requireActiveUser(ctx)
  return findCourseNames(ctx, searchQuery, resultLimit, true)
}

/** `public.guest_search_course_names(p_query, p_limit)`: the same search for signed-out visitors, without the prefix bonus. */
export function guestSearchCourseNames(ctx: Ctx, searchQuery: string | null, resultLimit: number | null): CourseNameSearchResult[] {
  return findCourseNames(ctx, searchQuery, resultLimit, false)
}
