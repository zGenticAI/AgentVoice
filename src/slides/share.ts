// A meeting's slide share: ShareControl asks Recall to share the slides page as the bot's screen (POST output_media
// with a webpage, beside the camera page that carries the assistant's voice), feeds that page over its link
// (/slides-link), and stops the share with exactly {"screenshare":true}, which leaves the camera page running. The server
// owns one per meeting with slides; the session reaches it only through SlideSurface (src/slides/surface.ts).
//
// Each share has an id (16 random bytes) and a token (32), both new on every POST and never logged: the page and its
// link open only with them, only while that share is live. SlideShares answers the public routes for every meeting:
// without a live share's id and token, /slides and /slides-link are not found, as any other path, and /slides.js, the
// page's script, is the same for everyone at all times: so a stranger can't tell whether anyone is presenting.
//
// What goes to the page: the slide to show and its neighbours only, never the whole deck, in 64 KiB pieces paced at
// about 2 Mbit/s, since the images share the tunnel and the owner's upload with the assistant's voice. The page
// acknowledges each slide once it is on screen. The page blanks itself when its link is gone (public/slides.js).
//
// A stop is local and at once: the page is blanked and its token dies. Recall's DELETE is then tried until Recall
// takes it, in the background, so nothing that answers the meeting (a start's outcome, stuck, contested) waits on
// Recall; but every later POST waits for it, for a while, so there is never a POST over a share Recall may still hold.
//
// Nothing here may take the service down (an uncaught error stops every meeting): every socket handler, timer, the
// sender and the DELETE retry loop catch their own errors, and a fault degrades the share instead: before it is shown,
// to failed; after, to stopped, with the page blanked, the token revoked and one DELETE. The log has the bot's id, the
// share's number, states, slide numbers on problems, Recall's HTTP status and counts only: never a token, an id, a URL,
// an Origin, a title or Recall's reply.
import { randomBytes } from 'node:crypto'
import type http from 'node:http'
import type { Duplex } from 'node:stream'
import WebSocket, { WebSocketServer } from 'ws'
import { sameSecret } from '../network.ts'
import { RecallError, worthRetrying } from '../recall.ts'
import type { ShareEvent, SlideSurface, StartOutcome } from './surface.ts'

export const SLIDES_PAGE_PATH = '/slides'
export const SLIDES_SCRIPT_PATH = '/slides.js'
export const SLIDES_LINK_PATH = '/slides-link'
/** The most one message from the page may hold, and how many it may send a second. */
export const LINK_MAX_BYTES = 1024
export const LINK_MESSAGES_PER_SECOND = 20
/**
 * Close codes the page knows: the share is over (4000: show ended, don't come back), or a newer link took its place
 * (4001: the page links again and takes it back, so a holder of the address is caught as contested if it keeps taking it).
 */
export const LINK_CLOSE = Object.freeze({ over: 4000, replaced: 4001, refused: 1008 })
/** A binary piece of a slide: "AVSL", version, kind, slide index, the image's length and this piece's offset. */
export const CHUNK_HEADER_BYTES = 16
export const CHUNK_BYTES = 64 * 1024

export interface ShareTiming {
  heartbeatMs: number
  silenceMs: number
  loadMs: number
  ackMs: number
  stuckAfter: number
  postGapMs: number
  postsPerHour: number
  contestedReplacements: number
  contestedLinks: number
  contestedMs: number
  upgradeGapMs: number
  cameraSuspectMs: number
  sendKbps: number
  bufferedMax: number
  deleteBackoffMs: readonly number[]
  deleteWaitMs: number
  refusalsLogMs: number
  refuseGraceMs: number
}

export const TIMING: Readonly<ShareTiming> = Object.freeze({
  /** The page is sent a heartbeat and a ping this often, and a link not heard from for silenceMs is cut (ms). */
  heartbeatMs: 1000,
  silenceMs: 4000,
  /** How long a start waits for the page to link up and show the first slide (ms). */
  loadMs: 20_000,
  /** How long a show waits for the page to say the slide is on screen (ms). */
  ackMs: 3000,
  /** Shows not acknowledged in a row before the share is taken as stuck, and stopped. */
  stuckAfter: 3,
  /** Our own limit on POSTs per meeting: at least gapMs apart, and perHour in any hour. */
  postGapMs: 10_000,
  postsPerHour: 12,
  /** More than this many links replacing each other within contestedMs: someone else holds the share's address. */
  contestedReplacements: 2,
  /** Or more than this many links in all, however each before it ended: one that hangs up and links again each second
   *  would otherwise keep the bot's page out at upgradeGapMs. Far more than a poor connection makes the page need. */
  contestedLinks: 10,
  contestedMs: 60_000,
  /** At most one link let in a second, for each share (ms). */
  upgradeGapMs: 1000,
  /** The camera page dropping this soon after a POST or a DELETE is suspected to be the share's doing (ms). */
  cameraSuspectMs: 15_000,
  /** The pace images go to the page at (kbit/s), and how much may wait in the socket before the sender waits too. */
  sendKbps: 2000,
  bufferedMax: 256 * 1024,
  /** The waits between tries of a DELETE Recall did not take, the last one again until it does or the meeting is gone. */
  deleteBackoffMs: [1000, 2000, 5000, 10_000, 30_000],
  /** How long a POST waits for Recall to take the DELETE before it (a start's, or a restart's), then gives up (ms). */
  deleteWaitMs: 20_000,
  /** Refusals of the link are logged as counts, at most this often (ms). */
  refusalsLogMs: 60_000,
  /** How long a link that was refused has to answer its close before it is cut (ms). */
  refuseGraceMs: 1000,
})

