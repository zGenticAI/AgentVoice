// The automatic tunnel's program, setting, outside check and command (src/tunnel/program.ts, src/tunnel/outside.ts,
// src/cli/tunnel.ts). The downloads are made up here, and nothing reaches the internet.
import { type TestContext, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ROOT } from '../src/config.ts'
import { answersFromOutside, lookUp } from '../src/tunnel/outside.ts'
import { CLOUDFLARED_VERSION, DOWNLOADS, automaticTunnel, download, downloadFor, downloadUrl, installedProgram, tunnelOutdated, turnOff, turnOn } from '../src/tunnel/program.ts'
import { TSX, envFor } from './layouts.ts'

const tempDir = (t: TestContext) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'av-tunnel-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const sha256 = (bytes: Uint8Array) => crypto.createHash('sha256').update(bytes).digest('hex')
const program = (file: string, text = '#!/bin/sh\n') => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text, { mode: 0o755 }), file)

test('every download is named in full, for the computers AgentVoice runs on', () => {
  assert.deepEqual(Object.keys(DOWNLOADS).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'])
  for (const d of Object.values(DOWNLOADS)) {
    assert.match(d.sha256, /^[0-9a-f]{64}$/)
    assert.match(d.program, /^[0-9a-f]{64}$/)
    assert.equal(d.sha256 === d.program, !d.file.endsWith('.tgz'), 'an archive is not its program')
    assert.equal(downloadUrl(d), `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/${d.file}`)
  }
  assert.equal(downloadFor('win32', 'x64'), undefined)
  assert.equal(tunnelOutdated({ program: '/x', downloaded: '' }), '', "the owner's own cloudflared is the owner's to update")
  assert.equal(tunnelOutdated({ program: '/x', downloaded: CLOUDFLARED_VERSION }), '')
  assert.match(tunnelOutdated({ program: '/x', downloaded: '2026.1.0' }), /names a newer cloudflared \(.*, not 2026\.1\.0\): run npm run tunnel again/)
  assert.equal(downloadFor('linux', 'arm'), undefined)
})

test('the setting: off until it is turned on, for you only, and a problem once its program has gone', t => {
  const data = tempDir(t)
  assert.equal(automaticTunnel(data), null)
  const file = program(path.join(data, 'bin/cloudflared'))
  turnOn(data, { program: file, downloaded: '' })
  assert.deepEqual(automaticTunnel(data), { program: file, downloaded: '' })
  assert.equal(fs.statSync(path.join(data, 'tunnel')).mode & 0o777, 0o700)
  assert.equal(fs.statSync(path.join(data, 'tunnel/automatic.json')).mode & 0o777, 0o600)
  fs.rmSync(file)
  assert.deepEqual(automaticTunnel(data), { problem: `The automatic tunnel's program is not there any more (${file}).` })
  for (const bad of ['{', 'null', '{}', '{"program":"cloudflared"}']) {
    fs.writeFileSync(path.join(data, 'tunnel/automatic.json'), bad)
    assert.deepEqual(automaticTunnel(data), { problem: "The automatic tunnel's setting is damaged." }, bad)
  }
  assert.equal(turnOff(data), true)
  assert.equal(turnOff(data), false)
  assert.equal(automaticTunnel(data), null)
})

test('a cloudflared on this computer is found in PATH, but not in a relative folder or a node_modules one', t => {
  const dir = tempDir(t)
  program(path.join(dir, 'project/node_modules/.bin/cloudflared'))
  fs.mkdirSync(path.join(dir, 'folder/cloudflared'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'plain'))
  fs.writeFileSync(path.join(dir, 'plain/cloudflared'), 'not a program', { mode: 0o644 })
  const PATH = ['', '.', path.join(dir, 'project/node_modules/.bin'), path.join(dir, 'folder'), path.join(dir, 'plain')].join(':')
  assert.equal(installedProgram({ PATH }, []), '')
  const real = program(path.join(dir, 'bin/cloudflared'))
  assert.equal(installedProgram({ PATH: `${PATH}:${path.join(dir, 'bin')}` }, []), real)
  assert.equal(installedProgram({}, [path.join(dir, 'bin')]), real)
})

test('a download is kept only when the file, and the program in an archive, are the ones named', async t => {
  const data = tempDir(t)
  const bytes = Buffer.from('#!/bin/sh\necho hello\n')
  const plain = { file: 'cloudflared-linux-amd64', sha256: sha256(bytes), program: sha256(bytes), mb: 1 }
  const asked: string[] = []
  const gives = (body: Uint8Array, status = 200) => (async (url: string) => (asked.push(url), new Response(Buffer.from(body), { status }))) as unknown as typeof fetch
  const left = () => (fs.existsSync(path.join(data, 'tunnel')) ? fs.readdirSync(path.join(data, 'tunnel')) : [])

  await assert.rejects(download(data, { which: plain, fetch: gives(Buffer.from('something else')) }), /its checksum differs\), so it was thrown away\.$/)
  await assert.rejects(download(data, { which: plain, fetch: gives(Buffer.from(''), 503) }), { message: 'cloudflared could not be downloaded from github.com: the answer was 503.' })
  const refused = (async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) }) }) as unknown as typeof fetch
  await assert.rejects(download(data, { which: plain, fetch: refused }), { message: 'cloudflared could not be downloaded from github.com: ENOTFOUND.' })
  assert.deepEqual(left(), [])

  const file = await download(data, { which: plain, fetch: gives(bytes) })
  assert.equal(file, path.join(data, 'tunnel', `cloudflared-${CLOUDFLARED_VERSION}`))
  assert.equal(fs.statSync(file).mode & 0o777, 0o700)
  assert.deepEqual(left(), [path.basename(file)])
  const times = asked.length
  assert.equal(await download(data, { which: plain, fetch: gives(bytes) }), file)
  assert.equal(asked.length, times, 'not downloaded again')
  fs.writeFileSync(file, 'changed')
  await download(data, { which: plain, fetch: gives(bytes) })
  assert.equal(fs.readFileSync(file, 'utf8'), String(bytes), 'one that changed is')

  // The archive for a Mac: its own hash, and the program's in it.
  const work = tempDir(t)
  program(path.join(work, 'cloudflared'), String(bytes))
  execFileSync('tar', ['-czf', 'a.tgz', 'cloudflared'], { cwd: work })
  const archive = fs.readFileSync(path.join(work, 'a.tgz'))
  const mac = { file: 'cloudflared-darwin-arm64.tgz', sha256: sha256(archive), program: sha256(bytes), mb: 1 }
  fs.rmSync(file)
  await assert.rejects(download(data, { which: { ...mac, program: 'f'.repeat(64) }, fetch: gives(archive) }), /checksum differs/)
  assert.deepEqual(left(), [])
  assert.equal(fs.readFileSync(await download(data, { which: mac, fetch: gives(archive) }), 'utf8'), String(bytes))
  assert.deepEqual(left(), [path.basename(file)])
})

