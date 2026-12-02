import { DurableObject } from 'cloudflare:workers'
import type { AppEnv } from '../env'
import { scheduleImportRequest, SCHEDULE_IMPORT_FUNCTION } from '../functions/scheduleImport'
import { createFunctionLogger } from '../observability'
import type { PublicScheduleShare } from '../share/data'
import { renderPreviewPng } from '../share/render'

/**
 * An isolated invocation for each upload or cold PNG render. These operations
 * have the Durable Object CPU allowance and never block the school's database.
 * Images and extracted schedules stay in request memory.
 */
export class ScheduleMedia extends DurableObject<AppEnv> {
  async fetch(request: Request): Promise<Response> {
    const logger = createFunctionLogger(SCHEDULE_IMPORT_FUNCTION, crypto.randomUUID())
    return scheduleImportRequest(request, this.env, logger)
  }

  async render(share: PublicScheduleShare): Promise<Uint8Array<ArrayBuffer>> {
    return renderPreviewPng(share)
  }
}