/** What a share needs from the server and Recall. */
export interface ShareDeps {
  botId: string
  /** The slides the meeting shows, in page order: index i is the i-th. Only these ever go to the page. */
  images: readonly Buffer[]
  /** The page's address for a share, with its id and token: <public address>/slides?s=..&t=... Never logged. */
  pageUrl(id: string, token: string): string
  /** Asks Recall to share the page (POST output_media), resolving with its HTTP status, or throwing a RecallError. */
  start(url: string): Promise<number>
  /** Asks Recall to stop the share only (DELETE output_media with exactly {"screenshare":true}). */
  stop(): Promise<number>
  /** Who start and stop ask, for the log: Recall, unless it is the Teams bot of its own (src/teams/bot.ts). */
  by?: string
  now?: () => number
  timing?: Partial<ShareTiming>
}

/** One POST: its id and token, and the page's link while it has one. */
export interface Share {
  epoch: number
  id: string
  token: string
  /** Its token still opens the page and the link. */
  accepting: boolean
  link: Link | null
  /** When a link was last let in for it, and when links came in and replaced each other lately (for contested). */
  upgradedAt: number
  links: number[]
  replacements: number[]
  /** Its last link was refused for what it sent, so the next one takes over from it. */
  refused: boolean
  postedAt: number
  /** What the log says it reached: posted, linked, hello, shown. */
  stage: 'posted' | 'linked' | 'hello' | 'shown'
}

/** The page's link, and what it holds. */
interface Link {
  ws: WebSocket
  share: Share
  /** The slides the page has: from its hello, and what was sent since, less those it drops as they leave the window (public/slides.js). */
  have: Set<number>
  helloed: boolean
  diag: boolean
  /** The sender's queue, and whether it is running. */
  queue: number[]
  sending: boolean
  /** The slide being sent, until it has all gone or leaves the window. */
  now: number | null
  /** When it was last heard from (ms). */
  heard: number
}

/** What a show waits for. */
interface Pending {
  i: number
  seq: number
  resolve: (outcome: 'shown' | 'timeout') => void
  timer: NodeJS.Timeout
}

const errorKind = (err: unknown): string => (err instanceof Error ? err.name : 'error')
const statusOf = (err: unknown): number => (err instanceof RecallError ? err.status : 0)

/** Waits ms. */
// The longest a start waits for our own gap between two POSTs (ms): postGapMs, unless a test makes that longer.
const MAX_GAP_WAIT_MS = 10_000
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms).unref())

/** A slide's piece as it goes to the page. */
export function chunkFrame(i: number, image: Buffer, offset: number, size = CHUNK_BYTES): Buffer {
  const piece = image.subarray(offset, Math.min(image.length, offset + size))
  const header = Buffer.alloc(CHUNK_HEADER_BYTES)
  header.write('AVSL', 0, 'latin1')
  header.writeUInt8(1, 4) // version
  header.writeUInt8(1, 5) // kind: an image
  header.writeUInt16BE(i, 6)
  header.writeUInt32BE(image.length, 8)
  header.writeUInt32BE(offset, 12)
  return Buffer.concat([header, piece])
}

/** The slides a page says it has, from its hex bitmap (bit i of byte i >> 3): only indexes below count. */
export function readHave(hex: unknown, count: number): Set<number> {
  const have = new Set<number>()
  if (typeof hex !== 'string' || hex.length > 64 || !/^(?:[0-9a-f]{2})*$/i.test(hex)) return have
  const bytes = Buffer.from(hex, 'hex')
  for (let i = 0; i < count && i >> 3 < bytes.length; i++) if (bytes[i >> 3] & (1 << (i & 7))) have.add(i)
  return have
}

/** A meeting's slide share (see the top of this file). */
export class ShareControl implements SlideSurface {
  state: SlideSurface['state'] = 'off'
  readonly count: number
  /** The meeting set's revision: a page that held another one's images drops them. */
  readonly rev = randomBytes(4).toString('hex')
  private readonly timing: ShareTiming
  private readonly now: () => number
  private readonly listeners = new Map<ShareEvent, (() => void)[]>()
  private share: Share | null = null
  /** Shares stopped or replaced: their links may still be open for a moment, and their tokens open nothing. */
  private readonly retired: Share[] = []
  private epoch = 0
  private seq = 0
  /** What the page should show now: a slide (with the window to send for it), or a frame. */
  private view: { kind: 'slide'; i: number; seq: number; window: number[] } | { kind: 'frame'; frame: 'paused' | 'ended'; seq: number } | null = null
  /** The page says, over the slide, that the assistant is taking questions. */
  private asking = false
  private pending: Pending | null = null
  /** Shows not acknowledged in a row. */
  private misses = 0
  private restarting = false
  /** When the share last changed at Recall (a POST or a DELETE), for camera_suspect. */
  private changedAt = 0
  private posts: number[] = []
  /** No more POSTs for this meeting: the camera page dropped right after a share change, or the link was contested. */
  private disabled = false
  /** The meeting is over for the share: closed, never to start again. */
  private over = false
  /** The DELETEs Recall has not taken yet, tried again in the background: true once it took them, false if the bot left. */
  private deleting: Promise<boolean> | null = null
  private startWaiter: ((outcome: StartOutcome) => void) | null = null
  /** Counts the stops: a start or a restart that a stop overtook gives up, and takes back a share Recall took meanwhile. */
  private generation = 0

  constructor(private readonly deps: ShareDeps) {
    this.count = deps.images.length
    this.now = deps.now ?? Date.now
    this.timing = { ...TIMING, ...deps.timing }
  }

  private get by(): string {
    return this.deps.by ?? 'Recall'
  }

  private log(text: string): void {
    console.log(`[slides] bot ${this.deps.botId}: ${text}`)
  }

  on(event: ShareEvent, fn: () => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(fn)
    this.listeners.set(event, list)
  }

  private emit(event: ShareEvent): void {
    for (const fn of this.listeners.get(event) ?? []) {
      try {
        fn()
      } catch (err) {
        console.error(`[slides] bot ${this.deps.botId}: a listener for ${event} failed (${errorKind(err)})`)
      }
    }
  }

  // --- For the public routes (SlideShares) --------------------------------------------------------------------------

