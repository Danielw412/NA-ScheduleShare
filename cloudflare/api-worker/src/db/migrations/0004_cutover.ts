/** Local storage metadata, retained across replacements of the imported school tables. */
export default /* sql */ `
CREATE TABLE _cutover (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  import_id TEXT,
  release TEXT,
  opened INTEGER NOT NULL DEFAULT 0,
  picture_revision INTEGER NOT NULL DEFAULT 0
) STRICT;
INSERT INTO _cutover (singleton) VALUES (1);

CREATE TABLE _picture_objects (
  user_id TEXT PRIMARY KEY,
  object_key TEXT
) STRICT;
`
