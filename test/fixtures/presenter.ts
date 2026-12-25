// The Presenter in a real MeetingSession, with the session tests' fakes (the page's socket, Flux, the brain and the
// voice), a fake SlideSurface, and short timings: for the presenter's tests.
import { EventEmitter } from 'node:events'
import type { BrainEvent } from '../../src/brain/brain.ts'
import type { GaveUp, SessionAnswer, ToSession } from '../../src/bridge.ts'
import { SLIDES_LINES } from '../../src/consent.ts'
import { SLIDES_LABEL } from '../../src/identity.ts'
import { MeetingSession, type SessionSlides } from '../../src/pipeline/session.ts'
import type { PresentationEvent, PresenterSlide, PresenterTiming } from '../../src/slides/presenter.ts'
import { presenterSlides } from '../../src/slides/presenter.ts'
import { parseScript } from '../../src/slides/script.ts'
import type { ShareEvent, SlideSurface, StartOutcome } from '../../src/slides/surface.ts'

export class FakeSocket extends EventEmitter {
  readyState = 1
  sent: (Buffer | string)[] = []
  /** The page's controls, and when each was sent. */
  controls: { type: string; at: number }[] = []
  send(data: Buffer | string) {
    this.sent.push(data)
    if (typeof data === 'string') this.controls.push({ type: JSON.parse(data).type, at: Date.now() })
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close', 1005, Buffer.from(''))
  }
  terminate() {
    this.close()
  }
  drop() {
    this.readyState = 3
    this.emit('close', 1006, Buffer.from(''))
  }
}

export class FakeFlux extends EventEmitter {
  closed = false
  send() {}
  close() {
    if (this.closed) return
    this.closed = true
    setImmediate(() => this.emit('close', 1005, ''))
  }
  forceEndTurn() {}
  turn(event: string, transcript: string) {
    this.emit('turn', { type: 'TurnInfo', event, turn_index: 0, transcript })
  }
}

/** Stands in for the share: what was asked of it, in order, and what it answers. */
export class FakeSurface implements SlideSurface {
  state: SlideSurface['state'] = 'off'
  readonly calls: string[] = []
  startOutcome: StartOutcome = 'loaded'
  showOutcome: 'shown' | 'timeout' = 'shown'
  /** Throws or rejects on each call when set. */
  broken: 'throw' | 'reject' | null = null
  private readonly listeners = new Map<ShareEvent, (() => void)[]>()
  constructor(readonly count: number) {}
  start(at: number) {
    this.calls.push(`start ${at}`)
    return this.answer(() => {
      if (this.startOutcome === 'loaded') this.state = 'loaded'
      return this.startOutcome
    })
  }
  show(i: number) {
    this.calls.push(`show ${i}`)
    return this.answer(() => this.showOutcome)
  }
  frame(kind: string) {
    this.calls.push(`frame ${kind}`)
  }
  questions(on: boolean) {
    this.calls.push(`questions ${on ? 'on' : 'off'}`)
  }
  stop() {
    this.calls.push('stop')
    return this.answer(() => void (this.state = 'off'))
  }
  close() {
    this.calls.push('close')
    if (this.broken === 'throw') throw new Error('surface broke')
    this.state = 'off'
  }
  on(event: ShareEvent, fn: () => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn])
  }
  fire(event: ShareEvent) {
    for (const fn of this.listeners.get(event) ?? []) fn()
  }
  /** The answer, or a throw as the call is made, or a rejection, as the test says. */
  private answer<T>(value: () => T): Promise<T> {
    if (this.broken === 'throw') throw new Error('surface broke')
    if (this.broken === 'reject') return Promise.reject(new Error('surface rejected'))
    return Promise.resolve(value())
  }
}

// The test deck: five pages, page 3 excluded (not in the meeting), page 4 a backup slide.
export const SCRIPT = `---
deck: test-deck-abcdef
title: Q4 plan
---

## 1 · Welcome

Hello everyone. This is the plan.

## 2 · Pricing

Team is twelve dollars. Business is twenty-nine. Any questions so far?

## 3 · Customers
exclude: yes

## 4 · Security
on-request: yes

Here are the security details.

## 5 · Next steps

We ship in March. Thank you.
`

export const MANIFEST = {
  format: 1 as const,
  id: 'test-deck-abcdef',
  label: 'test',
  created: '2026-11-19T10:00:00Z',
  pages: 5,
  excluded: 0,
  script: null,
  slides: [1, 2, 3, 4, 5].map(n => ({
    n,
    title: ['Welcome', 'Pricing', 'Customers', 'Security', 'Next steps'][n - 1],
    pageLabel: null,
    text: '',
    file: `00${n}.webp`,
    bytes: 1,
    sha256: '0'.repeat(64),
    textHash: '0'.repeat(64),
    warnings: [],
  })),
}

export const SLIDES: PresenterSlide[] = presenterSlides(parseScript(SCRIPT).script!, MANIFEST)

export const FAST: Partial<PresenterTiming> = {
  tickMs: 5,
  leadMs: 10,
  slideQuietMs: 20,
  questionQuietMs: 40,
  followUpMs: 0,
  offerMs: 150,
  inviteMs: 300,
  questionsMs: 150,
  talkQuietMs: 40,
  carryOnWindowMs: 150,
  canSeeDelayMs: 10,
  canSeeWindowMs: 200,
  canSeeQuietMs: 40,
  pageBackMs: 20,
  voiceRetryMs: 10,
  longHoldMs: 20_000,
  heldLongMs: 400,
  qaIdleMs: 300,
}

let meetings = 0

