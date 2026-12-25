import { RefreshCw } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { useAuth } from '../../features/auth/AuthProvider'
import { useBellSchedule } from '../../features/bell/BellScheduleProvider'
import { useNow } from '../../hooks/useNow'
import { useSchedule } from '../../hooks/useSchedule'
import { blockTimes, orderedBlocks, resolveBellNow, type BellNow } from '../../lib/bellSchedule'
import { courseLine, describeBellNow } from './bellCopy'

/** The school day to scale: one segment per bell block, dark once it is over, gold for the one in session. */
function DayLine({ bell, now }: { bell: BellNow; now: Date }) {
  if (!bell.day || !bell.isToday) return null
  const time = now.getTime()
  return (
    <span className="day-line" aria-hidden="true">
      {orderedBlocks(bell.day).map((block) => {
        const { start, end } = blockTimes(bell.day!, block)
        const length = end.getTime() - start.getTime()
        const done = Math.min(1, Math.max(0, (time - start.getTime()) / length))
        return <span className={done === 1 ? 'is-past' : done > 0 ? 'is-now' : undefined} key={block.position} style={{ flexGrow: length / 60_000 }}>{done > 0 && done < 1 ? <span style={{ inlineSize: `${done * 100}%` }} /> : null}</span>
      })}
    </span>
  )
}

/**
 * The live bell, always one glance away: a panel at the foot of the desktop
 * sidebar and a pill in the mobile top bar. Both open the Bell schedule page.
 */
export function BellNowIndicator({ variant }: { variant: 'sidebar' | 'pill' }) {
  const { days, status, retry } = useBellSchedule()
  const { user } = useAuth()
  const { enrollments, reload } = useSchedule()
  const { pathname } = useLocation()
  const loadedPath = useRef(pathname)
  const now = useNow(1000)

  // The shell outlives pages, so pick up schedule edits on the next navigation.
  useEffect(() => {
    if (loadedPath.current === pathname) return
    loadedPath.current = pathname
    void reload()
  }, [pathname, reload])

  if (status === 'loading') {
    return variant === 'pill'
      ? <span className="now-pill is-loading" aria-hidden="true"><span className="skeleton" /></span>
      : <div className="now-widget is-loading" aria-hidden="true"><span className="skeleton" /><span className="skeleton" /></div>
  }

  if (status === 'error') {
    return variant === 'pill'
      ? <button className="now-pill is-error" type="button" onClick={retry} aria-label="Bell schedule unavailable. Try again"><RefreshCw aria-hidden="true" /></button>
      : <div className="now-widget is-error"><p>Bell schedule unavailable.</p><button className="text-button" type="button" onClick={retry}>Try again</button></div>
  }

  const bell = resolveBellNow(now, days)
  const copy = describeBellNow(bell, now, courseLine(bell, user ? enrollments : undefined, 'next'))
  const currentCourse = courseLine(bell, user ? enrollments : undefined, 'current')
  const inClass = Boolean(currentCourse) && currentCourse !== 'No class'
  const label = [copy.title, copy.countdown ? `${copy.countdown} ${copy.countdownCaption ?? ''}`.trim() : null, copy.detail, 'Open bell schedule'].filter(Boolean).join('. ')

  if (variant === 'pill') {
    if (bell.state === 'none') return null
    return (
      <Link className={copy.live ? 'now-pill is-live' : 'now-pill'} to="/bell" aria-label={label} viewTransition>
        {copy.mark ? <span className="now-pill-mark" aria-hidden="true">{copy.mark}</span> : null}
        <span className="now-pill-text numeric" aria-hidden="true">{copy.countdown ?? copy.compact}{copy.countdown && copy.countdownCaption === 'left' ? <small> left</small> : null}</span>
        <DayLine bell={bell} now={now} />
      </Link>
    )
  }

  return (
    <Link className={copy.live ? 'now-widget is-live' : 'now-widget'} to="/bell" aria-label={label} viewTransition>
      <span className="now-widget-head" aria-hidden="true">
        <span>{bell.isToday ? 'Right now' : 'Up next'}</span>
        {bell.day?.day_type ? <span className="now-widget-day">{bell.day.day_type} day</span> : null}
      </span>
      <span className="now-widget-title" aria-hidden="true">
        {copy.mark ? <span className={copy.live ? 'period-numeral is-now' : 'period-numeral'}>{copy.mark}</span> : null}
        <span>
          <strong>{inClass ? currentCourse : copy.title}</strong>
          <small>{copy.detail}</small>
        </span>
      </span>
      {copy.countdown ? <span className="now-widget-count numeric" aria-hidden="true">{copy.countdown}<small>{copy.countdownCaption}</small></span> : null}
      <DayLine bell={bell} now={now} />
    </Link>
  )
}
