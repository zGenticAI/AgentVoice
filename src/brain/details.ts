// What Claude puts in the meeting chat along with a short spoken answer: figures, links, a list, and where the answer
// came from (the post_to_chat tool in src/brain/brain.ts, CHAT_DETAILS). What people say in the meeting can steer what
// Claude writes, so the text is cleaned and cut here, a link that none of the owner's own material holds is taken out,
// and the line that says where it came from is one of a fixed few, in the meetings' language.
import { cutText, stripBlockTags } from '../untrusted.ts'

/** The name of the tool that posts an answer's details. */
export const DETAILS_TOOL_NAME = 'post_to_chat'

/** Where an answer came from: Claude picks one, and the owner's name goes in here, not from Claude. */
export const SOURCES = ['brief', 'session', 'slides', 'meeting', 'general'] as const
export type Source = (typeof SOURCES)[number]

/** The most of the details that is posted (characters). */
export const MAX_DETAILS = 1500

// With a scheme, "www.", or a path after the domain; and a bare domain with one of the endings chat apps make a link of.
const ENDINGS = 'com|net|org|io|co|ai|app|dev|xyz|info|link|me|ly|gg|site|online|shop|store|biz|us|uk|de|fr|es|it|pt|br|eu|nl|ch|at|be|ru|cn|in|jp|click|top|zip|page|cloud|tech|live|to|tv|cc|gov|edu'
const HOST = String.raw`(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62})\.){1,8}`
const LINK = new RegExp(
  String.raw`\b[a-z][a-z0-9+.-]{1,20}://[^\s<>]+|\bmailto:[^\s<>]+|\bwww\.[^\s<>]+|(?<![\p{L}\p{N}@.])${HOST}(?:\p{L}{2,24}(?::\d{1,5})?/[^\s<>]*|(?:${ENDINGS})(?![\p{L}\p{N}-]))`,
  'giu',
)

// What a sentence, or markdown, puts after a link.
const AFTER = /[)\]}>.,;:!?'"’”*_/]+$/
/** A link as it is compared: without its scheme, "www." and what comes after it. */
const bare = (link: string) => link.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:(?:\/\/)?/, '').replace(/^www\./, '').replace(AFTER, '')

/**
 * The details as they may be posted: plain text, cut to MAX_DETAILS, without a link that is in none of the owner's own
 * texts (the brief, what the session added, the slides). dropped: how many links went.
 */
export function detailsToPost(raw: string, owned: readonly string[]): { text: string; dropped: number } {
  const seen = stripBlockTags(raw.toWellFormed().replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n]+/gu, ' ').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu, ''))
  const known = new Set(owned.flatMap(text => [...text.matchAll(LINK)].map(m => bare(m[0]))))
  let dropped = 0
  const linked = seen.replace(LINK, link => {
    if (known.has(bare(link))) return link
    dropped++
    return (AFTER.exec(link)?.[0] ?? '').replace(/\//g, '')
  })
  const text = (dropped ? linked.replace(/\[([^\][]*)\]\(\s*\)/g, '$1').replace(/\(\s*\)|<\s*>/g, '') : linked).replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n')
  return { text: cutText(text.trim(), MAX_DETAILS).trim(), dropped }
}
