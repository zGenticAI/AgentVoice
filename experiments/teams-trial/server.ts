// The trial's program: serves the page on this computer only, makes the guests' short-lived Azure tokens (the Azure
// key never reaches the page), starts Chrome with a profile of its own, and saves the report.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { CommunicationIdentityClient } from '@azure/communication-identity'
import { build } from 'esbuild'
import { emptyReport, summary, type Report } from './src/report.ts'
import { FOUND } from './src/signal.ts'

const HERE = import.meta.dirname
const KIT = '@azure/communication-calling'
const CHAT_VERSION = '2025-03-15'
const SAYS = (name: string) => `Hello. I am ${name.split(/ - | \(/)[0]}, an A I assistant, and this is a test. I do not record anything. Can you hear me clearly?`

type Who = 'first' | 'second'
/** The guests' identities at Azure: one each for the whole run, deleted at the end. */
export interface Identities {
  token(who: Who, scope: 'voip' | 'chat'): Promise<{ token: string; userId: string }>
  endpoint: string
  /** Resolves to how many could not be deleted. */
  remove(): Promise<number>
}

export function azure(connection: string): Identities {
  const client = new CommunicationIdentityClient(connection)
  const users = new Map<Who, Promise<{ communicationUserId: string }>>()
  return {
    endpoint: /endpoint=([^;]+)/i.exec(connection)?.[1].replace(/\/+$/, '') ?? '',
    async token(who, scope) {
      if (!users.has(who)) users.set(who, client.createUser())
      let user
      try {
        user = await users.get(who)!
      } catch (error) {
        users.delete(who)
        throw error
      }
      const { token } = await client.getToken(user, [scope], { tokenExpiresInMinutes: 180 })
      return { token, userId: user.communicationUserId }
    },
    async remove() {
      const done = await Promise.allSettled([...users.values()].map(async user => client.deleteUser(await user)))
      users.clear()
      return done.filter(r => r.status === 'rejected').length
    },
  }
}

export interface Options {
  name: string
  link?: string
  headless?: boolean
  identities: Identities
  reports: string
  /** A test's stand-in for Microsoft's kit. */
  kit?: string
  log?: (line: string) => void
}

async function bundle(entry: string, kit?: string) {
  const out = await build({
    entryPoints: [path.join(HERE, 'page', entry)], bundle: true, write: false, format: 'esm', target: 'chrome130', logLevel: 'silent',
    alias: kit ? { [KIT]: kit } : {}, define: { global: 'globalThis' },
  })
  return Buffer.from(out.outputFiles![0].contents)
}

