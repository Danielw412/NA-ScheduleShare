import { initObservability } from './client'
import { installGlobalHandlers } from './globalHandlers'
import { consoleTransport } from './transports/console'
import { createDatabaseTransport, type IssueReportPayload } from './transports/database'
import type { Transport } from './types'

export interface ObservabilitySetup {
  /** Sends a report to the first-party issue store; omit when the API is not configured (demo mode). */
  reportIssue?: (payload: IssueReportPayload) => Promise<void>
  /** Extra transports, e.g. createSentryTransport(Sentry) once the SDK is installed. */
  transports?: Transport[]
}

/**
 * Wire up error capture for the browser app. Configuration comes from build
 * environment variables (see .env.example and docs/observability.md):
 *   VITE_APP_RELEASE        release identifier, set to the commit SHA by CI
 *   VITE_ISSUE_REPORTING    "off" disables the first-party issue store
 */
export function setupObservability({ reportIssue, transports = [] }: ObservabilitySetup = {}) {
  const issueReporting = import.meta.env.VITE_ISSUE_REPORTING?.trim().toLowerCase() !== 'off'
  const active: Transport[] = []
  if (import.meta.env.DEV) active.push(consoleTransport)
  if (issueReporting && reportIssue && import.meta.env.PROD) active.push(createDatabaseTransport(reportIssue))
  active.push(...transports)

  initObservability({
    release: import.meta.env.VITE_APP_RELEASE?.trim() || (import.meta.env.DEV ? 'development' : 'unversioned'),
    environment: import.meta.env.MODE,
    transports: active,
  })
  installGlobalHandlers()
}
