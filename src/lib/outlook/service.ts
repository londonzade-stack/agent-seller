import { graphRequest, refreshOutlookAccessToken } from './client'
import { createClient } from '@/lib/supabase/server'
import { createClient as createSupabaseAdmin, SupabaseClient } from '@supabase/supabase-js'
import { decryptToken, encrypt } from '@/lib/encryption'
import { safeFetch } from '@/lib/safe-fetch'
import { sanitizeError } from '@/lib/logger'

// Graph throttles a mailbox at roughly 4 concurrent requests, and an unbounded
// Promise.all over a 500-id search result reliably trips 429. Everything that
// fans out over an id list runs in small chunks, sequentially between chunks.
const GRAPH_CHUNK_SIZE = 5

// Graph message ids change whenever a message moves between folders, which
// silently breaks archive-then-undo and move-then-act flows. This header opts
// into stable ids. It MUST be sent on every call that returns or consumes a
// message id — an id obtained with it is only valid for calls that also use it.
const IMMUTABLE_ID_HEADERS: Record<string, string> = { Prefer: 'IdType="ImmutableId"' }

// Refresh slightly ahead of the real expiry so a token cannot lapse mid-flight.
const TOKEN_REFRESH_SKEW_MS = 60_000

interface EmailConnection {
  id: string
  user_id: string
  email: string
  access_token: string
  refresh_token: string
  token_expiry: string
}

// Microsoft Graph API response types
interface GraphMessage {
  id: string
  conversationId: string
  subject: string
  bodyPreview: string
  body: { contentType: string; content: string }
  from: { emailAddress: { name: string; address: string } }
  toRecipients: Array<{ emailAddress: { name: string; address: string } }>
  ccRecipients: Array<{ emailAddress: { name: string; address: string } }>
  bccRecipients: Array<{ emailAddress: { name: string; address: string } }>
  receivedDateTime: string
  sentDateTime: string
  isRead: boolean
  isDraft: boolean
  importance: string
  flag: { flagStatus: string }
  hasAttachments: boolean
  parentFolderId: string
  internetMessageId: string
  internetMessageHeaders?: Array<{ name: string; value: string }>
}

interface GraphMessageList {
  value: GraphMessage[]
  '@odata.nextLink'?: string
  '@odata.count'?: number
}

interface GraphFolder {
  id: string
  displayName: string
  parentFolderId: string
  childFolderCount: number
  unreadItemCount: number
  totalItemCount: number
}

interface GraphAttachment {
  id: string
  name: string
  contentType: string
  size: number
  isInline: boolean
  contentBytes?: string
}

function getAdminClient(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !serviceKey) {
    throw new Error('Missing Supabase environment variables for admin client')
  }
  return createSupabaseAdmin(url, serviceKey)
}

// Get user's Outlook connection from Supabase
export async function getUserOutlookConnection(userId: string, adminClient?: SupabaseClient): Promise<EmailConnection | null> {
  let supabase: SupabaseClient
  if (adminClient) {
    supabase = adminClient
  } else {
    supabase = await createClient()
  }

  const { data, error } = await supabase
    .from('user_email_connections')
    .select('*')
    .eq('user_id', userId)
    .eq('provider', 'outlook')
    .single()

  if (error || !data) return null
  return data as EmailConnection
}

// Get authenticated access token for Outlook, refreshing if needed
async function getOutlookAccessToken(userId: string, adminClient?: SupabaseClient): Promise<string> {
  const connection = await getUserOutlookConnection(userId, adminClient)
  if (!connection) throw new Error('No Outlook connection found for user')

  const accessToken = decryptToken(connection.access_token)
  const refreshToken = connection.refresh_token ? decryptToken(connection.refresh_token) : undefined

  const tokenExpiry = new Date(connection.token_expiry)
  // Refresh a minute early: a token that expires mid-request fails the request.
  const refreshDeadline = new Date(Date.now() + TOKEN_REFRESH_SKEW_MS)

  if (tokenExpiry <= refreshDeadline && refreshToken) {
    const newTokens = await refreshOutlookAccessToken(refreshToken)
    const encryptedAccessToken = encrypt(newTokens.accessToken)
    const encryptedRefreshToken = newTokens.refreshToken ? encrypt(newTokens.refreshToken) : undefined

    const supabase = adminClient || getAdminClient()
    const { error: persistError } = await supabase
      .from('user_email_connections')
      .update({
        access_token: encryptedAccessToken,
        ...(encryptedRefreshToken && { refresh_token: encryptedRefreshToken }),
        token_expiry: new Date(Date.now() + newTokens.expiresIn * 1000).toISOString(),
      })
      .eq('id', connection.id)

    if (persistError) {
      // The freshly minted token still works for this request, so don't throw.
      // But a silent failure here strands the rotated refresh token and the
      // connection breaks later with no signal, so it has to be logged.
      sanitizeError('Outlook token rotation persist failed', persistError)
    }

    return newTokens.accessToken
  }

  return accessToken
}

// Format sender string like Gmail does: "Name <email>"
function formatSender(from: { emailAddress: { name: string; address: string } }): string {
  if (from.emailAddress.name) {
    return `${from.emailAddress.name} <${from.emailAddress.address}>`
  }
  return from.emailAddress.address
}

function formatRecipients(recipients: Array<{ emailAddress: { name: string; address: string } }>): string {
  return recipients.map(r => {
    if (r.emailAddress.name) return `${r.emailAddress.name} <${r.emailAddress.address}>`
    return r.emailAddress.address
  }).join(', ')
}

// Strip HTML to plain text
function stripHtml(html: string): string {
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
}

