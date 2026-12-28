// Views nobody asked for (SHARE_VIEWS). The owner's session follows the talk: while its meeting-assistant takes the meeting's
// questions, it is given what people say, a piece at a time ('talk' in src/bridge.ts), and it judges whether it has a view
// worth their time (share_view). This decides when it gets a piece, and whether and when a view is offered, whatever the
// session thinks: with a raised hand (src/pipeline/hand.ts), or aloud at the next pause, never over anyone, seldom, and no more once
// the meeting has shown that it doesn't want them. Which words turn them off is in src/brain/views.ts. Of the meeting it
// keeps the latest lines, in memory, for as long as a view may still be based on them.
import { wordsThatCount } from '../brain/attention.ts'
import { subjectOf } from '../brain/hand.ts'
import type { OfferedView, ViewOutcome } from '../bridge.ts'
import { identity } from '../identity.ts'
import { HAND_TIMING, type HandRecord, MAX_UNWANTED } from './hand.ts'
import type { Verdict } from './verdicts.ts'

const NAME = identity.name

export interface ListenTiming {
  /** The session gets the next piece once people have said this many words since the last, */
  words: number
  /** or fewer, but this many, once the room has been quiet this long (ms), */
  lullWords: number
  lullMs: number
  /** and never sooner than this after the last (ms): each is a turn of the session, which is paid for. */
  everyMs: number
  /** A view is said aloud once the room has been quiet this long (ms). */
  pauseMs: number
  /** A view that finds no moment in this long is let go (ms). */
  waitMs: number
  /** No view for this long after the last, or after its hand was up (ms). */
  gapMs: number
  /** How often it looks again (ms). */
  pollMs: number
}
export const LISTEN_TIMING: Readonly<ListenTiming> = { words: 40, lullWords: 8, lullMs: 4000, everyMs: 30_000, pauseMs: 2000, waitMs: 20_000, gapMs: HAND_TIMING.gapMs, pollMs: 250 }
/** The most views one meeting is offered. */
export const MAX_VIEWS = 6
/** The most of a view that is said (characters): two sentences or so. Anything longer is for the chat (detail). */
export const MAX_VIEW_CHARS = 400
/** The most of the talk one piece holds (characters), the latest of it. */
const MAX_TALK_CHARS = 3000
// The latest lines kept, to tell what has been said since the talk a view is about.
const LINES_KEPT = 60
const PIECES_KEPT = 20
// This many words said since may have changed what a view is worth: Claude looks, at most this often for one view.
const TALKED_ON_WORDS = 2
const MAX_LOOKS = 3

export interface ListenHost {
  clock(): number
  /** Why the meeting may be offered no view, as things stand, or null. */
  closed(): string | null
  /** Whether it may speak, or raise its hand, now: it is doing nothing else, and has said all it had to. */
  free(): boolean
  /** How long nobody has been talking (ms): 0 while someone is. */
  quietMs(): number
  /** Gives the session what was said since the last piece (the latest maxChars of it). False with no session to give it to. */
  tell(n: number, maxChars: number, view?: ViewOutcome): boolean
  /** What has been said so far is not given to the session as talk. */
  skip(): void
  /** Whether a view is still worth offering, after what was said since. Never throws: null when that can't be told. */
  fits(view: OfferedView, since: readonly string[], signal: AbortSignal): Promise<boolean | null>
  /** Raises its hand for the view. */
  raise(view: OfferedView): void
  /** Says the view. heard: its verdict, which follows what comes of it. sounded: called once the meeting begins to hear it. */
  say(view: OfferedView, heard: Verdict, sounded: () => void): void
}

interface Waiting {
  view: OfferedView
  at: number
  /** What was said since the talk it is about. */
  since: string[]
  unread: boolean
  looks: number
  look: AbortController | null
}

/** A view said aloud, with its verdict, and whether the meeting began to hear it. */
interface SaidView {
  about: string
  heard: Verdict
  sounded: boolean
  /** What stopped it was no word against it: the connection dropped, or someone asked the assistant something. */
  excused: boolean
  /** When whoever stopped it had said so (by the clock): what they say next may be the rest of a question to the assistant. */
  cutAt?: number
}

