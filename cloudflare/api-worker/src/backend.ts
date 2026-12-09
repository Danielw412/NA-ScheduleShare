import { createClock, type Caller, type Clock, type Ctx } from './core/context'
import { ApiError, errorBody, type ErrorBody } from './core/errors'
import { isActiveUser, isAdmin, isSuperAdmin } from './core/guards'
import type { Db } from './db/types'
import { internalRpcs, publicRpcs } from './domain'
import { executeRpc, inTransaction } from './rpc/execute'
import { mergeRpcModules, type RpcModule } from './rpc/registry'
import {
  beginImport,
  deployedSchema,
  finishImport,
  ImportError,
  importRows,
  importStatus,
  requireActiveImport,
  tableChecksum,
  type BeginImportResult,
  type DeployedSchema,
  type FinishImportResult,
  type ImportRowsResult,
  type ImportStatus,
  type TableChecksum,
} from './admin/import'
import { migrations } from './db/migrations'
import {
  AUTH_POLICY,
  completeGoogleSignIn,
  consumeAuthRateLimit,
  consumeOAuthState,
  createOAuthState,
  findSession,
  passwordParams,
  pruneAuthState,
  redeemOAuthExchange,
  redeemRecoveryToken,
  requestPasswordRecovery,
  revokeAllSessions,
  revokeCredentials,
  setRecoveredPassword,
  signInWithPassword,
  signOutEverywhere,
  signUpWithPassword,
  type GoogleProfile,
  type GoogleSignInResult,
  type IssuedSession,
  type OAuthStatePayload,
  type PasswordParams,
  type RateLimit,
  type RecoveryRequest,
  type ReclaimHook,
  type SetPasswordResult,
  type SignInResult,
  type SignUpResult,
} from './auth/store'
import type { PasswordCredential } from './auth/password'
import { removeAccount } from './domain/admin/accountRemoval'
import { pendingPicture, pictureObject, retirePicture, retirePictures, selectPicture, startPicture } from './tables/profilePictures'
import {
  forgetR2Objects, pruneR2Usage, r2Usage, reconcileR2Page, reserveR2,
  type ListedObject, type R2Decision, type R2Reservation, type R2UsageReport,
} from './storage/budget'

/**
 * The backend as the Worker sees it: every operation is one synchronous call
 * that runs in one transaction. The Durable Object exposes these methods over
 * RPC; tests call them directly on an in-memory database.
 *
 * Results are returned as values, never thrown across the Durable Object
 * boundary: a contract error becomes `{ ok: false, error }`.
 */

export type Envelope<T> = { ok: true; value: T } | { ok: false; error: ErrorBody; authenticated: boolean }

export interface BackendConfig {
  /** Key for hashing rate-limit subjects (IP addresses, emails). */
  hashKey: string
}

export interface RpcCall {
  /** The bearer session token, if the request carried one. */
  token: string | null
  /** True when the request presented the valid service key. */
  service: boolean
  name: string
  args: unknown
}

export interface SessionView {
  user: { id: string; email: string }
  recovery: boolean
}

const SERVICE: Caller = { role: 'service', userId: null }
const SESSION_INVALID = new ApiError('session_invalid', 'Your session has ended. Please sign in again.')
/** A session opened by a password-reset link: it can set a password and nothing else. */
const RECOVERY_SESSION = new ApiError('recovery_session', 'Choose a new password to finish signing in.')

export class Backend {
  private readonly clock: Clock
  private readonly serviceRegistry: RpcModule
  /** Revokes what an unproven previous holder of an account shared; see `completeGoogleSignIn`. */
  reclaimHook: ReclaimHook | undefined

  constructor(private readonly db: Db, private readonly config: BackendConfig, clock: Clock = createClock()) {
    this.clock = clock
    this.serviceRegistry = mergeRpcModules({ public: publicRpcs, internal: internalRpcs })
  }

  private runtime() {
    return { db: this.db, clock: this.clock, hashKey: this.config.hashKey }
  }

  private envelope<T>(authenticated: boolean, work: () => T): Envelope<T> {
    try {
      return { ok: true, value: work() }
    } catch (error) {
      if (error instanceof ApiError) return { ok: false, error: errorBody(error), authenticated }
      throw error
    }
  }

  /** Runs server-internal work as the service caller in one transaction. */
  private internal<T>(work: (ctx: Ctx) => T): T {
    return inTransaction(this.runtime(), SERVICE, work)
  }

  // ------------------------------------------------------------ RPC

