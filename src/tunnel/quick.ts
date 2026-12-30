// The automatic tunnel: Cloudflare's free quick tunnel, for an owner who has no public address (PUBLIC_URL not set). It
// runs cloudflared beside the voice service, which gives this computer an https address that ends in
// .trycloudflare.com: a new one each time cloudflared starts, with no account and no promise that it stays up. A
// short network drop keeps the address (cloudflared connects again by itself), but once cloudflared has ended, its
// address is gone for good. So:
// - The address counts only once it answers from outside (src/tunnel/outside.ts), and it is asked again before each join.
// - A cloudflared that ends is started again, waiting longer each time. One whose address has stopped answering is
//   replaced, but never while a meeting's page is connected: that page came through it, so it does work.
// - It ends with the service, after the bots have been asked to leave: in a process group of its own, so Ctrl-C in the
//   service's terminal doesn't reach it first. One that a killed service left behind is ended at the next start.
// cloudflared gets none of the service's keys, and a config file of its own: the owner's ~/.cloudflared/config.yml, for
// a permanent tunnel, would otherwise decide what is served.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { answersFromOutside } from './outside.ts'
import { prepareTunnelDir, tunnelDir, writePrivate } from './program.ts'

export const TIMING = {
  /** How long cloudflared has to say its address. */
  addressMs: 40_000,
  /** How long to wait for cloudflared to say it is connected before its address is asked for anyway. */
  connectedMs: 10_000,
  /** How long an address has to answer: before it first does, and once it has stopped. */
  answerMs: 90_000,
  /** Between two tries while it doesn't answer, and while it does. */
  retryMs: 2_000,
  checkMs: 60_000,
  /** The waits before cloudflared is started again; the last one repeats. */
  backoffMs: [2_000, 10_000, 30_000, 120_000, 300_000] as readonly number[],
  /** The least of them when Cloudflare has turned a new address away for asking too often. */
  refusedMs: 120_000,
  /** One that lasted this long starts the waits from the beginning. */
  settledMs: 600_000,
  /** How long cloudflared has to end when asked to. */
  killMs: 3_000,
}

export interface QuickTunnelDeps {
  program: string
  dataDir: string
  /** Whether a meeting's page is connected, so the tunnel does work whatever the check says. */
  inUse: () => boolean
  /** An address is gone for good: what was told of it can't reach this computer any more. */
  onGone?: (url: string) => void
  answers?: (url: string) => Promise<string>
  timing?: Partial<typeof TIMING>
  env?: NodeJS.ProcessEnv
}

// What cloudflared needs of this environment. Never the rest: .env's keys are in it, and cloudflared takes options from
// TUNNEL_ variables (its debug log would have the addresses asked for, with their secrets).
const PASSED_ON = ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR']

// The address stands alone in the box cloudflared draws. api.trycloudflare.com, in an error, is Cloudflare's own.
const ADDRESS = /\|\s+(https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com)\s+\|/
const CONNECTED = /Registered tunnel connection/
const REFUSED = /\bstatus(?: code)?:? 429\b|\b429 Too Many|\b1015\b/i
const MAX_LINE = 16_384

// A request that failed, not the tunnel: its line has the whole address asked for, a meeting's key and token included.
const A_REQUEST = /Request failed|\bdest(?:Addr)?=/i
const configFile = (dir: string) => path.join(dir, 'config.yml')
const pidFile = (dir: string) => path.join(dir, 'cloudflared.pid')

/** The part of a cloudflared error worth telling: one line, without its time and level, any address, nor anything a terminal acts on. */
function plain(line: string): string {
  return line
    .replace(/\p{C}+/gu, ' ')
    .replace(/^\S+Z\s+(?:ERR|FTL|WRN|INF)\s+/, '')
    .replace(/\b(?:https?|wss?):\/\/[^\s"']+/gi, '[address]')
    .trim()
    .slice(0, 200)
}

/**
 * Ends the cloudflared of a service that was killed, if one is left: only a process whose command line has this data
 * folder's own config file. For a service that has just started, whether or not the tunnel is still on.
 */
export function endLeftoverTunnel(dataDir: string): void {
  const dir = tunnelDir(dataDir)
  try {
    const pid = Number(fs.readFileSync(pidFile(dir), 'utf8'))
    if (Number.isInteger(pid) && pid > 1) {
      const command = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] })
      // ps may write letters other than ASCII in its own way, so only what is between them is compared.
      const parts = configFile(dir).split(/[^\x20-\x7e]+/)
      let at = 0
      if (parts.every(part => (at = command.indexOf(part, at)) >= 0 && ((at += part.length), true))) {
        process.kill(pid, 'SIGTERM')
        console.log('[tunnel] ended the tunnel an earlier run of the service left behind')
      }
    }
  } catch (err) {
    // No ps here: a later start may tell. Otherwise there is no such file, or no such process: nothing was left.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && (err as NodeJS.ErrnoException).syscall?.startsWith('spawn')) return
  }
  try {
    fs.rmSync(pidFile(dir), { force: true })
  } catch {
    // Not worth keeping the service from starting.
  }
}