export class Listener {
  private readonly timing: ListenTiming
  private timer: NodeJS.Timeout | null = null
  /** Words said since the last piece. */
  private words = 0
  private toldAt = -Infinity
  /** The number of the last piece, and for the latest of them, how many lines had been said by then. */
  private n = 0
  private readonly pieces = new Map<number, number>()
  private lines: string[] = []
  private count = 0
  private waiting: Waiting | null = null
  /** The last view said aloud, until what came of it is known. */
  private last: SaidView | null = null
  private outcome: ViewOutcome | null = null

  constructor(
    private readonly host: ListenHost,
    private readonly how: 'hand' | 'aloud',
    private readonly record: HandRecord,
    timing: Partial<ListenTiming> = {},
  ) {
    this.timing = { ...LISTEN_TIMING, ...timing }
  }

  /** Someone in the meeting said something, to the assistant or to each other. */
  heard(text: string): void {
    this.words += text.split(/\s+/).filter(Boolean).length
    this.count++
    this.lines.push(text)
    if (this.lines.length > LINES_KEPT) this.lines.shift()
    if (this.last?.heard.outcome === 'cut_off') this.last.cutAt ??= this.host.clock()
    if (this.waiting) {
      this.waiting.since.push(text)
      if (wordsThatCount(text) >= TALKED_ON_WORDS) this.waiting.unread = true
    }
    this.timer ??= setInterval(() => this.tick(), this.timing.pollMs).unref()
  }

  /** The session has a view to offer. ok: it will be, at the next good moment, if one comes soon. */
  offer(view: OfferedView): { ok: boolean; note?: string } {
    this.settle()
    const closed = this.closed()
    if (closed) return { ok: false, note: closed }
    const about = subjectOf(view.about)
    if (!about) return { ok: false, note: '"about" has to be the subject, in one to six plain words' }
    const spoken = view.spoken.toWellFormed().trim()
    if (!spoken) return { ok: false, note: '"spoken" was empty' }
    if (spoken.length > MAX_VIEW_CHARS) return { ok: false, note: `"spoken" is longer than two short sentences (${MAX_VIEW_CHARS} characters at most): put the rest in "detail"` }
    // Of a piece it doesn't know (one from before a restart, say), all it has kept counts as said since.
    const at = this.pieces.get(view.heard ?? 0) ?? this.count - this.lines.length
    const since = this.lines.slice(Math.max(0, this.lines.length - (this.count - at)))
    const unread = since.reduce((words, line) => words + wordsThatCount(line), 0) >= TALKED_ON_WORDS
    this.waiting = { view: { about, spoken, ...(view.detail?.trim() ? { detail: view.detail.trim() } : {}) }, at: this.host.clock(), since: at === this.count ? [] : since, unread: at !== this.count && unread, looks: 0, look: null }
    this.timer ??= setInterval(() => this.tick(), this.timing.pollMs).unref()
    return {
      ok: true,
      note: this.how === 'hand' ? `${NAME} raises its hand for it, and says it only if someone tells it to go ahead` : `${NAME} says it at the next pause, or lets it go if none comes soon`,
    }
  }

  /** What came of the view its hand was up for. */
  lowered(view: OfferedView, outcome: ViewOutcome['outcome']): void {
    this.outcome = { about: view.about, outcome }
  }

  /**
   * The view being said is not stopped for being unwanted: the connection drops, unless something had stopped the view before that; or
   * what stopped it was a question to the assistant (asked).
   */
  excuse(asked = false): void {
    if (this.last && (asked || this.last.heard.outcome !== 'cut_off')) this.last.excused = true
  }

  /** The meeting wanted it out of what was said until now: "stay quiet", or "only speak when we ask". The session is not sent that afterwards. */
  skip(): void {
    this.words = 0
    this.host.skip()
  }

  /** Lets go of a view not offered yet. */
  drop(): void {
    const { waiting } = this
    if (!waiting) return
    this.waiting = null
    waiting.look?.abort()
    this.outcome = { about: waiting.view.about, outcome: 'passed' }
  }

  /** The session is over, or was asked to leave: nothing is kept. */
  stop(): void {
    this.drop()
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.lines = []
    this.words = 0
    this.last = this.outcome = null
  }