  /**
   * Executes `POST /rpc/<name>`. The session is resolved in the same
   * transaction as the function, so a session revoked a moment ago is
   * already invalid here.
   */
  callRpc(call: RpcCall): Envelope<unknown> {
    let authenticated = false
    try {
      const value = inTransaction(this.runtime(), SERVICE, (ctx) => {
        let caller: Caller
        if (call.service) {
          caller = SERVICE
        } else if (call.token) {
          const session = findSession(ctx, call.token)
          if (!session) throw SESSION_INVALID
          if (session.recoveryOnly) throw RECOVERY_SESSION
          caller = { role: 'authenticated', userId: session.userId }
          authenticated = true
        } else {
          caller = { role: 'anon', userId: null }
        }
        return executeRpc({ ...this.runtime(), registry: publicRpcs }, caller, call.name, call.args)
      })
      return { ok: true, value }
    } catch (error) {
      if (error instanceof ApiError) return { ok: false, error: errorBody(error), authenticated }
      throw error
    }
  }

  /** Executes a server-only function (former Edge Function and cron callers). Never reachable from HTTP. */
  callInternal(name: string, args: unknown): Envelope<unknown> {
    return this.envelope(true, () => executeRpc({ ...this.runtime(), registry: this.serviceRegistry }, SERVICE, name, args))
  }

  /** Executes a function as a specific signed-in user, for Worker routes that already resolved the session. */
  callAsUser(userId: string, name: string, args: unknown): Envelope<unknown> {
    return this.envelope(true, () => executeRpc({ ...this.runtime(), registry: publicRpcs }, { role: 'authenticated', userId }, name, args))
  }

  // ------------------------------------------------------------ sessions

  avatarOwnerExists(userId: string): boolean {
    return this.db.get('SELECT 1 FROM profiles WHERE id = ?', userId) !== undefined
  }

  avatarLocation(userId: string) {
    return pictureObject(this.db, userId)
  }

  startAvatarUpload(token: string | null) {
    const access = this.access(token)
    if (!access) return { status: 401 } as const
    if (!access.active) return { status: 403 } as const
    return { status: 200, userId: access.userId, key: startPicture(this.db, access.userId) } as const
  }

  publishAvatar(token: string | null, userId: string, key: string | null) {
    // Uploads can outlive their session, a role change or even a database restore.
    // Resolve the session again in the same synchronous call that selects the R2 object.
    const access = this.access(token)
    if (!access || !(access.userId === userId ? access.active : key === null && access.admin) || (key && !pendingPicture(this.db, key))) {
      return { accepted: false, previous: null }
    }
    return { accepted: true, previous: selectPicture(this.db, userId, key) }
  }

  session(token: string | null): SessionView | null {
    return this.internal((ctx) => {
      const session = findSession(ctx, token)
      return session ? { user: { id: session.userId, email: session.email }, recovery: session.recoveryOnly } : null
    })
  }

  /**
   * Who the token belongs to and what that account may do, for Worker routes
   * that guard something outside the database (profile pictures in R2).
   * A reset-link session is nobody here: it may only set a password.
   */
  access(token: string | null): { userId: string; active: boolean; admin: boolean; superAdmin: boolean } | null {
    return this.internal((ctx) => {
      const session = findSession(ctx, token)
      if (!session || session.recoveryOnly) return null
      return {
        userId: session.userId,
        active: isActiveUser(ctx, session.userId),
        admin: isAdmin(ctx, session.userId),
        superAdmin: isSuperAdmin(ctx, session.userId),
      }
    })
  }

  signOut(token: string | null): void {
    this.internal((ctx) => {
      const session = findSession(ctx, token)
      if (session) signOutEverywhere(ctx, session)
    })
  }

  // ------------------------------------------------------------ account deletion (routes: functions/deleteAccount)

  /** Ends every session of the account, as the former global `auth.admin.signOut` did (no sign-out event is logged). */
  revokeSessionsOf(userId: string): void {
    this.internal((ctx) => revokeAllSessions(ctx, userId))
  }

  /**
   * Deletes the account the Worker resolved from the caller's own session
   * (formerly `auth.admin.deleteUser`): sessions and pending tokens, then
   * `removeAccount`, in one transaction. False when the account is already gone.
   */
  deleteOwnAccount(userId: string): boolean {
    return this.internal((ctx) => {
      if (ctx.db.get('SELECT 1 AS present FROM auth_users WHERE id = ?', userId) === undefined) return false
      revokeCredentials(ctx, userId)
      removeAccount(ctx, userId)
      return true
    })
  }

  // ------------------------------------------------------------ password flows

  /** Counts an attempt against a limit; false means the caller must refuse the request. */
  reserve(bucket: string, subject: string, limit: RateLimit): boolean {
    return this.internal((ctx) => consumeAuthRateLimit(ctx, this.config.hashKey, bucket, subject, limit))
  }

  signUp(input: { email: string; ip: string; password: PasswordCredential }): SignUpResult {
    return this.internal((ctx) => signUpWithPassword(ctx, this.config.hashKey, input))
  }

