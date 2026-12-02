import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScheduleAccessNotifications } from './ScheduleAccessNotifications'

const mocks = vi.hoisted(() => ({
  getScheduleAccessNotifications: vi.fn(),
  markScheduleAccessNotificationsRead: vi.fn(async () => undefined),
  respondScheduleAccessRequest: vi.fn<(requestId: string, allow: boolean) => Promise<void>>(async () => undefined),
}))

vi.mock('../../lib/api/data', () => ({
  getScheduleAccessNotifications: mocks.getScheduleAccessNotifications,
  markScheduleAccessNotificationsRead: mocks.markScheduleAccessNotificationsRead,
  respondScheduleAccessRequest: mocks.respondScheduleAccessRequest,
  scheduleAccessChangedEvent: 'scheduleshare:schedule-access-changed',
}))
vi.mock('../ui/ProfileAvatar', () => ({ ProfileAvatar: ({ fullName }: { fullName: string }) => <span aria-label={`${fullName} avatar`} /> }))

const notifications = {
  count: 2,
  notifications: [
    { request_id: 'request-1', kind: 'incoming_request', status: 'pending', student_id: 'student-2', full_name: 'Jordan Lee', created_at: '2026-07-19T10:00:00Z', updated_at: '2026-07-19T10:00:00Z', read: false },
    { request_id: 'request-2', kind: 'request_update', status: 'approved', student_id: 'student-3', full_name: 'Alex Morgan', created_at: '2026-07-18T10:00:00Z', updated_at: '2026-07-19T09:00:00Z', read: false },
  ],
}

beforeEach(() => {
  mocks.getScheduleAccessNotifications.mockResolvedValue(notifications)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('ScheduleAccessNotifications', () => {
  it('shows a badge, pending requests first, and recent request updates', async () => {
    const user = userEvent.setup()
    render(<ScheduleAccessNotifications userId="student-1" />)

    await user.click(await screen.findByRole('button', { name: 'Notifications, 2 pending or unread' }))

    expect(await screen.findByRole('heading', { name: 'Notifications' })).toBeInTheDocument()
    expect(screen.getByText('Jordan Lee')).toBeInTheDocument()
    expect(screen.getByText(/requested access to your schedule/i)).toBeInTheDocument()
    expect(screen.getByText('Alex Morgan')).toBeInTheDocument()
    expect(screen.getByText(/allowed access to their schedule/i)).toBeInTheDocument()
    await waitFor(() => expect(mocks.markScheduleAccessNotificationsRead).toHaveBeenCalled())
  })

  it('disables response actions while approving and confirms success', async () => {
    const user = userEvent.setup()
    let resolveResponse: () => void = () => undefined
    mocks.respondScheduleAccessRequest.mockReturnValueOnce(new Promise<void>((resolve) => { resolveResponse = resolve }))
    render(<ScheduleAccessNotifications userId="student-1" />)
    await user.click(await screen.findByRole('button', { name: 'Notifications, 2 pending or unread' }))

    await user.click(await screen.findByRole('button', { name: 'Allow' }))
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Decline' })).toBeDisabled()

    resolveResponse()
    await waitFor(() => expect(mocks.respondScheduleAccessRequest).toHaveBeenCalledWith('request-1', true))
    expect(await screen.findByRole('status')).toHaveTextContent('Schedule access allowed')
  })

  it('restores focus on Escape and reports mark-read failures', async () => {
    const user = userEvent.setup()
    mocks.markScheduleAccessNotificationsRead.mockRejectedValueOnce(new Error('offline'))
    render(<ScheduleAccessNotifications userId="student-1" />)
    const bell = await screen.findByRole('button', { name: 'Notifications, 2 pending or unread' })

    await user.click(bell)
    expect(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Close notifications' })).toHaveFocus()
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be marked as read')

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(bell).toHaveFocus()
  })

  it('refreshes visible tabs every five minutes and announces remote approvals without polling twice', async () => {
    vi.useFakeTimers()
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    try {
      render(<ScheduleAccessNotifications userId="student-1" />)
      await act(async () => undefined)
      expect(mocks.getScheduleAccessNotifications).toHaveBeenCalledTimes(1)

      let approvals = 0
      window.addEventListener('scheduleshare:schedule-access-changed', () => { approvals += 1 }, { once: true })
      mocks.getScheduleAccessNotifications.mockResolvedValue({ ...notifications, notifications: notifications.notifications.slice(0, 1) })
      await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
      expect(approvals).toBe(1)
      expect(mocks.getScheduleAccessNotifications).toHaveBeenCalledTimes(2)

      visibility.mockReturnValue('hidden')
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
      expect(mocks.getScheduleAccessNotifications).toHaveBeenCalledTimes(2)

      visibility.mockReturnValue('visible')
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      expect(mocks.getScheduleAccessNotifications).toHaveBeenCalledTimes(3)
    } finally {
      visibility.mockRestore()
      vi.useRealTimers()
    }
  })
})
