// The voice service. Serves the agent page, carries its audio over /audio, accepts the
// zoom-meeting channel on /bridge, and starts meeting bots through Recall.
//
// Who may do what never depends on forwarding headers, which only some proxies add. Instead there are
// separate listeners:
// - public (PORT on HOST, 127.0.0.1 unless set): the tunnel points here. Only what the meeting bot needs: the
//   agent page and its scripts, /audio for a meeting this process started, and a /health that says only ok. With
//   SPEAKER_NAMES, CHAT_QUESTIONS or SPEAKER_PROBE on, also /recall/: Recall's participant events. While a
//   meeting joined with --share-test is sharing, also its test page and that page's link, with the share's token.
//   While a meeting with slides is sharing them, also the slides page, its script and its link (src/slides/share.ts),
//   with the share's id and token; while none is, they are not found, as any other path.
// - control (a Unix socket in the data folder, CONTROL_SOCKET to put it elsewhere): /api/join for npm run join,
//   /bridge for the zoom-meeting channel, the screen-share test's /api/share-test/ for npm run join --share-test, the
//   slides' /api/slides for npm run slides -- status and control, and the detailed /health. No pages. Only you can
//   open it, and no other user can take its place while the service is down, as one could with a port
//   (src/control-socket.ts).
//
// The service owns getting every bot it sent into a meeting out of the call again: it keeps asking Recall until
// the bot is out, keeps the bots it has not seen out in the data folder in case it crashes, and stops in order
// on SIGTERM and on a crash alike.
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo, ListenOptions } from 'node:net'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import { Brain } from './brain/brain.ts'
import { viewsOffByBrief } from './brain/views.ts'
import { type BriefFor, SERVICE_FEATURES, SessionBridge } from './bridge.ts'
import { type BriefInUse, MAX_BRIEF_CHARS, SHARED_BRIEF_FILE, briefProblem, briefTooLong, readSharedBrief } from './brief.ts'
import { WORDS } from './commands.ts'
import { INSTALL_MODE, OWNER_DIR, ROOT, type ShareViews, type SlidesPlatform, config, publicUrlProblem, recallRegionProblem, retiredSettings } from './config.ts'
import { cachedLines } from './consent.ts'
import { prepareControlSocket } from './control-socket.ts'
import { identity } from './identity.ts'
import { PACK } from './languages.ts'
import { ensureLocalToken, prepareCloneFiles, prepareDataDir, prepareOwnerDir } from './local-token.ts'
import { checkNameAtStartup } from './name-check.ts'
import { hasLocalToken, sameSecret } from './network.ts'
import { loadAgentPage } from './pages.ts'
import { defaultVoiceProblem } from './default-voices.ts'
import { LineCache } from './pipeline/line-cache.ts'
import { MeetingSession, PAGE_CLOSE, PAGE_ERRORS, type SessionOptions, type SessionSlides, endSessions } from './pipeline/session.ts'
import { PROFILE } from './profile.ts'
import * as recall from './recall.ts'
import { type LiveSession, sessionHandlers, slidesHandlers } from './sessions.ts'
import { decksDir, prepareDecksDir, sweepOldDecks } from './slides/deck.ts'
import { type MeetingDeck, SlidesRefused, meetingDeck } from './slides/join.ts'
import { loadSlidesPage } from './slides/page.ts'
import { slidesNote, slidesPlatformProblem } from './slides/platforms.ts'
import { MAX_SCRIPT_CHARS } from './slides/script.ts'
import { SLIDES_LINK_PATH, SLIDES_SCRIPT_PATH, type ShareControl, type ShareTiming, SlideShares, type SlidesPage } from './slides/share.ts'
import { type ShareTestPage, loadShareTestPage, shareTestHeaders } from './sharetest/page.ts'
import {
  LINK_MAX_BYTES, SHARE_TEST_ACTIONS, SHARE_TEST_LINK_PATH, SHARE_TEST_PAGE_PATH, type ShareTestAction, type TestLineOutcome,
} from './sharetest/protocol.ts'
import { type Share, ShareTest, ShareTestOver } from './sharetest/share-test.ts'
import { MAX_RECALL_MESSAGE_BYTES, RecallEvents } from './speakers/connection.ts'
import type { RecallChatMessage } from './speakers/events.ts'
import { SpeakerNames } from './speakers/names.ts'
import { PROBE_OFF, PROBE_ON, SpeakerProbe } from './speakers/probe.ts'
import { RECORD_DIRS, sweepOldRecords } from './transcript.ts'
import { type TeamsNews, TeamsBots, isOwnBot, joinsLink } from './teams/bot.ts'
import { kitFile } from './teams/kit.ts'
import { automaticTunnel, tunnelOutdated } from './tunnel/program.ts'
import { QuickTunnel, endLeftoverTunnel } from './tunnel/quick.ts'

const PUBLIC_DIR = path.join(ROOT, 'public')
// What the meeting bot loads through the tunnel, besides the agent page: its scripts.
const BOT_SCRIPTS = ['agent.js', 'pcm-worklet.js']

// How long a meeting waits for its bot's page before the bot is asked to leave. Recall gives up on a waiting room
// after 10 minutes, so a page that has not connected by then never will.
const PAGE_WAIT_MS = 15 * 60_000
// After a meeting's page drops, its session waits this long for the page to come back (with the secret its 'ready'
// gave it); then the session ends, and its bot is made sure to be out of the call. A minute covers a tunnel or a router
// restarting.
const RECONNECT_MS = 60_000
// How long a join waits for the automatic tunnel's address to answer: one is there within seconds of the service's start.
const TUNNEL_WAIT_MS = 20_000
/** Where the Teams bot's window is on the local listener, and Microsoft's kit, which goes out nowhere else (src/teams/). */
const TEAMS_WINDOW_PATH = '/teams'
const TEAMS_KIT_PATH = '/teams-kit.js'
const TEAMS_PERSONAL = "A link of Teams for personal use (teams.live.com) can't be joined with AgentVoice's own Teams bot: Microsoft lets its guests into the Teams of organisations only. Set TEAMS_BOT to recall for this meeting, and restart the voice service."
const TUNNEL_RESTART = 'The automatic tunnel was turned on after the voice service started: restart the service, then try again.'
// A page not heard from for this long (no audio, no answer to a ping) has dropped, though its socket may still look
// open: a connection that died on the way can stay so for many minutes. Every quarter of it the page is sent
// {type: 'hb'} and a ping; the page, which can't see pings, counts the same silence from its side (public/agent.js).
const PAGE_SILENCE_MS = 4000
// The most /api/join reads of a request: a meeting link, the meeting's own brief, and a presentation script's text, every
// character of which JSON may write as six bytes (\u001f): 352,384 bytes. The local token is checked before any of it
// is read.
const MAX_BODY_BYTES = 16_384 + 6 * (MAX_BRIEF_CHARS + MAX_SCRIPT_CHARS)
// The most one websocket message may hold. The bot page sends 80 ms frames of audio (2,560 bytes) and short controls;
// a join from the channel carries a brief and a presentation script, at most 56,000 characters together
// (MAX_BRIEF_CHARS + MAX_SCRIPT_CHARS), under 400 KB however JSON writes them. ws would otherwise take up to 100 MiB
// from one message, so one link could make the service hold that much at once.
const MAX_AUDIO_MESSAGE_BYTES = 64 * 1024
const MAX_BRIDGE_MESSAGE_BYTES = 1024 * 1024
// How often a meeting's events connection may be let in: Recall tries again 3 s apart, and one that holds the token
// can't take the connection back and forth faster than this.
const RECALL_UPGRADE_GAP_MS = 1000
// Refusals of Recall's events connection are logged as a count, at most this often.
const REFUSALS_LOG_MS = 60_000
// The public port's own limits, since anyone who knows its address can ask it for things, from the same connection to
// the internet as the meetings' voice. The pages and scripts go out to a stranger from one allowance for everyone
// (behind a tunnel every request comes from this computer, so there is nobody to tell apart): PUBLIC_BURST at once, then
// PUBLIC_PER_SECOND, about 0.7 Mbit/s of the largest. What the bot's own browser asks for is outside it: the bot page, a live share's
// page, and their scripts, known by the token or share in the address.
const PUBLIC_PER_SECOND = 5
const PUBLIC_BURST = 60
// Connections at once, the meetings' own included: far more than a tunnel opens for a few meetings.
const PUBLIC_CONNECTIONS = 512
// How long a request may take to arrive, headers and all, and how often that is checked (ms).
const PUBLIC_HEADERS_MS = 10_000
const PUBLIC_REQUEST_MS = 15_000
const PUBLIC_CHECK_MS = 5_000

/** How long a channel that doesn't say waits for join_meeting's answer (ms): those up to 0.5.0. A bot that came later would join unannounced. */
const OLD_JOIN_ANSWER_MS = 30_000

class JoinError extends Error {}

/** A request /api/join can't read, with the status that says why. */
class BodyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** What the owner needs to know so the bot actually gets in. */
function joinTip(): string {
  return `${identity.name} joins as a guest: if the meeting has a waiting room or lobby, someone in the meeting has to admit it.`
}

function send(res: http.ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8', headers: http.OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { ...headers, 'content-type': type, 'cache-control': 'no-store' })
  res.end(body)
}

/**
 * What the public port serves, by path: the bot page as the service was given it (filled in and checked, see
 * src/pages.ts), and its scripts from public/, read once here. So what a running service serves never changes under
 * it: a pull, or an edit to a page of your own, takes effect at the next restart, and a request never reads a file.
 */
