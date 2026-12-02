import { ensureOracleSnapshot } from './oracle'

/** Builds the migrated Postgres snapshot once, before any test file needs it. */
export default async function setup(): Promise<void> {
  if (process.env.ORACLE !== '0') await ensureOracleSnapshot()
}
