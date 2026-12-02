import { Roles, type RpcModule } from '../../rpc/registry'
import type { Args } from '../../core/values'
import { clearMySchedule, createClassAndReplaceEnrollment, replaceEnrollment, updateEnrollmentSchedule, updateEnrollmentTerm } from './changes'
import { createClassAndEnroll, enrollInClass, removeEnrollment } from './enrollment'
import { replaceScheduleFromImport } from './importReplace'
import { guestSearchClasses, searchClasses, type ClassSearchFilters } from './search'
import { ACADEMIC_TERMS, DAY_TYPES } from './types'

/**
 * Schedule: a student's own enrollments. The table write helpers this domain
 * shares with every other one live in `src/tables/` (classes, slots,
 * enrollments, history); the validation rules live in this directory:
 * `slots.ts` (meeting-slot JSON), `terms.ts`, `conflicts.ts` (term policy,
 * conflicts and the deferred checks), `teacher.ts`, `enrollment.ts` (adding
 * and removing), `changes.ts` (editing, replacing, clearing), `search.ts`
 * with `trigram.ts`, and `merge.ts` (duplicate-section helpers the admin and
 * catalog domains call; they have no route of their own).
 */

/** The parameters `search_classes` and `guest_search_classes` share. */
function searchFilters(args: Args, defaultLimit: number): ClassSearchFilters {
  return {
    query: args.text('p_query', { default: '' }),
    dayType: args.enum('p_day_type', 'day_type', DAY_TYPES, { default: null }),
    periodNumber: args.smallint('p_period_number', { default: null }),
    limit: args.int('p_limit', { default: defaultLimit }),
    term: args.enum('p_academic_term', 'academic_term', ACADEMIC_TERMS, { default: null }),
  }
}

/** Functions callable over HTTP (`POST /rpc/<name>`). */
export const rpcs: RpcModule = {
  // `public.create_class_and_enroll` (security invoker; only signed-in users could reach `private`).
  create_class_and_enroll: {
    roles: Roles.user,
    handler: (ctx, args) => createClassAndEnroll(
      ctx,
      args.uuid('p_course_name_id'),
      args.text('p_new_course_name'),
      args.text('p_teacher_last_name'),
      args.enum('p_academic_term', 'academic_term', ACADEMIC_TERMS),
      args.bool('p_is_double_period'),
      args.json('p_meeting_slots'),
      args.bool('p_confirmed_no_course_match'),
    ),
  },
  // `public.enroll_in_class`
  enroll_in_class: {
    roles: Roles.user,
    handler: (ctx, args) => enrollInClass(
      ctx,
      args.uuid('p_class_id'),
      args.enum('p_academic_term', 'academic_term', ACADEMIC_TERMS),
      args.bool('p_allow_conflict', { default: false }),
      args.json('p_meeting_slots', { default: null }),
    ),
  },
  // `public.remove_enrollment`
  remove_enrollment: {
    roles: Roles.user,
    handler: (ctx, args) => {
      removeEnrollment(ctx, args.uuid('p_enrollment_id'))
      return null
    },
  },
  // `public.replace_enrollment`
  replace_enrollment: {
    roles: Roles.user,
    handler: (ctx, args) => replaceEnrollment(
      ctx,
      args.uuid('p_enrollment_id'),
      args.uuid('p_new_class_id'),
      args.enum('p_academic_term', 'academic_term', ACADEMIC_TERMS),
      args.bool('p_allow_conflict', { default: false }),
      args.json('p_meeting_slots', { default: null }),
    ),
  },
  // `public.create_class_and_replace_enrollment`
  create_class_and_replace_enrollment: {
    roles: Roles.user,
    handler: (ctx, args) => createClassAndReplaceEnrollment(
      ctx,
      args.uuid('p_enrollment_id'),
      args.uuid('p_course_name_id'),
      args.text('p_new_course_name'),
      args.text('p_teacher_last_name'),
      args.enum('p_academic_term', 'academic_term', ACADEMIC_TERMS),
      args.bool('p_is_double_period'),
      args.json('p_meeting_slots'),
      args.bool('p_confirmed_no_course_match'),
    ),
  },
  // `public.update_enrollment_schedule`
  update_enrollment_schedule: {
    roles: Roles.user,
    handler: (ctx, args) => {
      updateEnrollmentSchedule(
        ctx,
        args.uuid('p_enrollment_id'),
        args.enum('p_academic_term', 'academic_term', ACADEMIC_TERMS),
        args.json('p_meeting_slots'),
      )
      return null
    },
  },
  // `public.update_enrollment_term`
  update_enrollment_term: {
    roles: Roles.user,
    handler: (ctx, args) => {
      updateEnrollmentTerm(ctx, args.uuid('p_enrollment_id'), args.enum('p_academic_term', 'academic_term', ACADEMIC_TERMS))
      return null
    },
  },
  // `public.clear_my_schedule`
  clear_my_schedule: {
    roles: Roles.user,
    handler: (ctx) => clearMySchedule(ctx),
  },
  // `public.replace_schedule_from_import` (security invoker; see importReplace.ts).
  replace_schedule_from_import: {
    roles: Roles.user,
    handler: (ctx, args) => replaceScheduleFromImport(ctx, args.json('p_rows')),
  },
  // `public.search_classes`
  search_classes: {
    roles: Roles.user,
    handler: (ctx, args) => searchClasses(ctx, searchFilters(args, 20)),
  },
  // `public.guest_search_classes`: granted to anon and service_role only (a security definer function).
  // Signed-in users could not call it. The service grant served no caller, so it is not routed for the
  // Schedule Engine key either.
  guest_search_classes: {
    roles: ['anon'],
    handler: (ctx, args) => guestSearchClasses(ctx, searchFilters(args, 1000)),
  },
}

/** Server-only functions: reachable in-process by the Worker, never routed over HTTP. */
export const internalRpcs: RpcModule = {}