function botFiles(agentPage: string): Map<string, { body: string; type: string }> {
  const files = new Map([['/agent', { body: agentPage, type: 'text/html; charset=utf-8' }]])
  for (const file of BOT_SCRIPTS) files.set(`/${file}`, { body: fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8'), type: 'text/javascript' })
  return files
}

function isJson(req: http.IncomingMessage): boolean {
  return (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() === 'application/json'
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    size += (c as Buffer).length
    if (size > MAX_BODY_BYTES) throw new BodyError(413, 'The request is too large.')
    chunks.push(c as Buffer)
  }
  let body: unknown
  try {
    body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
  } catch {
    throw new BodyError(400, 'The request is not valid JSON.')
  }
  return body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
}

/**
 * Node takes the HTTP server's own error listener off a socket before it emits 'upgrade'. Until the socket is
 * handed to ws (which adds its own), an error on it, such as a client resetting the connection, would be an
 * 'error' event nothing listens to, and would take the process down. Returns what takes the listener off again,
 * just before handleUpgrade (as ws's README does for noServer).
 */
function destroyOnError(socket: Duplex): () => void {
  const onError = () => socket.destroy()
  socket.on('error', onError)
  return () => socket.off('error', onError)
}

/**
 * A page's connection has an 'error' listener from its first moment, whatever becomes of its session: an error nothing
 * listens to (a message over MAX_AUDIO_MESSAGE_BYTES, a malformed frame) would take the service down, and every meeting
 * with it. The connection closes after it, which is the page going; the session logs what failed.
 */
function heedErrors(ws: WebSocket): void {
  ws.on('error', () => {})
}

/** Answers a websocket upgrade with a plain HTTP refusal, so the client can say why it was refused. */
function refuse(socket: Duplex, status: number, reason: string): void {
  // The write fails if the client has reset the connection: see destroyOnError.
  socket.on('error', () => socket.destroy())
  socket.once('finish', () => socket.destroy())
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Type: text/plain\r\n` +
      `Content-Length: ${Buffer.byteLength(reason)}\r\n\r\n${reason}`,
  )
}

/**
 * Wraps a request handler so a failure answers 500 instead of leaving the request hanging. The control listener
 * (your user only) says what failed; the public one says only that something did, since anyone can reach it.
 */
function guarded(
  handle: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> | void,
  tell = true,
): http.RequestListener {
  return (req, res) => {
    Promise.resolve()
      .then(() => handle(req, res))
      .catch(err => {
        console.error('[http]', err)
        if (!res.headersSent) send(res, 500, tell ? (err as Error).message : 'internal error')
      })
  }
}

type UpgradeListener = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void

/** An error's name and message, short. Never the request's URL, which can carry a meeting's key and the page token. */
function errorName(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : 'an error that is not an Error'
}

/**
 * Wraps an upgrade listener so nothing it throws takes the process down (Node does not catch what an
 * 'upgrade' listener throws). The connection is closed, and only what failed is logged.
 */
function guardedUpgrade(listener: string, handle: UpgradeListener): UpgradeListener {
  return (req, socket, head) => {
    try {
      handle(req, socket, head)
    } catch (err) {
      console.error(`[${listener}] an upgrade request failed, so its connection was closed (${errorName(err)})`)
      socket.destroy()
    }
  }
}

/** The request's URL, or null if its target can't be read as one (URL.parse never throws). */
function requestUrl(req: http.IncomingMessage): URL | null {
  return URL.parse(req.url ?? '/', 'http://localhost')
}

/** A count in a URL (decimal digits only), or undefined if it is not one. */
function count(value: string | null): number | undefined {
  if (!value || !/^\d{1,15}$/.test(value)) return undefined
  return Number(value)
}

/** Resolves when work settles, or after ms, whichever is first. */
function within(work: Promise<unknown>, ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, Math.max(0, ms))
    void work.finally(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

export interface ServiceConfig {
  /** The public listener (the tunnel points here) and the address it binds to. */
  port: number
  host: string
  /** The control listener's Unix socket (see src/control-socket.ts). */
  controlSocket: string
  /** The owner's own public address (PUBLIC_URL); '' for none: the automatic tunnel's is used then, if it is on. */
  publicUrl: string
  /** What the bot pages' tokens are made from (pageToken): new for each service, unless a test passes one. */
  pageSecret?: string
  /**
   * The bot page served at /agent, filled in and checked (loadAgentPage in src/pages.ts: AGENT_PAGE_FILE's page, or
   * public/agent.html). Without one, public/agent.html with this process's names, read when the service is made.
   */
  agentPage?: string
  /** The secret the join CLI and the channel send on /api/join and /bridge (data/local-token). */
  localToken: string
  dataDir: string
  maxMeetings: number
  maxMeetingMinutes: number
  /** How long a meeting waits for its bot's page before its bot is asked to leave (ms). Tests make it short. */
  pageWaitMs?: number
  /** How long a meeting's session waits for its page to come back after it drops (ms). */
  reconnectMs?: number
  /** How long a page may go unheard before its connection counts as dropped (ms); it is sent a heartbeat every quarter of it. */
  pageSilenceMs?: number
  /** The waits between tries to get a bot out of its call (ms); the last one repeats until it is out. */
  leaveBackoffMs?: readonly number[]
  /** How long stop() waits for Recall: for the bots it is still creating, then for its answers to leave_call (ms). */
  stopWaitMs?: number
  /**
   * SPEAKER_PROBE: a meeting joined with speaker_probe (npm run join --speaker-probe) may then measure who is speaking,
   * and /recall/ takes its participant events. Off unless set.
   */
  speakerProbe?: boolean
  /** Why Recall can't be asked for a bot ('' or undefined when it can): a service with its own Teams bot may run without it. */
  recallProblem?: string
  /** SPEAKER_NAMES: the platforms on which the transcript says who spoke (config.speakerNames unless a test passes one). */
  speakerNames?: readonly string[]
  /** CHAT_QUESTIONS: questions typed in the meeting chat are answered there. Off unless set. */
  chatQuestions?: boolean
  /** RAISE_HAND: the assistant raises its hand for a question nobody answers, and the chat notice says so. Off unless set. */
  raiseHand?: boolean
  /** ACTION_ITEMS: the owner's session may register a meeting's action items, and the chat notice says so. Off unless set. */
  actionItems?: boolean
  /** SHARE_VIEWS: the owner's session may have it offer a view nobody asked for, and the chat notice says so. Off unless set. */
  shareViews?: ShareViews
  /** How long Recall's events connection may stay unheard before it is cut, and how often it is pinged (ms). */
  recallSilenceMs?: number
  recallPingMs?: number
  /** The screen-share test's page (public/share-test.html, read when the service is made, unless a test passes one). */
  shareTestPage?: ShareTestPage
  /** The screen-share test's timings, which tests make short (src/sharetest/share-test.ts). */
  shareTestTiming?: ConstructorParameters<typeof ShareTest>[0]['timing']
  /** The slides page (public/slides.html and slides.js, filled in and checked when the service is made, unless a test passes one). */
  slidesPage?: SlidesPage
  /** The slide shares' timings, which tests make short (src/slides/share.ts). */
  slidesTiming?: Partial<ShareTiming>
  /** The public port's limits, which tests make small: PUBLIC_PER_SECOND, PUBLIC_BURST and PUBLIC_CONNECTIONS. */
  publicLimits?: { perSecond?: number; burst?: number; connections?: number }
  /** SLIDES_PLATFORMS: the platforms a meeting may be joined with slides on (config.slidesPlatforms unless a test passes one). */
  slidesPlatforms?: readonly string[]
}

/** What the server uses of a MeetingSession. */
export interface ServiceSession extends LiveSession {
  end(): void
  reachedTimeLimit(minutes: number): Promise<void>
  /** Someone asked the assistant to leave the meeting, or removed it: no page is let in for it again. */
  readonly leftMeeting?: boolean
  /** Resolves once the session has ended, however it ended. */
  readonly over: Promise<void>
  /** Whether a page coming back with this secret (from its 'ready') is the meeting's own: never once it has ended or is leaving. */
  resumes(secret: string): boolean
  /** The meeting's page came back (or replaces a connection that stopped answering); got: the voice bytes it says it had. */
  attach(ws: WebSocket, from: { got?: number }): void
  /** A message from the meeting chat, for a meeting that answers what is typed there (CHAT_QUESTIONS). */
  chatMessage?(m: RecallChatMessage): void
  /** Teams itself is making a recording or a transcription of the meeting ("recording and transcription"), or ('') no longer is. */
  recordedByTeams?(what: string): void
  /** For the screen-share test: whether the consent line has been said in full. */
  readonly consentDone?: boolean
  /** For the screen-share test: says a fixed line through the normal speech path, and how it went. */
  sayTestLine?(text: string): Promise<TestLineOutcome>
  /** For the screen-share test: leaves as on "please leave". */
  leaveAsAsked?(): void
}

/** A meeting's slides, from the join until its bot is out of the call: in memory only, like its brief. */
interface MeetingSlides {
  deck: MeetingDeck
  /** Its share (the session reaches it only as its SlideSurface). */
  share: ShareControl
  platform: recall.Platform
}

export interface ServiceDeps<S extends ServiceSession> {
  /** Creates a Recall bot (recall.createBot, unless a test passes a fake). */
  createBot(plan: recall.BotPlan, patience?: recall.JoinPatience): Promise<{ id: string }>
  /** Asks a bot to leave its call (recall.leaveCall). A RecallError says Recall's answer; any other error, no answer. */
  leaveCall(botId: string): Promise<void>
  /**
   * Starts the conversation for a page that connected to /audio (a MeetingSession, unless a test passes a fake). It
   * waits reconnectMs for a page that drops to come back.
   */
  startSession(
    ws: WebSocket,
    opts: SessionOptions,
    ctx: { bridge: SessionBridge; brief: () => string; reconnectMs: number; speakerProbe?: SpeakerProbe; speakerNames?: SpeakerNames; slides?: SessionSlides; shareViews?: 'hand' | 'aloud' },
  ): S
  /**
   * Starts and stops a bot's screen share, resolving with Recall's HTTP status (recall.startScreenshare and
   * stopScreenshare, unless a test passes fakes): the screen-share test, and a meeting's slides.
   */
  screenshare?: { start(botId: string, url: string): Promise<number>; stop(botId: string): Promise<number> }
  /** The Teams bot of its own (TEAMS_BOT=own, src/teams/bot.ts), if it is on: Teams meetings are joined with it, and not with Recall's. */
  teams?: Pick<TeamsBots, 'problem' | 'createBot' | 'leaveCall' | 'startShare' | 'stopShare'> & { kitFile: string }
  /** The automatic tunnel (src/tunnel/quick.ts), if it is on: asked for the public address when there is no PUBLIC_URL. */
  tunnel?: Pick<QuickTunnel, 'url' | 'problem' | 'ready'>
}

/**
 * The token in the address of a meeting's bot page, which also opens its audio: the meeting's own, so that nothing the
 * tunnel, Recall or a log saw of one meeting is of any use for another.
 */
export const pageToken = (secret: string, key: string): string => createHmac('sha256', secret).update(key).digest('base64url')

export interface Service<S extends ServiceSession> {
  readonly publicServer: http.Server
  readonly controlServer: http.Server
  readonly bridge: SessionBridge
  readonly sessions: ReadonlySet<S>
  /** The slide shares of the meetings with slides, and the public routes they answer (src/slides/share.ts). */
  readonly slides: SlideShares
  /** The automatic tunnel's address is gone for good: bots that have not loaded their page from it are asked to leave. */
  addressGone(url: string): void
  /** The Teams bot's window, on the local listener: '' until it listens, and without a Teams bot of its own. */
  readonly teamsWindowUrl: string
  /** A Teams bot of its own is out of its call without having been asked to leave: a meeting that still waits for its page is over. */
  teamsBotOver(botId: string, why: string): void
  /** What a Teams bot of its own tells of its meeting: who is there, what is typed in the chat, that Teams records it, or that its share was ended. */
  teamsNews(botId: string, news: TeamsNews): void
  /** Whether any meeting's page is connected now, or may still come back. */
  pageConnected(): boolean
  /**
   * Listens on both listeners, then asks the bots a run that crashed left in their calls to leave (PENDING_BOTS_FILE):
   * also when the public port is taken, before it gives up.
   */
  listen(): Promise<void>
  /**
   * For a shutdown: takes no more joins or pages, and asks every bot not yet out of its call to leave, once each,
   * those Recall is still creating included. A bot Recall can't be reached for stays in PENDING_BOTS_FILE, so the
   * next start asks it again. Ending the meeting sessions is endSessions's work.
   */
  stop(): Promise<void>
  /** Closes the listeners and drops the timers, asking no bot anything (as a crash would, as far as the bots go). */
  close(): Promise<void>
}

/**
 * The bots this service sent into meetings and has not yet seen out of their calls: each one's id, its meeting's
 * key, and when the service would ask it to leave unless something ended the meeting first. Kept in the data
 * folder (0600), so a service that crashed or was killed asks them to leave when it starts again. Nothing of the
 * meetings themselves.
 */
export const PENDING_BOTS_FILE = 'pending-bots.json'

// The waits between tries to get a bot out of its call, while Recall can't be reached or has trouble of its own:
// about two minutes in all, then every five minutes until it is out.
const LEAVE_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000, 300_000]
// How long a shutdown waits for Recall: launchd sends SIGKILL 20 s after SIGTERM, and
// scripts/agent-voice.service gives systemd the same 20 s.
const STOP_WAIT_MS = 10_000
const STOPPING = 'The voice service is stopping: try again once it has started again.'

/** A meeting this process sent a bot into, from the join until its bot is out of the call. */
interface Meeting<S> {
  key: string
  botId: string
  /** The public address its bot was given: the automatic tunnel's may be another by now. */
  publicUrl?: string
  /** None for a bot a run that crashed left behind: no page is let in for it. */
  platform?: recall.Platform
  /**
   * waiting: its bot's page has not connected yet. live: the page is connected. away: it dropped, and may come back to
   * its session within the reconnect window. leaving: the bot is being asked to leave its call, and no page is let in.
   */
  state: 'waiting' | 'live' | 'away' | 'leaving'
  /** Its session, from its page's first connection until the session is over. */
  session?: S
  /** Its page's connection while live. */
  page?: WebSocket
  /** The attempt number (n) the page gave for that connection: one that comes back must give a greater one. */
  attempt?: number
  /** When its page first connected (epoch ms): the time limit counts from then, across reconnects. */
  startedAt?: number
  /** It reached MAX_MEETING_MINUTES: its bot leaves, and no page is let in for it again. */
  timeUp?: boolean
  /** When the service asks its bot to leave unless the meeting ends first (epoch ms): the page wait, then the time limit. */
  deadline: number
  /** The page wait, the reconnect window, or the next try to get the bot out. */
  timer?: NodeJS.Timeout
  /** MAX_MEETING_MINUTES, from when its page first connected, whether or not a page is connected when it runs out. */
  limit?: NodeJS.Timeout
  /**
   * Its own brief, given at the join, which it answers from instead of the shared one: undefined for a meeting that uses
   * the shared one. In memory only (never in a file, nor in PENDING_BOTS_FILE), until its session is over.
   */
  brief?: string
  /** How the assistant may offer a view nobody asked for in it (SHARE_VIEWS); left out when it may not. */
  views?: 'hand' | 'aloud'
  /** Its session is over, or its bot is being asked to leave: get_brief says it has no brief, not even the shared one. */
  over?: boolean
  /** Its participant events from Recall: for its speaker names, the questions typed in its chat, or its speaker probe alone. */
  events?: RecallEvents
  /** Joined with the speaker probe: what it measures (in memory). */
  probe?: SpeakerProbe
  /** On a platform SPEAKER_NAMES lists: who is in it, and when each of them spoke (in memory). */
  names?: SpeakerNames
  /** What Teams itself is making of it, as a Teams bot of its own tells: "recording", "transcription", both, or ''. */
  recorded?: string
  /** Joined with the screen-share test (npm run join --share-test): its shares, and what its camera page did (in memory). */
  shareTest?: ShareTest
  /**
   * Joined with slides to present: its script and deck (only the slides it shows), and its share. In memory only, until
   * its bot is out of the call; the share is closed (blanked, its link revoked) as soon as the meeting starts to end.
   */
  slides?: MeetingSlides
}

export function createServers<S extends ServiceSession>(cfg: ServiceConfig, deps: ServiceDeps<S>): Service<S> {
  const served = botFiles(cfg.agentPage ?? loadAgentPage('', identity).page)
  // The screen-share test's page, read once, like the bot page. One that can't be used only keeps meetings from being
  // joined with the share test: the join says why.
  const shareTestPage = cfg.shareTestPage ?? loadShareTestPage()
  const screenshare = deps.screenshare ?? { start: recall.startScreenshare, stop: recall.stopScreenshare }
  // The slides page, read once, like the bot page. One that can't be used is never served, so no presentation loads.
  const slidesPage = cfg.slidesPage ?? loadSlidesPage(identity)
  const briefFile = path.join(cfg.dataDir, SHARED_BRIEF_FILE)
  // The shared brief, read again at every answer and for the minutes, for the meetings without one of their own. One
  // edited by hand to more than a brief may hold is refused, never cut (its end often says what must not be shared):
  // those meetings answer as with no brief until it is shortened. The log says so once for each length it has, with
  // the count only.
  let refusedSaid = ''
  const sharedBrief = () => {
    const { text, tooLong } = readSharedBrief(briefFile)
    if (tooLong && tooLong !== refusedSaid) {
      console.error(`[brief] the shared brief (${SHARED_BRIEF_FILE}) is refused, so meetings without a brief of their own answer as with none. ${tooLong}`)
    }
    refusedSaid = tooLong
    return text
  }
  const pendingFile = path.join(cfg.dataDir, PENDING_BOTS_FILE)
  const pageSecret = cfg.pageSecret ?? randomBytes(32).toString('hex')
  const backoff = cfg.leaveBackoffMs?.length ? cfg.leaveBackoffMs : LEAVE_BACKOFF_MS
  // Meetings started through /api/join or join_meeting, keyed by the random key in the bot page URL, until their
  // bot is out of the call. Only these keys open a bot session, each with its own token.
  const meetings = new Map<string, Meeting<S>>()
  const sessions = new Set<S>()
  // Bots Recall is still creating: they hold their place under MAX_MEETINGS already, and stop() waits for them.
  const creating = new Set<Promise<unknown>>()
  // Aborted by stop(): a join that waits for Recall to have a bot free asks no more.
  const stopAsking = new AbortController()
  let stopping = false
  let stopped: Promise<void> | null = null
  let closed = false
  // Every meeting's slide share, and the public routes they open while one is live.
  const slides = new SlideShares({ publicUrl: cfg.publicUrl, page: slidesPage, stopping: () => stopping, timing: cfg.slidesTiming })

  /**
   * Meetings that hold a place under MAX_MEETINGS: every one until its bot is out of the call. Waiting for its
   * bot's page, with it connected, while a page may come back for it, and while its bot is being asked to leave.
   */
  const liveMeetings = () => meetings.size

  /** Keeps PENDING_BOTS_FILE in step with the meetings, and removes it once there are none. */
  function save(): void {
    if (closed) return
    try {
      if (!meetings.size) return fs.rmSync(pendingFile, { force: true })
      const bots = [...meetings.values()].map(({ key, botId, deadline }) => ({ key, botId, deadline }))
      const tmp = `${pendingFile}.tmp`
      fs.writeFileSync(tmp, `${JSON.stringify(bots, null, 2)}\n`, { mode: 0o600 })
      fs.chmodSync(tmp, 0o600) // mode applies only when the file is created
      fs.renameSync(tmp, pendingFile)
    } catch (err) {
      console.error(`[leave] could not update ${pendingFile}: ${errorName(err)}`)
    }
  }

  function clearTimers(meeting: Meeting<S>): void {
    clearTimeout(meeting.timer)
    clearTimeout(meeting.limit)
  }

  /**
   * The meeting is over for its brief: its session has ended (the session holds the copy its minutes use), or its bot is
   * being asked to leave. Its own brief is let go (no page is let in then that could need it), and get_brief says it has
   * none. Once its bot is out of the call, the meeting itself goes.
   */
  function dropBrief(meeting: Meeting<S>): void {
    meeting.brief = undefined
    meeting.over = true
  }

  /** Which brief the meeting with this key uses, for get_profile: never the shared one for a meeting that is over. */
  function meetingBrief(key: string): BriefFor {
    const meeting = meetings.get(key)
    // A bot a run that crashed left behind is being asked to leave (recover), so it is over too.
    if (!meeting || meeting.over) return { brief_for: 'unknown_meeting' }
    return meeting.brief === undefined ? { brief_for: 'shared' } : { brief_for: 'this_meeting', text: meeting.brief }
  }

  /**
   * The meeting is ending: its slides are blanked and their link revoked at once, with no call to Recall (the share goes
   * with the bot), and its script and images are let go.
   */
  function dropSlides(meeting: Meeting<S>): void {
    if (!meeting.slides) return
    slides.forget(meeting.slides.share)
    meeting.slides = undefined
  }

  /** The bot is out of its call, or Recall says it can't be asked to leave: its place is free. */
  function gone(meeting: Meeting<S>): void {
    if (closed || meetings.get(meeting.key) !== meeting) return
    clearTimers(meeting)
    meeting.shareTest?.end()
    dropSlides(meeting)
    // Its own brief goes with it.
    meetings.delete(meeting.key)
    save()
  }

  /** Asks Recall once: true once the bot is out of its call (or can't be asked), false if it is worth asking again. */
  async function askToLeave(meeting: Meeting<S>): Promise<boolean> {
    if (cfg.recallProblem && !isOwnBot(meeting.botId)) {
      // Left by an earlier run, before Recall was taken out of the settings: asking would fail for ever.
      console.warn(`[leave] bot ${meeting.botId} is Recall.ai's, which is no longer set up, so it can't be asked to leave: if it is still in its call, remove it by hand`)
      gone(meeting)
      return true
    }
    try {
      await (isOwnBot(meeting.botId) ? deps.teams?.leaveCall(meeting.botId) : deps.leaveCall(meeting.botId))
      console.log(`[leave] bot ${meeting.botId} is leaving its call`)
    } catch (err) {
      if (recall.worthRetrying(err)) return false
      const status = (err as recall.RecallError).status
      if ([400, 404, 409, 410].includes(status)) console.log(`[leave] bot ${meeting.botId} is no longer in its call (Recall answered ${status})`)
      else console.warn(`[leave] Recall refused to ask bot ${meeting.botId} to leave (${errorName(err)}): if it is still in its call, remove it by hand`)
    }
    gone(meeting)
    return true
  }

  /**
   * Gets the bot out of its call: asks Recall now, then again after each wait in the backoff while Recall can't
   * be reached or has trouble of its own, until it is out. Its meeting keeps its place under MAX_MEETINGS until
   * then, and no page is let in for it.
   */
  function leave(meeting: Meeting<S>, why: string): void {
    if (meeting.state === 'leaving') return
    meeting.state = 'leaving'
    clearTimers(meeting)
    dropBrief(meeting)
    // Nor Recall's participant events: their connection closes (1000), and Recall's later tries are refused. What the
    // probe measured stays with the meeting's session, which writes it as it ends. (Every end of a meeting comes here,
    // but the service stopping: stop() cuts them.)
    meeting.events?.stop()
    meeting.names?.stopEvents()
    // Nor the screen-share test: its tokens die, and its page's link closes. The share goes with the bot.
    meeting.shareTest?.end()
    // Nor the slides, the same way.
    dropSlides(meeting)
    console.log(`[leave] bot ${meeting.botId}: ${why}, so it is asked to leave its call`)
    const attempt = async (n: number): Promise<void> => {
      if (await askToLeave(meeting)) return
      // Stopping: stop() asks once more, and PENDING_BOTS_FILE keeps the bot for the next start.
      if (stopping || closed || meetings.get(meeting.key) !== meeting) return
      const wait = backoff[Math.min(n, backoff.length - 1)]
      if (n === 0 || n === backoff.length - 1) {
        console.warn(
          `[leave] could not get bot ${meeting.botId} out of its call (Recall can't be reached, or has trouble): ` +
            `asking again in ${Math.round(wait / 1000)} s${n ? ', and so on until it is out. Remove it from the meeting by hand if you can.' : ''}`,
        )
      }
      meeting.timer = setTimeout(() => void attempt(n + 1), wait)
      meeting.timer.unref()
    }
    void attempt(0)
  }

  /**
   * MAX_MEETING_MINUTES is up: the assistant says so in the chat and leaves, whether its page is connected or away (the
   * line goes through Recall). The bot is asked to leave once the session is done with it, even if it declines, unless
   * it declines because it is leaving already ("Alex, please leave", or a removal): that leave is in charge.
   */
  function timeUp(meeting: Meeting<S>): void {
    meeting.timeUp = true
    // The slides go at once, before the line in the chat: no slide stays up while the bot leaves.
    dropSlides(meeting)
    const why = `it reached the ${cfg.maxMeetingMinutes}-minute limit for one meeting`
    const session = meeting.session
    if (session && (meeting.state === 'live' || meeting.state === 'away')) {
      session
        .reachedTimeLimit(cfg.maxMeetingMinutes)
        .catch(err => console.error('[leave]', errorName(err)))
        // A session that is leaving says its goodbye in full, then leaves the call and ends, and sessionOver (or
        // pageGone, if its page goes first) makes sure the bot is out. Asking now would cut the goodbye.
        .finally(() => {
          if (!session.leftMeeting) leave(meeting, why)
        })
    } else if (meeting.state === 'away') {
      leave(meeting, why)
    }
  }

  /**
   * The meeting's page connection closed. Not the one it has now (a connection the page replaced): nothing. Otherwise
   * the page is away: its session carries on, and the page may come back to it within the window. If it doesn't, the
   * session ends and the bot leaves.
   */
  function pageGone(meeting: Meeting<S>, ws: WebSocket): void {
    if (meeting.page !== ws) return
    meeting.page = undefined
    if (meeting.state !== 'live') return
    meeting.shareTest?.cameraDropped()
    // A camera page that drops right after a share change is suspect: that share stops further ones.
    meeting.slides?.share.cameraDropped()
    meeting.state = 'away'
    const session = meeting.session
    if (!session || stopping) return // stop() asks its bot to leave, and endSessions ends the session
    if (meeting.timeUp) return leave(meeting, 'it reached the time limit for one meeting')
    // "Alex, please leave", or a removal: nothing more of the meeting, so no page for it either.
    if (session.leftMeeting) return leave(meeting, 'it was asked to leave the meeting, or removed from it')
    const windowMs = cfg.reconnectMs ?? RECONNECT_MS
    console.log(`[audio] bot ${meeting.botId}'s page dropped: it has ${Math.round(windowMs / 1000)} s to come back`)
    meeting.timer = setTimeout(() => {
      session.end()
      leave(meeting, 'its page went and did not come back')
    }, windowMs)
    meeting.timer.unref()
  }

  /** The meeting's session is over: its bot leaves (stop() asks every bot when the service is stopping). */
  function sessionOver(meeting: Meeting<S>, session: S): void {
    sessions.delete(session)
    if (meeting.session !== session) return
    meeting.session = undefined
    // Before the check below: while the service stops, the meeting stays until its bot is out, with no brief meanwhile.
    dropBrief(meeting)
    if (stopping) return
    const why = session.leftMeeting
      ? 'it was asked to leave the meeting, or removed from it'
      : meeting.timeUp
        ? 'it reached the time limit for one meeting'
        : 'its meeting session ended'
    leave(meeting, why)
  }

  /**
   * Watches a page's connection: every quarter of pageSilenceMs it sends {type: 'hb'} and a ping, and a page that has
   * sent nothing and answered no ping for pageSilenceMs is cut off, which is the page going (pageGone).
   */
  function watch(ws: WebSocket, botId: string): void {
    const silenceMs = cfg.pageSilenceMs ?? PAGE_SILENCE_MS
    let heard = Date.now()
    const alive = () => void (heard = Date.now())
    ws.on('message', alive)
    ws.on('pong', alive)
    const beat = setInterval(() => {
      if (Date.now() - heard > silenceMs) {
        console.warn(`[audio] bot ${botId}'s page went silent: its connection is dropped`)
        // Its close stops the heartbeat.
        return ws.terminate()
      }
      if (ws.readyState !== WebSocket.OPEN) return
      ws.send(JSON.stringify({ type: 'hb' }))
      ws.ping()
    }, silenceMs / 4)
    beat.unref()
    ws.once('close', () => clearInterval(beat))
  }

  /**
   * Creates a Recall bot that joins the meeting with the agent page as its camera and microphone. brief: the meeting's
   * own brief, which it then answers from instead of the shared one (undefined: the shared one). speakerProbe: true to
   * measure who is speaking in this meeting (a test meeting: only /api/join asks for it, and only with SPEAKER_PROBE on).
   * shareTest: true for the screen-share test (a test meeting: only /api/join asks for it). slides: {script, from} for a
   * meeting with slides to present, on a platform SLIDES_PLATFORMS lists: the script and its deck are checked and read
   * here, before any bot is created. patience: how long whoever asked waits for Recall to have a bot free.
   */
  async function startBot(
    meetingUrl: unknown,
    { brief, speakerProbe, shareTest, slides: given }: { brief?: unknown; speakerProbe?: unknown; shareTest?: unknown; slides?: unknown } = {},
    patience: recall.JoinPatience = {},
  ): Promise<{
    bot_id: string
    platform: recall.Platform
    key: string
    brief: BriefInUse
    speakerProbe: boolean
    shareTest: boolean
    slides?: MeetingDeck
  }> {
    const platform = typeof meetingUrl === 'string' ? recall.meetingPlatform(meetingUrl) : null
    if (typeof meetingUrl !== 'string' || !platform) {
      throw new JoinError('Pass a Zoom, Google Meet or Microsoft Teams meeting link.')
    }
    // Refused rather than joined with the shared brief, which may be another meeting's. null is JSON's way to leave it out.
    const unfit = brief === undefined || brief === null ? '' : briefProblem(brief)
    if (unfit) throw new JoinError(unfit)
    const own = typeof brief === 'string' ? brief : undefined
    // Refused rather than joined without it, or with it on by mistake: only true asks for it.
    if (speakerProbe !== undefined && speakerProbe !== null && typeof speakerProbe !== 'boolean') {
      throw new JoinError('speaker_probe has to be true or false.')
    }
    const probing = speakerProbe === true
    if (probing && !cfg.speakerProbe) throw new JoinError(PROBE_OFF)
    if (shareTest !== undefined && shareTest !== null && typeof shareTest !== 'boolean') {
      throw new JoinError('share_test has to be true or false.')
    }
    const sharing = shareTest === true
    if (sharing && shareTestPage.problem) throw new JoinError(shareTestPage.problem)
    // AgentVoice's own Teams bot, where it is on: it joins from this computer, and nothing of the meeting goes to Recall.
    const teams = platform === 'microsoft_teams' ? deps.teams : undefined
    if (teams) {
      if (!joinsLink(meetingUrl)) throw new JoinError(TEAMS_PERSONAL)
      // Both measure what Recall's bot does.
      const cannot = probing ? 'speaker probe' : sharing ? 'screen-share test' : ''
      if (cannot) throw new JoinError(`The ${cannot} is for Recall.ai's bot, and Teams meetings are joined with AgentVoice's own (TEAMS_BOT=own). To run it, set TEAMS_BOT to recall, and restart the voice service.`)
      const problem = teams.problem()
      if (problem) throw new JoinError(problem)
    } else if (cfg.recallProblem) throw new JoinError(`Only Microsoft Teams meetings can be joined without Recall.ai. ${cfg.recallProblem}`)
    // Slides only where the owner has turned presenting on, once the screen-share test passed there: said first, as no
    // other problem with the deck matters until then. null is JSON's way to leave them out.
    const presenting = given !== undefined && given !== null
    if (presenting) {
      if (sharing) throw new JoinError('A meeting is joined with slides or with the screen-share test, not both.')
      // The test is of Recall's bot: the Teams bot of its own shares beside its camera and its voice, which are its own doing.
      const off = !teams ? slidesPlatformProblem(platform, (cfg.slidesPlatforms ?? config.slidesPlatforms) as readonly SlidesPlatform[]) : PACK ? 'Slides are presented in English only, and MEETING_LANGUAGE names another language.' : ''
      if (off) throw new JoinError(off)
      if (slides.pageProblem) throw new JoinError(`The slides page can't be served, so no presentation could load: ${slides.pageProblem}`)
    }
    // A page the bot can't load would leave it in the meeting, silent, until the page wait runs out or it is asked to leave.
    // The Teams bot of its own loads it from this computer, so it needs no public address.
    let publicUrl = teams ? '' : cfg.publicUrl
    if (teams) {
      // Nothing to wait for.
    } else if (!publicUrl && deps.tunnel) {
      // The automatic tunnel's address, once it answers. Waited for here, before anything below is counted: another join
      // may come meanwhile. The wait is part of what whoever asked allows the whole join.
      const askedAt = Date.now()
      const waitMs = Math.min(TUNNEL_WAIT_MS, patience.waitMs ?? TUNNEL_WAIT_MS)
      const got = await deps.tunnel.ready(waitMs, patience.signal ? AbortSignal.any([patience.signal, stopAsking.signal]) : stopAsking.signal)
      if (patience.signal?.aborted) throw new JoinError('Given up.')
      if (stopping) throw new JoinError(STOPPING)
      if ('problem' in got) throw new JoinError(got.problem)
      publicUrl = got.url
      if (patience.waitMs !== undefined) patience = { ...patience, waitMs: Math.max(0, patience.waitMs - (Date.now() - askedAt)) }
    } else {
      const unreachable = publicUrlProblem(publicUrl)
      // The automatic tunnel may have been turned on since this service started, or its program may be gone.
      const later = publicUrl ? null : automaticTunnel(cfg.dataDir)
      if (later) throw new JoinError('problem' in later ? `${later.problem} Turn it on again, then restart the voice service: ${WORDS.run('tunnel')}.` : TUNNEL_RESTART)
      if (unreachable) throw new JoinError(unreachable)
    }
    if (stopping) throw new JoinError(STOPPING)
    const busy = liveMeetings() + creating.size
    if (busy >= cfg.maxMeetings) {
      const ending = [...meetings.values()].filter(m => m.state === 'away' || m.state === 'leaving').length
      const leaving = ending === 1 ? '1 of them ending: its bot is leaving the call' : `${ending} of them ending: their bots are leaving their calls`
      throw new JoinError(
        `Already in ${busy} meeting${busy === 1 ? '' : 's'}, the most MAX_MEETINGS allows${ending ? ` (${leaving})` : ''}. ` +
          `Try again once one has ended, or raise MAX_MEETINGS in ${WORDS.envFile}.`,
      )
    }
    // The script and its deck, read before the bot is created: a deck that is gone, or a script with errors, refuses the
    // join at no cost. Only the slides the script shows are read.
    let deck: MeetingDeck | undefined
    if (presenting) {
      try {
        deck = meetingDeck(given, { decksDir: decksDir(cfg.dataDir), retentionDays: config.deckRetentionDays })
      } catch (err) {
        if (err instanceof SlidesRefused) throw new JoinError(err.message)
        throw err
      }
    }
    const key = randomUUID()
    const pageUrl = `${publicUrl}/agent?key=${key}&token=${pageToken(pageSecret, key)}`
    // Speaker names, where SPEAKER_NAMES is on. Never beside the speaker probe, which changes nothing of a meeting.
    const naming = !probing && (cfg.speakerNames ?? config.speakerNames).includes(platform)
    // Nor are questions typed in the chat answered in a meeting with the probe.
    const chatting = !probing && cfg.chatQuestions === true
    // The connection for Recall's participant events has a token of its own, new for each meeting: never the page token,
    // and never logged. Without names, chat questions or the probe, the bot is asked for exactly what it always was.
    // The Teams bot of its own tells of them itself (teamsNews).
    const eventsToken = !teams && (probing || naming || chatting) ? randomBytes(32).toString('base64url') : ''
    // With slides, the chat notice that says so and a silence timer that allows for a presentation; without, exactly
    // what it always was.
    // Views nobody asks for, where SHARE_VIEWS is on. Settled here for the whole meeting, as it is told on joining: not beside the
    // probe either, nor where the owner's brief says "Views: off".
    const views = !probing && cfg.shareViews && cfg.shareViews !== 'off' && !viewsOffByBrief(own ?? sharedBrief()) ? cfg.shareViews : undefined
    const plan: recall.BotPlan = {
      meetingUrl,
      pageUrl,
      ...(eventsToken ? { eventsUrl: recall.recallEventsUrl(publicUrl, key, eventsToken) } : {}),
      ...(naming ? { names: true } : {}),
      ...(chatting ? { chat: true } : {}),
      ...(!probing && cfg.raiseHand ? { hand: true } : {}),
      ...(cfg.actionItems ? { actionItems: true } : {}),
      ...(views ? { views } : {}),
      ...(deck ? { slides: { minutes: deck.script.minutes } } : {}),
    }
    const creation = (teams ?? deps).createBot(plan, { ...patience, signal: patience.signal ? AbortSignal.any([patience.signal, stopAsking.signal]) : stopAsking.signal })
    creating.add(creation)
    let bot: { id: string }
    try {
      bot = await creation
    } catch (err) {
      const unsure = err instanceof recall.BotUnsure
      // Whoever asked may be gone.
      if (unsure) console.warn(`[join] ${err.message}`)
      throw stopping ? new JoinError(unsure ? `${STOPPING} ${err.message}` : STOPPING) : err
    } finally {
      creating.delete(creation)
    }
    const pageWait = cfg.pageWaitMs ?? PAGE_WAIT_MS
    const meeting: Meeting<S> = { key, botId: bot.id, ...(teams ? {} : { publicUrl }), platform, state: 'waiting', deadline: Date.now() + pageWait, brief: own, ...(views ? { views } : {}) }
    if (teams && naming) meeting.names = new SpeakerNames({ platform })
    if (eventsToken) {
      // "Please leave", or a removal: Recall's connection goes at once, and takes nothing more.
      const onDiscard = () => meeting.events?.terminate()
      if (probing) meeting.probe = new SpeakerProbe({ platform, botName: identity.botName, onDiscard })
      if (naming) meeting.names = new SpeakerNames({ platform, onDiscard })
      meeting.events = new RecallEvents({
        botId: bot.id,
        token: eventsToken,
        sink: meeting.probe ?? meeting.names,
        ...(chatting ? { onChat: m => meeting.session?.chatMessage?.(m) } : {}),
        timing: { silenceMs: cfg.recallSilenceMs, pingMs: cfg.recallPingMs },
      })
    }
    if (sharing) meeting.shareTest = newShareTest(bot.id, publicUrl)
    if (deck) {
      const botId = bot.id
      const share = teams
        ? slides.create({ publicUrl: `http://${localHost()}`, botId, images: deck.images, by: 'Teams', start: url => teams.startShare(botId, url), stop: () => teams.stopShare(botId) })
        : slides.create({ publicUrl, botId, images: deck.images, start: url => screenshare.start(botId, url), stop: () => screenshare.stop(botId) })
      meeting.slides = { deck, share, platform }
    }
    meetings.set(key, meeting)
    save()
    // Stopped while Recall created it: stop() asks it to leave along with the others.
    if (stopping) throw new JoinError(`${STOPPING} The bot it had just created (${bot.id}) is asked to leave.`)
    // Ctrl-C, or a session that ended or cancelled, while Recall created it: nobody would know that it had joined.
    if (patience.signal?.aborted) {
      leave(meeting, 'whoever asked for it gave up')
      throw new JoinError(`Given up. The bot that was on its way (${bot.id}) is asked to leave.`)
    }
    // The automatic tunnel ended while Recall created it: its page's address is gone.
    if (!teams && !cfg.publicUrl && deps.tunnel && deps.tunnel.url !== publicUrl) {
      addressGone(publicUrl)
      throw new JoinError(`The automatic tunnel ended while the bot was on its way, so it is asked to leave (${bot.id}). Try again in a minute.`)
    }
    // A bot whose page never comes (the tunnel was down, say) would sit in the call silent, at a cost.
    meeting.timer = setTimeout(() => leave(meeting, 'its page never connected'), pageWait)
    meeting.timer.unref()
    // The bot's id is enough to find it in Recall. The meeting's link stays out of the log, which nothing deletes: for
    // Google Meet even a link without its query string lets anyone join. Nor does any of a brief go there.
    // Of slides, the count only: never the deck, its title or anything on it.
    const extras = [
      own === undefined ? '' : 'a brief of its own',
      probing ? 'the speaker probe' : '',
      sharing ? 'the screen-share test' : '',
      deck ? `slides to present (${deck.slides.length})` : '',
    ]
      .filter(Boolean)
      .join(' and ')
    console.log(`[join] bot ${bot.id} is joining a ${recall.PLATFORM_NAMES[platform]} meeting${extras ? `, with ${extras}` : ''}`)
    const briefInUse: BriefInUse = own !== undefined ? 'meeting' : sharedBrief().trim() ? 'shared' : 'none'
    return { bot_id: bot.id, platform, key, brief: briefInUse, speakerProbe: probing, shareTest: sharing, ...(deck ? { slides: deck } : {}) }
  }

  /** A meeting's screen-share test: its page's address on the tunnel, with each share's token, and Recall's calls. */
  function newShareTest(botId: string, publicUrl: string): ShareTest {
    const pageOrigin = URL.parse(publicUrl)?.origin ?? ''
    return new ShareTest({
      botId,
      pageUrl: token => `${publicUrl}${SHARE_TEST_PAGE_PATH}?${new URLSearchParams({ t: token })}`,
      pageOrigin,
      start: url => screenshare.start(botId, url),
      stop: () => screenshare.stop(botId),
      timing: cfg.shareTestTiming,
    })
  }

  /**
   * The automatic tunnel's address is gone for good: the bots that were still to load their page from it never can, so
   * they are asked to leave now rather than when the page wait runs out. A meeting whose page was connected has lost it,
   * and ends once its reconnect window is over.
   */
  function addressGone(url: string): void {
    for (const meeting of [...meetings.values()]) {
      if (meeting.publicUrl === url && meeting.state === 'waiting') leave(meeting, 'the public address its page is at is gone')
    }
  }

  function teamsBotOver(botId: string, why: string): void {
    // One whose page is, or was, connected hears of it from its session, which asks how the bot left.
    const meeting = [...meetings.values()].find(m => m.botId === botId)
    if (meeting?.state === 'waiting') leave(meeting, why)
  }

  function teamsNews(botId: string, news: TeamsNews): void {
    const meeting = [...meetings.values()].find(m => m.botId === botId)
    if (!meeting || meeting.state === 'leaving') return
    if ('person' in news) meeting.names?.event(news.person, Date.now())
    else if ('chat' in news) meeting.session?.chatMessage?.(news.chat)
    else if ('recorded' in news) meeting.session?.recordedByTeams?.((meeting.recorded = news.recorded))
    else meeting.slides?.share.ended(news.unshared === 'taken')
  }

  /** The live share (or one in its grace) whose token this is, and its meeting: none for a meeting that is ending. */
  function shareFor(token: string): { meeting: Meeting<S>; share: Share } | null {
    if (!token || stopping) return null
    for (const meeting of meetings.values()) {
      if (!meeting.shareTest || meeting.state === 'leaving') continue
      const share = meeting.shareTest.shareFor(token)
      if (share) return { meeting, share }
    }
    return null
  }

  /** The meeting of this bot, if it was joined with the share test and its bot is not out of the call yet. */
  function shareTestMeeting(botId: unknown): (Meeting<S> & { shareTest: ShareTest }) | undefined {
    if (typeof botId !== 'string' || !botId) return undefined
    return [...meetings.values()].find((m): m is Meeting<S> & { shareTest: ShareTest } => m.botId === botId && m.shareTest !== undefined)
  }

  /** What the owner is told about the brief a meeting just joined uses. */
  function briefNote(brief: BriefInUse): string {
    if (brief === 'meeting') return `It answers from the brief given for this meeting, and no other meeting sees it.`
    if (brief === 'shared') return `It answers from the shared brief (${briefFile}), read again at every answer.`
    const { tooLong } = readSharedBrief(briefFile)
    if (tooLong) {
      return `There is no brief: the shared brief (${briefFile}) is refused. ${tooLong} Until then, it answers from ${identity.owner}'s profile alone, and hands the rest to ${identity.owner}'s session.`
    }
    return `There is no brief (${briefFile} is empty, and none was given for this meeting): it answers from ${identity.owner}'s profile alone, and hands the rest to ${identity.owner}'s session.`
  }

  /** The bots a run that crashed, or was killed, left in their calls (from PENDING_BOTS_FILE), as meetings of this one. */
  function leftBots(): Meeting<S>[] {
    const left: Meeting<S>[] = []
    let saved: unknown
    try {
      saved = JSON.parse(fs.readFileSync(pendingFile, 'utf8'))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`[leave] could not read ${pendingFile} (${errorName(err)}), so the bots it lists are not asked to leave`)
      }
      return left
    }
    for (const entry of Array.isArray(saved) ? saved : []) {
      const { key, botId, deadline } = (entry ?? {}) as Record<string, unknown>
      if (typeof key !== 'string' || typeof botId !== 'string' || !/^[\w-]{1,100}$/.test(botId) || meetings.has(key)) continue
      const meeting: Meeting<S> = { key, botId, state: 'waiting', deadline: typeof deadline === 'number' ? deadline : Date.now() }
      meetings.set(key, meeting)
      left.push(meeting)
    }
    return left
  }

  const LEFT = 'the service last stopped without seeing it out of its call'

  /** Asks those bots to leave, until each is out. */
  function recover(): void {
    for (const meeting of leftBots()) leave(meeting, LEFT)
    save()
  }

  /**
   * The public port can't be had, so this service won't start: the bots an earlier run left are asked to leave all the
   * same, once each, since the tunnel now takes their pages, and the meetings' audio, to whatever has the port. One that
   * Recall can't be reached for stays in PENDING_BOTS_FILE, for the next start.
   */
  async function recoverUnstarted(): Promise<void> {
    stopping = true
    const asked = leftBots().map(async meeting => {
      console.log(`[leave] bot ${meeting.botId}: ${LEFT}, so it is asked to leave its call`)
      if (!(await askToLeave(meeting))) console.warn(`[leave] could not get bot ${meeting.botId} out of its call (Recall can't be reached, or has trouble): remove it from the meeting by hand if you can`)
    })
    await within(Promise.allSettled(asked), cfg.stopWaitMs ?? STOP_WAIT_MS)
  }

  /** Why the public port can't be had, in words that say what it means. */
  function publicPortProblem(err: unknown): Error {
    const { code } = err as NodeJS.ErrnoException
    if (code !== 'EADDRINUSE') return err as Error
    return new Error(
      `Port ${cfg.port} (PORT, the public port) is taken by another program, so the voice service can't start, and your tunnel leads to that program meanwhile. ` +
        `If you don't know it, stop the tunnel first. See what it is (sudo lsof -nP -iTCP:${cfg.port} -sTCP:LISTEN) and stop it, or set another PORT in ${WORDS.envFile} and point the tunnel at that.`,
    )
  }

  // The owner's controls of the slides: through the bridge (slides_status, slides_control) and /api/slides alike. A
  // meeting with slides whose bot's page has not connected yet has no session, but is answered for all the same.
  const slideControls = slidesHandlers(sessions, () =>
    [...meetings.values()].filter(m => m.state === 'waiting' && m.slides).map(m => ({ key: m.key, botId: m.botId })),
  )

  const bridge = new SessionBridge({
    // get_transcript, post_chat, share_view, add_to_brief and late answers, each for the meeting named, else the newest
    // meeting the assistant is in; post_chat and share_view without a key are refused while it is in more than one (src/sessions.ts).
    ...sessionHandlers(sessions),
    ...slideControls,
    setBrief: markdown => {
      // Refused, not cut: its end often says what must not be shared. (An empty one clears the shared brief, as before.)
      const tooLong = briefTooLong(markdown)
      if (tooLong) throw new Error(tooLong)
      fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 })
      // The brief says what must not be disclosed: readable by you only.
      fs.writeFileSync(briefFile, markdown, { mode: 0o600 })
      fs.chmodSync(briefFile, 0o600) // mode applies only when the file is created
    },
    // Never with the speaker probe: only npm run join asks for it, for a test meeting.
    joinMeeting: async (meetingUrl, brief, given, { answerWithinMs = OLD_JOIN_ANSWER_MS, signal } = {}) => {
      const started = await startBot(meetingUrl, { brief, slides: given }, { waitMs: Math.max(0, answerWithinMs - recall.CREATE_CALL_MS), signal })
      const { bot_id, platform, key } = started
      // The key is what this meeting's questions and events carry as "meeting".
      const deck = started.slides ? ` ${slidesNote(started.slides, platform)}` : ''
      const note = `${identity.name} is joining the ${recall.PLATFORM_NAMES[platform]} meeting (bot ${bot_id}). ${briefNote(started.brief)}${deck} ${joinTip()}`
      return { note, meeting: key }
    },
    meetingBrief,
  })

  // A message over the limit closes its connection (1009), without the service reading the rest of it.
  const audioWss = new WebSocketServer({ noServer: true, maxPayload: MAX_AUDIO_MESSAGE_BYTES })
  const bridgeWss = new WebSocketServer({ noServer: true, maxPayload: MAX_BRIDGE_MESSAGE_BYTES })
  const recallWss = new WebSocketServer({ noServer: true, maxPayload: MAX_RECALL_MESSAGE_BYTES, perMessageDeflate: false })
  const shareTestWss = new WebSocketServer({ noServer: true, maxPayload: LINK_MAX_BYTES, perMessageDeflate: false })

  /**
   * Starts the conversation for a page that connected to /audio. Null if it could not start: the page is told so, and
   * closed with a code that says not to come back.
   */
  function startAudio(ws: WebSocket, opts: SessionOptions, meeting: Meeting<S>): S | null {
    let session: S
    // A meeting's own brief is held by its session, for its answers and its minutes, across its page's reconnects: so
    // set_brief, which changes the shared brief, never changes it, and it outlives the meeting's own copy.
    const own = meeting.brief
    const brief = own === undefined ? sharedBrief : () => own
    // A meeting with slides: its session presents them through the share, which it never sees more of than this.
    const deck = meeting.slides
    const slidesCtx: { slides?: SessionSlides } = deck
      ? { slides: { surface: deck.share, slides: deck.deck.slides, platform: deck.platform, from: deck.deck.from, title: deck.deck.name, timing: { followUpMs: config.slidesFollowUpSeconds * 1000 } } }
      : {}
    try {
      session = deps.startSession(ws, opts, { bridge, brief, reconnectMs: cfg.reconnectMs ?? RECONNECT_MS, speakerProbe: meeting.probe, speakerNames: meeting.names, ...(meeting.views ? { shareViews: meeting.views } : {}), ...slidesCtx })
    } catch (err) {
      console.error('[audio]', (err as Error).message)
      ws.send(JSON.stringify({ type: 'error', message: PAGE_ERRORS.start }))
      ws.close(PAGE_CLOSE.cannotStart, 'cannot start')
      return null
    }
    // Live until it is over, whether its page is connected or away.
    sessions.add(session)
    console.log(`[audio] session started for bot ${opts.botId}`)
    return session
  }

  // --- Public listener: only what the meeting bot needs ---------------------------------------------

  const limits = { perSecond: PUBLIC_PER_SECOND, burst: PUBLIC_BURST, connections: PUBLIC_CONNECTIONS, ...cfg.publicLimits }
  // The allowance left for strangers' pages and scripts, as of when it was last counted.
  let allowance = limits.burst
  let countedAt = performance.now()
  let limited = 0
  let limitedLoggedAt = -Infinity

  /** Something was turned away at the public port's limits: said as a count, at most once a minute. */
  function overLimit(): void {
    limited++
    if (Date.now() - limitedLoggedAt < REFUSALS_LOG_MS) return
    console.warn(`[security] the public port is being asked for more than its limits allow: ${limited} request(s) or connection(s) turned away`)
    limited = 0
    limitedLoggedAt = Date.now()
  }

  /** Whether an address has a meeting's key and its page token, as the bot's own page does (and the requests that page makes, as their Referer). */
  const isBotPage = (url: URL | null): boolean =>
    !!url && sameSecret(url.searchParams.get('token') ?? '', pageToken(pageSecret, url.searchParams.get('key') ?? ''))

  /** Whether a page or script may go out now: the bot's always, a stranger's from the allowance. */
  function mayServe(req: http.IncomingMessage, url: URL): boolean {
    if (isBotPage(url) || (req.headers.referer !== undefined && isBotPage(URL.parse(req.headers.referer)))) return true
    const now = performance.now()
    allowance = Math.min(limits.burst, allowance + ((now - countedAt) / 1000) * limits.perSecond)
    countedAt = now
    if (allowance >= 1) {
      allowance--
      return true
    }
    overLimit()
    return false
  }

  // --- Local listener: the Teams bot's window, for the Chrome this service opens on this computer (src/teams/) -------

  const teamsFiles = new Map<string, { file: string; type: string }>(
    deps.teams
      ? [
          [TEAMS_WINDOW_PATH, { file: path.join(PUBLIC_DIR, 'teams.html'), type: 'text/html; charset=utf-8' }],
          ['/teams.js', { file: path.join(PUBLIC_DIR, 'teams.js'), type: 'text/javascript' }],
          // Read when it is asked for: it may be downloaded while the service runs.
          [TEAMS_KIT_PATH, { file: deps.teams.kitFile, type: 'text/javascript' }],
        ]
      : [],
  )
  const localHost = () => `localhost:${(localServer?.address() as AddressInfo | null)?.port}`

  /** The bot's window and the kit, and the bot page and its scripts, as the public port serves them. Only by its own name, so no web page can have a name of its own lead here. */
  function handleLocal(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = requestUrl(req)
    if (!url || req.method !== 'GET' || req.headers.host !== localHost()) return send(res, 404, 'not found')
    const own = teamsFiles.get(url.pathname)
    if (own) return void fs.promises.readFile(own.file, 'utf8').then(body => send(res, 200, body, own.type), () => send(res, 404, 'not found'))
    // Its slides too, which the window draws itself: with a live share's id and token, as on the public port.
    const slide = slides.request(req.method, url)
    if (slide) return send(res, slide.status, slide.body, slide.type, slide.headers)
    const file = served.get(url.pathname)
    return file ? send(res, 200, file.body, file.type) : send(res, 404, 'not found')
  }

  function onLocalUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    if (req.headers.host !== localHost() || !['/audio', SLIDES_LINK_PATH].includes(requestUrl(req)?.pathname ?? '')) return refuse(socket, 404, 'not found')
    onPublicUpgrade(req, socket, head)
  }

  function handlePublic(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = requestUrl(req)
    if (!url) return send(res, 400, 'bad request')
    const file = served.get(url.pathname)
    if (req.method === 'GET' && file) return mayServe(req, url) ? send(res, 200, file.body, file.type) : send(res, 429, 'too many requests')
    // Anyone can reach this through the tunnel, so it says nothing about meetings or the session link.
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, JSON.stringify({ ok: true }), 'application/json')
    // The screen-share test's page: only while a share is on, with its token. Otherwise not found, as any other path.
    if (req.method === 'GET' && url.pathname === SHARE_TEST_PAGE_PATH) {
      const host = URL.parse(shareFor(url.searchParams.get('t') ?? '')?.meeting.publicUrl ?? '')?.host
      if (host && shareTestPage.html) {
        return send(res, 200, shareTestPage.html, 'text/html; charset=utf-8', shareTestHeaders(shareTestPage, host))
      }
    }
    // The slides page, only with a live share's id and token (so outside the allowance), and its script, the same at all times
    // (outside it too for the page itself, which asks for it with them).
    const slide = slides.request(req.method, url)
    if (slide && !slide.known && !mayServe(req, url)) return send(res, 429, 'too many requests')
    if (slide) return send(res, slide.status, slide.body, slide.type, slide.headers)
    send(res, 404, 'not found')
  }

  function onPublicUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const handOver = destroyOnError(socket)
    const url = requestUrl(req)
    if (!url) return refuse(socket, 400, 'bad request')
    // Recall's participant events, only with SPEAKER_NAMES, CHAT_QUESTIONS or SPEAKER_PROBE on: otherwise not found, as any other path.
    if ((cfg.speakerProbe || cfg.chatQuestions || (cfg.speakerNames ?? config.speakerNames).length) && url.pathname === recall.RECALL_EVENTS_PATH) return onRecallUpgrade(req, socket, head, url, handOver)
    if (url.pathname === SHARE_TEST_LINK_PATH) return onShareTestUpgrade(req, socket, head, url, handOver)
    // A slides page's link, only with a live share's id and token: otherwise not found, as any other path.
    if (slides.upgrade(req, socket, head, url, { handOver, refuse })) return
    // Only the bot page's audio.
    if (url.pathname !== '/audio') return refuse(socket, 404, 'not found')
    if (!isBotPage(url)) return refuse(socket, 403, 'forbidden')
    if (stopping) return refuse(socket, 503, 'the voice service is stopping')
    const key = url.searchParams.get('key') ?? ''
    const meeting = meetings.get(key)
    const platform = meeting?.platform
    if (!meeting || !platform || meeting.state === 'leaving') {
      console.warn('[audio] refused a bot page for a meeting this service did not start, or one that is over')
      return refuse(socket, 403, 'forbidden')
    }
    // Which try of the page this is: each one counts up, so a try the page gave up on that arrives late can't take the
    // place of a later one.
    const attempt = count(url.searchParams.get('n'))
    if (meeting.state === 'live' || meeting.state === 'away') {
      // The time limit: the bot leaves once its line is in the chat, so no page comes back meanwhile.
      if (meeting.timeUp) {
        console.warn(`[audio] refused bot ${meeting.botId}'s page: its meeting reached the time limit`)
        return refuse(socket, 403, 'forbidden')
      }
      // One page per meeting. Only the meeting's own page comes back to it, with the secret its session gave it in
      // 'ready'; it may then take the place of a connection that stopped answering. Any other page is someone else's.
      // (Until a page has sent the session anything, one without a secret may take over: its first 'ready' was lost.)
      const session = meeting.session
      if (!session || !session.resumes(url.searchParams.get('rejoin') ?? '')) {
        console.warn(`[audio] refused a page for bot ${meeting.botId} without its meeting's secret: the meeting has its page`)
        meeting.shareTest?.cameraRefused()
        return refuse(socket, 409, 'this meeting already has its page')
      }
      if (attempt === undefined || attempt <= (meeting.attempt ?? -1)) {
        console.warn(`[audio] refused an earlier try of bot ${meeting.botId}'s page: a later one has connected`)
        meeting.shareTest?.cameraRefused()
        return refuse(socket, 409, 'this meeting already has its page')
      }
      handOver()
      // The callback runs before any other upgrade is handled, so two tries can't both get past the checks above.
      audioWss.handleUpgrade(req, socket, head, ws => {
        heedErrors(ws)
        const replacing = meeting.page !== undefined
        clearTimeout(meeting.timer)
        meeting.state = 'live'
        meeting.page = ws
        meeting.attempt = attempt
        meeting.shareTest?.cameraAttached()
        watch(ws, meeting.botId)
        ws.on('close', () => pageGone(meeting, ws))
        session.attach(ws, { got: count(url.searchParams.get('got')) })
        console.log(`[audio] bot ${meeting.botId}'s page ${replacing ? 'came back, replacing a connection that had stopped answering' : 'came back'}`)
      })
      return
    }
    // The callback runs before any other upgrade is handled, so two pages can't both get past the check above.
    handOver()
    audioWss.handleUpgrade(req, socket, head, ws => {
      heedErrors(ws)
      const session = startAudio(ws, { meetingKey: key, botId: meeting.botId, platform: recall.PLATFORM_NAMES[platform] }, meeting)
      // Nothing will start for it later: a session that can't start is a setting to fix.
      if (!session) return leave(meeting, 'its meeting session could not start')
      clearTimeout(meeting.timer)
      meeting.state = 'live'
      meeting.session = session
      if (meeting.recorded) session.recordedByTeams?.(meeting.recorded)
      meeting.page = ws
      meeting.attempt = attempt
      meeting.shareTest?.cameraAttached()
      if (meeting.startedAt === undefined) {
        // MAX_MEETING_MINUTES caps what one meeting can cost: from when its page first connected, whether or not a
        // page is connected when it runs out.
        meeting.startedAt = Date.now()
        meeting.probe?.pageConnected(meeting.startedAt)
        meeting.deadline = meeting.startedAt + cfg.maxMeetingMinutes * 60_000
        meeting.limit = setTimeout(() => timeUp(meeting), cfg.maxMeetingMinutes * 60_000)
        meeting.limit.unref()
        save()
      }
      watch(ws, meeting.botId)
      ws.on('close', () => pageGone(meeting, ws))
      void session.over.then(() => sessionOver(meeting, session))
    })
  }

  // Refusals of Recall's events connection since the last time the log said how many.
  let refusals = 0
  let refusalsLoggedAt = -Infinity

  /** Refuses an events connection, and says how many were refused, as a count only, at most once a minute. */
  function refuseEvents(socket: Duplex, status: number, reason: string): void {
    refuse(socket, status, reason)
    refusals++
    if (Date.now() - refusalsLoggedAt < REFUSALS_LOG_MS) return
    console.warn(`[events] refused ${refusals} connection(s) for participant events of meetings this service did not start, or that are over`)
    refusals = 0
    refusalsLoggedAt = Date.now()
  }

  /**
   * Recall's participant events for a meeting with speaker names, chat questions or the speaker probe. In this order: no Origin (Recall is not a
   * browser, and browsers always send one), the key of a meeting this service started with its own events token (in
   * constant time), the service not stopping (after those, so a stranger learns nothing from it), the meeting not over,
   * and at most one connection let in a second. The newest one wins (src/speakers/connection.ts).
   */
  function onRecallUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, url: URL, handOver: () => void): void {
    if (req.headers.origin !== undefined) return refuseEvents(socket, 403, 'forbidden')
    const meeting = meetings.get(url.searchParams.get('key') ?? '')
    const events = meeting?.events
    if (!meeting || !events || !sameSecret(url.searchParams.get('token') ?? '', events.token)) return refuseEvents(socket, 403, 'forbidden')
    if (stopping) return refuse(socket, 503, 'the voice service is stopping')
    if (meeting.state === 'leaving' || !events.accepting) return refuseEvents(socket, 403, 'forbidden')
    if (Date.now() - events.lastAcceptedAt < RECALL_UPGRADE_GAP_MS) return refuseEvents(socket, 429, 'too many connections')
    handOver()
    // The callback runs before any other upgrade is handled, and only for a handshake that is complete: so only a
    // connection let in counts for the gap. take() listens for errors before any frame can arrive.
    recallWss.handleUpgrade(req, socket, head, ws => {
      events.lastAcceptedAt = Date.now()
      events.take(ws)
    })
  }

  /**
   * The screen-share test page's link, for a share that is starting or live (or replaced, in its grace) with its token,
   * compared in constant time. Anything else is not found, as any other path, so the path says nothing when no share is
   * on; so is everything once the service is stopping. At most one is let in a second for a share (429), and the newest
   * connection wins (src/sharetest/share-test.ts).
   */
  function onShareTestUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, url: URL, handOver: () => void): void {
    const found = shareFor(url.searchParams.get('t') ?? '')
    if (!found?.meeting.shareTest) return refuse(socket, 404, 'not found')
    const test = found.meeting.shareTest
    if (!test.allowUpgrade(found.share)) return refuse(socket, 429, 'too many connections')
    handOver()
    // The callback runs before any other upgrade is handled. take() listens for errors before any frame can arrive.
    shareTestWss.handleUpgrade(req, socket, head, ws => test.take(ws, found.share, req.headers.origin))
  }

  // --- Control listener: a Unix socket only you can open -------------------------------------------------

  async function handleControl(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = requestUrl(req)
    if (!url) return send(res, 400, 'bad request')
    if (req.method === 'GET' && url.pathname === '/health') {
      const health = {
        ok: true,
        session_linked: bridge.connected,
        // Who takes the meeting's questions now: a linked session isn't always one they reach (src/bridge.ts).
        questions_go_to: bridge.questionsGoTo,
        meetings: sessions.size,
        bot_meetings: liveMeetings(),
        max_meetings: cfg.maxMeetings,
        // What this service can do, for a join CLI newer than it (src/bridge.ts).
        features: [...SERVICE_FEATURES],
        // Whether a meeting joined with --speaker-probe may measure who is speaking (SPEAKER_PROBE).
        speaker_probe: cfg.speakerProbe === true,
        // The address the meeting bot is given, and why there is none yet (the automatic tunnel's: npm run tunnel -- status).
        public_address: cfg.publicUrl || deps.tunnel?.url || '',
        public_address_problem: cfg.publicUrl ? '' : (deps.tunnel?.problem ?? ''),
      }
      return send(res, 200, JSON.stringify(health), 'application/json')
    }
    if (req.method === 'POST' && url.pathname === '/api/join') return join(req, res)
    if (req.method === 'GET' && url.pathname === '/api/share-test/status') return shareTestStatus(req, res, url)
    if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/api/slides') return slidesRequest(req, res, url)
    if (req.method === 'POST' && url.pathname === '/api/share-test/action') return shareTestAction(req, res)
    send(res, 404, 'not found')
  }

  /**
   * Whether a screen-share test request is refused, as /api/join refuses one: from a web page (it has an Origin header),
   * or without the local token. The log never has the Origin: it is a web page's address.
   */
  function shareTestRefused(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    if (req.headers.origin !== undefined) {
      console.warn('[security] refused /api/share-test from a web page')
      send(res, 403, 'forbidden: /api/share-test is not for web pages')
      return true
    }
    if (!hasLocalToken(req, cfg.localToken)) {
      console.warn('[security] refused /api/share-test without the local token')
      send(res, 401, `The local token is missing or wrong (${WORDS.run('join')} sends the one in the data folder).`)
      return true
    }
    return false
  }

  /** GET /api/share-test/status?bot=<bot_id>: the meeting and its share test, for npm run join --share-test. */
  function shareTestStatus(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    if (shareTestRefused(req, res)) return
    const meeting = shareTestMeeting(url.searchParams.get('bot'))
    if (!meeting) return send(res, 404, 'No meeting with the screen-share test for that bot.')
    const status = meeting.shareTest.status(meeting.state, meeting.session ? (meeting.session.consentDone ?? null) : null)
    send(res, 200, JSON.stringify(status), 'application/json')
  }

  /** POST /api/share-test/action {bot_id, action, step?}: one step of the test, once those asked before it are done. */
  async function shareTestAction(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (shareTestRefused(req, res)) return
    if (!isJson(req)) return send(res, 415, 'Send JSON, with Content-Type: application/json.')
    let body: Record<string, unknown>
    try {
      body = await readJson(req)
    } catch (err) {
      return send(res, err instanceof BodyError ? err.status : 400, (err as Error).message)
    }
    const { bot_id, action, step } = body
    if (typeof action !== 'string' || !(SHARE_TEST_ACTIONS as readonly string[]).includes(action)) {
      return send(res, 400, `action has to be one of ${SHARE_TEST_ACTIONS.join(', ')}.`)
    }
    const meeting = shareTestMeeting(bot_id)
    if (!meeting) return send(res, 404, 'No meeting with the screen-share test for that bot.')
    if (stopping) return send(res, 503, STOPPING)
    if (meeting.state === 'leaving') return send(res, 409, 'The bot is leaving the meeting.')
    const ctx = {
      // For the log only: S1 to S9.
      step: typeof step === 'string' && /^S[1-9]$/.test(step) ? step : undefined,
      name: identity.name,
      say: (text: string) => sayTestLine(meeting, text),
      leave: () => shareTestLeave(meeting),
    }
    let result: unknown
    try {
      result = await meeting.shareTest.act(action as ShareTestAction, ctx)
    } catch (err) {
      if (err instanceof ShareTestOver) return send(res, 409, 'The bot is leaving the meeting.')
      throw err
    }
    send(res, 200, JSON.stringify(result), 'application/json')
  }

  /** The test line, through the meeting's session: never a rejection, whatever the session does. */
  function sayTestLine(meeting: Meeting<S>, text: string): Promise<TestLineOutcome> {
    const session = meeting.session
    if (!session?.sayTestLine || meeting.state !== 'live') return Promise.resolve(meeting.state === 'away' ? 'no_page' : 'not_now')
    return Promise.resolve()
      .then(() => session.sayTestLine!(text))
      .catch(err => {
        console.error(`[share-test] bot ${meeting.botId}: the test line failed (${errorName(err)})`)
        return 'failed' as const
      })
  }

  /** The end of the test: the assistant leaves by its normal path ("please leave"), or the bot is asked to if it has none. */
  function shareTestLeave(meeting: Meeting<S>): void {
    const session = meeting.session
    try {
      if (session?.leaveAsAsked && !session.leftMeeting) return session.leaveAsAsked()
    } catch (err) {
      console.error(`[share-test] bot ${meeting.botId}: leaving failed (${errorName(err)}), so the bot is asked to leave`)
    }
    leave(meeting, 'the screen-share test is over')
  }

  /**
   * /api/slides, for npm run slides -- status and control: GET ?meeting=<key or bot id> is the presentation now, POST
   * {meeting?, action, slide?} one of the owner's actions. Without a meeting, the only meeting with slides. Refused as
   * /api/join refuses: from a web page, or without the local token; a POST that isn't JSON too.
   */
  async function slidesRequest(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    if (req.headers.origin !== undefined) {
      console.warn('[security] refused /api/slides from a web page')
      return send(res, 403, 'forbidden: /api/slides is not for web pages')
    }
    if (!hasLocalToken(req, cfg.localToken)) {
      console.warn('[security] refused /api/slides without the local token')
      return send(res, 401, `The local token is missing or wrong (${WORDS.run('slides')} sends the one in the data folder).`)
    }
    if (req.method === 'GET') {
      const answer = slideControls.slidesStatus(url.searchParams.get('meeting') || undefined)
      return send(res, 200, JSON.stringify(answer), 'application/json')
    }
    if (!isJson(req)) return send(res, 415, 'Send JSON, with Content-Type: application/json.')
    let body: Record<string, unknown>
    try {
      body = await readJson(req)
    } catch (err) {
      return send(res, err instanceof BodyError ? err.status : 400, (err as Error).message)
    }
    if (stopping) return send(res, 503, STOPPING)
    const meeting = typeof body.meeting === 'string' && body.meeting ? body.meeting : undefined
    const answer = slideControls.slidesControl(body.action, body.slide, meeting)
    send(res, 200, JSON.stringify(answer), 'application/json')
  }

  /** Starts a meeting bot, for npm run join. */
  async function join(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Not for web pages, as a second line: no browser can open the socket, but were one ever to reach it (through a
    // local proxy, say), it could otherwise start bots on your Recall account (CSRF). Browsers send an Origin header
    // with every POST; the join CLI never does.
    if (req.headers.origin !== undefined) {
      console.warn(`[security] refused /api/join from a web page (${req.headers.origin})`)
      return send(res, 403, 'forbidden: /api/join is not for web pages')
    }
    // Nor for another program without the local token, which only you can read.
    if (!hasLocalToken(req, cfg.localToken)) {
      console.warn('[security] refused /api/join without the local token')
      return send(res, 401, `The local token is missing or wrong (${WORDS.run('join')} sends the one in the data folder).`)
    }
    // A form or a "simple" cross-site request can't send JSON without the browser asking first.
    if (!isJson(req)) return send(res, 415, 'Send JSON, with Content-Type: application/json.')
    // Ctrl-C while Recall has no bot free: nobody waits for one any more.
    const gone = new AbortController()
    res.once('close', () => res.writableFinished || gone.abort())
    try {
      const { meetingUrl, brief, speaker_probe, share_test, slides: given } = await readJson(req)
      const started = await startBot(meetingUrl, { brief, speakerProbe: speaker_probe, shareTest: share_test, slides: given }, { signal: gone.signal })
      const { bot_id, platform } = started
      const answer = {
        bot_id,
        platform,
        brief: started.brief,
        brief_note: briefNote(started.brief),
        speaker_probe: started.speakerProbe,
        tip: joinTip(),
        // Only for a meeting with the screen-share test, or with slides: any other answer is what it always was.
        ...(started.shareTest ? { share_test: true } : {}),
        ...(started.slides ? { slides: true, slides_note: slidesNote(started.slides, platform) } : {}),
      }
      return send(res, 200, JSON.stringify(answer), 'application/json')
    } catch (err) {
      const status = err instanceof JoinError ? 400 : err instanceof BodyError ? err.status : 500
      return send(res, status, (err as Error).message)
    }
  }

  function onControlUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const handOver = destroyOnError(socket)
    const url = requestUrl(req)
    if (!url) return refuse(socket, 400, 'bad request')
    if (url.pathname === '/bridge') {
      // Only the channel server. Not a web page (browsers always send an Origin header with a websocket, and the
      // channel never does), nor another program without the local token.
      if (req.headers.origin !== undefined) {
        console.warn(`[security] refused a /bridge link from a web page (${req.headers.origin})`)
        return refuse(socket, 403, 'forbidden')
      }
      if (!hasLocalToken(req, cfg.localToken)) {
        console.warn('[security] refused a /bridge link without the local token')
        return refuse(socket, 401, 'the local token is missing or wrong')
      }
      // The bridge logs each link, and which session questions go to.
      handOver()
      return bridgeWss.handleUpgrade(req, socket, head, ws => bridge.attach(ws))
    }
    // Bot pages connect through the public listener only.
    refuse(socket, 404, 'not found')
  }

  const publicServer = http.createServer(
    { headersTimeout: PUBLIC_HEADERS_MS, requestTimeout: PUBLIC_REQUEST_MS, connectionsCheckingInterval: PUBLIC_CHECK_MS },
    guarded(handlePublic, false),
  )
  // At the limit, the connection that has waited longest without a request in hand is closed for the new one: someone who
  // only opens connections can't keep a meeting's page out. With a request or a link on every one, the new one is closed.
  const open = new Set<Duplex>()
  const waiting = new Set<Duplex>()
  publicServer.on('connection', socket => {
    if (open.size >= limits.connections) {
      overLimit()
      const [longest] = waiting
      if (!longest) return void socket.destroy()
      open.delete(longest)
      waiting.delete(longest)
      longest.destroy()
    }
    open.add(socket)
    waiting.add(socket)
    socket.once('close', () => (open.delete(socket), waiting.delete(socket)))
  })
  publicServer.prependListener('request', (req, res) => {
    waiting.delete(req.socket)
    res.once('close', () => void (open.has(req.socket) && waiting.add(req.socket)))
  })
  publicServer.prependListener('upgrade', (_req, socket) => void waiting.delete(socket))
  publicServer.on('upgrade', guardedUpgrade('audio', onPublicUpgrade))
  const controlServer = http.createServer(guarded(handleControl))
  controlServer.on('upgrade', guardedUpgrade('control', onControlUpgrade))

  // Only with a Teams bot of its own, and on this computer only, at whatever port is free.
  const localServer = deps.teams ? http.createServer(guarded(handleLocal, false)) : null
  localServer?.on('upgrade', guardedUpgrade('audio', onLocalUpgrade))

  const listenOn = (server: http.Server, options: ListenOptions) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(options, () => {
        server.off('error', reject)
        resolve()
      })
    })

  const closeServers = () =>
    Promise.all(
      [publicServer, controlServer, localServer]
        .filter(s => s !== null && s.listening)
        .map(s => s as http.Server)
        .map(
          s =>
            new Promise<void>(resolve => {
              s.close(() => resolve())
              s.closeAllConnections()
            }),
        ),
    )

  return {
    publicServer,
    controlServer,
    bridge,
    sessions,
    slides,
    addressGone,
    get teamsWindowUrl() {
      return localServer?.listening ? `http://${localHost()}${TEAMS_WINDOW_PATH}` : ''
    },
    teamsBotOver,
    teamsNews,
    // Through the public address: the Teams bot's own page has no part in it.
    pageConnected: () => [...meetings.values()].some(m => !isOwnBot(m.botId) && (m.page !== undefined || m.state === 'away')),
    async listen() {
      // Refuses to start beside another service on the same socket, before anything listens: so a second service
      // never takes the first one's port, nor asks the first one's bots to leave (recover).
      await prepareControlSocket(cfg.controlSocket)
      try {
        await listenOn(publicServer, { port: cfg.port, host: cfg.host })
      } catch (err) {
        const problem = publicPortProblem(err)
        await recoverUnstarted()
        await closeServers()
        throw problem
      }
      try {
        await listenOn(controlServer, { path: cfg.controlSocket })
        // Inside a folder only you can open already; and readable and writable by you only, where that counts too.
        fs.chmodSync(cfg.controlSocket, 0o600)
        if (localServer) await listenOn(localServer, { port: 0, host: '127.0.0.1' })
      } catch (err) {
        await closeServers()
        throw err
      }
      recover()
    },
    stop() {
      if (stopped) return stopped
      stopping = true
      stopAsking.abort()
      const until = Date.now() + (cfg.stopWaitMs ?? STOP_WAIT_MS)
      stopped = (async () => {
        // Bots Recall is still creating join the meetings once created (startBot), so they are asked below too.
        await within(Promise.allSettled([...creating]), until - Date.now())
        if (creating.size) console.warn(`[stop] Recall has not said whether it made ${creating.size} bot(s) it was asked for: look in the meeting, and remove any there`)
        const asked = [...meetings.values()].map(meeting => {
          clearTimers(meeting)
          // Nothing more of the meeting is measured: its session writes what it has as it ends (endSessions).
          meeting.events?.terminate()
          meeting.shareTest?.end()
          return askToLeave(meeting)
        })
        // The slides go with the bots: blanked, their links closed, and no call to Recall.
        slides.closeAll()
        await within(Promise.allSettled(asked), until - Date.now())
        if (meetings.size) {
          console.warn(`[stop] ${meetings.size} bot(s) could not be asked to leave their calls: the service asks again when it starts`)
        }
      })()
      return stopped
    },
    async close() {
      closed = true
      for (const meeting of meetings.values()) {
        clearTimers(meeting)
        meeting.shareTest?.end()
      }
      slides.closeAll()
      for (const ws of [...audioWss.clients, ...bridgeWss.clients, ...recallWss.clients, ...shareTestWss.clients]) ws.terminate()
      await closeServers()
    },
  }
}

