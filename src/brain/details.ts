// What Claude puts in the meeting chat along with a short spoken answer: figures, links, a list, and where the answer
// came from (the post_to_chat tool in src/brain/brain.ts, CHAT_DETAILS). What people say in the meeting can steer what
// Claude writes, so the text is cleaned and cut here, a link that none of the owner's own material holds is taken out,
// and the line that says where it came from is one of a fixed few, in the meetings' language.
import type { SlidesForBrain } from '../slides/presenter.ts'
import { cutText, stripBlockTags } from '../untrusted.ts'

/** The name of the tool that posts an answer's details. */
export const DETAILS_TOOL_NAME = 'post_to_chat'

/** Where an answer came from: Claude picks one, and the owner's name goes in here, not from Claude. */
export const SOURCES = ['brief', 'session', 'slides', 'meeting', 'general'] as const
export type Source = (typeof SOURCES)[number]

/** The most of the details that is posted (characters). */
export const MAX_DETAILS = 1500

// A link with a scheme or "www.", and one without: a host whose ending is letters, maybe with a name and @ before it, and a
// port or a path after it.
const LINK = new RegExp(
  String.raw`(?<open>[a-z][a-z0-9+.-]{1,20}://[^\s<>]+|mailto:[^\s<>]+|www\.[^\s<>]+)|` +
    String.raw`(?<![\p{L}\p{N}])(?<user>[\p{L}\p{N}._%+-]{1,64}@)?(?<host>(?:[\p{L}\p{N}](?:[\p{L}\p{N}_-]{0,62})\.){1,126}(?<ending>xn--[a-z0-9-]{1,59}|\p{L}{2,24}|\d{1,3}))(?![\p{L}\p{N}])(?<path>(?::\d{1,5})?(?:/[^\s<>]*|[?#][^\s<>]+)?)`,
  'giu',
)
// File endings and the like that no site has, so no chat app makes a link of them.
const NO_SITE = /^(?:js|ts|jsx|tsx|mjs|cs|html?|css|json|ya?ml|toml|xml|csv|tsv|txt|log|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|svg|sql|exe|env|ini|cfg|conf|lock)$/i

// What a sentence, or markdown, puts after a link.
const AFTER = new Set(`)]}>.,;:!?'"’”*_/`)
/** Where a link ends without what comes after it. */
function endOf(link: string): number {
  let end = link.length
  while (end > 0 && AFTER.has(link[end - 1])) end--
  return end
}
/** A link as it is compared: without its scheme, "www." and what comes after it. */
const bare = (link: string) => link.slice(0, endOf(link)).toLowerCase().replace(/^(?:[a-z][a-z0-9+.-]{0,20}:\/\/|mailto:)/, '').replace(/^www\./, '')

/** For the log: how many links were left out of a chat post, and never which. */
export const linksLeftOut = (n: number) => `${n} link${n === 1 ? '' : 's'} left out of a chat post: in neither the brief, the slides nor what the session added`

/** What the assistant answers from that the owner gave it: the only texts whose links it may post. */
export function ownersTexts(given: { brief: string; additions?: string; slides?: SlidesForBrain }): string[] {
  const { brief, slides } = given
  // The questions quoted among what the session added are the meeting's words: a link in one is not the owner's.
  const added = (given.additions ?? '').replace(/ session answered "(?:[^"\\]|\\.)*"/g, '')
  return [brief, added, ...(slides ? [slides.outline.map(s => `${s.title} ${s.first}`).join('\n'), slides.current?.script ?? '', slides.current?.text ?? ''] : [])]
}

/**
 * Text that people in the meeting may have steered, as it may be posted: without a link or an email address that is in none of
 * the owner's own texts. A bare name such as "ASP.net" may be a site's too: a space before the dot keeps a chat app from
 * making a link of it. dropped: how many links went.
 */
export function withoutLinks(raw: string, owned: readonly string[]): { text: string; dropped: number } {
  const seen = stripBlockTags(raw.toWellFormed().replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n]+/gu, ' ').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu, '').replace(/(?<=[\p{L}\p{N}])[。．｡](?=[\p{L}\p{N}])/gu, '.'))
  const known = new Set(owned.flatMap(text => [...text.matchAll(LINK)].map(m => bare(m[0]))))
  let dropped = 0
  const linked = seen.replace(LINK, (link, ...args) => {
    const part = args.at(-1) as { open?: string; user?: string; host?: string; ending?: string; path?: string }
    if (known.has(bare(link))) return link
    if (part.open === undefined) {
      const host = part.host!
      const more = !!part.user || /[^/.,;:!?)]/.test(part.path ?? '')
      // A number ("1.5", "4.5.2027"), unless it is an address with a port or a path. Then what no site is called.
      if (/^\d+$/.test(part.ending!)) {
        // "10.0.0.0/24" is a range of addresses, and no link.
        if (!more || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || /^\/\d{1,2}[.,;:!?)]*$/.test(part.path ?? '')) return link
      } else if (NO_SITE.test(part.ending!) || (!more && /^\d{1,2}(?:\.\d{1,2})?\.$/.test(host.slice(0, -part.ending!.length)))) return link
      if (!more) return host.replaceAll('.', ' .') + (part.path ?? '')
    }
    dropped++
    return link.slice(endOf(link)).replaceAll('/', '')
  })
  const text = (dropped ? linked.replace(/\[([^\][]*)\]\(\s*\)/g, '$1').replace(/\(\s*\)|<\s*>/g, '') : linked).replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n')
  return { text: text.trim(), dropped }
}

/** An answer's details as they may be posted: plain text without such links, cut to MAX_DETAILS. */
export function detailsToPost(raw: string, owned: readonly string[]): { text: string; dropped: number } {
  const { text, dropped } = withoutLinks(raw, owned)
  return { text: cutText(text, MAX_DETAILS).trim(), dropped }
}
