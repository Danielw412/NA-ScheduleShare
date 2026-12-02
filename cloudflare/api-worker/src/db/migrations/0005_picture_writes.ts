/** Keep upload and deletion state across R2 failures, and reject replays of completed imports. */
export default /* sql */ `
CREATE TABLE _picture_writes (
  object_key TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('uploading', 'delete', 'cancel', 'closed')),
  started INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;
CREATE INDEX _picture_writes_by_state ON _picture_writes (state, started);

CREATE TABLE _import_runs (import_id TEXT PRIMARY KEY) STRICT;
INSERT INTO _import_runs SELECT import_id FROM _cutover WHERE import_id IS NOT NULL;
`
