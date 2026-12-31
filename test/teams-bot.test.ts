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
import { AzureError, createGuest, deleteGuest, postMessage, readConnection, signed } from '../src/teams/azure.ts'
import { type Attendance, EMPTY_MS, LOBBY_MS, NOBODY_MS, SETTLED_MS, SILENT_MS, TeamsBots, callEnding, isOwnBot, joinsLink, whyLeave } from '../src/teams/bot.ts'
import { findChrome, hasScreen } from '../src/teams/chrome.ts'
import { hasKit, kitFile, profilesDir, removeKit, teamsDir } from '../src/teams/kit.ts'

const KEY = Buffer.from('a key for the tests only').toString('base64')
const CONNECTION = `endpoint=https://acme.unitedstates.communication.azure.com/;accesskey=${KEY}`
const LINK = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0'

function folder(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-teams-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
async function until(ok: () => boolean, ms = 20_000, what = 'it'): Promise<void> {
  for (const end = Date.now() + ms; !ok(); await sleep(20)) if (Date.now() > end) throw new Error(`${what} never came`)
}

/** Azure, as far as the bot asks it: every request it was sent, and an answer. */
function azure(answers: { chat?: number[]; make?: number } = {}) {
  const asked: { method: string; url: URL; headers: Record<string, string>; body: string }[] = []
  const get = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input)
    asked.push({ method: init.method ?? 'GET', url, headers: init.headers as Record<string, string>, body: String(init.body ?? '') })
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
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
  for (const text of ['', 'endpoint=https://acme.communication.azure.com', `endpoint=http://acme.communication.azure.com;accesskey=${KEY}`, KEY]) assert.equal(readConnection(text), null, text)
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
}

async function serve(t: TestContext, teams: ServiceDeps<Session>['teams'], more: Partial<ServiceConfig> = {}) {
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
      startSession: (ws, opts) => {
        const session = new Session(ws, opts)
        sessions.push(session)
        return session
      },
      teams,
    },
  )
  await service.listen()
  t.after(() => service.close())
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
  // Its page is this computer's own, and there are no participant events, so the notice says nothing of names or the chat.
  assert.match(teams.plans[0].pageUrl, /^\/agent\?key=[\w-]+&token=[\w-]+$/)
  assert.deepEqual([teams.plans[0].eventsUrl, teams.plans[0].names, teams.plans[0].chat, teams.plans[0].hand], [undefined, undefined, undefined, true])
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
  await refused({ meetingUrl: LINK, slides: { script: 'x' } }, /can't present slides yet/)
  await refused({ meetingUrl: LINK, speaker_probe: true }, /can't run the speaker probe yet/)
  await refused({ meetingUrl: LINK, share_test: true }, /can't run the screen-share test yet/)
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

// --- With a real Chrome ---------------------------------------------------------------------------------

const CHROME = findChrome(process.env.CHROME_PATH || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : ''))
const withChrome = { skip: CHROME ? false : 'needs Google Chrome or Chromium on this computer', timeout: 90_000 }

/** The service with the real bot, and a pretend meeting that tells what it got. */
async function meeting(t: TestContext, answers: Parameters<typeof azure>[0] = {}) {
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
  t.after(() => (ear.closeAllConnections(), ear.close()))
  const cloud = azure(answers)
  const dataDir = folder(t)
  const over: string[] = []
  let service!: Awaited<ReturnType<typeof serve>>
  const bots = new TeamsBots({
    connection: CONNECTION, botName: "Alex (Sam's AI assistant)", dataDir, chromePath: CHROME, window: false,
    windowUrl: () => service.service.teamsWindowUrl,
    onOver: (id, why) => (over.push(why), service.service.teamsBotOver(id, why)),
    fetch: cloud.get, chromeOptions: ['--no-sandbox'], chatWaitsMs: [50, 50],
  })
  service = await serve(t, Object.assign(bots, { kitFile: path.join(import.meta.dirname, 'fixtures/teams-kit.js') }))
  fs.mkdirSync(teamsDir(dataDir), { recursive: true })
  fs.writeFileSync(kitFile(dataDir), '')
  const joined = async (query = '') => {
    const { status, body } = await service.join({ meetingUrl: `${LINK}?tell=${encodeURIComponent(`http://127.0.0.1:${(ear.address() as AddressInfo).port}/`)}${query}` })
    assert.equal(status, 200, JSON.stringify(body))
    const id = body.bot_id as string
    t.after(() => bots.leaveCall(id))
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

test('a camera that Teams stops slowly for the recording comes back after its yes', withChrome, async t => {
  const m = await meeting(t)
  await m.joined('&consent&later')
  await until(() => m.sessions.length === 1, 20_000, 'the page')
  m.sessions[0].ws.send(voice(1000, 2))
  await until(() => m.told.filter(e => 'camera' in e).length === 2, 20_000, 'the camera again')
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