/**
 * How the service stops: on SIGTERM, SIGINT or SIGHUP (launchd or systemd stop or restart it with SIGTERM; closing the
 * Terminal that runs npm start sends SIGHUP), and on a crash. It ends
 * the meeting sessions, so each bot is asked to leave its call and the owner's session hears that the meeting ended, and
 * asks every other bot still in a call (one still joining, or whose page has gone) to leave too. Then it exits: with
 * 1 after a crash, so launchd or systemd starts it again. Never later than failsafeMs, whatever is stuck.
 */
export function stopper<S>(
  service: { readonly sessions: ReadonlySet<S>; stop(): Promise<void> },
  deps: { endSessions(sessions: S[]): Promise<void>; exit(code: number): void; exitDelayMs?: number; failsafeMs?: number },
): (why: string, code?: number) => void {
  let stopping = false
  let exitCode = 0
  return (why, code = 0) => {
    exitCode = Math.max(exitCode, code)
    if (stopping) return
    stopping = true
    console.log(`[stop] ${why}: ending ${service.sessions.size} meeting session(s), and asking any other bot still in a call to leave`)
    const failsafe = setTimeout(() => deps.exit(exitCode), deps.failsafeMs ?? 15_000)
    // endSessions ends every session before it waits for their minutes, so their bots are asked to leave first.
    const ending = (async () => deps.endSessions([...service.sessions]))()
    void Promise.allSettled([ending, service.stop()]).then(results => {
      for (const r of results) if (r.status === 'rejected') console.error('[stop]', r.reason)
      // Time for the last events to reach the session.
      setTimeout(() => {
        clearTimeout(failsafe)
        deps.exit(exitCode)
      }, deps.exitDelayMs ?? 300)
    })
  }
}

