import type { Db } from '../db/types'

/** Earlier local databases stored pictures at the canonical user key. A null row records removal. */
export function pictureObject(db: Db, userId: string): string | null {
  const row = db.get<{ object_key: string | null }>('SELECT object_key FROM _picture_objects WHERE user_id = ?', userId)
  return row === undefined ? `${userId}/avatar` : row.object_key
}

/** Register the unique key before starting its R2 PUT. The receipt waits for outstanding writes. */
export function startPicture(db: Db, userId: string): string {
  const key = `${userId}/pictures/${crypto.randomUUID()}`
  db.run("INSERT INTO _picture_writes (object_key, state) VALUES (?, 'uploading')", key)
  return key
}

export function pendingPicture(db: Db, key: string): boolean {
  return db.value('SELECT state FROM _picture_writes WHERE object_key = ?', key) === 'uploading'
}

/** A retired unique key can never be published again. Deletion is retried until R2 acknowledges it. */
export function retirePicture(db: Db, key: string): void {
  retirePictures(db, [key])
}

export function retirePictures(db: Db, keys: string[]): void {
  db.run(`INSERT INTO _picture_writes (object_key, state)
          SELECT value, 'delete' FROM json_each(?) WHERE true
          ON CONFLICT(object_key) DO UPDATE SET state = 'cancel' WHERE state = 'uploading'`, JSON.stringify(keys))
}

/** Each non-null key is allocated for one PUT and its bytes are immutable. */
export function selectPicture(db: Db, userId: string, key: string | null): string | null {
  return db.transaction(() => {
    const previous = pictureObject(db, userId)
    if (previous && previous !== key) retirePicture(db, previous)
    if (key) db.run('DELETE FROM _picture_writes WHERE object_key = ?', key)
    db.run('INSERT INTO _picture_objects (user_id, object_key) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET object_key = excluded.object_key', userId, key)
    db.run('UPDATE _cutover SET picture_revision = picture_revision + 1 WHERE singleton = 1')
    return previous
  })
}
