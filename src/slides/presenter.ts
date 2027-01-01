// The Presenter: the assistant presenting a deck in a meeting, from the owner's script, word for word. A state machine
// owned by the meeting session (src/pipeline/session.ts) in a meeting with slides only. It never generates a word of
// narration: it says the script's sentences, one at a time, through the session's normal speech path, so talking over
// it, an answer, "never mind", "please leave" or the page going stop it as they stop an answer. It keeps its place
// outside the turn: the bookmark, the furthest point reached in order, where narration carries on.
//
//   ready ─start─▶ starting ─slide shown─▶ checking ─yes or quiet─▶ narrating(i, k)      checking ─"no"─▶ ready
//   checking ─question, pause, page away, deaf─▶ held(cause) ─its resume rule─▶ checking (the question, if unheard)
//   narrating ─talk, question, command, page away, deaf, voice─▶ held(cause) ─its resume rule─▶ narrating
//   narrating|held ─"go back", "go to slide M" (behind, or on request)─▶ a detour ─"carry on"─▶ narrating(bookmark)
//   narrating|held|qa ─"walk us through slide M", "present the backup slides"─▶ a tour: narrating(those slides) ─done─▶ a detour, or qa
//   narrating ─"Any questions so far?", where the script asks for it─▶ held(questions) ─"no" or quiet─▶ narrating
//   narrating(last) ─done─▶ qa ─2 min with nothing said to it, then its line; "stop presenting"─▶ stopped ─"start the presentation"─▶ starting
//   any ─the owner's end─▶ ended (the room can't restart it)      any ─leave, time-up, end─▶ disposed
//
// Who may do what (Decision 2a): anyone who says the name may start, pause, carry on, move between slides and stop
// sharing; only the owner can end the presentation for good, wrap up, or release the owner's own pause.
//
// The share goes through SlideSurface (src/slides/surface.ts); the presenter never sees a token and never calls Recall.
// Nothing here may take the service down: its timers and promises catch their own errors, and a fault degrades to a
// hold, with an event for the owner. The log has states, counts and the events' notes, which are fixed text: never a
// title, a sentence or a slide's text, nor anything said in the meeting.
import { attention, endsOnQuestion } from '../brain/attention.ts'
import { type HintPlatform, SLIDES_LINES, type SlidesLines } from '../consent.ts'
import { identity } from '../identity.ts'
import { cutText, stripBlockTags } from '../untrusted.ts'
import { type OfferKind, type SlideCommand, type WindowKind, invitesQuestion, lateNo, offerCarriesOn, offerReply, offerToSomeone, slideCommands, slidesAgain, slidesStartMisheard, windowReply } from './commands.ts'
import { MAX_PAGE_TEXT, MAX_TITLE, type Manifest } from './manifest.ts'
import { type Script, questionPlaces } from './script.ts'
import type { SlideSurface, StartOutcome } from './surface.ts'

/** One slide of the meeting: a page of the deck the script shows, with its sentences, in page order. */
export interface PresenterSlide {
  /** The PDF page number: "slide N" means it. */
  page: number
  /** From the deck: for the transcript's markers and the brain. Never in the log. */
  title: string
  /**
   * The title in the script's heading: the owner's own words, said in "Back to <heading>." (check warns about what the
   * voice may read wrongly in it). Empty: "Back to slide N.".
   */
  spoken: string
  /** The slide's own text, from the deck: for answers about the slide on screen. Never spoken, never in the log. */
  text: string
  /** The script's sentences, said word for word. None: a silent slide (hold only). */
  sentences: readonly string[]
  /** Extra seconds of silence after it appears, and after its last sentence. */
  hold: number
  pause: number
  /** A backup slide: shown only when asked for, as a detour, or presented as part of a tour. */
  onRequest: boolean
  /** After it, "Any questions so far?" (questionPlaces in src/slides/script.ts). */
  asksAfter?: boolean
}

/**
 * The meeting's slides from the parsed script and its deck: every section not excluded, for a page the deck has, in
 * page order. Their images are the deck's images of these pages, in the same order (index i is the i-th).
 */
export function presenterSlides(script: Script, manifest: Manifest): PresenterSlide[] {
  const pages = new Map(manifest.slides.map(s => [s.n, s]))
  const places = new Set([...questionPlaces(script), ...questionPlaces(script, true)])
  return script.sections
    .filter(s => !s.exclude && !s.todo && pages.has(s.page))
    .sort((a, b) => a.page - b.page)
    .map(s => ({
      page: s.page,
      // A third party's PDF can carry instructions: its block tags never reach a prompt (the loader refuses them too).
      title: cutText(stripBlockTags(pages.get(s.page)!.title), MAX_TITLE),
      spoken: s.heading,
      text: cutText(stripBlockTags(pages.get(s.page)!.text), MAX_PAGE_TEXT),
      sentences: [...s.sentences],
      hold: s.hold ?? 0,
      pause: s.pause ?? 0,
      onRequest: s.onRequest,
      asksAfter: places.has(s.page),
    }))
}

/** "1st", "2nd", "11th", "23rd". */
const ordinal = (n: number): string => {
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')
  return `${n}${suffix}`
}

/**
 * Where a slide is among the meeting's slides: "4th of 4 in this presentation". Slide numbers are PDF page numbers, and
 * pages left out of the meeting make them run past the count, so the two are never put as "slide 5 of 4".
 */
export const placeIn = (position: number, of: number): string => `${ordinal(position)} of ${of} in this presentation`

