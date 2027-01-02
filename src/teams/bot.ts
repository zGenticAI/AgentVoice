// The Teams bot (TEAMS_BOT=own): AgentVoice's own meeting bot for Microsoft Teams, in place of Recall.ai's. For each
// meeting it opens a Chrome on this computer (chrome.ts) with one page (public/teams.js), which joins as a guest through
// Microsoft's calling kit (kit.ts) and an identity of the owner's own Azure resource (azure.ts), and holds the bot page
// once it has been let in. The rest of AgentVoice sees what it sees of a Recall bot: createBot, leaveCall, sendChat, its
// screen share, how the bot left, and, where the meeting's settings ask for them, who is there and what is typed in the chat. Its page is served on this computer only, so it needs no tunnel.
// It joins openly: by the name that says it is an AI, through the lobby like anyone else. Teams may say that it is a bot,
// and an organisation may keep bots out: nothing here gets round either.
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { WORDS } from '../commands.ts'
import { joinChatMessage } from '../consent.ts'
import { type BotEnding, type BotPlan, type JoinPatience, deckSilenceTimeout } from '../recall.ts'
import { type EventKind, type RecallChatMessage, type RecallParticipantEvent, EVENT_KINDS, cleanName } from '../speakers/events.ts'
import { AzureError, type Guest, type Resource, createGuest, deleteGuest, listMessages, postMessage, readConnection } from './azure.ts'
import { Chrome, findChrome, hasScreen } from './chrome.ts'
import { KIT_MISSING, hasKit, profilesDir } from './kit.ts'

const PREFIX = 'teams-'
/** Whether a bot's id is one of these, and not Recall's, whichever run made it. */
export const isOwnBot = (botId: string): boolean => botId.startsWith(PREFIX)

/** Whether this link's meeting can be joined with it: Microsoft lets no such guest into Teams for personal use. */
export const joinsLink = (meetingUrl: string): boolean => URL.parse(meetingUrl)?.hostname.toLowerCase() !== 'teams.live.com'

// --- How it left ---------------------------------------------------------------------------------------
// Microsoft's list of the codes a call ends with (resources/troubleshooting/voice-video-calling, "call end codes"). Two of
// them were seen in a real meeting: 5000 when someone removed it, and 4097 when the meeting was ended for everyone.

/** How the kit says the call ended. */
export interface CallEnd {
  code: number
  subCode: number
  /** The bot was told to hang up. */
  asked?: boolean
}
// "Participant removed from the conversation by another participant."
const REMOVED = new Set([5000, 5300])
// The meeting ended, or this computer's connection to it did.
const ENDED = new Map([
  [4097, 'the meeting was ended for everyone'],
  [5003, 'the meeting ended'],
  [7, 'the connection was lost'],
  [3100, 'the connection failed'],
  [3101, 'the connection was lost'],
  [3111, 'the connection failed'],
  [3112, 'the connection failed'],
  [4502, 'the connection failed'],
  [4507, 'the guest token was not taken'],
  [4521, 'the page closed'],
  [301004, 'the connection failed'],
  [301005, 'the connection was lost'],
])
// "Local endpoint network issues" and "Communication Services infrastructure error", whatever the subcode.
const FAILED = new Set([490, 491, 496, 497, 498, 500, 503, 504])

/** What a call's end means for the meeting's record. A code Microsoft doesn't list, or that may be a removal, is unknown: never a guess. */
export function callEnding({ code, subCode, asked }: CallEnd): BotEnding {
  const sub_code = `Teams ${code}/${subCode}`
  if (REMOVED.has(subCode)) return { kind: 'removed', sub_code }
  if (ENDED.has(subCode)) return { kind: 'ended', sub_code: `${ENDED.get(subCode)} (${sub_code})` }
  if (asked || (code === 0 && subCode === 0)) return { kind: 'ended', sub_code: 'it left the call' }
  if (FAILED.has(code)) return { kind: 'ended', sub_code: `the call failed (${sub_code})` }
  return { kind: 'unknown', why: `Teams gave a reason that AgentVoice does not know for the end of the call, ${sub_code}` }
}

// --- When it leaves by itself --------------------------------------------------------------------------
// As Recall's bot is asked to (botRequest in src/recall.ts), so that it never sits in an empty or forgotten meeting.