type Ask = NonNullable<Parameters<typeof lookUp>[1]>
const HOST = 'one.trycloudflare.com'

test('the outside check asks through the address Cloudflare\'s DNS gives, or this computer\'s DNS where that can\'t be asked', async () => {
  const dns = { status: 200, body: JSON.stringify({ Answer: [{ type: 5, data: 'x.example.com' }, { type: 1, data: '203.0.113.7' }] }) }
  const calls: { url: string; ip: unknown }[] = []
  const ask = (first: { status: number; body: string } | Error, then: { status: number; body: string } | Error): Ask => async (url, _ms, options = {}) => {
    let ip: unknown
    options.lookup?.(HOST, { all: true }, (_err, found) => (ip = found))
    calls.push({ url, ip })
    const answer = url.startsWith('https://1.1.1.1/') ? first : then
    if (answer instanceof Error) throw answer
    return answer
  }
  const ok = { status: 200, body: '{"ok":true}' }
  assert.equal(await answersFromOutside(`https://${HOST}`, ask(dns, ok)), '')
  assert.deepEqual(calls, [
    { url: `https://1.1.1.1/dns-query?name=${HOST}&type=A`, ip: undefined },
    { url: `https://${HOST}/health`, ip: [{ address: '203.0.113.7', family: 4 }] },
  ])
  calls.length = 0
  assert.equal(await answersFromOutside(`https://${HOST}`, ask({ status: 200, body: '{"Status":3}' }, ok)), 'its name is not known on the internet yet')
  assert.equal(calls.length, 1, 'a name that is not there yet is not asked of this computer\'s DNS, which would remember that')
  for (const blocked of [new Error('ECONNREFUSED'), { status: 403, body: '' }, { status: 200, body: '<html>' }]) {
    calls.length = 0
    assert.equal(await answersFromOutside(`https://${HOST}`, ask(blocked, ok)), '')
    assert.equal(calls[1].ip, undefined, "this computer's DNS")
  }
  assert.equal(await answersFromOutside(`https://${HOST}`, ask(dns, { status: 530, body: 'error 1033' })), 'it answers 530, not as this service does')
  assert.equal(await answersFromOutside(`https://${HOST}`, ask(dns, { status: 200, body: 'a page of someone else' })), 'it answers 200, not as this service does')
  assert.equal(await answersFromOutside(`https://${HOST}`, ask(dns, Object.assign(new Error(`connect ${HOST}`), { code: 'ECONNRESET' }))), "it can't be reached (ECONNRESET)")
})

