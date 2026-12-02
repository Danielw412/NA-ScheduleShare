import { Roles, type RpcModule } from '../../rpc/registry'
import { reportAppIssue, serviceReportAppIssue } from './ingest'
import {
  adminDeleteAppIssue, adminFindAppIssueByReference, adminGetAppIssue, adminGetAppIssueSettings,
  adminListAppIssues, adminSetAppIssueIngest, adminUpdateAppIssueStatus, pruneAppIssues,
} from './triage'

/**
 * First-party issue tracking: error reports from browsers, Edge Functions,
 * the Worker and the Schedule Engine worker, and administrator triage.
 * See docs/observability.md.
 */

export { consumeIssueBudget, ingestAppIssue, reportAppIssue, serviceReportAppIssue } from './ingest'
export { pruneAppIssues } from './triage'

/** Functions callable over HTTP (`POST /rpc/<name>`). */
export const rpcs: RpcModule = {
  // Public attack surface: anonymous visitors may report. Inputs are bounded inside.
  report_app_issue: {
    roles: Roles.anonOrUser,
    handler: (ctx, args) => reportAppIssue(ctx, args.json('p_event')),
  },
  // The Schedule Engine laptop worker reports its failures over HTTP with the service key.
  service_report_app_issue: {
    roles: Roles.service,
    handler: (ctx, args) => {
      const event = args.json('p_event')
      const source = args.text('p_source')
      const userId = args.uuid('p_user_id', { default: null })
      return serviceReportAppIssue(ctx, event, source, userId)
    },
  },
  admin_list_app_issues: {
    roles: Roles.user,
    handler: (ctx, args) => {
      const status = args.text('p_status', { default: 'open' })
      const search = args.text('p_search', { default: null })
      const limit = args.int('p_limit', { default: 50 })
      const offset = args.int('p_offset', { default: 0 })
      return adminListAppIssues(ctx, status, search, limit, offset)
    },
  },
  admin_get_app_issue: {
    roles: Roles.user,
    handler: (ctx, args) => adminGetAppIssue(ctx, args.uuid('p_issue_id')),
  },
  admin_find_app_issue_by_reference: {
    roles: Roles.user,
    handler: (ctx, args) => adminFindAppIssueByReference(ctx, args.text('p_reference')),
  },
  admin_update_app_issue_status: {
    roles: Roles.user,
    handler: (ctx, args) => {
      const issueId = args.uuid('p_issue_id')
      const status = args.text('p_status')
      return adminUpdateAppIssueStatus(ctx, issueId, status)
    },
  },
  admin_delete_app_issue: {
    roles: Roles.user,
    handler: (ctx, args) => adminDeleteAppIssue(ctx, args.uuid('p_issue_id')),
  },
  admin_get_app_issue_settings: {
    roles: Roles.user,
    handler: (ctx) => adminGetAppIssueSettings(ctx),
  },
  admin_set_app_issue_ingest: {
    roles: Roles.user,
    handler: (ctx, args) => adminSetAppIssueIngest(ctx, args.bool('p_enabled')),
  },
}

/** Server-only functions: reachable in-process by the Worker, never routed over HTTP. */
export const internalRpcs: RpcModule = {
  // Daily retention, run by the Worker's cron handler (was a pg_cron job).
  prune_app_issues: {
    roles: Roles.service,
    handler: (ctx) => pruneAppIssues(ctx),
  },
}
