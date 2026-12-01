import { expect } from 'vitest'
import { scenario, type ScenarioBackend, type TestUser } from '../support/scenario'
import { arrange, fixtureId, setEnrollmentActive, setPrivacy, setSuspended } from './fixtures'

/** Ported from supabase/tests/database/schedule_access.test.sql, plus every error branch and caller role. */

const ACCESS_EVENTS = {
  pg: `select event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata, actor_name, subject_name
       from public.event_logs
       where event_type in ('schedule_access_requested', 'schedule_access_denied', 'schedule_access_request_cancelled', 'schedule_access_allowed', 'schedule_access_revoked')
       order by created_at, event_type`,
  sqlite: `select event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata, actor_name, subject_name
           from event_logs
           where event_type in ('schedule_access_requested', 'schedule_access_denied', 'schedule_access_request_cancelled', 'schedule_access_allowed', 'schedule_access_revoked')
           order by created_at, event_type`,
}

const REQUEST_ROWS = {
  pg: `select requester_id, owner_id, status::text as status,
              case when requester_read_at is null then 'unread' else 'read' end as read_state,
              case when responded_at is null then 'open' else 'answered' end as answer_state,
              case when updated_at >= created_at then 'ok' else 'bad' end as updated_state
       from public.schedule_access_requests order by created_at`,
  sqlite: `select requester_id, owner_id, status,
                  case when requester_read_at is null then 'unread' else 'read' end as read_state,
                  case when responded_at is null then 'open' else 'answered' end as answer_state,
                  case when updated_at >= created_at then 'ok' else 'bad' end as updated_state
           from schedule_access_requests order by created_at`,
}

const GRANT_ROWS = {
  pg: `select owner_id, viewer_id, granted_via, case when revoked_at is null then 'active' else 'revoked' end as state
       from public.schedule_access_grants order by owner_id, viewer_id`,
  sqlite: `select owner_id, viewer_id, granted_via, case when revoked_at is null then 'active' else 'revoked' end as state
           from schedule_access_grants order by owner_id, viewer_id`,
}

const METRICS = {
  pg: `select user_id, schedule_access_request_count from private.user_activity_metrics where schedule_access_request_count > 0 order by user_id`,
  sqlite: `select user_id, schedule_access_request_count from user_activity_metrics where schedule_access_request_count > 0 order by user_id`,
}

interface AccessDirectoryRow {
  student_id: string
  full_name: string
  can_view_schedule: boolean
  they_can_view_yours: string
  you_can_view_theirs: string
  outgoing_request_pending: boolean
}

interface Notifications {
  count: number
  notifications: Array<{ request_id: string; kind: string; status: string; student_id: string; full_name: string; read: boolean }>
}

const BIOLOGY = fixtureId('a', 1)
const MATHEMATICS = fixtureId('a', 2)
const BIOLOGY_CLASS = fixtureId('c', 1)
const MATHEMATICS_CLASS = fixtureId('c', 2)

async function accessFixture(backend: ScenarioBackend): Promise<{ owner: TestUser; viewer: TestUser; third: TestUser; admin: TestUser; viewerEnrollment: string }> {
  const owner = await backend.user({ name: 'Private Owner', grade: 11, privacy: 'private' })
  const viewer = await backend.user({ name: 'Target Viewer', grade: 11, privacy: 'private' })
  const third = await backend.user({ name: 'Unrelated Student', grade: 11, privacy: 'private' })
  const admin = await backend.user({ name: 'Access Admin', grade: 11, privacy: 'private', admin: true })
  const viewerEnrollment = fixtureId('e', 2)
  await arrange(backend, {
    courses: [{ id: BIOLOGY, name: 'Zeta Targeted Biology' }, { id: MATHEMATICS, name: 'Zeta Viewer Mathematics' }],
    classes: [
      { id: BIOLOGY_CLASS, courseId: BIOLOGY, teacher: 'Darwin', slots: [{ day: 'A', period: 2 }] },
      { id: MATHEMATICS_CLASS, courseId: MATHEMATICS, teacher: 'Noether', slots: [{ day: 'B', period: 3 }] },
    ],
    enrollments: [
      { id: fixtureId('e', 1), student: owner, classId: BIOLOGY_CLASS },
      { id: viewerEnrollment, student: viewer, classId: MATHEMATICS_CLASS },
    ],
  })
  return { owner, viewer, third, admin, viewerEnrollment }
}