  /** The share whose id this is, live or retired, compared in constant time; null for none. */
  shareFor(id: string): Share | null {
    let found: Share | null = null
    for (const share of [this.share, ...this.retired]) if (share && sameSecret(id, share.id)) found = share
    return found
  }

  /** Whether a share of this meeting is live: its token opens the page and the link. */
  get live(): boolean {
    return !this.over && this.share !== null && this.share.accepting
  }

  /**
   * A link the routes let in for this share (its token checked). The newest link wins: the one before it is closed
   * (4001), and the bot's page links again and takes it back. More than contestedReplacements of them within
   * contestedMs, and someone else holds the address: the share is stopped, and no more are made.
   */
  take(ws: WebSocket, share: Share): void {
    // First, before any frame: an error nothing listens to would take the service down, and every meeting with it.
    ws.on('error', () => {})
    try {
      if (this.over || !share.accepting || share !== this.share) return void ws.close(LINK_CLOSE.over, 'over')
      const now = (share.upgradedAt = this.now())
      share.links = share.links.filter(t => now - t < this.timing.contestedMs)
      share.links.push(now)
      const old = share.link
      // One that was refused for what it sent is no link any more, but the next counts as taking over from it.
      const takesOver = old !== null || share.refused
      share.refused = false
      const link: Link = { ws, share, have: new Set(), helloed: false, diag: false, queue: [], sending: false, now: null, heard: this.now() }
      share.link = link
      if (share.stage === 'posted') share.stage = 'linked'
      this.wire(link)
      old?.ws.close(LINK_CLOSE.replaced, 'replaced')
      if (takesOver) {
        share.replacements = share.replacements.filter(t => now - t < this.timing.contestedMs)
        share.replacements.push(now)
        // A page that reloads or lost its link replaces it once; someone else with the address makes them take turns.
        this.log(`share ${share.epoch}'s link was taken over by a newer one (${share.replacements.length} in ${Math.round(this.timing.contestedMs / 1000)} s)`)
        if (share.replacements.length > this.timing.contestedReplacements) return this.contested()
      }
      if (share.links.length > this.timing.contestedLinks) return this.contested()
      this.sendJson(link, { type: 'deck', v: 1, count: this.count, rev: this.rev })
    } catch (err) {
      this.fault('a link could not be set up', err)
      ws.terminate()
    }
  }

  private wire(link: Link): void {
    const { ws, share } = link
    let second = 0
    let inSecond = 0
    ws.on('pong', () => void (link.heard = this.now()))
    ws.on('message', (data, isBinary) => {
      try {
        if (share.link !== link) return
        link.heard = this.now()
        const s = Math.floor(link.heard / 1000)
        if (s !== second) {
          second = s
          inSecond = 0
        }
        if (++inSecond > LINK_MESSAGES_PER_SECOND) return this.refuseLink(link, 'sent more than it may')
        if (isBinary) return this.refuseLink(link, 'sent something that is not JSON')
        let msg: unknown
        try {
          msg = JSON.parse(String(data))
        } catch {
          return this.refuseLink(link, 'sent something that is not JSON')
        }
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return this.refuseLink(link, 'sent something that is not JSON')
        this.onPageMessage(link, msg as Record<string, unknown>)
      } catch (err) {
        this.fault('a message on the link failed', err)
      }
    })
    const beat = setInterval(() => {
      try {
        if (share.link !== link) return clearInterval(beat)
        if (this.now() - link.heard > this.timing.silenceMs) {
          this.log(`share ${share.epoch}'s link went quiet, so it was cut`)
          return ws.terminate()
        }
        if (ws.readyState !== WebSocket.OPEN) return
        ws.send(JSON.stringify({ type: 'hb' }))
        ws.ping()
      } catch {
        ws.terminate()
      }
    }, this.timing.heartbeatMs)
    beat.unref()
    ws.once('close', code => {
      clearInterval(beat)
      try {
        if (share.link !== link) return
        share.link = null
        if (!this.over && share === this.share && share.accepting) this.log(`share ${share.epoch}'s link closed (${code})`)
      } catch {
        // Only bookkeeping.
      }
    })
  }

  /** Closes a link for what it sent: no longer the share's, so nothing more of it is handled or logged, and soon cut. */
  private refuseLink(link: Link, why: string): void {
    const { ws, share } = link
    if (share.link === link) share.link = null
    share.refused = true
    this.log(`share ${share.epoch}'s link ${why}, so it was closed`)
    ws.close(LINK_CLOSE.refused, 'refused')
    // ws would go on reading for 30 s from a client that doesn't answer the close.
    setTimeout(() => ws.terminate(), this.timing.refuseGraceMs).unref()
  }

