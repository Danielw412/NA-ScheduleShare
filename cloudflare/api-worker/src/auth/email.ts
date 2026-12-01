import type { AppEnv } from '../env'

/**
 * Outgoing email, sent through Resend's HTTP API. The only message this
 * backend sends is the password-reset link.
 */

const RESEND_ENDPOINT = 'https://api.resend.com/emails'
const SEND_TIMEOUT_MS = 10_000

/** Raised when the message was not accepted. Carries nothing about the recipient. */
export class EmailDeliveryError extends Error {
  constructor(readonly code: string) {
    super(`Email was not accepted (${code}).`)
    this.name = 'EmailDeliveryError'
  }
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export interface RecoveryEmail {
  to: string
  /** The link back to the site, carrying the single-use token in the URL fragment. */
  link: string
}

export async function sendRecoveryEmail(env: AppEnv, message: RecoveryEmail): Promise<void> {
  if (!env.RESEND_API_KEY) throw new EmailDeliveryError('not_configured')
  const link = escapeHtml(message.link)
  await deliver(env.RESEND_API_KEY, {
    from: `${env.EMAIL_FROM_NAME} <${env.EMAIL_FROM_ADDRESS}>`,
    to: [message.to],
    subject: 'Reset your NA ScheduleShare password',
    text: [
      'Someone asked to reset the password for your NA ScheduleShare account.',
      '',
      'Open this link to choose a new password. It works once and expires in one hour:',
      message.link,
      '',
      'If you did not ask for this, you can ignore this email. Your password has not changed.',
    ].join('\n'),
    html: `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f5f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#16181d;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
      <tr><td align="center">
        <table role="presentation" width="480" cellspacing="0" cellpadding="0" style="max-width:480px;background:#ffffff;border-radius:12px;padding:32px;">
          <tr><td>
            <h1 style="margin:0 0 16px;font-size:20px;line-height:28px;">Reset your password</h1>
            <p style="margin:0 0 20px;font-size:15px;line-height:22px;">Someone asked to reset the password for your NA ScheduleShare account. This link works once and expires in one hour.</p>
            <p style="margin:0 0 24px;"><a href="${link}" style="display:inline-block;background:#1f4fd8;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 20px;border-radius:8px;">Choose a new password</a></p>
            <p style="margin:0;font-size:13px;line-height:20px;color:#5b6170;">If you did not ask for this, you can ignore this email. Your password has not changed.</p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`,
  })
}

async function deliver(apiKey: string, message: { from: string; to: string[]; subject: string; text: string; html: string }): Promise<void> {
  let response: Response
  try {
    response = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
  } catch {
    throw new EmailDeliveryError('unreachable')
  }
  // The response body can echo the recipient, so only the status is kept.
  await response.body?.cancel()
  if (!response.ok) throw new EmailDeliveryError(`http_${response.status}`)
}
