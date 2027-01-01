// What the Teams bot asks of the owner's Azure Communication Services resource (ACS_CONNECTION_STRING): a guest identity
// for each meeting, with a token to call and chat as it, its messages in the meeting chat and those of others, and that
// identity's deletion.
// The resource's key stays in this process: it signs these requests, and Chrome is only given the guest's own token.
// Docs: https://learn.microsoft.com/rest/api/communication/authentication (the signature),
// https://learn.microsoft.com/rest/api/communication/identity, https://learn.microsoft.com/rest/api/communication/chat
import { createHash, createHmac } from 'node:crypto'

const IDENTITY_VERSION = '2026-09-23'
const CHAT_VERSION = '2025-03-15'
const CALL_MS = 15_000
// The longest a token can last. A meeting is left before then (MAX_MEETING_MINUTES is at most a day).
const TOKEN_MINUTES = 1440

export interface Resource {
  endpoint: string
  key: string
}

/** The resource a connection string names, or null when it isn't one, or is the docs' example with its dots left in. */
export function readConnection(text: string): Resource | null {
  const parts = new Map(text.trim().split(';').map(part => [part.slice(0, part.indexOf('=')).trim().toLowerCase(), part.slice(part.indexOf('=') + 1).trim()]))
  const url = URL.parse(parts.get('endpoint') ?? '')
  const key = parts.get('accesskey') ?? ''
  return url?.protocol === 'https:' && !url.hostname.includes('..') && /\w/.test(key) ? { endpoint: url.origin, key } : null
}

/** Azure answered, but not with success. Never what it wrote, which can quote the request. */
export class AzureError extends Error {
  constructor(
    readonly status: number,
    what: string,
  ) {
    super(`Azure would not ${what} (${status})`)
    this.name = 'AzureError'
  }
}

async function call(what: string, url: string, init: RequestInit, get: typeof fetch): Promise<Record<string, unknown>> {
  let res: Response
  try {
    res = await get(url, { ...init, signal: AbortSignal.timeout(CALL_MS) })
  } catch {
    throw new Error(`Azure could not be reached to ${what}`)
  }
  const text = await res.text().catch(() => '')
  if (!res.ok) throw new AzureError(res.status, what)
  try {
    return (JSON.parse(text || '{}') ?? {}) as Record<string, unknown>
  } catch {
    return {}
  }
}

/** The headers that show a request comes from whoever holds the resource's key. */
export function signed(method: string, url: URL, body: string, key: string, now = new Date()): Record<string, string> {
  const date = now.toUTCString()
  const hash = createHash('sha256').update(body).digest('base64')
  const text = `${method}\n${url.pathname}${url.search}\n${date};${url.host};${hash}`
  const signature = createHmac('sha256', Buffer.from(key, 'base64')).update(text).digest('base64')
  return { 'x-ms-date': date, 'x-ms-content-sha256': hash, authorization: `HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=${signature}` }
}

export interface Guest {
  id: string
  token: string
}

/** A new guest identity, with a token to call and chat as it. */
export async function createGuest(at: Resource, get: typeof fetch = fetch): Promise<Guest> {
  const url = new URL(`/identities?api-version=${IDENTITY_VERSION}`, at.endpoint)
  const make = (scopes: string[]) => {
    const body = JSON.stringify({ createTokenWithScopes: scopes, expiresInMinutes: TOKEN_MINUTES })
    return call('make a guest for the meeting', url.href, { method: 'POST', headers: { 'content-type': 'application/json', ...signed('POST', url, body, at.key) }, body }, get)
  }
  // Microsoft is retiring the chat, and may not give it to every resource: the call works without it.
  const made = await make(['voip', 'chat']).catch(async err => {
    if (!(err instanceof AzureError) || ![400, 403].includes(err.status)) throw err
    const guest = await make(['voip'])
    console.warn(`[teams] Azure gave the bot no use of the meeting chat (${err.status}), so its notice can't be posted there`)
    return guest
  })
  const { identity, accessToken } = made as { identity?: { id?: string }; accessToken?: { token?: string } }
  if (!identity?.id || !accessToken?.token) throw new Error('Azure made no guest for the meeting')
  return { id: identity.id, token: accessToken.token }
}

/** Deletes a guest identity, and with it its token. */
export async function deleteGuest(at: Resource, id: string, get: typeof fetch = fetch): Promise<void> {
  const url = new URL(`/identities/${encodeURIComponent(id)}?api-version=${IDENTITY_VERSION}`, at.endpoint)
  await call('delete the guest', url.href, { method: 'DELETE', headers: signed('DELETE', url, '', at.key) }, get)
}

/** Posts a message in the meeting's chat, as the guest. */
export async function postMessage(at: Resource, guest: Guest, chat: string, name: string, message: string, get: typeof fetch = fetch): Promise<void> {
  await call(
    'post a chat message',
    `${at.endpoint}/chat/threads/${encodeURIComponent(chat)}/messages?api-version=${CHAT_VERSION}`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${guest.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ content: message, senderDisplayName: name, type: 'text' }),
    },
    get,
  )
}

/** A message of someone's in the meeting chat. */
export interface ChatMessage {
  id: string
  /** Who wrote it, by the id the call has them under too, and the name the chat shows. */
  from: string
  name: string
  /** As Teams has it: html for most. */
  content: string
  html: boolean
}

// The newest ones: more than people write between two looks.
const CHAT_PAGE = 50

/** The newest messages in the meeting's chat, the newest first: only those that people wrote, and that are still there. */
export async function listMessages(at: Resource, guest: Guest, chat: string, get: typeof fetch = fetch): Promise<ChatMessage[]> {
  const { value } = await call(
    'read the meeting chat',
    `${at.endpoint}/chat/threads/${encodeURIComponent(chat)}/messages?maxPageSize=${CHAT_PAGE}&api-version=${CHAT_VERSION}`,
    { headers: { authorization: `Bearer ${guest.token}` } },
    get,
  )
  const text = (v: unknown) => (typeof v === 'string' ? v : '')
  return (Array.isArray(value) ? value : []).flatMap(m => {
    const type = text(m?.type).toLowerCase()
    if (!text(m?.id) || !['text', 'html'].includes(type) || m.deletedOn) return []
    const who = m.senderCommunicationIdentifier ?? {}
    return [{ id: m.id, from: text(who.rawId) || text(who.communicationUser?.id), name: text(m.senderDisplayName), content: text(m.content?.message), html: type === 'html' }]
  })
}