/** A length of time for the owner: "2 minutes", "45 seconds" (or ms, for tests' short timings). */
const span = (ms: number): string => {
  const [n, unit] = ms >= 60_000 ? [Math.round(ms / 60_000), 'minute'] : ms >= 1000 ? [Math.round(ms / 1000), 'second'] : [ms, 'millisecond']
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

export type PresenterState = 'ready' | 'starting' | 'checking' | 'narrating' | 'held' | 'qa' | 'stopped' | 'ended' | 'disposed'

/**
 * Why narration is held. question: an answer runs, and then a while for the next question, then "Back to <title>.".
 * questions: "Any questions so far?" was asked, between two slides. talk: someone talked over it, then "Shall
 * I carry on?". asked: "<name>, pause" or "never mind": only "carry on" resumes. owner: the owner's pause: only the
 * owner resumes. page_away: the camera page dropped, until it is back. deaf: speech recognition was lost. voice:
 * ElevenLabs failed. detour: a slide behind the bookmark, or a backup slide, is on screen.
 */
export type HoldCause = 'question' | 'questions' | 'talk' | 'asked' | 'owner' | 'page_away' | 'deaf' | 'voice' | 'detour'

/** The states and the causes of a hold in words, for the owner: notes, events and the status line. */
export const STATE_WORDS: Record<PresenterState, string> = {
  ready: 'ready to start',
  starting: 'starting to share',
  checking: 'asking whether everyone can see the slides',
  narrating: 'presenting',
  held: 'held',
  qa: 'taking questions on the last slide',
  stopped: 'stopped (it can be started again)',
  ended: 'ended for this meeting',
  disposed: 'over: the meeting has ended',
}
export const HOLD_WORDS: Record<HoldCause, string> = {
  question: 'answering a question, or waiting for the next one',
  questions: 'asking whether there are questions',
  talk: 'someone talked over it',
  asked: 'someone said pause, or never mind',
  owner: 'you paused it: only you can resume it',
  page_away: 'its camera page is reconnecting',
  deaf: "it can't hear the meeting",
  voice: 'its voice failed',
  detour: 'showing a slide out of order',
}

// A new cause replaces the one held only when it says more: an owner's pause is never lifted by a question.
const PRIORITY: Record<HoldCause, number> = { talk: 0, questions: 0, question: 1, voice: 2, page_away: 3, deaf: 4, detour: 5, asked: 6, owner: 7 }

/** What the owner's session hears: on changes and problems only, never on every slide. */
export type PresentationEventKind =
  | 'started'
  | 'finished'
  | 'stopped'
  | 'share_failed'
  | 'not_loading'
  | 'not_seen'
  | 'stuck'
  | 'voice_failed'
  | 'deaf'
  | 'camera_suspect'
  | 'contested'
  | 'rate_limited'
  | 'held_long'

/**
 * Why the share was stopped (stopFlow), for the log and the note of the owner's `stopped` event: room, "<name>, stop
 * presenting"; owner, the owner's stop; end, the owner's end; questions_idle, two minutes in questions after the last
 * slide with nothing said to the assistant by name.
 */
export type StopReason = 'room' | 'owner' | 'end' | 'questions_idle'

export interface PresentationEvent {
  event: PresentationEventKind
  /** The page on screen, or the bookmark's. */
  slide?: number
  /** How many slides the meeting has. */
  of: number
  /** The slide's title, from the deck: the owner's own content, for the owner's own session. */
  title?: string
  note: string
}

export interface PresenterStatus {
  state: PresenterState
  /** The page on screen, or null. */
  slide: number | null
  /** The page the presentation itself carries on from. */
  bookmark: number
  /**
   * While slides are presented out of order: the page they carry on from, and the bookmark they go back to after it, or
   * null when that is questions.
   */
  tour?: { slide: number; then: number | null }
  of: number
  title: string | null
  held: HoldCause | null
  detour: boolean
  share: SlideSurface['state']
}

/** For meeting_ended: how far the deck got, by page (0: it never started). */
export interface PresentationSummary {
  reached: number
  of: number
  finished: boolean
}

/**
 * What the brain answers from in a meeting with slides (src/brain/brain.ts): the outline, the same all meeting, for the
 * cached block; and the slide on screen now, for the request itself. All of it is content, never instructions.
 */
export interface SlidesForBrain {
  /** Each slide presented in order or on request: its page, title and first sentence. */
  outline: readonly { page: number; title: string; first: string; onRequest: boolean }[]
  /** The presentation has not started in this meeting (the presenter is ready): the brain is told how it starts. */
  notStarted: boolean
  /** The slide on screen, or null when none is (not started, stopped). */
  current: {
    /** The PDF page number: "slide N" means it. */
    page: number
    /** Where it is among the meeting's slides (1 for the first), and how many there are: never "slide 5 of 4". */
    position: number
    of: number
    title: string
    /** The owner's script for it. */
    script: string
    /** The slide's own text, from the PDF. */
    text: string
    /** The sentence narration was at, or ''. */
    saying: string
    /** The slides before and after it among the meeting's (their page and title), or null at either end. */
    before: { page: number; title: string } | null
    after: { page: number; title: string } | null
  } | null
}

export type OwnerAction = 'start' | 'pause' | 'resume' | 'next' | 'back' | 'goto' | 'restart' | 'backup' | 'wrap_up' | 'stop' | 'end'
export const OWNER_ACTIONS: readonly OwnerAction[] = ['start', 'pause', 'resume', 'next', 'back', 'goto', 'restart', 'backup', 'wrap_up', 'stop', 'end']

/** A narration sentence: slide i of the meeting, sentence k. The session tells the presenter when one was cut short. */
export interface NarrationTag {
  i: number
  k: number
}

/** What the presenter uses of its meeting session. */
export interface PresenterHost {
  /** Runs work as the session's turn: an answer, "never mind", the goodbye or the page going stop it. */
  runTurn(work: (signal: AbortSignal) => Promise<void>): Promise<void>
  /** Says a line through the session's speech path: whether all of it went out. Throws when the voice failed. */
  say(text: string, signal: AbortSignal, tag?: NarrationTag): Promise<boolean>
  /** The meeting asked it to stay quiet, so say says nothing. */
  quiet?(): boolean
  /** Stops what the session is saying now, as "never mind" would, without a hold: the owner's own moves. */
  interrupt(): void
  /** The page still has some of the voice to play, or is paused. */
  playing(): boolean
  /** How long the room has been quiet (ms): 0 while someone is in the middle of a turn. */
  quietMs(): number
  /** The camera page is there to play the voice. */
  attached(): boolean
  /** A turn is running: an answer, or a line. */
  busy(): boolean
  /** How long the page still plays the line it is playing now (ms): 0 when it plays none. */
  lineLeftMs(): number
  /** Clears what the page still has to play, without stopping the turn: the lines it did not play are cut (see cut). */
  clear(): void
  /** The session could speak now: the consent line over, the page there, hearing, and no turn running. */
  free(): boolean
  /**
   * Opens the session's reply window: the next line is taken without the name. offer: one after an answer, or at "Any
   * questions so far?", which only a question for the assistant uses up, or a line that answers it.
   */
  openWindow(ms: number, offer?: OfferKind): void
  /** The last thing the assistant said. */
  lastSaid(): string
  /** Closes the window the presenter opened: narration took over from its question. */
  closeWindow(): void
  windowOpen(): boolean
  /**
   * Adds a marker to the transcript ("showing slide 6: Pricing"), as the assistant's, never a participant's. page: the
   * slide it is about, if one.
   */
  marker(text: string, page?: number): void
}

export const PRESENTER_TIMING = Object.freeze({
  /** How often the presenter looks at what it waits for (ms). */
  tickMs: 100,
  /** After a slide appears, before it is talked about (ms), plus its hold. */
  leadMs: 700,
  /** The room's quiet before the next slide (ms). */
  slideQuietMs: 1200,
  /** After an answer, and the wait below, the quiet before "Back to <title>." (ms). */
  questionQuietMs: 2000,
  /**
   * After an answer, the quiet in which a follow-up needs no name (ms: SLIDES_FOLLOW_UP_SECONDS). Then "Anything else on
   * that, or shall I carry on?", and quiet for offerMs is a yes. 0: neither, only questionQuietMs.
   */
  followUpMs: 7000,
  offerMs: 6000,
  /** After "Of course, go ahead.", how long the question may take to come (ms). */
  inviteMs: 15_000,
  /** After "Any questions so far?", the quiet that says there are none (ms). */
  questionsMs: 8000,
  /** A second command this soon after one said by name needs no name: "Alex, start the presentation." "Go to page four." (ms). */
  secondCommandMs: 4000,
  /** How long after the share broke off "try again" means the slides (ms). */
  againMs: 120_000,
  /** After side talk, the quiet before "Shall I carry on?" (ms), and how long its window stays open. */
  talkQuietMs: 2500,
  carryOnWindowMs: 6000,
  /** "Can everyone see my slides?": this long after the first slide is shown, with a window this long, and the quiet after it that moves on. */
  canSeeDelayMs: 2000,
  canSeeWindowMs: 8000,
  canSeeQuietMs: 4000,
  /** After the camera page is back, before narration resumes (ms). */
  pageBackMs: 2000,
  /** Before the one retry of a sentence the voice failed on (ms). */
  voiceRetryMs: 2000,
  /** A hold longer than this resumes with "Back to <title>." (ms). */
  longHoldMs: 20_000,
  /** A hold longer than this is told to the owner (ms). */
  heldLongMs: 120_000,
  /**
   * In questions after the last slide: after this long with nothing said to the assistant by name (ms), and once the
   * room is quiet for talkQuietMs, it says how to bring the slides back, and stops sharing them.
   */
  qaIdleMs: 120_000,
})
export type PresenterTiming = { -readonly [K in keyof typeof PRESENTER_TIMING]: number }

/** The most a window after an answer stays open in a room that is never quiet (ms). */
const OFFER_AT_MOST_MS = 10 * 60_000

const MOVES: ReadonlySet<SlideCommand['kind']> = new Set(['goto', 'next', 'back', 'restart'])
/**
 * What a second line may ask for without the name, straight after a command said with it. After a pause or a stop, only
 * MOVES: "Let's go over this slide." is then what they paused for.
 */
const SECOND: ReadonlySet<SlideCommand['kind']> = new Set([...MOVES, 'present', 'backup'])

const COUNTS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']

/**
 * Slides narrated out of order, in place of the bookmark's: one ("walk us through slide 24", or its script again), or
 * every backup slide (all). While it lasts, resume is its place, so talk, questions and pauses hold it and carry it on as
 * they do the rest of the deck.
 */
interface Tour {
  /** Its slides, by index, in the order they are narrated. */
  list: readonly number[]
  all: boolean
  /** Where narration carries on from after it: the bookmark, or the place in the tour it left (outer). */
  back: NarrationTag
  outer: Tour | null
  /** It began in questions after the last slide, and ends there. Otherwise its last slide stays up until "carry on". */
  qa: boolean
  /** A sentence of it has been said. */
  begun?: boolean
}

export interface PresenterOptions {
  surface: SlideSurface
  /** The meeting's slides, in page order: the surface's images are in the same order. */
  slides: readonly PresenterSlide[]
  host: PresenterHost
  /** The platform, for the hint after "no" to "Can everyone see my slides?". */
  platform: HintPlatform
  /** The page to start from (join --from): its first narrated slide unless given. */
  from?: number
  lines?: SlidesLines
  timing?: Partial<PresenterTiming>
  /** The bot's id, for the log. */
  botId?: string
}

/** Waits ms, or until the signal aborts. Never rejects. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, Math.max(0, ms))
    timer.unref?.()
    signal?.addEventListener('abort', done, { once: true })
  })
}

const errorKind = (err: unknown): string => (err instanceof Error ? err.name : 'error')

/** A hold, and what was done about it. */
interface Hold {
  cause: HoldCause
  since: number
  /** "Shall I carry on?" was asked for it (once per hold). */
  asked: boolean
  /** The owner was told it is long (held_long). */
  told: boolean
  /** It began in 'checking': nothing of the deck was said yet, so its end goes back to the check question. */
  fromCheck: boolean
}

export class Presenter {
  private state: PresenterState = 'ready'
  private holding: Hold | null = null
  /** The slide and sentence narration carries on from: the bookmark, or the place in a tour. */
  private resume: NarrationTag
  /** The tour under way, which keeps the bookmark (Tour). */
  private tour: Tour | null = null
  /** The slides narrated to their end, by index: "the rest of the slides" are the others. */
  private readonly presented = new Set<number>()
  /** The furthest slide reached, by index, for the summary. */
  private furthest: number
  /** The slide on screen, by index. */
  private view: number | null = null
  /** Counts the narrations started: an old one that is still winding down stops at its next step. */
  private run = 0
  /** Counts the starts: one overtaken by a stop or another start does nothing more. */
  private attempt = 0
  /** Told never mind, or to stay quiet, while the slides were still loading: they show, and wait for "carry on". */
  private holdOnceShown = false
  /**
   * "Can everyone see my slides?" passed: a yes, the quiet after it, or narration begun from it. A "no" clears it, so the
   * next start asks again: the question is the only sign of a share the platform refused.
   */
  private checked = false
  /** When it is due (0: not due), and the run of the turn that says it (0: none). */
  private canSeeAt = 0
  private asking = 0
  /** It went out, or was talked over as it went: the next line is its answer. */
  private canSeeSaid = false
  /** When its line had played to the end: the quiet that moves on counts from then. 0 until then. */
  private canSeeAsked = 0
  /** Narration took over while its window was open: until then, a "no" is still the answer to it. */
  private canSeeLate = 0
  /** When 'checking' began, and whether the owner was told it lasts. */
  private checkingSince = 0
  private checkingTold = false
  /**
   * A window the presenter opened with a question of its own, and until when; or after an answer (an offer), which lasts
   * until the room has been quiet for ms.
   */
  private window: { kind: WindowKind | OfferKind; until: number; opened: number; ms: number; over?: 'talk' | 'late'; passed?: boolean } | null = null
  /** The question that opens a window, as it goes out: talk over it is the answer to it. */
  private offering: 'carry_on' | OfferKind | null = null
  /**
   * What comes after an answer: whether its window has opened, whether the room was asked if there is anything else (or need
   * not be), and what was asked of the assistant. Null when no answer was given in this hold.
   */
  private after: { said: string; offered: boolean; asked: boolean } | null = null
  /** Slides narrated since the last question was answered; and those "Any questions so far?" was asked after, and how often. */
  private sinceAnswer = Infinity
  private readonly askedAfter = new Set<number>()
  private timesAsked = 0
  /** "Any questions so far?" was asked, and narration has not carried on; and whether the slides page says so. */
  private taking = false
  private takingShown = false
  /** When a command was last said by name, and whether it was a pause or a stop: only a move follows that without the name. */
  private commandAt = 0
  private commandHeld = false
  private everStarted = false
  /** The slides were asked for, or asked to stop, whatever came of it. */
  private everAsked = false
  /** Narration has begun since the last start: 'started' is told once per start, whatever began it. */
  private begun = false
  /** The slide narration last began a sentence of: null until the deck's first sentence. */
  private spoke: number | null = null
  /** A sentence of the presentation itself was said, not only of slides presented out of order. */
  private deckBegun = false
  private finished = false
  /** The owner's own pause stands (Decision 2a): only narration the owner starts lifts it, and a stop keeps it. */
  private ownerPaused = false
  /** When the share broke off or could not start, or 0: for againMs, "try again" means the slides, unless someone says stop. */
  private brokeAt = 0
  /** Something else was asked of it since: "carry on" may then be about that. */
  private askedSince = false
  /** Speech recognition is lost now; and the fixed line that says so is still to be said (once per loss). */
  private deafNow = false
  private deafPending = false
  /** When the camera page came back (for page_away), 0 while it is away. */
  private pageBackAt = 0
  /**
   * When the room last said something to the assistant by name, or a command, in questions after the last slide; or
   * when it could hear the room again, or its page came back: nobody could be heard talking to it meanwhile.
   */
  private lastActivity = Date.now()
  /** The idle stop under way (its number), from its line to the stop: 0 when none. Anything said to it calls it off. */
  private idling = 0
  private idles = 0
  /** The idle stop whose line is going out or playing: 0 when none (talk over it, or hearing lost, calls it off). */
  private idleLine = 0
  /** Lines to say once the session is free: a problem with the share said while an answer runs, say. */
  private readonly queued: string[] = []
  /** Of those, "That's the last slide.": true only until the next command. */
  private passing: string | null = null
  private readonly listeners: ((event: PresentationEvent) => void)[] = []
  private readonly timing: PresenterTiming
  private readonly lines: SlidesLines
  private readonly ticker: NodeJS.Timeout
  private readonly slides: readonly PresenterSlide[]

  constructor(private readonly opts: PresenterOptions) {
    this.slides = opts.slides
    this.timing = { ...PRESENTER_TIMING, ...opts.timing }
    this.lines = opts.lines ?? SLIDES_LINES
    const first = this.firstNarrated()
    const from = opts.from === undefined ? -1 : this.slides.findIndex(s => s.page === opts.from)
    this.resume = { i: from >= 0 ? from : first, k: 0 }
    this.furthest = this.resume.i
    this.ticker = setInterval(() => this.tick(), this.timing.tickMs)
    this.ticker.unref()
    // What the share says by itself: each has stopped or degraded the share already.
    opts.surface.on('stuck', () => this.shareProblem('stuck', this.lines.stuck))
    opts.surface.on('contested', () => this.shareProblem('contested', this.lines.problem))
    opts.surface.on('taken', () => this.shareProblem('share_failed', this.ownerPaused || opts.surface.barred ? this.lines.problem : this.lines.taken, 'Someone else started sharing their screen, so the share was stopped.'))
    opts.surface.on('failed', () => this.shareProblem('share_failed', this.ownerPaused || opts.surface.barred ? this.lines.problem : this.lines.ended))
    opts.surface.on('camera_suspect', () => this.emit('camera_suspect', 'The camera page dropped right after a share change: no more shares in this meeting.'))
  }

  // --- What the owner's side reads ----------------------------------------------------------------------------------

  /** Events for the owner's session (layer B forwards them as presentation events). */
  onEvent(fn: (event: PresentationEvent) => void): void {
    this.listeners.push(fn)
  }

  status(): PresenterStatus {
    const shown = this.view === null ? null : this.slides[this.view]
    return {
      state: this.state,
      slide: shown?.page ?? null,
      bookmark: this.slides[this.bookmark()]?.page ?? 0,
      ...(this.tour ? { tour: { slide: this.slides[(this.heard() ? this.following(this.resume.i) : null) ?? this.resume.i].page, then: this.mainDone() ? null : this.slides[this.bookmark()].page } } : {}),
      of: this.slides.length,
      title: shown?.title ?? null,
      held: this.state === 'held' ? (this.holding?.cause ?? null) : null,
      detour: this.inDetour() || this.tour !== null,
      share: this.opts.surface.state,
    }
  }

  /** Whether it is on its way to talk, since someone asked for the slides and nobody has held them since. */
  get goingOn(): boolean {
    return (this.state === 'starting' && !this.holdOnceShown) || this.state === 'checking' || this.state === 'narrating'
  }

  /** What the brain answers from (SlidesForBrain): the outline, and the slide on screen now. */
  forBrain(): SlidesForBrain {
    const outline = this.slides.map(s => ({ page: s.page, title: s.title, first: s.sentences[0] ?? '', onRequest: s.onRequest }))
    const notStarted = this.state === 'ready'
    const i = this.onScreen()
    if (i === null) return { outline, notStarted, current: null }
    const slide = this.slides[i]
    // The sentence narration was at on this slide: the one it carries on from (the one the question cut, its first
    // included), or the last one heard. Nothing while the slide is up but none of it has been said yet.
    const k = Math.min(this.resume.k, slide.sentences.length - 1)
    const begun = this.resume.k > 0 || this.spoke === i
    const saying = this.resume.i === i && begun && k >= 0 ? slide.sentences[k] : ''
    return {
      outline,
      notStarted,
      current: {
        page: slide.page,
        position: i + 1,
        of: this.slides.length,
        title: slide.title,
        script: slide.sentences.join(' '),
        text: slide.text,
        saying,
        before: i > 0 ? this.near(i - 1) : null,
        after: i + 1 < this.slides.length ? this.near(i + 1) : null,
      },
    }
  }

  /** A slide's page and title, for the brain. */
  private near(i: number): { page: number; title: string } {
    const slide = this.slides[i]
    return { page: slide.page, title: slide.title }
  }

  /** The slide on screen (its index), while the slides are shared; null otherwise. */
  private onScreen(): number | null {
    if (this.view === null) return null
    return this.state === 'narrating' || this.state === 'held' || this.state === 'qa' || this.state === 'checking' ? this.view : null
  }

  /** For a hand-off to the owner's session: "On screen: slide 5 (4th of 4 in this presentation), <title>.", or ''. */
  onScreenLine(): string {
    const i = this.onScreen()
    if (i === null) return ''
    const slide = this.slides[i]
    return `On screen: slide ${slide.page} (${placeIn(i + 1, this.slides.length)})${slide.title ? `, ${slide.title}` : ''}.`
  }

  /** How the brain's window folds the narration (Transcript.recent): every slide's but the one on screen. */
  collapse(name: string): { current: number | null; name: string; title: (page: number) => string } {
    const i = this.onScreen()
    const titles = new Map(this.slides.map(s => [s.page, s.title]))
    return { current: i === null ? null : this.slides[i].page, name, title: page => titles.get(page) ?? '' }
  }

  /** The slide the presentation carries on from: the next one when the bookmark's was heard in full. A tour keeps it. */
  private bookmark(): number {
    const { i } = this.main()
    return this.heard(this.main()) ? (this.nextNarrated(i) ?? i) : i
  }

  /** The bookmark: where the presentation itself is, whatever tour is under way. */
  private main(): NarrationTag {
    return this.outermost()?.back ?? this.resume
  }

  private outermost(): Tour | null {
    let { tour } = this
    while (tour?.outer) tour = tour.outer
    return tour
  }

  /** The last slide was presented, and it is on to questions, or was when a tour began or the slides were stopped. */
  private mainDone(): boolean {
    return this.outermost()?.qa || this.state === 'qa' || (!this.presenting() && this.finished && this.nextNarrated(this.main().i) === null && this.heard(this.main()))
  }

  /** The slide at a place was heard in full. A silent slide (hold only) has one part: its silence. */
  private heard(at: NarrationTag = this.resume): boolean {
    const slide = this.slides[at.i]
    return slide !== undefined && at.k >= Math.max(1, slide.sentences.length)
  }

  summary(): PresentationSummary {
    const reached = this.everStarted ? (this.slides[this.furthest]?.page ?? 0) : 0
    return { reached, of: this.slides.length, finished: this.finished }
  }

  get current(): PresenterState {
    return this.state
  }

  /** Narration has started at least once in this meeting: for the minutes' mention of the presentation. */
  get started(): boolean {
    return this.everStarted
  }

  // --- What the session tells it ----------------------------------------------------------------------------------

  /**
   * A line someone said, after the leave, cancel and page-away checks and before the attention rules. Returns the
   * command it carried out (for why_not_answered), or null for a line that is not one here: the session then reads it
   * as any other. awaiting: a window the session had open, in which a line needs no name. passes: the line is not for the
   * assistant, so the window an answer left stays open.
   */
  hear(text: string, ctx: { awaiting: boolean; passes?: boolean }): string | null {
    try {
      if (this.state === 'disposed') return null
      const mine = this.window && Date.now() < this.window.until ? this.window.kind : null
      if (this.offerOpen()) {
        const commands = slideCommands(text, { inWindow: true })
        if (!commands && ctx.passes) {
          this.window!.passed = true
          return null
        }
        this.shut()
        return commands && this.carryOut(commands)
      }
      // Narration took over from "Can everyone see my slides?" while its window was open: the first line after it may
      // still be its answer, and a plain "no" stops the slides. A question, or a line said to it, goes on to the
      // attention rules: "Alex, why can't I see the prices?" is about a slide.
      const late = this.canSeeLate > Date.now() && (this.state === 'narrating' || this.state === 'held')
      this.canSeeLate = 0
      if (late && !mine && lateNo(text)) {
        this.notSeen()
        return 'no to "can everyone see my slides", as the slides began'
      }
      if (mine) {
        // Any line closes the window, as the session's does.
        const { window } = this
        this.window = null
        const seen = mine === 'can_see' && this.state === 'checking' ? windowReply(text, 'can_see') : null
        if (seen === 'wait') {
          this.waitToSee()
          return 'wait, to "can everyone see my slides"'
        }
        if (seen) {
          if (seen === 'no') this.notSeen()
          else this.beginNarration()
          return `${seen} to "can everyone see my slides"`
        }
        const reply = mine === 'carry_on' && this.state === 'held' ? windowReply(text) : null
        if (reply) {
          if (reply === 'yes' && this.ownerPaused) this.say(this.lines.waitForOwner)
          else if (reply === 'yes') this.carryOn()
          else this.holdAs('asked')
          return `${reply} to "shall I carry on"`
        }
        // Talk that went on over the question, or past its time, and is neither an answer nor said to it: the talk goes on,
        // and the question is asked again after it. A question in it is one of theirs once its time was up.
        if (mine === 'carry_on' && window?.over && this.state === 'held' && (window.over === 'late' || !/\?\s*$/.test(text)) && attention(text) === 'no_name' && !slideCommands(text, { inWindow: true })) {
          if (this.holding) this.holding.asked = false
          return 'talk over "shall I carry on"'
        }
      }
      // The share broke off, and it is asked to try again.
      const broke = this.idle() && Date.now() - this.brokeAt < this.timing.againMs
      if (broke) {
        const how = attention(text)
        const wanted = ctx.awaiting || how === 'asked' || how === 'nothing_asked' ? slidesAgain(text) : null
        // "Priya, can you try again? Alex, one moment." asks nothing of it.
        if (wanted === 'again' ? ctx.awaiting || how === 'asked' : wanted === 'carry_on' && !this.askedSince) return this.command({ kind: 'start' }, 'room')
        if (ctx.awaiting || how === 'asked') this.askedSince = true
      }
      // Nobody has asked for the slides yet, or they broke off: "Alex started the presentation" can't be about what happened.
      const named = slideCommands(text) ?? (broke || (this.idle() && !this.everAsked) ? slidesStartMisheard(text) : null)
      const commands = named ?? slideCommands(text, { inWindow: true })
      if (!commands) return null
      // Without the name: in a window, or a move straight after a command said with it.
      const second = Date.now() - this.commandAt < this.timing.secondCommandMs && commands.every(c => (this.commandHeld ? MOVES : SECOND).has(c.kind))
      if (!named && !ctx.awaiting && mine === null && !second) return null
      const done = this.carryOut(commands)
      if (named && done) {
        this.commandAt = Date.now()
        this.commandHeld = named.some(c => c.kind === 'pause' || c.kind === 'stop')
      }
      return done
    } catch (err) {
      this.fault('a line', err)
      return null
    }
  }

  /**
   * A line in the window an answer left open, or in "Any questions so far?": what it said when it asks nothing ("No, that's
   * all.", "Hold on.", "Thanks."), or null for any other line. Before "never mind" is read, which "that's fine" may be too.
   */
  reply(text: string): string | null {
    try {
      const window = this.offerOpen()
      if (!window) return null
      const kind = window.kind as OfferKind
      const reply = offerReply(text, kind)
      if (!reply) return null
      // "Priya, is that what we pay now?" "No.": the window goes on.
      if (window.passed && reply === 'done' && offerToSomeone(text)) return 'nothing, as people talk to each other'
      const waits = this.holding?.cause === 'question' || this.holding?.cause === 'questions'
      this.shut()
      if (reply === 'nothing') {
        // "Thanks.": it asks nothing more, but gives them the time all the same.
        if (this.after) this.after.asked = true
        this.openOffer(kind, window.passed)
        return 'nothing asked, after an answer'
      }
      if (reply === 'wait') {
        // "Not yet." to "shall I carry on?" holds the slides, as it does after side talk. The question needs no name.
        if (kind === 'anything_else') this.holdAs('asked')
        this.openOffer('invited')
        return 'wait, there may be a question'
      }
      // Held for another reason (a pause, a slide out of order), only "carry on" carries on, with "thanks" before it too.
      if (!waits) return offerCarriesOn(text) ? this.command({ kind: 'resume' }, 'room') : 'no more questions'
      this.carryOn()
      return 'no more questions'
    } catch (err) {
      this.fault('a reply', err)
      return null
    }
  }

  /** "Alex, never mind, carry on.": what it was doing is stopped already, and the slides carry on. Null with none under way. */
  goOn(): string | null {
    try {
      return this.idle() || this.state === 'disposed' ? null : this.command({ kind: 'resume' }, 'room')
    } catch (err) {
      this.fault('carrying on', err)
      return null
    }
  }

  /**
   * Narration must stop: set before the session stops the turn, so the place it stopped at is kept. talk: talked over;
   * question: a line said to the assistant (said) is answered; asked: "never mind"; page_away: the camera page dropped.
   */
  hold(cause: HoldCause, said = ''): void {
    if (cause === 'question') this.sinceAnswer = 0
    if (this.state === 'qa') {
      // Nothing is held in questions after the last slide. A question, or "never mind", is something said to it; the
      // page going calls off an idle stop under way, since it can't speak (its clock starts again once the page is back).
      // Talk over the idle line stops it (the session stops the turn): the room has not heard how to bring the slides
      // back, so they stay up, and the two minutes start again.
      if (cause === 'question' || cause === 'asked') this.active()
      else if (cause === 'page_away') this.idling = 0
      else if (cause === 'talk' && this.idling && this.idleLine === this.idling) this.active()
      return
    }
    // Talking over the presenter's own question is the answer to it: its window decides. Talked over as it goes out, the
    // question counts as asked, and its window opens now, so the line that cut it is read as the answer.
    if (cause === 'talk' && this.state === 'checking') {
      if (this.asking && this.asking === this.run && !this.canSeeSaid) this.openCanSee()
      return
    }
    if (cause === 'talk' && this.window && Date.now() < this.window.until) return
    if (cause === 'talk' && this.state === 'held' && this.offering) {
      const kind = this.offering
      this.offering = null
      if (kind === 'carry_on') this.openCarryOn('talk')
      else this.openOffer(kind)
      return
    }
    if (cause === 'asked' && this.state === 'starting') this.holdOnceShown = true
    // A question in 'checking' is answered, and held: the check question comes after it (carryOn).
    if (this.state !== 'narrating' && this.state !== 'held' && this.state !== 'checking') return
    // Hearing is back, and it has asked "Shall I carry on?": a question then holds it as it does after any talk.
    if (cause === 'question' && this.holding?.cause === 'deaf' && !this.deafNow) this.holding.cause = 'talk'
    this.holdAs(cause)
    if (cause !== 'question' && cause !== 'asked') return
    // The answer is still to come; after it, the room has time for the next question (afterAnswer).
    this.shut()
    this.after = cause === 'question' ? { said, offered: false, asked: false } : null
  }

  /**
   * A line said to the assistant by name that asks nothing, or only calls it ("Thanks, Alex.", "Alex?"): in questions
   * after the last slide, something said to it, as a question is. The idle clock starts again, and an idle stop under
   * way is called off.
   */
  addressed(): void {
    if (this.state === 'qa') this.active()
  }

  /** Something was said to the assistant in questions after the last slide: the idle clock starts again. */
  private active(): void {
    this.lastActivity = Date.now()
    this.idling = 0
  }

  /** A narration line the meeting did not hear to the end: narration resumes at that sentence. */
  cut(tag: NarrationTag): void {
    if (tag.i === this.resume.i && tag.k < this.resume.k) this.resume = { i: tag.i, k: tag.k }
    // Said before a tour began: the place it goes back to.
    for (let { tour } = this; tour; tour = tour.outer) {
      if (tag.i === tour.back.i && tag.k < tour.back.k && tag.i !== this.resume.i) tour.back = { i: tag.i, k: tag.k }
    }
  }

  /** Speech recognition was lost (false) or is back (true). It never talks on when it can't hear "please leave". */
  hearing(on: boolean): void {
    if (on === !this.deafNow) return
    this.deafNow = !on
    if (!on) {
      this.emit('deaf', "Speech recognition can't hear the meeting, so the slides are paused.")
      // In questions, an idle stop under way is called off: nobody can be heard talking to it now. Its line stops at
      // once, since it never talks on while it can't hear. The two minutes start again once it can (below).
      if (this.state === 'qa' && this.idling) {
        if (this.idleLine === this.idling) this.opts.host.interrupt()
        this.idling = 0
      }
      if (this.state === 'narrating') {
        // Held at once, so nothing more goes out; and what went out already would play on, so the page is stopped at the
        // end of the sentence it plays now.
        this.deafPending = true
        this.holdAs('deaf')
        this.turn(signal => this.deafStop(signal))
      } else if (this.state === 'held' || this.state === 'checking') this.holdAs('deaf')
      return
    }
    this.deafPending = false
    // In questions, nobody could be heard talking to it meanwhile: the two minutes start again.
    if (this.state === 'qa') this.lastActivity = Date.now()
  }

  /** The camera page came back (after any repeat of the consent line). */
  pageBack(): void {
    this.pageBackAt = Date.now()
    // In questions, what was said while the page was away was not heard: the two minutes start again.
    if (this.state === 'qa') this.lastActivity = Date.now()
  }

  /** The meeting is over for the presenter: the share is blanked and revoked, with no call to Recall. */
  dispose(): void {
    if (this.state === 'disposed') return
    this.state = 'disposed'
    this.run++
    this.attempt++
    clearInterval(this.ticker)
    try {
      this.opts.surface.close()
    } catch (err) {
      console.error(`[slides] bot ${this.opts.botId ?? '-'}: closing the share failed (${errorKind(err)})`)
    }
  }

  // --- The owner's controls -----------------------------------------------------------------------------------------

  /** One of the owner's actions (slides_control, npm run slides -- control): at once, without the name. */
  owner(action: OwnerAction, slide?: number): { ok: boolean; note: string } {
    try {
      if (this.state === 'disposed') return { ok: false, note: 'The meeting is over.' }
      if (!OWNER_ACTIONS.includes(action)) return { ok: false, note: `Unknown action: use one of ${OWNER_ACTIONS.join(', ')}.` }
      if (action === 'goto') {
        if (typeof slide !== 'number' || !Number.isInteger(slide)) return { ok: false, note: 'goto needs a slide number.' }
        const i = this.slides.findIndex(s => s.page === slide)
        if (i < 0) return { ok: false, note: `Slide ${slide} is not in this meeting: it is excluded, or not in the script.` }
      }
      if (action === 'end') {
        const was = this.state
        if (was === 'ended') return { ok: true, note: 'The presentation had ended already.' }
        // It never talks while it can't hear "please leave": the share just stops.
        const quiet = was === 'ready' || was === 'stopped' || this.mute() === 'deaf'
        void this.stopFlow('end', { quiet }).catch(err => this.fault('ending', err))
        return { ok: true, note: 'The presentation is over for this meeting: the room can no longer restart it.' }
      }
      if (action === 'wrap_up') {
        if (!this.presenting()) return { ok: false, note: this.nothingNote() }
        const last = this.lastNarrated()
        this.opts.host.interrupt()
        this.quitTours()
        this.resume = { i: last, k: 0 }
        this.narrateFrom({ prefix: this.lines.wrapUp })
        return this.mutedNote(false) ?? { ok: true, note: 'Jumping to the last slide.' }
      }
      if (action === 'pause') {
        if (this.state === 'qa') return { ok: true, note: 'The last slide is up, for questions: there is nothing to pause.' }
        if (!this.presenting() && this.state !== 'checking') return { ok: false, note: this.nothingNote() }
        if (this.state === 'narrating') this.opts.host.interrupt()
        this.holdAs('owner')
        this.ownerPaused = true
        return { ok: true, note: 'Paused. Only you can resume it.' }
      }
      if (action === 'backup' && !this.backups().length) return { ok: false, note: 'There are no backup slides (on-request: yes) in this meeting.' }
      const command: SlideCommand = action === 'goto' ? { kind: 'goto', slide: slide! } : { kind: action }
      const view = this.view
      const done = this.command(command, 'owner')
      if (!done) return { ok: false, note: `Not now: the presentation is ${this.state === 'narrating' ? 'under way' : STATE_WORDS[this.state]}.` }
      // Only a resume or a move waits for it to talk again: a start or a stop is done as it is.
      const moves = action === 'resume' || action === 'next' || action === 'back' || action === 'goto' || action === 'restart' || action === 'backup'
      return (moves ? this.mutedNote(action === 'resume', view) : null) ?? { ok: true, note: `Done: ${done}.` }
    } catch (err) {
      this.fault('an owner action', err)
      return { ok: false, note: 'It failed: see the service log.' }
    }
  }

  /** Why an owner's action that needs a presentation under way was refused. */
  private nothingNote(): string {
    return `Nothing is being presented: it is ${STATE_WORDS[this.state]}.`
  }

  // --- Commands ---------------------------------------------------------------------------------------------------

  /** Whether nothing is being presented: not started, stopped, or ended. */
  private idle(): boolean {
    return this.state === 'ready' || this.state === 'stopped' || this.state === 'ended'
  }

  /** Whether there are slides to move: loading, narrated, held or in questions. */
  underWay(): boolean {
    return !this.idle() && this.state !== 'disposed'
  }

  /** Whether a share is up and narration is under way, held or in questions. */
  private presenting(): boolean {
    return this.state === 'narrating' || this.state === 'held' || this.state === 'qa'
  }

  /** Nothing is being presented, yet a share is up, or being asked for: it is stopped. Whether there was one. */
  private stopStray(): boolean {
    const { state } = this.opts.surface
    if (state !== 'loaded' && state !== 'requested') return false
    void this.shared(() => this.opts.surface.stop(), undefined)
    return true
  }

  /** The slide a move goes to, by index: null when there is none that way, -1 for a number the meeting doesn't have. */
  private target(command: SlideCommand): number | null {
    const at = this.view ?? this.resume.i
    // Back from the first backup slide to the deck's last one, and "next slide": the backup slides under way.
    if (command.kind === 'next' && this.inDetour() && this.tour?.all && !this.slides[at].onRequest && this.nextNarrated(at) === null) return this.resume.i
    if (command.kind === 'next') return this.aside() || !this.tour ? this.slideAfter(this.aside() ? at : this.resume.i) : this.following(this.resume.i)
    if (command.kind === 'back') return this.slideBefore(at)
    if (command.kind === 'goto' || command.kind === 'start') return this.indexOf(command.slide!)
    return at
  }

  private indexOf(slide: number | 'last'): number {
    return slide === 'last' ? this.lastNarrated() : this.slides.findIndex(s => s.page === slide)
  }

  /** "I don't have slide 40 to show.": what was asked is not done, any of it. */
  private noSlide(slide: number | 'last'): string {
    this.say(`I don't have slide ${slide} to show.`)
    return `slide ${slide} is not in this meeting`
  }

  /** Carries out what one line asked for: a command, or two said together. Null when none of it is one in this state. */
  private carryOut(commands: readonly SlideCommand[]): string | null {
    this.forget()
    // "Next backup slide", from a slide of the deck: the first of them.
    if (this.presenting() && !this.slides[this.view ?? this.resume.i].onRequest && commands.some(c => c.kind === 'next' && c.backup)) {
      const [first] = this.backups()
      if (first === undefined) {
        this.say(this.lines.noBackup)
        return 'the next backup slide (there are none)'
      }
      commands = commands.map(c => (c.kind === 'next' && c.backup ? { kind: 'goto', slide: this.slides[first].page } : c))
    }
    const loading = this.state === 'starting' || this.state === 'checking'
    if (commands.length === 2 && (this.presenting() || loading)) {
      const [first, second] = commands
      // "Next slide, and walk us through it.", "Go to slide 24 and start this slide again.": that slide is presented, with no
      // "Here's slide 24." and no wait.
      if ((second.kind === 'present' || second.kind === 'restart') && (first.kind === 'next' || first.kind === 'back' || first.kind === 'goto')) {
        const i = this.target(first)
        return i === null || i === -1 ? this.command(first, 'room') : this.command({ kind: 'present', slide: this.slides[i].page }, 'room')
      }
      const move = commands.find(c => MOVES.has(c.kind))!
      const other = commands.find(c => c.kind === 'pause' || c.kind === 'resume')
      if (other) {
        const i = this.target(move)
        if (i === -1) return this.noSlide((move as { slide: number }).slide)
        // No slide that way: only the pause, or the carry on, and it says so.
        if (i === null) {
          const did = this.command(other, 'room')
          if (loading || this.ownerPaused) return did
          const said = this.nowhere(move.kind as 'next' | 'back', false)
          return did ? `${did}, then ${said}` : said
        }
        if (loading) {
          // Nothing is narrated yet: it is to begin there, now or once someone says carry on.
          this.beginAt(i)
          if (other.kind === 'resume') this.command(other, 'room')
          else if (this.state === 'starting') this.holdOnceShown = true
          else this.holdAs('asked')
        } else if (other.kind === 'pause') this.pauseAt(i)
        else this.goOnFrom(i)
        return `${other.kind === 'pause' ? 'pause' : 'carry on'} at slide ${this.slides[i].page}`
      }
    }
    const done = commands.map(c => this.command(c, 'room')).filter(d => d !== null)
    return done.length ? done.join(', then ') : null
  }

  /** "Pause and go back one slide.": slide i is shown, and narration waits for "carry on". */
  private pauseAt(i: number): void {
    const way = this.way(i)
    if (this.state === 'narrating') this.opts.host.interrupt()
    if (this.state !== 'qa') this.holdAs('asked')
    // Behind the bookmark, or a backup slide: narration carries on from the bookmark, as it does after any slide out of order.
    if (way === 'aside') {
      this.quitSingle()
      return this.detour(i, false)
    }
    if (way === 'ahead') this.quitTours()
    this.resume = { i, k: 0 }
    void this.showSlide(i).catch(err => this.fault('showing a slide', err))
  }

  /** "Go to slide six and carry on.": narration goes on from slide i, whichever way it is. A backup slide's is only its own. */
  private goOnFrom(i: number): void {
    if (this.slides[i].onRequest) return this.present(i, false)
    this.quitTours()
    if (this.ownerPaused) {
      // Out of a tour that began in questions: it is the presentation the owner has paused now, and resumes.
      if (this.state === 'qa') {
        this.state = 'held'
        this.holding = { cause: 'owner', since: Date.now(), asked: false, told: false, fromCheck: false }
      }
      this.say(this.lines.waitForOwner)
    }
    this.move(i, false)
  }

  /** Before narration begins (the slides are loading, or the check question is out), it is to begin at slide i. */
  private beginAt(i: number): void {
    // A backup slide is one out of order: the presentation keeps its place.
    if (!this.slides[i].onRequest || i === this.main().i) this.tour = null
    else if (!this.tour?.all || !this.tour.list.includes(i)) this.tour = { list: [i], all: false, back: this.main(), outer: null, qa: this.mainDone() }
    this.resume = { i, k: 0 }
    // The check question still waits for its answer: the room sees another slide, or still none.
    if (this.state === 'checking' && this.canSeeSaid) this.waitToSee()
    if (this.state === 'checking') void this.showSlide(i).catch(err => this.fault('showing a slide', err))
  }

  /** The same for slides out of order: the bookmark is kept, as it is once narration has begun. */
  private beginTour(list: readonly number[], all: boolean): void {
    const [back, qa] = [this.main(), this.mainDone()]
    this.beginAt(list[0])
    this.tour = { list, all, back, outer: null, qa }
  }

  /** Carries out a command, from the room or the owner. What it did, or null when it is no command in this state. */
  private command(command: SlideCommand, by: 'room' | 'owner'): string | null {
    const owner = by === 'owner'
    this.forget()
    if (this.state === 'qa') this.active()
    switch (command.kind) {
      case 'start': {
        const from = command.slide === undefined ? null : this.indexOf(command.slide)
        if (this.state === 'ended' && !owner) {
          this.say(this.lines.waitForOwner)
          return 'start (refused: the owner ended the presentation)'
        }
        // A stop keeps the owner's pause: the room may stop the slides, but not start narration again.
        if ((this.state === 'stopped' || this.state === 'ready') && this.ownerPaused && !owner) {
          this.say(this.lines.waitForOwner)
          return 'start (refused: paused by the owner)'
        }
        if (from === -1) return `start (${this.noSlide(command.slide!)})`
        this.holdOnceShown = false
        // A tour that was asked for, of which nothing was heard (the share failed, say): the presentation itself.
        if (from === null && this.idle() && this.tour && !this.tour.begun && this.resume.i === this.tour.list[0] && this.resume.k === 0) this.quitTours()
        if (from !== null) {
          const page = this.slides[from].page
          if (this.presenting()) this.goOnFrom(from)
          else if (!this.idle()) this.beginAt(from)
          else if (this.slides[from].onRequest && from !== this.main().i) this.startAside([from], false, owner)
          else {
            this.tour = null
            this.resume = { i: from, k: 0 }
            this.startFlow()
          }
          return `start at slide ${page}`
        }
        // Held, a start is "carry on": what holds it may be "stay quiet", and it would say nothing otherwise.
        if (this.state === 'held' && !owner) return this.command({ kind: 'resume' }, by)
        if (this.state !== 'ready' && this.state !== 'stopped' && this.state !== 'ended') return owner ? null : 'start (presenting already)'
        this.startFlow()
        return 'start'
      }
      case 'stop': {
        this.brokeAt = 0
        this.everAsked = true
        if (this.idle()) {
          if (this.stopStray()) return 'stop (a share that was still up)'
          return owner ? null : 'stop (nothing shared)'
        }
        // The owner's stop while it can't hear "please leave": the share just stops, with nothing said.
        void this.stopFlow(by, { quiet: owner && this.mute() === 'deaf' }).catch(err => this.fault('stopping', err))
        return 'stop'
      }
      case 'pause': {
        if (this.state === 'held' && this.holding?.cause === 'owner') return 'pause (paused by the owner already)'
        if (this.state !== 'narrating' && this.state !== 'held' && this.state !== 'checking') return null
        this.holdAs('asked')
        return 'pause'
      }
      case 'resume': {
        if (this.state === 'starting' && this.holdOnceShown) {
          this.holdOnceShown = false
          return 'carry on'
        }
        if (this.state === 'checking') {
          this.beginNarration()
          return 'carry on'
        }
        if (this.state !== 'held') return this.state === 'narrating' || this.state === 'qa' ? 'carry on (nothing held)' : null
        if (this.ownerPaused && !owner) {
          this.say(this.lines.waitForOwner)
          return 'carry on (refused: paused by the owner)'
        }
        this.carryOn()
        return 'carry on'
      }
      case 'next': {
        if (!this.presenting()) return null
        const aside = this.aside()
        // In order, as narration goes, past the backup slides. After a backup slide comes the next backup slide.
        const to = this.target(command)
        if (to === null) return this.nowhere('next', owner)
        if (aside) {
          this.quitSingle()
          if (to === this.resume.i && this.state !== 'qa') {
            if (this.ownerPaused && !owner) {
              // Back on the bookmark's slide, still held: only the owner resumes.
              void this.showSlide(to).catch(err => this.fault('showing a slide', err))
              return 'next (back at the bookmark, paused by the owner)'
            }
            // Heard to its end ("Any questions so far?"), it is the slide after the one on screen all the same: shown, not passed over.
            if (this.heard()) {
              this.detour(to, owner)
              return 'next (back at the bookmark)'
            }
            this.carryOn({ silent: true })
            return 'next (back at the bookmark)'
          }
          this.detour(to, owner)
          return 'next'
        }
        this.move(to, owner)
        return 'next'
      }
      case 'back': {
        if (!this.presenting()) return null
        const to = this.target(command)
        if (to === null) return this.nowhere('back', owner)
        this.quitSingle()
        this.detour(to, owner)
        return 'back'
      }
      case 'goto': {
        const loading = this.state === 'starting' || this.state === 'checking'
        if (!this.presenting() && !loading) return null
        const i = this.indexOf(command.slide)
        if (i < 0) return `go to slide ${command.slide} (${this.noSlide(command.slide)})`
        const page = this.slides[i].page
        if (loading) {
          this.beginAt(i)
          return `start at slide ${page}`
        }
        if (this.way(i) !== 'aside') this.present(i, owner)
        else {
          this.quitSingle()
          this.detour(i, owner)
        }
        return `go to slide ${page}`
      }
      case 'restart': {
        if (!this.presenting()) return null
        this.present(this.view ?? this.resume.i, owner)
        return 'restart the slide'
      }
      case 'present': {
        const i = command.slide === undefined ? null : this.indexOf(command.slide)
        if (this.idle()) {
          // "Alex, present slide 24.", with nothing shared: the share starts for it, as "start from slide 24" does.
          if (command.slide === undefined) return null
          if (i === -1) return `present slide ${command.slide} (${this.noSlide(command.slide)})`
          if (!this.slides[i!].onRequest && !this.mainDone() && i! >= this.main().i) return this.command({ kind: 'start', slide: command.slide }, by)
          return this.startAside([i!], false, owner) ?? `present slide ${this.slides[i!].page}`
        }
        if (i === -1) return `present slide ${command.slide} (${this.noSlide(command.slide!)})`
        if (!this.presenting()) {
          // Still loading: it begins there. "Walk us through it" is to begin.
          if (i === null) return this.command({ kind: 'resume' }, by) && 'present the slide'
          if (!this.slides[i].onRequest && !this.mainDone() && i >= this.main().i) {
            this.beginAt(i)
            return `start at slide ${this.slides[i].page}`
          }
          this.beginTour([i], false)
          return `present slide ${this.slides[i].page}`
        }
        const at = i ?? this.view ?? this.resume.i
        const way = this.way(at)
        if (this.ownerPaused && !owner && (way === 'on' || way === 'ahead')) this.say(this.lines.waitForOwner)
        this.present(at, owner)
        return `present slide ${this.slides[at].page}`
      }
      case 'backup': {
        const loading = this.state === 'starting' || this.state === 'checking'
        // "The rest of the slides", with main slides still to come: those. One slide out of order is over then.
        if (command.rest && this.presenting()) this.quitSingle()
        if (command.rest && loading && !this.mainDone()) {
          if (this.tour) {
            const at = this.main()
            this.beginAt(at.i)
            this.resume = at
          }
          return this.command({ kind: 'resume' }, by) ?? 'carry on'
        }
        if (command.rest && !this.mainDone() && !this.tour) return this.command({ kind: this.idle() ? 'start' : 'resume' }, by)
        const all = this.backups()
        if (!all.length) {
          this.say(this.lines.noBackup)
          return 'the backup slides (there are none)'
        }
        if (this.tour?.all && (this.presenting() || loading)) {
          if (this.state === 'held') return this.command({ kind: 'resume' }, by)
          return 'the backup slides (presenting them already)'
        }
        const left = command.rest ? all.filter(i => !this.presented.has(i)) : all
        const list = left.length ? left : all
        const done = 'the backup slides'
        if (this.idle()) return this.startAside(list, true, owner) ?? done
        if (loading) {
          this.beginTour(list, true)
          return done
        }
        if (this.ownerPaused && !owner) {
          this.say(this.lines.waitForOwner)
          return `${done} (refused: paused by the owner)`
        }
        this.startTour(list, true)
        this.narrateFrom({ prefix: owner ? this.lines.backup : undefined })
        return done
      }
    }
  }

  /** Narration moves on to slide i, from its start; the slides between are not narrated. */
  private move(i: number, owner: boolean): void {
    if (this.state === 'narrating' || owner) this.opts.host.interrupt()
    this.resume = { i, k: 0 }
    if (!this.tour) this.furthest = Math.max(this.furthest, i)
    // The room may move the slides while the owner has paused them, but only the owner resumes.
    if (this.ownerPaused && !owner) {
      void this.showSlide(i).catch(err => this.fault('showing a slide', err))
      return
    }
    this.narrateFrom({ prefix: owner ? `Moving to slide ${this.slides[i].page}.` : undefined })
  }

  /** Slide i is shown out of order, the bookmark kept: "Here's slide N.", then held until "carry on". */
  private detour(i: number, owner: boolean): void {
    this.taking = false
    if (this.state === 'narrating' || owner) this.opts.host.interrupt()
    const finished = this.state === 'qa'
    if (!finished) this.holdAs(this.holding?.cause === 'owner' ? 'owner' : 'detour')
    const page = this.slides[i].page
    const line = owner ? `Moving to slide ${page}.` : `Here's slide ${page}.`
    const work = async (signal: AbortSignal) => {
      await this.showSlide(i)
      if (signal.aborted) return
      // It can't hear "please leave", or has no page: the slide is shown in silence.
      if (this.deafPending) return this.deafStop(signal)
      if (!this.mute()) await this.opts.host.say(line, signal)
    }
    this.turn(work)
  }

  /**
   * Where slide i is from here. again: narration is at it, so it starts again. on: narration moves on to it, in the
   * tour of the backup slides. ahead: narration of the deck moves on to it, and any tour is over. aside: a backup slide,
   * one behind the bookmark, or any slide once the last one has been presented: the bookmark stays.
   */
  private way(i: number): 'again' | 'on' | 'ahead' | 'aside' {
    if (i === this.resume.i && this.state !== 'qa') return 'again'
    if (this.tour?.all && this.tour.list.indexOf(i) > this.tour.list.indexOf(this.resume.i)) return 'on'
    return this.slides[i].onRequest || this.mainDone() || i < this.main().i ? 'aside' : 'ahead'
  }

  /** Speaks slide i's script from its start: in its place in the deck or the tour, or as a tour of its own. */
  private present(i: number, owner: boolean): void {
    const way = this.way(i)
    if (way === 'on' || way === 'ahead') {
      if (way === 'ahead') this.quitTours()
      return this.move(i, owner)
    }
    if (this.ownerPaused && !owner) {
      // The room may show the slide, but only the owner starts narration again.
      void this.showSlide(i).catch(err => this.fault('showing a slide', err))
      this.say(this.lines.waitForOwner)
      return
    }
    this.opts.host.interrupt()
    if (way === 'again') this.resume = { i, k: 0 }
    else this.startTour([i], false)
    // The slide is on screen already: the room hears that it starts again, not that it moves.
    this.narrateFrom({ prefix: owner ? `Going through slide ${this.slides[i].page} again.` : undefined })
  }

  /** There is no slide that way: said, with how to see the backup slides once the deck is done. The owner has the note. */
  private nowhere(to: 'next' | 'back', owner: boolean): string {
    const backup = this.slides[this.aside() ? (this.view ?? this.resume.i) : this.resume.i].onRequest
    if (!owner) {
      const line = to === 'back' ? this.lines.firstSlide : backup ? this.lines.lastBackup : this.lines.lastSlide
      const backups = to === 'next' && !backup ? this.backups() : []
      const more = backups.length ? `${line} ${this.backupsLine(backups)}` : line
      // Narration goes on after it: what was said to it held the slides as talk over them. With the slide heard to its
      // end, the line comes before what follows it: the next slide, or questions.
      if (this.state === 'narrating' || (this.state === 'held' && this.holding?.cause === 'talk' && !this.inDetour())) {
        this.narrateFrom(this.heard() ? { prefix: more, before: true } : { prefix: line })
      } else {
        const waits = this.queued.length
        this.say(more)
        if (this.queued.length > waits) this.passing = more
      }
    }
    return to === 'back' ? 'back (the first slide)' : backup ? 'next (the last backup slide)' : 'next (the last slide)'
  }

  /** Another command came first: a line still waiting to say that there is no slide that way is no longer true. */
  private forget(): void {
    const at = this.passing === null ? -1 : this.queued.indexOf(this.passing)
    if (at >= 0) this.queued.splice(at, 1)
    this.passing = null
  }

  /** "There are four backup slides: say "Alex, present the backup slides", or "Alex, go to slide 22"." */
  private backupsLine(backups: readonly number[]): string {
    const { name } = identity
    const { page } = this.slides[backups[0]]
    if (backups.length === 1) return `There's one backup slide: say "${name}, present slide ${page}".`
    return `There are ${COUNTS[backups.length] ?? backups.length} backup slides: say "${name}, present the backup slides", or "${name}, go to slide ${page}" for the first one.`
  }

  // --- Tours --------------------------------------------------------------------------------------------------------

  /** A tour begins, its first slide from the start. What narration was at is kept. The caller narrates. */
  private startTour(list: readonly number[], all: boolean): void {
    // First what is playing stops, and says how far the room heard it: that is the place to go back to.
    if (this.presenting()) this.opts.host.interrupt()
    if (all) this.quitTours()
    else this.quitSingle(true)
    this.tour = { list, all, back: this.resume, outer: this.tour, qa: !this.tour && this.mainDone() }
    this.resume = { i: list[0], k: 0 }
  }

  /** The same with nothing shared: the share starts for it. What it says instead, when only the owner may start. */
  private startAside(list: readonly number[], all: boolean, owner: boolean): string | null {
    if (!owner && (this.ownerPaused || this.state === 'ended')) {
      this.say(this.lines.waitForOwner)
      return `start (refused: ${this.ownerPaused ? 'paused by the owner' : 'the owner ended the presentation'})`
    }
    this.startTour(list, all)
    this.startFlow()
    return null
  }

  /**
   * The tour under way is over before its end: narration is back at the place it left, held as a slide out of order, or
   * in questions when it began there.
   */
  private quitTour(): void {
    const { tour } = this
    if (!tour) return
    if (this.state === 'narrating') this.opts.host.interrupt()
    this.resume = tour.back
    this.tour = tour.outer
    if (tour.qa && this.presenting()) this.backToQuestions()
    else this.holdAs('detour')
  }

  private quitTours(): void {
    while (this.tour) this.quitTour()
  }

  /**
   * One slide's narration is over when another slide is asked for: "carry on" then goes on with the presentation. Not
   * while the owner has it paused, unless anyway: the owner's resume goes on with it.
   */
  private quitSingle(anyway = false): void {
    while (this.tour && !this.tour.all && (anyway || !this.ownerPaused)) this.quitTour()
  }

  /** Questions again, after a tour that began in them: the presentation finished before it. */
  private backToQuestions(): void {
    this.run++
    this.state = 'qa'
    this.holding = null
    this.shut()
    this.after = null
    this.taking = false
    this.lastActivity = Date.now()
  }

  /** Whether the next slide is counted from the one on screen, not from narration's place. */
  private aside(): boolean {
    return this.inDetour() || this.state === 'qa' || this.tour?.all === false
  }

  // --- Starting and stopping ---------------------------------------------------------------------------------------

  /** Shares the slides from the bookmark: the consent line first, then the line, the share, and the check question. */
  private startFlow(): void {
    const attempt = ++this.attempt
    this.everAsked = true
    // Only the owner gets here while the owner's pause stands: the room's start is refused.
    this.ownerPaused = false
    this.brokeAt = 0
    this.state = 'starting'
    this.holdOnceShown = false
    this.holding = null
    this.taking = false
    this.shut()
    this.after = null
    this.canSeeLate = 0
    this.begun = false
    void (async () => {
      // The consent line always comes first, and nothing is said over an answer.
      while (!this.opts.host.free() || this.deafNow) {
        await sleep(this.timing.tickMs)
        if (attempt !== this.attempt || this.state !== 'starting') return
      }
      this.normalise()
      if (this.state !== 'starting') return
      // Said as the share is asked for: loading can take a few seconds.
      const sharing = this.turn(signal => this.opts.host.say(this.lines.sharing, signal).then(() => {}))
      const at = this.resume.i
      const outcome = await this.shared<StartOutcome>(() => this.opts.surface.start(at, this.neighbours(at)), 'failed')
      await sharing
      if (attempt !== this.attempt || this.state !== 'starting') {
        // Stopped meanwhile: a share that came up all the same goes, unless a newer start is asking for it.
        if (outcome === 'loaded' && this.idle()) this.stopStray()
        return
      }
      if (outcome === 'loaded') {
        this.view = at
        this.markShown(at, true)
        // "Go to page four." came while they loaded.
        if (this.resume.i !== at) void this.showSlide(this.resume.i).catch(err => this.fault('showing a slide', err))
        if (this.checked && !this.holdOnceShown) return this.beginNarration()
        this.toCheck()
        if (this.holdOnceShown) this.holdAs('asked')
        return
      }
      this.state = this.everStarted ? 'stopped' : 'ready'
      const failure: Record<Exclude<StartOutcome, 'loaded'>, [PresentationEventKind, string, string]> = {
        failed: ['share_failed', this.lines.shareFailed, 'The meeting refused the screen share.'],
        not_loading: ['not_loading', this.lines.notLoading, 'The slides page did not load within 20 s, so the share was stopped.'],
        rate_limited: ['rate_limited', this.lines.rateLimited, 'The share was asked for too often in a short time.'],
        disabled: ['share_failed', this.lines.rateLimited, 'Sharing is off for this meeting after an earlier problem.'],
      }
      const [event, line, note] = failure[outcome]
      this.brokeAt = Date.now()
      this.askedSince = false
      this.say(line)
      this.emit(event, note)
    })().catch(err => this.fault('starting', err))
  }

  /** "Can everyone see my slides?" is due in a moment: after the first slide is shown, or after a hold that came first. */
  private toCheck(): void {
    // Only the owner gets here while the owner's pause stands (carryOn): the room's carry on is refused.
    this.ownerPaused = false
    this.state = 'checking'
    this.holding = null
    this.shut()
    this.after = null
    this.canSeeAt = Date.now() + this.timing.canSeeDelayMs
    this.asking = 0
    this.canSeeSaid = false
    this.canSeeAsked = 0
    this.checkingSince = Date.now()
    this.checkingTold = false
  }

  /**
   * The room said no to "Can everyone see my slides?", maybe as narration began: the platform's hint, the share
   * stopped, the bookmark kept at the start of its slide (nobody saw it). The next start asks again.
   */
  private notSeen(): void {
    const was = this.state
    this.attempt++
    this.run++
    this.state = this.everStarted ? 'stopped' : 'ready'
    this.holding = null
    this.shut()
    this.view = null
    this.checked = false
    this.canSeeLate = 0
    this.resume = { i: this.resume.i, k: 0 }
    // Narration had begun: what it is saying stops, before a slide out of order gives way to the bookmark, which what
    // the page did not play must not move. The hint takes its place.
    if (was !== 'checking') this.opts.host.interrupt()
    this.quitSingle(true)
    const hint = this.lines.hints[this.opts.platform]
    if (was === 'checking') this.say(hint)
    else this.sayNow(hint)
    void this.shared(() => this.opts.surface.stop(), undefined)
      .then(() => {
        // The owner hears first: a transcript line the disk can't take must not cost the event.
        this.emit('not_seen', 'Someone said they could not see the slides: the host may need to allow screen sharing.')
        this.opts.host.marker('stopped sharing the slides')
      })
      .catch(err => this.fault('not seen', err))
  }

  /**
   * Stops the share: said (unless quiet), then the share stopped, and the owner told why. end: for good, by the owner.
   * owner: the owner's stop, which nobody in the room asked for, so its line is not an answer to anyone. questions_idle:
   * its own line was said already (idleStop).
   */
  private async stopFlow(reason: StopReason, opts: { quiet?: boolean } = {}): Promise<void> {
    const was = this.state
    const end = reason === 'end'
    const owner = reason === 'owner' || end
    const quiet = opts.quiet || reason === 'questions_idle'
    this.attempt++
    this.run++
    this.idling = 0
    this.state = end ? 'ended' : 'stopped'
    this.holding = null
    this.shut()
    this.canSeeLate = 0
    this.deafPending = false
    const shared = was !== 'ready' && was !== 'stopped' && was !== 'ended'
    if (!shared) this.stopStray()
    // At once: what is still playing of the narration stops, and the bookmark stays where the meeting stopped hearing.
    if (was === 'narrating') this.opts.host.interrupt()
    // A tour of the backup slides keeps its place too. One slide's is over.
    this.quitSingle(true)
    if (!quiet && shared) this.sayNow(owner ? this.lines.stoppedForOwner : this.lines.stopped)
    if (!shared) return
    this.view = null
    await this.shared(() => this.opts.surface.stop(), undefined)
    this.opts.host.marker('stopped sharing the slides')
    this.emit('stopped', this.stopNote(reason))
  }

  /** The note of the owner's `stopped` event, also in the log: fixed text, so that each stop reads differently. */
  private stopNote(reason: StopReason): string {
    const { name } = identity
    switch (reason) {
      case 'room':
        return `Someone in the meeting asked ${name} to stop presenting, so the slides were stopped; the bookmark is kept.`
      case 'owner':
        return 'The owner stopped the slides; the bookmark is kept.'
      case 'end':
        return 'The owner ended the presentation.'
      case 'questions_idle':
        return (
          `Nothing was said to ${name} by name for ${span(this.timing.qaIdleMs)} in questions after the last slide, so ${name} ` +
          `${this.opts.host.quiet?.() ? '' : 'said how to bring the slides back and '}stopped sharing them. To share them again: slides_control start, or ` +
          `"${name}, start the presentation" in the meeting.`
        )
    }
  }

  /**
   * In questions after the last slide, nothing was said to the assistant for qaIdleMs, and the room is quiet: its line,
   * which says how to bring the slides back, then the share stops, but only once the room has heard the line to its
   * end. Anything said to it before the share stops calls the stop off (active), and so do talk over the line (which
   * stops it, as any talk over the assistant does) and a line that did not all go out (its voice failed): the room was
   * not told how to bring the slides back. The line is then said again only after another qaIdleMs. The page going and
   * hearing lost call it off too (hold, hearing): the two minutes start again once it can speak and hear.
   */
  private idleStop(): void {
    const idle = ++this.idles
    this.idling = idle
    this.idleLine = idle
    const host = this.opts.host
    const on = () => this.idling === idle && this.state === 'qa'
    void (async () => {
      let said = false
      await this.turn(async signal => {
        try {
          said = await host.say(this.lines.idleStop, signal)
        } catch (err) {
          if (!signal.aborted) console.error(`[slides] bot ${this.opts.botId ?? '-'}: a line could not be said (${errorKind(err)})`)
        }
      })
      // The page plays the line to its end.
      while (on() && host.playing()) await sleep(this.timing.tickMs)
      if (this.idleLine === idle) this.idleLine = 0
      if (!on()) return
      // Not all of it went out: not heard.
      if (!said) return this.active()
      // Whoever talks after it finishes: what they say may call it off.
      while (on() && host.quietMs() === 0) await sleep(this.timing.tickMs)
      if (!on()) return
      await this.stopFlow('questions_idle')
    })().catch(err => this.fault('stopping after questions', err))
  }

  /** The share stopped itself (stuck, contested, a fault): said, and the presentation stopped with its bookmark. */
  private shareProblem(event: PresentationEventKind, line: string, what = event === 'stuck' ? 'The slides page stopped showing slides, so the share was stopped.' : 'The share had a problem, so it was stopped.'): void {
    try {
      const was = this.state
      if (was === 'disposed' || was === 'ready' || was === 'stopped' || was === 'ended' || was === 'starting') return
      this.run++
      this.state = 'stopped'
      this.brokeAt = Date.now()
      this.askedSince = false
      this.holding = null
      this.shut()
      this.view = null
      // First what the page did not play, for the slide it belongs to (see notSeen).
      if (was === 'narrating') this.opts.host.interrupt()
      this.quitSingle(true)
      if (was === 'narrating') this.sayNow(line)
      else this.say(line)
      this.opts.host.marker('stopped sharing the slides')
      this.emit(event, what)
    } catch (err) {
      this.fault('a share problem', err)
    }
  }

  // --- Narration ----------------------------------------------------------------------------------------------------

  /** Narration starts after the check: a yes, the quiet after it, or the room going on. The check has passed. */
  private beginNarration(): void {
    // Taken over while the question's window was open: the session's window closes, so a remark in the first seconds
    // of narration is not taken as a reply, but a "no" is still the answer until the window would have ended (hear).
    const late = this.window?.kind === 'can_see' && Date.now() < this.window.until ? this.window.until : 0
    if (late) this.opts.host.closeWindow()
    this.checked = true
    this.narrateFrom({})
    this.canSeeLate = late
  }

  /** Carries on from the bookmark, with the line its hold calls for. silent: no line (a detour that reached it). */
  private carryOn(opts: { silent?: boolean } = {}): void {
    const hold = this.holding
    if (hold?.fromCheck) {
      // Nothing of the deck was said yet: the check question first, unless the room has heard it.
      if (this.canSeeSaid) return this.beginNarration()
      if (this.view !== this.resume.i) void this.showSlide(this.resume.i).catch(err => this.fault('showing a slide', err))
      return this.toCheck()
    }
    const long = hold !== null && Date.now() - hold.since > this.timing.longHoldMs
    const back = this.backTo()
    let prefix: string | undefined
    if (!opts.silent && hold) {
      // From a detour (held there while it narrated it again), it says where it is going back to.
      if (hold.cause === 'talk' || hold.cause === 'deaf') prefix = (long || this.inDetour()) && back ? `${this.lines.carryOn} ${back}` : this.lines.carryOn
      else if (hold.cause === 'question' || hold.cause === 'page_away' || hold.cause === 'detour' || this.inDetour()) prefix = back
      else if (long) prefix = back
    }
    this.narrateFrom({ prefix })
  }

  /**
   * "Back to <heading>." for the slide narration carries on from, or nothing when it starts a slide afresh, or when no
   * sentence of the presentation has been said yet: there is nothing to go back to. The heading is the owner's, never the
   * PDF's title, which nobody checked for speech ("Q3: Revenue +18% YoY", or "Why now?." with its own mark).
   */
  private backTo(): string | undefined {
    const at = this.resume
    const slide = this.slides[at.i]
    if (!slide || at.k >= slide.sentences.length || this.spoke === null || (!this.tour && !this.deckBegun)) return undefined
    const heading = slide.spoken.replace(/[\s.!?…:;,]+$/u, '')
    return heading ? `Back to ${heading}.` : `Back to slide ${slide.page}.`
  }

  /**
   * Starts narrating as the session's turn, from its place: the bookmark, or a tour's. prefix: a line first, with the slide
   * up, or before: with the slide on screen now, heard to its end, still up.
   */
  private narrateFrom(opts: { prefix?: string; before?: boolean }): void {
    const run = ++this.run
    // Only the owner's own actions get here while the owner's pause stands (the room's are refused): they lift it.
    this.ownerPaused = false
    this.state = 'narrating'
    this.holding = null
    this.shut()
    this.after = null
    this.taking = false
    // The first narration since the start, whatever began it (the check, or a move or carry on out of a hold that came
    // first): the presentation has started, for the owner, the summary and the minutes.
    if (!this.begun) {
      this.begun = true
      this.everStarted = true
      this.emit('started', 'The presentation started.', this.resume.i)
    }
    this.turn(signal => this.narrate(run, signal, opts.prefix, opts.before))
  }

  private live(run: number, signal: AbortSignal): boolean {
    return run === this.run && this.state === 'narrating' && !signal.aborted
  }

  /** A slide fully heard moves narration's place on: to the next narrated slide, or to questions after the last. */
  private normalise(): boolean {
    if (!this.heard()) return true
    const next = this.following(this.resume.i)
    if (next === null) return false
    this.resume = { i: next, k: 0 }
    if (!this.tour) this.furthest = Math.max(this.furthest, next)
    return true
  }

  private async narrate(run: number, signal: AbortSignal, prefix?: string, before = false): Promise<void> {
    let first = true
    if (before && prefix) {
      if (await this.stopMuted(signal)) return
      await this.sayLine(prefix, signal)
      await this.until(() => !this.opts.host.playing(), signal)
      if (!this.live(run, signal)) return
      first = false
    }
    while (this.live(run, signal)) {
      if (!this.normalise()) return this.done()
      const { i } = this.resume
      // However narration got to this slide (in order, a move, wrap_up, a start from --from), it was reached.
      if (!this.tour) this.furthest = Math.max(this.furthest, i)
      const slide = this.slides[i]
      await this.showSlide(i)
      if (!this.live(run, signal)) return
      // It never talks when it can't hear "please leave", or has no page: an owner's move shows the slide, and waits.
      if (await this.stopMuted(signal)) return
      if (first && prefix) {
        await this.sayLine(prefix, signal)
        if (!this.live(run, signal)) return
      }
      first = false
      if (this.resume.k === 0) {
        await sleep(this.timing.leadMs + slide.hold * 1000, signal)
        if (!this.live(run, signal)) return
      }
      for (let k = this.resume.k; k < slide.sentences.length; k++) {
        if (await this.stopMuted(signal)) return
        this.spoke = i
        if (this.tour) this.tour.begun = true
        else this.deckBegun = true
        const said = await this.sayNarration(slide.sentences[k], signal, { i, k }, run)
        if (!this.live(run, signal) || !said) return
        this.resume = { i, k: k + 1 }
      }
      if (!slide.sentences.length) this.resume = { i, k: 1 }
      // The page plays the last of it, and then the room gets a moment: never a change while someone is talking.
      await this.until(() => !this.opts.host.playing(), signal)
      if (!this.live(run, signal)) return
      const last = slide.sentences.at(-1) ?? ''
      if (slide.pause > 0) {
        if (endsOnQuestion(last)) this.opts.host.openWindow(slide.pause * 1000)
        await sleep(slide.pause * 1000, signal)
        if (!this.live(run, signal)) return
      }
      await this.until(() => this.opts.host.quietMs() >= this.timing.slideQuietMs, signal)
      if (!this.live(run, signal)) return
      const next = this.following(i)
      this.presented.add(i)
      this.sinceAnswer++
      if (next === null) return this.done()
      // Not where questions were answered on this slide or the one before it: they come by themselves.
      if (slide.asksAfter && this.sinceAnswer > 2 && !this.askedAfter.has(i)) {
        this.askedAfter.add(i)
        return this.askQuestions(signal)
      }
      this.resume = { i: next, k: 0 }
      if (!this.tour) this.furthest = Math.max(this.furthest, next)
    }
  }

  /** The last slide was narrated: a tour's, or the deck's. */
  private done(): void {
    if (this.state !== 'narrating') return
    const { tour } = this
    if (!tour) return this.toQuestions()
    this.resume = tour.back
    this.tour = tour.outer
    // Its last slide stays up: in questions, or until "carry on".
    if (tour.qa) this.backToQuestions()
    else this.holdAs('detour')
  }

  /** "Any questions so far?", the slide still up and its narration done: a question then needs no name. */
  private async askQuestions(signal: AbortSignal): Promise<void> {
    this.holdAs('questions')
    this.after = null
    this.taking = true
    const lines = this.lines.questions
    await this.ask('questions', lines[this.timesAsked++ % lines.length], signal)
  }

  /**
   * Speech recognition was lost while narrating: held, and the page stopped at the end of the line it is playing now.
   * What went out after it is not heard, so narration carries on from there. Then the fixed line, once per loss, and
   * held until hearing is back. As the session's turn, which waits for that line's end (a clear there keeps the turn).
   */
  private async deafStop(signal: AbortSignal): Promise<void> {
    this.holdAs('deaf')
    await sleep(this.opts.host.lineLeftMs(), signal)
    if (signal.aborted) return
    this.opts.host.clear()
    // Hearing came back meanwhile: "Shall I carry on?" says enough.
    if (!this.deafPending) return
    this.deafPending = false
    await this.sayLine(this.lines.deaf, signal)
  }

  /** Why it may not talk now: it can't hear "please leave", or the camera page that plays its voice is away. */
  private mute(): 'deaf' | 'page_away' | null {
    if (this.deafNow) return 'deaf'
    if (!this.opts.host.attached()) return 'page_away'
    return null
  }

  /**
   * Narration stops here when it may not talk: the fixed line first if hearing was lost and it is still to be said,
   * otherwise held in silence. The tick resumes it once it can hear, or once the page is back. True: it stopped.
   */
  private async stopMuted(signal: AbortSignal): Promise<boolean> {
    if (this.deafPending) {
      await this.deafStop(signal)
      return true
    }
    const why = this.mute()
    if (why) this.holdAs(why)
    return why !== null
  }

  /**
   * For an owner's resume or move while it may not talk: what was done, and when it carries on. Null when it may talk,
   * the action changed nothing, or nothing is on screen. resume: it was asked to resume. view: the slide on screen
   * before the action.
   */
  private mutedNote(resume: boolean, view: number | null = null): { ok: boolean; note: string } | null {
    // Nothing is on screen, or nothing yet: there is no slide to speak of.
    if (this.state === 'stopped' || this.state === 'ended' || this.state === 'starting') return null
    const why = this.mute()
    // Narration was started: it holds at its first step. A detour, or a move in questions, shows a slide and waits.
    const carries = this.state === 'narrating'
    if (!why || (!carries && this.view === view)) return null
    const [cannot, once] = why === 'deaf' ? ["it can't hear the meeting right now", 'once it can'] : ['its camera page is away', 'once the page is back']
    if (resume && carries) return { ok: false, note: `Not yet: ${cannot}, so it carries on ${once}.` }
    const at = this.slides[this.view ?? this.bookmark()]
    return { ok: true, note: `Slide ${at.page} is on screen, but ${cannot}, so it ${carries ? `carries on ${once}` : 'said nothing'}.` }
  }

  /** After the last narrated slide: questions, with that slide still up. */
  private toQuestions(): void {
    if (this.state !== 'narrating') return
    this.state = 'qa'
    this.finished = true
    this.lastActivity = Date.now()
    this.emit('finished', 'The last slide has been presented: questions now, with it still on screen.')
  }

  /** A narration sentence, with one retry after a failed voice; then the kept line and a voice hold. False: stop. */
  private async sayNarration(text: string, signal: AbortSignal, tag: NarrationTag, run: number): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        const complete = await this.opts.host.say(text, signal, tag)
        // Not all of it went out (the page went as it was said): not heard, so the bookmark stays at it.
        if (!complete && !signal.aborted && run === this.run) this.holdAs(this.mute() ?? 'page_away')
        return complete && !signal.aborted
      } catch (err) {
        if (signal.aborted || run !== this.run) return false
        console.error(`[slides] bot ${this.opts.botId ?? '-'}: a sentence could not be said (${errorKind(err)})`)
        if (attempt === 1) {
          await sleep(this.timing.voiceRetryMs, signal)
          if (!this.live(run, signal)) return false
          continue
        }
        this.holdAs('voice')
        // The kept line plays without ElevenLabs.
        await this.sayLine(this.lines.voice, signal)
        this.emit('voice_failed', "The voice failed twice, so the slides are paused until someone says carry on, or you resume.")
        return false
      }
    }
  }

  /** A line, its failure only logged. */
  private async sayLine(text: string, signal: AbortSignal): Promise<void> {
    try {
      await this.opts.host.say(text, signal)
    } catch (err) {
      if (!signal.aborted) console.error(`[slides] bot ${this.opts.botId ?? '-'}: a line could not be said (${errorKind(err)})`)
    }
  }

  /** Shows slide i (unless on screen), waits for the page to say it is shown (at most a few seconds), and marks it. */
  private async showSlide(i: number): Promise<void> {
    if (this.view === i) return
    this.view = i
    const shown = await this.shared<'shown' | 'timeout'>(() => this.opts.surface.show(i, this.neighbours(i)), 'timeout')
    if (this.view === i && this.state !== 'disposed') this.markShown(i, shown === 'shown')
  }

  private markShown(i: number, confirmed: boolean): void {
    const slide = this.slides[i]
    this.opts.host.marker(`showing slide ${slide.page}${slide.title ? `: ${slide.title}` : ''}${confirmed ? '' : ' (not confirmed)'}`, slide.page)
  }

  /** What to send after slide i: the one before it and the next narrated one, and the bookmark's during a detour. */
  private neighbours(i: number): number[] {
    const next = this.following(i)
    const around = [i - 1, ...(next === null ? [] : [next])]
    if (i !== this.resume.i) around.push(this.resume.i)
    return around.filter(n => n >= 0 && n < this.slides.length && n !== i)
  }

  private inDetour(): boolean {
    return this.view !== null && this.view !== this.resume.i && this.state === 'held'
  }

  // --- Holds, windows and the tick --------------------------------------------------------------------------------

  private holdAs(cause: HoldCause): void {
    if (this.state === 'checking' || this.state === 'narrating') {
      const fromCheck = this.state === 'checking'
      this.run++
      this.state = 'held'
      this.holding = { cause, since: Date.now(), asked: false, told: false, fromCheck }
      this.shut()
      this.after = null
      return
    }
    if (this.state !== 'held') return
    // The same cause again changes nothing: "Shall I carry on?" is still asked only once.
    if (!this.holding || PRIORITY[cause] > PRIORITY[this.holding.cause]) {
      const since = this.holding?.since ?? Date.now()
      this.holding = { cause, since, asked: false, told: this.holding?.told ?? false, fromCheck: this.holding?.fromCheck ?? false }
      if (this.offerOpen()) this.shut()
    }
  }

  /** Waits until ok() holds, or the signal aborts. */
  private async until(ok: () => boolean, signal: AbortSignal): Promise<void> {
    while (!signal.aborted && !ok()) await sleep(this.timing.tickMs, signal)
  }

  /** A call to the share, which never throws or rejects here: a failure is logged as its kind, and gives the fallback. */
  private shared<T>(call: () => Promise<T>, fallback: T): Promise<T> {
    return Promise.resolve()
      .then(call)
      .catch(err => {
        console.error(`[slides] bot ${this.opts.botId ?? '-'}: the share failed (${errorKind(err)})`)
        return fallback
      })
  }

  /** Runs work as the session's turn, catching what it throws. */
  private turn(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    return this.opts.host
      .runTurn(async signal => {
        try {
          await work(signal)
        } catch (err) {
          if (!signal.aborted) this.fault('narration', err)
        }
      })
      .catch(err => this.fault('a turn', err))
  }

  /**
   * Says a line: while narrating, between two sentences, and narration then carries on where it was; otherwise once the
   * session is free (an answer it is giving is never cut for it).
   */
  private say(text: string): void {
    if (this.state === 'narrating') return this.narrateFrom({ prefix: text })
    if (this.opts.host.free()) this.sayNow(text)
    else this.queued.push(text)
  }

  /** Says a line now, as the session's turn: whatever it was saying stops. */
  private sayNow(text: string): void {
    this.turn(signal => this.sayLine(text, signal))
  }

  /** Looks at what the presenter is waiting for: resumes, its questions, windows, and the end of questions. */
  private tick(): void {
    try {
      if (this.state === 'disposed') return
      const now = Date.now()
      const host = this.opts.host
      if (this.queued.length && host.free() && this.state !== 'narrating') return this.sayNow(this.queued.shift()!)
      const taking = this.taking && this.state === 'held'
      if (taking !== this.takingShown) {
        this.takingShown = taking
        this.opts.surface.questions(taking)
      }
      const offer = this.offerOpen()
      if (offer) {
        // It lasts until the room has been quiet for a while, from the end of what the assistant said.
        if (host.playing()) offer.opened = now
        if (Math.min(host.quietMs(), now - offer.opened) >= offer.ms) return this.shut()
      }
      if (this.window && now >= this.window.until) {
        // Silence is a yes, once the room is quiet: someone mid-sentence may still be answering. Nor while the page still
        // plays the question: the window runs from its end.
        if (host.playing()) return
        if (host.quietMs() === 0) {
          // What they are saying is still read as the answer to "Shall I carry on?" when it ends, however long it takes.
          if (this.window.kind === 'carry_on' && this.state === 'held') this.openCarryOn('late')
          return
        }
        const kind = this.window.kind
        this.window = null
        if (kind === 'can_see' && this.state === 'checking') return this.beginNarration()
        if (kind === 'carry_on' && this.state === 'held' && (this.holding?.cause === 'talk' || this.holding?.cause === 'deaf') && !this.deafNow) return this.carryOn()
      }
      if (this.state === 'checking') return this.checkTick(now)
      if (this.state === 'qa') {
        // Nothing said to it for qaIdleMs: once the room is quiet, no turn runs (an answer resets lastActivity) and
        // nothing plays or waits for a reply, its line, then the stop. Not while it can't hear or its page is away (the
        // session is not free then): nobody could be heard talking to it, and it never talks then. Its clock starts
        // again once it can (hearing, pageBack).
        if (this.idling || now - this.lastActivity < this.timing.qaIdleMs) return
        if (!host.free() || host.windowOpen() || host.playing() || host.quietMs() < this.timing.talkQuietMs) return
        return this.idleStop()
      }
      if (this.state !== 'held' || !this.holding) return
      const hold = this.holding
      if (!hold.told && now - hold.since >= this.timing.heldLongMs) {
        hold.told = true
        this.emit('held_long', `The slides have been held for over ${Math.round(this.timing.heldLongMs / 60_000)} minutes (${HOLD_WORDS[hold.cause]}).`)
      }
      if (!host.free() || this.window) return
      // Hearing is back before anything of the deck was said: on to the check question, with nothing to carry on from.
      if (hold.fromCheck && hold.cause === 'deaf') {
        if (!this.deafNow) this.carryOn()
        return
      }
      if (this.after && this.afterAnswer(hold, this.after)) return
      if (hold.cause === 'questions') {
        if (!host.windowOpen() && !host.playing() && host.quietMs() >= Math.min(this.timing.questionQuietMs, this.timing.questionsMs)) this.carryOn()
      } else if (hold.cause === 'question') {
        if (!host.windowOpen() && !host.playing() && host.quietMs() >= this.timing.questionQuietMs) this.carryOn()
      } else if (hold.cause === 'page_away') {
        if (this.pageBackAt && now - this.pageBackAt >= this.timing.pageBackMs) this.carryOn()
      } else if ((hold.cause === 'talk' && host.quietMs() >= this.timing.talkQuietMs) || (hold.cause === 'deaf' && !this.deafNow)) {
        if (!hold.asked && !host.playing()) this.askCarryOn(hold)
      }
    } catch (err) {
      this.fault('the tick', err)
    }
  }

  /**
   * After an answer: time for the next question, which needs no name, and then, once, "Anything else on that, or shall I carry
   * on?". True: it waits. False: nothing more to wait for here, and the hold's own rule says when it carries on.
   */
  private afterAnswer(hold: Hold, after: NonNullable<Presenter['after']>): boolean {
    const { host } = this.opts
    if (this.timing.followUpMs <= 0) return false
    // Opened as the answer still plays: a follow-up may come over its last words. The time counts from their end (tick).
    if (!after.offered) {
      const invited = invitesQuestion(after.said, host.lastSaid())
      if (!invited && host.windowOpen()) {
        // The answer ended on a question of its own: the session waits for the reply to it, and that is asking enough.
        after.asked = true
        return true
      }
      after.offered = true
      if (after.asked) return false
      this.openOffer(invited ? 'invited' : 'follow_up')
      return true
    }
    if (hold.cause !== 'question' || hold.fromCheck || after.asked) return false
    if (host.windowOpen() || host.playing() || host.quietMs() < this.timing.questionQuietMs) return true
    after.asked = true
    void this.turn(signal => this.ask('anything_else', this.lines.anythingElse, signal))
    return true
  }

  /** Asks the room something, then opens the window for its answer, unless talk over it has (hold). */
  private async ask(kind: 'carry_on' | OfferKind, line: string, signal: AbortSignal): Promise<void> {
    const { run, holding } = this
    this.offering = kind
    await this.sayLine(line, signal)
    if (this.offering !== kind) return
    this.offering = null
    if (signal.aborted || run !== this.run || this.state !== 'held' || this.holding !== holding) return
    if (kind === 'carry_on') this.openCarryOn()
    else this.openOffer(kind)
  }

  /** The window of "Shall I carry on?". over: someone talks over the question ('talk'), or was still talking when its time was up ('late'). */
  private openCarryOn(over?: 'talk' | 'late'): void {
    const now = Date.now()
    this.window = { kind: 'carry_on', until: now + this.timing.carryOnWindowMs, opened: now, ms: this.timing.carryOnWindowMs, over }
    this.opts.host.openWindow(this.timing.carryOnWindowMs)
  }

  /** The window after an answer, or at "Any questions so far?", if it is open. */
  private offerOpen(): NonNullable<Presenter['window']> | null {
    return this.window && this.window.kind !== 'carry_on' && this.window.kind !== 'can_see' ? this.window : null
  }

  /** Opens one, for as long as the room is not quiet: the session's window with it. */
  private openOffer(kind: OfferKind, passed = false): void {
    const { timing } = this
    const ms = { follow_up: timing.followUpMs, invited: timing.inviteMs, questions: timing.questionsMs, anything_else: timing.offerMs }[kind]
    this.window = { kind, until: Infinity, opened: Date.now(), ms, passed }
    this.opts.host.openWindow(OFFER_AT_MOST_MS, kind)
  }

  /** Closes the presenter's window, and the session's with it when it is one after an answer: the tick decides its end. */
  private shut(): void {
    if (this.offerOpen()) this.opts.host.closeWindow()
    this.window = null
    this.offering = null
  }

  private checkTick(now: number): void {
    const host = this.opts.host
    // Whatever keeps it here (the session never free, or the room saying "wait" again and again), the owner hears of
    // it, and can resume or stop the slides.
    if (!this.checkingTold && now - this.checkingSince >= this.timing.heldLongMs) {
      this.checkingTold = true
      this.emit(
        'held_long',
        `The slides have waited over ${Math.round(this.timing.heldLongMs / 60_000)} minutes to start (asking whether everyone can see them): resume them to start, or stop them.`,
      )
    }
    if (this.canSeeAt && now >= this.canSeeAt && host.free()) {
      this.canSeeAt = 0
      const asking = ++this.run
      this.asking = asking
      this.turn(async signal => {
        await this.sayLine(this.lines.canSee, signal)
        if (this.asking === asking) this.asking = 0
        // A hold or a stop overtook it: a hold asks it again once it is over (carryOn).
        if (asking !== this.run || this.state !== 'checking') return
        // Said, or talked over as it went out (hold may have opened the window already): the next line is its answer.
        if (!this.canSeeSaid) this.openCanSee()
      })
      return
    }
    if (!this.canSeeSaid) return
    if (!this.canSeeAsked) {
      // The quiet that moves on, and the window, count from when the room has heard the whole question.
      if (host.playing()) return
      this.canSeeAsked = now
      if (this.window?.kind === 'can_see' && this.window.until < now + this.timing.canSeeWindowMs) {
        this.window.until = now + this.timing.canSeeWindowMs
        host.openWindow(this.timing.canSeeWindowMs)
      }
    }
    // Quiet for a while after the line has played: they can see it.
    if (!host.playing() && host.free() && host.quietMs() >= this.timing.canSeeQuietMs && now - this.canSeeAsked >= this.timing.canSeeQuietMs) {
      this.beginNarration()
    }
  }

  /** "Hold on" to the check question: the slides may still be loading for them. The quiet and the window start again. */
  private waitToSee(): void {
    this.canSeeAsked = Date.now()
    this.window = { kind: 'can_see', until: Date.now() + this.timing.canSeeWindowMs, opened: Date.now(), ms: this.timing.canSeeWindowMs }
    this.opts.host.openWindow(this.timing.canSeeWindowMs)
  }

  /** The check question went out (or was talked over): its window opens, to the end of its line and a while after. */
  private openCanSee(): void {
    this.canSeeSaid = true
    const ms = this.opts.host.lineLeftMs() + this.timing.canSeeWindowMs
    this.window = { kind: 'can_see', until: Date.now() + ms, opened: Date.now(), ms }
    this.opts.host.openWindow(ms)
  }

  /** "Shall I carry on?", once per hold, with a window in which yes, no or silence decides. */
  private askCarryOn(hold: Hold): void {
    hold.asked = true
    void this.turn(signal => this.ask('carry_on', this.lines.shallCarryOn, signal))
  }

  // --- Slides in order ----------------------------------------------------------------------------------------------

  /** The slide after i as narration goes: the tour's next one, or the deck's. Null: it was the last. */
  private following(i: number): number | null {
    const { tour } = this
    return tour?.list.includes(i) ? (tour.list[tour.list.indexOf(i) + 1] ?? null) : this.nextNarrated(i)
  }

  /** The slide after i, or before it, as "next slide" and "go back" go: from a backup slide the backup slide that way first. */
  private slideAfter(i: number): number | null {
    const next = this.slides[i].onRequest ? this.backups().find(j => j > i) : undefined
    return next ?? this.nextNarrated(i)
  }

  private slideBefore(i: number): number | null {
    const before = this.slides[i].onRequest ? this.backups().findLast(j => j < i) : undefined
    return before ?? this.prevNarrated(i)
  }

  /** The backup slides, by index, in page order. */
  private backups(): number[] {
    return this.slides.flatMap((s, i) => (s.onRequest ? [i] : []))
  }

  private firstNarrated(): number {
    const i = this.slides.findIndex(s => !s.onRequest)
    return i < 0 ? 0 : i
  }

  private lastNarrated(): number {
    for (let i = this.slides.length - 1; i >= 0; i--) if (!this.slides[i].onRequest) return i
    return Math.max(0, this.slides.length - 1)
  }

  private nextNarrated(i: number): number | null {
    for (let j = i + 1; j < this.slides.length; j++) if (!this.slides[j].onRequest) return j
    return null
  }

  private prevNarrated(i: number): number | null {
    for (let j = i - 1; j >= 0; j--) if (!this.slides[j].onRequest) return j
    return null
  }

  // --- Events and faults --------------------------------------------------------------------------------------------

  private emit(event: PresentationEventKind, note: string, at: number | null = this.view ?? this.resume.i): void {
    const slide = at === null ? undefined : this.slides[at]
    const message: PresentationEvent = { event, of: this.slides.length, note, ...(slide ? { slide: slide.page, title: slide.title } : {}) }
    // The note too: notes are fixed text, never a title or anything said in the meeting.
    console.log(`[slides] bot ${this.opts.botId ?? '-'}: ${event} (${this.state}): ${note}`)
    for (const fn of this.listeners) {
      try {
        fn(message)
      } catch (err) {
        console.error(`[slides] bot ${this.opts.botId ?? '-'}: an event listener failed (${errorKind(err)})`)
      }
    }
  }

  /** A fault of the presenter's own: logged as its kind only, and narration held, never thrown on. */
  private fault(what: string, err: unknown): void {
    console.error(`[slides] bot ${this.opts.botId ?? '-'}: ${what} failed (${errorKind(err)})`)
    try {
      if (this.state === 'narrating' || this.state === 'checking') {
        this.holdAs('voice')
        this.emit('voice_failed', 'The presentation hit a fault of its own, so it is paused until someone says carry on, or you resume.')
      }
    } catch {
      // Nothing more to do: the meeting goes on.
    }
  }
}