// --- The service itself (npm start, launchd, systemd) ----------------------------------------------------

/**
 * At start and then hourly, since the service runs for weeks: the chat notice promises the deletion. The log has counts
 * and an error's code only: the files' names hold their meetings' keys, and nothing deletes the log. Prepared slide
 * decks (data/decks) go the same way, DECK_RETENTION_DAYS after they were last used, with unfinished prepares; their
 * ids and labels are never logged.
 */
export function sweep(now = Date.now(), dirs: readonly string[] = RECORD_DIRS, decks = decksDir(config.dataDir)): void {
  const failure = (err: unknown) => {
    const code = (err as NodeJS.ErrnoException)?.code
    console.error(`[retention] the sweep failed (${typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'error'})`)
  }
  try {
    const { removed, failed, code } = sweepOldRecords(now, dirs)
    if (removed) console.log(`[retention] deleted ${removed} transcript, minutes and speaker-probe files older than ${config.retentionDays} days`)
    if (failed) console.error(`[retention] could not delete ${failed} file${failed === 1 ? '' : 's'} older than ${config.retentionDays} days (${code}): the next sweep, within the hour, tries again`)
  } catch (err) {
    failure(err)
  }
  try {
    const { removed, unfinished, failed, code } = sweepOldDecks(decks, config.deckRetentionDays, now)
    if (removed) console.log(`[retention] deleted ${removed} prepared slide deck${removed === 1 ? '' : 's'} not used for ${config.deckRetentionDays} days`)
    if (unfinished) console.log(`[retention] deleted ${unfinished} unfinished slide prepare${unfinished === 1 ? '' : 's'}`)
    if (failed) console.error(`[retention] could not delete ${failed} prepared slide deck${failed === 1 ? '' : 's'} (${code}): the next sweep, within the hour, tries again`)
  } catch (err) {
    failure(err)
  }
}