  passwordParams(input: { email: string; ip: string }): PasswordParams {
    return this.internal((ctx) => passwordParams(ctx, this.config.hashKey, input))
  }

  signInWithPassword(input: { email: string; ip: string; verifier: string }): SignInResult {
    return this.internal((ctx) => signInWithPassword(ctx, this.config.hashKey, input))
  }

  requestPasswordRecovery(input: { email: string; ip: string }): RecoveryRequest {
    return this.internal((ctx) => requestPasswordRecovery(ctx, this.config.hashKey, input))
  }

  redeemRecoveryToken(token: string | null): IssuedSession | null {
    return this.internal((ctx) => redeemRecoveryToken(ctx, token, this.reclaimHook))
  }

  setRecoveredPassword(token: string | null, password: PasswordCredential): SetPasswordResult {
    return this.internal((ctx) => setRecoveredPassword(ctx, findSession(ctx, token), password))
  }

  // ------------------------------------------------------------ Google sign-in

  createOAuthState(payload: OAuthStatePayload): string {
    return this.internal((ctx) => createOAuthState(ctx, payload))
  }

  consumeOAuthState(state: string | null, browserBinding: string): OAuthStatePayload | null {
    return this.internal((ctx) => consumeOAuthState(ctx, state, browserBinding))
  }

  completeGoogleSignIn(profile: GoogleProfile, clientChallenge: string): GoogleSignInResult {
    return this.internal((ctx) => completeGoogleSignIn(ctx, profile, clientChallenge, this.reclaimHook))
  }

  redeemOAuthExchange(code: string | null, presentedChallenge: string): IssuedSession | null {
    return this.internal((ctx) => redeemOAuthExchange(ctx, code, presentedChallenge))
  }

  // ------------------------------------------------------------ housekeeping

  pruneAuthState(): void {
    this.internal((ctx) => pruneAuthState(ctx))
  }

  // ------------------------------------------------------------ R2 free-tier budget (src/storage/budget.ts)

  /** Reserves one R2 operation before the Worker performs it, or refuses it. */
  r2Reserve(request: R2Reservation): R2Decision {
    const logRefusals = !importStatus(this.db).inProgress
    return this.internal((ctx) => reserveR2(ctx, request, { logRefusals }))
  }

  /** Records objects the Worker has deleted. */
  r2Forget(keys: string[]): void {
    this.internal((ctx) => forgetR2Objects(ctx, keys))
  }

  /** The database's current time, which a reconciliation run compares ledger rows against. */
  r2ReconcileBegin(): string {
    return this.internal((ctx) => ctx.now)
  }

  r2ReconcilePage(page: ListedObject[], after: string | null, through: string | null, listedAt: string): void {
    this.internal((ctx) => reconcileR2Page(ctx, page, after, through, listedAt))
  }

  /** Today's R2 use against its limits; also drops old usage rows. */
  r2Usage(): R2UsageReport {
    return this.internal((ctx) => {
      pruneR2Usage(ctx)
      return r2Usage(ctx)
    })
  }

  // ------------------------------------------------------------ production data import (maintenance mode only; see routes/adminImport.ts)

  /**
   * Runs one import step and returns its failures as values. The loader
   * manages its own transactions: each step is atomic, and a failed step
   * leaves nothing behind.
   */
  private importStep<T>(work: () => T): ImportEnvelope<T> {
    try {
      return { ok: true, value: work() }
    } catch (error) {
      if (error instanceof ImportError) return { ok: false, error: { code: error.code, message: error.message, details: error.details } }
      throw error
    }
  }

  /** The deployed schema and whether an import is in progress; read-only. */
  dataImportStatus(): ImportEnvelope<{ schema: DeployedSchema; import: ImportStatus }> {
    return this.importStep(() => ({ schema: deployedSchema(this.db, migrations), import: importStatus(this.db) }))
  }

  dataImportBegin(input: { importId: unknown; confirm: unknown; expectedFingerprint: unknown; takeover: unknown }): ImportEnvelope<BeginImportResult> {
    return this.importStep(() => beginImport(this.db, deployedSchema(this.db, migrations), {
      importId: typeof input.importId === 'string' ? input.importId : '',
      confirm: typeof input.confirm === 'string' ? input.confirm : '',
      expectedFingerprint: typeof input.expectedFingerprint === 'string' ? input.expectedFingerprint : '',
      takeover: input.takeover === true,
      startedAt: this.clock.next(),
    }))
  }

  dataImportRows(input: { importId: unknown; table: unknown; columns: unknown; rows: unknown }): ImportEnvelope<ImportRowsResult> {
    return this.importStep(() => importRows(this.db, input.importId, input.table, input.columns, input.rows))
  }