function rowFor(rows: AccessDirectoryRow[], student: TestUser): AccessDirectoryRow | undefined {
  return rows.find((row) => row.student_id === student.id)
}

/** Sends a request as `requester` and returns its id. */
async function request(backend: ScenarioBackend, requester: TestUser, owner: TestUser): Promise<string> {
  return backend.as(requester).rpc<string>('request_schedule_access', { p_owner_id: owner.id })
}

scenario('a private schedule is shared through a request, approval, decline, cancellation, and revocation', async (backend) => {
  const { owner, viewer, admin, viewerEnrollment } = await accessFixture(backend)

  expect(await backend.as(viewer).rpcError('get_visible_schedule', { p_student_id: owner.id })).toMatchObject({ code: '42501', message: 'schedule_not_visible' })
  const requestId = await request(backend, viewer, owner)
  // Repeating a pending request reuses it.
  expect(await backend.as(viewer).rpc('request_schedule_access', { p_owner_id: owner.id })).toBe(requestId)

  const viewerDirectory = await backend.as(viewer).rpc<AccessDirectoryRow[]>('search_student_access_directory', { p_query: '' })
  expect(rowFor(viewerDirectory, owner)).toMatchObject({ full_name: 'Private', can_view_schedule: false, outgoing_request_pending: true, you_can_view_theirs: 'private', they_can_view_yours: 'no_access' })

  const ownerBadge = await backend.as(owner).rpc<Notifications>('get_schedule_access_notifications')
  expect(ownerBadge.count).toBe(1)
  expect(ownerBadge.notifications[0]).toMatchObject({ kind: 'incoming_request', status: 'pending', student_id: viewer.id, full_name: 'Target Viewer', read: false })

  await backend.as(owner).rpc('respond_schedule_access_request', { p_request_id: requestId, p_allow: true })
  expect(rowFor(await backend.as(owner).rpc<AccessDirectoryRow[]>('search_student_access_directory', { p_query: '' }), viewer))
    .toMatchObject({ they_can_view_yours: 'approved_by_you', you_can_view_theirs: 'private', full_name: 'Target' })

  expect(await backend.as(viewer).rpc<unknown[]>('get_visible_schedule', { p_student_id: owner.id })).toHaveLength(1)
  // Access is one-way.
  expect(await backend.as(owner).rpcError('get_visible_schedule', { p_student_id: viewer.id })).toMatchObject({ code: '42501', message: 'schedule_not_visible' })
  expect(rowFor(await backend.as(viewer).rpc<AccessDirectoryRow[]>('search_student_access_directory', { p_query: '' }), owner))
    .toMatchObject({ you_can_view_theirs: 'approved_by_them', full_name: 'Private Owner', can_view_schedule: true, outgoing_request_pending: false })

  const approval = await backend.as(viewer).rpc<Notifications>('get_schedule_access_notifications', { p_limit: 30 })
  expect(approval.count).toBe(1)
  expect(approval.notifications).toEqual([expect.objectContaining({ kind: 'request_update', status: 'approved', full_name: 'Private Owner', read: false })])
  await backend.as(viewer).rpc('mark_schedule_access_notifications_read')
  const afterRead = await backend.as(viewer).rpc<Notifications>('get_schedule_access_notifications')
  expect(afterRead.count).toBe(0)
  expect(afterRead.notifications[0].read).toBe(true)

  // Privacy access takes precedence over a redundant grant, and the grant survives privacy changes.
  await setPrivacy(backend, owner, 'school')
  expect(rowFor(await backend.as(owner).rpc<AccessDirectoryRow[]>('search_student_access_directory', { p_query: '' }), viewer)?.they_can_view_yours).toBe('everyone_allowed')
  await setPrivacy(backend, owner, 'private')
  expect(rowFor(await backend.as(owner).rpc<AccessDirectoryRow[]>('search_student_access_directory', { p_query: '' }), viewer)?.they_can_view_yours).toBe('approved_by_you')

  // The grant survives class enrollment changes.
  await setEnrollmentActive(backend, viewerEnrollment, false)
  expect(await backend.as(viewer).rpc<unknown[]>('get_visible_schedule', { p_student_id: owner.id })).toHaveLength(1)
  await setEnrollmentActive(backend, viewerEnrollment, true)

  await backend.as(owner).rpc('remove_schedule_access', { p_viewer_id: viewer.id })
  expect(await backend.as(viewer).rpcError('get_visible_schedule', { p_student_id: owner.id })).toMatchObject({ code: '42501', message: 'schedule_not_visible' })
  // Once access is gone, the answered request shows only the owner's first name.
  expect((await backend.as(viewer).rpc<Notifications>('get_schedule_access_notifications')).notifications[0].full_name).toBe('Private')

  const secondRequest = await request(backend, viewer, owner)
  expect(secondRequest).not.toBe(requestId)
  await backend.as(owner).rpc('respond_schedule_access_request', { p_request_id: secondRequest, p_allow: false })
  const decline = await backend.as(viewer).rpc<Notifications>('get_schedule_access_notifications')
  expect(decline.count).toBe(1)
  expect(decline.notifications.map((item) => item.status)).toEqual(['declined', 'approved'])
  await backend.as(viewer).rpc('mark_schedule_access_notifications_read')

  await backend.as(viewer).rpc('request_schedule_access', { p_owner_id: owner.id })
  await backend.as(viewer).rpc('cancel_schedule_access_request', { p_owner_id: owner.id })
  expect((await backend.as(owner).rpc<Notifications>('get_schedule_access_notifications')).count).toBe(0)

  await backend.as(viewer).rpc('request_schedule_access', { p_owner_id: owner.id })
  // Allowing access directly also approves that student's pending request.
  await backend.as(owner).rpc('allow_schedule_access', { p_viewer_id: viewer.id })
  expect(rowFor(await backend.as(owner).rpc<AccessDirectoryRow[]>('search_student_access_directory', { p_query: '' }), viewer)?.they_can_view_yours).toBe('approved_by_you')
  await backend.as(owner).rpc('remove_schedule_access', { p_viewer_id: viewer.id })

  // Administrator access still applies.
  expect(await backend.as(admin).rpc<unknown[]>('get_visible_schedule', { p_student_id: owner.id })).toHaveLength(1)

  const requests = await backend.inspect<{ status: string }>('access requests', REQUEST_ROWS)
  expect(requests.map((row) => row.status)).toEqual(['approved', 'declined', 'canceled', 'approved'])
  expect(await backend.inspect('access grants', GRANT_ROWS)).toEqual([{ owner_id: owner.id, viewer_id: viewer.id, granted_via: 'request', state: 'revoked' }])
  expect(await backend.inspect('request metrics', METRICS)).toEqual([{ user_id: viewer.id, schedule_access_request_count: 4 }])
  const events = await backend.inspect<{ event_type: string; metadata: Record<string, unknown> }>('access events', ACCESS_EVENTS)
  expect(events.map((event) => event.event_type)).toEqual([
    'schedule_access_requested', 'schedule_access_allowed', 'schedule_access_revoked',
    'schedule_access_requested', 'schedule_access_denied',
    'schedule_access_requested', 'schedule_access_request_cancelled',
    'schedule_access_requested', 'schedule_access_allowed', 'schedule_access_revoked',
  ])
  expect(events[1].metadata).toMatchObject({ request_id: requestId, granted_via: 'request', allowed: true, decided_by: owner.id })
  expect(events[4].metadata).toMatchObject({ request_id: secondRequest, allowed: false, decided_by: owner.id })
})

