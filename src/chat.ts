// Questions typed in the meeting chat (CHAT_QUESTIONS): what a message says once the platform's formatting is off it, and
// whether it is for the assistant. The rules for what is said aloud (src/brain/attention.ts) read what is typed too,
// and "@<name>" counts as calling it. Pure: the session (src/pipeline/session.ts) does the answering, and keeps nothing
// of a message that isn't for the assistant.
import { attention } from './brain/attention.ts'
import { joinChatMessage } from './consent.ts'
import { defaultBotName, fold, identity } from './identity.ts'
import type { RecallChatMessage } from './speakers/events.ts'
import { botMatch } from './speakers/probe.ts'
import { stripBlockTags } from './untrusted.ts'

/** The longest message read (characters): the rest is cut. */
export const MAX_CHAT_CHARS = 2000
/** After a label in the transcript: this line was typed in the meeting chat. */
export const IN_CHAT = '(in chat)'

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'", '#160': ' ', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' }

/**
 * The words of a message, on one line. Teams sends a formatted one as HTML: its tags go, and so does what it quotes,
 * which someone else wrote. The tags of the blocks it will go into in Claude's prompts are stripped, as from any text
 * from outside.
 */
export function chatText(raw: string): string {
  const trimmed = raw.trim()
  const text = trimmed.startsWith('<') && trimmed.endsWith('>') ? withoutHtml(trimmed) : trimmed
  return stripBlockTags(text).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, MAX_CHAT_CHARS)
}

function withoutHtml(html: string): string {
  let out = ''
  let quoted = 0
  for (let i = 0; i < html.length; ) {
    const open = html.indexOf('<', i)
    const end = open < 0 ? html.length : open
    if (!quoted) out += html.slice(i, end)
    if (open < 0) break
    const close = html.indexOf('>', open)
    if (close < 0) break
    const tag = html.slice(open + 1, close).trim().toLowerCase()
    if (/^blockquote\b/.test(tag)) quoted++
    else if (/^\/\s*blockquote\b/.test(tag)) quoted = Math.max(0, quoted - 1)
    // A line or a paragraph ends the word before it. A mention or bold text doesn't.
    if (/^\/?\s*(?:p|div|br|li|ul|ol|blockquote)\b/.test(tag)) out += ' '
    i = close + 1
  }
  return out.replace(/&(#?\w{1,8});/g, (whole, name: string) => ENTITIES[name.toLowerCase()] ?? whole)
}

// How the notice starts, in the meetings' language: "Alex (Sam's AI assistant) has joined".
const NOTICE_START = joinChatMessage().slice(0, defaultBotName(identity.name, identity.owner).length + 8)

/** Whether it is the assistant's own, sent back to it: its participant's, or the notice it posts on joining. */
export function ownMessage(m: Pick<RecallChatMessage, 'name'>, text: string): boolean {
  return botMatch(m.name, identity.botName) !== 'none' || text.startsWith(NOTICE_START)
}

/**
 * Whether a message asks the assistant something: as it would said aloud ("Alex, what's the budget?"), or, since "@"
 * says who it is for, anything of two words or more after "@Alex" or its full name in the participant list.
 */
export function typedToAgent(text: string): boolean {
  if (attention(text) === 'asked') return true
  const called = [`@${identity.botName}`, identity.botName, `@${identity.name}`].map(fold)
  const said = fold(text)
  const name = called.find(c => said.startsWith(c) && !/^[\p{L}\p{N}]/u.test(said.slice(c.length)))
  return name !== undefined && (said.slice(name.length).match(/[\p{L}\p{N}]+/gu)?.length ?? 0) >= 2
}
