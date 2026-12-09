/**
 * Accounting for the R2 free tier (see `src/storage/budget.ts`). Internal
 * tables (`_` prefix): the data import neither exports nor replaces them.
 */
export default /* sql */ `
CREATE TABLE _r2_usage (
  -- UTC date, YYYY-MM-DD.
  day TEXT NOT NULL,
  -- 'bucket' for the whole bucket, or 'uploader:<user id>' for one account's picture uploads.
  subject TEXT NOT NULL,
  class_a INTEGER NOT NULL DEFAULT 0 CHECK (class_a >= 0),
  class_b INTEGER NOT NULL DEFAULT 0 CHECK (class_b >= 0),
  -- Operations refused because a limit was reached.
  refused INTEGER NOT NULL DEFAULT 0 CHECK (refused >= 0),
  PRIMARY KEY (day, subject)
) STRICT, WITHOUT ROWID;

-- Every object the Worker has written, with its size plus an allowance for its key and metadata.
-- Recorded before the write and removed after the delete, so the total never under-counts what
-- the Worker stored; a daily reconciliation with the bucket listing corrects any drift.
CREATE TABLE _r2_objects (
  key TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  recorded_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
`