  /** hello, shown, framed, diag and bad: anything else is ignored. */
  private onPageMessage(link: Link, msg: Record<string, unknown>): void {
    const { share } = link
    if (msg.type === 'hello') {
      if (msg.v !== 1) return
      link.have = msg.rev === this.rev ? readHave(msg.have, this.count) : new Set()
      if (!link.helloed && share.stage === 'linked') {
        share.stage = 'hello'
        this.log(`share ${share.epoch}'s page linked up ${this.now() - share.postedAt} ms after it was asked for`)
      }
      link.helloed = true
      return this.sendView(link)
    }
    if (msg.type === 'shown') {
      const i = msg.i
      const seq = msg.seq
      if (typeof i !== 'number' || typeof seq !== 'number' || !Number.isInteger(i) || i < 0 || i >= this.count) return
      const view = this.view
      // Of an earlier show: the page may have dropped that slide since, and have been sent it again.
      if (!view || view.kind !== 'slide' || view.seq !== seq || view.i !== i) return
      link.have.add(i)
      this.misses = 0
      if (share.stage !== 'shown') {
        share.stage = 'shown'
        this.log(`share ${share.epoch} showed its first slide ${this.now() - share.postedAt} ms after it was asked for`)
      }
      if (this.state === 'requested' && share === this.share) {
        this.state = 'loaded'
        this.startWaiter?.('loaded')
      }
      const pending = this.pending
      if (pending && pending.seq === seq) {
        this.pending = null
        clearTimeout(pending.timer)
        pending.resolve('shown')
      }
      return
    }
    if (msg.type === 'diag') {
      if (link.diag) return
      link.diag = true
      const num = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v * 100) / 100 : null)
      const visibility = typeof msg.visibility === 'string' && ['visible', 'hidden', 'prerender'].includes(msg.visibility) ? msg.visibility : 'unknown'
      this.log(
        `share ${share.epoch}'s page: ${num(msg.w, 100_000)}x${num(msg.h, 100_000)}, dpr ${num(msg.dpr, 16)}, ${visibility}, ` +
          `browser ${num(msg.ua_major, 9999)}`,
      )
      return
    }
    if (msg.type === 'bad') {
      const i = msg.i
      if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= this.count) return
      link.have.delete(i)
      this.log(`share ${share.epoch}'s page could not show slide ${i + 1} of the meeting's ${this.count}`)
    }
    // framed: nothing to do, the frame is up.
  }

  /** Sends the page what it should show now: the frame, or the slide's window and the show. */
  private sendView(link: Link): void {
    const view = this.view
    if (!view || !link.helloed) return
    if (view.kind === 'frame') return this.sendJson(link, { type: 'frame', kind: view.frame, seq: view.seq })
    if (this.asking) this.sendJson(link, { type: 'questions', on: true })
    // The page drops what is not in the window, so a slide that comes back into it goes again.
    for (const i of link.have) if (!view.window.includes(i)) link.have.delete(i)
    if (link.now !== null && !view.window.includes(link.now)) link.now = null
    // The slide first, then its neighbours: never the rest.
    link.queue = view.window.filter(i => !link.have.has(i))
    this.sendJson(link, { type: 'show', i: view.i, seq: view.seq, keep: view.window })
    this.pump(link)
  }

  private sendJson(link: Link, msg: object): void {
    if (link.ws.readyState === WebSocket.OPEN) link.ws.send(JSON.stringify(msg))
  }

  /** Sends the queued slides, one after another, in pieces at the pace set. One sender per link. */
  private pump(link: Link): void {
    if (link.sending) return
    link.sending = true
    void this.send(link)
      .catch(err => this.fault('sending a slide failed', err))
      .finally(() => (link.sending = false))
  }

  private async send(link: Link): Promise<void> {
    const bytesPerMs = (this.timing.sendKbps * 1000) / 8 / 1000
    for (;;) {
      const i = link.queue.shift()
      if (i === undefined) return
      if (link.have.has(i)) continue
      const image = this.deps.images[i]
      if (!image) continue
      link.now = i
      for (let offset = 0; offset < image.length && link.now === i; offset += CHUNK_BYTES) {
        if (this.over || link.share.link !== link || link.ws.readyState !== WebSocket.OPEN) return
        while (link.ws.bufferedAmount > this.timing.bufferedMax) {
          await sleep(50)
          if (this.over || link.share.link !== link || link.ws.readyState !== WebSocket.OPEN) return
        }
        if (link.now !== i) break
        const frame = chunkFrame(i, image, offset)
        link.ws.send(frame)
        // Before the wait, in which the page may answer that it can't show it.
        if (offset + CHUNK_BYTES >= image.length) {
          link.have.add(i)
          link.now = null
        }
        await sleep(Math.ceil(frame.length / bytesPerMs))
      }
    }
  }

  // --- SlideSurface ---------------------------------------------------------------------------------------------

  /** The slides to send for a show: the slide, then the ones given (its neighbours), in range and once each. */
  private windowOf(i: number, also?: readonly number[]): number[] {
    const around = also ?? [i - 1, i + 1]
    return [...new Set([i, ...around])].filter(n => Number.isInteger(n) && n >= 0 && n < this.count)
  }

  /** No more shares in this meeting: a start would be refused. */
  get barred(): boolean {
    return this.disabled
  }

  /** How long until our own gap between two POSTs is over (ms), where that is all that holds one back; 0 when it isn't. */
  private gapLeft(): number {
    const last = this.posts.at(-1)
    if (this.over || this.disabled || last === undefined || this.posts.length >= this.timing.postsPerHour) return 0
    return Math.max(0, this.timing.postGapMs - (this.now() - last))
  }

  /** Why a POST may not go now: disabled, or our own limit. */
  private postRefusal(): 'disabled' | 'rate_limited' | '' {
    if (this.over || this.disabled) return 'disabled'
    const now = this.now()
    this.posts = this.posts.filter(t => now - t < 3_600_000)
    const last = this.posts.at(-1)
    if (last !== undefined && now - last < this.timing.postGapMs) return 'rate_limited'
    if (this.posts.length >= this.timing.postsPerHour) return 'rate_limited'
    return ''
  }

  /**
   * POSTs a new share, with a new id and token: one retry, the same request, when Recall may take it then. ambiguous: a
   * try had no answer (a network error or a timeout) or a 5xx, so Recall may have taken it even if the POST failed.
   */
  private async post(): Promise<{ share: Share; status: number; ambiguous: boolean }> {
    const share: Share = {
      epoch: ++this.epoch,
      id: randomBytes(16).toString('base64url'),
      token: randomBytes(32).toString('base64url'),
      accepting: true,
      link: null,
      upgradedAt: 0,
      replacements: [],
      links: [],
      refused: false,
      postedAt: this.now(),
      stage: 'posted',
    }
    this.share = share
    this.posts.push(this.now())
    this.changedAt = this.now()
    const url = this.deps.pageUrl(share.id, share.token)
    let status = 0
    let ambiguous = false
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        status = await this.deps.start(url)
        if (status >= 500) ambiguous = true
        break
      } catch (err) {
        status = statusOf(err)
        if (status === 0 || status >= 500) ambiguous = true
        if (attempt === 2 || !worthRetrying(err) || this.over) break
      }
    }
    this.changedAt = this.now()
    return { share, status, ambiguous }
  }

  async start(at: number, also?: readonly number[]): Promise<StartOutcome> {
    // From before any wait: a stop given while this start waits for Recall gives it up too.
    const generation = this.generation
    try {
      // Asked to try again within seconds of the last share: it waits out our gap, rather than say that the slides stay off.
      // First, so that what is stopped meanwhile is waited for below. Again when a timer is early, or a last POST was late.
      for (let gap = this.gapLeft(); gap > 0 && gap <= MAX_GAP_WAIT_MS && (this.state === 'off' || this.state === 'stopping'); gap = this.gapLeft()) {
        await sleep(gap)
        if (generation !== this.generation || this.over) {
          this.log('a share was not asked for: it was stopped first')
          return 'failed'
        }
      }
      // Recall may still hold the share a stop asked it to drop: no POST goes over it. Not for long, though: a start
      // always has an answer. A restart's own stop is waited for too: a stop since the restart began gave it up, and
      // one still under way asks for its new share once Recall takes it, so this is only a show then (below).
      if ((this.deleting || this.state === 'stopping') && !(await this.unshared()) && !this.over) {
        this.log(`a share was not asked for: ${this.by} did not take the last stop in ${Math.round(this.timing.deleteWaitMs / 1000)} s`)
        return 'failed'
      }
      if (generation !== this.generation) {
        this.log(`a share was not asked for: it was stopped while ${this.by} took the last stop`)
        return 'failed'
      }
      const refused = this.postRefusal()
      if (refused) {
        this.log(refused === 'disabled' ? 'a share was not asked for: sharing is off for this meeting' : 'a share was not asked for: too many in a short time')
        return refused
      }
      if (this.state === 'loaded' || this.state === 'requested') {
        // Already up, or being asked for: only a show.
        const shown = await this.show(at, also)
        return shown === 'shown' ? 'loaded' : 'not_loading'
      }
      this.state = 'requested'
      this.misses = 0
      this.setView(at, also)
      const { share, status, ambiguous } = await this.post()
      const ok = status >= 200 && status < 300
      if (this.over || generation !== this.generation || share !== this.share) {
        // Stopped while Recall was asked: a share it took meanwhile is stopped too, unless the bot is leaving.
        if ((ok || ambiguous) && !this.over) this.unshare()
        return 'failed'
      }
      if (!ok) {
        this.log(`share ${share.epoch}: ${status ? `${this.by} answered ${status}` : `${this.by} did not answer`}`)
        this.retire(share)
        this.state = 'off'
        // Recall may have taken it all the same: it is asked to stop it, and the next POST waits for that.
        if (ambiguous) this.unshare()
        return 'failed'
      }
      this.log(`share ${share.epoch}: ${this.by} answered ${status}`)
      const outcome = await this.loaded(share)
      if (outcome === 'loaded') return 'loaded'
      if (this.over || generation !== this.generation) return 'failed'
      this.log(`share ${share.epoch}: the page did not show its first slide in ${Math.round(this.timing.loadMs / 1000)} s (it reached ${share.stage})`)
      // Blanked and revoked at once; Recall's stop goes on in the background.
      void this.stop()
      return 'not_loading'
    } catch (err) {
      this.fault('a start failed', err)
      return 'failed'
    }
  }

  /** Resolves once the share's page has shown the current slide, or after loadMs. */
  private loaded(share: Share): Promise<StartOutcome> {
    if (this.state === 'loaded') return Promise.resolve('loaded')
    return new Promise(resolve => {
      const timer = setTimeout(() => done('not_loading'), this.timing.loadMs)
      timer.unref()
      const done = (outcome: StartOutcome) => {
        clearTimeout(timer)
        if (this.startWaiter === done) this.startWaiter = null
        resolve(share === this.share || outcome !== 'loaded' ? outcome : 'not_loading')
      }
      this.startWaiter = done
    })
  }

  /** How far a slide the page didn't show had got, for the log. */
  private sentHow(link: Link, i: number): string {
    if (link.now === i || link.queue.includes(i) || (link.have.has(i) && link.ws.bufferedAmount > 0)) return 'not all of it had been sent'
    return link.have.has(i) ? 'all of it had been sent' : 'its page could not show it'
  }

  private setView(i: number, also?: readonly number[]): number {
    const seq = ++this.seq
    this.view = { kind: 'slide', i, seq, window: this.windowOf(i, also) }
    return seq
  }

  show(i: number, also?: readonly number[]): Promise<'shown' | 'timeout'> {
    try {
      if (this.over || !Number.isInteger(i) || i < 0 || i >= this.count) return Promise.resolve('timeout')
      const seq = this.setView(i, also)
      // A show that took its place resolves now: the newer one is what counts.
      const before = this.pending
      if (before) {
        this.pending = null
        clearTimeout(before.timer)
        before.resolve('timeout')
      }
      const link = this.share?.link
      if (link) this.sendView(link)
      return new Promise(resolve => {
        const timer = setTimeout(() => this.missed(seq), this.timing.ackMs)
        timer.unref()
        this.pending = { i, seq, resolve, timer }
      })
    } catch (err) {
      this.fault('a show failed', err)
      return Promise.resolve('timeout')
    }
  }

  /**
   * A show the page did not acknowledge in time. The first in a row, with the link up: DELETE, then a new POST with a
   * new token, if our limit allows (a link that is down mends by itself). stuckAfter in a row: the share is stopped.
   */
  private missed(seq: number): void {
    try {
      const pending = this.pending
      if (!pending || pending.seq !== seq) return
      this.pending = null
      pending.resolve('timeout')
      if (this.over || this.state !== 'loaded') return
      this.misses++
      const link = this.share?.link
      this.log(`slide ${pending.i + 1} of ${this.count} was not shown in time (${this.misses} in a row): ${link ? `${this.sentHow(link, pending.i)}; the page was last heard from ${this.now() - link.heard} ms ago` : "its page's link was down"}`)
      if (this.misses >= this.timing.stuckAfter) {
        // Stopped, and said, at once: Recall's stop goes on in the background.
        void this.stop()
        this.emit('stuck')
        return
      }
      if (this.misses === 1 && this.share?.link && !this.restarting && !this.postRefusal()) void this.restart()
    } catch (err) {
      this.fault('an unacknowledged slide could not be handled', err)
    }
  }

  /**
   * DELETE, wait for Recall, then a fresh POST with a fresh id and token. Never a second POST over a live share. A DELETE
   * Recall does not take within deleteWaitMs gives the restart up: the share is stuck (narration stops, and the owner
   * hears), and the DELETE goes on in the background.
   */
  private async restart(): Promise<void> {
    this.restarting = true
    const generation = this.generation
    try {
      const old = this.share
      if (old) this.retire(old)
      this.unshare()
      const taken = await this.unshared()
      // A stop gave it up, or a start asked for a share meanwhile: never a second POST.
      if (this.over || generation !== this.generation || this.state !== 'stopping') return
      if (!taken) {
        this.log(`share ${old?.epoch ?? 0} was not restarted: ${this.by} did not take its stop in ${Math.round(this.timing.deleteWaitMs / 1000)} s`)
        this.generation++
        this.blank()
        this.emit('stuck')
        return
      }
      // The camera page may have dropped while the DELETE was on its way (camera_suspect): then no more POSTs.
      const refused = this.postRefusal()
      if (refused) {
        this.log(`a share was not asked for again: ${refused === 'disabled' ? 'sharing is off for this meeting' : 'too many in a short time'}`)
        this.state = 'off'
        this.emit('failed')
        return
      }
      this.state = 'requested'
      const { share, status, ambiguous } = await this.post()
      const ok = status >= 200 && status < 300
      if (this.over || generation !== this.generation || share !== this.share) {
        if ((ok || ambiguous) && !this.over) this.unshare()
        return
      }
      if (!ok) {
        this.log(`share ${share.epoch} (a restart): ${status ? `${this.by} answered ${status}` : `${this.by} did not answer`}`)
        this.retire(share)
        this.state = 'off'
        // Recall may have taken it all the same: it is asked to stop it, and the next POST waits for that.
        if (ambiguous) this.unshare()
        this.emit('failed')
        return
      }
      this.log(`share ${share.epoch} (a restart): ${this.by} answered ${status}`)
      // The page shows the current slide when it links up; acks count as they would.
      this.state = 'loaded'
    } catch (err) {
      this.fault('a restart failed', err)
    } finally {
      this.restarting = false
      this.settle()
    }
  }

  frame(kind: 'paused' | 'ended'): void {
    try {
      this.view = { kind: 'frame', frame: kind, seq: ++this.seq }
      const link = this.share?.link
      if (link) this.sendView(link)
    } catch (err) {
      this.fault('a frame failed', err)
    }
  }

  questions(on: boolean): void {
    try {
      this.asking = on
      const link = this.share?.link
      if (link?.helloed) this.sendJson(link, { type: 'questions', on })
    } catch (err) {
      this.fault('saying that it takes questions failed', err)
    }
  }

  /**
   * The share is stopped for this meeting at once: the page blanked, its token dead. Recall is asked to stop it too,
   * until it does, in the background: this resolves once Recall has taken the DELETE, or once its first try has not.
   */
  stop(): Promise<void> {
    try {
      this.generation++
      if (this.state === 'off' && !this.share?.accepting) return Promise.resolve()
      this.blank()
      // Recall is being asked already, and nothing was POSTed since (a POST still on its way asks again when it returns).
      if (this.deleting) {
        this.state = 'stopping'
        return Promise.resolve()
      }
      let tried: () => void = () => {}
      const first = new Promise<void>(resolve => (tried = resolve))
      return Promise.race([first, this.unshare(tried).then(() => {})])
    } catch (err) {
      console.error(`[slides] bot ${this.deps.botId}: stopping the share failed (${errorKind(err)})`)
      return Promise.resolve()
    }
  }

  close(): void {
    if (this.over) return
    this.over = true
    this.generation++
    try {
      this.blank()
    } catch {
      // Nothing more can be done for a page whose link failed.
    }
    this.state = 'off'
    const pending = this.pending
    this.pending = null
    if (pending) {
      clearTimeout(pending.timer)
      pending.resolve('timeout')
    }
    this.startWaiter?.('failed')
  }

  /** The page shows the ended frame, then its token dies and its link closes (4000: don't come back). */
  private blank(): void {
    const share = this.share
    this.view = { kind: 'frame', frame: 'ended', seq: ++this.seq }
    if (share?.link) this.sendView(share.link)
    if (share) this.retire(share)
    this.startWaiter?.('failed')
    const pending = this.pending
    if (pending) {
      this.pending = null
      clearTimeout(pending.timer)
      pending.resolve('timeout')
    }
  }

  /** A share stopped or replaced: its token opens nothing from now on, and its link is closed after what was sent. */
  private retire(share: Share): void {
    share.accepting = false
    if (share.link) {
      share.link.ws.close(LINK_CLOSE.over, 'over')
      share.link = null
    }
    if (!this.retired.includes(share)) this.retired.push(share)
    if (this.retired.length > 20) this.retired.shift()
  }

  /**
   * Asks Recall to stop the share in the background, after any stop already on its way (a POST may have reached Recall
   * since that one was sent). The share is stopped for the meeting already; this is Recall taking it down too. While it
   * runs the share is stopping, and every POST waits for it. tried runs after its first try.
   */
  private unshare(tried?: () => void): Promise<boolean> {
    this.state = 'stopping'
    const before = this.deleting
    const run: Promise<boolean> = (async () => {
      if (before) await before
      return this.deleteShare(tried)
    })()
      .catch(err => {
        console.error(`[slides] bot ${this.deps.botId}: stopping the share failed (${errorKind(err)})`)
        return false
      })
      .finally(() => {
        if (this.deleting === run) this.deleting = null
        this.settle()
      })
    this.deleting = run
    return run
  }

  /** Waits for the stops on their way, for deleteWaitMs at most: whether Recall took them. */
  private async unshared(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), this.timing.deleteWaitMs)
      timer.unref()
    })
    try {
      let deleting = this.deleting
      while (deleting) {
        if (!(await Promise.race([deleting, late]))) return false
        // One more may have been chained on meanwhile: Recall must take that one too.
        deleting = this.deleting === deleting ? null : this.deleting
      }
      return true
    } finally {
      clearTimeout(timer)
    }
  }

  /** A share that was stopping is off once Recall has taken every stop, and no restart is under way. */
  private settle(): void {
    if (this.state === 'stopping' && !this.deleting && !this.restarting) this.state = 'off'
  }

  /**
   * DELETE with exactly {"screenshare":true}, tried again until Recall takes it (or says there is none), or the meeting
   * is gone: true once Recall took it. tried runs after the first try.
   */
  private async deleteShare(tried?: () => void): Promise<boolean> {
    this.changedAt = this.now()
    for (let attempt = 0; ; attempt++) {
      let status = 0
      try {
        status = await this.deps.stop()
      } catch (err) {
        status = statusOf(err)
      }
      this.changedAt = this.now()
      if (attempt === 0) tried?.()
      if ((status >= 200 && status < 300) || status === 400 || status === 404) {
        this.log(`the share was stopped: ${this.by} answered ${status}`)
        return true
      }
      if (this.over) {
        this.log(`the share could not be stopped (${status ? `${this.by} answered ${status}` : `${this.by} did not answer`}), and the bot is leaving`)
        return false
      }
      const backoff = this.timing.deleteBackoffMs
      const wait = backoff[Math.min(attempt, backoff.length - 1)]
      if (attempt === 0 || attempt === backoff.length - 1) {
        this.log(`the share could not be stopped (${status ? `${this.by} answered ${status}` : `${this.by} did not answer`}): trying again in ${Math.round(wait / 1000)} s`)
      }
      await sleep(wait)
    }
  }

  /**
   * Someone other than the bot holds the share's address: stopped, and no more shares for this meeting. Two copies of
   * the bot's own page that each take the link back look the same from here (Gate 0's G17 checks Recall never runs two).
   */
  private contested(): void {
    this.log('the share was contested: its link was taken over again and again, so it was stopped (someone else holds its address, or the bot runs a second copy of the slides page)')
    this.disabled = true
    void this.stop()
    this.emit('contested')
  }

  /**
   * The meeting's camera page dropped. Soon after a POST or a DELETE, the share may have done it (the camera page
   * reloaded): no more POSTs for this meeting, and the owner hears of it.
   */
  cameraDropped(): void {
    try {
      if (this.disabled || this.over || !this.changedAt || this.now() - this.changedAt > this.timing.cameraSuspectMs) return
      this.disabled = true
      this.log(`the camera page dropped ${this.now() - this.changedAt} ms after a share change: no more shares for this meeting`)
      this.emit('camera_suspect')
    } catch (err) {
      this.fault('a camera drop could not be handled', err)
    }
  }

  /**
   * The meeting ended the share itself (the Teams bot of its own hears of it), taken when someone else shares now: stopped
   * here too, and the owner hears.
   */
  ended(taken = false): void {
    try {
      if (this.over || (this.state !== 'requested' && this.state !== 'loaded')) return
      this.log(`share ${this.share?.epoch ?? 0} was ended in the meeting${taken ? ', as someone else shares' : ''}, so it is stopped`)
      void this.stop()
      this.emit(taken ? 'taken' : 'failed')
    } catch (err) {
      this.fault('a share that was ended could not be handled', err)
    }
  }

  /** A fault of our own, caught: before the share was shown, it failed; after, it is stopped. Never thrown on. */
  private fault(what: string, err: unknown): void {
    console.error(`[slides] bot ${this.deps.botId}: ${what} (${errorKind(err)})`)
    try {
      if (this.over) return
      if (this.state === 'requested') {
        this.startWaiter?.('failed')
        void this.stop()
      } else if (this.state === 'loaded') {
        void this.stop()
      }
      this.emit('failed')
    } catch {
      // The share is past helping; the meeting goes on.
    }
  }

  /** For SlideShares: the page's upgrade gap, per share, from the last link that was let in (take), not merely tried. */
  allowUpgrade(share: Share): boolean {
    return this.now() - share.upgradedAt >= this.timing.upgradeGapMs
  }

  /** For SlideShares: whether this share's token is this one, in constant time. */
  static tokenIs(share: Share, token: string): boolean {
    return sameSecret(token, share.token)
  }

  static accepting(share: Share): boolean {
    return share.accepting
  }
}

