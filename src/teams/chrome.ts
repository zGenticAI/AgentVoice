// The Chrome the Teams bot runs in (src/teams/bot.ts): one for each meeting, with an empty profile of its own, so none of
// the owner's sign-ins are in it. It is steered through a pipe only this process holds (Chrome's --remote-debugging-pipe):
// no port is opened for it, and Chrome ends by itself once the pipe closes, so none is left in a meeting when the voice
// service is killed.
import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'

const CHROMES =
  process.platform === 'darwin'
    ? ['Google Chrome', 'Microsoft Edge', 'Chromium'].flatMap(name => ['/Applications', path.join(os.homedir(), 'Applications')].map(dir => `${dir}/${name}.app/Contents/MacOS/${name}`))
    : ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/opt/google/chrome/chrome', '/usr/bin/microsoft-edge-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']

/** The Chrome to use: CHROME_PATH's, or one in its usual place. '' when there is none. */
export function findChrome(named = '', places: readonly string[] = CHROMES): string {
  return (named ? [named] : places).find(file => {
    try {
      fs.accessSync(file, fs.constants.X_OK)
      return fs.statSync(file).isFile()
    } catch {
      return false
    }
  }) ?? ''
}

// What Chrome is given of this process's environment: never a key.
const PASSED = ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy']

/** Whether this computer can show a window: a server usually can't, and Chrome then runs without one. */
export const hasScreen = (env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): boolean =>
  platform === 'darwin' || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)

export interface ChromeOptions {
  program: string
  /** The page it opens, in a window with nothing else in it. */
  url: string
  /** The folder its profile is made in, and deleted from. */
  profiles: string
  headless?: boolean
  /** What the page says through this function of its window (JSON), with what it said. */
  hears: { name: string; run(event: Record<string, unknown>): void }
  /** More of Chrome's own options, for a test. */
  more?: readonly string[]
}

// The first Chrome after a computer starts can take long, more so on a busy one.
const START_MS = 60_000
// What it is asked as it starts can go unanswered for good: it is asked again after this.
const AGAIN_MS = 5_000
const CALL_MS = 30_000
const CLOSE_MS = 3_000

interface Reply {
  id?: number
  method?: string
  sessionId?: string
  params?: { name?: string; payload?: string; sessionId?: string }
  result?: { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } }; targetInfos?: { targetId: string; type: string }[]; sessionId?: string }
  error?: { message?: string }
}

export class Chrome {
  /** Resolves once it has gone, however it went. */
  readonly gone: Promise<void>
  private readonly child: ChildProcess
  private readonly profile: string
  private readonly waiting = new Map<number, (reply: Reply) => void>()
  private readonly hears: ChromeOptions['hears']
  private session = ''
  private last = 0
  private over = false

  /** Starts it, and resolves once its page has made `object` in its window. */
  static async open(options: ChromeOptions, object: string): Promise<Chrome> {
    const chrome = new Chrome(options)
    try {
      await chrome.attach(object)
      return chrome
    } catch (err) {
      await chrome.close()
      throw err
    }
  }

