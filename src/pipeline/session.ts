// One live conversation: the agent page streams meeting audio in, and the assistant's voice streams back out.
// The notes use the default name, Alex; the assistant's name comes from src/identity.ts.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import WebSocket from 'ws'
import { BriefAdditions, quotedQuestion } from '../brain/additions.ts'
import type { Brain, BrainEvent, Wanted } from '../brain/brain.ts'
import { type Attention, attention, endsOnQuestion, followOn, goesOn, isFillerOnly, wordsThatCount } from '../brain/attention.ts'
import { COURTESY_GAP_MS, courtesy } from '../brain/courtesy.ts'
import { type Source, linksLeftOut, ownersTexts, withoutLinks } from '../brain/details.ts'
import { type HandReply, handReply, topicOf } from '../brain/hand.ts'
import { type Expression, LAUGH_GAP_MS, expressed, isLaugh, withoutExpressions } from '../brain/expressions.ts'
import { type LightRecord, jokesRequest, lightLine, mayBeLight, plainByBrief } from '../brain/humour.ts'
import { type Mode, modeRequest } from '../brain/mode.ts'
import { spoken } from '../brain/spoken.ts'
import { isCancelRequest, isLeaveReply, isLeaveRequest } from '../brain/text.ts'
import { asksToStop, invitesView, viewsOffByBrief, viewsRequest } from '../brain/views.ts'
import { type GaveUp, type LineVerdict, type OfferedView, type SessionAnswer, type SessionBridge, type ToSession, wholeAnswer } from '../bridge.ts'
import {
  BACK_LINE, CHECKING_LINES, FAILED_LINE, GOODBYE_LINE, HELLO_LINE, type HintPlatform, IN_CHAT_POST, LEAVE_LINE, NOT_YET_LINE, NO_JOKES_LINE, NO_VIEWS_LINE, POSTED_LINE, PROGRESS_LINES, QUIET_POST, REFUSAL_LINE, SESSION_OFFLINE_LINE, SLIDES_LINES, SLOW_LINES, SOURCE_LINES, handPost, joinLine,
} from '../consent.ts'
import { config } from '../config.ts'
import { PARTICIPANT_LABEL, SLIDES_LABEL, identity } from '../identity.ts'
import { type MinutesInput, writeMinutes } from '../minutes.ts'
import { ModelError } from '../models/compatible.ts'
import { sameSecret } from '../network.ts'
import * as recall from '../recall.ts'
import { PACK } from '../languages.ts'
import { ChatBudget, IN_CHAT, chatText, ownMessage, typedToAgent } from '../chat.ts'
import type { RecallChatMessage } from '../speakers/events.ts'
import type { SpeakerNames, Span } from '../speakers/names.ts'
import { type Ending, type SpeakerProbe, probeCodeword } from '../speakers/probe.ts'
import type { TestLineOutcome } from '../sharetest/protocol.ts'
import { type OfferKind, neverMindCarryOn, slideRequest, stopsSlides } from '../slides/commands.ts'
import { type NarrationTag, Presenter, type PresenterHost, type PresenterSlide, type PresenterTiming } from '../slides/presenter.ts'
import type { SlideSurface } from '../slides/surface.ts'
import { type Line, Transcript } from '../transcript.ts'
import { FluxStream, SAMPLE_RATE, type TurnInfo } from './deepgram.ts'
import { Hand, type HandHost, type HandRecord, type HandTiming, MAX_UNWANTED, type Raised, newHandRecord } from './hand.ts'
import { type ListenHost, type ListenTiming, Listener } from './listen.ts'
import { PAGE_LEAD_MS, Playback } from './playback.ts'
import { AnswerTimer, type TurnEnd } from './timing.ts'
import { PREVIOUS_CHARS, type Speak, speakLive } from './tts.ts'
import { type Outcome, type Reading, type Verdict, Verdicts } from './verdicts.ts'

export interface SessionOptions {
  /** The random key in the bot page's URL, for the meeting this session is part of. */
  meetingKey: string
  /** The meeting's Recall bot. Without it nothing is posted in the meeting and there are no minutes. */
  botId?: string
  /** The meeting platform's name (Zoom, Google Meet, Microsoft Teams), for the minutes. */
  platform?: string
}

export interface SessionDeps {
  /** Without stillWanted (a test's fake), an answer that took a while is always said. */
  brain: Pick<Brain, 'respond'> & Partial<Pick<Brain, 'stillWanted' | 'offer' | 'handAnswered' | 'lightReply' | 'viewFits'>>
  bridge: SessionBridge
  brief: () => string
  speak?: Speak
  flux?: () => Flux
  /** The Recall calls a bot session makes (the real ones unless a test passes fakes; without botLeftCall, no probe). */
  recall?: Pick<typeof recall, 'sendChat' | 'leaveCall' | 'deleteMedia' | 'howBotEnded'> & Partial<Pick<typeof recall, 'botLeftCall'>>
  /** Writes the minutes and resolves with their file, or throws why not (writeMinutes unless a test passes one). */
  writeMinutes?: (input: MinutesInput) => Promise<string>
  /** How long the bot waits after the goodbye has gone out before it drops (ms). By default, until it has played. */
  leaveDelayMs?: number
  /** How long the end of a meeting waits for speech recognition's last words (ms). */
  sttFlushMs?: number
  /** How long after the page connects Alex says the consent line (ms). */
  greetDelayMs?: number
  /** How long after Alex ends an answer on a question the next line is taken as the reply (ms). */
  replyWindowMs?: number
  /** How long after someone says just "Alex?" the next line goes to Alex (ms). */
  calledWindowMs?: number
  /** How long after a line with the name in it the log says that it got no answer (LET_PASS_MS). */
  letPassMs?: number
  /** How long Alex waits for the owner's session before saying that it is still checking, and before each time after (ms). */
  progressAfterMs?: number
  /** How long Claude may take to start an answer before Alex says, once, that it needs a moment (ms). */
  slowAfterMs?: number
  /** The time (epoch ms) for following what the page has played of Alex's voice: Date.now unless a test passes one. */
  clock?: () => number
  /** How long the page stays paused for someone who started talking over Alex, with no words yet that stop it (ms). */
  pauseMaxMs?: number
  /**
   * How long a page whose connection dropped has to come back (ms): the session carries on meanwhile, and ends if it
   * doesn't. 0 or unset: the page going ends the session at once.
   */
  reconnectMs?: number
  /** How long a turn someone is in the middle of when the page drops is left open for the page to come back (ms). */
  sttHoldMs?: number
  /**
   * The meeting's speaker probe (SPEAKER_PROBE, and a meeting joined with --speaker-probe): told when turns start and
   * end and when Alex's voice plays, never what was said; dropped on "please leave"; written as the meeting ends.
   */
  speakerProbe?: Pick<SpeakerProbe, 'turnStarted' | 'fluxLag' | 'turnEnded' | 'agentAudio' | 'agentStopped' | 'discard' | 'write'>
  /**
   * Who seems to have said what, where SPEAKER_NAMES is on for the meeting's platform: asked for a name for each line,
   * and dropped on "please leave". Without it, everyone but Alex is "Speaker".
   */
  speakerNames?: Pick<SpeakerNames, 'nameAt' | 'nameOf' | 'whoAt' | 'agentAudio' | 'agentStopped' | 'discard'>
  /** How long a question typed in the chat waits for the owner's session before it is told so there (ms). */
  chatCheckingMs?: number
  /** RAISE_HAND: it raises its hand for a question nobody answers (src/pipeline/hand.ts), with these timings in place of its own. Off without it, and outside English. */
  raiseHand?: Partial<HandTiming>
  /**
   * SHARE_VIEWS: the owner's session follows the talk and may have it offer a view (src/pipeline/listen.ts), with a raised hand or
   * aloud, with these timings in place of its own. Off without it, and outside English.
   */
  shareViews?: { how: 'hand' | 'aloud'; timing?: Partial<ListenTiming>; hand?: Partial<HandTiming> }
  /**
   * SHARE_VIEWS is on, though this meeting's brief may say "Views: off" (then shareViews is left out): "Alex, only speak when we ask"
   * and "Alex, stop raising your hand" are understood all the same. As with shareViews, unless it is given.
   */
  viewWords?: boolean
  /** Whether it may take a joke, where neither the brief nor the meeting says otherwise (HUMOUR, unless a test says). */
  humour?: boolean
  /** How long after a line its name is looked at again, with the events that came late (ms). */
  nameSettleMs?: number
  /**
   * Only for a meeting joined with slides to present: its share, its slides and its platform. The session then owns a
   * Presenter (src/slides/presenter.ts), says the consent line of a meeting with slides, and reads slide commands.
   * Without it, the session is exactly what it always was.
   */
  slides?: SessionSlides
}

/** What a meeting with slides gives its session. */
export interface SessionSlides {
  /** The meeting's slide share (the server's ShareControl, or a test's fake). */
  surface: SlideSurface
  /** The meeting's slides, in page order: the surface's images are in the same order. */
  slides: readonly PresenterSlide[]
  /** The meeting's platform, for the hint after "no" to "Can everyone see my slides?". */
  platform: HintPlatform
  /** The page to start from (join --from). */
  from?: number
  /** What the owner calls the presentation (the script's title, else the deck's label): for the minutes only. */
  title?: string
  /** The presenter's timings, which tests make short. */
  timing?: Partial<PresenterTiming>
}

/** What a session uses of speech recognition: a FluxStream, unless a test passes a fake (which may not end turns). */
type Flux = Pick<FluxStream, 'send' | 'close' | 'on'> & Partial<Pick<FluxStream, 'forceEndTurn' | 'audioTime' | 'streamSeconds'>>

type MeetingEnded = Extract<ToSession, { type: 'meeting_ended' }>

/** What the log says of an error: its code (ENOSPC, or Claude's HTTP status), never its message, unless that is known to quote nothing. */
function errorCode(err: unknown): string {
  if (err instanceof ModelError) return err.message
  const { code, status } = (err ?? {}) as { code?: unknown; status?: unknown }
  if (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)) return code
  if (typeof status === 'number') return `HTTP ${status}`
  return 'error'
}

