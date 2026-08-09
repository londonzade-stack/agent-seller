import { ConfidentialClientApplication } from '@azure/msal-node'

// Microsoft Graph API scopes for Outlook email access
export const OUTLOOK_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  // Mail.ReadWrite is a strict superset of Mail.Read — requesting both only
  // adds noise to the consent screen and to enterprise admin review
  'Mail.ReadWrite',
  'Mail.Send',
  'User.Read',
]

// Microsoft OAuth configuration
function getMsalConfig() {
  const clientId = process.env.MICROSOFT_CLIENT_ID
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET

  if (!clientId || !clientSecret) {
    throw new Error('MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET must be set')
  }

  return {
    auth: {
      clientId,
      clientSecret,
      // "common" supports both work/school and personal Microsoft accounts
      authority: 'https://login.microsoftonline.com/common',
    },
  }
}

// Generate OAuth authorization URL for Outlook
export function getOutlookAuthUrl(state: string): string {
  const clientId = process.env.MICROSOFT_CLIENT_ID
  if (!clientId) throw new Error('MICROSOFT_CLIENT_ID is not set')

  const redirectUri = `${process.env.NEXT_PUBLIC_APP_URL}/api/auth/outlook/callback`
  const scope = OUTLOOK_SCOPES.join(' ')

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    response_mode: 'query',
    scope,
    state,
    prompt: 'consent',
  })

  return `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${params.toString()}`
}

// Exchange authorization code for tokens
export async function exchangeOutlookCodeForTokens(code: string) {
  const cca = new ConfidentialClientApplication(getMsalConfig())
  const redirectUri = `${process.env.NEXT_PUBLIC_APP_URL}/api/auth/outlook/callback`

  const result = await cca.acquireTokenByCode({
    code,
    scopes: OUTLOOK_SCOPES,
    redirectUri,
  })

  return {
    accessToken: result.accessToken,
    // MSAL caches tokens internally; extract expiry from the result
    expiresOn: result.expiresOn ? result.expiresOn.toISOString() : new Date(Date.now() + 3600 * 1000).toISOString(),
    account: result.account,
  }
}

// Stable marker so callers can distinguish a revoked/expired grant (the user
// must reconnect their mailbox) from a transient token-refresh failure.
// Thrown errors carry it both as a message prefix and as a `code` property.
export const OUTLOOK_REAUTH_REQUIRED = 'OUTLOOK_REAUTH_REQUIRED'

// AAD error codes that mean the grant is gone for good
const REAUTH_AAD_CODES = new Set([
  'AADSTS700082', // refresh token expired due to inactivity
  'AADSTS50173', // credentials changed / token revoked
  'AADSTS54005', // authorization code already redeemed
])

// Summarize an AAD token error without echoing the full response, which can
// carry tokens or correlation details (see sanitizeError in @/lib/logger)
function summarizeTokenError(raw: string): { code: string; aadCode?: string } {
  let code = 'unknown_error'
  let description = raw
  try {
    const parsed = JSON.parse(raw) as { error?: string; error_description?: string }
    if (parsed.error) code = parsed.error
    description = parsed.error_description || ''
  } catch {
    // Non-JSON error body — fall back to scanning the raw text for an AADSTS code
  }
  return { code, aadCode: description.match(/AADSTS\d+/)?.[0] }
}

export function isOutlookReauthRequired(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(`${OUTLOOK_REAUTH_REQUIRED}:`)
}

// Refresh Outlook access token using refresh token
export async function refreshOutlookAccessToken(refreshToken: string) {
  const clientId = process.env.MICROSOFT_CLIENT_ID
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET
  if (!clientId || !clientSecret) throw new Error('Microsoft OAuth env vars not set')

  const redirectUri = `${process.env.NEXT_PUBLIC_APP_URL}/api/auth/outlook/callback`

  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    redirect_uri: redirectUri,
    scope: OUTLOOK_SCOPES.join(' '),
  })

  const res = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  })

  if (!res.ok) {
    const { code, aadCode } = summarizeTokenError(await res.text())
    const detail = aadCode ? `${code} (${aadCode})` : code

    if (code === 'invalid_grant' || (aadCode && REAUTH_AAD_CODES.has(aadCode))) {
      throw Object.assign(
        new Error(
          `${OUTLOOK_REAUTH_REQUIRED}: Outlook access was revoked or has expired [${detail}]. The user must reconnect their Outlook account.`
        ),
        { code: OUTLOOK_REAUTH_REQUIRED }
      )
    }

    throw new Error(`Failed to refresh Outlook token (${res.status}): ${detail}`)
  }

  const data = await res.json()

  return {
    accessToken: data.access_token as string,
    refreshToken: (data.refresh_token as string) || refreshToken,
    expiresIn: data.expires_in as number,
  }
}

// Graph throttles aggressively (~4 concurrent requests per mailbox), so
// retry 429/503 a bounded number of times before surfacing the failure
const GRAPH_MAX_RETRIES = 3
const GRAPH_MAX_RETRY_DELAY_MS = 10_000

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// Prefer the Retry-After header (in seconds); otherwise back off 1s, 2s, 4s.
// Always capped so a hostile Retry-After can't hang a serverless invocation.
function getRetryDelayMs(retryAfter: string | null, attempt: number): number {
  const seconds = retryAfter ? Number(retryAfter) : NaN
  const delayMs = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 2 ** attempt * 1000
  return Math.min(delayMs, GRAPH_MAX_RETRY_DELAY_MS)
}

// Make an authenticated request to Microsoft Graph API
export async function graphRequest<T = unknown>(
  accessToken: string,
  path: string,
  options: {
    method?: string
    body?: unknown
    headers?: Record<string, string>
  } = {}
): Promise<T> {
  const { method = 'GET', body, headers = {} } = options

  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://graph.microsoft.com/v1.0${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    })

    if (!res.ok) {
      if ((res.status === 429 || res.status === 503) && attempt < GRAPH_MAX_RETRIES) {
        const delayMs = getRetryDelayMs(res.headers.get('retry-after'), attempt)
        // Drain the body before retrying so the connection can be released
        await res.text().catch(() => undefined)
        await sleep(delayMs)
        continue
      }

      const errorText = await res.text()
      throw new Error(`Graph API error (${res.status}): ${errorText}`)
    }

    // Graph answers sendMail / reply / send with 202 Accepted and an empty
    // body, and 204 No Content elsewhere. Calling res.json() on an empty body
    // throws a SyntaxError, which would report already-delivered mail as failed.
    const contentType = res.headers.get('content-type')
    if (
      res.status === 202 ||
      res.status === 204 ||
      res.headers.get('content-length') === '0' ||
      !contentType?.includes('json')
    ) {
      return undefined as T
    }

    return res.json()
  }
}

// Exchange code for tokens using raw HTTP (MSAL acquireTokenByCode doesn't return refresh tokens directly)
export async function exchangeOutlookCodeForTokensRaw(code: string) {
  const clientId = process.env.MICROSOFT_CLIENT_ID
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET
  if (!clientId || !clientSecret) throw new Error('Microsoft OAuth env vars not set')

  const redirectUri = `${process.env.NEXT_PUBLIC_APP_URL}/api/auth/outlook/callback`

  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    scope: OUTLOOK_SCOPES.join(' '),
  })

  const res = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  })

  if (!res.ok) {
    const error = await res.text()
    throw new Error(`Failed to exchange Outlook code: ${error}`)
  }

  const data = await res.json()

  return {
    accessToken: data.access_token as string,
    refreshToken: data.refresh_token as string | undefined,
    expiresIn: data.expires_in as number,
    idToken: data.id_token as string | undefined,
  }
}
