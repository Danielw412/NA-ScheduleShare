import { useContext } from 'react'
import { useNow } from '../../hooks/useNow'
import { formatEasternTime, resolveBellNow } from '../../lib/bellSchedule'
import type { AcademicTerm, DayType, MeetingSlot, SemesterTerm } from '../../lib/domain'
import { BellScheduleContext } from './BellScheduleProvider'

export interface LivePeriod {
  dayType: DayType
  semester: SemesterTerm
  period: number
  /** "9:49 AM" */
  endsAt: string
}

/** The class period in session right now, or null between bells, after school, and outside the app shell. */
export function useLivePeriod(): LivePeriod | null {
  const bellSchedule = useContext(BellScheduleContext)
  const now = useNow(15_000)
  const bell = resolveBellNow(now, bellSchedule?.days ?? [])
  if (!bell.isToday || bell.state !== 'in_block' || bell.current?.kind !== 'class' || bell.current.period_number === null || !bell.day?.day_type || !bell.targetAt) return null
  return { dayType: bell.day.day_type, semester: bell.day.semester, period: bell.current.period_number, endsAt: formatEasternTime(bell.targetAt) }
}

export function meetsNow(live: LivePeriod | null, meeting: { meeting_slots: MeetingSlot[]; default_academic_term: AcademicTerm }): boolean {
  if (!live) return false
  return (meeting.default_academic_term === 'full_year' || meeting.default_academic_term === live.semester)
    && meeting.meeting_slots.some((slot) => slot.day_type === live.dayType && slot.period_number === live.period)
}
