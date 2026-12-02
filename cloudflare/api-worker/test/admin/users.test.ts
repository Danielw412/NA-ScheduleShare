import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { addClass, enroll } from '../sharing/fixtures'
import { ACCOUNTS, AUDIT_LOG, EVENT_LOG, MODERATION, quiet, ROLES } from './helpers'

const NOBODY = '00000000-0000-4000-8000-000000000099'

const USER_TOOLS = [
  'admin_suspend_user', 'admin_restore_user', 'admin_promote_user', 'admin_remove_user_role',
  'admin_delete_user', 'admin_record_profile_picture_removed',
] as const

scenario('only active administrators can use the account tools', async (backend) => {
  const student = await backend.user()
  const suspendedAdmin = await backend.user({ admin: true, suspended: 'Fixture' })
  const target = await backend.user()

  for (const caller of [student, suspendedAdmin]) {
    for (const name of USER_TOOLS) {
      expect(await backend.as(caller).rpcError(name, { p_user_id: target.id, p_reason: 'Unauthorized attempt' }))
        .toEqual({ code: '42501', message: 'administrator_access_required' })
    }
    expect(await backend.as(caller).rpcError('admin_list_users', {})).toEqual({ code: '42501', message: 'administrator_access_required' })
    expect(await backend.as(caller).rpcError('admin_update_user', {
      p_user_id: target.id, p_full_name: 'New Name', p_grade: 11, p_privacy_setting: 'school', p_reason: 'Unauthorized attempt',
    })).toEqual({ code: '42501', message: 'administrator_access_required' })
  }
  // privacy.test.sql: users cannot promote themselves.
  expect(await backend.as(student).rpcError('admin_promote_user', { p_user_id: student.id, p_reason: 'Self promotion' }))
    .toEqual({ code: '42501', message: 'administrator_access_required' })

  // Signed-out callers cannot execute them at all.
  for (const name of USER_TOOLS) {
    expect((await backend.anon.rpcError(name, { p_user_id: target.id, p_reason: 'Anonymous attempt' })).code).toBe('42501')
  }
  expect((await backend.anon.rpcError('admin_list_users', {})).code).toBe('42501')
  expect((await backend.anon.rpcError('super_admin_add', { p_email: target.email })).code).toBe('42501')

  await backend.inspect('nothing changed', EVENT_LOG)
  await backend.inspect('no audit rows', AUDIT_LOG)
})

scenario('administrators list accounts by name, grade and status', async (backend) => {
  const admin = await backend.user({ admin: true, name: 'Zed Administrator' })
  const ada = await backend.user({ name: 'Ada Lovelace', grade: 11, privacy: 'school' })
  const alan = await backend.user({ name: 'Alan Turing', grade: 12 })
  const grace = await backend.user({ name: 'Grace Hopper', suspended: 'Fixture', grade: 11 })
  const deleted = await backend.user({ name: 'Edsger Dijkstra' })
  await quiet(
    backend,
    `update private.account_moderation set deleted_at = now(), suspended_at = now(), suspension_reason = 'Deleted' where user_id = '${deleted.id}'`,
    `UPDATE account_moderation SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), suspended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), suspension_reason = 'Deleted' WHERE user_id = ?`,
    [deleted.id],
  )
  // activity_logging_and_class_terms.test.sql: administrators see the last sign-in and last online times.
  await quiet(
    backend,
    `update public.profiles set last_login_at = '2026-07-20 12:00:00+00', last_active_at = '2026-07-20 12:05:00+00' where id = '${ada.id}'`,
    `UPDATE profiles SET last_login_at = '2026-07-20T12:00:00.000Z', last_active_at = '2026-07-20T12:05:00.000Z' WHERE id = ?`,
    [ada.id],
  )

  const everyone = await backend.as(admin).rpc<Array<Record<string, unknown>>>('admin_list_users', {})
  expect(everyone.map((row) => row.full_name)).toEqual(['Ada Lovelace', 'Alan Turing', 'Edsger Dijkstra', 'Grace Hopper', 'Zed Administrator'])
  expect(everyone[0]).toMatchObject({ user_id: ada.id, grade: 11, privacy_setting: 'school', status: 'active', is_admin: false })
  expect(everyone[0].last_login_at).not.toBeNull()
  expect(everyone.find((row) => row.user_id === admin.id)).toMatchObject({ is_admin: true })
  expect(everyone.find((row) => row.user_id === grace.id)).toMatchObject({ status: 'suspended' })
  expect(everyone.find((row) => row.user_id === deleted.id)).toMatchObject({ status: 'deleted' })

  const byName = await backend.as(admin).rpc<Array<Record<string, unknown>>>('admin_list_users', { p_query: '  ALAN   tur ' })
  expect(byName.map((row) => row.user_id)).toEqual([alan.id])
  // `_` and `%` in the query are LIKE wildcards, as in the original.
  expect((await backend.as(admin).rpc<unknown[]>('admin_list_users', { p_query: 'ov_l' })).length).toBe(1)
  expect((await backend.as(admin).rpc<unknown[]>('admin_list_users', { p_query: 'r%r' })).length).toBe(3)
  // A NULL query matches everyone.
  expect((await backend.as(admin).rpc<unknown[]>('admin_list_users', { p_query: null })).length).toBe(5)

  const eleventh = await backend.as(admin).rpc<Array<Record<string, unknown>>>('admin_list_users', { p_query: '', p_grade: 11, p_status: null })
  expect(eleventh.map((row) => row.user_id)).toEqual([ada.id, grace.id])
  expect((await backend.as(admin).rpc<Array<Record<string, unknown>>>('admin_list_users', { p_status: 'suspended' })).map((row) => row.user_id))
    .toEqual([grace.id])
  expect((await backend.as(admin).rpc<Array<Record<string, unknown>>>('admin_list_users', { p_status: 'deleted' })).map((row) => row.user_id))
    .toEqual([deleted.id])
  expect((await backend.as(admin).rpc<unknown[]>('admin_list_users', { p_status: '' })).length).toBe(5)
  expect(await backend.as(admin).rpc('admin_list_users', { p_status: 'unknown' })).toEqual([])
  expect((await backend.as(admin).rpcError('admin_list_users', { p_grade: 40000 })).code).toBe('22003')
})

