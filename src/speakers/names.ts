// Speaker names: with SPEAKER_NAMES on for a meeting's platform, the transcript says who seems to have said each line,
// from Recall's participant events: the name the meeting showed for whoever was speaking then (src/speakers/attribute.ts).
// A wrong name in the minutes is worse than none, so a line gets one only when somebody clearly spoke most of it, and is
// "Speaker" otherwise: when two people talked at once, when it lasted less than a second, or when no event came.
// Names are kept in memory only, for as long as the meeting lasts, and go to the transcript and nowhere else: nothing
// here is logged. "Please leave", or a removal, drops them at once. Anyone can show any name, so a label is never proof
// of who someone is, and one that reads as the assistant's own is marked.
import { PARTICIPANT_LABEL, SLIDES_LABEL, fold, identity } from '../identity.ts'
import type { Platform } from '../recall.ts'
import { type AttributeOptions, type Interval, attribute } from './attribute.ts'
import type { RecallParticipantEvent } from './events.ts'
import { MAX_PARTICIPANTS, ZOOM_MERGE_MS, botMatch, nameShape } from './probe.ts'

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

interface Person {
  /** The name the meeting shows, made safe for the transcript, or null while it has none that says who they are. */
  label: string | null
  /** The assistant's own participant: never named. */
  self: boolean
  present: boolean
  spoke: Interval[]
}

/**
 * A display name as the transcript can hold it: one line, without the characters the transcript and Claude's prompts
 * use for their own structure, and never the assistant's own label, the slides' or "Speaker". '' when nothing is left.
 */
export function speakerLabel(name: string, own: readonly string[] = [identity.name, identity.botName]): string {
  const clean = [...name.normalize('NFC').replace(/[\p{Cc}\p{Cf}<>[\]{}|\\`":]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, MAX_LABEL).join('').trim()
  if (!/[\p{L}\p{N}]/u.test(clean)) return ''
  const letters = (s: string) => fold(s).replace(/[^\p{L}\p{N}]/gu, '')
  // Nor with "(in chat)" after it, which marks what was typed (src/chat.ts).
  const reserved = [...own, PARTICIPANT_LABEL, SLIDES_LABEL].flatMap(l => [letters(l), letters(`${l} in chat`)])
  return reserved.includes(letters(clean)) ? `${clean} (participant)` : clean
}

/** What a meeting's events connection feeds (src/speakers/connection.ts), and its session asks. */
export class SpeakerNames {
  private readonly people = new Map<number, Person>()
  private readonly botName: string
  private readonly mergeGapMs: number
  private readonly onDiscard: () => void
  private callers = 0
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
    let person = this.people.get(ev.pid)
    if (!person) {
      if (this.people.size >= MAX_PARTICIPANTS) return
      person = { label: null, self: false, present: false, spoke: [] }
      this.people.set(ev.pid, person)
    }
    // An event without a name says nothing new about it, but a phone caller may have none.
    if (ev.name !== null || (ev.platform === 'dial_in' && person.label === null)) this.name(person, ev)
    person.present = ev.kind !== 'leave'
    const last = person.spoke.at(-1)
    const open = last?.end === null ? last : null
    if (ev.kind === 'speech_on' && !open) {
      while (person.spoke.length && person.spoke[0].end! < rx - KEEP_MS) person.spoke.shift()
      person.spoke.push({ pid: ev.pid, start: rx, end: null })
    } else if ((ev.kind === 'speech_off' || ev.kind === 'leave') && open) {
      open.end = rx
    }
  }

  stopEvents(): void {
    this.stopped = true
  }

  // --- The session (src/pipeline/session.ts) ---

  /** The name for what was said in this span, by the events so far, or null when it isn't clear. */
  nameAt(span: Span, now = Date.now()): string | null {
    if (this.discarded || !(span.end - span.start >= MIN_NAMED_MS)) return null
    const people = [...this.people]
    const found = attribute(people.flatMap(([, p]) => p.spoke), span, {
      ...NAMING,
      now,
      mergeGapMs: this.mergeGapMs,
      exclude: new Set(people.filter(([, p]) => p.self).map(([pid]) => pid)),
    })
    return found ? this.people.get(found.pid)!.label : null
  }

  /** The name of someone who typed in the meeting chat, or null. */
  nameOf(pid: number): string | null {
    const person = this.people.get(pid)
    return person && !person.self ? person.label : null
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
  private name(person: Person, ev: RecallParticipantEvent): void {
    person.self = botMatch(ev.name, this.botName) !== 'none'
    const shape = nameShape(ev.name)
    const unnamed = shape === 'null' || shape === 'empty' || shape === 'placeholder'
    if (shape === 'phone_like' || shape === 'phone_masked' || (unnamed && ev.platform === 'dial_in')) {
      if (!person.label?.startsWith('Phone caller ')) person.label = `Phone caller ${++this.callers}`
      return
    }
    const label = unnamed ? '' : speakerLabel(ev.name ?? '', [identity.name, this.botName])
    // Theirs already, with its number if it has one: only a new name is looked at again.
    if (person.label !== null && person.label.replace(/ \(\d+\)$/, '') === label) return
    if (!label) {
      person.label = null
      return
    }
    const taken = new Set([...this.people.values()].filter(p => p !== person && p.present && !p.self).map(p => p.label))
    let free = label
    for (let n = 2; taken.has(free); n++) free = `${label} (${n})`
    person.label = free
  }
}