scenario('owners can allow access without a request, and repeated grants and removals are idempotent', async (backend) => {
  const { owner, viewer, third } = await accessFixture(backend)

  await backend.as(owner).rpc('allow_schedule_access', { p_viewer_id: viewer.id })
  // A second allow refreshes the active grant without another event.
  await backend.as(owner).rpc('allow_schedule_access', { p_viewer_id: viewer.id })
  expect(await backend.as(viewer).rpc<unknown[]>('get_visible_schedule', { p_student_id: owner.id })).toHaveLength(1)
  // Requesting access that is already available is refused.
  expect(await backend.as(viewer).rpcError('request_schedule_access', { p_owner_id: owner.id })).toMatchObject({ code: '42501', message: 'schedule_access_already_available' })

  await backend.as(owner).rpc('remove_schedule_access', { p_viewer_id: viewer.id })
  // Removing again, or removing a viewer who never had access, changes nothing.
  await backend.as(owner).rpc('remove_schedule_access', { p_viewer_id: viewer.id })
  await backend.as(owner).rpc('remove_schedule_access', { p_viewer_id: third.id })
  // Allowing again restores the revoked grant as a manual grant.
  await backend.as(owner).rpc('allow_schedule_access', { p_viewer_id: viewer.id })

  expect(await backend.inspect('access grants', GRANT_ROWS)).toEqual([{ owner_id: owner.id, viewer_id: viewer.id, granted_via: 'manual', state: 'active' }])
  const events = await backend.inspect<{ event_type: string; metadata: Record<string, unknown> }>('access events', ACCESS_EVENTS)
  expect(events.map((event) => event.event_type)).toEqual(['schedule_access_allowed', 'schedule_access_revoked', 'schedule_access_allowed'])
  expect(events[0].metadata).toMatchObject({ request_id: null, granted_via: 'manual' })
})