  dataImportFinish(input: { importId: unknown; expected: unknown; pictureRevision: number; release?: string }): ImportEnvelope<FinishImportResult> {
    return this.importStep(() => finishImport(this.db, input))
  }

  dataImportChecksum(table: string): ImportEnvelope<TableChecksum> {
    return this.importStep(() => tableChecksum(this.db, table))
  }

  dataImportReceipt() {
    const receipt = this.db.get<{ import_id: string | null; release: string | null; opened: number; picture_revision: number }>('SELECT import_id, release, opened, picture_revision FROM _cutover')!
    return { ...receipt, ready: Boolean(receipt.import_id) && !importStatus(this.db).inProgress }
  }

  dataImportCanServe(release: string | null): boolean {
    const receipt = this.dataImportReceipt()
    if (!receipt.ready) return false
    if (receipt.opened) return true
    if (!release || receipt.release !== release) return false
    this.db.run('UPDATE _cutover SET opened = 1 WHERE singleton = 1')
    return true
  }

  dataImportPictureKeys(users: string[]): Record<string, string | null> {
    const rows = this.db.all<{ user_id: string; object_key: string | null }>(
      'SELECT user_id, object_key FROM _picture_objects WHERE user_id IN (SELECT value FROM json_each(?))', JSON.stringify(users),
    )
    return Object.fromEntries(rows.map(row => [row.user_id, row.object_key]))
  }

  dataImportSelectPicture(importId: unknown, userId: string, key: string | null): ImportEnvelope<{ previous: string | null }> {
    return this.importStep(() => {
      requireActiveImport(this.db, importId)
      if (key && !pendingPicture(this.db, key)) throw new ImportError('import_mismatch', 'This picture upload has expired.')
      if (key !== null && !this.db.get('SELECT 1 FROM auth_users WHERE id = ?', userId)) throw new ImportError('invalid_rows', 'No imported account has this id.')
      return { previous: selectPicture(this.db, userId, key) }
    })
  }

  dataImportStartPicture(importId: unknown, userId: string): ImportEnvelope<{ key: string }> {
    return this.importStep(() => {
      requireActiveImport(this.db, importId)
      if (!this.avatarOwnerExists(userId)) throw new ImportError('invalid_rows', 'No imported account has this id.')
      return { key: startPicture(this.db, userId) }
    })
  }

  /** Validation ended the request before it submitted any R2 write. */
  dataImportForgetUnsentPicture(key: string): void {
    this.db.run("DELETE FROM _picture_writes WHERE object_key = ? AND state = 'uploading'", key)
  }

  /** Check the selected key before retrying cleanup after an ambiguous publish response. */
  dataImportDiscardPicture(userId: string, key: string): boolean {
    if (pictureObject(this.db, userId) === key) return false
    retirePicture(this.db, key)
    return true
  }

  dataImportRetiredPictures(): string[] {
    // A dead request cannot keep the database closed indefinitely. Expired uploads must start again.
    this.db.run("UPDATE _picture_writes SET state = 'cancel' WHERE state = 'uploading' AND started < unixepoch() - 3600")
    // Deletions batch into one R2 call. Each canceled upload needs its own conditional-write barrier.
    return this.db.all<{ object_key: string }>(`
      SELECT * FROM (SELECT object_key FROM _picture_writes WHERE state = 'delete' ORDER BY object_key LIMIT 500)
      UNION ALL SELECT * FROM (SELECT object_key FROM _picture_writes WHERE state = 'cancel' ORDER BY object_key LIMIT 8)
    `).map(row => row.object_key)
  }

  dataImportRetireOrphans(importId: unknown, keys: string[]): ImportEnvelope<null> {
    return this.importStep(() => {
      requireActiveImport(this.db, importId)
      this.db.transaction(() => {
        for (const key of keys) {
          const userId = key.split('/')[0]
          if (!pendingPicture(this.db, key) && pictureObject(this.db, userId) !== key) retirePicture(this.db, key)
        }
      })
      return null
    })
  }

  dataImportPictureCleanup(keys: string[]) {
    retirePictures(this.db, keys)
    return this.db.all<{ object_key: string; state: 'delete' | 'cancel' }>(
      "SELECT object_key, state FROM _picture_writes WHERE state IN ('delete', 'cancel') AND object_key IN (SELECT value FROM json_each(?))", JSON.stringify(keys))
  }

  dataImportPicturesDeleted(keys: string[]): void {
    const list = JSON.stringify(keys)
    this.db.run("DELETE FROM _picture_writes WHERE state = 'delete' AND object_key IN (SELECT value FROM json_each(?))", list)
    this.db.run("UPDATE _picture_writes SET state = 'closed' WHERE state = 'cancel' AND object_key IN (SELECT value FROM json_each(?))", list)
  }
}

export type ImportEnvelope<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string; details: unknown } }

export { AUTH_POLICY }
