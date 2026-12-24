// Speaker names: with SPEAKER_NAMES on for a meeting's platform, the transcript says who seems to have said each line,
// from Recall's participant events: the name the meeting showed for whoever was speaking then (src/speakers/attribute.ts).
// A wrong name in the minutes is worse than none, so a line gets one only when somebody clearly spoke most of it, and is
// "Speaker" otherwise: when two people talked at once, when it lasted less than a second, or when no event came.
// Names are kept in memory only, for as long as the meeting lasts, and go to the transcript and, with what was said, to
// Claude: nothing here is logged. "Please leave", or a removal, drops them at once. Anyone can show any name, so a label is never proof
// of who someone is, and one that reads as the assistant's own, or as a phone caller's, is marked.
import { PARTICIPANT_LABEL, SLIDES_LABEL, identity } from '../identity.ts'
import type { Platform } from '../recall.ts'
import { type AttributeOptions, type Interval, attribute } from './attribute.ts'
import { asRead, cutText } from '../untrusted.ts'
import type { RecallParticipantEvent } from './events.ts'
import { MAX_PARTICIPANTS, ZOOM_MERGE_MS, nameShape } from './probe.ts'

/** Where a line's words came in: when the audio of its first and last word arrived here (epoch ms). */
export interface Span {
  start: number
  end: number
}

/**
 * How a line is matched, on the clock of when things arrive here. Cautious guesses, the same on each platform, until
 * test meetings with the speaker probe say better (docs/speaker-probe.md, "Reading the report").
 */
export const NAMING: Pick<AttributeOptions, 'startTol' | 'endTol' | 'minShare' | 'ratio'> = { startTol: 400, endTol: 300, minShare: 0.4, ratio: 2 }
/** A line shorter than this, first word to last, gets no name (ms): the events aren't exact enough to tell. */
export const MIN_NAMED_MS = 1000
/** The longest name in the transcript (code points). */
export const MAX_LABEL = 40
// How long a stretch of speaking is kept after it ended (ms): longer than a line lasts, with the wait to settle it.
const KEEP_MS = 10 * 60_000
// The assistant's own participant is there as its events begin: whoever first shows its name later than this is not it.
const BOT_SEEN_MS = 60_000
// How late Recall can say that the assistant began to speak, after its audio went out (ms): a guess, like NAMING.
const VOICE_LATE_MS = 4000
const PHONE_CALLER = 'Phone caller'

interface Person {
  /** The name the meeting shows, made safe for the transcript, or null while it has none that says who they are. */
  label: string | null
  /** It shows the assistant's name in the participant list: never named. */
  asBot: boolean
  /** That was the first name it showed, as the events began: it can be the assistant's own participant. */
  bot: boolean
  /** How often it began to speak while the assistant's voice played, and how often at another time. */
  withVoice: number
  without: number
  /** Whether it has shown a name yet. */
  seen: boolean
  present: boolean
  spoke: Interval[]
}

/**
 * A name as people read it, for comparing two only: its letters and digits, in lower case, without accents and
 * characters nobody sees, and with those that look alike in ordinary fonts as one (a Cyrillic "а" as "a", "I" as "l").
 */
const letters = (s: string) => words(s).join('')
const words = (s: string) => {
  let base = ''
  let read = ''
  for (const c of s.normalize('NFKD')) {
    if (!/\p{M}/u.test(c)) read += asRead((base = c))
    else if (!ACCENTED.test(base) && OWN_MARK.test(c)) read += c
  }
  return read.normalize('NFC').toLowerCase().replace(/[i1]/g, 'l').replace(/0/g, 'o').split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean)
}
// Accents are left out only over the letters that have them. In other scripts a mark is part of the word, as a vowel or a
// voicing sign (राम and रमा, たかた and たかだ are different names), unless it goes with any script, or shows nothing.
const ACCENTED = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/u
const OWN_MARK = /(?!\p{Default_Ignorable_Code_Point})(?:[\u3099\u309A]|\P{Script=Inherited})/u

/** What the service itself puts in brackets after a label: that it was typed, a participant's, or the second of two. */
const OWN_ENDS = ['in chat', 'participant'].map(letters)
const LAST_BRACKETS = /\s*\p{Ps}([^\p{Ps}\p{Pe}]*)[^\p{L}\p{N}]*$/u
function withoutOwnEnds(label: string): string {
  for (;;) {
    const m = LAST_BRACKETS.exec(label)
    if (!m || !(OWN_ENDS.includes(letters(m[1])) || /^[\p{N}\s]*$/u.test(m[1]))) return label
    label = label.slice(0, m.index)
  }
}