scenario('administrators correct a profile through the audited update', async (backend) => {
  const admin = await backend.user({ admin: true })
  const student = await backend.user({ name: 'Grade Target', grade: 10 })

  // guest_homepage_and_grade.test.sql: an administrator can change another student's grade.
  await backend.as(admin).rpc('admin_update_user', {
    p_user_id: student.id, p_full_name: '  grade   TARGET ', p_grade: 12, p_privacy_setting: 'school', p_reason: ' Verified grade correction ',
  })
  await backend.inspect('profile after the update', {
    pg: `select full_name, normalized_name, grade, privacy_setting::text as privacy_setting from public.profiles where id = $1`,
    sqlite: 'select full_name, normalized_name, grade, privacy_setting from profiles where id = ?',
  }, [student.id])
  await backend.as(admin).rpc('admin_update_user', {
    p_user_id: student.id, p_full_name: 'Grade Target', p_grade: null, p_privacy_setting: 'school', p_reason: null,
  })

  expect(await backend.as(admin).rpcError('admin_update_user', {
    p_user_id: NOBODY, p_full_name: 'Nobody Here', p_grade: 10, p_privacy_setting: 'school', p_reason: 'Missing',
  })).toEqual({ code: 'P0002', message: 'user_not_found' })
  expect(await backend.as(admin).rpcError('admin_update_user', {
    p_user_id: null, p_full_name: 'Nobody Here', p_grade: 10, p_privacy_setting: 'school', p_reason: 'Missing',
  })).toEqual({ code: 'P0002', message: 'user_not_found' })
  expect((await backend.as(admin).rpcError('admin_update_user', {
    p_user_id: student.id, p_full_name: 'Grade Target', p_grade: 13, p_privacy_setting: 'school', p_reason: 'Bad grade',
  })).code).toBe('23514')
  expect((await backend.as(admin).rpcError('admin_update_user', {
    p_user_id: student.id, p_full_name: 'G', p_grade: 11, p_privacy_setting: 'school', p_reason: 'Short name',
  })).code).toBe('23514')
  expect((await backend.as(admin).rpcError('admin_update_user', {
    p_user_id: student.id, p_full_name: null, p_grade: 11, p_privacy_setting: 'school', p_reason: 'No name',
  })).code).toBe('23514')
  expect((await backend.as(admin).rpcError('admin_update_user', {
    p_user_id: student.id, p_full_name: 'Grade Target', p_grade: 11, p_privacy_setting: null, p_reason: 'No privacy',
  })).code).toBe('23502')
  expect((await backend.as(admin).rpcError('admin_update_user', {
    p_user_id: student.id, p_full_name: 'Grade Target', p_grade: 11, p_privacy_setting: 'everyone', p_reason: 'Bad privacy',
  })).code).toBe('22P02')
  expect((await backend.as(admin).rpcError('admin_update_user', {
    p_user_id: 'not-a-uuid', p_full_name: 'Grade Target', p_grade: 11, p_privacy_setting: 'school', p_reason: 'Bad id',
  })).code).toBe('22P02')

  await backend.inspect('audit rows', AUDIT_LOG)
  await backend.inspect('activity log', EVENT_LOG)
})