// When Alex ends an answer on a question, it has handed the turn back: the next thing anyone says within
// this time is taken as the reply, without the name. An answer that ends on a statement opens nothing,
// so "great, thanks" or the conversation carrying on around Alex is not answered.
const REPLY_WINDOW_MS = 30_000
// A question typed in the chat that waits longer than this for the owner's session gets "let me check" there first.
const CHAT_CHECKING_MS = 3_000
// How many typed questions may wait while one is answered: more are left out, so a flood of them costs little.
const MAX_TYPED_WAITING = 5
// The longest chat message each platform takes is 4,000 characters or a little more (Recall, "Sending Chat Messages").
const MAX_CHAT_POST = 3_900
// In a reply window that is someone else's (someoneElse), a line of up to this many words that asks nothing is still
// taken: a colleague may answer for them ("The second one."). A longer one is talk between people.
const REPLY_FOR_ANOTHER_WORDS = 8
// How long after a line its name is settled: Recall's word of who was speaking can come a second or two late.
const NAME_SETTLE_MS = 3_000
// How often it looks whether the room, or Alex, is done talking, before it takes such a line after all (ms; see lookAgain).
const LOOK_AGAIN_MS = 100
// When someone says just "Alex?", Alex says nothing, but the next thing said within this time goes to it.
const CALLED_WINDOW_MS = 10_000
// After an answer about a slide, someone asked someone else something: for this long a question without the name may still be Alex's.
const ASIDE_MS = 15_000
// Answered again while parts of the owner's session's answer still come, Alex waits this long for them at most, then answers
// from what it has. They usually come within two seconds of each other.
const REST_WAIT_MS = 5_000
// Of the ways to say never mind, those that say the answer isn't wanted, and not only that it is fine without one.
const NOT_WANTED = /\b(?:never\s*mind|forget|cancel|skip|scratch|ignore|disregard|no\s+need|not\s+needed|don['’]?t\s+bother|stop|leave\s+it)\b/i
// While the owner's session works on an answer, Alex says this often that it is still checking, so the meeting doesn't think
// it forgot the question. It stops waiting after SESSION_ANSWER_SECONDS (src/bridge.ts).
const PROGRESS_AFTER_MS = 10_000
// This many words that count (wordsThatCount), said by people to each other while the owner's session works on a question,
// and the meeting may no longer want its answer aloud: Alex looks at what was said before it speaks (see whereTo).
const TALKED_ON_WORDS = 2
// How much of that talk it looks at: the latest lines.
const TALKED_ON_LINES = 30
// When Claude has not given a first sentence by then, Alex says "One moment.", so the meeting knows it heard. Usually it
// takes one or two seconds; a request that is made again (REPLY_STARTS_MS in src/brain/brain.ts) takes over ten.
const SLOW_AFTER_MS = 4000
// A session that can take questions only through its meeting-assistant (Codex; OpenCode before its channel knows the
// owner's session) says within milliseconds that nobody there is taking them. Alex gives it this long before saying it
// is checking, so it then says at once that it can't reach the owner's notes, rather than first that it is checking.
const NO_TAKER_WAIT_MS = 200
// A question handed to the owner's session carries the meeting so far, not just its last minutes, so the
// meeting-assistant has the full context for a deep dive: about an hour of speech.
export const HANDOFF_CONTEXT_CHARS = 60_000
// Deepgram can still send what it heard last after the page has gone: closing the stream first ends the turn in
// progress (ForceEndTurn), so its words come, then the stream closes about a second after CloseStream. The end of the
// meeting waits this long at most for those words.
const STT_FLUSH_MS = 1500
// Alex's voice goes to the page as 16 kHz mono 16-bit audio: 32 bytes for each millisecond it plays.
const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000
// After the goodbye has played, the bot waits this much longer before it drops, so its last word isn't cut.
const LEAVE_MARGIN_MS = 500
// Someone who starts talking over Alex pauses it at once (see turnStarted). With no words yet that stop it, the page
// resumes after this long, so a cough Deepgram is slow to end the turn on doesn't leave the meeting in silence. The
// turn is still watched after that: words that come later still stop Alex.
export const PAUSE_MAX_MS = 1500
// Speech that starts with no more than this much of the line left to play, and nothing more going out, neither pauses
// nor stops Alex: it is someone answering as a question ends. Pausing would cut the last word, and lose the reply.
export const TAIL_MS = 400
// How many words that count (wordsThatCount: not a filler, not "mm-hm", "yeah" or "I see", and the name always) stop
// Alex: 2 while the turn goes on, since Deepgram may still be partway through it, and 1 once it has ended. A single
// stray word is often noise.
export const STOP_WORDS_PARTIAL = 2
export const STOP_WORDS_FINAL = 1
// People pause in the middle of a question, and speech recognition ends their turn there. A line that starts within this
// long of a line Alex is answering, before the meeting has heard much of the answer, is read with it: Alex answers the two
// as one (see follows).
export const FOLLOW_ON_MS = 4000
// "Much of the answer": this much of Alex's voice, played (ms). Someone going on with their question talks over the first
// word or two. Later than that, they are talking over an answer they have heard.
export const FOLLOW_ON_HEARD_MS = 1000
// How many lines without the name are read into one question or make Alex start its answer again, so a room that talks on
// can't keep it starting over.
export const FOLLOW_ON_MAX = 3
// When the page drops, a turn someone is in the middle of is left open this long, so a page back within it keeps the
// turn whole. Then it is ended on the words heard so far (ForceEndTurn): Deepgram drops a turn left open when it closes
// a stream that gets no audio (after about 10 s).
export const STT_HOLD_MS = 3000
// A clear or a pause sent this long before the page was last heard from may still have been lost in a drop: the way to
// the page can die a little before the way from it. About one heartbeat.
const STOP_LOST_MARGIN_MS = 1000
/**
 * How the session closes the page's connection, so the page knows not to come back: the meeting's session is over
 * (asked to leave or removed, the meeting ended, the time limit, the service stopping), or could not start. Any other
 * close and the page reconnects. public/agent.js has the same codes.
 */
export const PAGE_CLOSE = Object.freeze({ over: 4000, cannotStart: 4003 })
/**
 * What the bot page shows when something fails. The page is the assistant's camera, so the whole meeting reads it: it
 * gets these fixed words, never the error itself (a provider's reply can hold account details or request ids, and a
 * setting's error names files on this computer). The error goes to the service's log.
 */
export const PAGE_ERRORS = Object.freeze({
  /** A turn failed: Claude or ElevenLabs. The assistant goes on listening. */
  answer: "couldn't answer that",
  /**
   * Speech recognition has stopped: Deepgram refused the key, or could not be reached for 5 s while the meeting's
   * audio came in. The page is sent {type: 'hearing'} once it is back, to clear it.
   */
  hearing: "can't hear the meeting",
  /**
   * The meeting's session could not start (a key not set, a data folder it can't write to). The page is closed with
   * PAGE_CLOSE.cannotStart, so it doesn't try again.
   */
  start: "can't start",
})

// How Alex came to leave a meeting with nothing kept: asked to ("Alex, please leave"), or removed
// from the meeting by the host (Recall's bot_kicked_from_call), which counts the same.
type Left = 'asked' | 'removed'
const LEFT_NOTES: Record<Left, string> = {
  asked: `${identity.name} was asked to leave, so it deleted the transcript and wrote no minutes.`,
  removed: `${identity.name} was removed from the meeting, so it deleted the transcript and wrote no minutes.`,
}
// When Recall cannot say whether Alex was removed: no minutes, in case it was, but nothing is deleted on a guess.
const unconfirmedNote = (why: string) =>
  `Could not confirm how the meeting ended (${why}), so there are no minutes, in case ${identity.name} was removed from it. ` +
  'The transcript is kept.'
// When an earlier session of the meeting had already reported its files.
const LEFT_EARLIER_NOTE =
  ` The transcript and minutes named in the earlier meeting_ended for this meeting were deleted too, at a participant's request: tell ${identity.owner}, and do not pass them on again.`
const STOPPED_NOTE = 'The voice service stopped before the minutes were written. The transcript is kept.'
// Posted in the meeting chat when a meeting reaches MAX_MEETING_MINUTES, just before the bot leaves the call.
export const timeLimitLine = (minutes: number) =>
  PACK?.timeLimit(minutes) ??
  `I've reached the time limit for one meeting (${minutes} minutes), so I'm leaving the call now.`
// Said with each question to the owner's session, whose words Alex says as they are.
const ANSWER_IN = PACK ? ` (the meeting is in ${PACK.english}: write your answer in ${PACK.english})` : ''
// How long the bot waits for Recall to post that line before it leaves all the same (ms).
const TIME_LIMIT_CHAT_WAIT_MS = 10_000

// Bots whose media Recall has been asked to delete (the request is still trying, or it worked), so
// each bot is asked once however its sessions end. One that gave up may be asked again by a later session.
const mediaDeletions = new Set<string>()

/** Asks Recall to delete the bot's media, once per bot. Not awaited: it keeps trying until the bot has finished. */
function deleteMediaOnce(botId: string, deleteMedia: (botId: string) => Promise<boolean>): void {
  if (mediaDeletions.has(botId)) return
  mediaDeletions.add(botId)
  deleteMedia(botId)
    .then(deleted => {
      if (!deleted) mediaDeletions.delete(botId)
    })
    .catch(() => mediaDeletions.delete(botId))
}

/**
 * What a meeting has on record, across its sessions. A meeting has one (a page that drops comes back to the same
 * session), but nothing here counts on it. When anyone asks Alex to leave, or removes it, in any of them, all of it
 * goes and no session of that meeting records anything or writes minutes again.
 */
interface MeetingRecords {
  /** Its sessions whose meeting_ended has not been sent yet. */
  sessions: Set<MeetingSession>
  /** Every transcript and minutes file its sessions have written. */
  files: Set<string>
  /** Set once Alex was asked to leave the meeting, or removed from it. */
  left: Left | null
  /** A meeting_ended naming a transcript or minutes file has been sent for it. */
  reported: boolean
  /** What the owner's session added to the brief during the meeting, for every session of it. */
  additions: BriefAdditions
  /** How many typed questions it has answered, in every session of it. */
  chat: ChatBudget
  /** How the meeting wants Alex's answers: aloud unless someone has said otherwise (src/brain/mode.ts). */
  mode: Mode
  /** When its hand was last raised, and how often nobody wanted it. */
  hand: HandRecord
  /** When it last answered a hello and a goodbye (by the clock). */
  courtesies: { hello: number; goodbye: number }
  /** Whether it may joke, as far as the people in it have said ("Alex, no jokes"), and the light lines it has had. */
  jokes: boolean
  light: LightRecord
  /** Whether it may offer views, as far as the people in it have said ("Alex, only speak when asked"). */
  views: boolean
}

/** One line someone said, and where in the meeting's audio, by which the platform's word of who was speaking names them. */
interface Said {
  text: string
  /** Null where the meeting has no speaker names, or it isn't known. */
  span: Span | null
}

/** A question Alex is answering, or was stopped from answering, for the lines that follow straight on (see follows). */
interface OpenQuestion {
  /** All of it: every line read into it so far. */
  text: string
  /** Those lines one by one, for who said each (attributed). */
  lines: readonly Said[]
  /** Where the lines of everyone whose question it is were said: theirs, and in a reply, of whoever asked before it (someoneElse). */
  askers: readonly (Span | null)[]
  /** The last of those lines. */
  last: string
  /** How many lines without the name were read into it, or made Alex start its answer again. */
  added: number
  /** It is more than one line. */
  inParts: boolean
  /** The verdict of its last line, which follows what comes of it. */
  verdict: Verdict
  /** When its last line ended (by the clock). */
  at: number
  /** The turn it is answered in. Null while it waits for the consent line. */
  signal: AbortSignal | null
  /** When the page plays its answer, from the first of it to the last sent so far (by the clock). Null before any. */
  sound: { from: number; to: number } | null
  /** Alex has said that it needs a moment: that is no part of the answer, so sound leaves it out. */
  slow?: boolean
  /** It is answered in the meeting chat, as the meeting asked: nothing of it is said, so talk doesn't stop it. */
  posted?: boolean
  /** Its answer is in the chat: a later line that stops the turn no longer cuts it off. */
  sent?: boolean
  /** What people have said to each other since the owner's session was asked (see whereTo). */
  since?: Said[]
  /**
   * The meeting has heard all there is so far of the owner's session's answer, and Alex waits for its next part, or has a
   * part (or the whole answer) and hasn't begun to say it.
   */
  rest?: boolean
  /** Called as the first of a part goes out to the page. */
  onSound?: () => void
  /** Alex has said that its answer goes to the chat if it comes: takes that back. */
  promised?: () => void
  /** Once every part of the owner's session's answer is with the additions (keepAnswer): answered again, Alex has it all. */
  kept?: Promise<void>
  /** Nobody asked it: it is a view the owner's session has Alex offer (src/pipeline/listen.ts), and text its subject. */
  view?: {
    given: OfferedView
    /** Someone told Alex, with its hand up for it, to go ahead. Else Alex says it of its own accord. */
    invited: boolean
    /** Called once, when the meeting begins to hear it, or has it in the chat. */
    sounded: () => void
    /** The meeting has it, and its detail: said again, neither goes out twice. */
    had?: boolean
    detailed?: boolean
  }
  timer: AnswerTimer
}

/** The turn someone is in the middle of, as it stood when it started. */
interface Talk {
  /** When it started (by the clock). */
  from: number
  /** The question it follows on from: one the meeting had heard little or nothing of the answer to. */
  question: OpenQuestion | null
  /** It started within FOLLOW_ON_MS of that question. */
  soon: boolean
  /** It stopped that question's answer. */
  cut: boolean
  /** It stopped a view nobody had asked for, however much of it had been heard. */
  cutView?: boolean
}

/** An answer's details as they are posted: with the line that says where they came from. */
const withSource = (details: { text: string; source: Source }) => `${withoutSources(details.text)}\n${SOURCE_LINES[details.source]}`
// Such a line, however Claude was made to write it: only the assistant adds one.
const SOURCE_SAID = new RegExp(
  Object.values(SOURCE_LINES)
    .map(line => line.replace(/\.$/, '').replace(/[\\^$.*+?()[\]{}|]/g, '\\$&').replace(/['’]/g, `['’‘\`´]`).replace(/\s+/g, '\\s+'))
    .join('|')
    .replace(/^.*$/s, all => `(?:${all})\\.?`),
  'giu',
)
const withoutSources = (text: string) => text.replace(SOURCE_SAID, '').trim()

/** How often it looks whether the page has played an answer, before its details are posted (ms). */
const HEARD_CHECK_MS = 50

/** How much of the meeting Claude sees to tell a joke from a serious moment (characters). */
const LIGHT_CONTEXT_CHARS = 2000

const MEETINGS_KEPT = 100
const meetingRecords = new Map<string, MeetingRecords>()

function recordsFor(meetingKey: string): MeetingRecords {
  let records = meetingRecords.get(meetingKey)
  if (!records) {
    records = { sessions: new Set(), files: new Set(), left: null, reported: false, additions: new BriefAdditions(), chat: new ChatBudget(), mode: 'aloud', hand: newHandRecord(), courtesies: { hello: -Infinity, goodbye: -Infinity }, jokes: true, light: { at: -Infinity, count: 0 }, views: true }
    meetingRecords.set(meetingKey, records)
    const finished = [...meetingRecords].filter(([, r]) => r.sessions.size === 0).map(([key]) => key)
    for (const key of finished.slice(0, Math.max(0, meetingRecords.size - MEETINGS_KEPT))) meetingRecords.delete(key)
  }
  return records
}

// Sessions whose meeting_ended is still waiting (for the last words, or for the minutes), each with
// a way to send it at once, so a shutdown never loses the end of a meeting.
const finishing = new Map<MeetingSession, () => void>()

/** Resolves when `done` does, or after ms, whichever is first. */
function within(done: Promise<void>, ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    void done.then(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * For a shutdown: ends these sessions, then waits up to waitMs for their meeting_ended events (which
 * wait for the minutes). Any still waiting are sent at once, saying no minutes were written, so
 * the owner's session and its meeting-assistant always hear that the meeting ended.
 */
export async function endSessions(sessions: Iterable<MeetingSession>, waitMs = 10_000): Promise<void> {
  for (const session of sessions) session.end()
  const deadline = Date.now() + waitMs
  while (finishing.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
  for (const send of [...finishing.values()]) send()
}

/** How long after a line it is clear that it got no answer (ms). */
const LET_PASS_MS = 15_000
/** Why a line with the assistant's name in it got no answer, for the log. */
const LET_PASS: Partial<Record<Attention, string>> = {
  called: 'it only called, so the next thing said goes to it',
  nothing_asked: 'it was said to it, but asked nothing, as its rules read it',
  mentioned: 'it was about it, not to it, as its rules read it',
}

export class MeetingSession {
  readonly transcript: Transcript
  /** Resolves once the session has ended (end()), however it ended: the server then gets the bot out of the call. */
  readonly over: Promise<void>
  private resolveOver!: () => void
  private flux: Flux
  // The page's connection: null while the page is away (its connection dropped, and it may come back).
  private ws: WebSocket | null = null
  // Takes this session's listeners off the page's socket, once it has dropped or been replaced.
  private unwire: (() => void) | null = null
  // What a page that dropped gives back to come back to this session ('ready' tells it): the same for every connection
  // of the session, so a page whose 'ready' was lost in a drop can still come back with it. Never logged.
  private readonly rejoin = randomBytes(24).toString('base64url')
  // The bytes of Alex's voice the page has had: what went out to it, set back to what the page says it got when it comes
  // back. Only a count.
  private pageBytes = 0
  // When the page was last heard from (by the clock). While it is away, droppedAt keeps that time (0 while a page is
  // attached): a page that does not come back is taken to have played what it had until then.
  private heardAt = 0
  private droppedAt = 0
  // Whether any page has sent this session anything. A page sends nothing until it has had 'ready', so until then a
  // page whose first 'ready' never reached it (and so has no secret) may still take the session over (see resumes).
  private pageSpoke = false
  // While the page is away: ends the session if it doesn't come back in time, ends the turn someone is in the middle
  // of (STT_HOLD_MS), and asks Recall whether the bot has left the call (a meeting that ended takes its page with it).
  private awayTimer: NodeJS.Timeout | null = null
  private holdTimer: NodeJS.Timeout | null = null
  private probe: AbortController | null = null
  // How Recall says the bot left the call, when it said so while the page was away.
  private botEnding: recall.BotEnding | null = null
  // "Alex, never mind" was said while the page was away, still playing what it had: it is told to clear once it is back.
  private clearOnReturn = false
  // When the page was last told to clear or pause (by the clock), 0 if never. One sent into a connection that had died
  // without closing never reached it, so it is sent again once the page is back (see attach).
  private stopSentAt = 0
  // The consent line: due (not said, or said again once the page is back, since it did not hear all of it), saying,
  // sent (all of it went out to the page, ending at consentEnd of pageBytes) or heard (the page came back having had
  // all of it). greetDue: the time to say it has come.
  private consent: 'due' | 'saying' | 'sent' | 'heard' = 'due'
  private consentEnd = 0
  private greetDue = false
  private turn: AbortController | null = null
  private speaking = false
  // Someone started talking over Alex, and their turn has not ended yet: what they say decides whether Alex stops
  // (see turnStarted). Only whether, never the words.
  private watching = false
  // While the page is paused for someone talking over Alex: resumes it after PAUSE_MAX_MS. Null when not paused.
  private pauseTimer: NodeJS.Timeout | null = null
  // What Alex said last in this answer, to see whether it ended on a question. Only in memory.
  private lastSaid = ''
  // Until when (epoch ms) the next thing said goes to Alex without the name: after Alex ended an answer
  // on a question, or someone said just "Alex?". 0 when no window is open.
  private awaitingEnds = 0
  // What the bot page was last told Alex is doing (see showDoing), and the timer that ends 'go ahead' with its window.
  private doingShown = ''
  // Questions typed in the meeting chat: all of them, those still to be answered, and what stops the one being answered.
  private typed: string[] = []
  private toType: { text: string; pid: number }[] = []
  private typing: { pid: number | null; stop: AbortController } | null = null
  // The lines whose name is still to be settled (addHeard), each as what settles it.
  private readonly unsettled = new Set<() => void>()
  private goAheadTimer: NodeJS.Timeout | null = null
  // Which window awaitingUntil is for: the reply to a question Alex ended on, or the line after a call. Only for
  // why_not_answered.
  private windowKind: 'reply' | 'called' = 'called'
  // For a reply window: OpenQuestion.kept of the answer that opened it.
  private windowKept: Promise<void> | undefined
  // Whose the window is: whoever asked what Alex ended on a question about, or called it (someoneElse). Empty: anyone's.
  private windowOf: readonly (Span | null)[] = []
  // When someone else's line was last left to the others while the window stayed open (by the clock; see passesBy). Long
  // ago once a line has passed as the answer to that: a third is not one.
  private windowPassed: number | null = null
  // The window open is one the slides opened (their own questions, a pause: slide): only there, and after a call, is a
  // slide command read without the name. Never in the reply window of an answer: "Go ahead." there is a reply to Alex.
  private slidesWindow = false
  /** The last question asked aloud whose answer Alex promised the chat, until the next one: a posted one may be let go before. */
  private promisedLast: OpenQuestion | null = null
  /** Answers promised in the chat to those who typed their question there: "never mind" from them takes it back. */
  private typedPromises: { pid: number; withdraw: () => void }[] = []
  /** When someone asked someone else something in the slides' window after an answer (notForAlex): null while nobody has. */
  private offerAside: number | null = null
  // Which of the slides' windows after an answer it is, or null: only a question for Alex uses one of those up (notForAlex).
  private offerWindow: OfferKind | null = null
  // While Alex says the consent line: it is said in full, whoever talks meanwhile, and a question asked
  // during it is answered once it is over. Only leaving, removal or the end of the session stop it. Null
  // once it has all gone out to the page.
  private greeting: Promise<void> | null = null
  // When the page will have played the consent line to the end (epoch ms): it holds up to a second of it
  // after the line has all gone out, and "Alex, never mind" must not clear that either.
  private consentPlaysUntil = 0
  // Someone said just "Alex?" (or announced a question) during the consent line: the window it opened would
  // run out before people could speak (the line takes about 15 s), so it opens again, in full, once the
  // line has played.
  private calledDuringConsent = false
  /** "Alex?" stopped a view it was saying: what they ask next says that they want to know more. */
  private calledOverView = false
  // Counts the lines that asked Alex something or told it to stop, so a question that waited for the
  // consent line is dropped when something said after it has taken its place.
  private lineCount = 0
  // How the page plays Alex's voice: when it will have played what went out to it (for the consent line and the
  // goodbye, which are heard in full), and how much of a line it had played when the line stopped short, so that the
  // transcript keeps only the words the meeting heard. Only timings, and the lines while they may still play.
  private readonly playback: Playback<Line>
  // The time for following the page's playback: Date.now unless a test passes a clock.
  private readonly clock: () => number
  private questions: string[] = []
  private ended = false
  // How often Alex has said one of each set of lines, which it takes in turn (inTurn).
  private readonly saidOf = new Map<readonly string[], number>()
  // Set once someone has asked Alex to leave (or removed it), in this session or another one for the
  // same meeting: nothing more is recorded or answered, the transcript is gone, and there are no minutes.
  private leaving = false
  // Why the bot is asked to leave the call when the session ends without a leave request, for the log.
  private endReason = 'its page had disconnected'
  private readonly startedAt = new Date()
  private readonly recall: NonNullable<SessionDeps['recall']>
  private readonly records: MeetingRecords
  // What the owner's session added to the brief during this meeting: shared by every session of the meeting.
  // In memory only.
  private readonly additions: BriefAdditions
  // Resolves once speech recognition has closed: no more words can arrive after that.
  private readonly sttClosed: Promise<void>
  // Speech recognition said it can't hear the meeting: the page shows so until a stream opens again.
  private deaf = false
  // What Alex did with the latest lines, and why, for the owner's why_not_answered. In memory only, never logged,
  // and gone with the transcript.
  private readonly verdicts = new Verdicts()
  // The verdict of the line each answer's turn is for (by the turn's signal), and of the line each of Alex's lines
  // answers: a line the page stops short marks its verdict cut_off, even once its turn is over (see the Playback).
  private readonly turnVerdicts = new WeakMap<AbortSignal, Verdict>()
  private readonly lineVerdicts = new WeakMap<Line, Verdict>()
  // How many of Alex's lines the page has stopped short: the test line waits for the page, and is cut off if one is.
  private linesCut = 0
  /**
   * In a meeting with slides only: what presents them, from the owner's script. Null in any other meeting, which then
   * runs exactly as it always has.
   */
  readonly presenter: Presenter | null = null
  // The narration sentence each of Alex's narration lines is, so the presenter hears where the meeting stopped hearing.
  private readonly lineTags = new WeakMap<Line, NarrationTag>()
  // The raised hand, where RAISE_HAND is on.
  private readonly hand: Hand | null = null
  /** Offers the views the owner's session has it offer (SHARE_VIEWS). */
  private readonly listener: Listener | null = null
  // Whether someone is in the middle of a turn now, and since when the room has been quiet (epoch ms): for the
  // presenter, which changes slides and resumes only in a quiet room. Only timings.
  private roomTurnOpen = false
  private roomQuietSince = Date.now()
  // What Alex has said so far in the turn it is in, for the voice to carry on from (say). Only in memory.
  private saidInTurn: { signal: AbortSignal; text: string } | null = null
  // Claude is being asked for a light line back (takeJoke): dropped as soon as anyone says anything else.
  private joke: AbortController | null = null
  // When the meeting last heard its voice laugh, in this session (toneNow).
  private laughedAt = -Infinity
  // The question being answered, until the meeting has heard the answer, something else is said to Alex, or it is stopped.
  // Only in memory.
  private question: OpenQuestion | null = null
  // The turn someone is in the middle of, and the latest line Alex did not take, with when it ended: a question said in
  // two goes may only be one for Alex once both are heard (see onUtterance). Only in memory.
  private talk: Talk | null = null
  private untaken: (Said & { how: Attention; at: number; verdict: Verdict; overView: boolean }) | null = null
  /** How many answers are on their way to the chat. */
  private posting = 0
  /** Details that wait until the answer before them has been heard. */
  private detailsWait: AbortController | null = null
  // While someone talks before any of an answer has been heard: Alex waits for them to finish before it starts to speak
  // (holdVoice). The timer lets it speak if no words come.
  private voiceHeld: { free: Promise<void>; release: () => void; timer: NodeJS.Timeout | null } | null = null
  // Stops the "let me check" line being said, and nothing else: the question stays with the owner's session.
  private checking: AbortController | null = null
  // For the timing log: when the turn under way last had new words, and how many letters it has. Never the words.
  private wordsAt = 0
  private letters = 0
  // The turn now under way talked over the narration and held the slides: its line's verdict says so (why_not_answered).
  private heldDeck = false

  constructor(
    ws: WebSocket,
    readonly opts: SessionOptions,
    private deps: SessionDeps,
  ) {
    this.over = new Promise(resolve => (this.resolveOver = resolve))
    this.transcript = new Transcript(opts.meetingKey)
    this.clock = deps.clock ?? Date.now
    // A line of an answer that the meeting did not hear to the end (talked over, told never mind, its page gone) was cut
    // off, even when its turn had ended: ElevenLabs sends an answer faster than the page plays it. Not one that failed:
    // that says more.
    this.playback = new Playback((line, text) => {
      this.transcript.amend(line, text)
      this.linesCut++
      const heard = this.lineVerdicts.get(line)
      // While the line's own turn still runs, how that turn ends says what came of it: stopped, it is cut off; failed,
      // it failed; and a checking line ElevenLabs failed partway leaves the question waiting for the owner's session.
      const running = this.turn !== null && !this.turn.signal.aborted && this.turnVerdicts.get(this.turn.signal) === heard
      if (heard && !running && heard.outcome !== 'failed' && heard.outcome !== 'joined') heard.outcome = 'cut_off'
      // A narration sentence the meeting did not hear to the end: the presenter resumes at it.
      const tag = this.lineTags.get(line)
      if (tag) this.presenter?.cut(tag)
    }, this.clock)
    this.recall = deps.recall ?? recall
    // The speaker probe and speaker names need to know when the audio of each word came in: nothing of it is kept otherwise.
    this.flux = deps.flux ? deps.flux() : new FluxStream(deps.speakerProbe || deps.speakerNames ? { trackAudio: true } : undefined)
    this.records = recordsFor(opts.meetingKey)
    this.additions = this.records.additions
    this.records.sessions.add(this)
    this.records.files.add(this.transcript.file)
    // A meeting someone asked Alex to leave (or removed it from) stays left, whichever session hears it next.
    if (this.records.left) this.stopRecording()

    this.sttClosed = new Promise(resolve => this.flux.on('close', () => resolve()))
    this.flux.on('turn', turn => {
      // Talking over Alex pauses it at once, then stops it for words, or lets it carry on for a cough, a laugh or
      // "mm-hm" (see turnStarted). Not the consent line (the meeting has to hear all of it) nor the goodbye (it
      // promises the transcript is deleted). Each event carries the turn so far: an Update (or an EagerEndOfTurn or
      // TurnResumed, which are not asked for) goes on with it.
      const text = (turn.transcript ?? '').trim()
      this.measure(turn, text)
      if (turn.event === 'StartOfTurn') {
        this.roomTurnOpen = true
        this.heldDeck = false
        this.letters = 0
        this.wordsAt = 0
      }
      const turnEnd = this.newWords(turn, text)
      if (turn.event === 'EndOfTurn') {
        this.roomTurnOpen = false
        this.roomQuietSince = Date.now()
      }
      if (turn.event === 'StartOfTurn') return this.turnStarted(text)
      if (turn.event !== 'EndOfTurn') return this.turnGoesOn(text)
      // The verdict first: a stop clears the page and stops the turn before the line can start an answer.
      this.turnEnded(text)
      if (text) void this.onUtterance(text, turnEnd, this.deps.speakerNames ? this.spanOf(turn) : null)
      // Only now: a line that goes on with the question has stopped the answer that was waiting to be said.
      this.talk = null
      this.freeVoice()
    })
    // For the log only: a stream that fails is opened again (see FluxStream), and the page hears of it once
    // hearing is lost.
    this.flux.on('error', err => console.error('[stt]', err.message))
    this.flux.on('lost', why => {
      console.error(`[stt] can't hear the meeting: ${why}`)
      this.deaf = true
      // A turn under way gets no EndOfTurn now: the room counts as quiet, so the slides' waits for quiet can end.
      this.roomTurnOpen = false
      this.roomQuietSince = Date.now()
      // Nor does a turn that talked over the slides: the watch ends, or the presenter would wait for it for good.
      if (this.presenter && this.watching) this.endWatch()
      this.talk = null
      this.freeVoice()
      this.control({ type: 'error', message: PAGE_ERRORS.hearing })
      // Alex never talks on when it can't hear "please leave": the slides stop at the end of the sentence.
      this.presenter?.hearing(false)
    })
    this.flux.on('open', () => {
      if (!this.deaf) return
      this.deaf = false
      // Quiet counts from when it can hear the room again.
      this.roomQuietSince = Date.now()
      console.log('[stt] hearing the meeting again')
      this.control({ type: 'hearing' })
      this.presenter?.hearing(true)
    })
    this.flux.on('close', (code, reason) => {
      // FluxStream closes only when asked to: as the session ends, or once Alex is leaving (see stopRecording). A
      // stream that closes otherwise can't hear any more.
      if (this.ended || this.leaving) return
      console.error(`[stt] Deepgram closed the stream (${code}${reason ? `: ${reason}` : ''})`)
      this.control({ type: 'error', message: PAGE_ERRORS.hearing })
    })

    if (deps.slides) {
      this.presenter = new Presenter({
        surface: deps.slides.surface,
        slides: deps.slides.slides,
        platform: deps.slides.platform,
        from: deps.slides.from,
        timing: deps.slides.timing,
        host: this.presenterHost(),
        botId: opts.botId,
      })
      // A meeting someone asked Alex to leave presents nothing more.
      if (this.leaving) this.presenter.dispose()
      // The presentation's changes and problems go to the owner's session, never one per slide; nothing once Alex is
      // leaving, since nothing of that meeting is kept.
      this.presenter.onEvent(event => {
        if (!this.leaving) deps.bridge.notify({ type: 'presentation', meeting: opts.meetingKey, ...event })
      })
    }

    const views = PACK ? undefined : deps.shareViews
    if ((deps.raiseHand && !PACK) || views?.how === 'hand') this.hand = new Hand(this.handHost(), this.records.hand, deps.raiseHand ?? views?.hand, Boolean(deps.raiseHand))
    if (views) this.listener = new Listener(this.listenHost(), views.how, this.records.hand, views.timing)

    this.wire(ws)
    this.control({ type: 'ready', sampleRate: SAMPLE_RATE, rejoin: this.rejoin })
    deps.bridge.notify({ type: 'meeting_started', meeting: opts.meetingKey })
    setTimeout(() => {
      this.greetDue = true
      // Not into a session that has ended (its transcript may be gone), nor over the goodbye. With the page away, once
      // it is back (attach).
      if (!this.ended && !this.leaving && this.ws && this.consent === 'due') this.greet()
    }, deps.greetDelayMs ?? 2500).unref()
  }

  /** Takes the page's socket: its audio goes to speech recognition, and its close is the page going. */
  private wire(ws: WebSocket): void {
    this.ws = ws
    this.heardAt = this.clock()
    const message = (data: WebSocket.RawData, isBinary: boolean) => {
      this.heardAt = this.clock()
      this.pageSpoke = true
      // Once someone has asked Alex to leave (or removed it), the meeting's audio goes nowhere: nothing
      // more of it is sent out to be transcribed while Alex says goodbye.
      if (isBinary && !this.leaving) this.flux.send(data as Buffer)
    }
    // A malformed frame from the page (or a reset) is an 'error' on the socket: with nothing listening, it would take the
    // whole service down, and every meeting with it. 'close' follows, which is the page going.
    const failed = (err: Error) => console.error('[audio] the page connection failed:', err.message)
    // Taken off with the rest once the page is replaced, so only the current connection's close counts.
    const closed = () => this.pageClosed()
    ws.on('message', message)
    ws.on('error', failed)
    ws.on('close', closed)
    this.unwire = () => {
      ws.off('message', message)
      ws.off('error', failed)
      ws.off('close', closed)
      // A socket let go of can still fail, and an error nothing listens to would take the service down.
      ws.on('error', () => {})
    }
  }

  /**
   * The page's connection closed. Without a window for the page to come back in, or once Alex is leaving (no page is
   * let back then), the session ends, as it always has. Otherwise it carries on while the page is away (see drop), and
   * ends if the page is not back within reconnectMs, or as soon as Recall says the bot has left the call.
   */
  private pageClosed(): void {
    if (this.ended) return
    const reconnectMs = this.deps.reconnectMs ?? 0
    if (reconnectMs <= 0 || this.leaving) return this.end()
    this.drop()
    this.awayTimer = setTimeout(() => {
      this.endReason = 'its page went and did not come back'
      this.end()
    }, reconnectMs)
    this.awayTimer.unref()
    // Speech recognition hears nothing more from the meeting until the page is back. A turn it was in the middle of is
    // ended after a while, so its words are kept even if the page doesn't come back; a page back sooner keeps it whole.
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null
      this.flux.forceEndTurn?.()
    }, this.deps.sttHoldMs ?? STT_HOLD_MS)
    this.holdTimer.unref()
    this.probeBot()
  }

  /**
   * The page's connection is gone (or about to be replaced). The page plays on what it has, so what Alex was saying is
   * followed as it plays, unless the page was paused: a paused page clears itself as it loses its connection
   * (public/agent.js), so the lines keep what was heard up to the pause. Nothing more goes out to it: the turn stops,
   * and a question waiting for the consent line is dropped. What was asked or said meanwhile is not answered.
   */
  private drop(): void {
    if (!this.ws) return
    this.unwire?.()
    this.unwire = null
    this.ws = null
    this.droppedAt = this.heardAt
    // In this order: no pause or resume can reach the page now, and a stop while paused cuts at the pause, before the
    // turn stops and closes its line.
    this.dropPause()
    this.watching = false
    this.forgetQuestion()
    this.hand?.lower('off')
    this.listener?.drop()
    this.listener?.excuse()
    if (this.playback.paused) this.playback.stop()
    // A consent line cut off is said again, in full, once the page is back.
    if (this.consent === 'saying') this.consent = 'due'
    this.lineCount++
    this.calledDuringConsent = false
    // The slides hold where they were, before the turn stops: they carry on once the page is back.
    this.presenter?.hold('page_away')
    // The bridge stops waiting for the owner's session with the turn, and keeps a late answer, so asking again gets it
    // at once.
    this.turn?.abort()
  }

  /**
   * Whether a page may come back to this session with this secret (from its 'ready'), compared in constant time. Never
   * once the session has ended, nor once Alex is leaving: no page is let in then. A page with no secret ('') may take
   * the session over only while no page has sent it anything: its first 'ready' was lost on the way (the page sends
   * nothing before it has one), and without this it could never come back. The server still wants a later try (n).
   */
  resumes(secret: string): boolean {
    if (this.ended || this.leaving) return false
    if (!secret) return !this.pageSpoke
    return sameSecret(secret, this.rejoin)
  }

  /**
   * The page came back (the server has checked its secret with resumes). got: the bytes of Alex's voice it says it has
   * had, in all. What went out to it and never arrived is taken off what the meeting heard (Playback.lost). A
   * connection the page has given up on but that still looked open is let go first. The consent line is said again, in
   * full, unless the page had all of it; nothing else is said: what was asked meanwhile, or an answer cut off, is not
   * answered.
   */
  attach(ws: WebSocket, from: { got?: number } = {}): void {
    if (this.ended || this.leaving) {
      ws.close(PAGE_CLOSE.over, 'over')
      return
    }
    const old = this.ws
    if (old) {
      this.drop()
      old.terminate()
    }
    this.stopWaiting()
    const { got } = from
    // More than went out to it can't be right either.
    if (got !== undefined && Number.isSafeInteger(got) && got >= 0 && got <= this.pageBytes) {
      if (this.pageBytes > got) this.playback.lost((this.pageBytes - got) / BYTES_PER_MS)
      this.pageBytes = got
      if (this.consent === 'sent') this.consent = got >= this.consentEnd ? 'heard' : 'due'
    } else {
      // How much it got is not known: it is taken to have played what it had until it was last heard.
      this.playback.stop(this.droppedAt)
      if (this.consent === 'sent') this.consent = 'due'
      // No count before any page has sent anything: the page's first 'ready' was lost (see resumes), and with it all of
      // Alex's voice that went out before it. Its count starts at 0 on this connection, and so does ours.
      if (got === undefined && !this.pageSpoke) this.pageBytes = 0
    }
    // A clear or a pause sent after the page was last heard from, or just before (the way back from it can die first),
    // may never have reached it.
    const stopMayBeLost = this.stopSentAt > 0 && this.stopSentAt >= this.droppedAt - STOP_LOST_MARGIN_MS
    this.droppedAt = 0
    this.wire(ws)
    this.control({ type: 'ready', sampleRate: SAMPLE_RATE, rejoin: this.rejoin })
    // Either way: a 'hearing' lost in the drop would leave the page showing "can't hear the meeting" for good.
    this.control(this.deaf ? { type: 'error', message: PAGE_ERRORS.hearing } : { type: 'hearing' })
    this.doingShown = ''
    this.showDoing()
    if (this.clearOnReturn) {
      this.clearOnReturn = false
      this.clearPage()
    } else if (stopMayBeLost && this.playback.playsUntil <= this.clock()) {
      // By what went out, the page has nothing left to play, but a clear or a pause sent into a connection that had died
      // without closing (noticed only seconds later) may never have reached it, and it plays on: this stops it. Only
      // then: the page can run behind what went out (a stall the connection lived through), and a clear sent on every
      // return could cut what it still plays, the end of a consent line it had all of. Stamped like any clear: if this
      // connection dies too before the page is heard from, the next return makes it up again.
      this.control({ type: 'clear' })
      this.stopSentAt = this.clock()
    }
    // At once, so nothing still playing ahead of it (the end of an answer) can be paused or stopped meanwhile.
    if (this.consent === 'due' && this.greetDue) this.greet()
    // The slides carry on a moment after the page is back, and after any repeat of the consent line.
    this.presenter?.pageBack()
  }

  /** The page is back, or the session is over: nothing more waits for the page. */
  private stopWaiting(): void {
    for (const timer of [this.awayTimer, this.holdTimer]) if (timer) clearTimeout(timer)
    this.awayTimer = null
    this.holdTimer = null
    this.probe?.abort()
    this.probe = null
  }

  /**
   * Asks Recall whether the bot has left the call, for a while after the page dropped: a page that goes as the meeting
   * ends (or as Alex is removed) would otherwise keep the session waiting for it. If it has, the session ends at once,
   * and the bot is not asked to leave.
   */
  private probeBot(): void {
    const botId = this.opts.botId
    const botLeftCall = this.recall.botLeftCall
    if (!botId || !botLeftCall) return
    const probe = new AbortController()
    this.probe = probe
    void botLeftCall(botId, { signal: probe.signal })
      .then(ending => {
        if (this.probe === probe) this.probe = null
        if (!ending || this.ended) return
        console.log(`[leave] bot ${botId} has left the call, so its meeting session ends without waiting for its page`)
        this.botEnding = ending
        this.end()
      })
      .catch(err => console.error('[recall]', (err as Error).message))
  }

  /**
   * Someone asked Alex to leave this meeting, or removed him from it, in this session or another of the same
   * meeting. The server then lets no page in for the meeting again, and gets the bot out of the call at once.
   */
  get leftMeeting(): boolean {
    return this.records.left !== null
  }

  /**
   * Says the consent line. It tells the meeting what Alex does and how to make it leave, so it is said
   * in full: talking over it doesn't stop it, and a question waits for it (see onUtterance). Leaving,
   * removal and the end of the session still stop it at once, since they stop the turn it is said in.
   */
  private greet(): void {
    // A pause under way ends first (the page plays what it held), so the consent line never waits behind a paused page.
    this.endWatch()
    this.consent = 'saying'
    // An answer still going to a line asked just before the line came due: the consent line takes its place (runTurn
    // stops it), and why_not_answered says that, not one of the other ways an answer is cut off.
    const replaced = this.turn && !this.turn.signal.aborted ? this.turnVerdicts.get(this.turn.signal) : undefined
    if (replaced) replaced.byConsent = true
    const greeting = this.runTurn(async signal => {
      // A meeting with slides has its own consent line, which says how to start them.
      const complete = await this.say(joinLine(this.presenter !== null, this.listener ? this.deps.shareViews!.how : 'off'), signal)
      // Not when it was stopped: by then the timings may already be the goodbye's.
      if (signal.aborted) return
      // Where it ends in what went out to the page: a page that drops and comes back having had less is told it again.
      if (complete) {
        this.consent = 'sent'
        this.consentEnd = this.pageBytes
      }
      this.consentPlaysUntil = Date.now() + Math.max(0, this.playback.playsUntil - this.clock())
      // The page is still playing the last of the line (about a second when it was kept, longer when it streamed,
      // or when an answer to a question asked before it was still playing ahead of it). The greeting lasts until the
      // page has played it, so neither talking over Alex's first answer nor "Alex, never mind" can clear the end of
      // it, and a question asked meanwhile is answered after.
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.max(0, this.consentPlaysUntil - Date.now()))
        timer.unref()
        signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true })
      })
    }).finally(() => {
      if (this.greeting === greeting) this.greeting = null
      if (this.calledDuringConsent) {
        this.calledDuringConsent = false
        const of = this.windowOf
        this.awaitingUntil = Math.max(Date.now(), this.consentPlaysUntil) + (this.deps.calledWindowMs ?? CALLED_WINDOW_MS)
        this.windowOf = of
        this.windowKind = 'called'
        this.slidesWindow = false
      }
    })
    this.greeting = greeting
  }

  get botId(): string | undefined {
    return this.opts.botId
  }

  /** Whether the consent line has gone out in full and the page has played it: the screen-share test waits for it. */
  get consentDone(): boolean {
    return (this.consent === 'sent' || this.consent === 'heard') && this.greeting === null
  }

  /**
   * For the screen-share test (npm run join --share-test): says a fixed test line as an answer is said, through the
   * same turn, transcript and page (talking over it pauses it, and words stop it), once the consent line is over.
   * Resolves once the page has played it to the end, or with why not.
   */
  async sayTestLine(text: string): Promise<TestLineOutcome> {
    if (this.greeting) await this.greeting
    if (this.ended || this.leaving) return 'not_now'
    if (!this.ws) return 'no_page'
    let outcome = 'cut_off' as TestLineOutcome
    await this.runTurn(async signal => {
      try {
        if (await this.say(text, signal)) outcome = 'played'
      } catch (err) {
        if (!signal.aborted) outcome = 'failed'
        throw err
      }
    })
    if (outcome !== 'played') return outcome
    // All of it went out: the page plays the rest from what it holds. A line the page stops short meanwhile (talked
    // over, "never mind", a page that dropped) cuts it, though its turn is over: the Playback says so for each.
    const cut = this.linesCut
    const playing = this.playback.playsUntil - this.clock()
    if (playing > 0) await new Promise(resolve => setTimeout(resolve, playing).unref())
    return this.ended || this.leaving || this.linesCut !== cut ? 'cut_off' : 'played'
  }

  /**
   * The screen-share test is over: the assistant leaves as on "please leave", by the same path. It says goodbye, its
   * transcript is deleted, and there are no minutes.
   */
  leaveAsAsked(): void {
    if (this.leaving) return
    if (this.ended) return this.forget()
    this.leave().catch(err => console.error('[leave]', (err as Error).message))
  }

  // What Teams itself is making of the meeting, for whoever asks: '' or unknown, nothing is said of it.
  private recorded = ''
  /** Teams is making a recording or a transcription of the meeting, or ('') no longer is: a Teams bot of its own sees that. */
  recordedByTeams(what: string): void {
    this.recorded = what
  }

  /**
   * A message from the meeting chat (CHAT_QUESTIONS). One that asks Alex something is answered in the chat, not aloud, so
   * nobody is talked over: it goes into the transcript, as the answer does. "Alex, please leave" and "Alex, never mind"
   * do what they do said aloud, and so do "stay quiet" and the like, but "never mind" stops no question someone else typed. Any other message is dropped here, and nothing of it is kept or logged.
   */
  chatMessage(m: RecallChatMessage): void {
    if (this.leaving || this.ended) return
    const text = chatText(m.text)
    if (!text || ownMessage(m, text)) return
    // Also when it was sent to Alex alone.
    if (isLeaveRequest(text)) return this.leaveAsAsked()
    // Alex can only answer everyone, so it doesn't answer what someone asked it privately.
    if (!m.toEveryone) return
    const views = this.viewWords() ? viewsRequest(text) : null
    // The line in the chat that says its hand is raised can be answered there.
    const raised = this.hand?.up
    const told = raised && !modeRequest(text, this.records.mode) ? this.toldHand(text, raised) : null
    if (raised && views !== 'off' && (told === 'go' || told === 'not_now' || (told === 'not_now_and' && attention(text) !== 'asked'))) {
      this.transcript.add(`${this.deps.speakerNames?.nameOf(m.pid) ?? PARTICIPANT_LABEL} ${IN_CHAT}`, text, 'participant')
      this.hand!.lower(told === 'go' ? 'taken' : 'declined')
      // Not among the verdicts: those are of what was said.
      if (told === 'go') void this.answerHand(raised, { at: Date.now(), text, reading: 'hand', outcome: 'answering', duringConsent: false, handed: false })
      return
    }
    if (views) this.wantsViews(views)
    if (views === 'off') {
      // "Alex, stop. Only speak when asked."
      if (isCancelRequest(text)) this.typedCancel(m.pid, text)
      if (this.records.chat.allows(m.pid)) void this.postTyped(this.records.mode === 'quiet' ? QUIET_POST : NO_VIEWS_LINE)
      return
    }
    const wanted = modeRequest(text, this.records.mode)
    if (wanted) {
      // Always done. Its line in the chat counts as an answer to a question typed there, so past that limit it has none.
      this.setMode(wanted.mode, 'typed', { confirm: this.records.chat.allows(m.pid) })
      // "Alex, you can talk again. What's the timeline?" is a question too.
      if (!wanted.asks) return
    }
    const jokes = jokesRequest(text)
    if (jokes) this.records.jokes = jokes === 'on'
    if (jokes === 'off') {
      if (this.records.chat.allows(m.pid)) void this.postTyped(NO_JOKES_LINE)
      return
    }
    if (isCancelRequest(text)) return this.typedCancel(m.pid, text)
    if (!typedToAgent(text)) return
    if (this.toType.length >= MAX_TYPED_WAITING || !this.records.chat.allows(m.pid)) {
      if (this.records.chat.warns()) console.warn(`[chat] bot ${this.opts.botId}: more questions typed than are answered, so some are left out`)
      return
    }
    this.typed.push(text)
    this.transcript.add(`${this.deps.speakerNames?.nameOf(m.pid) ?? PARTICIPANT_LABEL} ${IN_CHAT}`, text, 'participant')
    this.toType.push({ text, pid: m.pid })
    if (!this.typing) void this.answerTyped()
  }

  /** Answers what was typed, one at a time, in the order it came. Never throws. */
  private async answerTyped(): Promise<void> {
    const typing: NonNullable<typeof this.typing> = (this.typing = { pid: null, stop: new AbortController() })
    const { signal } = typing.stop
    // Stopped, it takes nothing more from the list: that is the next one's.
    while (!signal.aborted) {
      const next = this.toType.shift()
      if (!next) break
      typing.pid = next.pid
      const name = this.deps.speakerNames?.nameOf(next.pid)
      const reply = await this.typedReply(name ? `${name}: ${next.text}` : next.text, signal, undefined, next.pid).catch(err => {
        if (!signal.aborted) console.error(`[chat] a question typed in the chat could not be answered: ${errorCode(err)}`)
        return [FAILED_LINE]
      })
      if (signal.aborted) return
      await this.postParts(reply)
    }
    if (this.typing === typing) this.typing = null
  }

  /** Posts what Alex answers in the chat, and adds it to the transcript. Resolves with whether it was posted; never throws. */
  private async postTyped(text: string): Promise<boolean> {
    if (!text) return false
    try {
      if (!(await this.postChat(text))) return false
      this.transcript.add(`${identity.name} ${IN_CHAT}`, text.replace(/\s+/g, ' '), 'agent')
      return true
    } catch (err) {
      console.error('[chat]', (err as Error).message)
      return false
    }
  }

  /**
   * Posts an answer that is not said aloud, with the question it answers, since the meeting is on to something else.
   * Resolves with whether it was posted.
   */
  private async postAnswer(question: string, answer: SessionAnswer): Promise<boolean> {
    const [spoken, detail] = [answer.spoken.trim(), answer.detail?.trim() ?? '']
    return this.postParts([`Re: ${this.cleared(question)}\n${spoken || detail}`, spoken ? detail : ''])
  }

  /**
   * Posts an answer's parts as one message, unless the platforms would refuse one so long. Resolves with whether the
   * first of it, the answer itself, was posted.
   */
  private async postParts(reply: readonly string[]): Promise<boolean> {
    const parts = reply.filter(Boolean)
    const whole = parts.join('\n\n')
    if (whole.length <= MAX_CHAT_POST) return this.postTyped(whole)
    const posted = await this.postTyped(parts[0])
    for (const part of posted ? parts.slice(1) : []) await this.postTyped(part)
    return posted
  }

  /**
   * The answer to a question answered in the chat: what Claude says, then what the owner's session does, if Claude asks
   * it. aloud: the question was asked aloud, and this is its verdict (answerInChat).
   */
  private async typedReply(text: string, signal: AbortSignal, aloud?: { question: OpenQuestion; heard: Verdict }, pid?: number): Promise<string[]> {
    const said: string[] = []
    const written = () => this.cleared(said.join(' '))
    const events = this.deps.brain.respond({
      recorded: this.recorded,
      transcript: this.window(),
      latest: text,
      ...(aloud ? { posted: true, ...(aloud.question.inParts ? { inParts: true } : {}) } : { typed: true }),
      brief: this.deps.brief(),
      additions: this.additions.text(),
      humour: this.humour(),
      signal,
      ...(this.presenter ? { slides: this.presenter.forBrain() } : {}),
    })
    for await (const event of events) {
      if (signal.aborted) return []
      if (event.kind === 'say') said.push(event.text)
      else if (event.kind === 'details') return [written(), withSource(event)]
      else if (event.kind === 'refused') {
        said.push(REFUSAL_LINE)
        if (aloud) aloud.heard.outcome = 'refused'
      } else if (event.kind === 'ask_session') {
        // Past the limit, the owner finds the question in the minutes, as one no session was there for.
        if (!aloud && !this.records.chat.allowsHandOff()) return [[written(), SESSION_OFFLINE_LINE].join(' ').trim()]
        const question = { question: event.question, asked_by: `meeting participant${aloud ? '' : ', in the meeting chat'}${ANSWER_IN}`, meeting: this.opts.meetingKey, context: this.handOffContext(), ...(aloud ? {} : { typed: true }) }
        let gaveUp: GaveUp | undefined
        let withdraw = () => {}
        const asking = this.deps.bridge.ask(question, undefined, signal, (why, forget) => {
          gaveUp = why
          if (forget) withdraw = forget
        })
        if (aloud) Object.assign(aloud.heard, { outcome: 'handed', handed: true })
        let waiting = true
        const settled = asking.finally(() => (waiting = false))
        await this.settledWithin(settled, this.deps.chatCheckingMs ?? CHAT_CHECKING_MS)
        if (waiting && !signal.aborted) await this.postTyped(this.inTurn(CHECKING_LINES))
        const first = await settled
        const kept = first && this.keepAnswer(event.question, first, aloud?.question.timer)
        if (aloud && kept) aloud.question.kept = kept
        const answer = first && (await this.unlessStopped(wholeAnswer(first), signal))
        if (signal.aborted) return []
        if (aloud) aloud.heard.outcome = answer ? 'answered_in_chat' : gaveUp === 'no_taker' ? 'no_taker' : 'no_session_answer'
        if (!answer && gaveUp === 'timeout') {
          if (aloud) this.promise(aloud.question, withdraw)
          else if (pid !== undefined) this.typedPromises.push({ pid, withdraw })
        }
        return [[written(), answer ? answer.spoken : gaveUp === 'timeout' ? NOT_YET_LINE : SESSION_OFFLINE_LINE].join(' ').trim(), answer?.detail?.trim() ?? '']
      }
    }
    return [written()]
  }

  /**
   * What Claude wrote, or what holds a participant's words, before it is posted: without a link that is not the owner's
   * (withoutLinks), nor a line that says where an answer came from, which only the assistant itself adds.
   */
  private cleared(text: string): string {
    const slides = this.presenter?.forBrain()
    const { text: left, dropped } = withoutLinks(text, ownersTexts({ brief: this.deps.brief(), additions: this.additions.text(), ...(slides ? { slides } : {}) }))
    if (dropped) console.warn(`[chat] ${linksLeftOut(dropped)}`)
    return withoutSources(left)
  }

  /**
   * Nothing more is answered in the chat: what is being answered stops, and what waits is dropped. With a participant's id,
   * only what they typed: anyone else's question is still answered.
   */
  private stopTyping(pid?: number): void {
    this.toType = pid === undefined ? [] : this.toType.filter(t => t.pid !== pid)
    if (!this.typing || (pid !== undefined && this.typing.pid !== pid)) return
    this.typing.stop.abort()
    this.typing = null
    if (this.toType.length) void this.answerTyped()
  }

  async postChat(message: string): Promise<boolean> {
    // Once someone has asked Alex to leave (or removed it), nothing more goes into the meeting, chat included.
    if (!this.opts.botId || this.leaving) return false
    await this.recall.sendChat(this.opts.botId, message)
    return true
  }

  /**
   * Posts an answer from the owner's session that came once Alex had told the meeting it had none, with its question.
   * Null when it isn't to: once Alex is leaving, or while it was asked to stay quiet, unless the question was typed there,
   * where it answers all the same. Otherwise resolves with whether the chat took it.
   */
  postLate(question: string, answer: SessionAnswer, typed = false): Promise<boolean> | null {
    if (!this.opts.botId || this.refusal() || (this.records.mode === 'quiet' && !typed)) return null
    return this.postAnswer(question, answer)
  }

  /**
   * Adds facts from the owner's session to what Alex answers from by itself, for this meeting only (in
   * memory: the brief file is unchanged). Refused once Alex was asked to leave or removed, since
   * nothing of that meeting is kept, and once this session has ended.
   */
  addToBrief(text: string): { ok: boolean; note?: string } {
    const refused = this.refusal()
    if (refused) return refused
    const { added, dropped } = this.additions.add(text)
    if (!added) return { ok: false, note: 'there was nothing to add' }
    if (!dropped) return { ok: true }
    const older = `${dropped} older addition${dropped === 1 ? ' was' : 's were'}`
    return { ok: true, note: `${older} dropped, to keep ${identity.name}'s answers quick.` }
  }

  /** The owner's session has a view to offer that nobody asked for: whether it will be, and what becomes of it, is for src/pipeline/listen.ts to say. */
  shareView(view: OfferedView): { ok: boolean; note?: string } {
    const refused = this.refusal()
    if (refused) return refused
    if (!this.listener) return { ok: false, note: `the voice service runs without SHARE_VIEWS (or in another language than English), or the brief ${identity.name} joined with says "Views: off", so ${identity.name} speaks only when asked` }
    return this.listener.offer(view)
  }

  /** Why a request from the owner's session about this meeting is refused: Alex was asked to leave or removed, or the session is over. */
  private refusal(): { ok: false; note: string } | null {
    if (this.leaving) {
      const removed = this.records.left === 'removed'
      return { ok: false, note: `${identity.name} has been ${removed ? 'removed from' : 'asked to leave'} this meeting` }
    }
    if (this.ended) return { ok: false, note: `${identity.name} is no longer in this meeting` }
    return null
  }

  /**
   * For the owner's why_not_answered: what Alex did with the latest lines of this meeting, and why, newest last.
   * Refused once Alex was asked to leave or removed (they went with the transcript), and once the session has ended.
   */
  whyNotAnswered(lines: number): { ok: boolean; lines?: LineVerdict[]; note?: string } {
    const refused = this.refusal()
    if (refused && this.leaving) return { ok: false, note: `${refused.note}, so nothing of it is kept` }
    return refused ?? { ok: true, lines: this.verdicts.latest(lines) }
  }

  /**
   * Keeps an answer from the owner's session with the additions, chat detail included (only the spoken part
   * reaches the transcript), so a follow-up such as "what was the third step again?" is answered at once
   * instead of being handed to the session again. An answer sent in parts: each part as it comes, whatever becomes of
   * the ones before it.
   */
  private async keepAnswer(question: string, answer: SessionAnswer, timer?: AnswerTimer): Promise<void> {
    for (let part: SessionAnswer | null | undefined = answer; part; part = await part.next) {
      timer?.part()
      if (!part.late) this.keepPart(question, part)
    }
  }

  private keepPart(question: string, answer: SessionAnswer): void {
    // An answer that arrives after Alex was asked to leave (in any session of the meeting, even one that
    // started after this one ended) is not kept: nothing of the meeting is. Nor one that arrives once this
    // session has ended and the meeting has no live session left: its additions went with the last one.
    if (this.leaving || this.records.left || (this.ended && !this.records.sessions.size)) return
    const detail = answer.detail?.trim()
    const said = [answer.spoken.trim(), detail ? `(with this detail for the meeting chat: ${detail})` : ''].filter(Boolean).join(' ')
    if (said) this.additions.add(`${identity.owner}'s session answered ${quotedQuestion(question)}: ${said}`)
  }

  /** Until when the next line goes to Alex without the name (see awaitingEnds). The page shows it. */
  private get awaitingUntil(): number {
    return this.awaitingEnds
  }

  private set awaitingUntil(until: number) {
    this.awaitingEnds = until
    this.windowKept = undefined
    this.windowOf = []
    this.windowPassed = null
    this.offerWindow = null
    this.showDoing()
  }

  /**
   * Tells the page, which the meeting sees, what Alex is doing when it is not speaking: 'thinking' while it answers a
   * question, 'go ahead' while the next line goes to it without the name, 'taking questions' while it asks for them
   * between two slides, 'staying quiet' or 'answering in the chat' while
   * the meeting wants it so, or ''. Only when that changes.
   */
  private showDoing(): void {
    if (this.goAheadTimer) clearTimeout(this.goAheadTimer)
    this.goAheadTimer = null
    const left = this.awaitingEnds - Date.now()
    const over = this.ended || this.leaving
    const { mode } = this.records
    // Quiet, it takes no question, whatever window is open: the next line may still be "You can talk again."
    const doing = over
      ? ''
      : this.answeringNow() && !(left > 0 && this.question!.rest)
        ? 'thinking'
        : left > 0 && mode !== 'quiet'
          ? this.offerWindow === 'questions'
            ? 'taking questions'
            : 'go ahead'
          : this.hand?.up
            ? 'raised hand'
            : mode === 'quiet'
              ? 'staying quiet'
              : mode === 'chat'
                ? 'answering in the chat'
                : ''
    if (doing === 'go ahead' || doing === 'taking questions') this.goAheadTimer = setTimeout(() => this.showDoing(), left + 1).unref()
    if (doing === this.doingShown) return
    this.doingShown = doing
    // The hand says what it is up for, in words of the question alone.
    this.control({ type: 'doing', state: doing, ...(doing === 'raised hand' && this.hand?.up?.topic ? { topic: this.hand.up.topic } : {}) })
  }

  private control(msg: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg))
  }

  /**
   * Adds what someone said to the transcript, with their name where the meeting has speaker names and it is clear who it
   * was. The meeting platform can say late who spoke, so it is looked at once more a moment after, and that settles it.
   */
  private addHeard(text: string, span: Span | null): void {
    const names = this.deps.speakerNames
    const line = this.transcript.add((span && names?.nameAt(span)) || PARTICIPANT_LABEL, text, 'participant')
    if (!line || !span || !names) return
    const settle = () => {
      clearTimeout(timer)
      if (this.unsettled.delete(settle)) this.transcript.relabel(line, names.nameAt(span) ?? PARTICIPANT_LABEL)
    }
    const timer = setTimeout(settle, this.deps.nameSettleMs ?? NAME_SETTLE_MS).unref()
    this.unsettled.add(settle)
  }

  /**
   * Whether a line was said by whoever these lines are from, or by someone else: only where the meeting has speaker names,
   * and it is clear who said each. When in doubt it is null, and the line is read by its time and words alone. Looked at
   * when it matters, not kept: the platform can say late who spoke. One name is one person, who may have left and come
   * back: two people in the meeting never have the same (SpeakerNames).
   */
  private saidBy(from: readonly (Span | null)[], span: Span | null): 'them' | 'another' | null {
    const names = this.deps.speakerNames
    if (!names || !span || !from.length) return null
    const who = names.whoAt(span)
    if (who === null) return null
    const theirs = from.map(s => s && names.whoAt(s))
    const name = names.nameOf(who)
    if (theirs.some(pid => pid !== null && (pid === who || (name !== null && names.nameOf(pid) === name)))) return 'them'
    return theirs.includes(null) ? null : 'another'
  }

  private someoneElse(from: readonly (Span | null)[], span: Span | null): boolean {
    return this.saidBy(from, span) === 'another'
  }

  /** Lines as Claude gets them: with the name the meeting showed for who said each, unless none is known. */
  private attributed(lines: readonly Said[]): string | null {
    const names = lines.map(l => (l.span && this.deps.speakerNames?.nameAt(l.span)) || null)
    if (!names.some(Boolean)) return null
    return lines.map((l, i) => (i && names[i] === names[i - 1] ? ` ${l.text}` : `${i ? '\n' : ''}${names[i] ?? PARTICIPANT_LABEL}: ${l.text}`)).join('')
  }

  /** The next of a set of lines Alex takes in turn, so that several in one meeting don't all sound the same. */
  private inTurn(lines: readonly string[]): string {
    const said = this.saidOf.get(lines) ?? 0
    this.saidOf.set(lines, said + 1)
    return lines[said % lines.length]
  }

  /**
   * When the audio of a turn's first and last word came in, or null when Deepgram gave no word times or the stream can't
   * say (Flux.audioTime). Never by the turn's audio window: it starts before the first word, where someone else may
   * have been speaking.
   */
  private spanOf(turn: TurnInfo): Span | null {
    const { first, last, wordTimes } = this.wordsArrived(turn)
    return wordTimes && first !== null && last !== null ? { start: first, end: last } : null
  }

  /** The same for the speaker probe, with whether it came from Flux's word times or the turn's own audio window. */
  private wordsArrived(turn: TurnInfo): { first: number | null; last: number | null; wordTimes: boolean } {
    const first = Number(turn.words?.[0]?.start)
    const last = Number(turn.words?.at(-1)?.end)
    const wordTimes = Number.isFinite(first) && Number.isFinite(last)
    const arrived = (seconds: number) => (Number.isFinite(seconds) ? (this.flux.audioTime?.(seconds) ?? null) : null)
    return {
      first: arrived(wordTimes ? first : Number(turn.audio_window_start)),
      last: arrived(wordTimes ? last : Number(turn.audio_window_end)),
      wordTimes,
    }
  }

  /**
   * Hears a line someone said. Every way out records what Alex did with it for why_not_answered (verdict, below), so a
   * new return needs one too, except where nothing of the meeting may be kept: once Alex is leaving, for a request to
   * leave, and once the session has ended.
   */
  private async onUtterance(text: string, turnEnd: TurnEnd = {}, span: Span | null = null): Promise<void> {
    const talk = this.talk
    // Whether this line's turn held the slides: told once, with its own verdict.
    const heldDeck = this.heldDeck
    this.heldDeck = false
    // Once someone has asked Alex to leave, nothing more is recorded or answered. No verdict: nothing is kept.
    if (this.leaving) return
    // "Um" on its own is someone thinking, not talking: it doesn't answer, open or use up anything.
    const filler = isFillerOnly(text)
    // An open window takes the next real thing anyone says, and only that: whoever it was for, it closes
    // (below, once the line is known not to be a leave request).
    const awaiting = !filler && Date.now() < this.awaitingUntil
    // The window this line finds, open or not, for why_not_answered: a line that isn't filler closes it, so one that
    // is set and not open has run out.
    const window = this.awaitingUntil ? { kind: this.windowKind, until: this.awaitingUntil, kept: this.windowKept, of: this.windowOf } : null
    const slidesWindow = this.slidesWindow
    const offer = awaiting ? this.offerWindow : null
    // A request to leave, by name; or in an open window, where a line goes to Alex without it, a plain
    // "Please leave the meeting."
    if (isLeaveRequest(text) || (awaiting && isLeaveReply(text))) {
      // Speech recognition's last words can arrive after the page has gone. There is nobody left to
      // say goodbye to then, but the request still holds: the records go, and there are no minutes.
      // No verdict: the leave clears them all (stopRecording).
      if (this.ended) return this.forget()
      return this.leave()
    }
    this.addHeard(text, span)
    // Words that arrive after the session ended are recorded, but never answered. No verdict: end() cleared them.
    if (this.ended) return
    if (!filler) this.listener?.heard(text)
    // What Alex does with the line, and why, for why_not_answered. A window it found closed is told only for a line
    // the rules left alone (one still open would have taken it, whatever it was), and not for filler, which leaves a
    // window as it is, nor a line heard with the page away, which nothing would have taken.
    let another: Verdict['another']
    const verdict = (reading: Reading, outcome: Outcome = 'nothing', command?: string): Verdict => {
      const closed = window && outcome === 'nothing' && reading !== 'filler' && reading !== 'page_away' && Date.now() >= window.until
      return this.verdicts.add({
        text,
        reading,
        outcome,
        duringConsent: this.greeting !== null,
        window: closed ? { kind: window.kind, closedMs: Date.now() - window.until } : undefined,
        ...(command ? { command } : {}),
        ...(heldDeck ? { heldDeck } : {}),
        ...(another ? { another } : {}),
      })
    }
    if (!filler) this.joke?.abort()
    // The window is for whoever Alex asked, or who called it. What someone else says to the others meanwhile leaves it open.
    // One that a call during the consent line opened is still to come: it opens in full once the line has played.
    const waits = awaiting || (!filler && this.calledDuringConsent)
    if (waits && window && !slidesWindow && this.passesBy(text, window, span, talk)) another = window.kind
    // Between two slides, or after an answer about one, the talk may go on among the people there: the window stays open.
    let passes = offer !== null && this.notForAlex(text, offer, span)
    if (passes && (endsOnQuestion(text) || followOn(text) === 'aside')) this.offerAside ??= this.clock()
    // "No, that's all.", "Hold on.", "Thanks.": the answer to the window, before "that's fine" is read as "never mind".
    const reply = offer && this.ws ? (this.presenter?.reply(text) ?? null) : null
    if (reply) {
      this.untaken = null
      return void verdict('slides', 'slide_command', reply)
    }
    if (!filler && !another && !passes) {
      this.awaitingUntil = 0
      this.calledDuringConsent = false
    }
    // "Alex, never mind" stops what Alex is doing, and is not a question for it. In an open window the name may
    // be left out ("Never mind."), so the line is also read as if it had been said with the name.
    // So it may be straight after a question, before the answer: not while the owner's session has it, when "that's fine"
    // answers "let me check".
    const straightAfter = talk?.soon === true && talk.question === this.question && !this.withSession()
    // "Go ahead, Alex", to its raised hand: the question it was raised for is answered as if it had been asked of it.
    const raised = filler ? null : (this.hand?.up ?? null)
    const told = raised && this.toldHand(text, raised)
    if (raised && told === 'go') {
      this.untaken = null
      const heard = verdict('hand', 'answering')
      this.hand!.lower('taken')
      return this.answerHand(raised, heard, turnEnd)
    }
    // "Alex, only speak when we ask": from now on, for everyone, where it may offer views. Before "stay quiet" and "never
    // mind", which "stop interrupting" is close to. "You can speak up again" undoes it, and is answered as anything asked of it is.
    const views = filler || !this.viewWords() ? null : viewsRequest(text)
    if (views) this.wantsViews(views)
    if (views === 'off') {
      this.untaken = null
      const heard = verdict('views', 'no_views')
      // "Alex, stop. Only speak when asked."
      if (isCancelRequest(text)) {
        if (NOT_WANTED.test(text)) this.promisedLast?.promised?.()
        this.cancel()
      }
      if (this.records.mode === 'aloud' && this.mayChime()) return this.chime(NO_VIEWS_LINE, heard)
      // Asked to stay quiet before, it still doesn't answer.
      return void this.postTyped(this.records.mode === 'quiet' ? QUIET_POST : NO_VIEWS_LINE)
    }
    // "Alex, stay quiet", "Alex, answer in the chat" or "Alex, you can talk again": from now on, for everyone. Before
    // "never mind", which "be quiet for now" is one of too.
    const wanted = filler
      ? null
      : (modeRequest(text, this.records.mode) ?? (awaiting || straightAfter ? modeRequest(text, this.records.mode, awaiting && window?.kind === 'called' ? 'called' : 'nameless') : null))
    if (wanted) {
      this.untaken = null
      if (!wanted.asks) verdict('mode', wanted.mode === 'quiet' ? 'now_quiet' : wanted.mode === 'chat' ? 'now_in_chat' : 'now_aloud')
      // With a question ("you can talk again. What's the timeline?"), the answer is what says that it talks again.
      this.setMode(wanted.mode, 'said', { talk, confirm: !wanted.asks })
      if (!wanted.asks) return
    }
    // "Not now, Alex", or "never mind", and the hand comes down. Not when the line asks something of it as well.
    if (raised && this.hand!.up && !wanted && (told === 'not_now' || (told === 'not_now_and' && attention(text) !== 'asked') || isCancelRequest(text))) {
      this.untaken = null
      verdict('hand', 'lowered_hand')
      return this.hand!.lower('declined')
    }
    // "Alex, that's fine, you can stop sharing now." is the slides' (below).
    // Where the slides take a line without the name, that one is too.
    const nameless = awaiting && (slidesWindow || window?.kind === 'called')
    const stopsSharing = !filler && this.presenter !== null && (stopsSlides(text) || (nameless && stopsSlides(`${identity.name}, ${text}`))) && this.presenter.underWay()
    if (!stopsSharing && (isCancelRequest(text) || ((awaiting || straightAfter) && isCancelRequest(`${identity.name}, ${text}`)))) {
      this.untaken = null
      // "Alex, never mind, carry on.": the slides go on at once.
      const on = this.presenter !== null && (neverMindCarryOn(text) || ((awaiting || straightAfter) && neverMindCarryOn(`${identity.name}, ${text}`)))
      const heard = verdict('cancel', 'stopped')
      // To "I'll post it in the chat if it comes", "never mind" says not to; "that's fine" says it may.
      if (NOT_WANTED.test(text)) this.promisedLast?.promised?.()
      this.cancel()
      const done = on ? this.presenter!.goOn() : null
      if (done) Object.assign(heard, { reading: 'slides', outcome: 'slide_command', command: `never mind, then ${done}` })
      return
    }
    // "Alex, no jokes": from now on, for everyone. "You can joke again" undoes it, and is answered as anything asked of it is.
    const jokes = filler ? null : jokesRequest(text)
    if (jokes) this.records.jokes = jokes === 'on'
    if (jokes === 'off') {
      this.untaken = null
      const heard = verdict('jokes', 'no_jokes')
      if (this.records.mode === 'chat' || this.hand?.up) return void this.postTyped(NO_JOKES_LINE)
      // An answer it cut off early, or that is still being made, starts again, plain this time. That says it too.
      const { question } = this
      const early = question && (question.sound === null ? this.answeringNow() : talk?.cut && talk.soon && talk.question === question)
      if (question && early && !question.view && !this.withSession()) {
        question.verdict.outcome = 'answering'
        return void this.take({ ...question, at: this.clock(), signal: null, sound: null, slow: false, timer: new AnswerTimer(turnEnd) })
      }
      return this.mayChime() ? this.chime(NO_JOKES_LINE, heard) : undefined
    }
    // Words heard while the page is away (said just before it dropped) are kept, but not answered: Alex could not say
    // the answer, and the meeting may have moved on by the time the page is back. With its verdict.
    if (!this.ws) return this.logLetPass(verdict('page_away'), attention(text) === 'no_name' ? undefined : 'its page was reconnecting')
    // In a meeting with slides only: a slide command ("Alex, next slide"), or the answer to the presenter's own question.
    // Never a question for Alex, so never in the questions the meeting asked. A filler is never one, and leaves the
    // presenter's window open, as it leaves the session's: "Hmm." then silence after "Shall I carry on?" is still a yes.
    // Without the name, only in a window the slides opened or after a call: in an answer's reply window, "Go ahead." is
    // the reply to Alex's question, as in a meeting without slides.
    const command = filler ? null : (this.presenter?.hear(text, { awaiting: nameless, passes }) ?? null)
    if (command) {
      this.hand?.lower('off')
      if (another) this.awaitingUntil = 0
      this.calledDuringConsent = false
      another = undefined
      passes = false
      return void verdict('slides', 'slide_command', command)
    }
    const quiet = this.records.mode === 'quiet'
    const read = attention(text)
    // "Alex, I want to go to slide four." asks for something, where none of the slides' phrases was said: it gets the nearest one.
    const how = wanted?.asks || (read === 'nothing_asked' && this.presenter?.underWay() && slideRequest(text)) ? 'asked' : read
    // Said straight after a question Alex has not answered yet: more of it, another one, or talk that stopped the answer.
    const follows = filler ? null : this.follows(text, how, talk, span, awaiting && !another && !passes)
    // Someone else said what would be read with the question before it from whoever asked that.
    const unnamed = how === 'no_name' || how === 'mentioned'
    if (!awaiting && talk?.question && talk.soon && !follows?.joins && unnamed && followOn(text) === 'more' && this.someoneElse(talk.question.askers, span)) another = 'follow_on'
    if (follows && !follows.joins) {
      // Someone else's talk stopped the answer before the meeting had heard much of it: Alex says it again, from the start.
      verdict(how)
      const { question } = follows
      question.verdict.outcome = 'answering'
      return this.take({ ...question, added: question.added + 1, at: this.clock(), signal: null, sound: null, slow: false, timer: new AnswerTimer(turnEnd) })
    }
    // A question said in two goes, only one for Alex once both are heard: "Alex, about the budget" ... "how much is left?",
    // or "What's the timeline?" ... "Alex?".
    const before = this.untaken
    if (!filler) this.untaken = null
    const whole = !follows && (!awaiting || passes || before?.verdict.another) && before && talk && talk.from - before.at <= FOLLOW_ON_MS && this.completes(before, text, how) ? before : null
    const addressed = how === 'asked' || (awaiting && !another && !passes) || follows !== null || whole !== null
    // Asked something over a view it was saying, that was no word against the view.
    const overView = talk?.cutView === true || (awaiting && window?.kind === 'called' && this.calledOverView) || whole?.overView === true
    if (!filler) this.calledOverView = overView && how === 'called'
    if (addressed && overView && !asksToStop(text)) this.listener?.excuse(true)
    if (!addressed && how === 'called') {
      this.awaitingUntil = Date.now() + (this.deps.calledWindowMs ?? CALLED_WINDOW_MS)
      this.windowKind = 'called'
      this.windowOf = [span]
      this.slidesWindow = false
      this.calledDuringConsent = this.greeting !== null
    }
    // Said to Alex by name, though nothing is asked ("Thanks, Alex.", "Alex?"): in questions after the last slide, the
    // slides stay up, as they do for a question (hold, below).
    if (!filler && (how === 'called' || how === 'nothing_asked')) this.presenter?.addressed()
    // Not for Alex: with its verdict.
    if (!addressed) {
      const left = verdict(filler ? 'filler' : how)
      if (!filler) this.logLetPass(left, LET_PASS[how])
      if (!filler && this.withSession()) this.question!.since?.push({ text, span })
      if (!filler) this.untaken = { text, span, how, at: this.clock(), verdict: left, overView }
      if (!filler) this.hand?.heard(text, left)
      if (another && another !== 'follow_on') this.lookAgain({ text, span }, left, turnEnd)
      if (!filler && !another) this.answerLightly(text, how, left)
      return
    }
    // For Alex after all (it goes with the question before it, say): the window is over, as with any line it takes.
    if (another || passes) this.awaitingUntil = 0
    this.calledDuringConsent = false
    another = undefined
    this.hand?.lower('off')
    // For Alex, which was asked to stay quiet: the owner finds the question in the minutes.
    if (quiet) {
      this.questions.push(whole ? `${whole.text} ${text}` : text)
      return this.logLetPass(verdict(how === 'asked' ? 'asked' : whole ? 'follow_on' : window?.kind === 'reply' ? 'reply' : 'after_call', 'kept_quiet'), attention(text) === 'no_name' ? undefined : 'it was asked to stay quiet')
    }
    // For Alex: its verdict follows what comes of it, to the end of the turn.
    const reading = how === 'asked' ? 'asked' : follows || whole ? 'follow_on' : window?.kind === 'reply' ? 'reply' : 'after_call'
    const heard = verdict(reading, this.greeting ? 'waiting' : 'answering')
    const earlier = follows?.question.text ?? whole?.text
    if (follows) follows.question.verdict.outcome = 'joined'
    if (whole) whole.verdict.outcome = 'joined'
    // The slides hold where they were, before the answer stops the narration: "Back to <title>." once it is over.
    this.presenter?.hold('question', text)
    // Two questions are two in the minutes. The rest of one goes with it.
    const last = follows && how !== 'asked' ? `${follows.question.last} ${text}` : whole ? `${whole.text} ${text}` : text
    if (follows && how !== 'asked') this.questions[this.questions.length - 1] = last
    else this.questions.push(last)
    const line = { text, span }
    this.offerAside = null
    await this.take({
      text: earlier === undefined ? text : `${earlier} ${text}`,
      lines: [...(follows?.question.lines ?? (whole ? [whole] : [])), line],
      askers: [...(follows?.question.askers ?? (whole ? [whole.span] : reading === 'reply' ? window!.of : [])), span],
      last,
      added: follows ? follows.question.added + (how === 'asked' ? 0 : 1) : 0,
      inParts: earlier !== undefined,
      verdict: heard,
      at: this.clock(),
      signal: null,
      sound: null,
      // The rest of the question whose answer was coming in parts, or the reply to what the first of them asked.
      kept: follows?.question.kept ?? (awaiting ? window?.kept : undefined),
      timer: new AnswerTimer(turnEnd),
    })
  }

  /**
   * For after the meeting, when why_not_answered is gone: the log says that a line with the name in it was let pass, and
   * when, never what it was. In a while, since a hello, a joke or the next line may still get it an answer.
   */
  private logLetPass(left: Verdict, why: string | undefined): void {
    if (!why) return
    const at = new Date().toISOString().slice(11, 19)
    setTimeout(() => {
      // Nothing more of a meeting it was asked to leave.
      if (this.leaving) return
      if (left.outcome === 'nothing' || left.outcome === 'kept_quiet') console.log(`[turn] ${at} UTC: a line with ${identity.name}'s name in it got no answer: ${why}`)
    }, this.deps.letPassMs ?? LET_PASS_MS).unref()
  }

  /**
   * The meeting has said how it wants Alex's answers from now on (src/brain/mode.ts), for every session of it. Alex says
   * that it answers aloud again; anything else it confirms in the chat, with the words that undo it, since it is asked
   * not to talk. how: typed ones are always confirmed there. talk: the turn the request was said in. confirm: false when
   * something else confirms it, or nothing is to.
   */
  private setMode(mode: Mode, how: 'said' | 'typed' | 'presenting', opts: { talk?: Talk | null; confirm?: boolean } = {}): void {
    const talk = opts.talk ?? null
    const { question } = this
    const changed = this.records.mode !== mode
    if (changed && this.records.mode === 'quiet') this.listener?.skip()
    this.records.mode = mode
    // What it is doing stops, as for "never mind", the slides included.
    if (mode === 'quiet') this.cancel()
    // An answer being made or said, or that this request cut off, goes to the chat instead. One the owner's session
    // works on goes there when it comes (answer).
    else if (mode === 'chat' && question && !question.posted && question.promised === undefined && !this.withSession()) {
      const { sound } = question
      const cut = question.verdict.outcome === 'cut_off' && sound !== null && talk !== null && talk.from <= sound.to
      // All of it has gone out, and the page still plays it.
      const playing = sound !== null && this.clock() < sound.to && this.playback.playsUntil > this.clock()
      if (this.answeringNow() || talk?.cut || cut || playing) {
        if (this.ws && Date.now() >= this.consentPlaysUntil) this.clearPage()
        // After the clear, which marks it as cut off.
        question.verdict.outcome = 'answering'
        void this.take({ ...question, at: this.clock(), signal: null, sound: null, slow: false, timer: new AnswerTimer() })
      }
    }
    this.showDoing()
    if (!changed) return
    // The log says what happened, never what was said.
    console.log(
      how === 'presenting'
        ? `[turn] ${identity.name} talks again, to present`
        : `[turn] the meeting asked ${identity.name} to ${mode === 'quiet' ? 'stay quiet' : mode === 'chat' ? 'answer in the chat' : 'answer aloud again'}`,
    )
    // The slides are its answer when they made it talk.
    if (opts.confirm === false || how === 'presenting') return
    if (mode !== 'aloud') void this.postTyped(mode === 'quiet' ? QUIET_POST : IN_CHAT_POST)
    // Not over the consent line, nor instead of an answer on its way.
    else if (how === 'typed' || this.greeting || this.turn || !this.ws) void this.postTyped(BACK_LINE)
    else void this.runTurn(signal => this.say(BACK_LINE, signal))
  }

  /**
   * Puts an answer's details in the chat, once the meeting has heard it: the turn doesn't wait for that. When
   * nothing was said, Alex says where the answer is, once it is there, or the details themselves if the chat doesn't take them.
   */
  private async giveDetails(details: string, question: OpenQuestion, heard: Verdict, signal: AbortSignal): Promise<void> {
    if (heard.outcome === 'answered') return void this.postOnceHeard(details, signal)
    heard.outcome = 'answered'
    await this.postAnswerTo(question, () => this.postTyped(details))
    if (!signal.aborted) await this.say(question.sent ? POSTED_LINE : spoken(details), signal)
  }

  /**
   * Posts the answer to a question. On its way to the chat it can't be taken back: so the next line is a new one, and doesn't
   * make Alex answer this again. After it, the question is the one being answered again, for what is said of it.
   */
  private async postAnswerTo(question: OpenQuestion, post: () => Promise<boolean>): Promise<void> {
    if (this.question === question) this.question = null
    this.posting++
    try {
      question.sent = await post()
    } finally {
      this.posting--
    }
    question.posted = false
    if (!question.signal?.aborted) this.question ??= question
    // Someone has talked for so long that the voice waits for them no more: their words still stop it.
    if (this.roomTurnOpen && !this.voiceHeld) this.watching = true
  }

  /** Posts details when the page has played the answer before them. Stopped before that ("never mind", talked over), they are not posted. */
  private async postOnceHeard(details: string, signal: AbortSignal): Promise<void> {
    const waiting = (this.detailsWait = new AbortController())
    const stopped = () => signal.aborted || waiting.signal.aborted || this.ended || this.leaving
    while (!stopped() && (this.playback.paused || this.playback.playsUntil > this.clock())) await new Promise<void>(r => setTimeout(r, HEARD_CHECK_MS))
    if (stopped()) return
    if (this.detailsWait === waiting) this.detailsWait = null
    await this.postTyped(details)
  }

  /**
   * Answers a question asked aloud in the chat, as the meeting has asked. When it can't be posted (the host has turned
   * the chat off, say), Alex says it after all, rather than leave the question unanswered.
   */
  private async answerInChat(question: OpenQuestion, signal: AbortSignal, heard: Verdict): Promise<void> {
    question.posted = true
    const reply = await this.typedReply(this.attributed(question.lines) ?? question.text, signal, { question, heard })
    if (signal.aborted || !reply.some(Boolean)) return
    if (heard.outcome === 'answering') heard.outcome = 'answered_in_chat'
    await this.postAnswerTo(question, () => this.postParts(reply))
    if (question.sent || signal.aborted) return
    if (heard.outcome === 'answered_in_chat') heard.outcome = heard.handed ? 'session_answered' : 'answered'
    await this.say(spoken(reply.find(Boolean)!), signal)
  }

  /** Answers a question, once the consent line is over if it is being said. */
  private async take(question: OpenQuestion): Promise<void> {
    const heard = question.verdict
    const line = ++this.lineCount
    if (this.greeting) {
      this.question = question
      // The consent line is said in full: a question asked during it is answered once it is over, unless
      // Alex was asked to leave meanwhile, or something said since has taken its place (or the page went).
      await this.greeting
      if (line !== this.lineCount || this.leaving || this.ended) {
        if (heard.outcome !== 'joined') heard.outcome = 'replaced'
        return
      }
      heard.outcome = 'answering'
    }
    await this.runTurn(async signal => {
      this.lastSaid = ''
      this.turnVerdicts.set(signal, heard)
      question.signal = signal
      question.since = []
      question.rest = false
      question.onSound = undefined
      this.question = question
      this.promisedLast = null
      question.timer.mark('started')
      let failed: { err: unknown } | null = null
      try {
        // It is answered again, or goes on from an answer still coming in parts: from all of them, not from the first alone.
        if (question.kept) await this.settledWithin(this.unlessStopped(question.kept, signal), REST_WAIT_MS)
        if (signal.aborted) return
        if (question.view) await this.giveView(question, question.view, signal, heard)
        else await (this.records.mode === 'chat' ? this.answerInChat(question, signal, heard) : this.answer(question, signal, heard))
      } catch (err) {
        if (signal.aborted) throw err
        heard.outcome = 'failed'
        failed = { err }
      } finally {
        // Not once the next line took it with it, or it is being answered again: its verdict follows that one now.
        const again = this.question !== question && this.question?.verdict === heard
        if (heard.outcome !== 'joined' && !again) {
          if (signal.aborted && !question.sent) heard.outcome = 'cut_off'
          else if (heard.outcome === 'answering') heard.outcome = 'nothing'
        }
        // It failed, or Claude had nothing to say, and nothing more of it will be: the next line is a new one.
        if (!signal.aborted && (failed || !question.sound) && this.question === question) this.question = null
        // Times and what came of it: never what was said.
        if (!this.leaving) console.log(`[timing] ${question.timer.line(again ? 'cut_off' : heard.outcome)}`)
      }
      // Nobody waits to hear that a view nobody asked for failed.
      if (failed && question.view && !question.view.invited) return this.showFailed(failed.err)
      if (failed) return this.turnFailed(failed.err, signal, question.posted)
      // An answer that ends on a question hands the turn back, so the reply needn't say "Alex". Not when
      // someone talked over it: they have moved on.
      if (!signal.aborted && endsOnQuestion(this.lastSaid)) {
        this.awaitingUntil = Date.now() + (this.deps.replyWindowMs ?? REPLY_WINDOW_MS)
        this.windowKept = question.kept
        this.windowOf = question.askers
        this.windowKind = 'reply'
        this.slidesWindow = false
      }
    })
  }

  /**
   * The question a turn that starts now would follow on from: the one Alex is answering, while the meeting has heard
   * nothing of the answer or only its first word or two (FOLLOW_ON_HEARD_MS). A short answer heard to its end is over.
   */
  private unheard(): OpenQuestion | null {
    const question = this.question
    if (!question || !this.attached() || this.leaving || this.ended) return null
    const { sound } = question
    if (!sound) return question
    const now = this.clock()
    if (now - sound.from > FOLLOW_ON_HEARD_MS) return null
    return this.answeringNow() || now < sound.to ? question : null
  }

  /** Whether the turn running is the open question's. */
  private answeringNow(): boolean {
    return this.question !== null && this.turn !== null && !this.turn.signal.aborted && this.question.signal === this.turn.signal
  }

  /**
   * Whether the owner's session has the question, and Alex waits for its answer, or for the next part of it, or has that
   * and hasn't begun to say it. Not while the meeting still hears a part: talking over it stops the answer, as it stops
   * any other.
   */
  private withSession(): boolean {
    return this.answeringNow() && (this.question!.verdict.outcome === 'handed' || (this.question!.rest === true && !this.audible()))
  }

  /**
   * Whether a line goes with the question before it, which Alex has not answered yet:
   * - said to Alex by name, it is another question, and Alex answers both;
   * - without the name, started straight after, it may be the rest of the question ("Alex, can you tell us" ... "what the
   *   timeline is for the pilot?"), so Alex answers the two as one. While the owner's session has the question, only
   *   words that ask something are: anything else is talk while Alex checks. Not when someone else said it, where the
   *   meeting has speaker names and it is clear who spoke (someoneElse), unless an open window takes it (taken).
   * joins: false when it is not, but it stopped the answer before the meeting had heard much of it, so Alex starts it again. Not for
   * thanks or "hold on". After FOLLOW_ON_MAX such lines, only the name counts.
   * An answer that has all gone out and plays on goes with nothing: the next line is a new one.
   * Speech recognition doesn't say who spoke, so without that this goes by the time and the words alone.
   */
  private follows(text: string, how: Attention, talk: Talk | null, span: Span | null, taken: boolean): { question: OpenQuestion; joins: boolean } | null {
    const question = talk ? talk.question : how === 'asked' ? this.unheard() : null
    if (!question || this.question !== question) return null
    // Nothing goes with a view: nobody asked it. One that was asked for is said again, as an answer is.
    if (question.view && (!question.view.invited || how === 'asked' || followOn(text) === 'more')) return null
    // Waiting for the consent line, being answered, or stopped by this line.
    if (question.signal && !this.answeringNow() && !talk?.cut) return null
    const soon = talk?.soon === true
    if (how === 'asked') return soon || !this.withSession() ? { question, joins: true } : null
    if (!soon || (how !== 'no_name' && how !== 'mentioned')) return null
    if (question.added >= FOLLOW_ON_MAX) return null
    const kind = followOn(text)
    if (kind === 'more' && (taken || !this.someoneElse(question.askers, span)) && (!this.withSession() || attention(`${identity.name}, ${text}`) === 'asked')) {
      return { question, joins: true }
    }
    return kind !== 'nothing' && talk!.cut ? { question, joins: false } : null
  }

  /** Whether a line makes the one before it, which Alex did not take, a question for Alex (see onUtterance). */
  private completes(before: { text: string; how: Attention }, text: string, how: Attention): boolean {
    // Whoever says either: "Alex, Omar has a question for you." ... "When does it start?", or a colleague's question, and "Alex?".
    if (how === 'no_name') return before.how === 'nothing_asked' && goesOn(before.text, text)
    return how === 'called' && before.how === 'no_name' && attention(`${before.text} ${text}`) === 'asked'
  }

  /**
   * Whether a line in an open window is not for Alex, since the window is someone else's (someoneElse). Said to someone by
   * name, it is not. After a call, it is if it asks something: the call may have been for a colleague ("Alex, Omar has a
   * question."). In a reply window, it is if it is short and asks nothing, as a reply for them is; but not once a line has
   * passed by, since it then answers that. So may a line straight after that one, when it isn't clear who said it.
   * Telling Alex never mind, or how to answer, is anyone's to do.
   */
  private passesBy(text: string, window: { kind: 'reply' | 'called'; of: readonly (Span | null)[] }, span: Span | null, talk: Talk | null): boolean {
    if (!['no_name', 'mentioned'].includes(attention(text))) return false
    const named = `${identity.name}, ${text}`
    if ([text, named].some(isCancelRequest) || modeRequest(text, this.records.mode) || modeRequest(text, this.records.mode, window.kind === 'called' ? 'called' : 'nameless')) return false
    const by = this.saidBy(window.of, span)
    const passed = this.windowPassed
    if (by === 'them') return false
    if (by === null && (passed === null || (talk?.from ?? this.clock()) - passed > FOLLOW_ON_MS)) return false
    if (followOn(text) === 'aside') return true
    if (window.kind === 'called') return !endsOnQuestion(text) && attention(named) !== 'asked'
    return passed !== null || endsOnQuestion(text) || wordsThatCount(text) > REPLY_FOR_ANOTHER_WORDS
  }

  /**
   * In the slides' window after an answer, or at "Any questions so far?": whether a line is not for Alex. Only one that asks
   * something is, or asks to ("I have a question."), and not one said to someone by name; once Alex has invited a question,
   * whatever is said to nobody in particular. After an answer, once someone has asked someone else something, the talk is
   * theirs before long: a question then needs the name, and at once where it is clear that whoever asked Alex isn't asking it.
   */
  private notForAlex(text: string, offer: OfferKind, span: Span | null): boolean {
    const how = attention(text)
    if (how === 'asked' || slideRequest(text)) return false
    if (how === 'called' || how === 'nothing_asked') return true
    if (followOn(text) === 'aside') return true
    const by = this.saidBy(this.question?.askers ?? [], span)
    if (this.offerAside !== null && offer !== 'invited' && offer !== 'questions' && (by === 'another' || (by === null && this.clock() - this.offerAside > ASIDE_MS))) return true
    return offer !== 'invited' && !['asked', 'called'].includes(attention(`${identity.name}, ${text}`))
  }

  /**
   * Looks again at a line that passed by, once its name has settled (addHeard): the platform can say late who spoke. If it
   * was theirs, whose window it is, Alex takes it after all, unless something else has been said since. Not while someone
   * talks, who may be going on with it, nor while Alex answers something else: it looks once more after that.
   */
  private lookAgain(line: Said, left: Verdict, turnEnd: TurnEnd): void {
    this.windowPassed = this.someoneElse(this.windowOf, line.span) ? this.clock() : -Infinity
    const { windowOf: of, windowKind: kind, windowKept: kept } = this
    const look = () => {
      const waits = this.windowOf === of && this.untaken?.verdict === left && Date.now() < this.awaitingUntil
      if (!waits || this.ended || this.leaving || !this.attached() || this.records.mode === 'quiet' || this.saidBy(of, line.span) !== 'them') return
      if (this.roomTurnOpen || this.audible() || (this.turn && !this.question?.rest)) return void setTimeout(look, LOOK_AGAIN_MS).unref()
      this.awaitingUntil = 0
      this.calledDuringConsent = false
      this.untaken = null
      this.hand?.lower('off')
      const { text, span } = line
      Object.assign(left, { reading: kind === 'reply' ? 'reply' : 'after_call', outcome: this.greeting ? 'waiting' : 'answering', another: undefined })
      this.presenter?.hold('question', text)
      this.questions.push(text)
      void this.take({ text, lines: [line], askers: [...of, span], last: text, added: 0, inParts: false, verdict: left, at: this.clock(), signal: null, sound: null, kept, timer: new AnswerTimer(turnEnd) })
    }
    setTimeout(look, this.deps.nameSettleMs ?? NAME_SETTLE_MS).unref()
  }

  /** Whether Alex may say a word of its own, such as "Hi there.": only aloud, in a quiet room, with nothing else to say, and never while it presents or its hand is up. */
  private mayChime(): boolean {
    return this.records.mode === 'aloud' && !this.roomTurnOpen && !this.hand?.up && this.idle()
  }

  /** Says one such line, for the line it answers. It opens no window: nothing is asked. */
  private chime(line: string, heard: Verdict, tone?: Expression): Promise<void> {
    return this.runTurn(signal => {
      this.turnVerdicts.set(signal, heard)
      return this.say(line, signal, undefined, undefined, tone)
    })
  }

  /** A line that asked Alex nothing: a hello or a goodbye to it gets one back, and a joke may (takeJoke). Anything else gets nothing, as ever. */
  private answerLightly(text: string, how: Attention, left: Verdict): void {
    if ((how !== 'nothing_asked' && how !== 'mentioned') || !this.mayChime()) return
    const kind = courtesy(text)
    if (kind === 'hello' || kind === 'goodbye') {
      const { courtesies } = this.records
      if (this.clock() - courtesies[kind] < COURTESY_GAP_MS) return
      courtesies[kind] = this.clock()
      left.outcome = 'greeted'
      void this.chime(kind === 'hello' ? HELLO_LINE : GOODBYE_LINE, left)
    } else if (!kind && how === 'nothing_asked') void this.takeJoke(text, left)
  }

  /** Whether Alex may joke now: the owner's setting and brief, and what the people in the meeting have asked for. */
  private humour(): boolean {
    // What the session added may be let go when there is much of it, so this is kept.
    if (plainByBrief(this.additions.text())) this.records.jokes = false
    return (this.deps.humour ?? config.humour) && this.records.jokes && !plainByBrief(this.deps.brief())
  }

  /**
   * Something said to Alex by name that asks nothing and may be a joke ("Alex, you're hired!"): Claude says whether it is, and
   * the light line back. Said only if nobody has said anything since: a joke that comes late is worse than none.
   */
  private async takeJoke(text: string, left: Verdict): Promise<void> {
    const { brain } = this.deps
    const may = () => this.humour() && mayBeLight(this.records.light, this.clock())
    if (!brain.lightReply || !may()) return
    const asking = new AbortController()
    this.joke = asking
    const reply = await brain.lightReply({ transcript: this.window(LIGHT_CONTEXT_CHARS), line: text, signal: asking.signal }).catch(() => null)
    if (this.joke === asking) this.joke = null
    // The expression first: on a line of its own, it is no second line.
    const given = reply && config.voiceExpressions ? expressed(reply.replace(/^[\s"“”']+/, '')) : { text: reply }
    const line = lightLine(given.text)
    if (!line || asking.signal.aborted || !this.mayChime() || !may()) return
    this.records.light = { at: this.clock(), count: this.records.light.count + 1 }
    left.outcome = 'light'
    await this.chime(line, left, this.toneNow('tone' in given ? given.tone : undefined))
  }

  /** The expression a line may have now: a laugh only a while after the last, since one after another sounds like a tic. */
  private toneNow(tone: Expression | undefined): Expression | undefined {
    return tone && isLaugh(tone) && this.clock() - this.laughedAt < LAUGH_GAP_MS ? undefined : tone
  }

  /** Nothing follows on from the question any more: it was stopped, or its page went. */
  private forgetQuestion(): void {
    this.joke?.abort()
    this.question = null
    this.untaken = null
    this.talk = null
    this.freeVoice()
    this.showDoing()
  }

  /** For the timing log: how long after its last new word a turn ended, and what ended it. */
  private newWords(turn: TurnInfo, text: string): TurnEnd {
    // Letters alone: the last event can add only the punctuation.
    const letters = text.replace(/[^\p{L}\p{N}]/gu, '').length
    if (turn.event === 'EndOfTurn') {
      return { ...(this.wordsAt ? { afterWordsMs: performance.now() - this.wordsAt } : {}), ...(turn.trigger ? { trigger: turn.trigger } : {}) }
    }
    if (letters !== this.letters) this.wordsAt = performance.now()
    this.letters = letters
    return {}
  }

  /**
   * Someone told Alex never mind, or to stop. Whatever it is doing stops: an answer it is saying or the page
   * is still playing, or a question still waiting for the owner's session (the bridge stops waiting for it with
   * the turn, and keeps its answer when it comes, as a late one). It says nothing, and no window stays open.
   * Not the consent line, which is always said in full.
   */
  private cancel(): void {
    // The slides hold, until someone says carry on.
    this.presenter?.hold('asked')
    this.detailsWait?.abort()
    this.hand?.lower('off')
    this.listener?.drop()
    this.forgetQuestion()
    // A question waiting for the consent line to end is dropped too.
    this.lineCount++
    this.awaitingUntil = 0
    this.calledDuringConsent = false
    // The log says what happened, never what was said: meeting content stays out of the log.
    if (this.greeting) return console.log('[turn] told to stop during the consent line, which is said in full')
    // The page can still be playing an answer that has all gone out (ElevenLabs sends it faster than it
    // plays), so it is told to clear whether or not Alex is still sending: a clear with nothing playing does
    // nothing. Not while the page still plays the end of the consent line, which is heard in full. A page that is
    // away plays on what it has: it is told once it is back.
    if (Date.now() >= this.consentPlaysUntil) {
      if (this.ws) this.clearPage()
      else this.clearOnReturn = true
    }
    if (!this.turn) return console.log('[turn] told to stop, with nothing left to send')
    this.turn.abort()
    console.log(`[turn] told to stop: ${identity.name} stopped`)
  }

  /** Runs one reply, cancelling any reply still in progress. */
  private async runTurn(work: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
    this.turn?.abort()
    const turn = new AbortController()
    this.turn = turn
    // A question's own turn sets it again as it starts (take).
    this.question = null
    try {
      const working = work(turn.signal)
      this.showDoing()
      await working
    } catch (err) {
      if (!turn.signal.aborted) this.showFailed(err)
    } finally {
      if (this.turn === turn) this.turn = null
      this.showDoing()
    }
  }

  /** A turn failed: the error goes to the log, and the page says only that Alex couldn't answer. */
  private showFailed(err: unknown): void {
    console.error('[turn]', (err as Error).message)
    this.control({ type: 'error', message: PAGE_ERRORS.answer })
  }

  /**
   * An answer failed. Alex says so, so nobody waits for it: a kept line, which plays even when ElevenLabs is what
   * failed. The page shows it too, until Alex's voice plays. Not over someone who is talking.
   */
  private async turnFailed(err: unknown, signal: AbortSignal, inChat = false): Promise<void> {
    this.showFailed(err)
    // Asked to answer in the chat, it says so there, if it can.
    if (inChat && (await this.postTyped(FAILED_LINE))) return
    while (this.voiceHeld && !signal.aborted) await this.voiceFree(signal)
    if (signal.aborted) return
    try {
      await this.say(FAILED_LINE, signal)
    } catch (again) {
      if (!signal.aborted) console.error('[turn] could not say that the answer failed:', (again as Error).message)
    }
  }

  /**
   * What the brain gives for a question, as it comes. When the first of it takes longer than slowAfterMs, Alex says once
   * that it needs a moment. Not over someone who is talking.
   */
  private async *unlessSlow(events: AsyncIterable<BrainEvent>, question: OpenQuestion, signal: AbortSignal): AsyncGenerator<BrainEvent> {
    const from = events[Symbol.asyncIterator]()
    try {
      let next = from.next()
      // Awaited below: one that fails while Alex says the line must not count as unhandled.
      next.catch(() => {})
      let timer: NodeJS.Timeout | undefined
      const slow = new Promise<'slow'>(resolve => (timer = setTimeout(() => resolve('slow'), this.deps.slowAfterMs ?? SLOW_AFTER_MS)))
      const first = await Promise.race([next, slow]).finally(() => clearTimeout(timer))
      if (first === 'slow' && !signal.aborted && !this.roomTurnOpen && !this.voiceHeld && this.attached()) {
        question.slow = true
        await this.sayChecking(this.inTurn(SLOW_LINES), signal, 'slow')
      }
      for (let event = await next; !event.done; event = await next) {
        yield event.value
        next = from.next()
      }
    } finally {
      await from.return?.()
    }
  }

  /** Answers a line. heard: its verdict for why_not_answered, which follows what Alex does with it. */
  private async answer(question: OpenQuestion, signal: AbortSignal, heard: Verdict): Promise<void> {
    const { timer } = question
    // In a meeting with slides: what it presents, for answers about them (an outline, and the slide on screen).
    const slides = this.presenter ? { slides: this.presenter.forBrain() } : {}
    const events = this.deps.brain.respond({
      recorded: this.recorded,
      transcript: this.window(),
      latest: this.attributed(question.lines) ?? question.text,
      ...(question.inParts ? { inParts: true } : {}),
      brief: this.deps.brief(),
      additions: this.additions.text(),
      humour: this.humour(),
      timing: { firstWords: () => timer.mark('first_words'), cached: hit => timer.cached(hit) },
      signal,
      ...slides,
    })
    for await (const event of this.unlessSlow(events, question, signal)) {
      if (signal.aborted) return
      timer.mark('to_say')
      if (event.kind === 'say') {
        heard.outcome = 'answered'
        await this.say(spoken(event.text), signal, undefined, undefined, this.toneNow(event.tone))
      } else if (event.kind === 'details') {
        await this.giveDetails(withSource(event), question, heard, signal)
      } else if (event.kind === 'refused') {
        heard.outcome = 'refused'
        await this.say(REFUSAL_LINE, signal)
      } else if (event.kind === 'ask_session') {
        heard.outcome = 'handed'
        heard.handed = true
        // The question goes first, so the owner's session is already on it while Alex says it is checking. The
        // turn's signal goes with it: when the meeting moves on (Alex is told never mind, asked
        // something else or to leave, or its page goes), the bridge stops waiting at once, tells the owner's
        // session that Alex won't say its answer, and keeps the answer with the meeting's additions as a
        // late one (see SessionBridge.lateReply), so asking again still gets it at once. When no session can take it
        // (none has its meeting-assistant taking questions, and none can be sent one), the bridge says so at once.
        let gaveUp: GaveUp | undefined
        let withdraw = () => {}
        const asking = this.deps.bridge.ask(
          {
            question: event.question,
            asked_by: `meeting participant${ANSWER_IN}`,
            meeting: this.opts.meetingKey,
            context: this.handOffContext(),
          },
          undefined,
          signal,
          (why, forget) => {
            gaveUp = why
            if (forget) withdraw = forget
          },
        )
        // Only when no linked session can be sent the question (never with Claude Code, which always can): a
        // session that can't take it says so within milliseconds, and Alex then says only that it can't reach the notes.
        if (this.deps.bridge.pullOnly?.()) await this.settledWithin(asking, NO_TAKER_WAIT_MS)
        if (gaveUp !== 'no_taker') {
          await this.sayChecking(this.inTurn(CHECKING_LINES), signal, 'checking')
        }
        const answer = await this.waitForAnswer(asking, question, signal)
        // An answer that came before the turn stopped (it was cut off while saying "still checking", say) is
        // kept here, though it is not said. One that comes after never reaches here: the bridge gave the
        // question up with the turn, so it is kept the late way instead, once.
        if (answer) question.kept = this.keepAnswer(event.question, answer, timer)
        if (signal.aborted) return
        if (!answer) {
          heard.outcome = gaveUp === 'no_taker' ? 'no_taker' : 'no_session_answer'
          // In time or not, it goes to the chat (SessionBridge.lateReply): said only where there is one.
          const line = gaveUp === 'timeout' && this.opts.botId ? NOT_YET_LINE : SESSION_OFFLINE_LINE
          if (line === NOT_YET_LINE) this.promise(question, withdraw)
          if (this.records.mode === 'chat' && (await this.postTyped(line))) continue
          await this.say(line, signal)
          if (line === NOT_YET_LINE && !signal.aborted) await this.sayMeanwhile(event.question, question, signal)
          continue
        }
        await this.sayAnswer(event.question, answer, question, signal, heard)
      }
    }
  }

  /** Alex says that the answer goes to the chat if it comes. withdraw: has it not posted after all. */
  private promise(question: OpenQuestion, withdraw: () => void): void {
    question.promised = withdraw
    this.promisedLast = question
  }

  /** After "I don't have that answer yet": what the brief, the additions or the slides do say about it, if anything. */
  private async sayMeanwhile(unanswered: string, question: OpenQuestion, signal: AbortSignal): Promise<void> {
    // Nobody waits for it, so it starts over nobody: whoever talks before a sentence begins is let finish (withSession), and
    // when they have talked on, it isn't said.
    const waits = () => {
      question.since = []
      question.rest = true
    }
    try {
      if (this.movedOn(question)) return
      waits()
      const events = this.deps.brain.respond({
        recorded: this.recorded,
        transcript: this.window(),
        latest: this.attributed(question.lines) ?? question.text,
        brief: this.deps.brief(),
        additions: this.additions.text(),
        humour: false,
        unanswered,
        signal,
        ...(this.presenter ? { slides: this.presenter.forBrain() } : {}),
      })
      for await (const event of events) {
        if (signal.aborted) return
        if (event.kind !== 'say') continue
        await this.say(spoken(event.text), signal)
        if (question.rest && this.movedOn(question)) {
          // Nobody heard it: a question in it waits for no reply.
          this.lastSaid = ''
          return
        }
        waits()
      }
    } catch (err) {
      // The meeting has heard that there is no answer yet: that is enough.
      if (!signal.aborted) console.error('[turn] could not say what the brief holds meanwhile:', (err as Error).message)
    } finally {
      question.rest = false
    }
  }

  /**
   * Gives the meeting the owner's session's answer: aloud, in the chat, or not at all (whereTo). One sent in parts is
   * said part by part, as each comes, so Alex starts to speak while the session still writes the rest.
   */
  private async sayAnswer(asked: string, first: SessionAnswer, question: OpenQuestion, signal: AbortSignal, heard: Verdict): Promise<void> {
    for (let part: SessionAnswer | null | undefined = first; part; ) {
      question.rest = true
      // Nothing more came, or only the word that it is over.
      if (part !== first && !part.spoken.trim() && !part.detail?.trim()) {
        part = part.next ? await this.unlessStopped(part.next, signal) : null
        continue
      }
      // The meeting didn't wait in silence: it may have the answer by now, or be on to something else. Nobody is
      // talked over with what nobody waits for.
      const looked = this.records.mode === 'chat' ? 'chat' : await this.whereTo(question, asked, part, signal)
      if (signal.aborted) return
      // Someone may have asked for the chat meanwhile.
      const where = this.records.mode === 'chat' ? 'chat' : looked
      let now: SessionAnswer = part
      if (where !== 'aloud') {
        this.lastSaid = ''
        if (where === 'nowhere') {
          if (part === first) heard.outcome = 'stepped_back'
          return
        }
        // One message in the chat, with all that is still to come.
        const whole = await this.unlessStopped(wholeAnswer(part), signal)
        if (!whole || signal.aborted) return
        now = whole
        if (await this.postAnswer(asked, now)) {
          if (part === first) heard.outcome = this.records.mode === 'chat' ? 'answered_in_chat' : 'in_chat'
          return
        }
        // It could not be posted, so it is said after all, whatever people say meanwhile.
        if (signal.aborted) return
        question.rest = false
      }
      heard.outcome = 'session_answered'
      // The detail goes to the chat as Alex starts saying the answer, and the turn doesn't wait for Recall
      // to post it: an answer that ends on a question opens the reply window as soon as it has been said,
      // so a prompt "yes please" is not missed while the chat message is on its way.
      let detail = now.detail
      const post = () => {
        if (detail) void this.postChat(detail).catch(err => console.error('[chat]', err.message))
        detail = undefined
      }
      question.onSound = () => {
        // The question the part before ended on is no longer the last thing said.
        if (part !== first && this.windowKind === 'reply') this.awaitingUntil = 0
        post()
      }
      // What people say from here on is said after this part, and counts for the next one.
      question.since = []
      try {
        await this.say(spoken(now.spoken), signal)
      } catch (err) {
        // The voice failed, which Alex says. The details, those still to come included, go to the chat all the same, unless
        // it is told to stop, or asked something else, before they come.
        const { lineCount } = this
        const wanted = () => this.lineCount === lineCount && this.records.mode !== 'quiet'
        if (!signal.aborted) void wholeAnswer({ ...now, detail }).then(left => (left.detail && wanted() ? this.postChat(left.detail) : false)).catch(failed => console.error('[chat]', failed.message))
        throw err
      }
      if (signal.aborted) return
      // Nothing of it was said, since people talked on before it began (say): where it goes is looked at again.
      if (question.rest && now.spoken.trim() && this.movedOn(question)) continue
      post()
      question.rest = part.next !== undefined && now === part
      if (!question.rest) return
      // It ends on a question: the reply needn't wait for what is still to come.
      if (now.spoken.trim() && endsOnQuestion(now.spoken)) {
        this.lastSaid = ''
        this.windowKind = 'reply'
        this.slidesWindow = false
        this.awaitingUntil = Date.now() + (this.deps.replyWindowMs ?? REPLY_WINDOW_MS)
        this.windowKept = question.kept
        this.windowOf = question.askers
      }
      part = await this.unlessStopped(part.next!, signal)
    }
    question.rest = false
  }

  /**
   * The transcript the brain answers from: the latest lines, and in a meeting with slides, the narration of slides no
   * longer on screen folded into one line per run, so a long talk doesn't push the room's discussion out.
   */
  private window(maxChars?: number): string {
    if (!this.presenter) return this.transcript.recent(maxChars)
    return this.transcript.recent(maxChars, { collapse: this.presenter.collapse(identity.name) })
  }

  /** What a question handed to the owner's session carries: the meeting so far, and the slide on screen if any. */
  private handOffContext(): string {
    const onScreen = this.presenter?.onScreenLine() ?? ''
    return `${onScreen ? `${onScreen}\n\n` : ''}${this.window(HANDOFF_CONTEXT_CHARS)}`
  }

  /**
   * Says a line: into the transcript, then out to the page as ElevenLabs makes it. The transcript has the whole line
   * from the start, and keeps only what the meeting heard of it if it is cut off (see Playback). Resolves with whether
   * all of it went out to the page. stop: stops this line alone, and not the turn it is said in.
   * tone: the expression the voice opens it with, which is not one of its words: only the voice is told.
   */
  private async say(text: string, signal: AbortSignal, tag?: NarrationTag, stop?: AbortSignal, tone?: Expression): Promise<boolean> {
    if (!text.trim()) return false
    // A sentence of the owner's script is narration, of its slide: the brain's window folds it once the slide is gone.
    const page = tag ? this.deps.slides?.slides[tag.i]?.page : undefined
    const line = this.transcript.add(identity.name, text, 'agent', tag ? { kind: 'narration', ...(page === undefined ? {} : { slide: page }) } : undefined)
    if (line && tag) this.lineTags.set(line, tag)
    // Not once the transcript is gone (the goodbye): there is nothing to correct.
    const playing = line ? this.playback.begin(line, text) : null
    // The line it answers, if any (not the consent line): told if the page stops this one short.
    const heard = this.turnVerdicts.get(signal)
    if (line && heard) this.lineVerdicts.set(line, heard)
    // Whether every piece of the line went out to the page.
    let complete = false
    // When the turn stops (a new question, say), the line keeps the words its audio got to at once, before the next
    // answer is asked for with the transcript: not later, as this ends. Only while this line is still going out.
    const stopped = () => playing && this.playback.close(playing, false)
    signal.addEventListener('abort', stopped, { once: true })
    this.lastSaid = text
    this.speaking = true
    this.control({ type: 'speaking', on: true })
    const either = stop ? AbortSignal.any([signal, stop]) : signal
    // "Let me check that" is followed by a wait: the answer after it starts afresh.
    const previous = !stop && this.saidInTurn?.signal === signal ? this.saidInTurn.text : ''
    // The question this line answers, if any: "One moment." is no answer.
    const question = this.question?.signal === signal && !SLOW_LINES.includes(text) ? this.question : null
    try {
      let skipped = false
      let started = false
      for await (const chunk of (this.deps.speak ?? speakLive)(text, either, previous, tone)) {
        if (either.aborted) break
        // An answer never starts over someone who is still talking: they may be finishing the question.
        if (question && !started) {
          question.timer.mark('voice')
          while (this.voiceHeld && !either.aborted) await this.voiceFree(either)
          if (either.aborted) break
          // Held back while people talked on, or asked for the chat: where it goes is looked at again (sayAnswer).
          if (question.rest && this.movedOn(question)) return false
        }
        const ws = this.ws
        if (ws?.readyState !== WebSocket.OPEN) {
          skipped = true
          continue
        }
        ws.send(chunk)
        if (!started && tone && isLaugh(tone)) this.laughedAt = this.clock()
        this.pageBytes += chunk.length
        this.playback.sent(playing, chunk.length / BYTES_PER_MS)
        if (question) {
          const to = this.playback.playsUntil
          question.sound ??= { from: Math.max(this.clock() + PAGE_LEAD_MS, to - chunk.length / BYTES_PER_MS), to }
          question.sound.to = to
          if (!started) {
            question.rest = false
            question.onSound?.()
            question.timer.mark('sound')
            if (question.verdict.outcome === 'session_answered') question.timer.mark('session_sound')
          }
        }
        started = true
        this.alexPlays()
      }
      complete = !either.aborted && !skipped
      this.saidInTurn = complete && !stop ? { signal, text: `${previous} ${text}`.trim().slice(-PREVIOUS_CHARS) } : null
      return complete
    } finally {
      signal.removeEventListener('abort', stopped)
      // A line that did not all go out (Alex was stopped, or ElevenLabs failed partway) keeps only the words its audio
      // got to: the page plays what it was sent, and nothing more.
      if (playing) this.playback.close(playing, complete)
      this.speaking = false
      this.control({ type: 'speaking', on: false })
    }
  }

  /**
   * Says that Alex is checking, still checking, or needs a moment. Talking over it stops the line and nothing else: the
   * question stays with the owner's session, or with Claude. Nor does a line that fails to play (ElevenLabs busy, the line not kept yet) lose the answer
   * already on its way.
   */
  private async sayChecking(text: string, signal: AbortSignal, which: 'checking' | 'progress' | 'slow'): Promise<void> {
    const checking = new AbortController()
    this.checking = checking
    try {
      await this.say(text, signal, undefined, checking.signal)
    } catch (err) {
      if (!signal.aborted && !checking.signal.aborted) console.error(`[turn] could not say the ${which} line:`, (err as Error).message)
    } finally {
      if (this.checking === checking) this.checking = null
    }
  }

  /** Someone told Alex, whose hand was raised, to go ahead: it answers the question the hand was raised for. */
  private answerHand({ question, view }: Raised, heard: Verdict, turnEnd: TurnEnd = {}): Promise<void> {
    if (view) {
      const asked = this.viewOf(view, heard, { invited: true, sounded: () => this.listener?.lowered(view, 'said') }, turnEnd)
      return this.take(asked).finally(() => {
        if (!asked.view!.had) this.listener?.lowered(view, 'passed')
      })
    }
    this.questions.push(question)
    this.presenter?.hold('question')
    return this.take({ text: question, lines: [{ text: question, span: null }], askers: [], last: question, added: 0, inParts: false, verdict: heard, at: this.clock(), signal: null, sound: null, timer: new AnswerTimer(turnEnd) })
  }

  /** What is said to Alex about its raised hand. "What's your view, Alex?" is "go ahead" while it is up for one. */
  private toldHand(text: string, raised: Raised): HandReply {
    return handReply(text) ?? (raised.view && invitesView(text) ? 'go' : null)
  }

  /** A view as a turn takes it: a question that nobody asked, with its answer. */
  private viewOf(given: OfferedView, heard: Verdict, how: { invited: boolean; sounded: () => void }, turnEnd: TurnEnd = {}): OpenQuestion {
    const { about } = given
    return { text: about, lines: [{ text: about, span: null }], askers: [], last: about, added: 0, inParts: false, verdict: heard, at: this.clock(), signal: null, sound: null, view: { given, ...how }, timer: new AnswerTimer(turnEnd) }
  }

  /**
   * Gives a view the owner's session had Alex offer: aloud, or in the chat, as the meeting wants its answers. One nobody asked for
   * is not said once people have talked on: say() leaves it, as it does an answer nobody waits for.
   */
  private async giveView(question: OpenQuestion, view: NonNullable<OpenQuestion['view']>, signal: AbortSignal, heard: Verdict): Promise<void> {
    const { given, invited } = view
    const { about, spoken: words } = given
    const detail = view.detailed ? undefined : given.detail
    const gave = () => {
      heard.outcome = 'gave_view'
      view.detailed = true
      if (view.had) return
      view.had = true
      view.sounded()
      if (!invited) this.keepView(given)
    }
    if (this.records.mode === 'chat') {
      question.posted = true
      await this.postAnswerTo(question, () => this.postAnswer(about, { spoken: words, ...(detail ? { detail } : {}) }))
      if (question.sent) return gave()
      // The host has turned the chat off, say: aloud then, as an answer is, if someone asked to hear it.
      if (signal.aborted || !invited) return
    }
    question.rest = !invited
    question.onSound = () => {
      gave()
      if (detail) void this.postChat(detail).catch(err => console.error('[chat]', err.message))
    }
    await this.say(spoken(words), signal)
    question.rest = false
    // Said unasked, a question in it is for the room: the next line is not taken for a reply to Alex.
    if (!invited) this.lastSaid = ''
  }

  /** The view stays with the meeting's additions, so "Alex, why?" is answered at once. */
  private keepView({ about, spoken: words, detail }: OfferedView): void {
    if (this.leaving || this.records.left) return
    this.additions.add(`${identity.name}'s own view on ${about}, from ${identity.owner}'s session: ${words}${detail ? ` (with this detail for the meeting chat: ${detail})` : ''}`)
  }

  /** "Alex, only speak when we ask" ('off'), or that it may offer views again. */
  private wantsViews(views: 'off' | 'on'): void {
    if (views === 'on' && !this.records.views) this.listener?.skip()
    this.records.views = views === 'on'
    // Its hand stays down too, for questions nobody answers as well (RAISE_HAND).
    this.records.hand.unwanted = views === 'on' ? 0 : MAX_UNWANTED
    if (views === 'on') return
    this.listener?.drop()
    this.hand?.lower('off')
    // Said over one: it stops, whatever little of it is left.
    if (this.question?.view) this.cancel()
  }

  /** "Alex, never mind", typed by this participant. */
  private typedCancel(pid: number, text: string): void {
    this.stopTyping(pid)
    if (NOT_WANTED.test(text)) {
      // Their own questions, typed here; with none, the one asked aloud, as when it is said.
      const theirs = this.typedPromises.filter(p => p.pid === pid)
      for (const p of theirs) p.withdraw()
      this.typedPromises = this.typedPromises.filter(p => p.pid !== pid)
      if (!theirs.length) this.promisedLast?.promised?.()
    }
    this.cancel()
  }

  /** Whether it takes "only speak when we ask" and the like for what they are. */
  private viewWords(): boolean {
    return this.listener !== null || this.deps.viewWords === true
  }

  /** Whether the meeting may be offered views: the owner's brief, and what the people in it have asked for. */
  private viewsWanted(): boolean {
    // What the session added may be let go when there is much of it, so this is kept.
    if (viewsOffByBrief(this.additions.text())) this.records.views = false
    return this.records.views && !viewsOffByBrief(this.deps.brief())
  }

  /** What the session's views use of this one (src/pipeline/listen.ts). */
  private listenHost(): ListenHost {
    // Not a place in the transcript: a line nobody heard is taken out of it again.
    const told = new WeakSet<Line>()
    return {
      clock: () => this.clock(),
      quietMs: () => this.quietMs(),
      free: () => this.idle() && !this.hand?.up,
      closed: () => {
        const presenting = this.presenter !== null && !['ready', 'stopped', 'ended', 'disposed'].includes(this.presenter.current)
        if (this.ended || this.leaving) return `${identity.name} is no longer in this meeting`
        if (this.viewsWanted()) {
          if (this.records.mode === 'quiet') return `the meeting asked ${identity.name} to stay quiet`
          if (presenting) return `${identity.name} is presenting`
          if (this.deaf) return `${identity.name} can't hear the meeting right now`
          return this.hand?.up ? `${identity.name}'s hand is up already` : null
        }
        return this.records.views ? 'the brief says to offer no views in this meeting' : `${identity.name} is to speak only when asked in this meeting`
      },
      tell: (n, maxChars, view) => {
        const { lines } = this.transcript
        // Not the script of its slides, which the session has. The latest of it, when there is more than fits.
        const said = lines.filter(l => !l.kind && !told.has(l)).map(l => `${l.speaker}: ${l.text}`)
        while (said.length > 1 && said.join('\n').length > maxChars) said.shift()
        const text = said.join('\n').slice(-maxChars).toWellFormed()
        if (!text || !(this.deps.bridge.talk?.(this.opts.meetingKey, n, text, view) ?? false)) return false
        for (const line of lines) told.add(line)
        return true
      },
      skip: () => {
        for (const line of this.transcript.lines) told.add(line)
      },
      fits: async (view, since, signal) => (await this.deps.brain.viewFits?.({ about: view.about, view: view.spoken, since: since.slice(-TALKED_ON_LINES), signal }).catch(() => null)) ?? null,
      raise: view => {
        this.keepView(view)
        this.hand!.offer(view)
      },
      say: (view, heard, sounded) => void this.take(this.viewOf(view, heard, { invited: false, sounded })),
    }
  }

  /** What the raised hand uses of this session (src/pipeline/hand.ts). */
  private handHost(): HandHost {
    const stays = () => this.unoccupied()
    const given = () => ({ brief: this.deps.brief(), additions: this.additions.text(), humour: this.humour(), ...(this.presenter ? { slides: this.presenter.forBrain() } : {}) })
    return {
      clock: () => this.clock(),
      stays,
      free: () => this.idle(),
      quietMs: () => this.quietMs(),
      offer: async (question, signal) => {
        const topic = await this.deps.brain.offer?.({ transcript: this.window(), question, ...given(), signal }).catch(() => null)
        return typeof topic === 'string' ? topicOf(withoutExpressions(topic), question) : null
      },
      answered: async ({ question, view }, since, signal) => {
        if (view) return (await this.deps.brain.viewFits?.({ about: view.about, view: view.spoken, since: since.slice(-TALKED_ON_LINES), signal }).catch(() => null)) === false
        return (await this.deps.brain.handAnswered?.({ question, since: since.slice(-TALKED_ON_LINES), signal }).catch(() => false)) ?? false
      },
      raised: ({ topic, view }) => {
        console.log(view ? `[hand] ${identity.owner}'s session has a view to offer: ${identity.name}'s hand is up` : `[hand] nobody answered a question ${identity.name} has the answer to: its hand is up`)
        this.showDoing()
        void this.postTyped(handPost(topic))
      },
      lowered: (how, { view }) => {
        console.log(`[hand] its hand is down: ${how}`)
        // Told to go ahead, what comes of it is known once it has been said (answerHand).
        if (view && how !== 'taken') this.listener?.lowered(view, how === 'ignored' || how === 'declined' ? 'not_wanted' : 'passed')
        this.showDoing()
      },
    }
  }

  /** Whether Alex is in the meeting with nothing to answer. Not while it presents, questions about the slides included. */
  private unoccupied(): boolean {
    const presenting = this.presenter !== null && !['ready', 'stopped', 'ended', 'disposed'].includes(this.presenter.current)
    return !this.ended && !this.leaving && !this.deaf && this.attached() && this.turn === null && this.records.mode !== 'quiet' && !presenting
  }

  /** Unoccupied, with all it has said played, the consent line included, and no reply to wait for. */
  private idle(): boolean {
    return (
      this.unoccupied() &&
      this.greeting === null &&
      (this.consent === 'sent' || this.consent === 'heard') &&
      !this.watching &&
      !this.playback.paused &&
      this.playback.playsUntil <= this.clock() &&
      Date.now() >= this.awaitingUntil
    )
  }

  /** How long nobody has been talking (ms), as speech recognition hears it. */
  private quietMs(): number {
    return this.roomTurnOpen ? 0 : Math.max(0, Date.now() - this.roomQuietSince)
  }

  /** What the presenter uses of this session (src/slides/presenter.ts). */
  private presenterHost(): PresenterHost {
    return {
      // As an answer does, the slides' speech waits for the consent line, which is said in full: a command said during
      // a repeat of it would stop it otherwise. What the command changes (the bookmark, a hold) changes at once.
      runTurn: async work => {
        while (this.greeting) await this.greeting
        if (this.ended || this.leaving) return
        return this.runTurn(work)
      },
      // Quiet, it says nothing of its own. Presenting is only started, or carried on, because someone asked for it, so it
      // talks again.
      say: (text, signal, tag) => {
        if (this.records.mode === 'quiet') {
          if (!this.presenter?.goingOn) return Promise.resolve(true)
          this.setMode('aloud', 'presenting')
        }
        return this.say(text, signal, tag)
      },
      quiet: () => this.records.mode === 'quiet',
      interrupt: () => this.interrupt(),
      playing: () => this.playback.paused || this.playback.playsUntil > this.clock(),
      quietMs: () => this.quietMs(),
      attached: () => this.attached(),
      busy: () => this.turn !== null,
      lineLeftMs: () => this.playback.lineLeft(),
      // As interrupt, but the turn goes on: it says why the slides stopped. The consent line is still heard in full.
      clear: () => {
        if (this.ws && Date.now() >= this.consentPlaysUntil) this.clearPage()
      },
      free: () =>
        !this.ended &&
        !this.leaving &&
        !this.deaf &&
        this.attached() &&
        this.greeting === null &&
        (this.consent === 'sent' || this.consent === 'heard') &&
        this.turn === null &&
        !this.watching,
      openWindow: (ms, offer) => {
        this.awaitingUntil = Date.now() + ms
        this.windowKind = 'reply'
        this.slidesWindow = true
        // The wait after an answer starts again after "Thanks.", in the same talk; Alex's own question starts afresh.
        if (offer !== 'follow_up') this.offerAside = null
        this.offerWindow = offer ?? null
        if (offer) this.showDoing()
      },
      lastSaid: () => this.lastSaid,
      // Only the slides' own window: one a call ("Alex?") or an answer opened since stays.
      closeWindow: () => {
        if (this.slidesWindow) this.awaitingUntil = 0
      },
      windowOpen: () => Date.now() < this.awaitingUntil,
      // As the assistant's line, so a talk to a silent room still gets no minutes. Never throws: a full or failing disk
      // must not stop the slides half way (or the service), so the error's code alone is logged, as amend does.
      marker: (text, page) => {
        try {
          this.transcript.add(SLIDES_LABEL, text, 'agent', { kind: 'marker', ...(page === undefined ? {} : { slide: page }) })
        } catch (err) {
          console.error(`[transcript] could not add a slides line to the transcript file: ${(err as NodeJS.ErrnoException).code ?? 'error'}`)
        }
      },
    }
  }

  /** The owner's own move: whatever Alex is saying stops, as on "never mind", but the consent line is said in full. */
  private interrupt(): void {
    if (this.greeting) return
    if (this.ws && Date.now() >= this.consentPlaysUntil) this.clearPage()
    this.turn?.abort()
  }

  /**
   * What the speaker probe is told of a turn: when it started and ended, when the audio of its first and last word came
   * in (from Flux's word times, or the turn's audio window, which Flux always sends), how many words it has, and the test
   * code word it starts with. Never its words. Nothing once Alex is leaving.
   */
  private measure(turn: TurnInfo, text: string): void {
    const probe = this.deps.speakerProbe
    if (!probe || this.leaving) return
    const rx = this.clock()
    if (turn.event === 'StartOfTurn') return probe.turnStarted(rx)
    if (turn.event === 'Update') {
      const sent = this.flux.streamSeconds?.()
      const heard = Number(turn.audio_window_end)
      if (sent !== undefined && Number.isFinite(heard)) probe.fluxLag((sent - heard) * 1000)
      return
    }
    if (turn.event !== 'EndOfTurn' || !text) return
    probe.turnEnded({
      rx,
      ...this.wordsArrived(turn),
      words: text.split(/\s+/).length,
      codeword: probeCodeword(text),
    })
  }

  /**
   * Tells the speaker probe and speaker names until when Alex's voice will play, as it goes out or plays on after a pause. Not while the
   * page is paused: what goes out then is held, and plays only if the page resumes (resumePage tells the probe then).
   */
  private alexPlays(): void {
    if (this.leaving || this.playback.paused) return
    this.deps.speakerProbe?.agentAudio(this.clock(), this.playback.playsUntil)
    this.deps.speakerNames?.agentAudio(this.clock(), this.playback.playsUntil)
  }

  /** Tells the speaker probe and speaker names that Alex's voice stopped: the page was paused or cleared. */
  private alexStopped(): void {
    if (this.leaving) return
    this.deps.speakerProbe?.agentStopped(this.clock())
    this.deps.speakerNames?.agentStopped(this.clock())
  }

  /**
   * Whether a page is attached to play Alex's voice, and to be paused or told to clear: not while it is away, nor once
   * its socket has started to close.
   */
  private attached(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
  }

  /**
   * Whether the meeting can still hear Alex, so that talking over it pauses it: it is still sending a line, the page is
   * paused, or the page has more than the last TAIL_MS of a line left to play. Never the consent line or the goodbye,
   * which are heard in full, and never once the page has gone (a pause it never gets would leave the model of what it
   * played out of step with it).
   */
  private audible(): boolean {
    if (!this.attached() || this.leaving || this.ended || this.greeting) return false
    // The end of a consent line the page had all of when it came back from a drop: the drop stopped the greeting early.
    if (Date.now() < this.consentPlaysUntil) return false
    // An answer whose first audio has not come yet is not heard: there is nothing to pause or stop (see turnStarted).
    const unsaid = this.silent() || (this.answeringNow() && this.question!.rest === true)
    return (this.speaking && !unsaid) || this.playback.paused || this.playback.playsUntil - this.clock() > TAIL_MS
  }

  /** Whether Alex is answering, and the meeting has heard nothing of it yet. */
  private silent(): boolean {
    return this.answeringNow() && !this.question!.sound
  }

  /**
   * Alex waits to speak until freeVoice: someone is talking, and no answer starts over them. The answer is still made
   * meanwhile, so it starts at once when they finish.
   */
  private holdVoice(): NonNullable<MeetingSession['voiceHeld']> {
    if (!this.voiceHeld) {
      let release!: () => void
      const free = new Promise<void>(resolve => (release = resolve))
      this.voiceHeld = { free, release, timer: null }
    }
    return this.voiceHeld
  }

  /** Whoever was talking has finished (or it was only a noise): an answer that waited starts. */
  private freeVoice(): void {
    const held = this.voiceHeld
    if (!held) return
    this.voiceHeld = null
    if (held.timer) clearTimeout(held.timer)
    held.release()
  }

  /** Resolves once Alex may speak, or the line is stopped. */
  private voiceFree(signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        signal.removeEventListener('abort', done)
        resolve()
      }
      signal.addEventListener('abort', done, { once: true })
      void this.voiceHeld?.free.then(done)
    })
  }

  /**
   * Someone started talking. Over Alex, the page pauses at once, and their turn is watched until it ends: two words
   * that count stop Alex at once. Fewer leave it paused, to see what comes next. Before any of an answer has been heard,
   * Alex waits for them to finish instead, or for PAUSE_MAX_MS when no words come: then the turn is watched, as if it
   * had started over the answer.
   */
  private turnStarted(text: string): void {
    const question = this.unheard()
    const now = this.clock()
    this.talk = { from: now, question, soon: question !== null && now - question.at <= FOLLOW_ON_MS, cut: false }
    if (!this.watching && !this.audible()) {
      // Answered in the chat, it talks over nobody, so nothing they say stops it. Should it have to be said after all, that
      // waits for them.
      if (this.posting || (this.question?.posted && this.answeringNow())) {
        const held = this.holdVoice()
        if (wordsThatCount(text, true) === 0) held.timer ??= setTimeout(() => this.freeVoice(), this.deps.pauseMaxMs ?? PAUSE_MAX_MS).unref()
        return
      }
      // Nor does the answer of the owner's session start over them, though the meeting has heard "let me check".
      if (!this.silent() && !this.withSession()) return
      const held = this.holdVoice()
      if (wordsThatCount(text, true) > 0) return
      held.timer ??= setTimeout(() => {
        this.watching = true
        this.freeVoice()
      }, this.deps.pauseMaxMs ?? PAUSE_MAX_MS).unref()
      return
    }
    this.watching = true
    if (wordsThatCount(text, true) >= STOP_WORDS_PARTIAL) return this.talkedOver()
    this.pausePage()
  }

  /** A watched turn goes on: two words that count stop Alex, even after the page has resumed. */
  private turnGoesOn(text: string): void {
    const timer = this.voiceHeld?.timer
    if (timer && wordsThatCount(text, true) > 0) {
      clearTimeout(timer)
      this.voiceHeld!.timer = null
    }
    if (this.watching && wordsThatCount(text, true) >= STOP_WORDS_PARTIAL) this.talkedOver()
  }

  /**
   * A watched turn ended. One word that counts stops Alex. With none (a cough, a laugh, "mm-hm", "yeah, sure") the page
   * resumes where it paused. The line is then heard as any other (onUtterance): this only decides about Alex's voice.
   */
  private turnEnded(text: string): void {
    if (!this.watching) return
    if (wordsThatCount(text) >= STOP_WORDS_FINAL) return this.talkedOver()
    this.endWatch()
  }

  /**
   * Someone took the floor: Alex stops as it always has (the page clears, the turn stops). Paused, the lines keep the
   * words the page had played when it paused. Nothing to stop once Alex has finished (the watch outlasted the
   * answer). An open reply window stays open: the speech may well be the reply to the question Alex just asked.
   */
  private talkedOver(): void {
    this.watching = false
    if (!this.audible() && !this.turn) return this.dropPause()
    // Over "let me check" or "One moment.", or while Alex checks: the line stops, and the question stays with the owner's
    // session or with Claude, as it does for talk between the two lines. Its answer waits for them to finish.
    if (this.withSession() || (this.silent() && this.question!.slow)) {
      // Not while the voice of an answer is still being made: the page has none of it, and the line goes on.
      if (!(this.speaking && this.question!.rest)) this.clearPage()
      this.checking?.abort()
      this.holdVoice()
      return
    }
    if (this.talk?.question && this.talk.question === this.question) this.talk.cut = true
    const { question } = this
    if (this.talk && question?.view && !question.view.invited && question.verdict.outcome !== 'cut_off') this.talk.cutView = true
    // The slides hold at the sentence the meeting stopped hearing, before the turn stops; the line that did it says so.
    if (this.presenter?.current === 'narrating') this.heldDeck = true
    this.presenter?.hold('talk')
    this.bargeIn()
  }

  /** Pauses the page, and the model of what it plays, until resumePage or a clear: at most PAUSE_MAX_MS. */
  private pausePage(): void {
    if (this.pauseTimer) return
    this.control({ type: 'pause' })
    this.stopSentAt = this.clock()
    this.playback.pause()
    this.alexStopped()
    this.pauseTimer = setTimeout(() => this.resumePage(), this.deps.pauseMaxMs ?? PAUSE_MAX_MS)
    this.pauseTimer.unref()
  }

  /** The page plays what it held, from where it paused. Nothing when it is not paused. The watch goes on. */
  private resumePage(): void {
    if (!this.pauseTimer) return
    this.dropPause()
    this.control({ type: 'resume' })
    this.playback.resume()
    this.alexPlays()
  }

  /** Stops watching the turn, and resumes the page if it is paused. */
  private endWatch(): void {
    this.watching = false
    this.resumePage()
  }

  /** Forgets the pause timer, for a page that is cleared or gone: a clear ends the page's pause too. */
  private dropPause(): void {
    if (this.pauseTimer) clearTimeout(this.pauseTimer)
    this.pauseTimer = null
  }

  private bargeIn(): void {
    // The page first, so the line stops where the page was, not where its audio had got to.
    this.clearPage()
    this.turn?.abort()
  }

  /**
   * Tells the page to stop playing what it still has of Alex's voice, and what it held if paused (a clear ends a pause).
   * The lines it had not played to the end keep, in the transcript, only the words the meeting heard. (When Alex
   * leaves, stopRecording clears the page itself: the transcript is gone by then.) Not while the page is away: it is
   * told once it is back (see cancel).
   */
  private clearPage(): void {
    this.dropPause()
    this.detailsWait?.abort()
    this.control({ type: 'clear' })
    this.stopSentAt = this.clock()
    this.playback.stop()
    this.alexStopped()
  }

  /** Whether people have talked on while the owner's session works on the question: more than "okay, thanks". */
  private talkedOn(question: OpenQuestion): boolean {
    let words = 0
    for (const { text } of question.since ?? []) words += wordsThatCount(text)
    return words >= TALKED_ON_WORDS
  }

  /**
   * Where the owner's session's answer goes, once nobody is talking: aloud, as long as the meeting has waited for it. If
   * people have talked on meanwhile, Claude reads what they said (Brain.stillWanted): someone may have answered it (nowhere), or the
   * meeting may be on to something else (chat). Looked at once more when they say something while Claude reads.
   */
  private async whereTo(question: OpenQuestion, asked: string, answer: SessionAnswer, signal: AbortSignal): Promise<Wanted> {
    for (let seen = 0, looks = 0; looks < 2; looks++) {
      while (this.voiceHeld && !signal.aborted) await this.voiceFree(signal)
      const since = question.since ?? []
      if (signal.aborted || since.length === seen || !this.talkedOn(question)) return 'aloud'
      seen = since.length
      const askedBy = [...new Set(question.askers.flatMap(span => (span && this.deps.speakerNames?.nameAt(span)) || []))].join(' and ')
      const wanted = await this.deps.brain.stillWanted?.({
        question: asked,
        ...(askedBy ? { askedBy } : {}),
        answer: [answer.spoken, answer.detail].filter(Boolean).join('\n'),
        since: since.slice(-TALKED_ON_LINES).map(l => this.attributed([l]) ?? l.text),
        signal,
      })
      question.timer.mark('looked')
      if (wanted && wanted !== 'aloud') return wanted
    }
    return 'aloud'
  }

  /** Whether the owner's session's answer, about to be said, may have to go elsewhere after all (whereTo). */
  private movedOn(question: OpenQuestion): boolean {
    return this.records.mode === 'chat' || this.talkedOn(question)
  }

  /** What the promise gives, or null once the turn has stopped. */
  private unlessStopped<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
    return new Promise((resolve, reject) => {
      const stopped = () => resolve(null)
      if (signal.aborted) stopped()
      signal.addEventListener('abort', stopped, { once: true })
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stopped))
    })
  }

  /** Waits until the promise settles, or ms have passed, whichever is first. */
  private async settledWithin(promise: Promise<unknown>, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    await Promise.race([promise, new Promise<void>(resolve => (timer = setTimeout(resolve, ms)))])
    clearTimeout(timer)
  }

  /**
   * Waits for the owner's session to answer. Every progressAfterMs until then, Alex says that it is
   * still checking: once whoever is talking has finished, and not when people have talked on meanwhile, since nobody sits
   * waiting then. Once the turn has stopped (Alex was told never mind, asked
   * something else, or asked to leave) it says nothing more, and the bridge, which has the turn's signal,
   * resolves at once with no answer.
   */
  private async waitForAnswer(asking: Promise<SessionAnswer | null>, question: OpenQuestion, signal: AbortSignal): Promise<SessionAnswer | null> {
    let answered = false
    const settled = asking.then(() => (answered = true), () => (answered = true))
    const every = this.deps.progressAfterMs ?? PROGRESS_AFTER_MS
    while (!answered && !signal.aborted) {
      // From the end of the line before, so two of them never come close together.
      await this.unlessStopped(this.settledWithin(settled, every), signal)
      while (this.voiceHeld && !signal.aborted && !answered) await Promise.race([settled, this.voiceFree(signal)])
      if (answered || signal.aborted || this.talkedOn(question) || this.records.mode !== 'aloud') continue
      await this.sayChecking(this.inTurn(PROGRESS_LINES), signal, 'progress')
    }
    return asking
  }

  /**
   * This session records and answers nothing more: its reply stops, on the page too, and its transcript,
   * questions and the meeting's additions to the brief go (they can hold answers given in the meeting).
   */
  private stopRecording(): void {
    const first = !this.leaving
    this.leaving = true
    // The slides are blanked and their link revoked at once, before the goodbye: no DELETE, the share goes with the bot.
    this.presenter?.dispose()
    // No pause or resume goes to the page after this: the clear below ends a pause, and the goodbye is never paused.
    this.watching = false
    this.dropPause()
    this.hand?.lower('off')
    this.listener?.stop()
    this.forgetQuestion()
    // Nor is a turn ended for a page that is away: nothing more is transcribed.
    if (this.holdTimer) clearTimeout(this.holdTimer)
    this.holdTimer = null
    // Nothing of the transcript is corrected as the turn stops: it goes.
    this.playback.reset()
    this.turn?.abort()
    // The page may still hold audio that has gone out: about a second of a kept line such as the consent
    // line, or the rest of an answer ElevenLabs sent faster than it plays. It is cleared, so nothing more
    // of it is heard, and the goodbye (see leave) plays from when it arrives instead of queueing behind it.
    if (first) this.control({ type: 'clear' })
    // Nothing more of the meeting goes to speech recognition: not even the audio kept while its stream was down,
    // which a reconnect already on its way would send.
    this.flux.close()
    this.questions = []
    this.typedPromises = []
    this.promisedLast = null
    this.typed = []
    this.stopTyping()
    this.transcript.delete()
    this.additions.clear()
    this.verdicts.clear()
    // And what the speaker probe measured: Recall's connection closes, and no file is ever written for the meeting.
    this.deps.speakerProbe?.discard()
    // Nor the names of who was in it.
    this.unsettled.clear()
    this.deps.speakerNames?.discard()
  }

  /**
   * Someone asked Alex to leave, or removed it from the meeting. Everything the meeting has on record
   * goes: the transcript and minutes of every session of it, even one that has already ended. None of
   * them records anything more or writes minutes, including a session for it that starts later.
   */
  private forget(how: Left = 'asked'): void {
    this.records.left ??= how
    for (const session of this.records.sessions) session.stopRecording()
    this.stopRecording()
    // With the copy a correction of the transcript leaves if it fails (see Transcript.amend).
    for (const file of this.records.files) {
      fs.rmSync(file, { force: true })
      fs.rmSync(`${file}.next`, { force: true })
    }
  }

  private async leave(): Promise<void> {
    // At once, before the goodbye: if the meeting ends before the bot has left, nothing is kept. This also
    // stops whatever Alex was saying and clears what the page still had to play (see stopRecording), so the
    // goodbye starts playing as soon as it arrives.
    this.forget()
    // Asked while the page was away (among the last words heard before it dropped): nobody can hear a goodbye, and no
    // page is let back in once Alex is leaving, so the bot just leaves.
    if (this.ws) {
      await this.runTurn(signal => this.say(LEAVE_LINE, signal))
      // The goodbye has gone out to the page, but has not all played yet: a kept line goes out about a second
      // ahead of what has played, a streamed one as fast as ElevenLabs makes it. The page plays it from when
      // its first piece arrived, nothing queued ahead of it, so wait for the rest of it, and a little more,
      // but no longer: until the bot drops, the meeting is in a call with a bot that has said it is leaving.
      const playing = Math.max(0, this.playback.playsUntil - this.clock())
      await new Promise(r => setTimeout(r, this.deps.leaveDelayMs ?? playing + LEAVE_MARGIN_MS))
    }
    if (this.opts.botId) {
      await this.recall.leaveCall(this.opts.botId).catch(err => console.error('[leave]', err.message))
    }
    this.end() // which asks Recall to delete the media
  }

  /**
   * The meeting has lasted as long as MAX_MEETING_MINUTES allows, a cap on what one meeting can cost (the
   * server counts it from when the bot's page first connected). The bot posts one line in the chat saying so,
   * then leaves the call as at any normal end, so the meeting gets its minutes. Nothing is posted once
   * someone has asked it to leave or removed it, nor once the session is over.
   */
  async reachedTimeLimit(minutes: number): Promise<void> {
    if (this.ended || this.leaving || !this.opts.botId) return
    console.log(`[leave] bot ${this.opts.botId} reached the ${minutes}-minute limit for one meeting (MAX_MEETING_MINUTES)`)
    // The slides went at the limit (the server blanked them): the narration goes now too, the line it is saying cut,
    // rather than talking on over the ended frame while the chat line is on its way. An answer under way is left to end.
    if (this.presenter) {
      if (this.presenter.current === 'narrating') this.interrupt()
      this.presenter.dispose()
    }
    // The bot leaves even if Recall is slow to post the line: the limit is there to stop the cost.
    const posted = this.postChat(timeLimitLine(minutes)).catch(err => console.error('[chat]', (err as Error).message))
    await within(posted.then(() => {}), TIME_LIMIT_CHAT_WAIT_MS)
    // Asked to leave while the line was on its way: the leave is in charge, and keeps nothing.
    if (this.ended || this.leaving) return
    this.endReason = 'it reached the time limit for one meeting'
    this.end()
  }

  /**
   * The session is over: the meeting ended, the bot was removed or left, the page went (and did not come back in time),
   * the time limit, or the service stopping.
   */
  end(): void {
    if (this.ended) return
    this.ended = true
    // The slides go with the bot: blanked and revoked, with no call to Recall.
    this.presenter?.dispose()
    // why_not_answered is for a live meeting only.
    this.verdicts.clear()
    this.hand?.lower('off')
    this.listener?.stop()
    this.joke?.abort()
    this.stopWaiting()
    // Nothing more goes to the page, a resume included.
    if (this.goAheadTimer) clearTimeout(this.goAheadTimer)
    this.goAheadTimer = null
    this.watching = false
    this.dropPause()
    this.stopTyping()
    // The page has gone, or goes now: what it had not played of Alex's voice was not heard (a paused page, nothing
    // after the pause; a page that went and did not come back, nothing after it was last heard). Before the turn stops,
    // so the line stops where the page was.
    this.playback.stop(this.droppedAt || undefined)
    this.turn?.abort()
    this.flux.close()
    const botId = this.opts.botId
    if (botId) {
      // Alex can't hear once its page has gone, so it never stays in the call. When the meeting is
      // over or Alex was removed, the bot has left already and Recall just says so; when Recall has said so
      // already, it is not asked.
      if (!this.leaving && !this.botEnding) {
        this.recall
          .leaveCall(botId)
          .then(() => console.log(`[leave] bot ${botId} left the call: ${this.endReason}`))
          .catch(err => console.log(`[leave] bot ${botId} not asked to leave (it has probably left already): ${err.message}`))
      }
      // No recording of the meeting is kept: whatever Recall stored for this bot goes, however the session ended.
      deleteMediaOnce(botId, id => this.recall.deleteMedia(id))
    }
    this.finish().catch(err => console.error('[meeting_ended]', err))
    // So the page doesn't try to come back.
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.close(PAGE_CLOSE.over, 'over')
    this.resolveOver()
  }

  /** meeting_ended as things stand, before any minutes. */
  private endedEvent(): MeetingEnded {
    const meeting = this.opts.meetingKey
    if (this.leaving) {
      const no_minutes = LEFT_NOTES[this.records.left ?? 'asked'] + (this.records.reported ? LEFT_EARLIER_NOTE : '')
      return { type: 'meeting_ended', meeting, transcript_file: '', questions: [], minutes_file: '', no_minutes }
    }
    const items = config.actionItems !== 'off' ? { action_items: true } : {}
    // How far the slides got, so the owner can join again --from there: only in a meeting with slides.
    const presentation = this.presenter ? { presentation: this.presenter.summary() } : {}
    return { type: 'meeting_ended', meeting, transcript_file: this.transcript.file, questions: [...this.questions, ...this.typed], minutes_file: '', ...items, ...presentation }
  }

  /**
   * How the bot left the call, as Recall tells it (never rejects). A removal by the host is the
   * leave path; anything Recall cannot confirm means no minutes, but the transcript is kept.
   */
  private howEnded(): Promise<recall.BotEnding> {
    const botId = this.opts.botId
    if (!botId) return Promise.resolve({ kind: 'unknown', why: 'no Recall bot is known for this meeting' })
    if (this.botEnding) return Promise.resolve(this.botEnding)
    return this.recall
      .howBotEnded(botId)
      .catch((err: Error): recall.BotEnding => ({ kind: 'unknown', why: `Recall could not be read: ${err.message}` }))
  }

  /**
   * Writes the minutes if the meeting should have them, then tells the owner's session the meeting has
   * ended. One event with everything, so the meeting-assistant (which finishes on it) gets the minutes
   * too; it waits for them at most MINUTES_TIMEOUT_MS. Never throws: a failure is reported in the event.
   */
  private async finish(): Promise<void> {
    let sent = false
    // How the transcript is kept, for the speaker probe's file: as at any normal end, though how the meeting ended was
    // not confirmed, or as the service stopped.
    let kept: Ending = 'ended'
    const send = (ended: MeetingEnded): void => {
      if (sent) return
      sent = true
      finishing.delete(this)
      this.records.sessions.delete(this)
      if (ended.transcript_file || ended.minutes_file) this.records.reported = true
      // The additions are for the meeting while it lasts: they go with its last session, rather than
      // staying in memory with the records of finished meetings.
      if (!this.records.sessions.size) this.records.additions.clear()
      this.deps.bridge.notify(ended)
      this.keepMeasurements(kept)
    }
    finishing.set(this, () => {
      const ended = this.endedEvent()
      if (!ended.no_minutes) ended.minutes_error = STOPPED_NOTE
      kept = 'stopped'
      send(ended)
    })

    // Recall is asked how the bot left (removed, or the meeting ended) while the last words, a leave
    // request perhaps among them, are still on their way: both are waited for before any minutes.
    const ending = this.leaving ? null : this.howEnded()
    await within(this.sttClosed, this.deps.sttFlushMs ?? STT_FLUSH_MS)
    const how = ending && !this.leaving ? await ending : null
    let unconfirmed = ''
    if (how?.kind === 'removed' && !this.leaving) {
      // Removing Alex from the meeting counts as "Alex, please leave": nothing of it is kept.
      console.log(`[leave] bot ${this.opts.botId} was removed from the meeting (${how.sub_code}): its transcript and minutes are deleted`)
      this.forget('removed')
    } else if (how?.kind === 'unknown') {
      unconfirmed = how.why
      kept = 'unconfirmed'
    } else if (how?.kind === 'ended') {
      console.log(`[meeting] bot ${this.opts.botId} left the call: ${how.sub_code}`)
    }
    // The last lines get their names now, for the minutes.
    for (const settle of [...this.unsettled]) settle()
    const ended = this.endedEvent()
    if (!ended.no_minutes && !this.transcript.participantsSpoke()) ended.no_minutes = 'Nobody said anything, so there are no minutes.'
    if (!ended.no_minutes && unconfirmed) ended.no_minutes = unconfirmedNote(unconfirmed)
    if (ended.no_minutes) return send(ended)
    try {
      const file = await (this.deps.writeMinutes ?? writeMinutes)({
        transcript: this.transcript.text(),
        transcriptFile: this.transcript.file,
        ...(this.transcript.lines.some(l => l.role === 'participant' && l.speaker !== PARTICIPANT_LABEL && l.speaker !== `${PARTICIPANT_LABEL} ${IN_CHAT}`) ? { named: true } : {}),
        brief: this.deps.brief(),
        questions: [...this.questions, ...this.typed],
        ...(this.transcript.lines.some(l => l.speaker.endsWith(IN_CHAT)) ? { chat: true } : {}),
        ...(config.actionItems !== 'off' ? { actionItems: true } : {}),
        platform: this.opts.platform,
        startedAt: this.startedAt,
        endedAt: new Date(),
        // The minutes mention a presentation in one sentence, and never take the script for decisions.
        ...(this.presenter?.started ? { presented: { title: this.deps.slides?.title ?? '', slides: this.deps.slides?.slides.length ?? 0 } } : {}),
      })
      this.records.files.add(file)
      if (this.leaving) {
        // Someone asked Alex to leave (in another session of this meeting) while they were written.
        fs.rmSync(file, { force: true })
        return send(this.endedEvent())
      }
      ended.minutes_file = file
      // The bot's id, never the file: its name holds the meeting's key, and nothing deletes the log.
      console.log(`[minutes] wrote the minutes for bot ${this.opts.botId}`)
    } catch (err) {
      if (this.leaving) return send(this.endedEvent())
      // The owner's session hears why in full. The log has the error's code only: a file error's message names the
      // file, and so the meeting's key.
      ended.minutes_error = (err as Error).message || String(err)
      console.error(`[minutes] could not write the minutes for bot ${this.opts.botId} (the transcript is kept): ${errorCode(err)}`)
    }
    send(ended)
  }

  /**
   * Writes what the speaker probe measured, for a meeting whose transcript is kept, once its last session has sent
   * meeting_ended: never for one Alex was asked to leave or removed from. After meeting_ended, and in a turn of its own,
   * so working the numbers out never holds up the owner's session hearing the meeting ended, nor the other meetings.
   * The file joins the meeting's records, so a later "please leave" deletes it with the transcript.
   */
  private keepMeasurements(ending: Ending): void {
    const probe = this.deps.speakerProbe
    if (!probe || this.records.sessions.size || this.leaving || this.records.left) return
    setImmediate(() => {
      if (this.leaving || this.records.left) return
      const file = probe.write({ stem: path.basename(this.transcript.file, '.md'), startedAt: this.startedAt, endedAt: new Date(), ending })
      if (file) this.records.files.add(file)
    })
  }
}
