// The automatic tunnel's life (src/tunnel/quick.ts), with a stand-in for cloudflared: a shell script that prints what
// cloudflared prints, and writes down how it was run. No test here reaches the internet.
import { type TestContext, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { QuickTunnel, type QuickTunnelDeps, endLeftoverTunnel } from '../src/tunnel/quick.ts'

// As cloudflared 2026.12.2 prints it, on stderr. The number is the start's, so each has an address of its own.
const BOX = (name: string) => `
echo "2026-12-30T22:04:34Z INF Requesting new quick Tunnel on trycloudflare.com..." >&2
echo "2026-12-30T22:04:34Z INF +-----------------------------------------------------+" >&2
echo "2026-12-30T22:04:34Z INF |  Your quick Tunnel has been created! Visit it at:   |" >&2
echo "2026-12-30T22:04:34Z INF |  https://${name}.trycloudflare.com                  |" >&2
echo "2026-12-30T22:04:34Z INF +-----------------------------------------------------+" >&2
echo "2026-12-30T22:04:35Z INF Registered tunnel connection connIndex=0" >&2
`
const COUNT = `n=$(cat starts 2>/dev/null || echo 0); n=$((n+1)); echo $n > starts; echo "$@" > args; env > env; echo $$ > pid.$n\n`
const STAY = `trap 'echo asked >> ended; exit 0' TERM\nwhile :; do sleep 0.05; done\n`

const FAST = { addressMs: 3_000, connectedMs: 1_000, answerMs: 250, retryMs: 20, checkMs: 30, backoffMs: [10, 20], refusedMs: 400, settledMs: 60_000, killMs: 500 }

function setUp(t: TestContext, script: string, deps: Partial<QuickTunnelDeps> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-tunnel-'))
  const program = path.join(dataDir, 'cloudflared')
  fs.writeFileSync(program, `#!/bin/sh\n${COUNT}${script}`, { mode: 0o755 })
  const gone: string[] = []
  const logs: string[] = []
  t.mock.method(console, 'log', (l: string) => void logs.push(l))
  t.mock.method(console, 'warn', (l: string) => void logs.push(l))
  const tunnel = new QuickTunnel({ program, dataDir, inUse: () => false, onGone: url => void gone.push(url), answers: async () => '', timing: FAST, ...deps })
  t.after(async () => {
    await tunnel.stop()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  const dir = path.join(dataDir, 'tunnel')
  const read = (name: string) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8') : '')
  return { tunnel, dataDir, dir, read, gone, logs, starts: () => Number(read('starts')) }
}

async function until(what: () => boolean, message: string, ms = 5_000): Promise<void> {
  const end = Date.now() + ms
  while (!what()) {
    assert.ok(Date.now() < end, `never: ${message}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('the address counts once it answers from outside; cloudflared gets its own config, quick reconnects, no updates and none of the keys', async t => {
  let answers = "its name is not known on the internet yet"
  const asked: string[] = []
  const s = setUp(t, BOX('one') + STAY, {
    answers: async url => (asked.push(url), answers),
    env: { HOME: '/home/sam', PATH: process.env.PATH, ANTHROPIC_API_KEY: 'sk-secret', TUNNEL_LOGLEVEL: 'debug', TUNNEL_URL: 'http://elsewhere' },
    timing: { ...FAST, answerMs: 10_000 },
  })
  assert.equal(s.tunnel.url, '')
  assert.match(s.tunnel.problem, /has no public address yet: it is starting\.$/)
  s.tunnel.start('http://127.0.0.1:8787')
  await until(() => asked.length > 2, 'asked')
  assert.equal(s.tunnel.url, '', 'not before it answers')
  assert.deepEqual(await s.tunnel.ready(30), { problem: "The automatic tunnel has no public address yet: the new one doesn't answer yet: its name is not known on the internet yet. Try again in a minute." })
  const ready = s.tunnel.ready(5_000)
  answers = ''
  assert.deepEqual(await ready, { url: 'https://one.trycloudflare.com' })
  assert.equal(s.tunnel.url, 'https://one.trycloudflare.com')
  assert.equal(s.tunnel.problem, '')
  assert.equal(
    s.read('args').trim(),
    `tunnel --config ${path.join(s.dir, 'config.yml')} --no-autoupdate --retries 1 --grace-period 1s --metrics 127.0.0.1:0 --loglevel info --url http://127.0.0.1:8787`,
  )
  assert.doesNotMatch(s.read('config.yml'), /^[^#]/m, 'nothing but a comment')
  assert.match(s.read('env'), /^HOME=\/home\/sam$/m)
  assert.doesNotMatch(s.read('env'), /secret|TUNNEL_|ANTHROPIC/)
  assert.equal(fs.statSync(s.dir).mode & 0o777, 0o700)

  const pid = Number(s.read('pid.1'))
  await s.tunnel.stop()
  assert.equal(s.read('ended'), 'asked\n')
  assert.ok(!alive(pid))
  assert.equal(s.read('cloudflared.pid'), '')
  assert.deepEqual(s.gone, [], 'the service is stopping: its bots are asked to leave already')
  assert.equal(s.starts(), 1)
  assert.ok('problem' in (await s.tunnel.ready(1_000)))
})

test('a cloudflared that ends is started again with a new address, and the old one is said to be gone', async t => {
  const s = setUp(t, `if [ $n = 1 ]; then ${BOX('one')} sleep 0.3; echo "2026-12-30T22:05:00Z ERR it broke" >&2; exit 1; fi\n${BOX('two')}${STAY}`)
  s.tunnel.start('http://127.0.0.1:8787')
  await until(() => s.tunnel.url === 'https://one.trycloudflare.com', 'the first address')
  await until(() => s.tunnel.url === 'https://two.trycloudflare.com', 'the second address')
  assert.deepEqual(s.gone, ['https://one.trycloudflare.com'])
  assert.ok(s.logs.some(l => l.includes('has no public address: cloudflared ended: it broke. Trying again')), s.logs.join('\n'))
})

test('an address that stops answering is replaced, but never while a meeting\'s page is connected', async t => {
  let down = false
  let inUse = true
  const s = setUp(t, BOX('a$n') + STAY, { answers: async url => (down && url.includes('//a1.') ? "it can't be reached (ECONNRESET)" : ''), inUse: () => inUse })
  s.tunnel.start('http://127.0.0.1:8787')
  await until(() => s.tunnel.url !== '', 'an address')
  down = true
  const refused = await s.tunnel.ready(50)
  assert.deepEqual(refused, { problem: "The automatic tunnel's public address doesn't answer now: it can't be reached (ECONNRESET). Try again in a minute." })
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal(s.tunnel.url, 'https://a1.trycloudflare.com')
  assert.match(s.tunnel.problem, /doesn't answer now: it can't be reached/)
  assert.equal(s.starts(), 1, 'a meeting is on through it')
  inUse = false
  await until(() => s.tunnel.url === 'https://a2.trycloudflare.com', 'a new one')
  assert.deepEqual(s.gone, ['https://a1.trycloudflare.com'])
})

test('when Cloudflare gives out no more addresses, the next try waits longer; its own api address is never taken for ours', async t => {
  const s = setUp(
    t,
    `if [ $n = 1 ]; then echo '2026-12-30T22:04:34Z ERR |  https://api.trycloudflare.com  | quick tunnel provisioning failed with status 429' >&2; exit 1; fi\n${BOX('two')}${STAY}`,
  )
  const from = Date.now()
  s.tunnel.start('http://127.0.0.1:8787')
  await until(() => s.starts() === 1 && s.tunnel.problem.includes('giving out no new'), 'refused')
  await until(() => s.tunnel.url !== '', 'the second try')
  assert.ok(Date.now() - from >= FAST.refusedMs, `${Date.now() - from} ms`)
  assert.equal(s.tunnel.url, 'https://two.trycloudflare.com')
  assert.deepEqual(s.gone, [])
})

test('a program that gives no address, or can\'t be run, is said so in plain words, with nothing a terminal acts on', async t => {
  const silent = setUp(t, `echo "Incorrect Usage: flag provided but not defined: -\x1b[31mretries" >&2; exit 1`)
  silent.tunnel.start('http://127.0.0.1:8787')
  await until(() => silent.starts() >= 2, 'tried again')
  await until(() => silent.tunnel.problem.includes('cloudflared ended'), 'the reason')
  assert.match(silent.tunnel.problem, /cloudflared ended: Incorrect Usage: flag provided but not defined: - \[31mretries \(it is tried again by itself\)\.$/)
  assert.ok(silent.logs.every(l => !l.includes('\x1b')))
  const none = setUp(t, '', { program: '/nowhere/cloudflared' })
  none.tunnel.start('http://127.0.0.1:8787')
  await until(() => none.tunnel.problem.includes('ENOENT'), 'the reason')
  assert.match(none.tunnel.problem, /cloudflared can't be run \(ENOENT\)/)
})

test('an error on the way is one failed try: nothing is left running, and the next try comes', async t => {
  const s = setUp(t, BOX('a$n') + STAY)
  // The pid file can't be written: a folder is in its place.
  fs.mkdirSync(path.join(s.dir, 'cloudflared.pid'))
  s.tunnel.start('http://127.0.0.1:8787')
  await until(() => s.tunnel.problem.includes("could not be started (E"), 'the reason')
  await until(() => s.logs.filter(l => l.includes('Trying again')).length >= 2, 'tried again')
  fs.rmSync(path.join(s.dir, 'cloudflared.pid'), { recursive: true, force: true })
  await until(() => s.tunnel.url !== '', 'an address')
  const last = s.starts()
  for (let n = 1; n < last; n++) if (s.read(`pid.${n}`)) assert.ok(!alive(Number(s.read(`pid.${n}`))), `try ${n} is left running`)
})

test('a join that comes while the next try waits gets it at once, but not from a network Cloudflare has turned away', async t => {
  const slow = { ...FAST, backoffMs: [60_000], refusedMs: 60_000 }
  const s = setUp(t, `if [ $n = 1 ]; then echo "2026-12-30T22:04:34Z ERR no network" >&2; exit 1; fi\n${BOX('two')}${STAY}`, { timing: slow })
  s.tunnel.start('http://127.0.0.1:8787')
  await until(() => s.tunnel.problem.includes('no network'), 'the first failed')
  assert.deepEqual(await s.tunnel.ready(5_000), { url: 'https://two.trycloudflare.com' })
  const refused = setUp(t, `echo '2026-12-30T22:04:34Z ERR failed with status 429' >&2; exit 1`, { timing: slow })
  refused.tunnel.start('http://127.0.0.1:8787')
  await until(() => refused.tunnel.problem.includes('giving out no new'), 'refused')
  assert.ok('problem' in (await refused.tunnel.ready(300)))
  assert.equal(refused.starts(), 1)
})

test("the reason never has the address of a request, which holds a meeting's secrets, and names the signal of a killed one", async t => {
  const line = '2026-12-30T22:05:00Z ERR Request failed error="context canceled" connIndex=0 dest="https://one.trycloudflare.com/audio?key=k1&token=t1" type=ws'
  const other = '2026-12-30T22:05:00Z ERR Unable to reach https://one.trycloudflare.com/agent?key=k1&token=t1 now'
  const s = setUp(t, `${BOX('one')}echo '${other}' >&2; echo '${line}' >&2; sleep 0.2; if [ $n = 1 ]; then exit 1; fi; kill -9 $$`)
  s.tunnel.start('http://127.0.0.1:8787')
  await until(() => s.logs.some(l => l.includes('was ended (SIGKILL)')), 'the second')
  assert.ok(s.logs.some(l => l.includes('cloudflared ended: Unable to reach [address] now.')), s.logs.join('\n'))
  assert.doesNotMatch(s.logs.join('\n') + s.tunnel.problem, /k1|t1\b|Request failed/)
})

test('one that ends in good order says only that it ended', async t => {
  const s = setUp(t, `${BOX('one')}sleep 0.2; echo "2026-12-30T22:05:00Z INF Tunnel server stopped" >&2; exit 0`)
  s.tunnel.start('http://127.0.0.1:8787')
  await until(() => s.logs.some(l => l.includes('Trying again')), 'the reason')
  assert.ok(s.logs.some(l => l.includes('no public address: cloudflared ended. Trying again')), s.logs.join('\n'))
})

test('one that ignores being asked to end is made to', async t => {
  const s = setUp(t, `${BOX('one')}trap '' TERM\nwhile :; do sleep 0.05; done\n`)
  s.tunnel.start('http://127.0.0.1:8787')
  await until(() => s.tunnel.url !== '', 'an address')
  const pid = Number(s.read('pid.1'))
  await s.tunnel.stop()
  assert.ok(!alive(pid))
})

test('the tunnel a killed service left behind is ended at the next start, and no other process', async t => {
  const s = setUp(t, BOX('one') + STAY)
  fs.mkdirSync(s.dir, { recursive: true })
  const config = path.join(s.dir, 'config.yml')
  const left = spawn('sh', ['-c', 'while :; do sleep 0.05; done', 'cloudflared', '--config', config], { stdio: 'ignore' })
  t.after(() => left.kill('SIGKILL'))
  const ended = new Promise(resolve => left.once('exit', resolve))
  fs.writeFileSync(path.join(s.dir, 'cloudflared.pid'), `${left.pid}\n`)
  // Also by a service that has no automatic tunnel any more.
  endLeftoverTunnel(s.dataDir)
  await ended
  assert.ok(s.logs.some(l => l.includes('left behind')))
  assert.equal(s.read('cloudflared.pid'), '')

  // The number was given to something else since: it is left alone.
  const other = setUp(t, BOX('one') + STAY)
  const stranger = spawn('sh', ['-c', 'while :; do sleep 0.05; done'], { stdio: 'ignore' })
  t.after(() => stranger.kill('SIGKILL'))
  fs.writeFileSync(path.join(other.dir, 'cloudflared.pid'), `${stranger.pid}\n`)
  other.tunnel.start('http://127.0.0.1:8787')
  await until(() => other.tunnel.url !== '', 'an address')
  assert.equal(stranger.exitCode, null)
  assert.equal(stranger.signalCode, null)
})