// Convert Graph message to our standard email format (matching Gmail service output)
function normalizeMessage(msg: GraphMessage) {
  const body = msg.body?.contentType === 'html'
    ? stripHtml(msg.body.content)
    : (msg.body?.content || '')
  const preview = (msg.bodyPreview || body.slice(0, 200)) + (body.length > 200 ? '...' : '')

  return {
    id: msg.id,
    threadId: msg.conversationId,
    from: msg.from ? formatSender(msg.from) : '',
    to: msg.toRecipients ? formatRecipients(msg.toRecipients) : '',
    cc: msg.ccRecipients ? formatRecipients(msg.ccRecipients) : '',
    subject: msg.subject || '(No subject)',
    date: msg.receivedDateTime || msg.sentDateTime || '',
    preview,
    snippet: msg.bodyPreview || '',
    labelIds: buildLabelIds(msg),
    hasAttachments: msg.hasAttachments || false,
    attachmentCount: msg.hasAttachments ? 1 : 0, // Exact count requires additional API call
  }
}

// Map Outlook properties to Gmail-like label IDs for consistency
function buildLabelIds(msg: GraphMessage): string[] {
  const labels: string[] = []
  if (!msg.isRead) labels.push('UNREAD')
  if (msg.isDraft) labels.push('DRAFT')
  if (msg.importance === 'high') labels.push('IMPORTANT')
  if (msg.flag?.flagStatus === 'flagged') labels.push('STARRED')
  return labels
}

// ===================== GRAPH REQUEST HELPERS =====================

// OData string literals escape an embedded single quote by doubling it.
function odataString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

// KQL free-text phrases are wrapped in double quotes, so any the caller
// supplied have to go — Graph rejects an unbalanced $search value.
function kqlPhrase(value: string): string {
  return `"${value.replace(/"/g, ' ').replace(/\s+/g, ' ').trim()}"`
}

// Encode with %20 rather than URLSearchParams' '+', which OData reads literally
// inside quoted string values.
function buildQueryString(params: Record<string, string | undefined>): string {
  return Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `${key}=${encodeURIComponent(value as string)}`)
    .join('&')
}

// Immutable ids are URL-safe base64 but can carry '=' padding, so encode them.
function messagePath(messageId: string): string {
  return `/me/messages/${encodeURIComponent(messageId)}`
}

// Sent messages carry sentDateTime; received ones carry receivedDateTime.
function messageTimestamp(msg: Pick<GraphMessage, 'receivedDateTime' | 'sentDateTime'>): number {
  const value = msg.receivedDateTime || msg.sentDateTime
  if (!value) return 0
  const parsed = new Date(value).getTime()
  return isNaN(parsed) ? 0 : parsed
}

/**
 * Run a Graph call over every id in small sequential chunks.
 *
 * Failures are collected rather than aborting the batch (Promise.all would
 * reject on the first bad id and throw away all partial progress).
 */
async function runInChunks<T>(
  items: T[],
  worker: (item: T) => Promise<unknown>,
  chunkSize: number = GRAPH_CHUNK_SIZE
): Promise<{ succeeded: number; failed: number; firstError?: unknown }> {
  let succeeded = 0
  let failed = 0
  let firstError: unknown

  for (let i = 0; i < items.length; i += chunkSize) {
    const settled = await Promise.allSettled(items.slice(i, i + chunkSize).map(worker))
    for (const result of settled) {
      if (result.status === 'fulfilled') {
        succeeded++
      } else {
        failed++
        if (firstError === undefined) firstError = result.reason
      }
    }
  }

  return { succeeded, failed, firstError }
}

/**
 * Chunked batch for message mutations. Partial failures are reported through
 * the returned count; a batch where nothing at all worked is a genuine failure
 * (revoked grant, bad token) and still throws so the caller sees it.
 */
async function runMessageBatch<T>(
  items: T[],
  worker: (item: T) => Promise<unknown>
): Promise<{ succeeded: number; failed: number }> {
  const { succeeded, failed, firstError } = await runInChunks(items, worker)

  if (succeeded === 0 && failed > 0) {
    throw firstError instanceof Error ? firstError : new Error('Microsoft Graph batch operation failed')
  }

  return { succeeded, failed }
}

// ===================== SEARCH QUERY TRANSLATION =====================

// Sentinel for "search every folder" (Gmail's in:anywhere).
const ALL_FOLDERS = '*'

// Gmail-style in:/folder: values mapped to Graph well-known folder names.
const FOLDER_ALIASES: Record<string, string> = {
  inbox: 'Inbox',
  sent: 'SentItems',
  sentmail: 'SentItems',
  sentitems: 'SentItems',
  trash: 'DeletedItems',
  deleted: 'DeletedItems',
  deleteditems: 'DeletedItems',
  spam: 'JunkEmail',
  junk: 'JunkEmail',
  junkemail: 'JunkEmail',
  draft: 'Drafts',
  drafts: 'Drafts',
  archive: 'Archive',
  anywhere: ALL_FOLDERS,
  all: ALL_FOLDERS,
  allmail: ALL_FOLDERS,
}

interface OutlookQueryPlan {
  // Well-known folder name, ALL_FOLDERS, or undefined when the query says nothing.
  folder?: string
  // OData clauses that do not reference a date property (ANDed together).
  filters: string[]
  // Date bounds, resolved against the folder's date property by the caller.
  dateFilters: Array<{ op: 'ge' | 'le'; iso: string }>
  // Terms with no structured equivalent.
  freeText: string[]
}