/** What the bot knows of its call, for whyLeave. Times are epoch ms. */
export interface Attendance {
  askedAt: number
  admittedAt?: number
  /** People there now, itself left out. */
  people: number
  /** Someone else has been there. */
  met: boolean
  /** Since when nobody else has been there. */
  aloneSince: number
  /** When the meeting last made a sound. */
  soundAt: number
  /** How long a silence it stays for: SILENT_MS, and longer in a meeting with slides, which can have a break in it. */
  silentMs?: number
}
export const LOBBY_MS = 10 * 60_000
export const NOBODY_MS = 5 * 60_000
// Long enough for a meeting whose people all drop for a moment.
export const EMPTY_MS = 10_000
export const SILENT_MS = 15 * 60_000
export const SETTLED_MS = 10 * 60_000

/** Why the bot should leave now by itself, or ''. */
export function whyLeave(a: Attendance, now: number): string {
  if (a.admittedAt === undefined) return now - a.askedAt >= LOBBY_MS ? 'nobody let it in' : ''
  if (!a.people && !a.met) return now - a.admittedAt >= NOBODY_MS ? 'nobody else came' : ''
  if (!a.people) return now - a.aloneSince >= EMPTY_MS ? 'everyone else left' : ''
  // Counted once it has been there a while, as Recall's is.
  return now - a.admittedAt >= SETTLED_MS && now - Math.max(a.soundAt, a.admittedAt + SETTLED_MS) >= (a.silentMs ?? SILENT_MS) ? 'nobody has said anything for a while' : ''
}

// --- The bots ------------------------------------------------------------------------------------------

const LOOK_MS = 5_000
// How long its page has to film itself, and how often it may try.
const FILM_MS = 10_000
const FILM_TRIES = 5
const LEAVE_MS = 5_000
// How long howBotEnded and botLeftCall wait for the kit to say: the page's link can close a moment before its word comes.
const ENDING_MS = 10_000
// The guest is let into the meeting's chat a moment after it has joined the meeting.
const CHAT_WAITS_MS = [1_000, 3_000, 6_000]
const CHAT_ID_MS = 15_000
// How long after a notice that could not be posted it is tried again.
const NOTICE_AGAIN_MS = 30_000
// How often the chat is read: well within Azure's limit, 200 times a minute for one guest. Less and less often while it fails.
const CHAT_LOOK_MS = 1_500
const CHAT_LOOK_MAX_MS = 30_000
// What the page can say that Teams is making of the meeting (recorded in public/teams.js).
const RECORDED = new Set(['', 'recording', 'transcription', 'recording and transcription'])
// Longer than the page waits for a yes to a recording before it shares.
const SHARE_MS = 30_000

/** What a bot's meeting tells, for its session. Names and messages only where the bot's plan asks for them, and never logged. */
export type TeamsNews =
  | { person: RecallParticipantEvent }
  | { chat: RecallChatMessage }
  /** Teams itself is making a recording or a transcription of the meeting, or both, or ('') no longer is. */
  | { recorded: string }
  /** Teams has ended the bot's screen share: someone else shares now, or it may no longer. */
  | { unshared: 'taken' | 'ended' }

interface Bot extends Attendance {
  id: string
  guest: Guest
  chrome?: Chrome
  chat: string
  muted: boolean
  /** A number for everyone it has heard of, as Recall has one: by the id that the call and the chat both know them under. */
  ids: Map<string, number>
  salt: Buffer
  ending?: BotEnding
  /** Resolves with how it left, once that is known. */
  over: Promise<BotEnding>
  settle(ending: BotEnding): void
  timer?: NodeJS.Timeout
  /** Resolves once it is out of the call, its Chrome closed and its guest deleted. */
  leaving?: Promise<void>
}

/** What the kit says was wrong, by its names for it, for the end of a log line. */
const signs = (said: unknown): string => (typeof said === 'string' && /^[a-zA-Z, ]{1,200}$/.test(said) ? ` (${said})` : '')

export interface TeamsBotsOptions {
  /** ACS_CONNECTION_STRING. */
  connection: string
  botName: string
  dataDir: string
  /** CHROME_PATH, or ''. */
  chromePath?: string
  /** false: Chrome runs without a window. */
  window?: boolean
  /** The bot's window: public/teams.html on this computer only (the server's local listener, src/server.ts). */
  windowUrl(): string
  /** A bot is out of its call without having been asked to leave: the meeting ended, it was turned away, or it left by itself. */
  onOver(botId: string, why: string): void
  /** What the meeting of a bot tells besides. */
  onNews?(botId: string, news: TeamsNews): void
  /** What a test can replace. */
  fetch?: typeof fetch
  chromeOptions?: readonly string[]
  chatWaitsMs?: readonly number[]
  chatLookMs?: number
  noticeAgainMs?: number
}

