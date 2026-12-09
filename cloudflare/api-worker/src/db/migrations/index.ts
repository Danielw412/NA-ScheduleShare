import type { Migration } from '../migrate'
import auth from './0001_auth'
import schema from './0002_schema'
import seed from './0003_seed'
import cutover from './0004_cutover'
import pictureWrites from './0005_picture_writes'
import r2Budget from './0006_r2_budget'

/** Applied in order. Never edit a migration that has shipped; append a new one. */
export const migrations: readonly Migration[] = [
  { id: '0001_auth', sql: auth },
  { id: '0002_schema', sql: schema },
  { id: '0003_seed', sql: seed },
  { id: '0004_cutover', sql: cutover },
  { id: '0005_picture_writes', sql: pictureWrites },
  { id: '0006_r2_budget', sql: r2Budget },
]