// Split on whitespace but keep quoted phrases (and `subject:"two words"`) whole.
function tokenizeQuery(query: string): string[] {
  return query.match(/[^\s"]*"[^"]*"|\S+/g) || []
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

// Gmail dates arrive as YYYY/MM/DD, YYYY-MM-DD or a unix timestamp (the Gmail
// service appends `after:<epoch seconds>`).
function parseQueryDate(value: string): Date | null {
  if (/^\d{9,}$/.test(value)) {
    const date = new Date(parseInt(value, 10) * 1000)
    return isNaN(date.getTime()) ? null : date
  }
  const date = new Date(value.replace(/\//g, '-'))
  return isNaN(date.getTime()) ? null : date
}

function relativeDate(amount: number, unit: string): Date {
  const date = new Date()
  if (unit === 'd') date.setDate(date.getDate() - amount)
  else if (unit === 'm') date.setMonth(date.getMonth() - amount)
  else if (unit === 'y') date.setFullYear(date.getFullYear() - amount)
  else if (unit === 'h') date.setHours(date.getHours() - amount)
  return date
}

/**
 * Translate a Gmail-style query into a Graph query plan.
 *
 * Everything that has a structured equivalent becomes an OData $filter clause
 * so the request can keep $orderby — Graph answers 400 for $search combined
 * with either $filter or $orderby. Only genuinely free text is left for
 * $search, and the caller decides whether it can afford to use it.
 */
function planOutlookQuery(query: string): OutlookQueryPlan {
  const plan: OutlookQueryPlan = { filters: [], dateFilters: [], freeText: [] }
  if (!query || !query.trim()) return plan

  for (const token of tokenizeQuery(query)) {
    // Gmail's boolean/grouping syntax has no OData equivalent; ignore it
    // rather than emitting a filter that means something else.
    if (/^(and|or)$/i.test(token) || token === '(' || token === ')') continue

    const colon = token.indexOf(':')
    const operator = colon > 0 ? token.slice(0, colon).toLowerCase() : ''
    const value = colon > 0 ? unquote(token.slice(colon + 1)) : ''

    if (!operator || !value) {
      const text = unquote(token)
      if (text) plan.freeText.push(text)
      continue
    }

    switch (operator) {
      case 'in':
      case 'folder': {
        const folder = FOLDER_ALIASES[value.toLowerCase().replace(/[\s_-]/g, '')]
        if (folder) plan.folder = folder
        continue
      }

      case 'is': {
        const flag = value.toLowerCase()
        if (flag === 'unread') plan.filters.push('isRead eq false')
        else if (flag === 'read') plan.filters.push('isRead eq true')
        else if (flag === 'starred' || flag === 'flagged') plan.filters.push(`flag/flagStatus eq ${odataString('flagged')}`)
        else if (flag === 'important') plan.filters.push(`importance eq ${odataString('high')}`)
        continue
      }

      case 'has': {
        if (value.toLowerCase().startsWith('attachment')) plan.filters.push('hasAttachments eq true')
        continue
      }

      // Gmail narrows by file type; Graph cannot filter on attachment names,
      // so fall back to the strict superset "has an attachment at all".
      case 'filename':
        plan.filters.push('hasAttachments eq true')
        continue

      case 'from': {
        plan.filters.push(
          value.includes('@')
            ? `from/emailAddress/address eq ${odataString(value)}`
            : `startswith(from/emailAddress/name, ${odataString(value)})`
        )
        continue
      }

      case 'to': {
        if (value.includes('@')) {
          plan.filters.push(`toRecipients/any(r: r/emailAddress/address eq ${odataString(value)})`)
        } else {
          plan.freeText.push(value)
        }
        continue
      }

      case 'subject':
        plan.filters.push(`contains(subject, ${odataString(value)})`)
        continue

      // Outlook categories are the closest thing to a Gmail label.
      case 'label':
        plan.filters.push(`categories/any(c: c eq ${odataString(value)})`)
        continue

      case 'newer_than': {
        const match = value.match(/^(\d+)\s*([dmyh])$/i)
        if (match) plan.dateFilters.push({ op: 'ge', iso: relativeDate(parseInt(match[1], 10), match[2].toLowerCase()).toISOString() })
        continue
      }

      case 'older_than': {
        const match = value.match(/^(\d+)\s*([dmyh])$/i)
        if (match) plan.dateFilters.push({ op: 'le', iso: relativeDate(parseInt(match[1], 10), match[2].toLowerCase()).toISOString() })
        continue
      }

      case 'after': {
        const date = parseQueryDate(value)
        if (date) plan.dateFilters.push({ op: 'ge', iso: date.toISOString() })
        continue
      }

      case 'before': {
        const date = parseQueryDate(value)
        if (date) plan.dateFilters.push({ op: 'le', iso: date.toISOString() })
        continue
      }

      // body:, category: (Gmail tabs), larger:/smaller: and anything else have
      // no Graph equivalent — keep the words as free text instead of dropping
      // the user's intent on the floor.
      default:
        plan.freeText.push(value)
        continue
    }
  }

  return plan
}

/**
 * Turn a plan plus an explicit `after` bound into a legal Graph query string.
 *
 * Graph rejects $search alongside $filter or $orderby, so exactly one of two
 * shapes is emitted:
 *   1. $filter (+ $orderby) — used whenever anything structured is present.
 *      Free text is folded in as contains(subject, ...) so sorting survives.
 *   2. $search alone (no $filter, no $orderby) — only when the query is pure
 *      free text. Graph returns $search results by relevance.
 */
function buildMessageQuery(options: {
  plan: OutlookQueryPlan
  dateField: 'receivedDateTime' | 'sentDateTime'
  top: number
  select: string
  after?: Date
}): string {
  const { plan, dateField, top, select, after } = options

  const filters = [...plan.filters]
  for (const bound of plan.dateFilters) filters.push(`${dateField} ${bound.op} ${bound.iso}`)
  if (after) filters.push(`${dateField} ge ${after.toISOString()}`)

  let search: string | undefined
  if (plan.freeText.length > 0) {
    if (filters.length > 0) {
      // Cannot use $search here, so match on subject instead of losing the terms.
      for (const term of plan.freeText) filters.push(`contains(subject, ${odataString(term)})`)
    } else {
      search = kqlPhrase(plan.freeText.join(' '))
    }
  }

  if (search) {
    // No $orderby and no $filter alongside $search.
    return buildQueryString({ $top: String(top), $select: select, $search: search })
  }

  return buildQueryString({
    $top: String(top),
    $select: select,
    $orderby: `${dateField} desc`,
    $filter: filters.length > 0 ? filters.join(' and ') : undefined,
  })
}

// ===================== EMAIL OPERATIONS =====================

// Scan inbox for emails (mirrors Gmail scanInboxForEmails)
export async function scanOutlookInbox(
  userId: string,
  options: {
    maxResults?: number
    query?: string
    after?: Date
    adminClient?: SupabaseClient
  } = {}
) {
  const token = await getOutlookAccessToken(userId, options.adminClient)
  const { maxResults = 20, query = '', after } = options

  const plan = planOutlookQuery(query)
  // /me/messages spans Sent, Drafts, Deleted Items and Junk, so an unscoped
  // scan hands the agent the user's own sent mail as if it were incoming.
  // Default to the Inbox and only leave it when the query says to (in:sent...).
  const folder = plan.folder ?? 'Inbox'
  const dateField = folder === 'SentItems' ? 'sentDateTime' : 'receivedDateTime'

  const queryString = buildMessageQuery({
    plan,
    dateField,
    after,
    top: Math.min(maxResults, 999),
    select: 'id,conversationId,subject,bodyPreview,from,toRecipients,ccRecipients,receivedDateTime,sentDateTime,isRead,isDraft,importance,flag,hasAttachments,parentFolderId',
  })

  const basePath = folder === ALL_FOLDERS ? '/me/messages' : `/me/mailFolders/${folder}/messages`

  let allMessages: GraphMessage[] = []
  let url = `${basePath}?${queryString}`

  while (allMessages.length < maxResults) {
    const response = await graphRequest<GraphMessageList>(token, url, { headers: IMMUTABLE_ID_HEADERS })
    if (!response?.value || response.value.length === 0) break

    allMessages = allMessages.concat(response.value)

    if (!response['@odata.nextLink'] || allMessages.length >= maxResults) break
    // Extract the path from the full URL
    url = response['@odata.nextLink'].replace('https://graph.microsoft.com/v1.0', '')
  }

  return allMessages.slice(0, maxResults).map(normalizeMessage)
}

// Get single email by ID
export async function getOutlookEmailById(userId: string, emailId: string) {
  const token = await getOutlookAccessToken(userId)
  const msg = await graphRequest<GraphMessage>(token, messagePath(emailId), { headers: IMMUTABLE_ID_HEADERS })
  if (!msg) throw new Error(`Outlook message ${emailId} could not be read`)

  const body = msg.body?.contentType === 'html'
    ? stripHtml(msg.body.content)
    : (msg.body?.content || '')

  return {
    id: msg.id,
    threadId: msg.conversationId,
    from: msg.from ? formatSender(msg.from) : '',
    to: msg.toRecipients ? formatRecipients(msg.toRecipients) : '',
    cc: msg.ccRecipients ? formatRecipients(msg.ccRecipients) : '',
    subject: msg.subject || '(No subject)',
    date: msg.receivedDateTime || '',
    body,
    snippet: msg.bodyPreview || '',
    labelIds: buildLabelIds(msg),
    messageId: msg.internetMessageId || '',
    hasAttachments: msg.hasAttachments || false,
    attachments: [] as Array<{ filename: string; mimeType: string; size: number; attachmentId: string }>,
  }
}

// Get email thread (conversation) by conversation ID
export async function getOutlookThread(userId: string, conversationId: string) {
  const token = await getOutlookAccessToken(userId)
  // No $orderby: Graph refuses some filter/sort combinations on conversationId,
  // and a conversation is small enough to order client-side.
  const queryString = buildQueryString({
    $filter: `conversationId eq ${odataString(conversationId)}`,
    $top: '50',
  })
  const response = await graphRequest<GraphMessageList>(token, `/me/messages?${queryString}`, {
    headers: IMMUTABLE_ID_HEADERS,
  })

  if (!response?.value || response.value.length === 0) return null

  const ordered = [...response.value].sort(
    (a, b) => messageTimestamp(a) - messageTimestamp(b)
  )

  const messages = ordered.map(msg => {
    const body = msg.body?.contentType === 'html'
      ? stripHtml(msg.body.content)
      : (msg.body?.content || '')

    return {
      id: msg.id,
      from: msg.from ? formatSender(msg.from) : '',
      to: msg.toRecipients ? formatRecipients(msg.toRecipients) : '',
      cc: msg.ccRecipients ? formatRecipients(msg.ccRecipients) : '',
      subject: msg.subject || '(No subject)',
      date: msg.receivedDateTime || '',
      body,
      snippet: msg.bodyPreview || '',
      labelIds: buildLabelIds(msg),
      hasAttachments: msg.hasAttachments || false,
      attachments: [],
    }
  })

  return {
    threadId: conversationId,
    messageCount: messages.length,
    messages,
  }
}

/**
 * Resolve a conversation (Gmail-style threadId) to the newest real message in
 * it, so a reply can be threaded through Graph's reply endpoint.
 *
 * Best effort: threading must never be the reason a send fails.
 */
async function findLatestMessageInConversation(token: string, conversationId: string): Promise<string | undefined> {
  try {
    const queryString = buildQueryString({
      $filter: `conversationId eq ${odataString(conversationId)}`,
      $top: '50',
      $select: 'id,receivedDateTime,sentDateTime,isDraft',
    })
    const response = await graphRequest<GraphMessageList>(token, `/me/messages?${queryString}`, {
      headers: IMMUTABLE_ID_HEADERS,
    })

    const messages = (response?.value || []).filter(msg => !msg.isDraft)
    if (messages.length === 0) return undefined

    return messages.reduce((latest, msg) =>
      messageTimestamp(msg) > messageTimestamp(latest) ? msg : latest
    ).id
  } catch (error) {
    sanitizeError('Outlook conversation lookup', error)
    return undefined
  }
}

// Send email
export async function sendOutlookEmail(
  userId: string,
  options: {
    to: string
    subject: string
    body: string
    cc?: string
    bcc?: string
    replyToMessageId?: string
    threadId?: string
  },
  adminClient?: SupabaseClient
) {
  const token = await getOutlookAccessToken(userId, adminClient)

  const toRecipients = (options.to || '')
    .split(',')
    .map(e => e.trim())
    .filter(Boolean)
    .map(address => ({ emailAddress: { address } }))

  const message: Record<string, unknown> = {
    subject: options.subject,
    body: { contentType: 'Text', content: options.body },
    toRecipients,
  }

  if (options.cc) {
    message.ccRecipients = options.cc.split(',').map(e => ({
      emailAddress: { address: e.trim() },
    }))
  }

  if (options.bcc) {
    message.bccRecipients = options.bcc.split(',').map(e => ({
      emailAddress: { address: e.trim() },
    }))
  }

  // Threading: sendMail always starts a new conversation, so a reply has to go
  // through the reply endpoint. Callers (unified.sendEmail) only pass threadId,
  // which is the Graph conversationId — resolve it to a message to reply to.
  let replyTargetId = options.replyToMessageId
  if (!replyTargetId && options.threadId) {
    replyTargetId = await findLatestMessageInConversation(token, options.threadId)
  }

  if (replyTargetId) {
    // The reply endpoint takes either `comment` or `message.body`, never both,
    // and it fills in subject/recipients from the original itself.
    const replyOverrides: Record<string, unknown> = {}
    if (toRecipients.length > 0) replyOverrides.toRecipients = toRecipients
    if (message.ccRecipients) replyOverrides.ccRecipients = message.ccRecipients
    if (message.bccRecipients) replyOverrides.bccRecipients = message.bccRecipients

    await graphRequest(token, `${messagePath(replyTargetId)}/reply`, {
      method: 'POST',
      body: {
        comment: options.body,
        ...(Object.keys(replyOverrides).length > 0 ? { message: replyOverrides } : {}),
      },
      headers: IMMUTABLE_ID_HEADERS,
    })

    return { id: replyTargetId, threadId: options.threadId || null, labelIds: ['SENT'] }
  }

  // sendMail answers 202 with no body, so there is nothing to read back.
  const result = await graphRequest<GraphMessage>(token, '/me/sendMail', {
    method: 'POST',
    body: { message, saveToSentItems: true },
    headers: IMMUTABLE_ID_HEADERS,
  })

  return {
    id: result?.id || 'sent',
    threadId: result?.conversationId || null,
    labelIds: ['SENT'],
  }
}

// Create draft
export async function createOutlookDraft(
  userId: string,
  options: {
    to: string
    subject: string
    body: string
    cc?: string
    bcc?: string
    replyToMessageId?: string
    threadId?: string
  }
) {
  const token = await getOutlookAccessToken(userId)

  const message: Record<string, unknown> = {
    subject: options.subject,
    body: { contentType: 'Text', content: options.body },
    toRecipients: options.to.split(',').map(e => ({
      emailAddress: { address: e.trim() },
    })),
  }

  if (options.cc) {
    message.ccRecipients = options.cc.split(',').map(e => ({
      emailAddress: { address: e.trim() },
    }))
  }

  if (options.bcc) {
    message.bccRecipients = options.bcc.split(',').map(e => ({
      emailAddress: { address: e.trim() },
    }))
  }

  const draft = await graphRequest<GraphMessage>(token, '/me/messages', {
    method: 'POST',
    body: message,
    headers: IMMUTABLE_ID_HEADERS,
  })
  if (!draft?.id) throw new Error('Outlook did not return an id for the created draft')

  return { id: draft.id, messageId: draft.id }
}

// Get drafts
export async function getOutlookDrafts(userId: string, maxResults: number = 20) {
  const token = await getOutlookAccessToken(userId)
  const response = await graphRequest<GraphMessageList>(
    token,
    `/me/mailFolders/Drafts/messages?$top=${maxResults}&$orderby=lastModifiedDateTime desc`,
    { headers: IMMUTABLE_ID_HEADERS }
  )

  return (response?.value || []).map(msg => ({
    draftId: msg.id,
    messageId: msg.id,
    to: msg.toRecipients ? formatRecipients(msg.toRecipients) : '',
    subject: msg.subject || '(No subject)',
    body: msg.body?.contentType === 'html' ? stripHtml(msg.body.content) : (msg.body?.content || ''),
    snippet: msg.bodyPreview || '',
  }))
}

// Update draft
export async function updateOutlookDraft(
  userId: string,
  draftId: string,
  options: {
    to: string
    subject: string
    body: string
    cc?: string
    bcc?: string
  }
) {
  const token = await getOutlookAccessToken(userId)

  const message: Record<string, unknown> = {
    subject: options.subject,
    body: { contentType: 'Text', content: options.body },
    toRecipients: options.to.split(',').map(e => ({
      emailAddress: { address: e.trim() },
    })),
  }

  if (options.cc) {
    message.ccRecipients = options.cc.split(',').map(e => ({
      emailAddress: { address: e.trim() },
    }))
  }

  const result = await graphRequest<GraphMessage>(token, messagePath(draftId), {
    method: 'PATCH',
    body: message,
    headers: IMMUTABLE_ID_HEADERS,
  })

  // PATCH returns the updated message, but fall back to the id we were given.
  return { draftId: result?.id || draftId, messageId: result?.id || draftId }
}

// Delete draft
export async function deleteOutlookDraft(userId: string, draftId: string) {
  const token = await getOutlookAccessToken(userId)
  await graphRequest(token, messagePath(draftId), { method: 'DELETE', headers: IMMUTABLE_ID_HEADERS })
  return { success: true }
}

// Send draft
export async function sendOutlookDraft(userId: string, draftId: string) {
  const token = await getOutlookAccessToken(userId)
  await graphRequest(token, `${messagePath(draftId)}/send`, { method: 'POST', headers: IMMUTABLE_ID_HEADERS })
  return { id: draftId, threadId: null, labelIds: ['SENT'] }
}

// Get folders (equivalent to Gmail labels)
export async function getOutlookFolders(userId: string) {
  const token = await getOutlookAccessToken(userId)
  const response = await graphRequest<{ value: GraphFolder[] }>(token, '/me/mailFolders?$top=100')

  return (response?.value || []).map(folder => ({
    id: folder.id,
    name: folder.displayName,
    type: 'user',
    messageListVisibility: 'show',
    labelListVisibility: 'labelShow',
  }))
}

// Create folder (equivalent to Gmail create label)
export async function createOutlookFolder(userId: string, name: string) {
  const token = await getOutlookAccessToken(userId)
  const folder = await graphRequest<GraphFolder>(token, '/me/mailFolders', {
    method: 'POST',
    body: { displayName: name },
  })
  if (!folder?.id) throw new Error('Outlook did not return an id for the created folder')
  return { id: folder.id, name: folder.displayName }
}

// Move emails to folder (equivalent to Gmail apply labels)
export async function moveToFolder(userId: string, emailIds: string[], folderId: string, adminClient?: SupabaseClient) {
  const token = await getOutlookAccessToken(userId, adminClient)
  const { succeeded } = await runMessageBatch(emailIds, id =>
    graphRequest(token, `${messagePath(id)}/move`, {
      method: 'POST',
      body: { destinationId: folderId },
      headers: IMMUTABLE_ID_HEADERS,
    })
  )
  return { success: true, modifiedCount: succeeded }
}

// Move a set of messages to a well-known folder, chunked to survive throttling.
async function moveMessages(token: string, emailIds: string[], destinationId: string) {
  return runMessageBatch(emailIds, id =>
    graphRequest(token, `${messagePath(id)}/move`, {
      method: 'POST',
      body: { destinationId },
      headers: IMMUTABLE_ID_HEADERS,
    })
  )
}

// Patch a property on a set of messages, chunked to survive throttling.
async function patchMessages(token: string, emailIds: string[], body: Record<string, unknown>) {
  return runMessageBatch(emailIds, id =>
    graphRequest(token, messagePath(id), {
      method: 'PATCH',
      body,
      headers: IMMUTABLE_ID_HEADERS,
    })
  )
}

// Archive emails (move to Archive folder)
export async function archiveOutlookEmails(userId: string, emailIds: string[], adminClient?: SupabaseClient) {
  const token = await getOutlookAccessToken(userId, adminClient)
  const { succeeded } = await moveMessages(token, emailIds, 'archive')
  return { success: true, archivedCount: succeeded }
}

// Trash emails (move to Deleted Items)
export async function trashOutlookEmails(userId: string, emailIds: string[]) {
  const token = await getOutlookAccessToken(userId)
  const { succeeded, failed } = await moveMessages(token, emailIds, 'deleteditems')
  return { success: true, trashedCount: succeeded, failedCount: failed }
}

// Bulk trash by search query
export async function bulkTrashOutlookByQuery(userId: string, query: string, maxToTrash: number = 50000, adminClient?: SupabaseClient) {
  const emails = await scanOutlookInbox(userId, { maxResults: maxToTrash, query, adminClient })
  if (emails.length === 0) return { success: true, trashedCount: 0 }

  const token = await getOutlookAccessToken(userId, adminClient)
  const { succeeded } = await moveMessages(token, emails.map(email => email.id), 'deleteditems')

  return { success: true, trashedCount: succeeded }
}

// Restore from trash (move back to Inbox)
export async function untrashOutlookEmails(userId: string, emailIds: string[]) {
  const token = await getOutlookAccessToken(userId)
  const { succeeded } = await moveMessages(token, emailIds, 'inbox')
  return { success: true, restoredCount: succeeded }
}

// Permanently delete
export async function permanentlyDeleteOutlookEmails(userId: string, emailIds: string[], confirmed: boolean = false) {
  if (!confirmed) throw new Error('permanentlyDeleteEmails requires explicit confirmation (confirmed: true)')
  const token = await getOutlookAccessToken(userId)
  const { succeeded } = await runMessageBatch(emailIds, id =>
    graphRequest(token, messagePath(id), { method: 'DELETE', headers: IMMUTABLE_ID_HEADERS })
  )
  return { success: true, deletedCount: succeeded }
}

// Mark as read
export async function markOutlookAsRead(userId: string, emailIds: string[]) {
  const token = await getOutlookAccessToken(userId)
  const { succeeded } = await patchMessages(token, emailIds, { isRead: true })
  return { success: true, count: succeeded }
}

// Mark as unread
export async function markOutlookAsUnread(userId: string, emailIds: string[]) {
  const token = await getOutlookAccessToken(userId)
  const { succeeded } = await patchMessages(token, emailIds, { isRead: false })
  return { success: true, count: succeeded }
}

// Flag/unflag (Outlook equivalent of star)
export async function flagOutlookEmails(userId: string, emailIds: string[]) {
  const token = await getOutlookAccessToken(userId)
  const { succeeded } = await patchMessages(token, emailIds, { flag: { flagStatus: 'flagged' } })
  return { success: true, count: succeeded }
}

export async function unflagOutlookEmails(userId: string, emailIds: string[]) {
  const token = await getOutlookAccessToken(userId)
  const { succeeded } = await patchMessages(token, emailIds, { flag: { flagStatus: 'notFlagged' } })
  return { success: true, count: succeeded }
}

// Mark as important (high importance)
export async function markOutlookAsImportant(userId: string, emailIds: string[]) {
  const token = await getOutlookAccessToken(userId)
  const { succeeded } = await patchMessages(token, emailIds, { importance: 'high' })
  return { success: true, count: succeeded }
}

export async function markOutlookAsNotImportant(userId: string, emailIds: string[]) {
  const token = await getOutlookAccessToken(userId)
  const { succeeded } = await patchMessages(token, emailIds, { importance: 'normal' })
  return { success: true, count: succeeded }
}

// Move to Junk (spam equivalent)
export async function reportOutlookSpam(userId: string, emailIds: string[]) {
  const token = await getOutlookAccessToken(userId)
  const { succeeded } = await moveMessages(token, emailIds, 'junkemail')
  return { success: true, count: succeeded }
}

export async function markOutlookNotSpam(userId: string, emailIds: string[]) {
  const token = await getOutlookAccessToken(userId)
  const { succeeded } = await moveMessages(token, emailIds, 'inbox')
  return { success: true, count: succeeded }
}

// Get attachment
export async function getOutlookAttachment(userId: string, messageId: string, attachmentId: string) {
  const token = await getOutlookAccessToken(userId)
  const attachment = await graphRequest<GraphAttachment>(
    token,
    `${messagePath(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    { headers: IMMUTABLE_ID_HEADERS }
  )
  return {
    data: attachment?.contentBytes || null,
    size: attachment?.size ?? 0,
  }
}

// Contact / sender analysis
export async function getOutlookContactFromEmail(userId: string, email: string) {
  const token = await getOutlookAccessToken(userId)

  const queryString = buildQueryString({
    $filter: `from/emailAddress/address eq ${odataString(email)}`,
    $top: '10',
    $orderby: 'receivedDateTime desc',
    $select: 'id,from,subject,receivedDateTime',
  })
  const response = await graphRequest<GraphMessageList>(token, `/me/messages?${queryString}`, {
    headers: IMMUTABLE_ID_HEADERS,
  })

  if (!response?.value || response.value.length === 0) return null

  const latest = response.value[0]
  const name = latest.from?.emailAddress?.name || email.split('@')[0]

  return {
    name,
    email,
    totalEmails: response.value.length,
    lastContact: latest.receivedDateTime,
    recentSubjects: response.value.slice(0, 5).map(m => m.subject || ''),
  }
}

export async function getOutlookSenderHistory(userId: string, email: string) {
  const token = await getOutlookAccessToken(userId)

  const address = odataString(email)

  // Both halves use $filter: Graph rejects $search alongside $orderby, which is
  // what the `to:` half used to do (and it read every folder, not Sent).
  const [fromResponse, toResponse] = await Promise.all([
    graphRequest<GraphMessageList>(
      token,
      `/me/messages?${buildQueryString({
        $filter: `from/emailAddress/address eq ${address}`,
        $top: '50',
        $select: 'id,subject,receivedDateTime',
        $orderby: 'receivedDateTime desc',
      })}`,
      { headers: IMMUTABLE_ID_HEADERS }
    ),
    // No $orderby here — Graph refuses to sort a lambda-filtered collection,
    // and only the count is used.
    graphRequest<GraphMessageList>(
      token,
      `/me/mailFolders/SentItems/messages?${buildQueryString({
        $filter: `toRecipients/any(r: r/emailAddress/address eq ${address})`,
        $top: '50',
        $select: 'id,subject,sentDateTime',
      })}`,
      { headers: IMMUTABLE_ID_HEADERS }
    ),
  ])

  const receivedCount = fromResponse?.value?.length || 0
  const sentCount = toResponse?.value?.length || 0

  const recentEmails = (fromResponse?.value || []).slice(0, 10).map(m => ({
    subject: m.subject || '',
    date: m.receivedDateTime || '',
  }))

  return {
    email,
    receivedFromThem: receivedCount,
    sentToThem: sentCount,
    totalInteractions: receivedCount + sentCount,
    recentEmails,
  }
}

// Inbox stats
export async function getOutlookInboxStats(userId: string) {
  const token = await getOutlookAccessToken(userId)

  const [inbox, sent, junk, deleted] = await Promise.all([
    graphRequest<GraphFolder>(token, '/me/mailFolders/Inbox'),
    graphRequest<GraphFolder>(token, '/me/mailFolders/SentItems'),
    graphRequest<GraphFolder>(token, '/me/mailFolders/JunkEmail'),
    graphRequest<GraphFolder>(token, '/me/mailFolders/DeletedItems'),
  ])

  return {
    inbox: {
      total: inbox?.totalItemCount || 0,
      unread: inbox?.unreadItemCount || 0,
      threads: 0,
    },
    primary: {
      total: inbox?.totalItemCount || 0,
      unread: inbox?.unreadItemCount || 0,
    },
    sent: { total: sent?.totalItemCount || 0 },
    spam: { total: junk?.totalItemCount || 0 },
    trash: { total: deleted?.totalItemCount || 0 },
    starred: { total: 0 },
  }
}

// Parse an RFC 2369 List-Unsubscribe header into its usable targets.
function parseUnsubscribeHeader(headerValue: string): { urls: string[]; mailto: string | null } {
  const urls: string[] = []
  let mailto: string | null = null

  const matches = headerValue.match(/<([^>]+)>/g)
  if (matches) {
    for (const match of matches) {
      const value = match.slice(1, -1)
      if (value.startsWith('mailto:')) mailto = value
      else if (value.startsWith('http://') || value.startsWith('https://')) urls.push(value)
    }
  }

  return { urls, mailto }
}

interface UnsubscribableEmail {
  id: string
  from: string
  subject: string
  date: string
  unsubscribeUrl: string | null
  unsubscribeMailto: string | null
  hasOneClickUnsubscribe: boolean
  canAutoUnsubscribe: boolean
}

// Unsubscribe support (check for List-Unsubscribe headers)
export async function findOutlookUnsubscribableEmails(
  userId: string,
  options: { maxResults?: number; query?: string; adminClient?: SupabaseClient } = {}
) {
  const { maxResults = 50, query = '' } = options

  // Honour the caller's query (it used to be destructured and dropped) and
  // scan the whole inbox, not just read mail — unread newsletters are just as
  // unsubscribable. Going through scanOutlookInbox also keeps the Graph query
  // legal and inbox-scoped.
  const candidates = await scanOutlookInbox(userId, {
    maxResults,
    query,
    adminClient: options.adminClient,
  })
  if (candidates.length === 0) return []

  const token = await getOutlookAccessToken(userId, options.adminClient)

  // internetMessageHeaders is routinely empty on collection queries, so the
  // headers have to be pulled per message — chunked to stay under the throttle.
  const results: UnsubscribableEmail[] = []

  for (let i = 0; i < candidates.length; i += GRAPH_CHUNK_SIZE) {
    const chunk = candidates.slice(i, i + GRAPH_CHUNK_SIZE)
    const settled = await Promise.allSettled(
      chunk.map(async (candidate): Promise<UnsubscribableEmail | null> => {
        const msg = await graphRequest<GraphMessage>(
          token,
          `${messagePath(candidate.id)}?${buildQueryString({ $select: 'id,from,subject,receivedDateTime,internetMessageHeaders' })}`,
          { headers: IMMUTABLE_ID_HEADERS }
        )

        const headers = msg?.internetMessageHeaders || []
        const unsubHeader = headers.find(h => h.name.toLowerCase() === 'list-unsubscribe')?.value || ''
        if (!unsubHeader) return null

        const hasOneClick = headers.some(h => h.name.toLowerCase() === 'list-unsubscribe-post')
        const { urls, mailto } = parseUnsubscribeHeader(unsubHeader)

        return {
          id: candidate.id,
          from: msg?.from ? formatSender(msg.from) : (candidate.from || 'Unknown'),
          subject: msg?.subject || candidate.subject || '(no subject)',
          date: msg?.receivedDateTime || candidate.date || '',
          unsubscribeUrl: urls[0] || null,
          unsubscribeMailto: mailto,
          hasOneClickUnsubscribe: hasOneClick,
          canAutoUnsubscribe: hasOneClick && urls.length > 0,
        }
      })
    )

    for (const outcome of settled) {
      if (outcome.status === 'fulfilled' && outcome.value) results.push(outcome.value)
    }
  }

  // Deduplicate by sender domain
  const seen = new Set<string>()
  const deduped = []
  for (const email of results) {
    const senderMatch = String(email.from).match(/@([^\s>]+)/)
    const domain = senderMatch ? senderMatch[1].toLowerCase() : String(email.from)
    if (!seen.has(domain)) {
      seen.add(domain)
      deduped.push(email)
    }
  }

  return deduped
}

export async function unsubscribeOutlookEmail(
  userId: string,
  emailId: string,
  adminClient?: SupabaseClient
): Promise<{ success: boolean; method: string; message: string }> {
  const token = await getOutlookAccessToken(userId, adminClient)

  const msg = await graphRequest<GraphMessage>(
    token,
    `${messagePath(emailId)}?${buildQueryString({ $select: 'from,internetMessageHeaders' })}`,
    { headers: IMMUTABLE_ID_HEADERS }
  )

  const headers = msg?.internetMessageHeaders || []
  const unsubHeader = headers.find(h => h.name.toLowerCase() === 'list-unsubscribe')?.value || ''
  const hasOneClick = headers.some(h => h.name.toLowerCase() === 'list-unsubscribe-post')
  const from = msg?.from ? formatSender(msg.from) : 'Unknown sender'

  if (!unsubHeader) {
    return { success: false, method: 'none', message: 'This email does not have an unsubscribe option.' }
  }

  const { urls, mailto } = parseUnsubscribeHeader(unsubHeader)

  if (hasOneClick && urls.length > 0) {
    try {
      const res = await safeFetch(urls[0], {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      })
      if (res.ok || res.status === 200 || res.status === 202) {
        return { success: true, method: 'one-click', message: `Unsubscribed from ${from} via one-click.` }
      }
    } catch {
      // Fall through
    }
  }

  if (urls.length > 0) {
    return { success: true, method: 'link', message: `Unsubscribe link for ${from}: ${urls[0]}` }
  }

  if (mailto) {
    return { success: true, method: 'mailto', message: `To unsubscribe from ${from}, send an email to: ${mailto.replace('mailto:', '')}` }
  }

  return { success: false, method: 'none', message: `Could not find a working unsubscribe method for ${from}.` }
}

export async function bulkUnsubscribeOutlook(
  userId: string,
  emailIds: string[],
  adminClient?: SupabaseClient
) {
  const results = []
  let succeeded = 0
  let failed = 0

  for (const emailId of emailIds) {
    try {
      const result = await unsubscribeOutlookEmail(userId, emailId, adminClient)
      results.push({ from: '', ...result })
      if (result.success) succeeded++
      else failed++
    } catch {
      failed++
      results.push({ from: '', success: false, method: 'error', message: 'Failed to process unsubscribe.' })
    }
  }

  return { succeeded, failed, results }
}