scenario('access workflow errors match the original', async (backend) => {
  const { owner, viewer, third } = await accessFixture(backend)
  const suspended = await backend.user({ name: 'Suspended Requester', grade: 11, privacy: 'private' })
  const visible = await backend.user({ name: 'Visible Student', grade: 11, privacy: 'school' })
  const missing = '00000000-0000-4000-8000-0000000000ff'

  // request_schedule_access
  expect(await backend.as(viewer).rpcError('request_schedule_access', { p_owner_id: null })).toMatchObject({ code: '22023', message: 'invalid_schedule_access_target' })
  expect(await backend.as(viewer).rpcError('request_schedule_access', { p_owner_id: viewer.id })).toMatchObject({ code: '22023', message: 'invalid_schedule_access_target' })
  expect(await backend.as(viewer).rpcError('request_schedule_access', { p_owner_id: missing })).toMatchObject({ code: 'P0002', message: 'schedule_access_target_unavailable' })
  expect(await backend.as(viewer).rpcError('request_schedule_access', { p_owner_id: visible.id })).toMatchObject({ code: '42501', message: 'schedule_access_already_available' })
  expect((await backend.as(viewer).rpcError('request_schedule_access', { p_owner_id: 'not-a-uuid' })).code).toBe('22P02')
  expect((await backend.as(viewer).rpcError('request_schedule_access', {})).code).toBe('PGRST202')

  // cancel_schedule_access_request
  expect(await backend.as(viewer).rpcError('cancel_schedule_access_request', { p_owner_id: owner.id })).toMatchObject({ code: 'P0002', message: 'schedule_access_request_not_pending' })
  expect(await backend.as(viewer).rpcError('cancel_schedule_access_request', { p_owner_id: null })).toMatchObject({ code: 'P0002', message: 'schedule_access_request_not_pending' })

  // respond_schedule_access_request
  const requestId = await request(backend, viewer, owner)
  expect(await backend.as(third).rpcError('respond_schedule_access_request', { p_request_id: requestId, p_allow: true })).toMatchObject({ code: 'P0002', message: 'schedule_access_request_not_pending' })
  expect(await backend.as(viewer).rpcError('respond_schedule_access_request', { p_request_id: requestId, p_allow: true })).toMatchObject({ code: 'P0002', message: 'schedule_access_request_not_pending' })
  expect(await backend.as(owner).rpcError('respond_schedule_access_request', { p_request_id: missing, p_allow: true })).toMatchObject({ code: 'P0002' })
  expect(await backend.as(owner).rpcError('respond_schedule_access_request', { p_request_id: null, p_allow: true })).toMatchObject({ code: 'P0002' })
  // A null decision declines.
  await backend.as(owner).rpc('respond_schedule_access_request', { p_request_id: requestId, p_allow: null })
  expect(await backend.as(owner).rpcError('respond_schedule_access_request', { p_request_id: requestId, p_allow: true })).toMatchObject({ code: 'P0002', message: 'schedule_access_request_not_pending' })

  // Approving a request from an account suspended after asking is refused; the request stays pending.
  const suspendedRequest = await request(backend, suspended, owner)
  await setSuspended(backend, suspended, true)
  expect(await backend.as(owner).rpcError('respond_schedule_access_request', { p_request_id: suspendedRequest, p_allow: true })).toMatchObject({ code: 'P0002', message: 'schedule_access_target_unavailable' })
  // The badge still counts it, but the feed leaves it out.
  const badge = await backend.as(owner).rpc<Notifications>('get_schedule_access_notifications')
  expect(badge.count).toBe(1)
  expect(badge.notifications).toEqual([])
  // Declining it does not need the requester to be active.
  await backend.as(owner).rpc('respond_schedule_access_request', { p_request_id: suspendedRequest, p_allow: false })

  // allow_schedule_access / remove_schedule_access
  expect(await backend.as(owner).rpcError('allow_schedule_access', { p_viewer_id: null })).toMatchObject({ code: '22023', message: 'invalid_schedule_access_target' })
  expect(await backend.as(owner).rpcError('allow_schedule_access', { p_viewer_id: owner.id })).toMatchObject({ code: '22023', message: 'invalid_schedule_access_target' })
  expect(await backend.as(owner).rpcError('allow_schedule_access', { p_viewer_id: suspended.id })).toMatchObject({ code: 'P0002', message: 'schedule_access_target_unavailable' })
  expect(await backend.as(owner).rpcError('allow_schedule_access', { p_viewer_id: missing })).toMatchObject({ code: 'P0002', message: 'schedule_access_target_unavailable' })
  expect(await backend.as(owner).rpcError('remove_schedule_access', { p_viewer_id: null })).toMatchObject({ code: '22023', message: 'invalid_schedule_access_target' })
  expect(await backend.as(owner).rpcError('remove_schedule_access', { p_viewer_id: owner.id })).toMatchObject({ code: '22023', message: 'invalid_schedule_access_target' })

  // A suspended caller can do nothing.
  for (const [name, args] of [
    ['request_schedule_access', { p_owner_id: owner.id }],
    ['cancel_schedule_access_request', { p_owner_id: owner.id }],
    ['respond_schedule_access_request', { p_request_id: requestId, p_allow: true }],
    ['allow_schedule_access', { p_viewer_id: viewer.id }],
    ['remove_schedule_access', { p_viewer_id: viewer.id }],
    ['get_schedule_access_notifications', {}],
    ['mark_schedule_access_notifications_read', {}],
  ] as const) {
    expect(await backend.as(suspended).rpcError(name, args)).toMatchObject({ code: '42501', message: 'active_account_required' })
  }

  expect((await backend.inspect<{ status: string }>('access requests', REQUEST_ROWS)).map((row) => row.status)).toEqual(['declined', 'declined'])
  expect(await backend.inspect('access grants', GRANT_ROWS)).toEqual([])
  await backend.inspect('access events', ACCESS_EVENTS)
})

