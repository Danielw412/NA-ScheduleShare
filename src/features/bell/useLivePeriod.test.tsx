import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { demoBellScheduleWindow, easternLocalTime } from '../../lib/bellSchedule'
import { BellScheduleContext, type BellScheduleContextValue } from './BellScheduleProvider'
import { meetsNow, useLivePeriod } from './useLivePeriod'

vi.mock('../auth/AuthProvider', () => ({ useAuth: vi.fn() }))
vi.mock('../../lib/api/data', () => ({ getGuestBellScheduleWindow: vi.fn(), getMyBellScheduleWindow: vi.fn() }))

const FRIDAY = '2026-10-16'
const days = demoBellScheduleWindow(FRIDAY, 7)

function Probe() {
  const live = useLivePeriod()
  return <output>{live ? `${live.dayType}${live.period} until ${live.endsAt}` : 'nothing'}</output>
}

function renderAt(time: string) {
  vi.setSystemTime(easternLocalTime(FRIDAY, time))
  render(<BellScheduleContext.Provider value={{ days } as BellScheduleContextValue}><Probe /></BellScheduleContext.Provider>)
  return screen.getByRole('status')
}

beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }) })
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('useLivePeriod', () => {
  it('names the class period in session and when it ends', () => {
    expect(renderAt('09:30')).toHaveTextContent(`${days[0].day_type}3 until 9:49 AM`)
  })

  it('is empty between bells, in homeroom, and after school', () => {
    expect(renderAt('09:50')).toHaveTextContent('nothing')
    cleanup()
    expect(renderAt('08:15')).toHaveTextContent('nothing')
    cleanup()
    expect(renderAt('15:30')).toHaveTextContent('nothing')
  })

  it('is empty outside the app shell instead of failing', () => {
    render(<Probe />)
    expect(screen.getByRole('status')).toHaveTextContent('nothing')
  })
})

describe('meetsNow', () => {
  const live = { dayType: 'B', semester: 'semester_1', period: 3, endsAt: '9:49 AM' } as const
  const slots = [{ day_type: 'B' as const, period_number: 3 }]

  it('needs the same day, period, and semester', () => {
    expect(meetsNow(live, { meeting_slots: slots, default_academic_term: 'full_year' })).toBe(true)
    expect(meetsNow(live, { meeting_slots: slots, default_academic_term: 'semester_1' })).toBe(true)
    expect(meetsNow(live, { meeting_slots: slots, default_academic_term: 'semester_2' })).toBe(false)
    expect(meetsNow(live, { meeting_slots: [{ day_type: 'A', period_number: 3 }], default_academic_term: 'full_year' })).toBe(false)
    expect(meetsNow(null, { meeting_slots: slots, default_academic_term: 'full_year' })).toBe(false)
  })
})
