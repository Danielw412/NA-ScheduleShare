/**
 * Accounts, sign-in identities, sessions, and single-use tokens.
 * These replace the Supabase-managed `auth` schema. See `src/auth/`.
 */
export default /* sql */ `
CREATE TABLE auth_users (
  id TEXT PRIMARY KEY,
  -- The address as the user typed it (trimmed); shown to administrators.
  email TEXT NOT NULL,
  -- lower(trim(email)); the lookup and uniqueness key.
  email_normalized TEXT NOT NULL UNIQUE,
  -- Password credential, or NULL when the account can only sign in with Google (see src/auth/password.ts).
  -- The salt the browser derives its key with: "$2b$<cost>$<22 characters>".
  password_salt TEXT CHECK (password_salt IS NULL OR length(password_salt) = 29),
  -- SHA-256 (hex) of the key the browser derives. The key itself is never stored.
  password_verifier TEXT CHECK (password_verifier IS NULL OR length(password_verifier) = 64),
  -- Set once the mailbox was proven: a Google sign-in or a completed password reset.
  email_verified_at TEXT,
  -- Display name suggested by the identity provider at sign-up, if any.
  provider_name TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_sign_in_at TEXT,
  CHECK ((password_salt IS NULL) = (password_verifier IS NULL)),
  CHECK (email_normalized = lower(email_normalized)),
  CHECK (length(email_normalized) BETWEEN 3 AND 320)
) STRICT;

CREATE TABLE auth_identities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('google')),
  -- The provider's stable account id (the OpenID Connect "sub" claim).
  provider_subject TEXT NOT NULL,
  email TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_sign_in_at TEXT,
  UNIQUE (provider, provider_subject)
) STRICT;
CREATE INDEX auth_identities_user_idx ON auth_identities (user_id);

CREATE TABLE auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  -- SHA-256 (hex) of the bearer token. The token itself is never stored.
  token_hash TEXT NOT NULL UNIQUE,
  method TEXT NOT NULL CHECK (method IN ('password', 'google', 'recovery')),
  -- 1 while the session was created by a password-reset link and may only set a new password.
  recovery_only INTEGER NOT NULL DEFAULT 0 CHECK (recovery_only IN (0, 1)),
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  -- Sliding idle expiry, extended on use.
  idle_expires_at TEXT NOT NULL,
  -- Hard limit; the session ends here no matter how often it is used.
  absolute_expires_at TEXT NOT NULL
) STRICT;
CREATE INDEX auth_sessions_user_idx ON auth_sessions (user_id);
CREATE INDEX auth_sessions_idle_idx ON auth_sessions (idle_expires_at);

CREATE TABLE auth_tokens (
  -- SHA-256 (hex) of the single-use secret.
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('recovery', 'oauth_state', 'oauth_exchange')),
  user_id TEXT REFERENCES auth_users(id) ON DELETE CASCADE,
  -- Flow-specific data (PKCE verifier, redirect target, browser binding hash).
  payload TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
) STRICT;
CREATE INDEX auth_tokens_user_kind_idx ON auth_tokens (user_id, kind);
CREATE INDEX auth_tokens_expires_idx ON auth_tokens (expires_at);

CREATE TABLE auth_rate_limits (
  -- What is being limited, for example 'sign_in_ip' or 'recovery_email'.
  bucket TEXT NOT NULL,
  -- HMAC of the limited subject (IP address or email); never the raw value.
  subject_hash TEXT NOT NULL,
  window_start TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, subject_hash, window_start)
) STRICT, WITHOUT ROWID;
CREATE INDEX auth_rate_limits_window_idx ON auth_rate_limits (window_start);
`
