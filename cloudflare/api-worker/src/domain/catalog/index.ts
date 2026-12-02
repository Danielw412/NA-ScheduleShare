import { Roles, type RpcModule } from '../../rpc/registry'
import { adminCoalesceDuplicateClassesForCourse } from '../admin/classes'
import {
  adminAddCourseNameAlias, adminCreateCourseName, adminDeleteCourseNameAlias, adminListCourseNames,
  adminMergeCourseNames, adminRenameCourseName, adminSetCourseNameEnabled,
} from './admin'
import { guestSearchCourseNames, searchCourseNames } from './search'

export { upsertCourseNameAlias } from './aliases'

/**
 * The course catalogue: searching approved course names (signed in and
 * signed out) and the administrator tools that maintain names and aliases.
 * `courses.ts` holds the normalization and classification helpers every
 * schedule rule shares; `aliases.ts` the internal alias upsert the screenshot
 * importer also uses.
 */

/** Functions callable over HTTP (`POST /rpc/<name>`). */
export const rpcs: RpcModule = {
  search_course_names: {
    roles: Roles.user,
    handler: (ctx, args) => searchCourseNames(ctx, args.text('p_query', { default: '' }), args.int('p_limit', { default: 20 })),
  },
  // Granted to anon and service_role only (a security definer function), not to signed-in users. The
  // service key here belongs to the Schedule Engine worker, which never searched courses, so only
  // signed-out visitors may call it.
  guest_search_course_names: {
    roles: Roles.anon,
    handler: (ctx, args) => guestSearchCourseNames(ctx, args.text('p_query', { default: '' }), args.int('p_limit', { default: 20 })),
  },

  admin_list_course_names: {
    roles: Roles.user,
    handler: (ctx) => adminListCourseNames(ctx),
  },
  admin_create_course_name: {
    roles: Roles.user,
    handler: (ctx, args) => adminCreateCourseName(ctx, args.text('p_name'), args.text('p_reason')),
  },
  admin_rename_course_name: {
    roles: Roles.user,
    handler: (ctx, args) => adminRenameCourseName(ctx, args.uuid('p_course_name_id'), args.text('p_name'), args.text('p_reason')),
  },
  admin_set_course_name_enabled: {
    roles: Roles.user,
    handler: (ctx, args) => adminSetCourseNameEnabled(ctx, args.uuid('p_course_name_id'), args.bool('p_enabled'), args.text('p_reason')),
  },
  // `public.admin_merge_course_names` merges the names, then folds the sections that became identical.
  admin_merge_course_names: {
    roles: Roles.user,
    handler: (ctx, args) => {
      const canonicalId = args.uuid('p_canonical_course_name_id')
      const duplicateId = args.uuid('p_duplicate_course_name_id')
      const reason = args.text('p_reason')
      adminMergeCourseNames(ctx, canonicalId, duplicateId, reason)
      adminCoalesceDuplicateClassesForCourse(ctx, canonicalId, `Automatic duplicate merge after course-name merge: ${reason ?? 'course-name merge'}`)
    },
  },
  admin_add_course_name_alias: {
    roles: Roles.user,
    handler: (ctx, args) => adminAddCourseNameAlias(ctx, args.uuid('p_course_name_id'), args.text('p_alias'), args.text('p_reason')),
  },
  admin_delete_course_name_alias: {
    roles: Roles.user,
    handler: (ctx, args) => adminDeleteCourseNameAlias(ctx, args.uuid('p_alias_id'), args.text('p_reason')),
  },
}

/** Server-only functions: reachable in-process by the Worker, never routed over HTTP. */
export const internalRpcs: RpcModule = {}
