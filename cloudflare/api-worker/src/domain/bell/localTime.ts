/**
 * School-local calendar and clock arithmetic for the bell schedule.
 *
 * The original functions computed local values in Postgres with
 * `timezone('America/New_York', clock_timestamp())`, `::date`, `::time`,
 * `date + integer`, `extract(isodow ...)` and `time + interval`. SQLite only
 * knows UTC, so every local value is computed here and passed into SQL as
 * text: dates as `YYYY-MM-DD`, times of day as `HH:MM:SS`.
 */

export const SCHOOL_TIME_ZONE = 'America/New_York'

const SECONDS_PER_DAY = 86_400
const MS_PER_DAY = SECONDS_PER_DAY * 1000

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    formatters.set(timeZone, formatter)
  }
  return formatter
}

/** A wall-clock reading in the school's time zone (`timestamp without time zone`). */
export interface LocalDateTime {
  /** `local_now::date`, `YYYY-MM-DD`. */
  date: string
  /** `local_now::time` truncated to whole seconds, `HH:MM:SS`. */
  time: string
  /** `local_now::time` in milliseconds since local midnight, keeping the fraction of a second. */
  msOfDay: number
}

/** `timezone('America/New_York', instant)`: the local date and time of an ISO instant. */
export function toLocalDateTime(iso: string, timeZone: string = SCHOOL_TIME_ZONE): LocalDateTime {
  const instant = Date.parse(iso)
  if (Number.isNaN(instant)) throw new Error(`Not an ISO timestamp: ${iso}`)
  const parts: Record<string, string> = {}
  for (const part of formatterFor(timeZone).formatToParts(new Date(instant))) parts[part.type] = part.value
  const year = parts.year.padStart(4, '0')
  const hour = Number(parts.hour)
  const minute = Number(parts.minute)
  const second = Number(parts.second)
  // Offsets of this zone are whole minutes, so the sub-second part is the same as in UTC.
  const fraction = ((instant % 1000) + 1000) % 1000
  return {
    date: `${year}-${parts.month}-${parts.day}`,
    time: `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`,
    msOfDay: ((hour * 60 + minute) * 60 + second) * 1000 + fraction,
  }
}

/** The school-local calendar date of an ISO instant. */
export function localDate(iso: string, timeZone: string = SCHOOL_TIME_ZONE): string {
  return toLocalDateTime(iso, timeZone).date
}

// ---------------------------------------------------------------- dates

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function dateToUtcMs(date: string): number {
  const match = /^(\d{4,})-(\d{2})-(\d{2})$/.exec(date)
  if (!match) throw new Error(`Not a YYYY-MM-DD date: ${date}`)
  const utc = new Date(0)
  utc.setUTCFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return utc.getTime()
}

function utcMsToDate(ms: number): string {
  const value = new Date(ms)
  return `${String(value.getUTCFullYear()).padStart(4, '0')}-${pad2(value.getUTCMonth() + 1)}-${pad2(value.getUTCDate())}`
}

/** `date + days` (calendar arithmetic, no time zone involved). */
export function addDays(date: string, days: number): string {
  return utcMsToDate(dateToUtcMs(date) + days * MS_PER_DAY)
}

/** `generate_series(start, start + count - 1, interval '1 day')::date`. */
export function dateSeries(start: string, count: number): string[] {
  const dates: string[] = []
  for (let offset = 0; offset < count; offset += 1) dates.push(addDays(start, offset))
  return dates
}

/** `extract(isodow from date) in (6, 7)`: Saturday or Sunday. */
export function isWeekend(date: string): boolean {
  const day = new Date(dateToUtcMs(date)).getUTCDay()
  return day === 0 || day === 6
}

// ---------------------------------------------------------------- times of day

/** `HH:MM[:SS]` to milliseconds since midnight. */
export function timeToMs(time: string): number {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(time)
  if (!match) throw new Error(`Not a time of day: ${time}`)
  return ((Number(match[1]) * 60 + Number(match[2])) * 60 + Number(match[3] ?? '0')) * 1000
}

/**
 * `time + interval`: Postgres wraps `time` arithmetic around midnight, so
 * `'23:58'::time + interval '5 minutes'` is `00:03`.
 */
export function addToTimeOfDay(msOfDay: number, seconds: number): number {
  return (((msOfDay + seconds * 1000) % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY
}

/** `to_char(time, 'HH24:MI')`. */
export function hoursMinutes(time: string): string {
  return time.slice(0, 5)
}
