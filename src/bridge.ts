// Link between the voice service and the owner's live coding session (Claude Code, Codex or OpenCode).
// The zoom-meeting channel server (src/channel/server.ts) runs inside that session
// and connects here over a localhost-only websocket.
//
// Every coding-client process with the channel loaded links here, including idle pre-started
// ones, so several can be linked at once. All of them stay linked. Questions and meeting events
// go to the ACTIVE one:
// 1. a session whose meeting-assistant is taking questions (its claim holds until hold_until);
// 2. else the session that claimed last: the latest `at`, which is when that session last used
//    join_meeting, reply or next_question. Sessions send it again when they relink, so which one
//    wins does not depend on the order they reconnect in after the voice service restarts.
//    get_transcript, get_brief, why_not_answered, set_brief, add_to_brief, share_view and post_chat never move the questions.
// 3. else, when no session has claimed, every linked session: the first reply wins.
//
// A session that can't take a question (no meeting-assistant is taking them, and its client can't be sent one, as
// Codex can't) says so at once ("no_taker"). The question then goes to the other linked sessions that can be sent one,
// the most recently used first, one at a time; when none is left, Alex stops waiting for it at once ('no_taker') and
// tells the meeting it couldn't reach the owner's notes. Each channel says whether its client can be sent questions
// when it links, and again when that changes; an older channel never says, and counts as one that can, as before.
//
// A Claude Code session can't be known to get what it is sent until it has shown it once (src/channel/sink.ts): until then
// its channel says it can't be sent questions, that this is unconfirmed, and sends them into it all the same, so an answer
// can still come, late.
//
// Alex waits SESSION_ANSWER_SECONDS (30) for a reply, then tells the meeting it has no answer yet. It also stops
// waiting at once when the meeting moves on first: it was told never mind, asked something
// else or asked to leave, or its page went (the session passes its turn's signal to ask). A reply that
// comes after either is not said (after the first, it goes in the meeting chat), but the bridge remembers recent questions for a while, so it can still
// be kept with that meeting's additions (see lateReply), and the session is told which happened.
//
// A session can send an answer in parts, the first as soon as it has one ("more" on every reply but the last), so Alex
// starts to speak while the rest is still being written. Each part comes from the session that sent the first, within
// PART_WAIT_MS of the one before. They are waited for whatever becomes of the turn that asked, so that the answer is kept
// whole for the meeting, unless Alex was asked to leave.
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { config } from './config.ts'
import { identity } from './identity.ts'
import type { PresentationEvent, PresentationSummary, PresenterStatus } from './slides/presenter.ts'

/**
 * What this voice service can do, beyond what every version could: told to the channel on every link ('service'), and
 * to the join CLI in the control /health. A newer channel or CLI refuses what an older service would quietly ignore.
 * meeting_brief: a meeting's own brief (join_meeting's and /api/join's brief, and get_brief).
 * why_not_answered: what Alex did with the latest lines of a meeting, and why.
 * share_test: the screen-share test (npm run join --share-test only: neither join_meeting nor the bridge can ask for it).
 * slides: a meeting joined with slides to present (join_meeting's and /api/join's slides), and the owner's controls of
 * them (slides_status, slides_control, /api/slides). Presenting is still off on a platform until SLIDES_PLATFORMS lists it.
 * reply_parts: an answer in parts (reply's more).
 * share_view: a view nobody asked for (share_view), and what is said in the meeting as it goes on ('talk').
 */
export const SERVICE_FEATURES = ['meeting_brief', 'why_not_answered', 'share_test', 'slides', 'reply_parts', 'share_view'] as const

/** What get_brief says of a meeting's brief: its own (with its text), the shared one, or none (no such meeting now). */
export type BriefFor = { brief_for: 'this_meeting'; text: string } | { brief_for: 'shared' } | { brief_for: 'unknown_meeting' }

export type ToSession =
  // Sent first on every link. An older channel ignores it.
  | { type: 'service'; features: string[] }
  | { type: 'question'; id: string; question: string; asked_by: string; meeting: string; context: string }
  | { type: 'meeting_started'; meeting: string }
  // SHARE_VIEWS: what has been said in the meeting since the last one, for the meeting-assistant that takes its questions, and
  // for nobody else. n counts them. view: what came of the last view it offered, once. An older channel ignores it.
  | { type: 'talk'; meeting: string; n: number; text: string; view?: ViewOutcome }
  // That meeting is over, for a session that was sent talk of it and doesn't hear of its end: what it still has of it goes.
  | { type: 'talk_over'; meeting: string }
  // To a session that is not known to get what it is sent, while a meeting is on whose questions would reach nobody: its
  // channel checks (src/channel/sink.ts, EventCheck). An older channel ignores it.
  | { type: 'check_events'; meeting: string }
  // transcript_file: '' once deleted at a participant's request. minutes_file: '' when there are no
  // minutes, with why in no_minutes (asked to leave or removed, how it ended not confirmed, nobody
  // spoke) or minutes_error (writing them failed).
  // presentation: in a meeting with slides, how far the deck got (reached 0: it never started). Left out after "please
  // leave" or a removal, and in any other meeting.
  | {
      type: 'meeting_ended'
      meeting: string
      transcript_file: string
      questions: string[]
      minutes_file: string
      no_minutes?: string
      minutes_error?: string
      presentation?: PresentationSummary
      /** No session had claimed the questions, so more than one was sent this: none registers action items by itself. */
      several?: boolean
      /** ACTION_ITEMS was on here, so the meeting's chat notice said that its action items may go into a task list. */
      action_items?: boolean
    }
  // A presentation's change or problem, for the owner: never one per slide. Its title is the deck's own text.
  | ({ type: 'presentation'; meeting: string } & PresentationEvent)
  | { type: 'transcript'; request_id: string; text: string }
  // The answer to get_brief. unknown_meeting: the key is no meeting's this service is in now (or one that is over), so
  // the channel gives no brief at all, never the shared one in its place.
  | ({ type: 'brief'; request_id: string } & BriefFor)
  // For why_not_answered: the latest lines of a meeting, newest last, each with what Alex did with it and why. ok is
  // false, with a note, when there is no such meeting, or Alex was asked to leave it or removed (nothing is kept).
  | { type: 'verdicts'; request_id: string; ok: boolean; meeting?: string; lines?: LineVerdict[]; note?: string }
  // meeting: for join_meeting, the key Alex's questions from that meeting will carry.
  // For a reply, ok is true when Alex was still waiting for it and will say it. late: Alex had stopped
  // waiting, and why says why: 'timeout' (it told the meeting it has no answer yet) or
  // 'stopped' (the meeting moved on first, so it said nothing about it), 'unlinked' or 'no_taker' (no session had it) or 'rest' (it was the next part of an answer, and
  // Alex had stopped waiting for more). kept: the answer went into that
  // meeting's additions all the same (note says why not, when it did not).
  // slides: for slides_status and slides_control, the presentation as it is now (bot: the meeting's bot).
  | {
      type: 'ack'
      request_id: string
      ok: boolean
      note?: string
      meeting?: string
      late?: boolean
      why?: GaveUp
      kept?: boolean
      /** A late answer: it goes in the meeting chat, with its question. */
      posted?: boolean
      bot?: string
      slides?: PresenterStatus
    }

