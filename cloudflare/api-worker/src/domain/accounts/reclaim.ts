import type { Ctx } from '../../core/context'
import { writeEventLog } from '../../core/eventLog'
import { revokeAccessGrant } from '../../tables/scheduleAccessGrants'
import { updateAccessRequest } from '../../tables/scheduleAccessRequests'
import { getShareLinkByOwner, newShareToken, updateShareLink } from '../../tables/scheduleShareLinks'

/**
 * Revokes what an account shared and was given, when the account is handed
 * to the person who has just proven they own its email address (see
 * `reclaimAccount` in `src/auth/store.ts`).
 *
 * Password sign-up does not prove an address, so the account may have been
 * created by someone else. Before the real owner uses it, nobody chosen by
 * the previous holder may keep seeing it:
 *
 *  - the public share link gets a new token and is switched off, so the old
 *    URL can never work again (switching it off alone would not be enough:
 *    the next "share" would turn the same token back on);
 *  - schedule access the account granted, and access it was granted, ends;
 *  - pending access requests to and from the account are closed.
 *
 * The profile and schedule themselves are kept: for the usual case, a
 * student who signed up with a password and later proves the address, they
 * are the student's own.
 */
export function revokeSharedAccess(ctx: Ctx, userId: string): void {
  const link = getShareLinkByOwner(ctx, userId)
  if (link) updateShareLink(ctx, link.id, { token: newShareToken(ctx), enabled: false })

  const grants = ctx.db.all<{ owner_id: string; viewer_id: string }>(
    'SELECT owner_id, viewer_id FROM schedule_access_grants WHERE (owner_id = ? OR viewer_id = ?) AND revoked_at IS NULL',
    userId, userId,
  )
  for (const grant of grants) revokeAccessGrant(ctx, grant.owner_id, grant.viewer_id)

  const requests = ctx.db.all<{ id: string; requester_id: string }>(
    `SELECT id, requester_id FROM schedule_access_requests WHERE (owner_id = ? OR requester_id = ?) AND status = 'pending'`,
    userId, userId,
  )
  for (const request of requests) {
    // The account's own requests are withdrawn; requests made to it are declined.
    updateAccessRequest(ctx, request.id, {
      status: request.requester_id === userId ? 'canceled' : 'declined',
      responded_at: ctx.now,
      updated_at: ctx.now,
    })
  }

  writeEventLog(ctx, {
    category: 'security', name: 'account_reclaimed', actorId: null, subjectId: userId, targetType: 'user', targetId: userId,
    result: 'succeeded',
    metadata: { share_link_replaced: link !== undefined, grants_revoked: grants.length, requests_closed: requests.length },
  })
}
