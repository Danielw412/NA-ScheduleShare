import type { Args } from '../../core/values'
import { Roles, type RpcModule } from '../../rpc/registry'
import { PRIVACY_SETTINGS } from '../../tables/profiles'
import { ACADEMIC_TERMS } from '../schedule/types'
import {
  adminArchiveClass, adminCoalesceDuplicateClassesForCourse, adminDeleteClassSection, adminListClasses, adminMergeClasses,
  adminSetEnrollment, adminUpdateClass,
} from './classes'
import {
  deleteEventLog, deleteEventLogs, getActivitySummary, listEventLogs, listEventLogsPage, type EventLogFilters,
} from './eventLogs'
import { getSiteResetPreview, resetSiteData } from './siteReset'
import {
  addSuperAdmin, adminDeleteUser, adminListUsers, adminPromoteUser, adminRecordProfilePictureRemoved,
  adminRemoveUserRole, adminRestoreUser, adminSuspendUser, adminUpdateUser,
} from './users'

/**
 * Administrator tools: accounts and roles, the protected activity log, the
 * new-year site reset, and the class-section tools (`classes.ts`). The course
 * catalogue tools and site settings live in their own domains.
 */

/** The `p_category` ... `p_result` filter parameters shared by the log functions (all default NULL). */
function logFilters(args: Args): EventLogFilters {
  return {
    category: args.text('p_category', { default: null }),
    event: args.text('p_event', { default: null }),
    user: args.text('p_user', { default: null }),
    target: args.text('p_target', { default: null }),
    createdFrom: args.timestamp('p_created_from', { default: null }),
    createdTo: args.timestamp('p_created_to', { default: null }),
    result: args.text('p_result', { default: null }),
  }
}

/** `(p_user_id uuid, p_reason text)`, the signature of most account tools. */
function userAction(handler: (ctx: Parameters<RpcModule[string]['handler']>[0], userId: string | null, reason: string | null) => void): RpcModule[string] {
  return {
    roles: Roles.user,
    handler: (ctx, args) => handler(ctx, args.uuid('p_user_id'), args.text('p_reason')),
  }
}

/** Functions callable over HTTP (`POST /rpc/<name>`). */
export const rpcs: RpcModule = {
  admin_list_users: {
    roles: Roles.user,
    handler: (ctx, args) => adminListUsers(
      ctx,
      args.text('p_query', { default: '' }),
      args.smallint('p_grade', { default: null }),
      args.text('p_status', { default: null }),
    ),
  },
  admin_update_user: {
    roles: Roles.user,
    handler: (ctx, args) => adminUpdateUser(
      ctx,
      args.uuid('p_user_id'),
      args.text('p_full_name'),
      args.smallint('p_grade'),
      args.enum('p_privacy_setting', 'privacy_setting', PRIVACY_SETTINGS),
      args.text('p_reason'),
    ),
  },
  admin_suspend_user: userAction(adminSuspendUser),
  admin_restore_user: userAction(adminRestoreUser),
  admin_promote_user: userAction(adminPromoteUser),
  admin_remove_user_role: userAction(adminRemoveUserRole),
  admin_delete_user: userAction(adminDeleteUser),
  admin_record_profile_picture_removed: userAction(adminRecordProfilePictureRemoved),
  super_admin_add: {
    roles: Roles.user,
    handler: (ctx, args) => addSuperAdmin(ctx, args.text('p_email')),
  },

  super_admin_list_logs: {
    roles: Roles.user,
    handler: (ctx, args) => listEventLogs(ctx, logFilters(args), args.int('p_limit', { default: 100 }), args.int('p_offset', { default: 0 })),
  },
  super_admin_list_logs_page: {
    roles: Roles.user,
    handler: (ctx, args) => listEventLogsPage(ctx, logFilters(args), args.int('p_limit', { default: 50 }), args.int('p_offset', { default: 0 })),
  },
  super_admin_delete_log: {
    roles: Roles.user,
    handler: (ctx, args) => deleteEventLog(ctx, args.uuid('p_log_id'), args.text('p_confirmation')),
  },
  super_admin_delete_logs: {
    roles: Roles.user,
    handler: (ctx, args) => deleteEventLogs(ctx, logFilters(args), args.text('p_confirmation', { default: '' })),
  },
  super_admin_get_activity_summary: {
    roles: Roles.user,
    handler: (ctx) => getActivitySummary(ctx),
  },
  super_admin_get_site_reset_preview: {
    roles: Roles.user,
    handler: (ctx) => getSiteResetPreview(ctx),
  },

  admin_list_classes: {
    roles: Roles.user,
    handler: (ctx) => adminListClasses(ctx),
  },
  admin_archive_class: {
    roles: Roles.user,
    handler: (ctx, args) => adminArchiveClass(ctx, args.uuid('p_class_id'), args.text('p_reason')),
  },
  admin_delete_class_section: {
    roles: Roles.user,
    handler: (ctx, args) => adminDeleteClassSection(ctx, args.uuid('p_class_id'), args.text('p_reason')),
  },
  admin_merge_classes: {
    roles: Roles.user,
    handler: (ctx, args) => adminMergeClasses(ctx, args.uuid('p_canonical_class_id'), args.uuid('p_duplicate_class_id'), args.text('p_reason')),
  },
  admin_set_enrollment: {
    roles: Roles.user,
    handler: (ctx, args) => adminSetEnrollment(
      ctx,
      args.uuid('p_student_id'),
      args.uuid('p_class_id'),
      args.enum('p_academic_term', 'academic_term', ACADEMIC_TERMS),
      args.bool('p_active'),
      args.bool('p_allow_conflict'),
      args.text('p_reason'),
    ),
  },
  // `public.admin_update_class` edits the section, then folds the sections of its course that became identical.
  admin_update_class: {
    roles: Roles.user,
    handler: (ctx, args) => {
      const courseNameId = args.uuid('p_course_name_id')
      const reason = args.text('p_reason')
      adminUpdateClass(
        ctx,
        args.uuid('p_class_id'),
        courseNameId,
        args.text('p_teacher_last_name'),
        args.enum('p_academic_term', 'academic_term', ACADEMIC_TERMS),
        args.bool('p_is_double_period'),
        args.json('p_meeting_slots'),
        reason,
      )
      adminCoalesceDuplicateClassesForCourse(ctx, courseNameId, `Automatic duplicate merge after class edit: ${reason ?? 'admin edit'}`)
    },
  },
}

/** Server-only functions: reachable in-process by the Worker, never routed over HTTP. */
export const internalRpcs: RpcModule = {
  // Called by the site-reset route after it has verified the caller and removed the profile pictures.
  service_reset_site_data: {
    roles: Roles.service,
    handler: (ctx, args) => resetSiteData(ctx, args.uuid('p_actor_id'), args.text('p_confirmation')),
  },
}