export type FromSession =
  // Sent first on every link, and again when can_push changes: whether this session can be sent a question that no
  // meeting-assistant is taking (an older channel leaves it out, and can).
  // unconfirmed: it can't, as far as its channel knows: nothing has shown yet that what it is sent reaches it.
  | { type: 'hello'; can_push?: boolean; unconfirmed?: boolean }
  // The question with this id went to a session that can't take it: no meeting-assistant is taking questions, and its
  // client can't be sent one (an older channel never says, and the question waits out its time).
  | { type: 'no_taker'; id: string }
  // "Send the questions to me". at: when this session last used join_meeting, reply or next_question
  // (epoch ms; now if left out). hold_until: until when its meeting-assistant is taking questions.
  // meetings: the ones they are for, left out when they take any. Only with SHARE_VIEWS on, for the talk.
  | { type: 'claim'; at?: number; hold_until?: number; meetings?: string[] }
  // request_id: acknowledged with whether Alex will say it (older channel servers leave it out: no ack).
  // more: this is not all of the answer, and the next part follows (only to a service with 'reply_parts').
  | { type: 'reply'; id: string; spoken: string; detail?: string; more?: boolean; request_id?: string }
  // meeting: that meeting's key; without it, the latest meeting Alex is in (refused while it is in several).
  | { type: 'post_chat'; request_id: string; message: string; meeting?: string }
  // max_chars: only the latest lines, up to that many characters (500 to 60,000; 12,000 if left out).
  // meeting: that meeting's key; without it, the latest meeting Alex is in.
  | { type: 'get_transcript'; request_id: string; max_chars?: number; meeting?: string }
  // lines: how many of the latest lines (1 to 50; 10 if left out). meeting: as for get_transcript.
  | { type: 'why_not_answered'; request_id: string; lines?: number; meeting?: string }
  | { type: 'set_brief'; request_id: string; markdown: string }
  // Adds to what Alex answers from by itself, for one meeting (its key; the latest meeting if left out).
  | { type: 'add_to_brief'; request_id: string; text: string; meeting?: string }
  // A view nobody asked for, for one meeting (only to a service with 'share_view'). about: its subject, which the meeting
  // sees. heard: the n of the last 'talk' it goes by, so what has been said since is known.
  // The ack says whether it will be offered; what came of it goes with the next 'talk'.
  | { type: 'share_view'; request_id: string; about: string; spoken: string; detail?: string; heard?: number; meeting?: string }
  // brief: the meeting's own brief, which it uses instead of the shared one (only to a service with 'meeting_brief').
  // slides: the presentation script's canonical text, with no comment (only to a service with 'slides'); slides_from:
  // the slide to start from.
  | { type: 'join_meeting'; request_id: string; meeting_url: string; brief?: string; slides?: string; slides_from?: number; answer_within_ms?: number }
  // The session no longer waits for that join: its tool call was cancelled, or took too long.
  | { type: 'cancel_join'; request_id: string }
  // The presentation in a meeting (its key; the only meeting with slides if left out). Neither takes the questions.
  | { type: 'slides_status'; request_id: string; meeting?: string }
  | { type: 'slides_control'; request_id: string; action: string; slide?: number; meeting?: string }
  // get_profile for one meeting: which brief it uses (answered with 'brief').
  | { type: 'get_brief'; request_id: string; meeting: string }

/**
 * One of the latest lines of a meeting, for why_not_answered: when it was said ("hh:mm:ss", UTC, as the transcript
 * file has it), what was said (untrusted meeting text, as in the transcript), what Alex did with it, how it read it
 * (the attention rules' verdict, or the session's own check: see src/pipeline/verdicts.ts), and why, in plain words.
 */
export interface LineVerdict {
  at: string
  seconds_ago: number
  line: string
  did: string
  read: string
  why: string
}

/** A view the owner's session has the assistant offer: its subject, and the view as an answer is given. */
export interface OfferedView {
  about: string
  spoken: string
  detail?: string
  /** The n of the last 'talk' its session had seen, or 0. */
  heard?: number
}

/**
 * What came of one. said: the meeting heard it, or has it in the chat. not_wanted: nobody asked to hear it, or it was
 * stopped. passed: the talk had moved on, or never paused, so it was not offered or said.
 */
export interface ViewOutcome {
  about: string
  outcome: 'said' | 'not_wanted' | 'passed'
}

/** What slides_status and slides_control answer. */
export interface SlidesReply {
  ok: boolean
  note?: string
  meeting?: string
  bot?: string
  status?: PresenterStatus
}

export interface SessionAnswer {
  spoken: string
  detail?: string
  /** An answer sent in parts, and this is not the last: what comes next, or null when Alex stopped waiting for it. */
  next?: Promise<SessionAnswer | null>
  /** This part came once the turn that asked had stopped: it isn't said, and is with the meeting's additions already. */
  late?: true
}

/** All of an answer, once its last part is here (or Alex has stopped waiting for more of it). */
export async function wholeAnswer(first: SessionAnswer): Promise<SessionAnswer> {
  const parts = [first]
  for (let part = await first.next; part; part = await part.next) parts.push(part)
  return joined(parts)
}

/** An answer's parts as one. */
function joined(parts: readonly SessionAnswer[]): SessionAnswer {
  const detail = parts.map(p => p.detail?.trim()).filter(Boolean).join('\n\n')
  return { spoken: parts.map(p => p.spoken.trim()).filter(Boolean).join(' '), ...(detail ? { detail } : {}) }
}

