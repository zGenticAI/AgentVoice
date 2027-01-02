// AgentVoice's own Teams bot (TEAMS_BOT=own, src/teams/): its settings, Azure's requests, what a call's end means, when it
// leaves by itself, and the join. The last tests run the service, a real Chrome and a pretend meeting together
// (test/fixtures/teams-kit.js in the place of Microsoft's kit): nothing here ever reaches Teams or Azure.
import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket from 'ws'
import { teamsBotArgs, whatTheBotIs } from '../src/cli/teams-bot.ts'
import { teamsBotProblem, teamsBotSetting } from '../src/config.ts'
import { ensureLocalToken } from '../src/local-token.ts'
import type { SessionOptions } from '../src/pipeline/session.ts'
import type { BotPlan } from '../src/recall.ts'
import { type ServiceConfig, type ServiceDeps, type ServiceSession, createServers } from '../src/server.ts'
import { AzureError, createGuest, deleteGuest, listMessages, postMessage, readConnection, signed } from '../src/teams/azure.ts'
import type { SessionSlides } from '../src/pipeline/session.ts'
import { decksDir } from '../src/slides/deck.ts'
import { canonicalText, parseScript } from '../src/slides/script.ts'
import type { RecallChatMessage } from '../src/speakers/events.ts'
import type { SpeakerNames } from '../src/speakers/names.ts'
import { SCRIPT, writeDeck } from './fixtures/slides/deck-on-disk.ts'
import { type Attendance, EMPTY_MS, LOBBY_MS, NOBODY_MS, SETTLED_MS, SILENT_MS, TeamsBots, callEnding, isOwnBot, joinsLink, whyLeave } from '../src/teams/bot.ts'
import { Chrome, findChrome, hasScreen } from '../src/teams/chrome.ts'
import { hasKit, kitFile, profilesDir, removeKit, teamsDir } from '../src/teams/kit.ts'

const KEY = Buffer.from('a key for the tests only').toString('base64')
const CONNECTION = `endpoint=https://acme.unitedstates.communication.azure.com/;accesskey=${KEY}`
const LINK = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0'

function folder(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-teams-'))
  // One that can't be deleted stays in the temp folder: thrown, it would have the rest of the clean-up passed over, and
  // whatever that closes would keep this file from ever ending.
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch {}
  })
  return dir
}
async function until(ok: () => boolean, ms = 20_000, what = 'it'): Promise<void> {
  for (const end = Date.now() + ms; !ok(); await sleep(20)) if (Date.now() > end) throw new Error(`${what} never came`)
}

/** Azure, as far as the bot asks it: every request it was sent, and an answer. */
function azure(answers: { chat?: number[]; make?: number; read?: () => object[] | number } = {}) {
  const asked: { method: string; url: URL; headers: Record<string, string>; body: string }[] = []
  const get = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input)
    asked.push({ method: init.method ?? 'GET', url, headers: init.headers as Record<string, string>, body: String(init.body ?? '') })
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
    if (url.pathname.startsWith('/chat/') && !init.method) {
      const read = answers.read?.() ?? []
      return typeof read === 'number' ? new Response('{}', { status: read }) : Response.json({ value: read })
    }
    // 0: it took the message, and its answer was lost.
    if (url.pathname.startsWith('/chat/') && answers.chat?.[0] === 0) throw (answers.chat.shift(), new TypeError('fetch failed'))
    if (url.pathname.startsWith('/chat/')) return new Response('{"id":"1"}', { status: answers.chat?.shift() ?? 201 })
    if (answers.make) return new Response(`{"error":"${KEY}"}`, { status: answers.make })
    return Response.json({ identity: { id: '8:acs:guest_1' }, accessToken: { token: 'guest-token' } }, { status: 201 })
  }) as typeof fetch
  return { asked, get }
}

test('Teams meetings go through Recall unless TEAMS_BOT says own, and a value that is neither is a problem the service and check tell', () => {
  assert.equal(teamsBotSetting(''), 'recall')
  assert.equal(teamsBotSetting('recall'), 'recall')
  assert.equal(teamsBotSetting(' Own '), 'own')
  for (const fine of ['', 'recall', ' Own ']) assert.equal(teamsBotProblem(fine), '')
  assert.match(teamsBotProblem('yes'), /TEAMS_BOT is "yes"/)
})

test('a connection string is read, and anything else is not one', () => {
  assert.deepEqual(readConnection(CONNECTION), { endpoint: 'https://acme.unitedstates.communication.azure.com', key: KEY })
  assert.deepEqual(readConnection(`  AccessKey=${KEY}==;Endpoint=https://acme.communication.azure.com `), { endpoint: 'https://acme.communication.azure.com', key: `${KEY}==` })
  for (const text of ['', 'endpoint=https://acme.communication.azure.com', `endpoint=http://acme.communication.azure.com;accesskey=${KEY}`, KEY, 'endpoint=https://...;accesskey=...', `endpoint=https://...;accesskey=${KEY}`, 'endpoint=https://acme.communication.azure.com;accesskey=...']) assert.equal(readConnection(text), null, text)
})

test("Azure's requests are signed as its documentation has it, over the time, the host and the body", () => {
  const url = new URL('https://acme.communication.azure.com/identities?api-version=2026-09-23')
  const now = new Date('2026-12-31T10:00:00Z')
  const headers = signed('POST', url, '{"a":1}', KEY, now)
  const hash = createHash('sha256').update('{"a":1}').digest('base64')
  const text = `POST\n/identities?api-version=2026-09-23\nThu, 31 Dec 2026 10:00:00 GMT;acme.communication.azure.com;${hash}`
  assert.deepEqual(headers, {
    'x-ms-date': 'Thu, 31 Dec 2026 10:00:00 GMT',
    'x-ms-content-sha256': hash,
    authorization: `HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=${createHmac('sha256', Buffer.from(KEY, 'base64')).update(text).digest('base64')}`,
  })
})