/** A path as a shell takes it: quoted only if it has to be. */
const shellPath = (p: string) => (/^[\w./~-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`)

async function main(): Promise<void> {
  // The service never runs with a name it can't hear, or one that would make it leave by mistake, or a
  // participant-list name that doesn't say it is an AI, or without knowing whose assistant it is.
  checkNameAtStartup()
  // Nor with a model provider it can't be sure of: meeting words would go where the owner didn't mean them to. Nor with a Recall region its key can't work in (there is no default), or a bot page that would join deaf, or not
  // say it is an AI: the page is read and checked here, once, and that copy is served. Nor with a profile that
  // PROFILE_FILE names but can't be read: it holds the owner's Never share and Never open. Before the data folder is
  // touched: nothing is made for a service that stops.
  const agentPage = loadAgentPage(config.agentPageFile, identity)
  // With a Teams bot of its own and nothing of Recall's set, it runs without Recall, for Teams meetings only.
  const ownTeams = config.teamsBot === 'own'
  const recallProblem = recallRegionProblem(config.recallRegion)
  const withoutRecall = ownTeams && !config.recallRegion && !process.env.RECALL_API_KEY?.trim()
  const problem = config.models.problem || config.teamsBotProblem || (withoutRecall ? '' : recallProblem) || agentPage.problem || PROFILE.problem
  if (problem) throw new Error(problem)
  for (const warning of [...retiredSettings(process.env), ...PROFILE.warnings]) console.warn(warning)
  // Transcripts, minutes, the brief, the local token and the control socket: reachable by you only. Installed from npm,
  // the owner's folder around them too, with .env and its keys; in a clone, your own files in its folder.
  if (INSTALL_MODE === 'installed') prepareOwnerDir(OWNER_DIR)
  else prepareCloneFiles(OWNER_DIR)
  prepareDataDir(config.dataDir)
  prepareDecksDir(decksDir(config.dataDir))
  const localToken = ensureLocalToken(config.dataDir)

  const brain = new Brain()
  // The assistant's fixed lines play from audio made once per voice and kept in data/tts-cache. Only those lines:
  // never anything said in a meeting, nor Claude's answers.
  // With presenting on for a platform (SLIDES_PLATFORMS), or a Teams bot of its own, the lines of a meeting with slides too.
  const kept = cachedLines(ownTeams && !PACK ? [...config.slidesPlatforms, 'microsoft_teams'] : config.slidesPlatforms)
  const lines = new LineCache({ dir: path.join(config.dataDir, 'tts-cache'), lines: kept })

  // Without a PUBLIC_URL, the automatic tunnel, if the owner has turned it on (npm run tunnel). Started once the service
  // listens, and ended last: the bots' pages, and their goodbyes, come through it.
  const automatic = config.publicUrl ? null : automaticTunnel(config.dataDir)
  const tunnel =
    automatic && 'program' in automatic
      ? new QuickTunnel({
          program: automatic.program,
          dataDir: config.dataDir,
          inUse: () => service.pageConnected(),
          onGone: url => service.addressGone(url),
        })
      : undefined

  const teams = ownTeams
    ? new TeamsBots({
        connection: config.acsConnection,
        botName: identity.botName,
        dataDir: config.dataDir,
        chromePath: config.chromePath,
        window: config.teamsBotWindow,
        windowUrl: () => service.teamsWindowUrl,
        onOver: (botId, why) => service.teamsBotOver(botId, why),
        onNews: (botId, news) => service.teamsNews(botId, news),
      })
    : undefined

  const service: Service<MeetingSession> = createServers(
    {
      port: config.port,
      host: config.host,
      controlSocket: config.controlSocket,
      publicUrl: config.publicUrl,
      agentPage: agentPage.page,
      localToken,
      dataDir: config.dataDir,
      maxMeetings: config.maxMeetings,
      maxMeetingMinutes: config.maxMeetingMinutes,
      speakerProbe: config.speakerProbe,
      speakerNames: config.speakerNames,
      chatQuestions: config.chatQuestions,
      raiseHand: config.raiseHand,
      actionItems: config.actionItems !== 'off',
      shareViews: config.shareViews,
      ...(withoutRecall ? { recallProblem } : {}),
    },
    {
      createBot: recall.createBot,
      leaveCall: recall.leaveCall,
      ...(teams ? { teams: Object.assign(teams, { kitFile: kitFile(config.dataDir) }) } : {}),
      startSession: (ws, opts, { bridge, brief, reconnectMs, speakerProbe, speakerNames, slides, shareViews }) =>
        new MeetingSession(ws, opts, {
          brain, bridge, brief, speak: lines.speak, reconnectMs, speakerProbe, speakerNames, slides,
          ...(teams && isOwnBot(opts.botId ?? '') ? { recall: teams } : {}),
          // Not beside the speaker probe, which changes nothing of a meeting.
          ...(config.raiseHand && !speakerProbe ? { raiseHand: {} } : {}),
          ...(shareViews ? { shareViews: { how: shareViews } } : {}),
          ...(config.shareViews !== 'off' && !speakerProbe ? { viewWords: true } : {}),
        }),
      screenshare: { start: recall.startScreenshare, stop: recall.stopScreenshare },
      tunnel,
    },
  )

  // launchd or systemd stops or restarts the service with SIGTERM (and SIGKILL 20 s later). End the meetings first, those
  // whose page is away included: the assistant leaves calls it could no longer hear (a page can't come back to a service
  // that has stopped), the owner's session hears that each meeting ended, with its minutes if they are written within
  // 10 s, and bots still joining are asked to leave. A crash does the same, so no bot is left silent in a call, then
  // exits with 1.
  const stop = stopper(service, {
    endSessions: sessions => endSessions(sessions, 10_000),
    // The tunnel ends last, and quickly; it never keeps the service from stopping.
    exit: code => void Promise.race([tunnel?.stop(), new Promise(resolve => setTimeout(resolve, 4_000))]).finally(() => process.exit(code)),
  })
  // A second one doesn't wait: it exits at once, through 'exit', so the automatic tunnel's cloudflared goes too.
  // (Not one that comes with the first: npm and tsx may pass a Ctrl-C on that the terminal has sent here too.)
  let signalledAt = 0
  const onSignal = (signal: NodeJS.Signals) => {
    if (signalledAt && performance.now() - signalledAt > 1_000) process.exit(1)
    signalledAt ||= performance.now()
    stop(signal)
  }
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)
  // Closing the Terminal that runs npm start (or a dropped SSH session) sends SIGHUP: stop in order then too, or the
  // bots would stay in their calls.
  process.on('SIGHUP', onSignal)
  process.on('uncaughtException', err => {
    console.error('[crash] uncaught exception:', err)
    stop('a crash (uncaught exception)', 1)
  })
  process.on('unhandledRejection', reason => {
    console.error('[crash] unhandled rejection:', reason)
    stop('a crash (unhandled rejection)', 1)
  })

  sweep()
  setInterval(sweep, 3_600_000).unref()

  // Made in the background, so the service starts at once. A line that isn't ready yet streams live.
  if (process.env.ELEVENLABS_API_KEY?.trim() && process.env.ELEVENLABS_VOICE_ID?.trim()) {
    void lines.warm().then(({ found, generated, failed, removed }) => {
      console.log(
        `[tts] ${found + generated} of ${kept.length} fixed lines cached (${generated} made now` +
          `${failed ? `, ${failed} failed and will stream live` : ''}${removed ? `, ${removed} old files removed` : ''})`,
      )
    })
  } else {
    console.log(`[tts] ELEVENLABS_API_KEY or ELEVENLABS_VOICE_ID is not set, so ${identity.name}'s fixed lines will stream live`)
  }

  const voiceGoing = defaultVoiceProblem(process.env.ELEVENLABS_VOICE_ID)
  if (voiceGoing) console.warn(`[tts] ${voiceGoing}`)
  if (config.speakerProbe) console.warn(`[probe] ${PROBE_ON}`)
  if (!['127.0.0.1', '::1', 'localhost'].includes(config.host)) {
    console.warn(
      `[security] WARNING: HOST=${config.host}, so port ${config.port} is open to other machines, not only to the tunnel on this one.\n` +
        '[security] It serves only the bot page and the audio of meetings this service started, but\n' +
        '[security] leave HOST unset unless the tunnel runs on another machine.',
    )
  }

  await service.listen()
  const port = (service.publicServer.address() as AddressInfo).port
  console.log(`${identity.name} is listening.`)
  const bound = config.host.includes(':') ? `[${config.host}]` : config.host
  console.log(`  For the meeting bot:     http://${bound}:${port} (your tunnel or web server points here)`)
  console.log(`  Public address:          ${config.publicUrl || (tunnel ? 'the automatic tunnel\'s, which is opening: a new one at each start' : '(not set)')}`)
  if (!tunnel) endLeftoverTunnel(config.dataDir)
  if (automatic && 'program' in automatic && tunnelOutdated(automatic)) console.warn(`[start] ${tunnelOutdated(automatic)}`)
  if (tunnel) tunnel.start(`http://${['0.0.0.0', '[::]'].includes(bound) ? '127.0.0.1' : bound}:${port}`)
  else {
    const missing = automatic && 'problem' in automatic ? `${automatic.problem} Turn it on again: ${WORDS.run('tunnel')}.` : publicUrlProblem(config.publicUrl)
    if (missing && !withoutRecall) console.warn(`[start] ${missing} Until then, ${teams ? 'only Microsoft Teams meetings can be joined' : "a meeting can't be joined"}.`)
  }
  if (teams) {
    teams.tidy()
    const lacking = teams.problem()
    console.log(`  Microsoft Teams:         AgentVoice's own bot, in a Chrome on this computer${withoutRecall ? ' (Zoom and Google Meet need Recall.ai, which is not set up)' : ''}`)
    if (lacking) console.warn(`[start] ${lacking} Until then, a Teams meeting can't be joined.`)
  }
  console.log(`  This computer only:      ${config.controlSocket} (${WORDS.run('join')}, the zoom-meeting channel)`)
  console.log(`  Details:                 curl --unix-socket ${shellPath(config.controlSocket)} http://localhost/health`)
}

/** Started as the service (npm start, launchd, systemd), not imported by a test. */
function isEntryPoint(): boolean {
  try {
    return fs.realpathSync(process.argv[1] ?? '') === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  main().catch(err => {
    console.error('[start]', (err as Error).message)
    process.exit(1)
  })
}
