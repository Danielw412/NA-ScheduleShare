import { safeEventMetadata } from '../../core/eventLog'
import { trimSpaces } from '../../core/normalize'
import { isJsonObject, jsonbSizeExceeds, jsonbStripNulls, jsonbTypeof, leftChars, member, numericText, setMember } from './jsonb'

/**
 * The bounded sanitizers every error report passes through before anything is
 * stored. Reports are untrusted (anonymous visitors can send them), so each
 * one keeps an allowlist of keys, bounds lengths and counts, and strips the
 * metadata keys known to carry sensitive values.
 */

/** Control characters as `[[:cntrl:]]` matched them in the original database (C0, DEL and C1). */
const CONTROL_RUNS = /\p{Cc}+/gu

/**
 * `private.issue_text(value, max_length)`: a string, number, or boolean as
 * text with control-character runs collapsed to one space, trimmed, cut to
 * `maxLength` characters; null when nothing is left.
 */
export function issueText(value: unknown, maxLength: number): string | null {
  let text: string
  switch (jsonbTypeof(value)) {
    case 'string': text = value as string; break
    case 'number': text = numericText(value as number); break
    case 'boolean': text = value ? 'true' : 'false'; break
    default: return null
  }
  const cleaned = leftChars(trimSpaces(text.replace(CONTROL_RUNS, ' ')), maxLength)
  return cleaned === '' ? null : cleaned
}

const TAG_KEY = /^[A-Za-z0-9_.:-]{1,40}$/

/** `private.issue_tags(tags)`: at most 20 well-formed keys (in byte order) with text values of up to 120 characters. */
export function issueTags(tags: unknown): Record<string, string> {
  const result: Record<string, string> = {}
  if (!isJsonObject(tags)) return result
  const kept = Object.keys(tags)
    .filter((key) => TAG_KEY.test(key) && issueText(tags[key], 120) !== null)
    // Tag keys are ASCII, so UTF-16 order is the byte order of the "C" collation.
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .slice(0, 20)
  for (const key of kept) setMember(result, key, issueText(tags[key], 120))
  return result
}

const CONTEXT_TEXT_FIELDS: readonly [string, number][] = [
  ['route', 200], ['release', 64], ['environment', 32], ['viewport', 20],
  ['user_agent', 200], ['request_id', 100], ['function', 64], ['job_id', 64],
]

/** `private.issue_context(context)`: the allowlisted context fields; null when `context` is not an object. */
export function issueContext(context: unknown): Record<string, unknown> | null {
  if (!isJsonObject(context)) return null
  const built: Record<string, unknown> = {}
  for (const [key, maxLength] of CONTEXT_TEXT_FIELDS) setMember(built, key, issueText(member(context, key), maxLength))
  const extra = member(context, 'extra')
  setMember(built, 'extra', isJsonObject(extra) && !jsonbSizeExceeds(extra, 4096) ? safeEventMetadata(extra) : null)
  return jsonbStripNulls(built) as Record<string, unknown>
}

/** `private.issue_breadcrumbs(crumbs)`: the last 20 object breadcrumbs, oldest first, with bounded fields. */
export function issueBreadcrumbs(crumbs: unknown): Record<string, unknown>[] {
  if (!Array.isArray(crumbs)) return []
  const objects = crumbs.filter((crumb) => isJsonObject(crumb))
  return objects.slice(Math.max(0, objects.length - 20)).map((crumb) => {
    const timestamp = member(crumb, 'timestamp')
    const data = member(crumb, 'data')
    return jsonbStripNulls({
      timestamp: jsonbTypeof(timestamp) === 'number' ? timestamp : null,
      category: issueText(member(crumb, 'category'), 40),
      message: issueText(member(crumb, 'message'), 200),
      level: issueText(member(crumb, 'level'), 10),
      data: isJsonObject(data) && !jsonbSizeExceeds(data, 1024) ? safeEventMetadata(data) : null,
    }) as Record<string, unknown>
  })
}

/** `private.issue_stacktrace(frames)`: object frames among the first 30 elements, with bounded fields. */
export function issueStacktrace(frames: unknown): Record<string, unknown>[] {
  if (!Array.isArray(frames)) return []
  return frames.slice(0, 30).filter((frame) => isJsonObject(frame)).map((frame) => {
    const lineno = member(frame, 'lineno')
    const colno = member(frame, 'colno')
    const inApp = member(frame, 'in_app')
    return jsonbStripNulls({
      function: issueText(member(frame, 'function'), 120),
      filename: issueText(member(frame, 'filename'), 200),
      lineno: jsonbTypeof(lineno) === 'number' ? lineno : null,
      colno: jsonbTypeof(colno) === 'number' ? colno : null,
      in_app: jsonbTypeof(inApp) === 'boolean' ? inApp : null,
    }) as Record<string, unknown>
  })
}