scenario('administrators suspend and restore other accounts', async (backend) => {
  const admin = await backend.user({ admin: true })
  const student = await backend.user()

  expect(await backend.as(admin).rpcError('admin_suspend_user', { p_user_id: admin.id, p_reason: 'Self suspension' }))
    .toEqual({ code: '42501', message: 'administrators_cannot_suspend_themselves' })
  for (const reason of ['  ab  ', null, '']) {
    expect(await backend.as(admin).rpcError('admin_suspend_user', { p_user_id: student.id, p_reason: reason }))
      .toEqual({ code: '23514', message: 'suspension_reason_required' })
  }
  expect(await backend.as(admin).rpcError('admin_suspend_user', { p_user_id: NOBODY, p_reason: 'Missing account' }))
    .toEqual({ code: 'P0002', message: 'user_not_found' })
  expect(await backend.as(admin).rpcError('admin_suspend_user', { p_user_id: null, p_reason: 'Missing account' }))
    .toEqual({ code: 'P0002', message: 'user_not_found' })
  expect((await backend.as(admin).rpcError('admin_suspend_user', { p_user_id: student.id, p_reason: 'x'.repeat(1001) })).code).toBe('23514')

  await backend.as(admin).rpc('admin_suspend_user', { p_user_id: student.id, p_reason: '  Repeated abuse  ' })
  expect(await backend.as(student).rpc('get_my_account_state')).toEqual([{ suspended: true, suspension_reason: 'Repeated abuse', deleted: false }])
  await backend.inspect('moderation after suspension', MODERATION)
  // Suspending again records the audit row but no second suspension event.
  await backend.as(admin).rpc('admin_suspend_user', { p_user_id: student.id, p_reason: 'Still abusive' })

  await backend.as(admin).rpc('admin_restore_user', { p_user_id: student.id, p_reason: 'Appeal accepted' })
  expect(await backend.as(student).rpc('get_my_account_state')).toEqual([{ suspended: false, suspension_reason: null, deleted: false }])
  // Restoring an active account logs no unsuspension.
  await backend.as(admin).rpc('admin_restore_user', { p_user_id: student.id, p_reason: null })
  expect(await backend.as(admin).rpcError('admin_restore_user', { p_user_id: NOBODY, p_reason: 'Missing' }))
    .toEqual({ code: 'P0002', message: 'user_not_found' })

  await backend.inspect('moderation after restore', MODERATION)
  await backend.inspect('audit rows', AUDIT_LOG)
  await backend.inspect('activity log', EVENT_LOG)
})

scenario('administrators grant and remove the administrator role', async (backend) => {
  const admin = await backend.user({ admin: true })
  const student = await backend.user()
  const suspended = await backend.user({ suspended: 'Fixture' })

  expect(await backend.as(admin).rpcError('admin_promote_user', { p_user_id: suspended.id, p_reason: 'Promote' }))
    .toEqual({ code: 'P0002', message: 'active_user_not_found' })
  expect(await backend.as(admin).rpcError('admin_promote_user', { p_user_id: NOBODY, p_reason: 'Promote' }))
    .toEqual({ code: 'P0002', message: 'active_user_not_found' })
  expect(await backend.as(admin).rpcError('admin_promote_user', { p_user_id: null, p_reason: 'Promote' }))
    .toEqual({ code: 'P0002', message: 'active_user_not_found' })
  // The last administrator cannot remove their own role.
  expect(await backend.as(admin).rpcError('admin_remove_user_role', { p_user_id: admin.id, p_reason: 'Step down' }))
    .toEqual({ code: '42501', message: 'last_administrator_cannot_remove_self' })
  expect(await backend.as(admin).rpcError('admin_remove_user_role', { p_user_id: student.id, p_reason: 'Not an admin' }))
    .toEqual({ code: 'P0002', message: 'administrator_role_not_found' })

  await backend.as(admin).rpc('admin_promote_user', { p_user_id: student.id, p_reason: 'Trusted helper' })
  expect(await backend.as(student).rpc('is_current_user_admin')).toBe(true)
  // Promoting again refreshes the grant.
  await backend.as(student).rpc('admin_promote_user', { p_user_id: student.id, p_reason: 'Again' })
  await backend.inspect('roles after promotion', ROLES)

  // With two administrators, one may step down.
  await backend.as(admin).rpc('admin_remove_user_role', { p_user_id: admin.id, p_reason: 'Step down' })
  expect(await backend.as(admin).rpc('is_current_user_admin')).toBe(false)
  expect(await backend.as(student).rpcError('admin_remove_user_role', { p_user_id: student.id, p_reason: 'Step down' }))
    .toEqual({ code: '42501', message: 'last_administrator_cannot_remove_self' })

  await backend.inspect('roles after removal', ROLES)
  await backend.inspect('audit rows', AUDIT_LOG)
  await backend.inspect('activity log', EVENT_LOG)
})

