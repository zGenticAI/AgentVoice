// The expressions the assistant's voice can act out, with Eleven v4 (VOICE_MODEL=v4-turbo): a chuckle, or a surprised tone.
// Claude writes one in square brackets at the start of a sentence. It is taken off the words here, as one of this list or
// nothing, and goes to the voice beside them: so it is never in the transcript, the chat or the minutes, and nothing said
// in a meeting can give the voice any other direction. The tags are from ElevenLabs' lists for v4:
// https://elevenlabs.io/docs/overview/capabilities/text-to-speech/best-practices#audio-tags (read 2026-12-24)
import { config } from '../config.ts'

const LAUGHS = ['chuckles', 'laughs'] as const
const TONES = ['surprised', 'curious', 'thoughtful', 'excited', 'sympathetic', 'reassuring'] as const
export type Expression = (typeof LAUGHS)[number] | (typeof TONES)[number]
export const EXPRESSIONS: readonly Expression[] = [...LAUGHS, ...TONES]

/** After one laugh in an answer, how long before the next (ms). */
export const LAUGH_GAP_MS = 60_000
export const isLaugh = (e: Expression): boolean => (LAUGHS as readonly string[]).includes(e)

// Not "[curious](https://...)", which is a link.
const KNOWN = new RegExp(`\\[\\s*(${EXPRESSIONS.join('|')})\\s*\\](?!\\()`, 'giu')
// One Claude made up all the same ("[warmly]", "[softly, amused]"), which would be read out: only as a sentence opens, and
// only words that say how something is said. "[tentative] 4 May" and "[draft] stays in the title" keep theirs.
const HOW =
  '(?:warm|soft|gentl|quiet|cheerful|happi|playful|dr[iy]|calm|amused|wr[iy]|curious|thoughtful|excited|sympathetic(?:al)?|reassuring|surprised)ly|happy|playful|amused|' +
  '(?:half[- ])?(?:laughing|chuckling|smiling|whispering|sighing)|laughs? softly|smiles|whispers?|sighs?|exhales|inhales|(?:short |long )?pauses?|deadpan|' + EXPRESSIONS.join('|')
const MADE_UP = new RegExp(`^\\s*\\[\\s*(?:${HOW})(?:\\s*,\\s*(?:${HOW}))*\\s*\\](?!\\()`, 'iu')

/** The line without the expressions of the list, wherever they stand, where the voice has any: with Flash, words in brackets are words. */
export const withoutExpressions = (line: string): string => (config.voiceExpressions ? line.replace(KNOWN, '  ') : line)

/** What Claude wrote, as its words and the expression it opens with, if that is one of the list. */
export function expressed(written: string): { text: string; tone?: Expression } {
  const opening = /^\s*\[\s*([a-z]+)\s*\](?!\()/iu.exec(written)?.[1]?.toLowerCase()
  const tone = EXPRESSIONS.find(e => e === opening)
  const text = written
    .replace(KNOWN, '  ')
    .replace(MADE_UP, '')
    .replace(/(?<![ \t])[ \t]{2,}(?=[.,;:!?](?:\s|$))/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
  return { text, ...(tone ? { tone } : {}) }
}

// What Claude now and then writes to itself when it has put an expression in the wrong place, heard in a meeting: "Wait,
// expression must be at start of sentence. Let me rewrite." Nothing a colleague says aloud reads like either.
const ABOUT_TAGS = /\b(?:expression|tag|bracket|cue)s?\b.*\b(?:start|beginning|front) of (?:(?:the|a|each|every|its) )?(?:sentence|line|answer|reply)\b/iu
const REDOES = /^(?:(?:wait|oops|hmm|no|actually|ok(?:ay)?|sorry|right|so)[\s,.:;!\u2013\u2014-]+)*(?:let me|i(?:'|\u2019)ll|i (?:will|should|need to|have to)) (?:rewrite|redo|reformat|restart)(?: (?:that|this|it|the (?:sentence|line|answer|reply)))?(?: (?:properly|correctly|again))?[\s.:!\u2013\u2014\u2026-]*$/iu

/** Whether Claude wrote this to itself, about how it writes, and not for anyone to hear. */
export const noteToSelf = (sentence: string): boolean => ABOUT_TAGS.test(sentence) || REDOES.test(sentence.trim())

const listed = (all: readonly Expression[]) => all.map(e => `[${e}]`).join(', ')

/** The rule for Claude's answers. humour: it may take a joke, so it may laugh. */
export function expressionRule(humour: boolean): string {
  return (
    `- Your voice can act out a few expressions: ${listed(humour ? EXPRESSIONS : TONES)}. To use one, put it at the very start of a sentence, in English and exactly as written here. It is acted, not read out, and nobody sees it. In any other place it does nothing, which does no harm: go on as if it weren't there. ` +
    'Most answers need none: use one only where a colleague\'s voice would plainly change, and never more than one in an answer. Never show surprise or excitement at news you already had, or about anything the meeting is worried about. ' +
    (humour ? 'Laugh only with someone who is plainly joking, or at a joke of your own that you were asked for, never at a person, a mistake or an idea. ' : '') +
    'In serious talk, use none but [sympathetic] or [reassuring], and those only when the news is someone\'s own. Never reassure anyone of something you don\'t know. No other words in square brackets.\n'
  )
}

/** The rule for a light line back (lightReplyPrompt). */
export const LIGHT_EXPRESSION_RULE = '- Your voice can chuckle: you may start the line with [chuckles], exactly so, when a colleague would. Often the dry line alone is funnier.\n'
