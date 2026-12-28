// The raised hand (RAISE_HAND): when nobody answers a question put to the room and the assistant has the answer from the
// owner, it raises its hand, on its camera and in one line in the chat, and says nothing until someone tells it to go ahead. No
// platform lets a bot raise its real hand. This decides when the hand goes up and down; the words it goes by are in
// src/brain/hand.ts, whether it has the answer is Claude's to say (Brain.offer), and the session (session.ts) shows it, posts it and
// answers. Of the meeting it keeps the question alone, in memory, until the hand is down.
//
// It also goes up for a view of its own that the owner's session gave it to offer (SHARE_VIEWS=hand, src/pipeline/listen.ts), and
// comes down in the same ways.
import { wordsThatCount } from '../brain/attention.ts'
import { doesNotKnow, roomQuestion } from '../brain/hand.ts'
import type { OfferedView } from '../bridge.ts'
import type { Verdict } from './verdicts.ts'

export interface HandTiming {
  /** The room has been quiet this long after the question: nobody is answering it. */
  quietMs: number
  /** The same once someone has said that they don't know. */
  unsureMs: number
  /** The hand comes down after this long. */
  upMs: number
  /** And doesn't go up again until this long after it last did. */
  gapMs: number
  /** A question asked longer ago than this is left alone. */
  keepMs: number
  /** While the hand is up, the room has been quiet this long: Claude is asked whether what was said answers the question. */
  settleMs: number
  /** How often it looks again while it waits. */
  pollMs: number
}
export const HAND_TIMING: Readonly<HandTiming> = { quietMs: 4000, unsureMs: 1500, upMs: 60_000, gapMs: 300_000, keepMs: 20_000, settleMs: 1000, pollMs: 250 }
/** After this many raised hands that nobody wanted, it raises no more in that meeting. */
export const MAX_UNWANTED = 2
/** How many questions Claude is asked about in one meeting, at most: each is a paid request. */
export const MAX_OFFERS = 60
/** How often, while the hand is up, Claude is asked whether someone has answered by now; and once more before its time is out. */
export const MAX_LOOKS = 5
// This many words said to the room after the question may be the answer to it, or something else: a person has the floor.
const TALK_WORDS = 2
// Someone in the middle of a sentence as its time runs out may be saying "Go ahead": the hand stays up this much longer at most.
const GRACE_MS = 10_000

/** What one meeting has seen of it, in every session of it. */
export interface HandRecord {
  /** When the hand last went up (by the clock). */
  upAt: number
  unwanted: number
  offers: number
  /** The views it has offered (src/pipeline/listen.ts): one said unasked counts as a raised hand, for upAt and unwanted. */
  views: number
}
export const newHandRecord = (): HandRecord => ({ upAt: -Infinity, unwanted: 0, offers: 0, views: 0 })

/**
 * How the hand came down. taken: told to go ahead. answered: someone else answered. declined: "Not now, Alex". ignored:
 * its time ran out. off: something else took its place (a question by name, "stay quiet", the slides, the page gone).
 */
export type Lowered = 'taken' | 'answered' | 'declined' | 'ignored' | 'off'

export interface HandHost {
  clock(): number
  /** Whether it may go up now: the assistant hears the meeting, is doing nothing else, and was not asked to be quiet. */
  free(): boolean
  /** Whether it may stay up. */
  stays(): boolean
  /** How long nobody has been talking (ms): 0 while someone is. */
  quietMs(): number
  /** Whether it has the answer: the subject to show ('' when none can be), or null when it hasn't. Never throws. */
  offer(question: string, signal: AbortSignal): Promise<string | null>
  /** Whether someone has answered the question since, or the view is no longer worth hearing. Never throws. */
  answered(raised: Raised, since: readonly string[], signal: AbortSignal): Promise<boolean>
  raised(raised: Raised): void
  lowered(how: Lowered, raised: Raised): void
}

interface Waiting {
  question: string
  verdict: Verdict | null
  at: number
  quietMs: number
  /** Claude is being asked, or was, and has the answer. */
  asked: AbortController | null
  topic: string | null
  timer: NodeJS.Timeout | null
}
/** The raised hand: what it is up for. */
export interface Raised {
  readonly question: string
  readonly topic: string
  readonly at: number
  /** It is up for this view, which nobody asked for: question is then its subject. */
  readonly view?: OfferedView
}

export class Hand {
  private readonly timing: HandTiming
  private waiting: Waiting | null = null
  private raised: (Raised & { since: string[]; unread: boolean; looks: number; last: boolean; look: AbortController | null; timer: NodeJS.Timeout }) | null = null

  /** questions: whether it goes up for questions nobody answers (RAISE_HAND). Without that, only for a view. */
  constructor(
    private readonly host: HandHost,
    private readonly record: HandRecord,
    timing: Partial<HandTiming> = {},
    private readonly questions = true,
  ) {
    this.timing = { ...HAND_TIMING, ...timing }
  }

  /** What the hand is up for, or null while it is down. */
  get up(): Raised | null {
    return this.raised
  }