  /** Why no view may be offered now, or null. */
  private closed(): string | null {
    const { record, host, timing } = this
    const closed = host.closed()
    if (closed) return closed
    if (record.unwanted >= MAX_UNWANTED) return `the meeting didn't want the last ones, so ${NAME} offers no more in it`
    if (record.views >= MAX_VIEWS) return `${NAME} has offered ${MAX_VIEWS} in this meeting, which is the most it does`
    if (this.waiting) return 'another one is waiting for its moment'
    if (host.clock() - record.upAt < timing.gapMs) return `${NAME} offered one, or raised its hand, less than ${Math.ceil(timing.gapMs / 60_000)} minutes ago: keep it, and offer it later if it still fits`
    return null
  }

  /** What came of the last one said aloud, as far as is known. Stopped while the meeting heard it, it was not wanted. */
  private settle(): void {
    const { last } = this
    // Not while the meeting may still hear it: it can still be stopped.
    if (!last || last.heard.outcome === 'answering' || !this.host.free()) return
    // Whoever stopped it is still talking, or may go on: what they say tells why.
    if (last.heard.outcome === 'cut_off' && (this.host.quietMs() === 0 || this.host.clock() - (last.cutAt ?? -Infinity) < this.timing.lullMs)) return
    this.last = null
    const unwanted = last.sounded && !last.excused && last.heard.outcome === 'cut_off'
    if (unwanted) this.record.unwanted++
    this.outcome = { about: last.about, outcome: unwanted ? 'not_wanted' : last.sounded ? 'said' : 'passed' }
  }

  private tick(): void {
    const { host, timing } = this
    if (this.waiting) return this.next(this.waiting)
    if (!this.words) {
      if (this.timer) clearInterval(this.timer)
      this.timer = null
      return
    }
    const due = this.words >= timing.words || (this.words >= timing.lullWords && host.quietMs() >= timing.lullMs)
    if (!due || host.clock() - this.toldAt < timing.everyMs) return
    // While it could offer nothing, the session needn't follow: it is given the latest of it once it could again.
    this.settle()
    // Nor before it can say what came of the last one: that takes a moment more.
    // Nor while the assistant is busy: whoever it asks for an answer has to be waiting for a question then, not reading talk.
    if (this.last || !host.free() || this.closed()) return
    this.tell()
  }

  private tell(): void {
    const { host } = this
    const n = this.n + 1
    if (!host.tell(n, MAX_TALK_CHARS, this.outcome ?? undefined)) return
    this.n = n
    this.words = 0
    this.outcome = null
    this.toldAt = host.clock()
    this.pieces.set(n, this.count)
    this.pieces.delete(n - PIECES_KEPT)
  }

  /** A view waits for its moment: people have finished, and what they said since leaves it worth hearing. */
  private next(waiting: Waiting): void {
    const { host, timing } = this
    const late = host.clock() - waiting.at > timing.waitMs
    if (late || host.closed()) return this.letGo(late ? 'no pause came' : 'it may offer none now')
    if (waiting.look || !host.free()) return
    // A raised hand interrupts nobody. A voice waits until they have finished.
    if (this.how === 'aloud' && host.quietMs() < timing.pauseMs) return
    if (waiting.unread) {
      if (waiting.looks >= MAX_LOOKS) return this.letGo('people talked on')
      waiting.unread = false
      waiting.looks++
      const look = (waiting.look = new AbortController())
      return void host.fits(waiting.view, waiting.since, look.signal).then(fits => {
        if (this.waiting !== waiting) return
        waiting.look = null
        if (!fits) this.letGo('the talk had moved on')
      })
    }
    this.waiting = null
    const { view } = waiting
    const offered = () => {
      this.record.upAt = host.clock()
      this.record.views++
    }
    if (this.how === 'hand') {
      offered()
      return host.raise(view)
    }
    const heard: Verdict = { at: Date.now(), text: view.about, reading: 'views', outcome: 'answering', duringConsent: false, handed: false }
    const last: SaidView = { about: view.about, heard, sounded: false, excused: false }
    this.last = last
    host.say(view, heard, () => {
      if (last.sounded) return
      last.sounded = true
      offered()
      console.log(`[views] ${NAME} offers a view`)
    })
  }

  private letGo(why: string): void {
    console.log(`[views] ${NAME} lets a view go: ${why}`)
    this.drop()
  }
}
