import { parseArgs } from 'node:util'
import { IMPORT_CONFIRMATION } from '../../src/admin/import'
import { MigrationError } from './bundle'
import { exportAvatars } from './export-avatars'
import { describeExport, exportBundle, type SourceClient } from './export'
import { describeAvatars, describeTables, importBundle, validateBundle, verifyImport, type Fetcher } from './import-cloudflare'

/**
 * `pnpm migrate <command>`: the one-time move from Supabase to the Worker.
 * See docs/cloudflare-cutover.md for when to run what.
 *
 *   export          --out <dir> [--exclude-unsupported-emails]
 *                   env SUPABASE_DB_URL       Postgres connection string of the Supabase database
 *   export-avatars  --bundle <dir> [--allow-invalid-avatars]
 *                   env SUPABASE_URL          https://<project ref>.supabase.co
 *                       SUPABASE_SERVICE_ROLE_KEY
 *   import          --bundle <dir> --dry-run
 *   import          --bundle <dir> --confirm replace-all-data [--takeover] [--batch-kb <n>]
 *   verify          --bundle <dir>             schema, row counts, checksums and pictures; changes nothing
 *                   env MIGRATION_API_URL     https://<api host> of the Worker
 *                       MAINTENANCE_KEY       the Worker's MAINTENANCE_KEY secret
 *
 * Secrets are read from the environment only, never from arguments or files,
 * and are never printed. They are sent only to https:// URLs (http:// only to
 * localhost) and never across a redirect.
 */

export interface CliIo {
  out: (line: string) => void
  err: (line: string) => void
  /** Opens the Supabase database; the default uses `pg`. */
  connect?: (connectionString: string) => Promise<SourceClient & { end(): Promise<void> }>
  fetch?: Fetcher
}

const USAGE = `Usage:
  pnpm migrate export --out <new directory> [--exclude-unsupported-emails]      (env SUPABASE_DB_URL)
  pnpm migrate export-avatars --bundle <dir> [--allow-invalid-avatars]          (env SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
  pnpm migrate import --bundle <dir> --dry-run
  pnpm migrate import --bundle <dir> --confirm ${IMPORT_CONFIRMATION} [--takeover] [--batch-kb <n>]      (env MIGRATION_API_URL, MAINTENANCE_KEY)
  pnpm migrate verify --bundle <dir>                                            (env MIGRATION_API_URL, MAINTENANCE_KEY)`

function requireEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]?.trim()
  if (!value) throw new MigrationError(`Set the environment variable ${name} first.`)
  return value
}

async function defaultConnect(connectionString: string): Promise<SourceClient & { end(): Promise<void> }> {
  const { default: pg } = await import('pg')
  const db = new pg.Client({ connectionString, application_name: 'na-scheduleshare-migrate' })
  await db.connect()
  return {
    query: async (text: string, params?: unknown[]) => ({ rows: (await db.query(text, params)).rows as unknown[] }),
    end: () => db.end(),
  }
}

export async function main(argv: string[], env: Record<string, string | undefined>, io: CliIo = { out: console.log, err: console.error }): Promise<number> {
  const [command, ...rest] = argv
  try {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      options: {
        out: { type: 'string' },
        bundle: { type: 'string' },
        'dry-run': { type: 'boolean' },
        confirm: { type: 'string' },
        takeover: { type: 'boolean' },
        'batch-kb': { type: 'string' },
        'exclude-unsupported-emails': { type: 'boolean' },
        'allow-invalid-avatars': { type: 'boolean' },
      },
    })
    switch (command) {
      case 'export': {
        if (!values.out) throw new MigrationError('Pass --out <new directory>.')
        const connectionString = requireEnv(env, 'SUPABASE_DB_URL')
        const source = await (io.connect ?? defaultConnect)(connectionString)
        try {
          const result = await exportBundle(source, values.out, { excludeUnsupportedEmails: values['exclude-unsupported-emails'] === true })
          io.out(describeExport(result))
          io.out(`Bundle written to ${values.out}. It contains every account and schedule: keep it private and delete it after the cutover.`)
        } finally {
          await source.end()
        }
        return 0
      }
      case 'export-avatars': {
        if (!values.bundle) throw new MigrationError('Pass --bundle <dir>.')
        await exportAvatars(values.bundle, {
          supabaseUrl: requireEnv(env, 'SUPABASE_URL'),
          serviceKey: requireEnv(env, 'SUPABASE_SERVICE_ROLE_KEY'),
          allowInvalid: values['allow-invalid-avatars'] === true,
          fetch: io.fetch,
          log: io.out,
        })
        return 0
      }
      case 'import': {
        if (!values.bundle) throw new MigrationError('Pass --bundle <dir>.')
        const bundle = validateBundle(values.bundle)
        const rows = bundle.manifest.tables.reduce((sum, table) => sum + table.rows, 0)
        io.out(`Bundle OK: ${bundle.manifest.tables.length} tables, ${rows} rows, ${bundle.avatars.entries.length} profile pictures, snapshot of ${bundle.manifest.sourceSnapshotAt}.`)
        if (values['dry-run']) {
          if (values.confirm !== undefined) throw new MigrationError('--dry-run and --confirm do not go together.')
          io.out('Dry run: nothing was sent.')
          return 0
        }
        if (values.confirm !== IMPORT_CONFIRMATION) {
          throw new MigrationError(`The import deletes every row in the target database first. Pass --confirm ${IMPORT_CONFIRMATION} (or --dry-run).`)
        }
        const batchKb = values['batch-kb'] === undefined ? 256 : Number(values['batch-kb'])
        if (!Number.isInteger(batchKb) || batchKb < 1 || batchKb > 1800) throw new MigrationError('--batch-kb must be a whole number from 1 to 1800.')
        const result = await importBundle(bundle, {
          apiUrl: requireEnv(env, 'MIGRATION_API_URL'),
          maintenanceKey: requireEnv(env, 'MAINTENANCE_KEY'),
          batchBytes: batchKb * 1024,
          takeover: values.takeover === true,
          fetch: io.fetch,
          log: io.out,
        })
        io.out(describeTables(result.tables))
        io.out(describeAvatars(result.avatars))
        io.out(result.ok ? `Import ${result.importId} verified: every table and profile picture matches the bundle.` : 'IMPORT DOES NOT MATCH THE BUNDLE. Do not switch the site over; see the lines marked MISMATCH.')
        return result.ok ? 0 : 1
      }
      case 'verify': {
        if (!values.bundle) throw new MigrationError('Pass --bundle <dir>.')
        const bundle = validateBundle(values.bundle)
        const result = await verifyImport(bundle, { apiUrl: requireEnv(env, 'MIGRATION_API_URL'), maintenanceKey: requireEnv(env, 'MAINTENANCE_KEY'), fetch: io.fetch })
        io.out(describeTables(result.tables))
        io.out(describeAvatars(result.avatars))
        io.out(result.ok ? 'Every table and profile picture matches the bundle.' : 'MISMATCH: the database or the pictures differ from the bundle.')
        return result.ok ? 0 : 1
      }
      default:
        io.err(USAGE)
        return 2
    }
  } catch (error) {
    // MigrationError messages carry table names, column names, ids and counts only.
    io.err(error instanceof MigrationError ? `Error: ${error.message}` : `Error: ${error instanceof Error ? `${error.name}: ${error.message}` : 'unknown failure'}`)
    return 1
  }
}