/** What the routes answer with: a status, a body, a type and headers. */
export interface RouteAnswer {
  status: number
  body: string
  type: string
  headers?: Record<string, string>
  /** Whether the request had a live share's id and token. */
  known: boolean
}

/** The slides page as the service serves it: filled in and checked once, at start (src/slides/page.ts). */
export interface SlidesPage {
  html: string
  script: string
  problem: string
}

type Refusal = 'origin' | 'token' | 'stopping' | 'revoked' | 'too_fast'

/**
 * The public routes of every meeting's slide share: /slides (the page, with a live share's id and token), /slides.js
 * (its script, the same at all times) and /slides-link (its link). Without a live share's id and token, the page and the
 * link are not found, as any other path, whether or not a share is live.
 */
export class SlideShares {
  /** Each meeting's share, and the public address its page was given (the automatic tunnel's changes when it starts anew). */
  private readonly controls = new Map<ShareControl, URL | null>()
  readonly wss = new WebSocketServer({ noServer: true, maxPayload: LINK_MAX_BYTES, perMessageDeflate: false })
  private refusals: Partial<Record<Refusal, number>> = {}
  private refusalsLoggedAt = -Infinity

  constructor(
    private readonly opts: {
      publicUrl: string
      page: SlidesPage
      /** Whether the service is stopping. */
      stopping: () => boolean
      timing?: Partial<ShareTiming>
      now?: () => number
    },
  ) {}