scenario('deleting an account removes it and everything it owned', async (backend) => {
  const admin = await backend.user({ admin: true })
  const student = await backend.user({ name: 'Leaving Student' })
  const friend = await backend.user({ name: 'Staying Friend' })

  const biology = await addClass(backend, { course: 'Biology Deletion', teacher: 'Darwin', slots: [['A', 2]] })
  await enroll(backend, student.id, biology, [['A', 2]])
  const chemistry = await addClass(backend, { course: 'Chemistry Deletion', teacher: 'Curie', slots: [['B', 3]] })
  await enroll(backend, student.id, chemistry, [['B', 3]], { active: false })
  await enroll(backend, friend.id, biology, [['A', 2]])
  await quiet(
    backend,
    `update public.classes set created_by = '${student.id}' where id = '${biology.classId}';
     update public.course_names set created_by = '${student.id}' where id = '${chemistry.courseId}';
     update private.account_moderation set suspended_at = now(), suspended_by = '${student.id}', suspension_reason = 'Fixture' where user_id = '${friend.id}';
     insert into public.schedule_access_grants (owner_id, viewer_id) values ('${student.id}', '${friend.id}'), ('${friend.id}', '${student.id}');
     insert into public.schedule_share_links (owner_id) values ('${student.id}');
     insert into public.reports (reporter_id, reported_user_id, reason_category) values ('${friend.id}', '${student.id}', 'other')`,
    [
      `UPDATE classes SET created_by = '${student.id}' WHERE id = '${biology.classId}'`,
      `UPDATE course_names SET created_by = '${student.id}' WHERE id = '${chemistry.courseId}'`,
      `UPDATE account_moderation SET suspended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), suspended_by = '${student.id}', suspension_reason = 'Fixture' WHERE user_id = '${friend.id}'`,
      `INSERT INTO schedule_access_grants (owner_id, viewer_id) VALUES ('${student.id}', '${friend.id}'), ('${friend.id}', '${student.id}')`,
      `INSERT INTO schedule_share_links (owner_id) VALUES ('${student.id}')`,
      `INSERT INTO reports (reporter_id, reported_user_id, reason_category) VALUES ('${friend.id}', '${student.id}', 'other')`,
    ],
  )

  expect(await backend.as(admin).rpcError('admin_delete_user', { p_user_id: NOBODY, p_reason: 'Missing' }))
    .toEqual({ code: 'P0002', message: 'user_not_found' })
  expect(await backend.as(admin).rpcError('admin_delete_user', { p_user_id: null, p_reason: 'Missing' }))
    .toEqual({ code: 'P0002', message: 'user_not_found' })

  await backend.as(admin).rpc('admin_delete_user', { p_user_id: student.id, p_reason: 'Requested by family' })

  await backend.inspect('accounts', ACCOUNTS)
  await backend.inspect('profiles', { pg: 'select id::text as id from public.profiles order by id', sqlite: 'select id from profiles order by id' })
  await backend.inspect('enrollments', {
    pg: 'select student_id::text as student_id, class_id::text as class_id from public.class_enrollments order by student_id, class_id',
    sqlite: 'select student_id, class_id from class_enrollments order by student_id, class_id',
  })
  await backend.inspect('classes keep their rows', {
    pg: 'select id::text as id, created_by::text as created_by from public.classes order by id',
    sqlite: 'select id, created_by from classes order by id',
  })
  await backend.inspect('course creator released', {
    pg: 'select created_by::text as created_by from public.course_names where id = $1',
    sqlite: 'select created_by from course_names where id = ?',
  }, [chemistry.courseId])
  await backend.inspect('grants and share links', {
    pg: `select (select count(*) from public.schedule_access_grants)::int as grants, (select count(*) from public.schedule_share_links)::int as links`,
    sqlite: 'select (select count(*) from schedule_access_grants) as grants, (select count(*) from schedule_share_links) as links',
  })
  await backend.inspect('reports keep their rows', {
    pg: 'select reporter_id::text as reporter_id, reported_user_id::text as reported_user_id from public.reports',
    sqlite: 'select reporter_id, reported_user_id from reports',
  })
  await backend.inspect('moderation', MODERATION)
  await backend.inspect('audit rows', AUDIT_LOG)
  await backend.inspect('activity log', EVENT_LOG)

  // The set-null paths bumped `updated_at` the way the Postgres trigger did.
  const bumped = await backend.sql<{ fresh: number | boolean }>({
    pg: `select (select updated_at from public.classes where id = '${biology.classId}') = (select max(created_at) from public.audit_logs) as fresh`,
    sqlite: `select (select updated_at from classes where id = '${biology.classId}') = (select max(created_at) from audit_logs) as fresh`,
  })
  expect(Boolean(bumped[0].fresh)).toBe(true)
})

