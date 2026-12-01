import type { CourseNameAliasRow } from '../../tables/courseNameAliases'
import type { CourseNameRow } from '../../tables/courseNames'

/** `to_jsonb(row)` for the catalogue rows the administrator tools snapshot into the audit trail. */

export function courseNameJson(row: CourseNameRow | undefined): Record<string, unknown> | null {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    normalized_name: row.normalized_name,
    status: row.status,
    source: row.source,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    term_policy: row.term_policy,
  }
}

export function courseNameAliasJson(row: CourseNameAliasRow): Record<string, unknown> {
  return {
    id: row.id,
    course_name_id: row.course_name_id,
    alias: row.alias,
    normalized_alias: row.normalized_alias,
    source: row.source,
    source_import_id: row.source_import_id,
    created_by: row.created_by,
    learned_count: row.learned_count,
    last_seen_at: row.last_seen_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}