  /** Why the slides page can't be served, or '': a meeting can't present until it is fixed. */
  get pageProblem(): string {
    return this.opts.page.problem
  }

  /** A meeting's share, answered for by these routes until it is closed (forget). */
  create({ publicUrl: base = this.opts.publicUrl, ...deps }: Omit<ShareDeps, 'pageUrl'> & { publicUrl?: string }): ShareControl {
    const control = new ShareControl({
      timing: this.opts.timing,
      now: this.opts.now,
      ...deps,
      pageUrl: (id, token) => `${base}${SLIDES_PAGE_PATH}?${new URLSearchParams({ s: id, t: token })}`,
    })
    this.controls.set(control, URL.parse(base))
    return control
  }

  /** The meeting is over: its share is closed (no Recall call), and these routes answer nothing more for it. */
  forget(control: ShareControl): void {
    control.close()
    this.controls.delete(control)
  }

  /** Every share is closed, and every link with it: the service is stopping or closing. */
  closeAll(): void {
    for (const control of this.controls.keys()) control.close()
    this.controls.clear()
    for (const ws of this.wss.clients) ws.terminate()
  }

  /** Whether any meeting has a live share: only then are the routes found. */
  get live(): boolean {
    for (const control of this.controls.keys()) if (control.live) return true
    return false
  }