test('npm run tunnel says what it is and changes nothing without a yes; then status, and off', { timeout: 60_000 }, t => {
  const dir = tempDir(t)
  const data = path.join(dir, 'data')
  const cloudflared = program(path.join(dir, 'bin/cloudflared'))
  const run = (args: string[], more: Record<string, string> = {}) =>
    spawnSync(TSX, ['src/cli/tunnel.ts', ...args], {
      cwd: ROOT, encoding: 'utf8', timeout: 30_000,
      env: envFor({ ALEX_DATA_DIR: data, PUBLIC_URL: '', PATH: `${path.dirname(cloudflared)}:${process.env.PATH}`, ...more }),
    })
  const off = run(['status'])
  assert.equal(off.stdout, 'The automatic tunnel is off. To turn it on: npm run tunnel\n', off.stderr)

  const asked = run([])
  assert.equal(asked.status, 1)
  for (const said of ['pass through Cloudflare, which could read them', 'promises no uptime', 'drops out of it', 'https://www.cloudflare.com/website-terms/', `the cloudflared that is already on this computer: ${cloudflared}`]) {
    assert.ok(asked.stdout.includes(said), `${said}\n${asked.stdout}`)
  }
  assert.match(asked.stderr, /Nothing was changed\. To turn it on without being asked: npm run tunnel -- --yes/)
  assert.ok(!fs.existsSync(path.join(data, 'tunnel')))

  const on = run(['--yes'])
  assert.equal(on.status, 0, on.stderr)
  assert.match(on.stdout, /The automatic tunnel is on\. Start the voice service, or restart it/)
  assert.doesNotMatch(on.stdout, /PUBLIC_URL is set/)
  assert.deepEqual(automaticTunnel(data), { program: cloudflared, downloaded: '' })
  assert.match(run(['status']).stdout, /^The automatic tunnel is on, with .*cloudflared\.\nThe voice service is not running, so there is no address now\.\n$/)
  assert.match(run(['status'], { PUBLIC_URL: 'https://assistant.example.com' }).stdout, /^PUBLIC_URL is set \(https:\/\/assistant\.example\.com\), so the automatic tunnel isn't used\.$/m)

  assert.match(run(['off']).stdout, /^The automatic tunnel is off\. Restart the voice service/)
  assert.equal(automaticTunnel(data), null)
  const odd = run(['of'])
  assert.equal(odd.status, 2)
  assert.match(odd.stderr, /^Unknown option of\.\nUsage: npm run tunnel \[-- --yes\]/)
})