  private constructor({ program, url, profiles, headless, hears, more = [] }: ChromeOptions) {
    this.hears = hears
    fs.mkdirSync(profiles, { recursive: true, mode: 0o700 })
    this.profile = fs.mkdtempSync(path.join(profiles, 'chrome-'))
    this.child = spawn(
      program,
      [
        `--user-data-dir=${this.profile}`,
        '--remote-debugging-pipe',
        '--no-first-run',
        '--no-default-browser-check',
        // The meeting's sound must not come out of this computer's speakers, where the owner's own microphone hears it.
        '--mute-audio',
        // Microsoft's kit sends no sound or picture, not even the page's own, from a computer with no microphone or camera:
        // Chrome lists pretend ones instead of the real ones, which so can't be opened at all.
        '--use-fake-device-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
        // The page films its own window, with nobody there to pick it.
        '--auto-accept-this-tab-capture',
        // A covered window keeps its clocks and pictures going.
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        // Its page is on 127.0.0.1 alone: never what another program may have at the same port of ::1, which localhost is too.
        '--host-resolver-rules=MAP localhost 127.0.0.1',
        // What is left of it below its title bar, and the bar that says it is being filmed, is about 1280 by 720.
        '--window-size=1280,800',
        ...(headless ? ['--headless=new'] : []),
        ...more,
        `--app=${url}`,
      ],
      {
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
        env: Object.fromEntries(PASSED.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])),
        // On its own, so that a Ctrl-C reaches only the voice service, and the bot can leave first.
        detached: true,
      },
    )
    this.gone = new Promise(resolve => this.child.once('exit', () => resolve()).once('error', () => resolve()))
    void this.gone.then(() => {
      this.over = true
      for (const answer of this.waiting.values()) answer({ error: { message: 'Chrome has closed' } })
      this.waiting.clear()
    })
    let rest = Buffer.alloc(0)
    const from = this.child.stdio[4] as Readable
    // A pipe that breaks as Chrome goes is told by its exit.
    from.on('error', () => {})
    ;(this.child.stdio[3] as Writable).on('error', () => {})
    from.on('data', (data: Buffer) => {
      rest = Buffer.concat([rest, data])
      for (let end = rest.indexOf(0); end >= 0; end = rest.indexOf(0)) {
        const text = rest.subarray(0, end).toString()
        rest = rest.subarray(end + 1)
        this.take(JSON.parse(text) as Reply)
      }
    })
  }

  private take(reply: Reply): void {
    if (reply.id !== undefined) {
      this.waiting.get(reply.id)?.(reply)
      this.waiting.delete(reply.id)
    } else if (reply.method === 'Runtime.bindingCalled' && reply.params?.name === this.hears.name && reply.sessionId === this.session) {
      let event: unknown
      try {
        event = JSON.parse(reply.params.payload ?? '')
      } catch {
        return
      }
      if (event && typeof event === 'object') this.hears.run(event as Record<string, unknown>)
    } else if (reply.method === 'Inspector.targetCrashed' || (reply.method === 'Target.detachedFromTarget' && reply.params?.sessionId === this.session)) {
      // Its page has crashed, or its window was closed: the call went with it, but Chrome itself can stay (it does on a Mac).
      this.child.kill()
    }
  }

  private send(method: string, params: object = {}, ms = CALL_MS): Promise<NonNullable<Reply['result']>> {
    if (this.over) return Promise.reject(new Error('Chrome has closed'))
    const id = ++this.last
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => (this.waiting.delete(id), reject(new Error(`Chrome did not answer in time (${method})`))), ms)
      this.waiting.set(id, reply => {
        clearTimeout(timer)
        if (reply.error) reject(new Error(reply.error.message ?? 'Chrome refused'))
        else resolve(reply.result ?? {})
      })
      ;(this.child.stdio[3] as Writable).write(`${JSON.stringify({ id, method, params, ...(this.session ? { sessionId: this.session } : {}) })}\0`)
    })
  }

  private async attach(object: string): Promise<void> {
    const until = Date.now() + START_MS
    for (;;) {
      let why = ''
      try {
        why = await this.reach(object)
        if (!why) return
      } catch (err) {
        // The page can still be loading, which ends whatever was asked of the one before it.
        why = (err as Error).message
      }
      if (this.over) throw new Error('Chrome has closed')
      if (Date.now() > until) throw new Error(why)
      await sleep(100)
    }
  }

  /** One try at reaching its page: '' once the page has made `object`, or what is missing. */
  private async reach(object: string): Promise<string> {
    if (!this.session) {
      const page = (await this.send('Target.getTargets', {}, AGAIN_MS)).targetInfos?.find(t => t.type === 'page')
      if (!page) return 'Chrome opened no window'
      const session = (await this.send('Target.attachToTarget', { targetId: page.targetId, flatten: true }, AGAIN_MS)).sessionId ?? ''
      this.session = session
      try {
        await this.send('Runtime.enable', {}, AGAIN_MS)
        await this.send('Runtime.addBinding', { name: this.hears.name }, AGAIN_MS)
      } catch (err) {
        // Reached anew next time: what this one says from now on is let pass.
        this.session = ''
        throw err
      }
    }
    return (await this.ask(`typeof ${object}`, AGAIN_MS)) === 'object' ? '' : 'Chrome did not open its page'
  }

  /** Runs this in the page, as if someone had clicked there, and resolves with what it comes to. */
  async ask(expression: string, ms?: number): Promise<unknown> {
    const { result, exceptionDetails: failed } = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, ms)
    if (failed) throw new Error((failed.exception?.description ?? failed.text ?? 'it failed').split('\n')[0].slice(0, 300))
    return result?.value
  }

  /** Closes it, and deletes its profile. */
  async close(): Promise<void> {
    if (!this.over) {
      this.child.kill()
      await Promise.race([this.gone, sleep(CLOSE_MS, undefined, { ref: false })])
      if (!this.over) this.child.kill('SIGKILL')
    }
    // Chrome's helpers can still be writing for a moment after it has gone.
    for (let i = 0; i < 10 && fs.existsSync(this.profile); i++) {
      try {
        fs.rmSync(this.profile, { recursive: true, force: true })
      } catch {}
      await sleep(200, undefined, { ref: false })
    }
  }
}