export class TeamsBots {
  private readonly bots = new Map<string, Bot>()
  // How each bot that has gone left, for a session that asks a moment later: codes only.
  private readonly left = new Map<string, BotEnding>()
  private readonly resource: Resource | null

  constructor(private readonly o: TeamsBotsOptions) {
    this.resource = readConnection(o.connection)
  }

  /** Deletes what a run that was killed left: its Chrome ended with it. Only once this is the one service that runs. */
  tidy(): void {
    fs.rmSync(profilesDir(this.o.dataDir), { recursive: true, force: true })
  }

  /** Why no meeting can be joined with it, or ''. Read at each join, so a kit just downloaded needs no restart. */
  problem(): string {
    if (!this.o.connection.trim()) return `TEAMS_BOT is own, and ACS_CONNECTION_STRING is not set: put your Azure Communication Services resource's connection string in ${WORDS.envFile}, then restart the voice service (${WORDS.doc('teams-bot')}).`
    if (!this.resource) return `ACS_CONNECTION_STRING is not a connection string of an Azure Communication Services resource ("endpoint=https://...;accesskey=..."): copy it again from Settings, Keys (${WORDS.doc('teams-bot')}).`
    if (!hasKit(this.o.dataDir)) return KIT_MISSING
    if (!findChrome(this.o.chromePath)) return this.o.chromePath ? `CHROME_PATH names ${this.o.chromePath}, which is not a program.` : `Google Chrome was not found on this computer: install it, or set CHROME_PATH in ${WORDS.envFile} to its program.`
    return ''
  }

  /** Sends a bot to the meeting: resolves once it has asked to join. */
  async createBot(plan: BotPlan, { signal }: JoinPatience = {}): Promise<{ id: string }> {
    const problem = this.problem()
    if (problem) throw new Error(problem)
    const resource = this.resource as Resource
    const given = () => {
      if (signal?.aborted) throw new Error('Given up.')
    }
    const guest = await createGuest(resource, this.o.fetch).catch(err => {
      if (err instanceof AzureError && [401, 403].includes(err.status)) throw new Error(`Azure refused the key in ACS_CONNECTION_STRING (${err.status}): copy the connection string again from your resource's Settings, Keys.`)
      throw new Error(`${(err as Error).message}, so no bot was sent. Try again in a minute.`)
    })
    let settle!: (ending: BotEnding) => void
    const over = new Promise<BotEnding>(resolve => (settle = resolve))
    const now = Date.now()
    const bot: Bot = { id: `${PREFIX}${randomUUID()}`, guest, chat: '', muted: false, ids: new Map(), salt: randomBytes(32), over, settle, askedAt: now, people: 0, met: false, aloneSince: now, soundAt: now, ...(plan.slides && { silentMs: deckSilenceTimeout(plan.slides.minutes) * 1000 }) }
    this.bots.set(bot.id, bot)
    try {
      given()
      bot.chrome = await Chrome.open(
        {
          program: findChrome(this.o.chromePath),
          url: this.o.windowUrl(),
          profiles: profilesDir(this.o.dataDir),
          headless: this.o.window === false || !hasScreen(),
          hears: { name: 'agentVoiceEvent', run: event => this.heard(bot, plan, event) },
          more: this.o.chromeOptions,
        },
        'agentVoiceBot',
      )
      given()
      const wanted = { link: plan.meetingUrl, token: guest.token, name: this.o.botName, page: plan.pageUrl, names: plan.names === true }
      await bot.chrome.ask(`agentVoiceBot.join(${JSON.stringify(wanted)})`)
      given()
    } catch (err) {
      await this.leaveCall(bot.id)
      // Never the whole of what Chrome or the kit wrote, which can quote the link: its first line, without any address.
      throw new Error(`The Teams bot could not start: ${(err as Error).message.replace(/https?:\/\/\S+/g, '(link)')}`)
    }
    // Chrome closed, by the owner or by itself: the bot went with it, and nobody removed it from the meeting.
    void bot.chrome.gone.then(() => this.end(bot, { kind: 'ended', sub_code: "the bot's Chrome window closed" }))
    bot.timer = setInterval(() => {
      const why = whyLeave(bot, Date.now())
      if (!why || bot.leaving) return
      console.log(`[teams] bot ${bot.id}: ${why}, so it leaves the call`)
      void this.leaveCall(bot.id)
      this.o.onOver(bot.id, why)
    }, LOOK_MS)
    bot.timer.unref()
    return { id: bot.id }
  }