test('a guest is made with a token to call and chat, posts as itself, and is deleted; an error quotes nothing', async () => {
  const at = readConnection(CONNECTION)!
  const { asked, get } = azure()
  const guest = await createGuest(at, get)
  assert.deepEqual(guest, { id: '8:acs:guest_1', token: 'guest-token' })
  await postMessage(at, guest, '19:meeting_abc@thread.v2', "Alex (Sam's AI assistant)", 'Hello', get)
  await deleteGuest(at, guest.id, get)
  assert.deepEqual(JSON.parse(asked[0].body), { createTokenWithScopes: ['voip', 'chat'], expiresInMinutes: 1440 })
  assert.equal(asked[1].url.pathname, '/chat/threads/19%3Ameeting_abc%40thread.v2/messages')
  assert.equal(asked[1].headers.authorization, 'Bearer guest-token')
  assert.deepEqual(JSON.parse(asked[1].body), { content: 'Hello', senderDisplayName: "Alex (Sam's AI assistant)", type: 'text' })
  assert.equal(`${asked[2].method} ${asked[2].url.pathname}`, 'DELETE /identities/8%3Aacs%3Aguest_1')
  // The key signs, and is in nothing that is sent.
  assert.doesNotMatch(JSON.stringify(asked), new RegExp(KEY))
  await assert.rejects(createGuest(at, azure({ make: 401 }).get), (err: Error) => err instanceof AzureError && err.status === 401 && !err.message.includes(KEY))
})

/** A message in the meeting chat, as Azure has it. */
const typed = (id: string, message: string, more: object = {}) => ({
  id, type: 'html', content: { message }, senderDisplayName: 'Priya', senderCommunicationIdentifier: { rawId: '8:orgid:priya' }, ...more,
})

test("the chat is read as the guest: what people wrote, without what Teams adds or what was deleted", async () => {
  const at = readConnection(CONNECTION)!
  const { asked, get } = azure({
    read: () => [
      typed('3', '<p>Alex, what is the budget?</p>'),
      typed('2', 'Hello', { type: 'text', senderCommunicationIdentifier: { communicationUser: { id: '8:acs:guest_1' } } }),
      { id: '1', type: 'participantAdded', content: {} },
      typed('0', 'gone', { deletedOn: '2027-01-01T10:00:00Z' }),
    ],
  })
  assert.deepEqual(await listMessages(at, { id: 'g', token: 'guest-token' }, '19:meeting_abc@thread.v2', get), [
    { id: '3', from: '8:orgid:priya', name: 'Priya', content: '<p>Alex, what is the budget?</p>', html: true },
    { id: '2', from: '8:acs:guest_1', name: 'Priya', content: 'Hello', html: false },
  ])
  assert.equal(asked[0].headers.authorization, 'Bearer guest-token')
  const odd = (async () => Response.json({ value: 'none' })) as unknown as typeof fetch
  assert.deepEqual(await listMessages(at, { id: 'g', token: 't' }, 'c', odd), [])
})

test('where Azure gives no chat, the guest is made for the call alone; a refused key is not tried again', async () => {
  const at = readConnection(CONNECTION)!
  const scopes: string[][] = []
  const get = (status: number) => (async (_: string, init: RequestInit = {}) => {
    const asked = JSON.parse(String(init.body)).createTokenWithScopes
    scopes.push(asked)
    return asked.includes('chat') ? new Response('{}', { status }) : Response.json({ identity: { id: 'g' }, accessToken: { token: 't' } })
  }) as typeof fetch
  assert.deepEqual(await createGuest(at, get(403)), { id: 'g', token: 't' })
  assert.deepEqual(scopes.splice(0), [['voip', 'chat'], ['voip']])
  await assert.rejects(createGuest(at, get(401)), AzureError)
  assert.equal(scopes.length, 1)
})

test("a call's end is read as a removal, as an end, or as unknown, and never as a removal on a guess", () => {
  // Both seen in a real meeting.
  assert.equal(callEnding({ code: 0, subCode: 5000 }).kind, 'removed')
  assert.equal(callEnding({ code: 0, subCode: 4097 }).kind, 'ended')
  assert.equal(callEnding({ code: 0, subCode: 5300 }).kind, 'removed')
  // Removed, even as it was asked to leave: the record goes.
  assert.equal(callEnding({ code: 0, subCode: 5000, asked: true }).kind, 'removed')
  assert.deepEqual(callEnding({ code: 0, subCode: 0, asked: true }), { kind: 'ended', sub_code: 'it left the call' })
  for (const [code, subCode] of [[410, 3100], [490, 4502], [495, 4507], [503, 1]]) assert.equal(callEnding({ code, subCode }).kind, 'ended', `${code}/${subCode}`)
  // Removed by a change of role, or ended by a server: which of the two it is can't be told.
  for (const [code, subCode] of [[0, 5317], [0, 7000], [0, 5854], [403, 10]]) assert.equal(callEnding({ code, subCode }).kind, 'unknown', `${code}/${subCode}`)
})

test('it leaves a lobby nobody opens, a meeting nobody comes to, one that has emptied, and a silent one', () => {
  const at = (more: Partial<Attendance> = {}): Attendance => ({ askedAt: 0, people: 1, met: true, aloneSince: 0, soundAt: 0, admittedAt: 0, ...more })
  assert.equal(whyLeave(at({ admittedAt: undefined }), LOBBY_MS - 1), '')
  assert.equal(whyLeave(at({ admittedAt: undefined }), LOBBY_MS), 'nobody let it in')
  assert.equal(whyLeave(at({ people: 0, met: false }), NOBODY_MS - 1), '')
  assert.equal(whyLeave(at({ people: 0, met: false }), NOBODY_MS), 'nobody else came')
  assert.equal(whyLeave(at({ people: 0, aloneSince: 60_000 }), 60_000 + EMPTY_MS - 1), '')
  assert.equal(whyLeave(at({ people: 0, aloneSince: 60_000 }), 60_000 + EMPTY_MS), 'everyone else left')
  assert.equal(whyLeave(at(), SETTLED_MS + SILENT_MS - 1), '')
  assert.equal(whyLeave(at(), SETTLED_MS + SILENT_MS), 'nobody has said anything for a while')
  assert.equal(whyLeave(at({ soundAt: SETTLED_MS + 1000 }), SETTLED_MS + SILENT_MS), '')
  // A meeting with slides can have a longer break in it.
  assert.equal(whyLeave(at({ silentMs: 2 * SILENT_MS }), SETTLED_MS + 2 * SILENT_MS - 1), '')
  assert.equal(whyLeave(at({ silentMs: 2 * SILENT_MS }), SETTLED_MS + 2 * SILENT_MS), 'nobody has said anything for a while')
})

