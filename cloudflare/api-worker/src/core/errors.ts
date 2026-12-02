/**
 * Errors that are part of the API contract.
 *
 * The original backend raised Postgres errors (`raise exception 'message'
 * using errcode = 'XXXXX'`) and PostgREST returned `{ code, message, details,
 * hint }`. The frontend branches on those codes and messages, so the port
 * keeps them byte-for-byte: throw `new ApiError('42501', 'active_account_required')`.
 */
export class ApiError extends Error {
  readonly code: string
  readonly details: string | null
  readonly hint: string | null

  constructor(code: string, message: string, options: { details?: string | null; hint?: string | null } = {}) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.details = options.details ?? null
    this.hint = options.hint ?? null
  }
}

/** Shorthand for `raise exception '<message>' using errcode = '<code>'`. */
export function raise(code: string, message: string, options?: { details?: string | null; hint?: string | null }): never {
  throw new ApiError(code, message, options)
}

/** SQLSTATE values the original functions raised, named for readability. */
export const SqlState = {
  /** string_data_right_truncation */
  tooLong: '22001',
  /** invalid_parameter_value */
  invalidParameter: '22023',
  /** invalid_text_representation (for example a malformed uuid) */
  invalidText: '22P02',
  /** not_null_violation */
  notNull: '23502',
  /** foreign_key_violation */
  foreignKey: '23503',
  /** unique_violation */
  unique: '23505',
  /** check_violation */
  check: '23514',
  /** serialization_failure */
  serialization: '40001',
  /** insufficient_privilege */
  forbidden: '42501',
  /** object_not_in_prerequisite_state */
  prerequisite: '55000',
  /** raise_exception (the PL/pgSQL default) */
  raised: 'P0001',
  /** no_data_found */
  notFound: 'P0002',
} as const

export interface ErrorBody {
  code: string
  message: string
  details: string | null
  hint: string | null
}

/**
 * HTTP status for a contract error. Business errors never map to 5xx: the
 * browser reports 5xx responses as defects (see docs/observability.md).
 */
export function httpStatusFor(code: string, authenticated: boolean): number {
  if (code === SqlState.forbidden) return authenticated ? 403 : 401
  if (code === SqlState.unique || code === SqlState.foreignKey) return 409
  if (code === SqlState.serialization || code === SqlState.prerequisite) return 409
  if (code === SqlState.notFound) return 404
  if (code === 'PGRST202') return 404
  if (code === 'rate_limited') return 429
  return 400
}

export function errorBody(error: ApiError): ErrorBody {
  return { code: error.code, message: error.message, details: error.details, hint: error.hint }
}

/**
 * Translates SQLite constraint failures into the SQLSTATE the same violation
 * produced in Postgres, so callers see `23505` for a duplicate key instead of
 * an internal error. Messages name the constraint when SQLite reports it.
 */
export function fromSqliteError(error: unknown): ApiError | null {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (!message) return null
  if (/UNIQUE constraint failed|PRIMARY KEY must be unique|constraint failed: SQLITE_CONSTRAINT_(UNIQUE|PRIMARYKEY)/i.test(message)) {
    return new ApiError(SqlState.unique, 'duplicate key value violates unique constraint', { details: constraintDetail(message) })
  }
  if (/FOREIGN KEY constraint failed|SQLITE_CONSTRAINT_FOREIGNKEY/i.test(message)) {
    return new ApiError(SqlState.foreignKey, 'insert or update violates foreign key constraint', { details: constraintDetail(message) })
  }
  if (/NOT NULL constraint failed|SQLITE_CONSTRAINT_NOTNULL/i.test(message)) {
    return new ApiError(SqlState.notNull, 'null value violates not-null constraint', { details: constraintDetail(message) })
  }
  if (/CHECK constraint failed|SQLITE_CONSTRAINT_CHECK|cannot store|SQLITE_CONSTRAINT_DATATYPE/i.test(message)) {
    return new ApiError(SqlState.check, 'new row violates check constraint', { details: constraintDetail(message) })
  }
  return null
}

function constraintDetail(message: string): string | null {
  const match = /constraint failed: ([A-Za-z0-9_.,\s]+?)(?::|$)/.exec(message)
  return match ? match[1].trim() : null
}
