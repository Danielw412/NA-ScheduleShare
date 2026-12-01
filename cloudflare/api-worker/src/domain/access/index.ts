import type { Args } from '../../core/values'
import { Roles, type RpcModule } from '../../rpc/registry'
import { guestSearchStudents, searchStudentAccessDirectory, searchStudentDirectory, type DirectoryFilters } from './directory'
import {
  allowScheduleAccess,
  cancelScheduleAccessRequest,
  getScheduleAccessNotifications,
  markScheduleAccessNotificationsRead,
  removeScheduleAccess,
  requestScheduleAccess,
  respondScheduleAccessRequest,
} from './requests'
import { getClassMembers, getClassmates, getVisibleSchedule } from './schedules'

/**
 * Access: who may see whose schedule, the student directory, classmates and
 * class rosters, and schedule access requests. The visibility predicates
 * other domains use are exported from `./visibility`.
 */

export { canViewFullSchedule, canViewRosterMember, scheduleAccessReason, sharesActiveClass } from './visibility'

const DAY_TYPES = ['A', 'B'] as const

function directoryFilters(args: Args): DirectoryFilters {
  return {
    nameQuery: args.text('p_query', { default: null }),
    grade: args.smallint('p_grade', { default: null }),
    course: args.text('p_course_name', { default: null }),
    teacher: args.text('p_teacher_last_name', { default: null }),
  }
}

export const rpcs: RpcModule = {
  get_visible_schedule: {
    roles: Roles.user,
    handler: (ctx, args) => getVisibleSchedule(ctx, args.uuid('p_student_id')),
  },
  get_classmates: {
    roles: Roles.user,
    handler: (ctx) => getClassmates(ctx),
  },
  get_class_members: {
    roles: Roles.user,
    handler: (ctx, args) => getClassMembers(
      ctx,
      args.uuid('p_class_id'),
      args.enum('p_day_type', 'day_type', DAY_TYPES, { default: null }),
      args.smallint('p_period_number', { default: null }),
    ),
  },
  search_student_directory: {
    roles: Roles.user,
    handler: (ctx, args) => searchStudentDirectory(ctx, directoryFilters(args)),
  },
  search_student_access_directory: {
    roles: Roles.user,
    handler: (ctx, args) => searchStudentAccessDirectory(ctx, directoryFilters(args)),
  },
  // Granted to anon and service_role only (not to signed-in users). The service key here belongs to the
  // Schedule Engine worker, which never searched students, so only signed-out visitors may call it.
  guest_search_students: {
    roles: Roles.anon,
    handler: (ctx, args) => guestSearchStudents(ctx, args.text('p_first_name'), args.int('p_limit', { default: 12 })),
  },
  request_schedule_access: {
    roles: Roles.user,
    handler: (ctx, args) => requestScheduleAccess(ctx, args.uuid('p_owner_id')),
  },
  cancel_schedule_access_request: {
    roles: Roles.user,
    handler: (ctx, args) => cancelScheduleAccessRequest(ctx, args.uuid('p_owner_id')),
  },
  respond_schedule_access_request: {
    roles: Roles.user,
    handler: (ctx, args) => respondScheduleAccessRequest(ctx, args.uuid('p_request_id'), args.bool('p_allow')),
  },
  allow_schedule_access: {
    roles: Roles.user,
    handler: (ctx, args) => allowScheduleAccess(ctx, args.uuid('p_viewer_id')),
  },
  remove_schedule_access: {
    roles: Roles.user,
    handler: (ctx, args) => removeScheduleAccess(ctx, args.uuid('p_viewer_id')),
  },
  get_schedule_access_notifications: {
    roles: Roles.user,
    handler: (ctx, args) => getScheduleAccessNotifications(ctx, args.int('p_limit', { default: 30 })),
  },
  mark_schedule_access_notifications_read: {
    roles: Roles.user,
    handler: (ctx) => markScheduleAccessNotificationsRead(ctx),
  },
}

/** No access function was reserved for the server. */
export const internalRpcs: RpcModule = {}