scenario('signed-out and server callers cannot use the signed-in access functions', async (backend) => {
  const { owner, viewer } = await accessFixture(backend)
  const calls: Array<[string, Record<string, unknown>]> = [
    ['get_visible_schedule', { p_student_id: owner.id }],
    ['get_classmates', {}],
    ['get_class_members', { p_class_id: BIOLOGY_CLASS }],
    ['search_student_directory', {}],
    ['search_student_access_directory', {}],
    ['request_schedule_access', { p_owner_id: owner.id }],
    ['cancel_schedule_access_request', { p_owner_id: owner.id }],
    ['respond_schedule_access_request', { p_request_id: owner.id, p_allow: true }],
    ['allow_schedule_access', { p_viewer_id: viewer.id }],
    ['remove_schedule_access', { p_viewer_id: viewer.id }],
    ['get_schedule_access_notifications', {}],
    ['mark_schedule_access_notifications_read', {}],
  ]
  for (const [name, args] of calls) {
    expect(await backend.anon.rpcError(name, args)).toMatchObject({ code: '42501', message: `permission denied for function ${name}` })
    // The original granted these to service_role, but their bodies lived in the private schema, which only
    // signed-in users could use, so the call failed with "permission denied for schema private". The port
    // rejects the role before running anything ("permission denied for function ..."): same code, different
    // wording, so only the code is compared.
    expect((await backend.service.rpcError(name, args, { compare: false })).code).toBe('42501')
  }
})