  /** People said something to each other. verdict: the line's, which says so if the hand goes up for it. */
  heard(text: string, verdict: Verdict | null = null): void {
    if (this.raised) {
      this.raised.since.push(text)
      // What only says that nobody knows answers nothing.
      if (wordsThatCount(text) && !doesNotKnow(text)) this.raised.unread = true
      return
    }
    if (this.questions && roomQuestion(text)) {
      this.drop()
      if (!this.allowed()) return
      this.waiting = { question: text, verdict, at: this.host.clock(), quietMs: doesNotKnow(text.split(/(?<=\?)\s+/).at(-1)!) ? this.timing.unsureMs : this.timing.quietMs, asked: null, topic: null, timer: null }
      return this.wait(this.waiting.quietMs)
    }
    const { waiting } = this
    if (!waiting) return
    if (doesNotKnow(text)) {
      waiting.quietMs = this.timing.unsureMs
      if (waiting.timer) this.wait(waiting.quietMs)
    }
    // Someone may have answered it, or gone on.
    else if (wordsThatCount(text) >= TALK_WORDS) this.drop()
    // "Twelve.", as Claude looks: it hasn't read that, so it is asked again once the room is quiet.
    else if (wordsThatCount(text) && waiting.asked) {
      waiting.asked.abort()
      waiting.asked = waiting.topic = null
      this.wait(waiting.quietMs)
    }
  }

  /** The hand goes up for a view: whether it may, and the moment for it, are for src/pipeline/listen.ts to say. */
  offer(view: OfferedView): void {
    this.drop()
    this.goUp(view.about, view.about, view)
  }

  /** The hand comes down, and no question waits. Nothing when neither is so. */
  lower(how: Lowered): void {
    this.drop()
    const { raised } = this
    if (!raised) return
    this.raised = null
    clearInterval(raised.timer)
    raised.look?.abort()
    if (how === 'ignored' || how === 'declined') this.record.unwanted++
    this.host.lowered(how, raised)
  }

  private allowed(): boolean {
    const { upAt, unwanted, offers } = this.record
    return unwanted < MAX_UNWANTED && offers < MAX_OFFERS && this.host.clock() - upAt >= this.timing.gapMs
  }

  /** The question that waits is let go. */
  private drop(): void {
    const { waiting } = this
    this.waiting = null
    if (waiting?.timer) clearTimeout(waiting.timer)
    waiting?.asked?.abort()
  }

  private wait(ms: number): void {
    const { waiting } = this
    if (!waiting) return
    if (waiting.timer) clearTimeout(waiting.timer)
    waiting.timer = setTimeout(() => {
      waiting.timer = null
      if (this.waiting === waiting) this.next(waiting)
    }, Math.max(ms, 1)).unref()
  }

  private next(waiting: Waiting): void {
    const { host, timing } = this
    if (host.clock() - waiting.at > timing.keepMs) return this.drop()
    if (!host.free()) return this.wait(timing.pollMs)
    const quiet = host.quietMs()
    // It has the answer: up it goes, but not while someone starts to talk, who may have it too.
    if (waiting.topic !== null) return quiet > 0 ? this.raise(waiting) : this.wait(timing.pollMs)
    if (quiet < waiting.quietMs) return this.wait(quiet > 0 ? waiting.quietMs - quiet : timing.pollMs)
    const asked = (waiting.asked = new AbortController())
    this.record.offers++
    void host.offer(waiting.question, asked.signal).then(topic => {
      if (this.waiting !== waiting || asked.signal.aborted) return
      if (topic === null) return this.drop()
      waiting.topic = topic
      this.next(waiting)
    })
  }

  private raise(waiting: Waiting): void {
    const { question, topic } = waiting
    this.drop()
    // Another session of the meeting may have raised it meanwhile.
    if (!this.allowed()) return
    if (waiting.verdict) waiting.verdict.outcome = 'raised_hand'
    this.goUp(question, topic!)
  }

  private goUp(question: string, topic: string, view?: OfferedView): void {
    const at = this.host.clock()
    this.record.upAt = at
    const timer = setInterval(() => this.tick(), this.timing.pollMs).unref()
    this.raised = { question, topic, at, ...(view ? { view } : {}), since: [], unread: false, looks: 0, last: false, look: null, timer }
    this.host.raised(this.raised)
  }

  /** While the hand is up: whether it has to come down, or somebody has given the answer. */
  private tick(): void {
    const { raised, host, timing } = this
    if (!raised) return
    if (!host.stays()) return this.lower('off')
    // Claude is reading what was said.
    if (raised.look) return
    const quiet = host.quietMs()
    const over = host.clock() - raised.at - timing.upMs
    // Its time is out. What nobody has read yet may be the answer, and then the hand was not unwanted.
    if (over >= GRACE_MS || (over >= 0 && quiet > 0 && (!raised.unread || raised.last))) return this.lower('ignored')
    if (over >= 0 && quiet > 0) raised.last = true
    if (raised.unread && (raised.last || (quiet >= timing.settleMs && raised.looks < MAX_LOOKS))) this.look(raised)
  }

  private look(raised: NonNullable<typeof this.raised>): void {
    raised.unread = false
    raised.looks++
    const look = (raised.look = new AbortController())
    void this.host.answered(raised, raised.since, look.signal).then(answered => {
      if (this.raised !== raised) return
      raised.look = null
      if (answered) this.lower('answered')
    })
  }
}
