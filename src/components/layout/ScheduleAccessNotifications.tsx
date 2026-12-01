import { Bell, Check, LoaderCircle, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ScheduleAccessNotification, ScheduleAccessNotifications } from '../../lib/domain'
import {
  getScheduleAccessNotifications,
  markScheduleAccessNotificationsRead,
  respondScheduleAccessRequest,
  scheduleAccessChangedEvent,
} from '../../lib/api/data'
import { ProfileAvatar } from '../ui/ProfileAvatar'

const emptyNotifications: ScheduleAccessNotifications = { count: 0, notifications: [] }

function notificationDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date)
}

export function ScheduleAccessNotifications({ userId, variant = 'icon' }: { userId: string; variant?: 'icon' | 'row' }) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [bundle, setBundle] = useState<ScheduleAccessNotifications>(emptyNotifications)
  const [error, setError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [respondingTo, setRespondingTo] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const bellRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLElement>(null)
  const requestVersion = useRef(0)
  const lastUpdates = useRef<string | null>(null)

  const closeAndRestoreFocus = useCallback(() => {
    setOpen(false)
    bellRef.current?.focus()
  }, [])

  const refresh = useCallback(async (showLoading = false) => {
    const version = ++requestVersion.current
    if (showLoading) setLoading(true)
    try {
      const next = await getScheduleAccessNotifications()
      if (requestVersion.current !== version) return
      const updates = JSON.stringify(next.notifications.filter((item) => item.kind === 'request_update')
        .map((item) => [item.request_id, item.status, item.updated_at]))
      const changed = lastUpdates.current !== null && lastUpdates.current !== updates
      lastUpdates.current = updates
      setBundle(next)
      setError(null)
      if (changed) window.dispatchEvent(new CustomEvent(scheduleAccessChangedEvent, { detail: 'notifications' }))
    } catch {
      if (requestVersion.current === version) setError('Notifications could not be loaded.')
    } finally {
      if (requestVersion.current === version) setLoading(false)
    }
  }, [])

  useEffect(() => {
    setBundle(emptyNotifications)
    setLoading(true)
    lastUpdates.current = null
    void refresh()

    const handleAccessChange = (event: Event) => {
      if (!(event instanceof CustomEvent && event.detail === 'notifications')) void refresh()
    }
    const handleFocus = () => void refresh()
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') handleFocus()
    }
    // Requests from other students arrive by polling while the page is visible.
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') handleFocus()
    }, 5 * 60_000)
    window.addEventListener(scheduleAccessChangedEvent, handleAccessChange)
    window.addEventListener('focus', handleFocus)
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      requestVersion.current += 1
      window.clearInterval(interval)
      window.removeEventListener(scheduleAccessChangedEvent, handleAccessChange)
      window.removeEventListener('focus', handleFocus)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [refresh, userId])

  useEffect(() => {
    if (!open) return
    panelRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
    const closeOnOutsidePress = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeAndRestoreFocus()
    }
    document.addEventListener('pointerdown', closeOnOutsidePress)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePress)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [closeAndRestoreFocus, open])

  useEffect(() => {
    if (!open) return
    let active = true
    void refresh(true).then(async () => {
      try {
        await markScheduleAccessNotificationsRead()
      } catch {
        if (active) setError('Notifications could not be marked as read.')
        return
      }
      if (!active) return
      setBundle((current) => ({
        count: current.notifications.filter((item) => item.kind === 'incoming_request').length,
        notifications: current.notifications.map((item) => item.kind === 'request_update' ? { ...item, read: true } : item),
      }))
    })
    return () => { active = false }
  }, [open, refresh])

  async function respond(notification: ScheduleAccessNotification, allow: boolean) {
    setRespondingTo(notification.request_id)
    setFeedback(null)
    setError(null)
    try {
      await respondScheduleAccessRequest(notification.request_id, allow)
      setFeedback(allow ? 'Schedule access allowed.' : 'Request declined.')
      await refresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'The request could not be updated.')
    } finally {
      setRespondingTo(null)
    }
  }

  const badgeLabel = bundle.count > 99 ? '99+' : String(bundle.count)

  return (
    <div className={variant === 'row' ? 'schedule-notifications is-row' : 'schedule-notifications'} ref={rootRef}>
      <button
        ref={bellRef}
        aria-controls="schedule-notification-panel"
        aria-expanded={open}
        aria-label={bundle.count > 0 ? `Notifications, ${bundle.count} pending or unread` : 'Notifications'}
        className="notification-bell"
        type="button"
        onClick={() => { setFeedback(null); setOpen((current) => !current) }}
      >
        <Bell aria-hidden="true" />
        {variant === 'row' ? <span className="notification-bell-label" aria-hidden="true">Notifications</span> : null}
        {bundle.count > 0 ? <span className="notification-badge">{badgeLabel}</span> : null}
      </button>
      {open ? <button className="notification-sheet-backdrop" type="button" aria-label="Close notifications" onClick={closeAndRestoreFocus} /> : null}
      {open ? <section aria-labelledby="schedule-notification-heading" className="notification-panel" id="schedule-notification-panel" ref={panelRef} role="dialog">
        <header>
          <div><h2 id="schedule-notification-heading">Notifications</h2><p>Schedule access</p></div>
          <button className="icon-button" type="button" aria-label="Close notifications" onClick={closeAndRestoreFocus}><X aria-hidden="true" /></button>
        </header>
        {feedback ? <p className="notification-feedback" role="status"><Check size={16} aria-hidden="true" /> {feedback}</p> : null}
        {error ? <p className="notification-error" role="alert">{error}</p> : null}
        {loading && bundle.notifications.length === 0 ? <p className="notification-loading" role="status"><LoaderCircle aria-hidden="true" /> Loading notifications…</p> : null}
        {!loading && bundle.notifications.length === 0 ? <p className="notification-empty">No schedule access notifications yet.</p> : null}
        <div className="notification-list">
          {bundle.notifications.map((notification) => notification.kind === 'incoming_request'
            ? <article className="notification-item is-pending" key={notification.request_id}>
              <ProfileAvatar userId={notification.student_id} fullName={notification.full_name} />
              <div><p><strong>{notification.full_name}</strong> requested access to your schedule.</p><small>{notificationDate(notification.updated_at)}</small></div>
              <div className="notification-actions">
                <button className="button button-primary" type="button" disabled={respondingTo !== null} onClick={() => void respond(notification, true)}>{respondingTo === notification.request_id ? 'Saving…' : 'Allow'}</button>
                <button className="button button-secondary" type="button" disabled={respondingTo !== null} onClick={() => void respond(notification, false)}>Decline</button>
              </div>
            </article>
            : <article className={notification.read ? 'notification-item is-update' : 'notification-item is-update is-unread'} key={notification.request_id}>
              <ProfileAvatar userId={notification.student_id} fullName={notification.full_name} />
              <div><p><strong>{notification.full_name}</strong> {notification.status === 'approved' ? 'allowed access to their schedule.' : 'declined your schedule access request.'}</p><small>{notificationDate(notification.updated_at)}</small></div>
            </article>)}
        </div>
      </section> : null}
    </div>
  )
}