export type Ack = Extract<ToSession, { type: 'ack' }>

/**
 * Why Alex stopped waiting for a question. 'timeout': no answer came in time, and it told the meeting it doesn't have the
 * answer yet. 'unlinked': the only session it went to unlinked, and it said it couldn't reach the owner's notes. 'stopped': the meeting moved on
 * first (it was told never mind, asked something else or asked to leave, or its page went),
 * so it never said anything about it. 'no_taker': no linked session could take it (none had its meeting-assistant
 * taking questions, and none could be sent one), so it told the meeting at once that it couldn't reach the notes.
 * 'rest': it had the first of the answer, and the next part didn't come in time (or its session unlinked).
 */
export type GaveUp = 'timeout' | 'unlinked' | 'stopped' | 'no_taker' | 'rest'

export interface BridgeHandlers {
  /** A meeting's transcript (the one with this key, else the latest): its latest lines, up to maxChars characters if given. */
  transcript(maxChars?: number, meeting?: string): string
  /** Posts in the chat of the meeting with this key (else the latest), or refuses with a note. */
  postChat(message: string, meeting?: string): Promise<{ ok: boolean; note?: string }>
  /** Saves the shared brief, or throws why not (too long, or it can't be written). */
  setBrief(markdown: string): void
  /**
   * Adds to what Alex answers from by itself in the meeting with this key (the latest meeting if none),
   * for that meeting only. Without it, add_to_brief is refused as if Alex were in no meeting.
   */
  addToBrief?(text: string, meeting?: string): { ok: boolean; note?: string }
  /**
   * Has Alex offer a view nobody asked for in the meeting with this key, as SHARE_VIEWS says, or refuses with a note.
   * Without it, share_view is refused as if Alex were in no meeting.
   */
  shareView?(view: OfferedView, meeting?: string): { ok: boolean; note?: string }
  /**
   * Keeps an answer that came after Alex stopped waiting for it with the additions of the meeting it was
   * asked in, as add_to_brief would, and refused as add_to_brief is (after a leave, or once the meeting
   * is over). Without it, late answers are not kept.
   */
  lateAnswer?(meeting: string, question: string, answer: SessionAnswer): { ok: boolean; note?: string }
  /**
   * Posts a late answer in the chat of the meeting it was asked in, with its question, when the meeting heard only that
   * there was none: whether the chat took it, or null when it isn't to be posted there. typed: it was asked in the chat.
   */
  postLate?(meeting: string, question: string, answer: SessionAnswer, typed?: boolean): Promise<boolean> | null
  /**
   * What Alex did with the latest lines of the meeting with this key (the latest meeting if none), and why. Live
   * only, from memory. Without it, why_not_answered is refused as if Alex were in no meeting.
   */
  whyNotAnswered?(lines: number, meeting?: string): { ok: boolean; meeting?: string; lines?: LineVerdict[]; note?: string }
  /**
   * Sends Alex into a meeting, with its own brief if given (as the session sent it: the handler refuses one that isn't
   * text), and slides to present if given ({script, from}, as the session sent them). Resolves with a note for the
   * session and the meeting's key, or throws with the reason. wait: how long the session waits for that, where
   * its channel says, and a signal that aborts once it no longer does.
   */
  joinMeeting(meetingUrl: string, brief?: unknown, slides?: unknown, wait?: { answerWithinMs?: number; signal?: AbortSignal }): Promise<{ note: string; meeting?: string }>
  /** The presentation in the meeting with this key (the only one with slides if none). Without it, there is none. */
  slidesStatus?(meeting?: string): SlidesReply
  /** One of the owner's actions on the slides of that meeting. Without it, there is none. */
  slidesControl?(action: unknown, slide: unknown, meeting?: string): SlidesReply
  /** Which brief the meeting with this key uses. Without it, every meeting is unknown_meeting. */
  meetingBrief?(meeting: string): BriefFor
}

// The longest a claim can hold: next_question's longest wait (600 s) plus the assistant's grace period.
export const MAX_HOLD_MS = 11 * 60_000
// What get_transcript's max_chars may ask for: enough to follow the talk, at most a hand-off's worth.
export const TRANSCRIPT_MIN_CHARS = 500
export const TRANSCRIPT_MAX_CHARS = 60_000
// How many of a meeting's latest lines why_not_answered gives, unless asked for another number, and the most it keeps.
export const WHY_LINES = 10
export const WHY_MAX_LINES = 50
// How long, and how many, questions Alex stopped waiting for are remembered, so a late answer can still be
// kept. In memory only, and a meeting's words go at once when it ends with its transcript deleted (a leave
// or removal).
export const LATE_ANSWER_MS = 10 * 60_000
export const LATE_QUESTIONS_KEPT = 50
// How long Alex waits for the next part of an answer, and the most parts it takes: the turn is open meanwhile.
export const PART_WAIT_MS = 20_000
export const MAX_PARTS = 6
// How long a late reply's session waits to hear whether the chat took the answer: less than its channel waits for that.
const POSTED_WITHIN_MS = 2000
// A session's claim comes straight after its hello: whether it is to check its events is looked at once both are here.
const CHECK_AFTER_HELLO_MS = 100
// Why a late reply to a question from a meeting Alex was asked to leave, or removed from, is not kept.
export const LEFT_NOTE = `${identity.name} was asked to leave that meeting, or removed from it`

/** A question Alex is waiting for an answer to. */
interface Waiting {
  /** The sessions it is with: sent to, and none has said it can't take it. */
  links: Set<Link>
  /** Every session it has been sent to, so none is sent it twice. */
  tried: Set<Link>
  meeting: string
  question: string
  /** The rest of what was asked, to send it on to another session. */
  asked_by: string
  context: string
  /** It was typed in the meeting chat. */
  typed?: boolean
  /** The turn that asked. */
  signal?: AbortSignal
  /** why: set when Alex stopped waiting without an answer. */
  resolve: (answer: SessionAnswer | null, why?: GaveUp) => void
}