/** The introduction, spoken by the computer's own voice: nothing is sent anywhere for it. null when it has none. */
async function voice(name: string): Promise<Buffer | null> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-trial-voice-'))
  const file = path.join(dir, 'hello.wav')
  const run = promisify(execFile)
  try {
    if (process.platform === 'darwin') await run('say', ['-o', file, '--file-format=WAVE', '--data-format=LEI16@24000', SAYS(name)], { timeout: 20_000 })
    else await run('espeak-ng', ['-w', file, SAYS(name)], { timeout: 20_000 })
    return fs.readFileSync(file)
  } catch {
    return null
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

export async function start(options: Options) {
  const { name, headless = false, identities, log = console.log } = options
  if (!/\bAI\b/.test(name)) throw new Error('The name has to say that it is an AI: put "AI" in TRIAL_NAME.')
  const secret = randomBytes(24).toString('base64url')
  const [main, listener, hello] = await Promise.all([bundle('main.ts', options.kit), bundle('listener.ts', options.kit), voice(name)])
  const page = (file: string) => fs.readFileSync(path.join(HERE, 'page', file))
  const files: Record<string, [string, Buffer]> = {
    '/': ['text/html; charset=utf-8', page('index.html')],
    '/listener': ['text/html; charset=utf-8', Buffer.from('<!doctype html><title>Second guest</title><script type="module" src="/listener.js"></script>')],
    '/main.js': ['text/javascript', main],
    '/listener.js': ['text/javascript', listener],
    '/hear.js': ['text/javascript', page('hear.js')],
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const kit = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8')).dependencies[KIT] as string
  let report: Report = emptyReport(kit)
  let events: http.ServerResponse | undefined
  let finished: () => void
  const done = new Promise<void>(resolve => (finished = resolve))
  let closed: () => void
  const gone = new Promise<void>(resolve => (closed = resolve))

  const right = (given: unknown) => typeof given === 'string' && Buffer.byteLength(given) === secret.length && timingSafeEqual(Buffer.from(given), Buffer.from(secret))
  async function body(req: http.IncomingMessage) {
    const parts: Buffer[] = []
    let size = 0
    for await (const part of req) {
      if ((size += part.length) > 1_000_000) throw new Error('too much')
      parts.push(part)
    }
    return JSON.parse(Buffer.concat(parts).toString() || '{}')
  }
  async function chat({ what, threadId }: { what: 'write' | 'read'; threadId: string }) {
    const { token } = await identities.token('first', 'chat')
    const got = await fetch(`${identities.endpoint}/chat/threads/${encodeURIComponent(threadId)}/messages?api-version=${CHAT_VERSION}`, {
      method: what === 'write' ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(what === 'write' && { body: JSON.stringify({ content: `Hello, I am ${name}. This is a test of the meeting chat.`, senderDisplayName: name, type: 'text' }) }),
      signal: AbortSignal.timeout(15_000),
    })
    const text = await got.text()
    let answer: { error?: { code?: string }; value?: { type?: string; senderDisplayName?: string }[] } = {}
    try {
      answer = JSON.parse(text)
    } catch {}
    if (!got.ok) return `refused, HTTP ${got.status}${answer.error?.code ? ` ${String(answer.error.code).slice(0, 80)}` : ''}`
    if (what === 'write') return 'accepted: check that people see it'
    const others = (answer.value ?? []).filter(m => /text|html/i.test(m.type ?? '') && m.senderDisplayName !== name)
    return `worked, ${others.length} messages by others`
  }

  const server = http.createServer(async (req, res) => {
    const send = (status: number, type: string, content: string | Buffer) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': "frame-ancestors 'self'" })
      res.end(content)
    }
    // Another website can point a name of its own at this computer: only the page's own address is answered.
    if (req.headers.host !== `localhost:${port}`) return send(403, 'text/plain', 'no')
    const url = URL.parse(req.url ?? '/', 'http://localhost')
    if (!url) return send(400, 'text/plain', 'no')
    if (req.method === 'GET' && files[url.pathname]) return send(200, ...files[url.pathname])
    if (!right(req.headers['x-trial'] ?? url.searchParams.get('k'))) return send(403, 'text/plain', 'Open the address the terminal shows.')
    try {
      switch (`${req.method} ${url.pathname}`) {
        case 'GET /config':
          return send(200, 'application/json', JSON.stringify({ name, secondName: `${name.split(/ - | \(/)[0]}'s delay check - AI assistant (test)`, kit, headless, link: options.link ?? '', system: `${os.platform()} ${os.arch()}`, voice: Boolean(hello), report }))
        case 'GET /voice':
          return hello ? send(200, 'audio/wav', hello) : send(404, 'text/plain', 'no voice')
        case 'GET /events':
          events = res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
          res.write(': hello\n\n')
          // A window that was closed, not one that is loaded again, which is back at once.
          return void res.on('close', () => setTimeout(() => events === res && closed(), 5000).unref())
        case 'POST /token': {
          const { who } = await body(req)
          return send(200, 'application/json', JSON.stringify(await identities.token(who === 'second' ? 'second' : 'first', 'voip')))
        }
        case 'POST /chat':
          return send(200, 'application/json', JSON.stringify({ result: await chat(await body(req)) }))
        case 'POST /report':
          report = await body(req)
          fs.mkdirSync(options.reports, { recursive: true, mode: 0o700 })
          fs.writeFileSync(path.join(options.reports, `${stamp}.json`), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
          fs.writeFileSync(path.join(options.reports, `${stamp}.md`), summary(report, FOUND), { mode: 0o600 })
          return send(200, 'text/plain', 'saved')
        case 'POST /done':
          send(200, 'text/plain', 'bye')
          return finished()
        default:
          return send(404, 'text/plain', 'no')
      }
    } catch (error) {
      const { message = 'failed', code, statusCode } = error as { message?: string; code?: string; statusCode?: number }
      log(`${url.pathname}: ${message}`)
      send(502, 'text/plain', [statusCode && `Azure answered HTTP ${statusCode}`, code, message].filter(Boolean).join(': ').slice(0, 300))
    }
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  return {
    address: `http://localhost:${port}/?k=${secret}`,
    file: path.join(options.reports, `${stamp}.md`),
    /** Resolves once the page has left the meeting and saved its report. */
    done,
    /** Resolves once the page's window has been closed. */
    gone,
    report: () => report,
    /** Asks the page to leave, waits a few seconds for it, deletes the guests at Azure and stops. */
    async stop() {
      if (events && !events.destroyed) {
        events.write('event: bye\ndata: 0\n\n')
        await Promise.race([done, new Promise(resolve => setTimeout(resolve, 5000))])
      }
      const left = await Promise.race([identities.remove(), new Promise<number>(resolve => setTimeout(resolve, 5000, 1))])
      if (left) log('A test guest could not be deleted at Azure. Deleting the resource group, as README.md says, deletes it too.')
      server.close()
      server.closeAllConnections()
    },
  }
}

const CHROMES = process.platform === 'darwin'
  ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'), '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
  : ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/opt/google/chrome/chrome', '/usr/bin/microsoft-edge-stable']
export const findChrome = () => [process.env.CHROME_PATH, ...CHROMES].find(file => file && fs.existsSync(file))

/** Chrome with a new, empty profile, deleted afterwards: none of the owner's sign-ins are in it. */
export function openChrome(chrome: string, address: string, { headless = false, more = [] as string[] } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-trial-chrome-'))
  const child: ChildProcess = spawn(chrome, [
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    // The meeting's sound must not come out of this computer's speakers, where the owner's own microphone hears it.
    '--mute-audio',
    // Microsoft's kit sends no sound or picture, not even the page's own, from a computer with no microphone or camera:
    // Chrome lists pretend ones instead of the real ones, which so can't be opened at all.
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    // A covered window keeps its clocks and pictures going.
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    ...(headless ? ['--headless=new'] : []), ...more, address,
    // On its own, so that Ctrl-C reaches only this program and the guests can leave first.
  ], { stdio: 'ignore', detached: true })
  const closed = new Promise<void>(resolve => child.once('exit', () => resolve()).once('error', () => resolve()))
  return {
    closed,
    kill: () => child.kill(),
    async close() {
      child.kill()
      await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 3000))])
      // Chrome's helpers can still be writing for a moment after it has gone.
      for (let i = 0; i < 5; i++) {
        try {
          fs.rmSync(profile, { recursive: true, force: true })
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 200))
      }
      if (fs.existsSync(profile)) console.log(`Chrome's temporary profile could not be deleted: ${profile}`)
    },
  }
}

