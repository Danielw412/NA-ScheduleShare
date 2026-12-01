import { mergeRpcModules, type RpcModule } from '../rpc/registry'
import * as access from './access'
import * as accounts from './accounts'
import * as admin from './admin'
import * as bell from './bell'
import * as catalog from './catalog'
import * as issues from './issues'
import * as reports from './reports'
import * as schedule from './schedule'
import * as scheduleEngine from './schedule-engine'
import * as scheduleImport from './schedule-import'
import * as settings from './settings'
import * as sharing from './sharing'

const domains = { access, accounts, admin, bell, catalog, issues, reports, schedule, scheduleEngine, scheduleImport, settings, sharing }

function collect(key: 'rpcs' | 'internalRpcs'): RpcModule {
  return mergeRpcModules(Object.fromEntries(Object.entries(domains).map(([name, domain]) => [name, domain[key]])))
}

/** Every function routed at `POST /rpc/<name>`. */
export const publicRpcs: RpcModule = collect('rpcs')

/**
 * Functions the original backend granted only to `service_role` for its own
 * Edge Functions and cron jobs. The Worker calls them in-process; they have no
 * HTTP route.
 */
export const internalRpcs: RpcModule = collect('internalRpcs')