  /** The share with this id, and its meeting's control, in any meeting: live or retired. */
  private find(id: string): { control: ShareControl; share: Share } | null {
    if (!id) return null
    let found: { control: ShareControl; share: Share } | null = null
    for (const control of this.controls.keys()) {
      const share = control.shareFor(id)
      if (share) found = { control, share }
    }
    return found
  }

  /** The page's headers: its script from here only, images from its own blobs, and its link on the public address only. */
  private headers(host: string): Record<string, string> {
    const csp = [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'unsafe-inline'",
      'img-src blob:',
      `connect-src wss://${host}${SLIDES_LINK_PATH}`,
      "base-uri 'none'",
      "form-action 'none'",
    ].join('; ')
    return { 'content-security-policy': csp, 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' }
  }

  /**
   * GET /slides and /slides.js, or null for any other request (and for the page without a live share's id and token): the
   * server then answers it as it always has. The script holds nothing of a meeting, so it is served whether or not a
   * share is live: when it is there says nothing.
   */
  request(method: string | undefined, url: URL): RouteAnswer | null {
    if (method !== 'GET' || (url.pathname !== SLIDES_PAGE_PATH && url.pathname !== SLIDES_SCRIPT_PATH)) return null
    const page = this.opts.page
    if (page.problem) return null
    const found = this.find(url.searchParams.get('s') ?? '')
    const host = found ? this.controls.get(found.control)?.host : ''
    const known = found !== null && ShareControl.accepting(found.share) && ShareControl.tokenIs(found.share, url.searchParams.get('t') ?? '')
    if (url.pathname === SLIDES_SCRIPT_PATH) return { status: 200, body: page.script, type: 'text/javascript', headers: { 'x-content-type-options': 'nosniff' }, known }
    if (this.opts.stopping() || !known || !host) return null
    // The page asks for its script with the share's id and token too (both base64url), so the server knows it for the
    // bot's: it sends no Referer.
    const own = `src="${SLIDES_SCRIPT_PATH}?s=${found.share.id}&amp;t=${found.share.token}"`
    return { status: 200, body: page.html.replace(`src="${SLIDES_SCRIPT_PATH}"`, () => own), type: 'text/html; charset=utf-8', headers: this.headers(host), known }
  }

  /** Counts a refusal, and logs the counts by reason at most once a minute. */
  private refused(reason: Refusal): void {
    this.refusals[reason] = (this.refusals[reason] ?? 0) + 1
    const now = (this.opts.now ?? Date.now)()
    if (now - this.refusalsLoggedAt < (this.opts.timing?.refusalsLogMs ?? TIMING.refusalsLogMs)) return
    const counts = Object.entries(this.refusals).map(([why, n]) => `${n} ${why}`).join(', ')
    console.warn(`[slides] refused slide page links: ${counts}`)
    this.refusals = {}
    this.refusalsLoggedAt = now
  }

  /**
   * The upgrade of /slides-link, or false when this is not one these routes answer (then the server refuses it as an
   * unknown path: nothing is live, or it is another path). In this order: the share exists and the token is its own (in
   * constant time; without them it is not found, as while nothing is live), the Origin is the public address's (a filter
   * for browsers, not a control), the service is not stopping, the share is not revoked, and at most one link a second for
   * it. The newest link wins.
   */
  upgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    url: URL,
    io: { handOver: () => void; refuse: (socket: Duplex, status: number, reason: string) => void },
  ): boolean {
    if (url.pathname !== SLIDES_LINK_PATH || !this.live) return false
    const refuse = (status: number, reason: string, why: Refusal) => {
      this.refused(why)
      io.refuse(socket, status, reason)
      return true
    }
    const found = this.find(url.searchParams.get('s') ?? '')
    if (!found || !ShareControl.tokenIs(found.share, url.searchParams.get('t') ?? '')) return refuse(404, 'not found', 'token')
    const origin = this.controls.get(found.control)?.origin
    if (!origin || req.headers.origin !== origin) return refuse(403, 'forbidden', 'origin')
    if (this.opts.stopping()) return refuse(503, 'the voice service is stopping', 'stopping')
    if (!ShareControl.accepting(found.share)) return refuse(403, 'forbidden', 'revoked')
    if (!found.control.allowUpgrade(found.share)) return refuse(429, 'too many connections', 'too_fast')
    io.handOver()
    // The callback runs before any other upgrade is handled, and only for a handshake that is complete: so only a link let
    // in counts for the gap. take() listens for errors before any frame can arrive.
    this.wss.handleUpgrade(req, socket, head, ws => found.control.take(ws, found.share))
    return true
  }
}