export class QuickTunnel {
  private readonly timing: typeof TIMING
  private readonly answers: (url: string) => Promise<string>
  private readonly dir: string
  /** Ends the wait before the next cloudflared, when a join asks for the address meanwhile. */
  private wake: (() => void) | null = null
  private child: ChildProcess | null = null
  private address = ''
  private state = 'it is starting'
  /** Why the address doesn't answer just now, while cloudflared still runs; or ''. */
  private failing = ''
  private readonly over = new AbortController()
  private running: Promise<void> | null = null

  constructor(private readonly deps: QuickTunnelDeps) {
    this.timing = { ...TIMING, ...deps.timing }
    this.answers = deps.answers ?? answersFromOutside
    this.dir = prepareTunnelDir(deps.dataDir)
  }

  /** The public address once it has answered from outside, until its cloudflared ends; else ''. */
  get url(): string {
    return this.address
  }

  /** Why there is no address now, or why it doesn't answer; or ''. */
  get problem(): string {
    if (this.address) return this.failing && `The automatic tunnel's public address doesn't answer now: ${this.failing}.`
    return `The automatic tunnel has no public address yet: ${this.state}.`
  }

  /** Starts it, for the service listening on this address. Once. */
  start(target: string): void {
    if (this.running) return
    endLeftoverTunnel(this.deps.dataDir)
    process.once('exit', this.kill)
    this.running = this.run(target)
  }

  /** Ends it, and waits until cloudflared has ended. */
  async stop(): Promise<void> {
    this.over.abort()
    await this.running
    process.removeListener('exit', this.kill)
  }

  /** The address once it answers from outside, asked anew; or why there is none after waitMs. */
  async ready(waitMs: number, signal?: AbortSignal): Promise<{ url: string } | { problem: string }> {
    const until = performance.now() + waitMs
    this.wake?.()
    for (;;) {
      const url = this.address
      const why = url ? await this.answers(url) : ''
      if (url && !why && url === this.address) return { url }
      const left = until - performance.now()
      if (left <= 0 || signal?.aborted || this.over.signal.aborted) {
        return { problem: `${why ? `The automatic tunnel's public address doesn't answer now: ${why}.` : this.problem} Try again in a minute.` }
      }
      await this.pause(Math.min(left, this.timing.retryMs, 1_000), signal)
    }
  }

  private readonly kill = (): void => {
    this.child?.kill('SIGTERM')
  }