scenario('notification feeds order incoming requests first, newest first, and clamp the limit', async (backend) => {
  const { owner, viewer, third } = await accessFixture(backend)
  const fourth = await backend.user({ name: 'Fourth Student', grade: 12, privacy: 'private' })

  await backend.as(viewer).rpc('request_schedule_access', { p_owner_id: owner.id })
  await backend.as(third).rpc('request_schedule_access', { p_owner_id: owner.id })
  const ownRequest = await request(backend, owner, fourth)
  await backend.as(fourth).rpc('respond_schedule_access_request', { p_request_id: ownRequest, p_allow: true })

  const feed = await backend.as(owner).rpc<Notifications>('get_schedule_access_notifications')
  expect(feed.count).toBe(3)
  expect(feed.notifications.map((item) => [item.kind, item.full_name])).toEqual([
    ['incoming_request', 'Unrelated Student'],
    ['incoming_request', 'Target Viewer'],
    ['request_update', 'Fourth Student'],
  ])
  expect((await backend.as(owner).rpc<Notifications>('get_schedule_access_notifications', { p_limit: 0 })).notifications).toHaveLength(1)
  expect((await backend.as(owner).rpc<Notifications>('get_schedule_access_notifications', { p_limit: 2 })).notifications).toHaveLength(2)
  expect((await backend.as(owner).rpc<Notifications>('get_schedule_access_notifications', { p_limit: null })).notifications).toHaveLength(3)
  expect((await backend.as(owner).rpc<Notifications>('get_schedule_access_notifications', { p_limit: 500 })).notifications).toHaveLength(3)

  // Once a requester can see the schedule some other way, their pending request leaves the owner's queue.
  await setPrivacy(backend, owner, 'school')
  const afterPrivacy = await backend.as(owner).rpc<Notifications>('get_schedule_access_notifications')
  expect(afterPrivacy.count).toBe(1)
  expect(afterPrivacy.notifications.map((item) => item.kind)).toEqual(['request_update'])

  // Marking read touches only answered requests and does not change updated_at.
  await backend.as(viewer).rpc('mark_schedule_access_notifications_read')
  await backend.as(owner).rpc('mark_schedule_access_notifications_read')
  await backend.inspect('access requests', REQUEST_ROWS)
  await backend.inspect('access events', ACCESS_EVENTS)
})