test('its wait for an empty meeting starts as the last one goes, not as something last changed', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const bots = new TeamsBots({ connection: CONNECTION, botName: 'Alex (AI)', dataDir: folder(t), windowUrl: () => '', onOver: () => {} })
  const bot = { id: 'teams-1', askedAt: Date.now(), admittedAt: Date.now(), people: 0, met: false, aloneSince: Date.now(), soundAt: Date.now(), chat: '', muted: false }
  const hears = (people: number, muted = false) => (bots as any).heard(bot, {}, { type: 'meeting', people, chat: '', muted })
  hears(1)
  t.mock.timers.tick(5 * 60_000)
  hears(0)
  t.mock.timers.tick(EMPTY_MS - 1)
  // Something else changing doesn't start it again.
  hears(0, true)
  assert.equal(whyLeave(bot, Date.now()), '')
  t.mock.timers.tick(1)
  assert.equal(whyLeave(bot, Date.now()), 'everyone else left')
})

test('links of Teams for personal use are told from the others', () => {
  assert.equal(joinsLink(LINK), true)
  assert.equal(joinsLink('https://teams.microsoft.com/meet/123?p=abc'), true)
  assert.equal(joinsLink('https://teams.live.com/meet/123?p=abc'), false)
})

test('Chrome is found where it was named or where it usually is, and has a window only where there is a screen', t => {
  const dir = folder(t)
  const chrome = path.join(dir, 'chrome')
  fs.writeFileSync(chrome, '#!/bin/sh\n', { mode: 0o700 })
  fs.writeFileSync(path.join(dir, 'not-a-program'), '', { mode: 0o600 })
  assert.equal(findChrome('', [path.join(dir, 'none'), dir, chrome]), chrome)
  assert.equal(findChrome(path.join(dir, 'not-a-program'), [chrome]), '')
  assert.equal(findChrome('', []), '')
  assert.equal(hasScreen({}, 'linux'), false)
  assert.equal(hasScreen({ DISPLAY: ':0' }, 'linux'), true)
  assert.equal(hasScreen({}, 'darwin'), true)
})

test('the kit is the one named, with a checksum for every package, and off deletes all of it', t => {
  const lock = JSON.parse(fs.readFileSync(new URL('../src/teams/kit-lock.json', import.meta.url), 'utf8'))
  assert.equal(lock.packages[''].dependencies['@azure/communication-calling'], '2.0.0')
  for (const [name, entry] of Object.entries<{ resolved: string; integrity: string }>(lock.packages)) {
    if (!name) continue
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//, name)
    assert.match(entry.integrity, /^sha512-/, name)
  }
  const dir = folder(t)
  assert.equal(removeKit(dir), false)
  fs.mkdirSync(teamsDir(dir))
  fs.writeFileSync(kitFile(dir), '')
  assert.equal(hasKit(dir), true)
  assert.equal(removeKit(dir), true)
  assert.equal(fs.existsSync(teamsDir(dir)), false)
})

test("teams-bot's options, and what the owner is asked to agree to", () => {
  assert.deepEqual(teamsBotArgs([]), { action: 'on', yes: false })
  assert.deepEqual(teamsBotArgs(['--yes']), { action: 'on', yes: true })
  assert.deepEqual(teamsBotArgs(['status']), { action: 'status' })
  assert.deepEqual(teamsBotArgs(['off']), { action: 'off' })
  assert.ok('problem' in teamsBotArgs(['on']))
  assert.ok('problem' in teamsBotArgs(['off', 'now']))
  const said = whatTheBotIs()
  assert.match(said, /to develop\s+and test your applications/)
  assert.match(said, /npmjs\.com\/package\/@azure\/communication-calling/)
  assert.match(said, /let it in from the lobby/)
})

test('each thing that is missing is said, with what to do about it', t => {
  const dataDir = folder(t)
  const chrome = path.join(dataDir, 'chrome')
  fs.writeFileSync(chrome, '#!/bin/sh\n', { mode: 0o700 })
  const bots = (connection: string, chromePath = chrome) => new TeamsBots({ connection, chromePath, dataDir, botName: 'Alex (AI)', windowUrl: () => '', onOver: () => {} })
  assert.match(bots('').problem(), /ACS_CONNECTION_STRING is not set/)
  // Never what it holds: it may be a key pasted in the wrong shape.
  assert.match(bots(KEY).problem(), /is not a connection string/)
  assert.doesNotMatch(bots(KEY).problem(), new RegExp(KEY))
  assert.match(bots(CONNECTION).problem(), /npm run teams-bot/)
  fs.mkdirSync(teamsDir(dataDir))
  fs.writeFileSync(kitFile(dataDir), '')
  assert.match(bots(CONNECTION, '/nowhere/chrome').problem(), /CHROME_PATH names \/nowhere\/chrome/)
  assert.equal(bots(CONNECTION).problem(), '')
})

// --- The join ------------------------------------------------------------------------------------------

/** A session that hears what the page sends and can send it a voice. */
class Session implements ServiceSession {
  readonly over: Promise<void>
  private done!: () => void
  ws: WebSocket
  leftMeeting = false
  readonly heard: Buffer[] = []
  constructor(ws: WebSocket, readonly opts: SessionOptions) {
    this.over = new Promise(resolve => (this.done = resolve))
    this.ws = ws
    ws.on('message', (data, binary) => void (binary && this.heard.push(data as Buffer)))
    ws.send(JSON.stringify({ type: 'ready', sampleRate: 16000, rejoin: 'x'.repeat(32) }))
  }
  get botId() {
    return this.opts.botId
  }
  end() {
    this.ws.close(4000, 'over')
    this.done()
  }
  transcript = { recent: () => '' }
  resumes() {
    return false
  }
  attach() {}
  addToBrief() {
    return { ok: true }
  }
  postLate() {
    return null
  }
  async postChat() {
    return true
  }
  shareView() {
    return { ok: true }
  }
  whyNotAnswered() {
    return { ok: true, lines: [] }
  }
  async reachedTimeLimit() {}
  readonly typed: RecallChatMessage[] = []
  chatMessage(m: RecallChatMessage) {
    this.typed.push(m)
  }
  recorded: string[] = []
  recordedByTeams(what: string) {
    this.recorded.push(what)
  }
  slides?: SessionSlides
  names?: SpeakerNames
}