scenario('the last administrator cannot be deleted', async (backend) => {
  const admin = await backend.user({ admin: true })
  const other = await backend.user({ admin: true })
  // Deleting an administrator is allowed while another remains, including oneself.
  await backend.as(admin).rpc('admin_delete_user', { p_user_id: other.id, p_reason: 'Left the school' })
  expect(await backend.as(admin).rpcError('admin_delete_user', { p_user_id: admin.id, p_reason: 'Self deletion' }))
    .toEqual({ code: '42501', message: 'cannot_delete_last_administrator' })
  await backend.inspect('accounts', ACCOUNTS)
  await backend.inspect('roles', ROLES)
})

scenario('administrators record a removed profile picture', async (backend) => {
  const admin = await backend.user({ admin: true })
  const student = await backend.user()
  await backend.as(admin).rpc('admin_record_profile_picture_removed', { p_user_id: student.id, p_reason: 'Inappropriate image' })
  expect(await backend.as(admin).rpcError('admin_record_profile_picture_removed', { p_user_id: NOBODY, p_reason: 'Missing' }))
    .toEqual({ code: 'P0002', message: 'user_not_found' })
  expect(await backend.as(admin).rpcError('admin_record_profile_picture_removed', { p_user_id: null, p_reason: 'Missing' }))
    .toEqual({ code: 'P0002', message: 'user_not_found' })
  await backend.inspect('audit rows', AUDIT_LOG)
  await backend.inspect('activity log', EVENT_LOG)
})

scenario('elevated administrators grant elevated access by exact email', async (backend) => {
  // super_admin_event_logs.test.sql: the bootstrap address is elevated without a stored grant.
  const bootstrap = await backend.user({ email: 'danielruoqiao@gmail.com', name: 'Daniel Super' })
  const admin = await backend.user({ admin: true, name: 'Normal Admin' })
  const target = await backend.user({ email: 'elevated-target@test.local', name: 'Elevated Target' })

  expect(await backend.as(bootstrap).rpc('is_current_user_super_admin')).toBe(true)
  expect(await backend.as(admin).rpc('is_current_user_super_admin')).toBe(false)
  expect(await backend.as(admin).rpcError('super_admin_add', { p_email: target.email }))
    .toEqual({ code: '42501', message: 'elevated_administrator_access_required' })

  expect(await backend.as(bootstrap).rpcError('super_admin_add', { p_email: 'nobody@test.local' })).toEqual({ code: 'P0002', message: 'user_not_found' })
  expect(await backend.as(bootstrap).rpcError('super_admin_add', { p_email: null })).toEqual({ code: 'P0002', message: 'user_not_found' })
  expect(await backend.as(bootstrap).rpc('super_admin_add', { p_email: '  Elevated-Target@TEST.local  ' })).toBe(target.id)
  expect(await backend.as(target).rpc('is_current_user_super_admin')).toBe(true)
  // Granting again keeps the first grant and logs again.
  expect(await backend.as(target).rpc('super_admin_add', { p_email: target.email })).toBe(target.id)

  await backend.inspect('grants', {
    pg: 'select user_id::text as user_id, granted_by::text as granted_by from private.super_admins order by user_id',
    sqlite: 'select user_id, granted_by from super_admins order by user_id',
  })
  await backend.inspect('activity log', EVENT_LOG)
})