  /** The number of whoever has this id. The id itself, which can be a phone number, isn't kept. */
  private numberOf(bot: Bot, who: string): number {
    const id = createHmac('sha256', bot.salt).update(who).digest('base64')
    const known = bot.ids.get(id)
    if (known === undefined) bot.ids.set(id, bot.ids.size + 1)
    return known ?? bot.ids.size
  }

  /** What the bot's window says: what happened, and who is there where the plan asks for names, but never what was said. */
  private heard(bot: Bot, plan: BotPlan, event: Record<string, unknown>): void {
    const now = Date.now()
    switch (event.type) {
      case 'state':
        if (event.state === 'InLobby') console.log(`[teams] bot ${bot.id} is in the lobby: someone in the meeting has to let it in`)
        if (event.state !== 'Connected' || bot.admittedAt !== undefined) return
        bot.admittedAt = bot.aloneSince = now
        console.log(`[teams] bot ${bot.id} is in the meeting`)
        void this.settleIn(bot, plan)
        return
      case 'meeting': {
        const people = Number(event.people) || 0
        // Told only as something changes, so the clock starts as the last of them goes.
        if (people || bot.people) bot.aloneSince = now
        if (people) bot.met = true
        bot.people = people
        if (typeof event.chat === 'string') bot.chat = event.chat
        // Muted by someone in the meeting, or by Teams until it has agreed to a recording. Never undone against someone's wish.
        if (Boolean(event.muted) !== bot.muted) {
          bot.muted = Boolean(event.muted)
          console.log(`[teams] bot ${bot.id} ${bot.muted ? 'is muted in Teams, so nobody can hear it' : 'can be heard again'}`)
        }
        return
      }
      case 'sound':
        bot.soundAt = now
        return
      case 'recorded':
        console.log(event.on === '' ? `[teams] bot ${bot.id}: Teams has stopped recording the meeting` : `[teams] bot ${bot.id}: Teams is making a ${event.on === 'transcription' ? 'transcription' : 'recording'} of the meeting`)
        if (RECORDED.has(String(event.on))) this.o.onNews?.(bot.id, { recorded: String(event.on) })
        return
      case 'person': {
        const { kind, id, name, phone } = event
        if (!plan.names || bot.ending || typeof id !== 'string' || !id || !EVENT_KINDS.includes(kind as EventKind)) return
        // No name says nothing new about someone.
        const shown = typeof name === 'string' ? cleanName(name) || null : null
        this.o.onNews?.(bot.id, {
          person: { kind: kind as EventKind, pid: this.numberOf(bot, id), name: shown, isHost: null, platform: phone === true ? 'dial_in' : null, extra: { key: 'none', stableId: false }, emailPresent: false, at: now, rel: 0, botId: bot.id },
        })
        return
      }
      case 'unshared':
        console.log(`[teams] bot ${bot.id}: Teams has ended its screen share: ${event.others === true ? 'someone else shares now' : 'nobody else shares, so someone stopped it, or it may no longer'}${signs(event.signs)}`)
        this.o.onNews?.(bot.id, { unshared: event.others === true ? 'taken' : 'ended' })
        return
      case 'trouble':
        console.warn(`[teams] bot ${bot.id}: trouble with ${String(event.what).slice(0, 40)}: ${String(event.why).slice(0, 300)}`)
        return
      case 'ended':
        this.end(bot, callEnding({ code: Number(event.code) || 0, subCode: Number(event.subCode) || 0, asked: event.asked === true }))
    }
  }