async function cli() {
  const args = process.argv.slice(2)
  const headless = args.includes('--headless')
  const link = args.find(arg => !arg.startsWith('--'))
  const connection = process.env.ACS_CONNECTION_STRING?.trim()
  // Chrome and the voice program are started from here: they have no use for the key.
  delete process.env.ACS_CONNECTION_STRING
  const fail = (line: string) => (console.error(line), process.exit(1))
  if (!connection || !/endpoint=https:\/\/[^;]+;\s*accesskey=.+/i.test(connection)) return fail('Set ACS_CONNECTION_STRING in .env, in this folder: README.md, "Set up Azure", says where it is.')
  if (headless && !link) return fail('Without a window it needs the link: npm start -- --headless "<Teams meeting link>"')
  const chrome = findChrome()
  if (!chrome) return fail('Google Chrome was not found: install it, or set CHROME_PATH in .env to its program.')
  const trial = await start({ name: process.env.TRIAL_NAME?.trim() || 'Alex - AI assistant (test)', link, headless, identities: azure(connection), reports: path.join(HERE, 'reports') })
  const browser = openChrome(chrome, trial.address, { headless })
  console.log(headless ? 'Joining without a window. Let both test guests in from Teams.' : `The trial is open in a new Chrome window. To open it again there: ${trial.address}\nTo end it, press Ctrl-C here.`)
  let stopping = 0
  const stop = async () => {
    // The same Ctrl-C can arrive twice, from the terminal and from npm. A second one, later, ends it at once.
    if (stopping) {
      if (Date.now() - stopping < 1000) return
      browser.kill()
      process.exit(1)
    }
    stopping = Date.now()
    console.log('Leaving...')
    await trial.stop()
    await browser.close()
    if (fs.existsSync(trial.file)) console.log(`The report: ${trial.file}`)
    process.exit(0)
  }
  process.on('SIGINT', stop).on('SIGTERM', stop).on('SIGHUP', stop)
  await Promise.race([browser.closed, trial.gone, headless ? trial.done : new Promise(() => {})])
  if (!stopping) await stop()
}
if (import.meta.main) await cli()