/** An answer whose next part Alex is waiting for. */
interface Rest {
  /** The session that sent the first part: the others come from it too. */
  link: Link
  meeting: string
  question: string
  /** The turn that asked: once it has stopped, the parts still to come are only kept. */
  signal?: AbortSignal
  /** How many parts have come. */
  parts: number
  resolve: (part: SessionAnswer | null) => void
}

/**
 * A question Alex stopped waiting for: when, why, and what a late answer needs to be kept. Once Alex is out
 * of its meeting (asked to leave, or removed), left is set and question is '': no word of it stays, only
 * that it was asked, so a late reply hears that nothing of that meeting is kept.
 */
interface Expired {
  at: number
  meeting: string
  question: string
  why: GaveUp
  left?: boolean
  /** Typed in the meeting chat. */
  typed?: boolean
  /** "Never mind" came after the promise to post it: a late answer is only kept. */
  withdrawn?: boolean
  /** The session whose late answer goes to the chat: the first to send some of it. */
  from?: Link
  /** The parts of a late answer that have come and are not in the chat yet, while more is to follow. */
  parts?: SessionAnswer[]
  /** Posts those when no more comes. */
  timer?: NodeJS.Timeout
}

/** One linked session. n numbers them in the order they linked, for the log. */
interface Link {
  ws: WebSocket
  n: number
  /** When it last claimed the questions (epoch ms); 0 if it never has. */
  at: number
  /** Until when its meeting-assistant is taking questions (epoch ms). */
  holdUntil: number
  /** The meetings its meeting-assistant named, or undefined when it takes any. */
  meetings?: string[]
  /** The meetings it was sent talk of. */
  talkOf: Set<string>
  /** Orders claims made in the same millisecond. */
  seq: number
  /** Whether it can be sent a question no meeting-assistant is taking (its hello says; an older channel can). */
  canPush: boolean
  /** It can't, only because nothing has shown yet that what it is sent reaches it. */
  unconfirmed: boolean
  /** The meeting it was asked to check its events for: once is enough. */
  checked?: string
  /** Its joins still being asked for, by request, to abort when it no longer waits for them. */
  joins: Map<string, AbortController>
}

const isOpen = (link: Link) => link.ws.readyState === WebSocket.OPEN
// The most recently used first: the latest claim, then the one linked last.
const byLatestUse = (a: Link, b: Link) => b.at - a.at || b.seq - a.seq || b.n - a.n
// What a meeting key can look like (they are random UUIDs): anything else is no meeting's.
const MEETING_KEY = /^[\w-]{1,100}$/
// How long after a meeting starts it is still not known that questions reach the session, before the log says so.
export const UNCONFIRMED_AFTER_MS = 30_000
/** What to do about it, for the log. */
const CHANNEL_FLAG = 'claude --dangerously-load-development-channels server:zoom-meeting'
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

export class SessionBridge {
  private links: Link[] = []
  private linked = 0
  private claims = 0
  private logged: string | null = null
  private waiting = new Map<string, Waiting>()
  private rests = new Map<string, Rest>()
  private expired = new Map<string, Expired>()
  /** The meetings that are on, the latest last. */
  private readonly meetings = new Set<string>()
  private readonly lateAnswerMs: number
  private readonly partWaitMs: number
  private readonly answerMs: number
  private readonly unconfirmedAfterMs: number

  /** options.lateAnswerMs: how long a late answer can still be kept. partWaitMs: PART_WAIT_MS. answerMs: SESSION_ANSWER_SECONDS.
   * unconfirmedAfterMs: UNCONFIRMED_AFTER_MS. Tests make them short. */
  constructor(
    private handlers: BridgeHandlers,
    options: { lateAnswerMs?: number; partWaitMs?: number; answerMs?: number; unconfirmedAfterMs?: number } = {},
  ) {
    this.lateAnswerMs = options.lateAnswerMs ?? LATE_ANSWER_MS
    this.partWaitMs = options.partWaitMs ?? PART_WAIT_MS
    this.answerMs = options.answerMs ?? config.sessionAnswerSeconds * 1000
    this.unconfirmedAfterMs = options.unconfirmedAfterMs ?? UNCONFIRMED_AFTER_MS
  }

  get connected(): boolean {
    return this.links.some(isOpen)
  }

  /**
   * Whether a question asked now can be taken only by a meeting-assistant: sessions are linked, and none of them can be
   * sent one (Codex's never can). Such a session says at once when none is taking questions (no_taker).
   */
  pullOnly(): boolean {
    const open = this.links.filter(isOpen)
    return open.length > 0 && open.every(l => !l.canPush)
  }

  /**
   * Who takes a question asked now, for /health: a meeting-assistant, the session itself, nobody, or 'unconfirmed': a
   * session that has not shown that what it is sent reaches it.
   */
  get questionsGoTo(): 'meeting_assistant' | 'session' | 'unconfirmed' | 'nobody' {
    const now = Date.now()
    const active = this.active
    const pool = active ? [active] : this.links.filter(isOpen)
    if (pool.some(l => l.holdUntil > now)) return 'meeting_assistant'
    // A question the active session can't take goes on to any other that can be sent one.
    if (this.links.some(l => isOpen(l) && l.canPush)) return 'session'
    return pool.some(l => l.unconfirmed) ? 'unconfirmed' : 'nobody'
  }

  /** The session questions go to, or null when no linked session has claimed them. */
  private get active(): Link | null {
    const now = Date.now()
    const open = this.links.filter(isOpen)
    const holding = open.filter(l => l.holdUntil > now)
    const pool = holding.length ? holding : open.filter(l => l.at > 0)
    let best: Link | null = null
    for (const l of pool) if (!best || l.at > best.at || (l.at === best.at && l.seq > best.seq)) best = l
    return best
  }

  /** The active session, or every open one when none has claimed. */
  private targets(): Link[] {
    const active = this.active
    this.logActive(active)
    return active ? [active] : this.links.filter(isOpen)
  }