async function serve(t: TestContext, teams: ServiceDeps<Session>['teams'], more: Partial<ServiceConfig> = {}) {
  // Before the folder goes: what is run after a test runs in the order it was asked for.
  t.after(() => service.close())
  const dataDir = folder(t)
  const recalled: BotPlan[] = []
  const sessions: Session[] = []
  const service = createServers(
    {
      port: 0, host: '127.0.0.1', controlSocket: path.join(dataDir, 'control.sock'), publicUrl: '', localToken: ensureLocalToken(dataDir), dataDir, maxMeetings: 3, maxMeetingMinutes: 180,
      agentPage: '<!doctype html><body style="margin:0;background:#c81e64">AI<script type="module">import { startAgent } from "/agent.js"; startAgent({})</script>',
      ...more,
    },
    {
      createBot: async plan => (recalled.push(plan), { id: `bot-${recalled.length}` }),
      leaveCall: async () => {},
      startSession: (ws, opts, { slides, speakerNames }) => {
        const session = Object.assign(new Session(ws, opts), { slides, names: speakerNames })
        sessions.push(session)
        return session
      },
      teams,
    },
  )
  await service.listen()
  const join = (body: object) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = http.request(
        { socketPath: path.join(dataDir, 'control.sock'), method: 'POST', path: '/api/join', headers: { 'content-type': 'application/json', authorization: `Bearer ${ensureLocalToken(dataDir)}` } },
        res => {
          let text = ''
          res.on('data', c => (text += c)).on('end', () => resolve({ status: res.statusCode!, body: text.startsWith('{') ? JSON.parse(text) : text }))
        },
      )
      req.on('error', reject).end(JSON.stringify(body))
    })
  return { service, dataDir, recalled, sessions, join }
}

/** The Teams bot, as far as the service asks it. */
function pretendBots(problem = '') {
  const plans: BotPlan[] = []
  const left: string[] = []
  return {
    plans, left,
    problem: () => problem,
    createBot: async (plan: BotPlan) => (plans.push(plan), { id: `teams-${plans.length}` }),
    leaveCall: async (id: string) => void left.push(id),
    startShare: async () => 200,
    stopShare: async () => 200,
    kitFile: '/nowhere/kit.js',
  }
}

test('Teams meetings are joined with the bot of its own, with no public address, and nothing of them reaches Recall', async t => {
  const teams = pretendBots()
  const s = await serve(t, teams, { speakerNames: ['microsoft_teams'], chatQuestions: true, raiseHand: true })
  const { status, body } = await s.join({ meetingUrl: LINK })
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(s.recalled.length, 0)
  assert.equal(teams.plans.length, 1)
  // Its page is this computer's own, and it tells of names and the chat itself: there is no address for Recall's events.
  assert.match(teams.plans[0].pageUrl, /^\/agent\?key=[\w-]+&token=[\w-]+$/)
  assert.deepEqual([teams.plans[0].eventsUrl, teams.plans[0].names, teams.plans[0].chat, teams.plans[0].hand], [undefined, true, true, true])
  // Not let in: the meeting is over at once, with no wait for its page.
  s.service.teamsBotOver('teams-1', 'it was not let in')
  await until(() => teams.left.includes('teams-1'))
})