  /** Waits, or until the tunnel is stopped or signal aborts. */
  private pause(ms: number, signal?: AbortSignal): Promise<void> {
    const stops = signal ? [this.over.signal, signal] : [this.over.signal]
    return new Promise(resolve => {
      if (stops.some(s => s.aborted)) return resolve()
      const done = () => {
        clearTimeout(timer)
        for (const s of stops) s.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      for (const s of stops) s.addEventListener('abort', done, { once: true })
    })
  }

  private async run(target: string): Promise<void> {
    let failures = 0
    while (!this.over.signal.aborted) {
      const startedAt = performance.now()
      const { why, refused } = await this.oneLife(target).catch(async (err: NodeJS.ErrnoException) => {
        // A full disk or no more open files, say: no reason to give up, nor to leave a cloudflared nobody looks after.
        await this.end()
        return { why: `cloudflared could not be started (${err.code ?? err.name})`, refused: false }
      })
      if (this.over.signal.aborted) return
      if (performance.now() - startedAt >= this.timing.settledMs) failures = 0
      const { backoffMs, refusedMs } = this.timing
      const wait = Math.max(backoffMs[Math.min(failures, backoffMs.length - 1)], refused ? refusedMs : 0)
      failures++
      this.state = `${why} (it is tried again by itself)`
      console.warn(`[tunnel] The automatic tunnel has no public address: ${why}. Trying again in ${Math.round(wait / 1000)} s, with a new address.`)
      // A join that comes meanwhile is worth a try at once, but for a network Cloudflare has just turned away.
      const woken = new AbortController()
      this.wake = refused ? null : () => woken.abort()
      await this.pause(wait, woken.signal)
      this.wake = null
    }
  }

  /** Ends the cloudflared that runs, if one does, and waits for it: asked first, then made to. */
  private async end(): Promise<void> {
    const child = this.child
    this.child = null
    this.address = ''
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
    const gone = new Promise(resolve => child.once('exit', resolve))
    child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), this.timing.killMs)
    await gone
    clearTimeout(force)
  }

  /** One cloudflared, from its start until it has ended: by itself, or ended here because its address doesn't answer. */
  private async oneLife(target: string): Promise<{ why: string; refused: boolean }> {
    const t = this.timing
    const said = { address: '', connected: false, last: '', refused: false }
    let ended = false
    let failure = ''
    // A small --retries is what makes it quick to connect again: it never gives up, and only waits longer with a
    // greater one (cloudflared's own 5 can mean minutes, and a meeting waits one).
    const config = configFile(this.dir)
    writePrivate(config, '# AgentVoice\'s automatic tunnel: empty, so that no other cloudflared settings apply to it.\n')
    const args = [
      'tunnel', '--config', config, '--no-autoupdate', '--retries', '1', '--grace-period', '1s',
      '--metrics', '127.0.0.1:0', '--loglevel', 'info', '--url', target,
    ]
    const from = this.deps.env ?? process.env
    const env = Object.fromEntries(PASSED_ON.flatMap(name => (from[name] ? [[name, from[name]]] : [])))
    const child = spawn(this.deps.program, args, { cwd: this.dir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    this.child = child
    const gone = new Promise<void>(resolve => {
      const end = (why: string) => {
        if (ended) return
        ended = true
        failure = why
        this.address = ''
        resolve()
      }
      child.once('error', err => end(`cloudflared can't be run (${(err as NodeJS.ErrnoException).code ?? err.name})`))
      child.once('close', (_code, signal) => end(signal ? `cloudflared was ended (${signal})` : ''))
    })
    // (Without the pipes when it could not be started at all: 'error' says so.)
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue
      let rest = ''
      stream.setEncoding('utf8')
      stream.on('data', (chunk: string) => {
        const lines = (rest + chunk).split('\n')
        rest = lines.pop()!.slice(-MAX_LINE)
        for (const line of lines) {
          if (!said.address) {
            said.address = ADDRESS.exec(line)?.[1] ?? ''
            // What it said on the way there is no reason for what comes later.
            if (said.address) said.last = ''
          }
          if (CONNECTED.test(line)) said.connected = true
          if (REFUSED.test(line)) said.refused = true
          if (A_REQUEST.test(line)) continue
          if (/\s(?:ERR|FTL)\s/.test(line) || (!said.address && plain(line))) said.last = plain(line)
        }
      })
    }
    if (child.pid) writePrivate(pidFile(this.dir), `${child.pid}\n`)

    /** Waits for something, up to ms: false when it didn't come, or cloudflared ended, or the tunnel is stopping. */
    const waitFor = async (what: () => boolean, ms: number): Promise<boolean> => {
      const until = performance.now() + ms
      while (!what()) {
        if (ended || this.over.signal.aborted || performance.now() >= until) return false
        await Promise.race([this.pause(Math.min(200, ms)), gone])
      }
      return true
    }
    const going = () => !ended && !this.over.signal.aborted

    let why = ''
    this.state = 'it is starting'
    this.failing = ''
    if (await waitFor(() => said.address !== '', t.addressMs)) {
      await waitFor(() => said.connected, t.connectedMs)
      let failingSince: number | null = performance.now()
      while (going()) {
        const problem = await this.answers(said.address)
        if (!going()) break
        if (!problem) {
          failingSince = null
          this.failing = ''
          if (!this.address) {
            this.address = said.address
            console.log(`[tunnel] The public address is ${said.address}, and it answers from outside: a meeting can be joined.`)
          }
        } else {
          failingSince ??= performance.now()
          this.failing = problem
          this.state = `the new one doesn't answer yet: ${problem}`
          if (performance.now() - failingSince >= t.answerMs && !this.deps.inUse()) {
            why = `its address ${this.address ? 'stopped answering' : 'never answered'}: ${problem}`
            break
          }
        }
        await Promise.race([this.pause(failingSince === null ? t.checkMs : t.retryMs), gone])
      }
    } else if (going()) why = `cloudflared gave no address in ${Math.round(t.addressMs / 1000)} s`

    // It has ended, or it is ended here.
    if (!ended) {
      await this.end()
      await gone
    }
    why ||= failure || (said.refused ? 'Cloudflare is giving out no new tunnel addresses to this network for now' : `cloudflared ended${said.last ? `: ${said.last}` : ''}`)
    this.child = null
    fs.rmSync(pidFile(this.dir), { force: true })
    this.address = ''
    if (said.address && !this.over.signal.aborted) this.deps.onGone?.(said.address)
    return { why: why.replace(/[.\s]+$/, ''), refused: said.refused && !said.address }
  }
}