  attach(ws: WebSocket): void {
    const link: Link = { ws, n: ++this.linked, at: 0, holdUntil: 0, seq: 0, canPush: true, unconfirmed: false, talkOf: new Set(), joins: new Map() }
    this.links.push(link)
    console.log(`[bridge] Coding session linked (${this.links.length} linked)`)
    this.send(link, { type: 'service', features: [...SERVICE_FEATURES] })
    ws.on('message', data => void this.onMessage(link, data.toString()))
    ws.on('error', () => {}) // close follows
    ws.on('close', () => {
      this.links = this.links.filter(l => l !== link)
      // Nobody to tell that the assistant has joined.
      for (const join of link.joins.values()) join.abort()
      // Questions sent only to this session can't be answered now, and Alex says it couldn't reach the owner's
      // notes. Questions sent to others still can be.
      for (const [id, w] of this.waiting) {
        if (!w.links.delete(link) || w.links.size) continue
        this.giveUp(id, w, 'unlinked')
      }
      for (const [id, rest] of this.rests) if (rest.link === link) this.endRest(id, rest, 'rest')
      console.log(`[bridge] Coding session unlinked (${this.links.length} linked)`)
      this.logActive(this.active)
    })
    this.logActive(this.active)
  }

  /** Sends a meeting event to the active session (every session if none has claimed). */
  notify(msg: ToSession): void {
    if (msg.type === 'meeting_ended' && !msg.transcript_file) this.forgetMeeting(msg.meeting)
    if (msg.type === 'meeting_started') this.meetings.add(msg.meeting)
    if (msg.type === 'meeting_ended') this.meetings.delete(msg.meeting)
    const targets = this.targets()
    const sent = msg.type === 'meeting_ended' && targets.length > 1 ? { ...msg, several: true } : msg
    for (const link of targets) this.send(link, sent)
    if (msg.type === 'meeting_ended') {
      // Another session's meeting-assistant may still have some of its talk to take.
      for (const link of this.links) if (link.talkOf.delete(msg.meeting) && !targets.includes(link)) this.send(link, { type: 'talk_over', meeting: msg.meeting })
    }
    if (msg.type === 'meeting_started') setTimeout(() => this.warnUnconfirmed(), this.unconfirmedAfterMs).unref()
  }

  /**
   * Gives what was said in a meeting to the session whose meeting-assistant takes that meeting's questions, or any meeting's.
   * Whether there is one: the talk never goes into a session itself, where each piece would start a turn, nor to an assistant
   * that is there for another meeting.
   */
  talk(meeting: string, n: number, text: string, view?: ViewOutcome): boolean {
    const now = Date.now()
    const takers = this.links.filter(l => isOpen(l) && l.holdUntil > now && (!l.meetings || l.meetings.includes(meeting)))
    const [taker] = takers.sort((a, b) => Number(Boolean(b.meetings)) - Number(Boolean(a.meetings)) || byLatestUse(a, b))
    if (!taker) return false
    taker.talkOf.add(meeting)
    this.send(taker, { type: 'talk', meeting, n, text, ...(view ? { view } : {}) })
    return true
  }

  /**
   * While a meeting is on whose questions would reach nobody, asks a session that may be able to take them to check that it
   * gets what it is sent. Not otherwise: that starts a turn in a session that may be there for something else.
   */
  private checkEvents(link: Link): void {
    const meeting = [...this.meetings].at(-1)
    if (meeting !== undefined && isOpen(link) && link.unconfirmed && ['unconfirmed', 'nobody'].includes(this.questionsGoTo) && link.checked !== meeting) {
      link.checked = meeting
      this.send(link, { type: 'check_events', meeting })
    }
  }

  /** Says in the log that the meeting's questions reach nobody, once its session has had the time to show that they do. */
  private warnUnconfirmed(): void {
    if (!this.meetings.size) return
    // meeting_started went only to the session the questions go to: another one may be able to take them.
    const targets = this.targets()
    for (const link of this.links) if (!targets.includes(link)) this.checkEvents(link)
    if (this.questionsGoTo !== 'unconfirmed') return
    console.warn(
      `[bridge] Questions won't reach ${identity.owner}'s session: it is linked, but shows no sign of getting what it is sent. ` +
        `Start Claude Code with "${CHANNEL_FLAG}", or have the meeting-assistant take the questions (next_question). ` +
        `Until then ${identity.name} says it can't reach ${identity.owner}'s notes.`,
    )
  }

  /**
   * A meeting that ends with its transcript deleted is one where someone asked Alex to leave, or removed
   * it: nothing of it is kept, so the words of its questions go too, those still waiting included (a late
   * answer to them would be refused anyway). Only that they were asked stays, until they would have been
   * forgotten in any case, so a reply to one hears that nothing is kept rather than to try add_to_brief.
   */
  private forgetMeeting(meeting: string): void {
    for (const [id, w] of this.waiting) if (w.meeting === meeting) this.giveUp(id, w, 'stopped')
    for (const [id, rest] of this.rests) if (rest.meeting === meeting) this.endRest(id, rest, 'stopped')
    for (const [id, e] of this.expired) if (e.meeting === meeting) this.expired.set(id, { at: e.at, meeting: e.meeting, why: e.why, question: '', left: true })
  }

