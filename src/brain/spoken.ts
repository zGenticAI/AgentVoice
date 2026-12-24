// What Claude, or the owner's session, wrote for the assistant to say, as it can be said: the voice reads out whatever it
// is sent, stars and links included. Asked not to, Claude still writes some now and then, so each line is tidied here
// before it goes to ElevenLabs and into the transcript. Only marks go: no word is changed, and nothing is asked of anyone.
import { withoutExpressions } from './expressions.ts'

// "*laughs*", "(chuckles)", "[sigh]": a stage direction, which would be read out as a word.
// The voice's expressions go too ("[surprised]"): only those in Claude's own answers are acted out, and they are taken off before this.
const DIRECTION =
  /(?:\*{1,2}|_{1,2}|\(|\[|<)\s*(?:laugh(?:s|ing|ter)?|chuckl(?:es|ing)|giggl(?:es|ing)|sighs?|sighing|smil(?:es|ing)|grins?|winks?|clears throat|risas?|se ríe|rires?|lacht|lachen|risos?|ridacchia)\s*(?:\*{1,2}|_{1,2}|\)|\]|>)/giu
const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}]+/gu
// A tag, such as ElevenLabs' own <break/>: what is said in a meeting can steer what Claude writes, and never the voice.
// Only the names such tags have: "Vec<String>" and "x<y and z>3" are what someone said.
const TAG = /<\/?(?:break|speak|prosody|phoneme|emphasis|say-as|voice|audio|sub|lang|mark|strong|em|br|span|div|code|(?<=\/|(?<![\p{L}\p{N}])<)[abipsu])(?=[\s/>])[^<>]{0,200}>/giu
const MARKDOWN_LINK = /\[([^\][\n]{1,300})\]\([^()\s]{1,2000}\)/gu
const ADDRESS = /\b(?:https?:\/\/|www\.)(?:www\.)?([\p{L}\p{N}.-]+)(?::\d+)?(?:[/?#][^\s]*)?/giu

/** The line as it is said: without markdown, emoji, tags or stage directions, and a web address by its site alone. '' when nothing is left to say. */
export function spoken(line: string): string {
  const text = withoutExpressions(line)
    .replace(DIRECTION, '  ')
    .replace(MARKDOWN_LINK, '$1')
    // What ends the sentence stays with it.
    .replace(ADDRESS, (all, site: string) => site.replace(/[.-]+$/, '') + (/[.,;:!?)]+$/.exec(all)?.[0] ?? ''))
    .replace(TAG, '  ')
    .replace(EMOJI, '  ')
    .replace(/^[ \t]*(?:#{1,6}|[-*•]|>(?![ \t]*\d)|\d{1,2}\))[ \t]+/gmu, '')
    .replace(/`+/g, '')
    // "**Budget**", or one half of it, when the sentence ends inside. Not "2**10".
    .replace(/(?<![\p{L}\p{N}])\*\*|\*\*(?![\p{L}\p{N}])|~~|(?<![\p{L}\p{N}])__|__(?![\p{L}\p{N}])/gu, '')
    .replace(/(?<![\p{L}\p{N}*])([*_])(?=\S)([^*_\n]+)(?<=\S)\1(?![\p{L}\p{N}*])/gu, '$2')
    .replace(/\s*(?:→|=>|->)\s*/gu, ', ')
    // Where something went before a mark, its space goes too; the one French puts before "!" stays.
    .replace(/(?<!\s)\s{2,}(?=[.,;:!?](?:\s|$))/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return /[\p{L}\p{N}]/u.test(text) ? text : ''
}