test('Zoom still goes to Recall; and without Recall, or for what the Teams bot has not got, the join says so', async t => {
  const teams = pretendBots()
  const s = await serve(t, teams, { publicUrl: 'https://assistant.example.com', speakerProbe: true })
  assert.equal((await s.join({ meetingUrl: 'https://us02web.zoom.us/j/123' })).status, 200)
  assert.deepEqual([s.recalled.length, teams.plans.length], [1, 0])
  const refused = async (body: object, why: RegExp) => assert.match(JSON.stringify((await s.join(body)).body), why)
  await refused({ meetingUrl: 'https://teams.live.com/meet/123?p=abc' }, /personal use/)
  await refused({ meetingUrl: LINK, speaker_probe: true }, /The speaker probe is for Recall\.ai's bot/)
  await refused({ meetingUrl: LINK, share_test: true }, /The screen-share test is for Recall\.ai's bot/)
  // Slides need no SLIDES_PLATFORMS here: only the script is looked at.
  const { body } = await s.join({ meetingUrl: LINK, slides: { script: 'x' } })
  assert.doesNotMatch(JSON.stringify(body), /screen-share test|SLIDES_PLATFORMS/)
  assert.equal(teams.plans.length, 0)
  const without = await serve(t, pretendBots('The kit is missing.'), { recallProblem: 'RECALL_REGION is not set.' })
  assert.match(JSON.stringify((await without.join({ meetingUrl: 'https://us02web.zoom.us/j/123' })).body), /Only Microsoft Teams meetings can be joined without Recall\.ai\. RECALL_REGION is not set/)
  assert.match(JSON.stringify((await without.join({ meetingUrl: LINK })).body), /The kit is missing/)
})

test("the bot's window is served to this computer only, by its own name, and never on the public port", async t => {
  const teams = pretendBots()
  const s = await serve(t, { ...teams, kitFile: path.join(folder(t), 'kit.js') })
  fs.writeFileSync(path.join(s.dataDir, 'kit.js'), 'kit')
  const local = new URL(s.service.teamsWindowUrl)
  assert.equal(`${local.hostname}${local.pathname}`, 'localhost/teams')
  const ask = (port: number, where: string, host = `localhost:${port}`) =>
    new Promise<number>((resolve, reject) => http.get({ host: '127.0.0.1', port, path: where, headers: { host } }, res => (res.resume(), resolve(res.statusCode!))).on('error', reject))
  assert.equal(await ask(Number(local.port), '/teams'), 200)
  assert.equal(await ask(Number(local.port), '/agent.js'), 200)
  // Not downloaded yet.
  assert.equal(await ask(Number(local.port), '/teams-kit.js'), 404)
  // A web page whose own name leads to this computer.
  assert.equal(await ask(Number(local.port), '/teams', `evil.example.com:${local.port}`), 404)
  const open = (s.service.publicServer.address() as AddressInfo).port
  for (const where of ['/teams', '/teams.js', '/teams-kit.js']) assert.equal(await ask(open, where), 404, where)
  // Without the bot there is no such listener at all.
  assert.equal((await serve(t, undefined)).service.teamsWindowUrl, '')
})

// A Chrome that answers each thing it is asked as it starts only the second time, and then tells of an event by each of its two sessions.
const HALTING = `#!${process.execPath}
const fs = require('node:fs')
const asked = new Map()
let sessions = 0
let rest = ''
const say = it => fs.writeSync(4, JSON.stringify(it) + '\\0')
fs.createReadStream(null, { fd: 3 }).on('end', () => process.exit()).on('data', data => {
  const parts = (rest + data).split('\\0')
  rest = parts.pop()
  for (const { id, method, params, sessionId } of parts.map(p => JSON.parse(p))) {
    asked.set(method, (asked.get(method) ?? 0) + 1)
    if (asked.get(method) === 1 && ['Target.getTargets', 'Runtime.addBinding'].includes(method)) continue
    if (method === 'Target.getTargets') say({ id, result: { targetInfos: [{ targetId: 't', type: 'page' }] } })
    else if (method === 'Target.attachToTarget') say({ id, result: { sessionId: 's' + ++sessions } })
    else if (method === 'Runtime.evaluate') {
      for (const s of ['s1', 's2']) say({ method: 'Runtime.bindingCalled', sessionId: s, params: { name: 'hears', payload: JSON.stringify({ from: s }) } })
      say({ id, sessionId, result: { result: { value: 'object' } } })
    } else say({ id, sessionId, result: {} })
  }
})
`

test('a Chrome that leaves what it is asked as it starts unanswered is asked again, and heard once', { timeout: 60_000 }, async t => {
  const dir = folder(t)
  const program = path.join(dir, 'chrome')
  fs.writeFileSync(program, HALTING, { mode: 0o700 })
  const heard: Record<string, unknown>[] = []
  const chrome = await Chrome.open({ program, url: 'http://localhost/', profiles: path.join(dir, 'profiles'), hears: { name: 'hears', run: event => heard.push(event) } }, 'it')
  t.after(() => chrome.close())
  assert.deepEqual(heard, [{ from: 's2' }])
})

// --- With a real Chrome ---------------------------------------------------------------------------------

const CHROME = findChrome(process.env.CHROME_PATH || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : ''))
const withChrome = { skip: CHROME ? false : 'needs Google Chrome or Chromium on this computer', timeout: 90_000 }

/** The service with the real bot, and a pretend meeting that tells what it got. */
async function meeting(t: TestContext, answers: Parameters<typeof azure>[0] = {}, more: Partial<ServiceConfig> = {}) {
  const told: Record<string, any>[] = []
  let end: [number, number] | null = null
  const ear = http.createServer((req, res) => {
    let text = ''
    req.on('data', c => (text += c)).on('end', () => {
      told.push(JSON.parse(text))
      res.writeHead(200, { 'access-control-allow-origin': '*' }).end(JSON.stringify({ end }))
    })
  })
  await new Promise<void>(resolve => ear.listen(0, '127.0.0.1', resolve))
  const ids: string[] = []
  // Before any folder is deleted: each Chrome writes in one.
  t.after(async () => {
    await Promise.all(ids.map(id => bots.leaveCall(id)))
    await service?.service.close()
    ear.closeAllConnections()
    ear.close()
  })
  const cloud = azure(answers)
  const dataDir = folder(t)
  const over: string[] = []
  let service!: Awaited<ReturnType<typeof serve>>
  const bots = new TeamsBots({
    connection: CONNECTION, botName: "Alex (Sam's AI assistant)", dataDir, chromePath: CHROME, window: false,
    windowUrl: () => service.service.teamsWindowUrl,
    onOver: (id, why) => (over.push(why), service.service.teamsBotOver(id, why)),
    onNews: (id, news) => service.service.teamsNews(id, news),
    fetch: cloud.get, chromeOptions: ['--no-sandbox'], chatWaitsMs: [50, 50], chatLookMs: 100, noticeAgainMs: 1000,
  })
  service = await serve(t, Object.assign(bots, { kitFile: path.join(import.meta.dirname, 'fixtures/teams-kit.js') }), more)
  fs.mkdirSync(teamsDir(dataDir), { recursive: true })
  fs.writeFileSync(kitFile(dataDir), '')
  const joined = async (query = '', body_: object = {}) => {
    const { status, body } = await service.join({ meetingUrl: `${LINK}?tell=${encodeURIComponent(`http://127.0.0.1:${(ear.address() as AddressInfo).port}/`)}${query}`, ...body_ })
    assert.equal(status, 200, JSON.stringify(body))
    const id = body.bot_id as string
    ids.push(id)
    return id
  }
  const got = async (what: string) => (await until(() => told.some(e => what in e), 30_000, what), told.find(e => what in e)![what])
  return { ...service, bots, cloud, told, over, joined, got, profiles: profilesDir(dataDir), endCall: (code: number, subCode: number) => (end = [code, subCode]) }
}

/** A steady note as the service sends a voice: 16 kHz PCM16. */
const voice = (hz: number, seconds: number) => Buffer.from(Int16Array.from({ length: 16000 * seconds }, (_, i) => Math.sin((2 * Math.PI * hz * i) / 16000) * 12000).buffer)
/** The note in what the page sent, by how often it crosses zero. */
function hertz(pcm: Buffer): number {
  const s = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length))
  let ups = 0
  for (let i = 1; i < s.length; i++) if (s[i - 1] < 0 && s[i] >= 0) ups++
  return (ups * 16000) / s.length
}

test('in a meeting: it hears the others, is heard and seen, posts its notice, and leaves when asked', withChrome, async t => {
  const m = await meeting(t, { chat: [403] })
  const id = await m.joined()
  assert.ok(isOwnBot(id))
  assert.deepEqual(await m.got('joined'), { name: "Alex (Sam's AI assistant)", token: 'guest-token' })
  assert.equal(m.told[0].mic, 'NotAllowedError', 'the real microphone is refused')
  assert.equal(m.told[0].devices, true, 'and yet the kit finds devices, without which it sends nothing')
  await until(() => m.sessions.length === 1, 20_000, 'the page')
  const [session] = m.sessions
  assert.equal(session.botId, id)
  await until(() => session.heard.length > 20, 20_000, 'the meeting')
  await sleep(500)
  assert.ok(Math.abs(hertz(Buffer.concat(session.heard.slice(-10))) - 440) < 15, 'the page hears the meeting, at its pitch')
  session.ws.send(voice(1000, 3))
  assert.ok(Math.abs((await m.got('voice')) - 1000) < 15, 'the meeting hears the voice, at its pitch')
  const camera = await m.got('camera')
  assert.deepEqual([camera.width, camera.height], [1280, 720])
  assert.ok(camera.pictures >= 8, `a page that doesn't move is still sent again and again (${camera.pictures})`)
  for (const [i, v] of [200, 30, 100].entries()) assert.ok(Math.abs(camera.colour[i] - v) < 25, `the meeting sees the bot page (${camera.colour})`)
  // The chat opens to the guest a moment late: the notice is tried again.
  await until(() => m.cloud.asked.filter(a => a.url.pathname.startsWith('/chat/')).length === 2, 10_000, 'the notice')
  const notice = JSON.parse(m.cloud.asked.at(-1)!.body)
  assert.match(notice.content, /AI/)
  assert.doesNotMatch(notice.content, /typed|display names/i)
  await m.bots.leaveCall(id)
  assert.deepEqual(await m.got('hungUp'), { forEveryone: false })
  assert.equal(m.cloud.asked.at(-1)!.method, 'DELETE')
  assert.deepEqual(fs.readdirSync(m.profiles), [])
  assert.deepEqual(await m.bots.howBotEnded(id), { kind: 'ended', sub_code: 'it left the call' })
  assert.deepEqual(m.over, [], 'it was asked to')
})

test('it tells who speaks and what is typed, by the names the meeting shows, and says so in its notice', withChrome, async t => {
  const chat: object[] = [typed('1', '<p>Alex, this is from before.</p>')]
  const m = await meeting(t, { read: () => chat }, { speakerNames: ['microsoft_teams'], chatQuestions: true })
  const logged: string[] = []
  for (const how of ['log', 'warn', 'error'] as const) t.mock.method(console, how, (...a: unknown[]) => void logged.push(a.join(' ')))
  await m.joined('&people')
  await until(() => m.sessions.length === 1, 20_000, 'the page')
  const [session] = m.sessions
  const notice = () => m.cloud.asked.find(a => a.method === 'POST' && a.url.pathname.startsWith('/chat/'))
  await until(() => !!notice(), 20_000, 'the notice')
  assert.match(notice()!.body, /names shown here/)
  assert.match(notice()!.body, /say or type/)
  await until(() => m.cloud.asked.filter(a => a.url.searchParams.has('maxPageSize')).length > 1, 10_000, 'the chat')
  chat.unshift(typed('3', 'mine', { senderCommunicationIdentifier: { rawId: '8:acs:guest_1' } }), typed('2', 'Alex, what is <b>the budget</b>?'))
  await until(() => session.typed.length > 0, 10_000, 'the question')
  await sleep(300)
  const { pid, ...rest } = session.typed[0]
  assert.deepEqual([session.typed.length, rest], [1, { name: 'Priya', text: '<p>Alex, what is <b>the budget</b>?</p>', toEveryone: true, botId: session.botId }])
  // Whoever types is who spoke: the one id both have.
  await until(() => session.names!.nameOf(pid) === 'Priya (Acme)', 10_000, 'the name')
  const people = [...(session.names as any).people.values()] as { label: string | null; present: boolean; spoke: { start: number; end: number | null }[] }[]
  const priya = people.find(p => p.label === 'Priya (Acme)')!
  assert.equal(priya.spoke.length, 1)
  assert.ok(priya.spoke[0].end! - priya.spoke[0].start > 100)
  // The caller has gone, and never had a number; the one in the lobby is nobody here yet, nor is one the kit gives no id.
  assert.deepEqual(people.map(p => [p.label, p.present]), [['Priya (Acme)', true], ['Phone caller 1', false]])
  assert.doesNotMatch(logged.join('\n'), /Priya|Nova|budget|5550100/)
})

test('it reads the chat only once its notice is there, which it goes on trying to post', withChrome, async t => {
  const chat: object[] = []
  const m = await meeting(t, { chat: [403, 403, 403, 500], read: () => chat }, { chatQuestions: true })
  const warned: string[] = []
  t.mock.method(console, 'warn', (...a: unknown[]) => void warned.push(a.join(' ')))
  await m.joined()
  await until(() => m.sessions.length === 1, 20_000, 'the page')
  await until(() => warned.some(w => /could not post its notice/.test(w)), 20_000, 'the warning')
  chat.unshift(typed('1', 'Alex, before anyone was told?'))
  const isRead = (a: { url: URL }) => a.url.searchParams.has('maxPageSize')
  await until(() => m.cloud.asked.some(isRead), 20_000, 'the chat')
  const before = m.cloud.asked.slice(0, m.cloud.asked.findIndex(isRead))
  assert.equal(before.filter(a => a.method === 'POST' && a.url.pathname.startsWith('/chat/')).length, 5, 'four that failed, and the notice')
  chat.unshift(typed('2', 'Alex, and now?'))
  await until(() => m.sessions[0].typed.length > 0, 10_000, 'the question')
  assert.deepEqual(m.sessions[0].typed.map(q => q.text), ['<p>Alex, and now?</p>'])
  assert.equal(warned.filter(w => /could not post its notice/.test(w)).length, 1)
})

test('a notice whose answer was lost is not posted again, and what was typed under it since is answered', withChrome, async t => {
  const mine = typed('2', 'the notice', { senderCommunicationIdentifier: { rawId: '8:acs:guest_1' } })
  const chat: object[] = [typed('1', 'Alex, from before?')]
  let fails = 3
  const m = await meeting(t, { chat: [0], read: () => (chat.length > 1 && fails-- > 0 ? 503 : chat) }, { chatQuestions: true })
  t.mock.method(console, 'warn', () => {})
  await m.joined()
  await until(() => m.sessions.length === 1, 20_000, 'the page')
  const posts = () => m.cloud.asked.filter(a => a.method === 'POST' && a.url.pathname.startsWith('/chat/')).length
  await until(() => posts() === 1, 20_000, 'the notice')
  chat.unshift(typed('3', 'Alex, and this?'), mine)
  await until(() => m.sessions[0].typed.length > 0, 20_000, 'the question')
  await sleep(300)
  assert.deepEqual(m.sessions[0].typed.map(q => q.text), ['<p>Alex, and this?</p>'])
  assert.equal(posts(), 1)
})

test('a chat that fails is read less often, said once, and read on from where it was', withChrome, async t => {
  let fails = false
  const chat: object[] = []
  const m = await meeting(t, { read: () => (fails ? 429 : chat) }, { chatQuestions: true })
  const warned: string[] = []
  t.mock.method(console, 'warn', (...a: unknown[]) => void warned.push(a.join(' ')))
  await m.joined()
  await until(() => m.sessions.length === 1, 20_000, 'the page')
  const reads = () => m.cloud.asked.filter(a => a.url.searchParams.has('maxPageSize')).length
  await until(() => reads() > 1, 20_000, 'the chat')
  fails = true
  await until(() => warned.some(w => /can't read the meeting chat/.test(w)), 10_000, 'the warning')
  chat.unshift(typed('1', 'Alex, still there?'))
  await sleep(1000)
  const before = reads()
  await sleep(500)
  assert.ok(reads() - before <= 2, 'less often')
  fails = false
  await until(() => m.sessions[0].typed.length === 1, 20_000, 'the question')
  assert.equal(warned.filter(w => /can't read/.test(w)).length, 1)
})

const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) < 25)
/** A meeting with slides, with its page there: what the meeting sees of its screen, and its session's share. */
async function presenting(t: TestContext, query = '') {
  const m = await meeting(t)
  writeDeck(decksDir(m.dataDir))
  const id = await m.joined(query, { slides: { script: canonicalText(parseScript(SCRIPT).script!) } })
  await until(() => m.sessions.length === 1, 20_000, 'the page')
  const surface = m.sessions[0].slides!.surface
  const screen = () => m.told.findLast(e => 'screen' in e)?.screen
  const sees = (i: number, colour: number[], what: string) => until(() => !!screen() && near(screen().colours[i], colour), 20_000, what)
  return { ...m, id, surface, screen, sees }
}

test('it shares its slides beside its camera, says when it takes questions, and stops', withChrome, async t => {
  const m = await presenting(t)
  await m.got('camera')
  assert.equal(await m.surface.start(0), 'loaded')
  await m.sees(0, [0x33, 0x66, 0xaa], 'the first slide')
  assert.deepEqual([m.screen().width, m.screen().height], [1280, 720])
  assert.ok(m.screen().pictures >= 3, `a slide that stands still is sent again and again (${m.screen().pictures})`)
  assert.equal(m.told.findLast(e => 'cameras' in e)!.cameras, 2, 'its camera stays on')
  assert.equal(await m.surface.show(1), 'shown')
  await m.sees(0, [0xaa, 0x33, 0x66], 'the second')
  m.surface.questions(true)
  await until(() => !near(m.screen().colours[2], [0xaa, 0x33, 0x66]), 10_000, 'that it takes questions')
  assert.ok(near(m.screen().colours[1], [0xaa, 0x33, 0x66]))
  m.surface.frame('paused')
  await m.sees(1, [0x0b, 0x0d, 0x12], 'the pause')
  await m.surface.stop()
  await m.got('stoppedSharing')
  assert.equal(m.surface.state, 'off')
  assert.equal(m.told.filter(e => 'camera' in e).length, 1, 'its camera was never off')
  const notice = m.cloud.asked.find(a => a.method === 'POST' && a.url.pathname.startsWith('/chat/'))!
  assert.match(notice.body, /present slides/)
})

test('a meeting that lets it share nothing says so to its session, and the log says why', withChrome, async t => {
  const m = await presenting(t, '&noshare')
  const warned: string[] = []
  t.mock.method(console, 'warn', (...a: unknown[]) => void warned.push(a.join(' ')))
  assert.equal(await m.surface.start(0), 'failed')
  assert.equal(m.surface.state, 'off')
  assert.match(warned.join('\n'), /could not share its slides: the meeting doesn't let it share its screen \(RoleRestricted\)/)
  assert.equal(m.told.some(e => 'screen' in e), false)
})

for (const [what, query, event, said] of [
  ['someone takes over', '&taken', 'taken', /Teams has ended its screen share: someone else shares now \(networkReconnect\)/],
  ['someone takes over, which Teams says late,', '&dropped', 'taken', /Teams has ended its screen share: someone else shares now/],
  ['Teams ends with nobody else sharing', '&dropped=never', 'failed', /nobody else shares, so someone stopped it, or it may no longer/],
] as const)
  test(`a share that ${what} is over for its session too, and never comes back by itself`, withChrome, async t => {
    const m = await presenting(t, query)
    const logged: string[] = []
    t.mock.method(console, 'log', (...a: unknown[]) => void logged.push(a.join(' ')))
    const told: string[] = []
    for (const e of ['taken', 'failed'] as const) m.surface.on(e, () => told.push(e))
    assert.equal(await m.surface.start(0), 'loaded')
    await until(() => told.length === 1, 15_000, 'the end')
    await until(() => m.surface.state === 'off', 5000, 'the stop')
    assert.deepEqual(told, [event])
    assert.match(logged.join('\n'), said)
    const seen = m.told.filter(e => 'screen' in e).length
    await sleep(3000)
    assert.ok(m.told.filter(e => 'screen' in e).length <= seen + 1, 'nothing more of it is seen')
  })

for (const [what, query] of [['', ''], [', also when Teams ends it before it says that it records', '&early']])
  test(`a share that Teams ends for a recording goes on after its yes${what}, and its session hears of the recording`, withChrome, async t => {
    const m = await presenting(t, `&consent&shared${query}`)
    let failed = 0
    m.surface.on('failed', () => failed++)
    assert.equal(await m.surface.start(0), 'loaded')
    await m.got('consent')
    await until(() => m.told.filter(e => 'shareAgain' in e).length === 1, 20_000, 'the share again')
    await sleep(3000)
    assert.deepEqual([failed, m.surface.state], [0, 'loaded'])
    assert.deepEqual(m.sessions[0].recorded, ['recording'])
  })

test('a share that could not be ended is ended again', withChrome, async t => {
  const m = await presenting(t, '&stuck')
  assert.equal(await m.surface.start(0), 'loaded')
  await m.surface.stop()
  await m.got('stoppedSharing')
})

test('removed by someone: the session is told so, and everything is cleaned up', withChrome, async t => {
  const m = await meeting(t)
  const id = await m.joined()
  await until(() => m.sessions.length === 1, 20_000, 'the page')
  const closed = new Promise(resolve => m.sessions[0].ws.once('close', resolve))
  m.sessions[0].ws.send(voice(1000, 2))
  m.endCall(0, 5000)
  await closed
  assert.deepEqual(await m.bots.botLeftCall(id), { kind: 'removed', sub_code: 'Teams 0/5000' })
  await until(() => m.cloud.asked.some(a => a.method === 'DELETE'), 10_000, 'the clean-up')
  assert.deepEqual(m.over, ['its call ended'])
})

test('where the meeting asks everyone to agree to its recording, it agrees for itself and is heard again', withChrome, async t => {
  const m = await meeting(t)
  await m.joined('&consent')
  await m.got('consent')
  await until(() => m.sessions.length === 1, 20_000, 'the page')
  m.sessions[0].ws.send(voice(1000, 2))
  await until(() => m.told.some(e => e.muted === false), 15_000, 'its voice')
  assert.equal(m.told.filter(e => 'consent' in e).length, 1)
})

test('a yes to the recording that fails is given again, until it is heard', withChrome, async t => {
  const m = await meeting(t)
  await m.joined('&consent&stubborn')
  await until(() => m.sessions.length === 1, 20_000, 'the page')
  m.sessions[0].ws.send(voice(1000, 2))
  await until(() => m.told.some(e => e.muted === false), 20_000, 'its voice')
  assert.equal(m.told.filter(e => 'consent' in e).length, 2)
})

test('muted by someone long before the recording, it agrees and stays muted', withChrome, async t => {
  const m = await meeting(t)
  await m.joined('&consent&silenced')
  await m.got('consent')
  await sleep(2000)
  assert.ok(m.told.filter(e => 'muted' in e).every(e => e.muted === true))
  assert.equal(m.told.filter(e => 'consent' in e).length, 1)
})

test('a window that Chrome gives no picture of is filmed again', withChrome, async t => {
  const m = await meeting(t)
  const id = await m.joined('&frozen')
  const camera = await m.got('camera')
  for (const [i, v] of [200, 30, 100].entries()) assert.ok(Math.abs(camera.colour[i] - v) < 25, `the meeting sees the bot page (${camera.colour})`)
  await m.bots.leaveCall(id)
})

test('a camera that Teams stops slowly for the recording comes back after its yes', withChrome, async t => {
  const m = await meeting(t)
  await m.joined('&consent&later')
  await until(() => m.sessions.length === 1, 20_000, 'the page')
  m.sessions[0].ws.send(voice(1000, 2))
  await until(() => m.told.filter(e => 'camera' in e).length === 2, 30_000, 'the camera again')
  await until(() => m.told.findLast(e => 'muted' in e)?.muted === false, 10_000, 'its voice')
})

test('a camera it may not have never has it undo a mute', withChrome, async t => {
  const m = await meeting(t)
  await m.joined('&consent&nocamera')
  await until(() => m.sessions.length === 1, 20_000, 'the page')
  m.sessions[0].ws.send(voice(1000, 2))
  const heard = () => m.told.filter(e => 'muted' in e).map(e => e.muted)
  await until(() => heard().includes(false) && heard().at(-1) === true, 20_000, 'the mute')
  const before = heard().length
  await sleep(6500)
  assert.ok(heard().length > before && heard().slice(before).every(muted => muted))
})

test('after a dropped network it hears the meeting again, though the kit gives the same stream object', withChrome, async t => {
  const m = await meeting(t)
  await m.joined('&anew')
  await until(() => m.sessions.length === 1, 20_000, 'the page')
  const { heard } = m.sessions[0]
  await until(() => heard.length > 10 && Math.abs(hertz(Buffer.concat(heard.slice(-10))) - 660) < 15, 20_000, 'the new sound')
})

test('its page crashing, or its window closing while Chrome stays, is the end of its call', withChrome, async t => {
  const m = await meeting(t)
  for (const how of ['Page.crash', 'close']) {
    const id = await m.joined()
    await until(() => m.sessions.length === m.over.length + 1, 20_000, 'the page')
    const { chrome } = (m.bots as any).bots.get(id)
    const before = m.over.length
    if (how === 'close') void chrome.ask('window.close()').catch(() => {})
    else void chrome.send(how).catch(() => {})
    await until(() => m.over.length > before, 5000, `the end after ${how}`)
    assert.deepEqual(await m.bots.howBotEnded(id), { kind: 'ended', sub_code: "the bot's Chrome window closed" })
  }
})

test('turned away in the lobby, or with its Chrome closed, the meeting is over and nothing is left', withChrome, async t => {
  const m = await meeting(t)
  await m.joined('&refuse')
  await until(() => m.over.length === 1, 20_000, 'the end')
  assert.deepEqual(m.over, ['it was not let in'])
  assert.equal(m.sessions.length, 0)
  await until(() => m.cloud.asked.some(a => a.method === 'DELETE') && !fs.readdirSync(m.profiles).length, 10_000, 'the clean-up')
})

test('a join that Azure refuses starts no Chrome, and says why without the key', withChrome, async t => {
  const m = await meeting(t, { make: 401 })
  const { status, body } = await m.join({ meetingUrl: LINK })
  assert.notEqual(status, 200)
  assert.match(JSON.stringify(body), /Azure refused the key in ACS_CONNECTION_STRING \(401\)/)
  assert.doesNotMatch(JSON.stringify(body), new RegExp(KEY))
  assert.equal(fs.existsSync(m.profiles), false)
})