/** The words after the assistant's name that would still say it is the assistant ("Alex AI", "Alex - assistant"). */
const SAYS_ASSISTANT = new Set(['ai', 'assistant', 'agent', 'bot', 'notes', 'notetaker'].map(letters))

/** Whether a label reads as one of the service's own: the assistant's, "Speaker", the slides' or a phone caller's. */
function readsAsOwn(label: string, own: readonly string[]): boolean {
  const read = letters(label)
  // Nor with "(in chat)" after it, which marks what was typed (src/chat.ts).
  if ([...own, PARTICIPANT_LABEL, SLIDES_LABEL].some(l => read === letters(l) || read === letters(`${l} in chat`))) return true
  if (read.startsWith(letters(PHONE_CALLER))) return true
  const [first = '', ...rest] = words(label)
  return own.some(l => {
    const name = letters(l)
    if (first !== name) return name !== '' && first.startsWith(name) && SAYS_ASSISTANT.has(first.slice(name.length))
    return rest.some(w => SAYS_ASSISTANT.has(w)) || /^\P{Ps}*\p{Ps}/u.test(label)
  })
}

/**
 * A display name as the transcript can hold it: one line, without the characters the transcript and Claude's prompts
 * use for their own structure, nor an ending the service gives labels itself ("(in chat)", "(2)"). One that reads as the
 * assistant's own label, the slides', "Speaker" or a phone caller's is marked as a participant's. '' when nothing is left.
 */
