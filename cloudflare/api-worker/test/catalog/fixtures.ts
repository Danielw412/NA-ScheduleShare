import type { ScenarioBackend, TestUser } from '../support/scenario'

/**
 * Shared helpers for the catalogue and class-administration scenarios.
 * Catalogue ids differ per backend; rows are compared by name, and events
 * are ordered by keys that do not depend on random ids.
 */

export const NOBODY = '00000000-0000-4000-8000-00000000ffff'

export interface SearchRow {
  course_name_id: string
  course_name: string
  course_term_policy: string
  score: number
}

/** Creates a course name through the administrator tool and returns its id. */
export async function createCourse(backend: ScenarioBackend, admin: TestUser, name: string): Promise<string> {
  return backend.as(admin).rpc<string>('admin_create_course_name', { p_name: name, p_reason: 'Catalogue fixture' })
}

const EVENT_COLUMNS = 'e.event_type, e.log_category, e.actor_user_id, e.subject_user_id, e.target_type, e.target_id, e.result, e.metadata, e.actor_name, e.subject_name'

/**
 * Activity-log rows (except account creation), oldest first. Rows written by
 * one call share a timestamp; ties are broken by the targeted course or
 * section (teacher), which the scenarios keep distinct, never by random ids.
 */
export const EVENTS = {
  pg: `select ${EVENT_COLUMNS} from public.event_logs e
       left join public.classes c on e.target_type = 'class' and c.id::text = e.target_id
       left join public.course_names cn on e.target_type = 'course_name' and cn.id::text = e.target_id
       where e.event_type not in ('redundant_logs_pruned', 'account_created')
       order by e.created_at, e.event_type, e.subject_user_id nulls first, coalesce(cn.normalized_name, '') collate "C",
         coalesce(c.normalized_teacher_last_name, '') collate "C", coalesce(e.metadata ->> 'enrollment_academic_term', '') collate "C"`,
  sqlite: `select ${EVENT_COLUMNS} from event_logs e
       left join classes c on e.target_type = 'class' and c.id = e.target_id
       left join course_names cn on e.target_type = 'course_name' and cn.id = e.target_id
       where e.event_type not in ('redundant_logs_pruned', 'account_created')
       order by e.created_at, e.event_type, e.subject_user_id nulls first, coalesce(cn.normalized_name, ''),
         coalesce(c.normalized_teacher_last_name, ''), coalesce(e.metadata ->> 'enrollment_academic_term', '')`,
}

/** Course names created by the scenarios (the seeded catalogue is `approved`). */
export const COURSES = {
  pg: `select name, normalized_name, status::text as status, source, term_policy::text as term_policy, created_by::text as created_by,
              case when updated_at > created_at then 'changed' else 'unchanged' end as updated
       from public.course_names where source <> 'approved' order by normalized_name collate "C"`,
  sqlite: `select name, normalized_name, status, source, term_policy, created_by,
              case when updated_at > created_at then 'changed' else 'unchanged' end as updated
           from course_names where source <> 'approved' order by normalized_name`,
}

export const ALIASES = {
  pg: `select cn.name as course, a.alias, a.normalized_alias, a.source, a.source_import_id::text as source_import_id,
              a.created_by::text as created_by, a.learned_count,
              case when a.last_seen_at > a.created_at then 'seen again' else 'new' end as seen,
              case when a.updated_at > a.created_at then 'changed' else 'unchanged' end as updated
       from public.course_name_aliases a join public.course_names cn on cn.id = a.course_name_id
       order by a.normalized_alias collate "C"`,
  sqlite: `select cn.name as course, a.alias, a.normalized_alias, a.source, a.source_import_id, a.created_by, a.learned_count,
              case when a.last_seen_at > a.created_at then 'seen again' else 'new' end as seen,
              case when a.updated_at > a.created_at then 'changed' else 'unchanged' end as updated
           from course_name_aliases a join course_names cn on cn.id = a.course_name_id
           order by a.normalized_alias`,
}
