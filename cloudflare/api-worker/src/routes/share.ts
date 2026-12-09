import { storage } from '../storage/bucket'
import { backend, type AppEnv } from '../env'
import { genericShare, loadPublicShare, SHARE_TOKEN, type ShareSource } from '../share/data'
import { previewBody, r2PreviewStore, type PreviewRenderer, type PreviewStore } from '../share/previews'
import { pageHtml } from '../share/render'

/**
 * Public share links (formerly served by cloudflare/schedule-import-worker):
 *
 *   GET /share/<token>             HTML with Open Graph tags that forwards to the app
 *   GET /share/<token>/image.png   1200x630 link-preview image
 *
 * Every unavailable state (malformed, unknown or disabled token, unavailable
 * owner, backend failure) answers with the same generic page or image and a
 * 404. The token is validated before any lookup and never logged; responses
 * are `no-store`. The database decides availability on every request; only
 * the rendered picture of an available share is reused (see
 * `share/previews.ts`).
 */

const SHARE_PATH = /^\/share\/([^/]{1,128})(\/image\.png)?$/i

export interface ShareOptions {
  /** `SITE_URL`: where the page forwards to. Invalid values fall back to the known site. */
  siteUrl?: string
  loadShare: ShareSource
  /** Where rendered previews of available shares are kept (R2 in the Worker). Without one, every image request renders. */
  previews?: PreviewStore
  /** Replaces the renderer in tests. */
  renderPng?: PreviewRenderer
}

/** The database lookup used in the Worker: an anonymous `get_public_schedule_share` call. */
export function backendShareSource(env: AppEnv): ShareSource {
  return (token) => backend(env, 'callRpc', { token: null, service: false, name: 'get_public_schedule_share', args: { p_token: token } })
}

export async function handleShareRequest(request: Request, url: URL, options: ShareOptions): Promise<Response | null> {
  const match = url.pathname.match(SHARE_PATH)
  if (!match) return null
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'Permissions-Policy': 'camera=(), geolocation=(), microphone=()',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
  })
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    headers.set('Allow', 'GET, HEAD')
    headers.set('Content-Type', 'text/plain; charset=utf-8')
    return new Response('Method not allowed', { status: 405, headers })
  }

  const token = match[1].toLowerCase()
  const cfRay = request.headers.get('CF-Ray')
  const requestId = cfRay && /^[a-z0-9-]{1,100}$/i.test(cfRay) ? cfRay : undefined
  const share = SHARE_TOKEN.test(token) ? await loadPublicShare(token, options.loadShare, requestId) : genericShare
  const status = share.available ? 200 : 404
  if (match[2]) {
    headers.set('Content-Type', 'image/png')
    // HEAD never renders or stores anything; unavailable shares get the bundled generic image.
    const png = request.method === 'HEAD' ? null : await previewBody(share, { store: options.previews, render: options.renderPng, requestId })
    return new Response(png, { status, headers })
  }

  headers.set('Content-Type', 'text/html; charset=utf-8')
  const nonce = crypto.randomUUID().replace(/-/g, '')
  headers.set('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`)
  return new Response(request.method === 'HEAD' ? null : pageHtml(url, token, share, options.siteUrl, nonce), { status, headers })
}

export function handleShare(request: Request, env: AppEnv, url: URL): Promise<Response | null> {
  return handleShareRequest(request, url, {
    siteUrl: env.SITE_URL, loadShare: backendShareSource(env), previews: r2PreviewStore(storage(env)),
    renderPng: (share) => env.MEDIA.get(env.MEDIA.newUniqueId()).render(share),
  })
}