export function speakerLabel(name: string, own: readonly string[] = [identity.name, identity.botName]): string {
  const plain = [...cutText(name, 1000).toWellFormed().normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\p{Default_Ignorable_Code_Point}/gu, '')]
    .map(c => (/[<>[\]{}|\\`":]/.test(asRead(c)) ? ' ' : c))
  const clean = withoutOwnEnds([...plain.join('').replace(/\s+/g, ' ').trim()].slice(0, MAX_LABEL).join('')).trim()
  if (!/[\p{L}\p{N}]/u.test(clean)) return ''
  return readsAsOwn(clean, own) ? `${clean} (participant)` : clean
}

/** Whether a display name is this one, or has more words after it ("Alex (AI) (Unverified)"). Not "Alexandra" for "Alex". */
function startsWithName(shown: string, name: string): boolean {
  const all = letters(name)
  let start = ''
  return all !== '' && words(cutText(shown, 1000)).some(w => (start += w) === all)
}

/** What a meeting's events connection feeds (src/speakers/connection.ts), and its session asks. */
export class SpeakerNames {
  private readonly people = new Map<number, Person>()
  private readonly botName: string
  private readonly mergeGapMs: number
  private readonly onDiscard: () => void
  private voice: { from: number; until: number }[] = []
  private callers = 0
  /** When the first event came. */
  private began: number | null = null
  private stopped = false
  private discarded = false

  constructor(o: { platform: Platform; botName?: string; onDiscard?: () => void }) {
    this.botName = o.botName ?? identity.botName
    this.mergeGapMs = o.platform === 'zoom' ? ZOOM_MERGE_MS : 0
    this.onDiscard = o.onDiscard ?? (() => {})
  }

  /** Whether events are taken: not once the meeting is over, nor once it was asked to leave. */
  get accepting(): boolean {
    return !this.stopped && !this.discarded
  }

  // --- The connection ---

  /** A new connection: whoever was speaking may have stopped unheard meanwhile, so nobody counts as speaking still. */
  connected(): void {
    this.endAll(Date.now())
  }

  closed(): void {
    this.endAll(Date.now())
  }

  dropped(): void {}
  pingTimeout(): void {}

  /** One of Recall's events, received at rx (epoch ms). */
  event(ev: RecallParticipantEvent, rx: number): void {
    if (!this.accepting) return
    this.began ??= rx
    let person = this.people.get(ev.pid)
    if (!person) {
      if (this.people.size >= MAX_PARTICIPANTS) return
      person = { label: null, asBot: false, bot: false, withVoice: 0, without: 0, seen: false, present: false, spoke: [] }
      this.people.set(ev.pid, person)
    }
    // An event without a name says nothing new about it, but a phone caller may have none.
    if (ev.name !== null || (ev.platform === 'dial_in' && person.label === null)) this.name(person, ev, rx)
    person.present = ev.kind !== 'leave'
    const last = person.spoke.at(-1)
    const open = last?.end === null ? last : null
    if (ev.kind === 'speech_on' && !open) {
      while (person.spoke.length && person.spoke[0].end! < rx - KEEP_MS) person.spoke.shift()
      person.spoke.push({ pid: ev.pid, start: rx, end: null })
      if (this.voice.some(v => rx >= v.from && rx <= v.until + VOICE_LATE_MS)) person.withVoice++
      else person.without++
    } else if ((ev.kind === 'speech_off' || ev.kind === 'leave') && open) {
      open.end = rx
    }
  }

  /** The assistant's voice plays in the meeting from `from` until `until` (epoch ms): with more audio, until later. */
  agentAudio(from: number, until: number): void {
    const last = this.voice.at(-1)
    if (last && from <= last.until) last.until = Math.max(last.until, until)
    else this.voice = [...this.voice.filter(v => v.until > from - BOT_SEEN_MS), { from, until }]
  }

  /** The assistant's voice stopped at `at`: the page was paused or cleared. */
  agentStopped(at: number): void {
    const last = this.voice.at(-1)
    if (last && last.until > at) last.until = Math.max(last.from, at)
  }

  stopEvents(): void {
    this.stopped = true
  }

  // --- The session (src/pipeline/session.ts) ---

  /** The name for what was said in this span, by the events so far, or null when it isn't clear. */
  nameAt(span: Span, now = Date.now()): string | null {
    const pid = this.whoAt(span, now)
    return pid === null ? null : this.nameOf(pid)
  }

  /**
   * Which participant said what was said in this span, by the events so far, or null when it isn't clear: to tell whether
   * two lines are one person's. Someone without a name is one too, but not one who shows the assistant's: that may be the
   * assistant's own participant.
   */
  whoAt(span: Span, now = Date.now()): number | null {
    if (this.discarded || !(span.end - span.start >= MIN_NAMED_MS)) return null
    const people = [...this.people]
    const found = attribute(people.flatMap(([, p]) => p.spoke), span, {
      ...NAMING,
      now,
      mergeGapMs: this.mergeGapMs,
      exclude: this.ownParticipant(),
    })
    return found && !this.people.get(found.pid)!.asBot ? found.pid : null
  }

  /**
   * The assistant's own participant, whose speaking says nothing about who said a line: the one that has shown its name
   * since the events began, and speaks when the assistant's voice plays. Anyone can show that name, so with two of them,
   * or one that speaks at other times, it isn't known to be the assistant, and they count as speakers without a name: a
   * line they may have said is nobody else's.
   */
  private ownParticipant(): Set<number> {
    const own = [...this.people].filter(([, p]) => p.asBot && p.bot && p.present)
    return new Set(own.length === 1 && own[0][1].withVoice > 4 * own[0][1].without ? [own[0][0]] : [])
  }

  /** What a participant is called, or null: also one who typed in the meeting chat. */
  nameOf(pid: number): string | null {
    return this.people.get(pid)?.label ?? null
  }

  /** "Please leave", or a removal: every name goes, and Recall's connection is closed (onDiscard). */
  discard(): void {
    if (this.discarded) return
    this.discarded = true
    this.people.clear()
    this.onDiscard()
  }

  private endAll(at: number): void {
    for (const { spoke } of this.people.values()) {
      const last = spoke.at(-1)
      if (last?.end === null) last.end = Math.max(last.start, at)
    }
  }

  /**
   * What someone is called from now on. A phone caller is "Phone caller 1" and so on, never the number, and a
   * placeholder ("Guest") is no name. Two people in the meeting under one name are told apart by a number.
   */
  private name(person: Person, ev: RecallParticipantEvent, rx: number): void {
    person.asBot = startsWithName(ev.name ?? '', this.botName)
    if (ev.name !== null && !person.seen) {
      person.seen = true
      person.bot = person.asBot && rx - this.began! <= BOT_SEEN_MS
    }
    if (person.asBot) {
      person.label = null
      return
    }
    const shape = nameShape(ev.name)
    const unnamed = shape === 'null' || shape === 'empty' || shape === 'placeholder'
    if (shape === 'phone_like' || shape === 'phone_masked' || (unnamed && ev.platform === 'dial_in')) {
      const theirs = person.label?.startsWith(`${PHONE_CALLER} `) && !person.label.endsWith(')')
      if (!theirs) person.label = `${PHONE_CALLER} ${++this.callers}`
      return
    }
    const label = unnamed ? '' : speakerLabel(ev.name ?? '', [identity.name, this.botName])
    // Theirs already, with its number if it has one: only a new name is looked at again.
    if (person.label !== null && person.label.replace(/ \(\d+\)$/, '') === label) return
    if (!label) {
      person.label = null
      return
    }
    const taken = new Set([...this.people.values()].filter(p => p !== person && p.present && p.label !== null).map(p => letters(p.label!)))
    let free = label
    for (let n = 2; taken.has(letters(free)); n++) free = `${label} (${n})`
    person.label = free
  }
}
