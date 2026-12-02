import type { Oracle, OracleRole } from './oracle'

/**
 * RPCs that exist only in the port because the old frontend performed the
 * same operation as a direct table read or write under row level security.
 * Each adapter performs that original operation against the oracle so the
 * scenario comparison still covers it.
 */
export type OracleAdapter = (oracle: Oracle, role: OracleRole, userId: string | null, args: Record<string, unknown>) => Promise<unknown>

const OWN_PROFILE_COLUMNS = 'id, full_name, grade, privacy_setting, onboarding_completed, students_visited_at, created_at, updated_at'

export const oracleAdapters: Record<string, OracleAdapter> = {
  // src/features/auth/AuthProvider.tsx: supabase.from('profiles').select(...).eq('id', user.id).single()
  get_my_profile: async (oracle, role, userId) => {
    const rows = await oracle.asRole<{ profile: unknown }>(
      role, userId,
      `select to_json(p) as profile from (select ${OWN_PROFILE_COLUMNS} from public.profiles where id = $1) p`,
      [userId],
    )
    return rows.length > 0 ? rows[0].profile : null
  },
  // AuthProvider.completeOnboarding: .update({ full_name, grade, privacy_setting, onboarding_completed: true }).eq('id', user.id)
  complete_onboarding: async (oracle, role, userId, args) => {
    await oracle.asRole(
      role, userId,
      `update public.profiles set full_name = $2, grade = $3, privacy_setting = $4::public.privacy_setting, onboarding_completed = true where id = $1`,
      [userId, args.p_full_name, args.p_grade, args.p_privacy_setting],
    )
    return null
  },
  // AuthProvider.updateProfile: .update({ full_name, privacy_setting }).eq('id', user.id)
  update_my_profile: async (oracle, role, userId, args) => {
    await oracle.asRole(
      role, userId,
      `update public.profiles set full_name = $2, privacy_setting = $3::public.privacy_setting where id = $1`,
      [userId, args.p_full_name, args.p_privacy_setting],
    )
    return null
  },
  // AuthProvider.markStudentsVisited: .update({ students_visited_at }).eq('id', user.id).is('students_visited_at', null)
  mark_students_visited: async (oracle, role, userId) => {
    await oracle.asRole(role, userId, `update public.profiles set students_visited_at = now() where id = $1 and students_visited_at is null`, [userId])
    return null
  },
  // An owner turning their share link off: .from('schedule_share_links').update({ enabled: false }).eq('owner_id', user.id)
  revoke_schedule_share: async (oracle, role, userId) => {
    await oracle.asRole(role, userId, 'update public.schedule_share_links set enabled = false where owner_id = $1', [userId])
    return null
  },
  // Internal helpers with no route (src/domain/schedule/merge.ts). test/schedule/merge.test.ts registers them for its
  // own port backend only and calls them with `oracleCaller: 'owner'`, because no API role could execute them.
  merge_class_records: async (oracle, role, userId, args) => {
    await oracle.asRole(
      role, userId,
      'select private.merge_class_records($1::uuid, $2::uuid, $3::uuid, $4::text)',
      [args.canonical_class_id, args.duplicate_class_id, args.actor_id, args.action_reason],
    )
    return null
  },
  coalesce_duplicate_classes_for_course: async (oracle, role, userId, args) => {
    const rows = await oracle.asRole<{ result: number }>(
      role, userId,
      'select private.coalesce_duplicate_classes_for_course($1::uuid, $2::uuid, $3::text) as result',
      [args.target_course_name_id, args.actor_id, args.action_reason],
    )
    return rows[0].result
  },
  // Internal helper with no route (src/domain/catalog/aliases.ts); test/catalog/aliases.test.ts registers it the same way.
  upsert_course_name_alias: async (oracle, role, userId, args) => {
    const rows = await oracle.asRole<{ result: string | null }>(
      role, userId,
      'select private.upsert_course_name_alias($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::boolean)::text as result',
      [args.target_course_name_id, args.input_alias, args.alias_source, args.import_id ?? null, args.actor_id ?? null, args.write_learning_event ?? false],
    )
    return rows[0].result
  },
}