  /** Its camera. Chrome doesn't always give a picture at once, and each try has to be asked for from here (as if clicked). */
  private async film(bot: Bot): Promise<void> {
    for (let tries = 1; !bot.leaving && !bot.ending; tries++) {
      try {
        return void (await bot.chrome?.ask('agentVoiceBot.film()', FILM_MS))
      } catch (err) {
        if (bot.leaving || bot.ending) return
        if (tries === FILM_TRIES) return console.warn(`[teams] bot ${bot.id} has no camera picture: ${(err as Error).message}`)
        await sleep(500)
      }
    }
  }

  /** Once it has been let in: its camera, and the notice in the chat. The bot page is on its way already. */
  private async settleIn(bot: Bot, plan: BotPlan): Promise<void> {
    void this.film(bot)
    const notice = joinChatMessage(undefined, undefined, { slides: Boolean(plan.slides), names: plan.names, chat: plan.chat, hand: plan.hand, actionItems: plan.actionItems, views: plan.views })
    for (const until = Date.now() + CHAT_ID_MS; !bot.chat && !bot.ending && Date.now() < until; ) await sleep(200)
    // One that got no answer may be there all the same: the chat is looked at before it is posted again.
    let unsure = false
    for (let failed = false; !bot.leaving && !bot.ending; ) {
      try {
        const there = unsure && (await listMessages(this.resource as Resource, bot.guest, bot.chat, this.o.fetch)).some(m => m.from === bot.guest.id)
        if (!there) await this.sendChat(bot.id, notice)
        if (failed) console.log(`[teams] bot ${bot.id} has posted its notice in the meeting chat now`)
        // Not before: the notice is what tells people that it reads the chat.
        if (plan.chat) void this.readChat(bot)
        return
      } catch (err) {
        if (!failed && !bot.leaving && !bot.ending) console.warn(`[teams] bot ${bot.id} could not post its notice in the meeting chat${plan.chat ? ', so it does not read the chat either' : ''}, and keeps trying: ${(err as Error).message}`)
        failed = true
        unsure ||= !!bot.chat && !(err instanceof AzureError)
      }
      await sleep(this.o.noticeAgainMs ?? NOTICE_AGAIN_MS, undefined, { ref: false })
    }
  }

  /**
   * Passes on what people type in the meeting's chat, until the bot is out of it. What is older than its
   * notice is left. Never rejects, and logs nothing of a message.
   */
  private async readChat(bot: Bot): Promise<void> {
    const every = this.o.chatLookMs ?? CHAT_LOOK_MS
    let seen: Set<string> | null = null
    let failures = 0
    while (!bot.ending && !bot.leaving) {
      try {
        const messages = await listMessages(this.resource as Resource, bot.guest, bot.chat, this.o.fetch)
        if (bot.ending || bot.leaving) return
        // The newest come first. At the first look, which can be a while after the notice: those above it.
        const notice = messages.findLastIndex(m => m.from === bot.guest.id)
        const fresh = (seen ? messages.filter(m => !seen!.has(m.id)) : messages.slice(0, Math.max(0, notice))).reverse()
        seen ??= new Set()
        for (const { id } of messages) seen.add(id)
        if (failures > CHAT_WAITS_MS.length) console.log(`[teams] bot ${bot.id} can read the meeting chat again`)
        failures = 0
        for (const m of fresh) {
          if (m.from === bot.guest.id) continue
          // As chatText knows a formatted one: by its tags, at both ends.
          const text = m.html ? `<p>${m.content}</p>` : m.content
          this.o.onNews?.(bot.id, { chat: { pid: this.numberOf(bot, m.from || `name ${m.name}`), name: cleanName(m.name) || null, text, toEveryone: true, botId: bot.id } })
        }
      } catch (err) {
        // The chat opens to the guest a little after the meeting does.
        if (++failures === CHAT_WAITS_MS.length + 1 && !bot.ending && !bot.leaving) {
          console.warn(`[teams] bot ${bot.id} can't read the meeting chat, so questions typed there go unanswered for now: ${(err as Error).message}`)
        }
      }
      await sleep(Math.min(Math.max(every, CHAT_LOOK_MAX_MS), every * 2 ** Math.max(0, failures - CHAT_WAITS_MS.length)), undefined, { ref: false })
    }
  }

  /** Shares the slides page at this address as the bot's screen: 200 once Teams has taken it, or 403. Throws when nobody knows. */
  async startShare(botId: string, address: string): Promise<number> {
    const bot = this.bots.get(botId)
    if (!bot?.chrome || bot.ending) return 404
    const refused = await bot.chrome.ask(`agentVoiceBot.share(${JSON.stringify(address)})`, SHARE_MS)
    if (!refused) return 200
    console.warn(`[teams] bot ${botId} could not share its slides: ${String(refused).replace(/https?:\/\/\S+/g, '(link)').slice(0, 300)}`)
    return 403
  }