  /**
   * Sends a question to the active session (every session if none has claimed), and on to others if it can't take it;
   * resolves with the first answer, or null on timeout, no session or no taker. signal: the turn that asked. When it
   * aborts (the meeting has moved on), Alex stops waiting at once and resolves null, and a reply that comes later goes
   * the late way. An answer sent in parts resolves with the first of them, which has the next (SessionAnswer.next). gaveUp: told why, when
   * Alex stops waiting without an answer, and how to have a late one not posted in the chat. typed: asked in the chat.
   */
  ask(
    { typed, ...q }: { question: string; asked_by: string; meeting: string; context: string; typed?: boolean },
    timeoutMs = this.answerMs,
    signal?: AbortSignal,
    gaveUp?: (why: GaveUp, withdraw?: () => void) => void,
  ): Promise<SessionAnswer | null> {
    // A turn that has already stopped asks nothing.
    if (signal?.aborted) return Promise.resolve(null)
    const targets = this.targets()
    if (!targets.length) return Promise.resolve(null)
    if (targets.length > 1) {
      console.warn(`[bridge] No coding session has claimed the questions, so this one goes to all ${targets.length} linked sessions. Use a zoom-meeting tool in ${identity.owner}'s session (join_meeting, reply or next_question) to claim them.`)
    }
    const id = randomUUID().slice(0, 8)
    return new Promise(resolve => {
      const stopped = () => this.giveUp(id, w, 'stopped')
      const w: Waiting = {
        links: new Set(targets),
        tried: new Set(targets),
        meeting: q.meeting,
        question: q.question,
        asked_by: q.asked_by,
        context: q.context,
        typed,
        signal,
        resolve: (answer, why) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', stopped)
          if (why) gaveUp?.(why, () => this.withdraw(id))
          resolve(answer)
        },
      }
      const timer = setTimeout(() => this.giveUp(id, w, 'timeout'), timeoutMs)
      timer.unref()
      signal?.addEventListener('abort', stopped, { once: true })
      this.waiting.set(id, w)
      for (const link of targets) this.send(link, { type: 'question', id, ...q })
    })
  }

  /** Alex stops waiting for the question, but it is remembered, with why, for a late answer. */
  private giveUp(id: string, w: Waiting, why: GaveUp): void {
    // Once only: whichever comes first of an answer, the timeout, the session unlinking or the turn stopping.
    if (this.waiting.get(id) !== w) return
    this.waiting.delete(id)
    this.remember(id, w, why)
    w.resolve(null, why)
  }

  /** "Never mind", after the promise to post its answer. */
  private withdraw(id: string): void {
    const asked = this.expired.get(id)
    if (!asked) return
    asked.withdrawn = true
    asked.parts = undefined
    clearTimeout(asked.timer)
  }

  /** Remembers a question Alex stopped waiting for, for a late answer to it. */
  private remember(id: string, { meeting, question, typed }: { meeting: string; question: string; typed?: boolean }, why: GaveUp): void {
    this.expired.set(id, { at: Date.now(), meeting, question, why, typed })
    // Forgotten on time even when nothing else happens on the bridge for hours: the words are the meeting's.
    setTimeout(() => this.expired.delete(id), this.lateAnswerMs).unref()
    this.forgetOldQuestions()
  }

  /** A part of an answer that is not its last: with it goes the wait for the next one, from the same session. */
  private firstOf(id: string, link: Link, part: SessionAnswer, { meeting, question, signal }: Pick<Rest, 'meeting' | 'question' | 'signal'>, parts: number): SessionAnswer {
    const next = new Promise<SessionAnswer | null>(resolve => {
      const timer = setTimeout(() => this.endRest(id, rest, 'rest'), this.partWaitMs)
      timer.unref()
      const rest: Rest = {
        link, meeting, question, signal, parts,
        resolve: answer => {
          clearTimeout(timer)
          resolve(answer)
        },
      }
      this.rests.set(id, rest)
    })
    return { ...part, next }
  }

  /** Alex stops waiting for more of an answer. A part that still comes is kept as a late answer is. */
  private endRest(id: string, rest: Rest, why: GaveUp): void {
    if (this.rests.get(id) !== rest) return
    this.rests.delete(id)
    this.remember(id, rest, why)
    rest.resolve(null)
  }

  /**
   * A question none of the sessions it is with can take: on to the linked session that can be sent one and was used
   * most recently, among those not sent it yet. When none is left, Alex stops waiting for it at once.
   */
  private passOn(id: string, w: Waiting, from: Link): void {
    const next = this.links.filter(l => isOpen(l) && l.canPush && !w.tried.has(l)).sort(byLatestUse)[0]
    if (!next) {
      console.log(`[bridge] No coding session could take a question (none has its meeting-assistant taking them, and none can be sent one): ${identity.name} says it couldn't reach ${identity.owner}'s notes`)
      // One that may not get it is sent it all the same: its answer goes in the chat, and shows that it does.
      const maybe = this.links.filter(l => isOpen(l) && l.unconfirmed && !w.tried.has(l)).sort(byLatestUse)[0]
      if (maybe) this.send(maybe, { type: 'question', id, question: w.question, asked_by: w.asked_by, meeting: w.meeting, context: w.context })
      return this.giveUp(id, w, 'no_taker')
    }
    console.log(`[bridge] Coding session #${from.n} could not take a question: it goes to session #${next.n}`)
    w.links.add(next)
    w.tried.add(next)
    this.send(next, { type: 'question', id, question: w.question, asked_by: w.asked_by, meeting: w.meeting, context: w.context })
  }

  /** Forgets the questions given up on more than lateAnswerMs ago, and the oldest past LATE_QUESTIONS_KEPT. */
  private forgetOldQuestions(): void {
    const since = Date.now() - this.lateAnswerMs
    // Oldest first: a Map keeps the order they were given up in.
    for (const [id, e] of this.expired) {
      if (e.at >= since && this.expired.size <= LATE_QUESTIONS_KEPT) break
      this.expired.delete(id)
    }
  }

  /**
   * A reply to a question Alex is no longer waiting for. It is never said. If Alex gave up on it lately (it
   * timed out, or the meeting moved on), it is kept with that meeting's additions, unless the meeting is
   * over or Alex was asked to leave it, so Alex answers from it if it comes up again. Each question is kept once, or, in
   * an answer sent in parts (more), each part of it.
   */
  private async lateReply(id: string, link: Link, answer: SessionAnswer, more = false): Promise<Omit<Ack, 'type' | 'request_id'>> {
    this.forgetOldQuestions()
    const asked = this.expired.get(id)
    if (!asked) {
      const why = 'another session answered it first, or it was asked too long ago'
      return { ok: false, note: `${identity.name} is not waiting for that answer: ${why}` }
    }
    // The chat gets one session's answer, never two mixed: what another sends is only kept.
    asked.from ??= link
    const theirs = asked.from === link
    if (theirs) clearTimeout(asked.timer)
    if (!more && theirs) this.expired.delete(id)
    if (asked.left) {
      console.log(`[bridge] An answer came for a meeting ${identity.name} was asked to leave or removed from: not kept`)
      return { ok: false, late: true, why: asked.why, kept: false, note: LEFT_NOTE }
    }
    // Alex told the meeting it had no answer: the chat gets it, in one message.
    // When no more of it comes, what has come goes there all the same, and anything after that in a message of its own.
    const forChat = theirs && !asked.withdrawn && (asked.why === 'timeout' || asked.why === 'unlinked' || asked.why === 'no_taker')
    if (forChat) asked.parts = [...(asked.parts ?? []), answer]
    if (forChat && more) asked.timer = setTimeout(() => this.expired.get(id) === asked && void this.postParts(asked), this.partWaitMs).unref()
    let kept: { ok: boolean; note?: string; posted?: boolean }
    try {
      kept = this.handlers.lateAnswer?.(asked.meeting, asked.question, answer) ?? { ok: false, note: 'this voice service does not keep late answers' }
    } catch (err) {
      kept = { ok: false, note: (err as Error).message }
    }
    const posted = kept.ok && forChat && !more ? await this.postParts(asked) : null
    if (posted !== null) kept = posted ? { ...kept, posted } : { ...kept, note: 'The meeting chat did not take it.' }
    // What happened, never what was said: no meeting content in the log.
    const outcome = kept.ok ? `kept with its meeting's additions${kept.posted ? ', and posted in the chat' : ''}` : `not kept (${kept.note})`
    console.log(`[bridge] An answer came after ${identity.name} had stopped waiting for it (${asked.why}): ${outcome}`)
    return { ok: false, late: true, why: asked.why, kept: kept.ok, ...(kept.posted ? { posted: true } : {}), ...(kept.note ? { note: kept.note } : {}) }
  }

  /** Posts what has come of a late answer: whether the chat took it (true while that takes long), or null when it isn't to be there. */
  private async postParts(asked: Expired): Promise<boolean | null> {
    const parts = asked.parts ?? []
    asked.parts = undefined
    try {
      const whole = joined(parts)
      const posting = whole.spoken || whole.detail ? (this.handlers.postLate?.(asked.meeting, asked.question, whole, asked.typed) ?? null) : null
      if (!posting) return null
      return await Promise.race([posting, new Promise<true>(resolve => setTimeout(() => resolve(true), POSTED_WITHIN_MS).unref())])
    } catch (err) {
      console.error('[bridge] a late answer could not be posted in the chat:', (err as Error).message)
      return false
    }
  }

  private send(link: Link, msg: ToSession): void {
    if (isOpen(link)) link.ws.send(JSON.stringify(msg))
  }

  /** One line when questions start going to a different session. */
  private logActive(active: Link | null): void {
    const now = active ? `#${active.n}` : this.connected ? 'all' : 'none'
    if (now === this.logged) return
    this.logged = now
    if (active) console.log(`[bridge] Questions now go to coding session #${active.n}`)
    else if (this.connected) console.log('[bridge] No session has claimed the questions: they go to every linked session')
  }

  /** Makes this link the one that claimed last, as of `at` (never later than now). */
  private claim(link: Link, at: number, holdUntil: number): void {
    const now = Date.now()
    link.at = Math.min(at > 0 ? at : now, now)
    link.holdUntil = Math.min(Math.max(0, holdUntil), now + MAX_HOLD_MS)
    link.seq = ++this.claims
    this.logActive(this.active)
  }

  private async onMessage(link: Link, raw: string): Promise<void> {
    let msg: FromSession
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }
    if (typeof msg?.type !== 'string') return
    switch (msg.type) {
      case 'hello':
        // Whether this session can be sent questions: said on every link, and again when it changes.
        if (typeof msg.can_push === 'boolean' && msg.can_push !== link.canPush) {
          link.canPush = msg.can_push
          link.unconfirmed = !msg.can_push && msg.unconfirmed === true
          // Said once a meeting is on, if it still is (warnUnconfirmed). A session linked during one is asked to check now.
          if (link.unconfirmed) {
            setTimeout(() => this.checkEvents(link), CHECK_AFTER_HELLO_MS).unref()
            break
          }
          console.log(
            msg.can_push
              ? `[bridge] Coding session #${link.n} can be sent questions`
              : `[bridge] Coding session #${link.n} can't be sent questions: only its meeting-assistant takes them`,
          )
        }
        break
      case 'no_taker': {
        // Once every session the question is with has said so, it goes on to another, or Alex stops waiting.
        const id = String(msg.id ?? '')
        const w = this.waiting.get(id)
        if (!w || !w.links.delete(link) || w.links.size) break
        this.passOn(id, w, link)
        break
      }
      case 'claim':
        this.claim(link, num(msg.at), num(msg.hold_until))
        link.meetings = Array.isArray(msg.meetings) ? msg.meetings.filter(m => typeof m === 'string').slice(0, 100) : undefined
        break
      case 'reply': {
        // Answering a question claims the next ones, keeping any hold its assistant has.
        this.claim(link, Date.now(), link.holdUntil)
        const id = String(msg.id ?? '')
        const answer: SessionAnswer = { spoken: String(msg.spoken ?? ''), detail: msg.detail ? String(msg.detail) : undefined }
        // The first reply wins, whichever session sends it.
        const w = this.waiting.get(id)
        const rest = this.rests.get(id)
        const more = msg.more === true
        let result: Omit<Ack, 'type' | 'request_id'>
        if (w) {
          this.waiting.delete(id)
          w.resolve(more ? this.firstOf(id, link, answer, w, 1) : answer)
          result = { ok: true }
        } else if (rest?.link === link) {
          this.rests.delete(id)
          const parts = rest.parts + 1
          const goesOn = more && parts < MAX_PARTS
          // The meeting has moved on since the part before: this one is kept, as a late answer, and the session is told so.
          const stopped = rest.signal?.aborted === true
          if (stopped) this.remember(id, rest, 'stopped')
          // The wait for the next part starts before this one is kept: it may be here already.
          const keeping = stopped ? this.lateReply(id, link, answer, goesOn) : null
          const part: SessionAnswer = keeping ? { ...answer, late: true } : answer
          rest.resolve(goesOn ? this.firstOf(id, link, part, rest, parts) : part)
          const late = await keeping
          result = late ?? { ok: true, ...(more && !goesOn ? { note: `that is the last part ${identity.name} takes of one answer: put anything else in the chat with post_chat` } : {}) }
        } else {
          result = await this.lateReply(id, link, answer, more)
        }
        // The session hears whether Alex will say it, so it never takes an answer as given when it wasn't.
        if (typeof msg.request_id === 'string' && msg.request_id) this.send(link, { type: 'ack', request_id: msg.request_id, ...result })
        break
      }
      // Answers to requests go back to the session that asked, active or not.
      case 'get_transcript': {
        const asked = typeof msg.max_chars === 'number' && Number.isFinite(msg.max_chars) ? Math.round(msg.max_chars) : undefined
        const maxChars = asked === undefined ? undefined : Math.min(TRANSCRIPT_MAX_CHARS, Math.max(TRANSCRIPT_MIN_CHARS, asked))
        const meeting = typeof msg.meeting === 'string' && msg.meeting ? msg.meeting : undefined
        this.send(link, { type: 'transcript', request_id: msg.request_id, text: this.handlers.transcript(maxChars, meeting) })
        break
      }
      case 'why_not_answered': {
        // Like get_transcript, it does not take the questions: finding out why a line was ignored is not answering.
        const asked = typeof msg.lines === 'number' && Number.isFinite(msg.lines) ? Math.round(msg.lines) : WHY_LINES
        const lines = Math.min(WHY_MAX_LINES, Math.max(1, asked))
        const meeting = typeof msg.meeting === 'string' && msg.meeting ? msg.meeting : undefined
        let result: { ok: boolean; meeting?: string; lines?: LineVerdict[]; note?: string }
        try {
          result = this.handlers.whyNotAnswered?.(lines, meeting) ?? { ok: false, note: `${identity.name} is not in a meeting right now` }
        } catch (err) {
          result = { ok: false, note: (err as Error).message }
        }
        this.send(link, { type: 'verdicts', request_id: msg.request_id, ...result })
        break
      }
      case 'post_chat': {
        // Keyed like get_transcript, so a meeting's follow-up never lands in another meeting's chat.
        const meeting = typeof msg.meeting === 'string' && msg.meeting ? msg.meeting : undefined
        let result: { ok: boolean; note?: string }
        try {
          result = await this.handlers.postChat(String(msg.message ?? ''), meeting)
        } catch (err) {
          result = { ok: false, note: (err as Error).message }
        }
        this.send(link, { type: 'ack', request_id: msg.request_id, ok: result.ok, note: result.note })
        break
      }
      case 'set_brief': {
        // A brief that can't be saved (too long, or the file can't be written) is refused with why. A throw here would
        // be an unhandled rejection, which stops the service, and every meeting with it, as a crash.
        let result: { ok: boolean; note?: string } = { ok: true }
        try {
          this.handlers.setBrief(String(msg.markdown ?? ''))
        } catch (err) {
          result = { ok: false, note: (err as Error).message }
        }
        this.send(link, { type: 'ack', request_id: msg.request_id, ...result })
        break
      }
      case 'add_to_brief': {
        // Like set_brief, it does not take the questions: a session getting ahead of them is not answering them.
        const meeting = typeof msg.meeting === 'string' && msg.meeting ? msg.meeting : undefined
        let result: { ok: boolean; note?: string }
        try {
          const none = { ok: false, note: `${identity.name} is not in a meeting right now` }
          result = this.handlers.addToBrief?.(String(msg.text ?? ''), meeting) ?? none
        } catch (err) {
          result = { ok: false, note: (err as Error).message }
        }
        this.send(link, { type: 'ack', request_id: msg.request_id, ok: result.ok, note: result.note })
        break
      }
      case 'share_view': {
        // Like add_to_brief, it does not take the questions.
        const meeting = typeof msg.meeting === 'string' && msg.meeting ? msg.meeting : undefined
        const detail = typeof msg.detail === 'string' && msg.detail.trim() ? msg.detail : undefined
        let result: { ok: boolean; note?: string }
        try {
          const none = { ok: false, note: `${identity.name} is not in a meeting right now` }
          result = this.handlers.shareView?.({ about: String(msg.about ?? ''), spoken: String(msg.spoken ?? ''), ...(detail ? { detail } : {}), heard: num(msg.heard) }, meeting) ?? none
        } catch (err) {
          result = { ok: false, note: (err as Error).message }
        }
        this.send(link, { type: 'ack', request_id: msg.request_id, ok: result.ok, note: result.note })
        break
      }
      case 'join_meeting': {
        // The session that sends Alex into a meeting gets its questions.
        this.claim(link, Date.now(), link.holdUntil)
        const waiting = new AbortController()
        link.joins.set(msg.request_id, waiting)
        try {
          // Passed on as it came, so a brief that isn't text is refused rather than left out (the shared brief instead).
          const brief = msg.brief ?? undefined
          // So are slides: a script that isn't text, or slides_from alone, is refused rather than joined without them.
          const script = msg.slides ?? undefined
          const from = msg.slides_from ?? undefined
          const slides = script === undefined && from === undefined ? undefined : { script, from }
          const answerWithinMs = Number.isFinite(msg.answer_within_ms) ? msg.answer_within_ms : undefined
          const { note, meeting } = await this.handlers.joinMeeting(String(msg.meeting_url ?? ''), brief, slides, { answerWithinMs, signal: waiting.signal })
          this.send(link, { type: 'ack', request_id: msg.request_id, ok: true, note, meeting })
        } catch (err) {
          this.send(link, { type: 'ack', request_id: msg.request_id, ok: false, note: (err as Error).message })
        } finally {
          link.joins.delete(msg.request_id)
        }
        break
      }
      case 'cancel_join':
        link.joins.get(msg.request_id)?.abort()
        break
      case 'slides_status':
      case 'slides_control': {
        // Like get_transcript, neither takes the questions: steering the slides is not answering them.
        const meeting = typeof msg.meeting === 'string' && msg.meeting ? msg.meeting : undefined
        let result: SlidesReply
        try {
          const none: SlidesReply = { ok: false, note: `${identity.name} has no slides to present in any meeting right now` }
          result =
            (msg.type === 'slides_status' ? this.handlers.slidesStatus?.(meeting) : this.handlers.slidesControl?.(msg.action, msg.slide, meeting)) ?? none
        } catch (err) {
          result = { ok: false, note: (err as Error).message }
        }
        const { status, ...rest } = result
        this.send(link, { type: 'ack', request_id: msg.request_id, ...rest, ...(status ? { slides: status } : {}) })
        break
      }
      case 'get_brief': {
        // Read only, like get_transcript: it does not take the questions. Anything that goes wrong is unknown_meeting,
        // so the session gets no brief rather than a wrong one.
        let found: BriefFor = { brief_for: 'unknown_meeting' }
        if (typeof msg.meeting === 'string' && MEETING_KEY.test(msg.meeting)) {
          try {
            found = this.handlers.meetingBrief?.(msg.meeting) ?? found
          } catch {
            // found stays unknown_meeting
          }
        }
        this.send(link, { type: 'brief', request_id: msg.request_id, ...found })
        break
      }
    }
  }
}