export interface Options {
  answers?: BrainEvent[][]
  /** Lines whose voice fails, every time. */
  failing?: Set<string>
  /** ms of voice for a line: 20 unless given. */
  voice?: Record<string, number>
  slides?: false
  timing?: Partial<PresenterTiming>
  from?: number
  /** ms before a line's voice comes back from ElevenLabs: none unless given. */
  latency?: number
  /** The same, for one line: it streams live, so it can be talked over while it still goes out. */
  delay?: Record<string, number>
  /** The meeting's slides, when not the test deck's. */
  deck?: PresenterSlide[]
  /** Lines sent in ten pieces over their length (ms of voice), as the line cache and a live stream send them. */
  paced?: Set<string>
  /** Recall's chat post: at once unless given. */
  chat?: (text: string) => Promise<void>
  /** How long the window after "Alex?" stays open (ms): the session's own unless given. */
  calledWindowMs?: number
  /** The owner's session, which gives no answer unless given. */
  ask?: (signal: AbortSignal, gaveUp: (why: GaveUp) => void) => Promise<SessionAnswer | null>
  progressAfterMs?: number
}

export function start(opts: Options = {}) {
  const ws = new FakeSocket()
  const flux = new FakeFlux()
  const surface = new FakeSurface(SLIDES.length)
  const answers = [...(opts.answers ?? [])]
  const answered: string[] = []
  // What the brain was given for each answer, and what went to the owner's session.
  const inputs: any[] = []
  const asked: any[] = []
  const minutes: any[] = []
  const spoken: string[] = []
  /** When each spoken line started to go out, by its place in spoken. */
  const spokenAt: number[] = []
  const notified: ToSession[] = []
  const events: PresentationEvent[] = []
  const slides: SessionSlides | undefined =
    opts.slides === false ? undefined : { surface, slides: opts.deck ?? SLIDES, platform: 'zoom', from: opts.from, title: 'Q4 plan', timing: { ...FAST, ...opts.timing } }
  const session = new MeetingSession(ws as any, { meetingKey: `presenter-${process.pid}-${++meetings}`, botId: `bot-${meetings}` }, {
    brain: {
      async *respond(i: { latest: string }) {
        answered.push(i.latest)
        inputs.push(i)
        for (const e of answers.shift() ?? []) yield e
      },
    } as any,
    bridge: {
      ask: async (q: unknown, _ms: unknown, signal: AbortSignal, gaveUp: (why: GaveUp) => void) => {
        asked.push(q)
        return opts.ask ? opts.ask(signal, gaveUp) : null
      },
      notify: (m: ToSession) => void notified.push(m),
    } as any,
    brief: () => '',
    flux: () => flux as any,
    speak: async function* (text: string) {
      spoken.push(text)
      spokenAt.push(Date.now())
      if (opts.failing?.has(text)) throw new Error('voice failed')
      if (opts.latency) await wait(opts.latency)
      if (opts.delay?.[text]) await wait(opts.delay[text])
      const ms = opts.voice?.[text] ?? 20
      if (!opts.paced?.has(text)) {
        yield Buffer.alloc(ms * 32)
        return
      }
      for (let piece = 0; piece < 10; piece++) {
        if (piece) await wait(ms / 10)
        yield Buffer.alloc((ms / 10) * 32)
      }
    },
    recall: {
      sendChat: async (_bot: string, text: string) => opts.chat?.(text),
      leaveCall: async () => {},
      deleteMedia: async () => true,
      howBotEnded: async () => ({ kind: 'ended', sub_code: 'bot_received_leave_call' }) as const,
    },
    writeMinutes: async (input: unknown) => {
      minutes.push(input)
      return '/tmp/minutes.md'
    },
    greetDelayMs: 5,
    sttFlushMs: 0,
    leaveDelayMs: 0,
    pauseMaxMs: 60_000,
    reconnectMs: 60_000,
    ...(opts.calledWindowMs === undefined ? {} : { calledWindowMs: opts.calledWindowMs }),
    ...(opts.progressAfterMs === undefined ? {} : { progressAfterMs: opts.progressAfterMs }),
    slides,
  })
  session.presenter?.onEvent(e => void events.push(e))
  /** A line said in a quiet room: its turn starts and ends. */
  const said = (text: string) => {
    flux.turn('StartOfTurn', '')
    flux.turn('EndOfTurn', text)
  }
  const alex = () => session.transcript.lines.filter(l => l.role === 'agent' && l.speaker !== SLIDES_LABEL).map(l => l.text)
  const markers = () => session.transcript.lines.filter(l => l.speaker === SLIDES_LABEL).map(l => l.text)
  const after = (line: string) => spoken.slice(spoken.lastIndexOf(line) + 1)
  /** The line said after `line`, once both have been said. */
  const next = (line: string): string | undefined => (spoken.includes(line) ? after(line)[0] : undefined)
  return { ws, flux, surface, session, answered, inputs, asked, minutes, spoken, spokenAt, notified, events, said, alex, markers, after, next, presenter: session.presenter! }
}

export const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
export async function until(ok: () => boolean, what = 'the condition', ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await wait(5)
  }
}
export const done = (s: ReturnType<typeof start>) => {
  s.session.end()
  s.session.transcript.delete()
}

/** The consent line said, then the presentation started by the room, checked, and narrating. */
export async function narrating(s: ReturnType<typeof start>) {
  await until(() => s.session.consentDone, 'the consent line')
  s.said('Alex, start the presentation.')
  await until(() => s.spoken.includes(SLIDES_LINES.canSee), 'the check question')
  await until(() => s.presenter.current === 'narrating', 'narration')
}

/** Voices in which one sentence of the deck lasts: time to talk over it. */
export const LONG = { 'Team is twelve dollars.': 1500 }