  /** Ends the bot's screen share, and nothing else: 200, also when there was none. */
  async stopShare(botId: string): Promise<number> {
    const bot = this.bots.get(botId)
    if (!bot?.chrome || bot.ending) return 404
    await bot.chrome.ask('agentVoiceBot.unshare()', SHARE_MS)
    return 200
  }

  /** The call is over, however it ended. */
  private end(bot: Bot, ending: BotEnding): void {
    if (bot.ending) return
    bot.ending = ending
    this.left.set(bot.id, ending)
    // Its session asks within seconds.
    setTimeout(() => this.left.delete(bot.id), 10 * 60_000).unref()
    bot.settle(ending)
    if (bot.leaving) return
    console.log(`[teams] bot ${bot.id} is out of its call: ${ending.kind === 'removed' ? 'it was removed' : ending.kind === 'ended' ? ending.sub_code : ending.why}`)
    void this.leaveCall(bot.id)
    this.o.onOver(bot.id, bot.admittedAt === undefined ? 'it was not let in' : 'its call ended')
  }

  /** Gets the bot out of its call, and cleans up after it. Never rejects: a bot of an earlier run is out already. */
  leaveCall(botId: string): Promise<void> {
    const bot = this.bots.get(botId)
    if (!bot) return Promise.resolve()
    return (bot.leaving ??= (async () => {
      clearInterval(bot.timer)
      // Closing Chrome takes it out of the call too, only less politely.
      if (!bot.ending) await bot.chrome?.ask('agentVoiceBot.leave()', LEAVE_MS).catch(() => {})
      this.end(bot, { kind: 'ended', sub_code: 'it left the call' })
      await bot.chrome?.close()
      await deleteGuest(this.resource as Resource, bot.guest.id, this.o.fetch).catch(err => {
        // It is only a number, with a token that ends within a day.
        console.warn(`[teams] bot ${bot.id}: its guest identity stays in your Azure resource: ${(err as Error).message}`)
      })
      this.bots.delete(bot.id)
    })())
  }

  /** Posts in the meeting's chat, trying again for a while: the chat opens to the guest a little after the meeting does. */
  async sendChat(botId: string, message: string): Promise<void> {
    const bot = this.bots.get(botId)
    if (!bot || bot.ending) throw new Error(`bot ${botId} is not in a meeting`)
    if (!bot.chat) throw new Error('the meeting has no chat that a guest can post in')
    const waits = this.o.chatWaitsMs ?? CHAT_WAITS_MS
    for (let tries = 0; ; tries++) {
      try {
        return await postMessage(this.resource as Resource, bot.guest, bot.chat, this.o.botName, message, this.o.fetch)
      } catch (err) {
        // Not one that got no answer: the message may be there already.
        if (!(err instanceof AzureError) || tries >= waits.length || ![403, 404, 429, 503].includes(err.status)) throw err
        await sleep(waits[tries])
        if (bot.ending) throw err
      }
    }
  }

  /** How the bot left, once the kit has said so, within ms. null when it is still in the call, or nobody knows. */
  private async ending(botId: string, ms: number, signal?: AbortSignal): Promise<BotEnding | null> {
    const known = this.left.get(botId)
    const bot = this.bots.get(botId)
    if (known || !bot) return known ?? null
    const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)
    return Promise.race([bot.over, new Promise<null>(resolve => (stop.aborted ? resolve(null) : stop.addEventListener('abort', () => resolve(null), { once: true })))])
  }

  async howBotEnded(botId: string): Promise<BotEnding> {
    return (await this.ending(botId, ENDING_MS)) ?? { kind: 'unknown', why: 'the Teams bot did not say how it left the call' }
  }

  // A function of its own: the session takes it off this object before it calls it.
  readonly botLeftCall = (botId: string, { signal }: { signal?: AbortSignal } = {}): Promise<BotEnding | null> => this.ending(botId, ENDING_MS, signal)

  /** Nothing of a meeting is stored anywhere for the bot, so there is nothing to delete. */
  async deleteMedia(): Promise<boolean> {
    return true
  }
}
