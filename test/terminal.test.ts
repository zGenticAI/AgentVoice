// What AgentVoice prints in your terminal (src/terminal.ts), and who else could change a folder of yours
// (src/ownership.ts): text it didn't write can't act on the terminal, a path in a command is one word to a real shell,
// and a folder on the way to your keys or the control socket that others can change is found and refused.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ROOT, keyBroken, required } from '../src/config.ts'
import { controlSocketProblem } from '../src/control-socket.ts'
import { ownerDirProblem } from '../src/home.ts'
import { sharedPlace } from '../src/ownership.ts'
import { privateProblem, writePrivate } from '../src/probe/flux-probe.ts'
import { CONTROL, printable, printableLine, redact, shellArg, shellPath } from '../src/terminal.ts'
import { command, envFor, tempDir } from './layouts.ts'

const ESC = '\u001b'

test('text from a file is printed as characters only: no escape sequence, no made-up line, no reordered text', () => {
  assert.equal(printableLine(`Q4${ESC}]0;x\u0007 plan\r\nDone.\u202egnp\u009b2J`), 'Q4\\u001b]0;x\\u0007 plan\\u000d\\u000aDone.\\u202egnp\\u009b2J')
  assert.equal(printable(`a\tb\nc${ESC}[2J\r`), 'a\tb\nc\\u001b[2J\\u000d', 'line breaks and tabs stay where they are meant')
  // Names and signs people write stay as they are, the joiners some scripts and emoji need included.
  for (const plain of ['Résumé · Größe 日本語 – "Q3"', 'می\u200cخواهم', '👩\u200d💻']) assert.equal(printableLine(plain), plain)
  assert.equal(printableLine('a\u{e0041}b\u2028c'), 'a\\u{e0041}b\\u2028c')
  for (const c of ['\n', ESC, '\u007f', '\u0085', '\u2028']) assert.ok(CONTROL.test(`a${c}b`))
})

test('a path in a command is one word to the shell, whatever is in its name', () => {
  const names = ['plain-1.md', 'with space.md', "it's.md", '$(touch planted).md', '`touch planted`.md', 'a;touch planted', '"$HOME".md', '~root', '*', '#x', 'a\\b', 'a&b|c>d', 'line\nbreak', '--exclude', '!!']
  for (const name of names) {
    const run = spawnSync('sh', ['-c', `printf %s ${shellArg(name)}`], { encoding: 'utf8' })
    assert.equal(run.stdout, name.startsWith('-') ? `./${name}` : name)
    assert.equal(run.stderr, '')
  }
  assert.equal(shellArg('/srv/a-b_c.d/e@f'), '/srv/a-b_c.d/e@f', 'no quotes where none are needed')
  assert.equal(shellPath('/h/sam/av', '/h/sam'), '~/av')
  assert.equal(shellPath("/h/sam/it's", '/h/sam'), "'/h/sam/it'\\''s'", '"~" isn\'t expanded in quotes, so the whole path')
})

test('who could change a folder: another user on the way to it, or a link of theirs, as given and with links resolved', t => {
  const tmp = tempDir(t, 'av-shared-')
  const you = { uid: process.geteuid?.() ?? 0, groupOfYours: () => false }
  const mine = path.join(tmp, 'mine/av')
  fs.mkdirSync(mine, { recursive: true, mode: 0o700 })
  assert.equal(sharedPlace(mine, you), null)
  assert.equal(sharedPlace(path.join(mine, 'not/yet'), you), null, 'as far as it exists')
  const open = path.join(tmp, 'open')
  fs.mkdirSync(path.join(open, 'av'), { recursive: true, mode: 0o700 })
  fs.chmodSync(open, 0o777)
  assert.deepEqual([sharedPlace(path.join(open, 'av'), you)?.at, sharedPlace(path.join(open, 'av'), you)?.who], [open, 'write'])
  // A link in the shared folder to a private one: whoever can write there could point it elsewhere. And one in a
  // private folder to somewhere shared.
  fs.symlinkSync(mine, path.join(open, 'link'))
  assert.equal(sharedPlace(path.join(open, 'link'), you)?.at, open)
  fs.symlinkSync(path.join(open, 'av'), path.join(tmp, 'mine/link'))
  assert.equal(sharedPlace(path.join(tmp, 'mine/link'), you)?.at, open)
  // A link on the way whose own end is fine: it leads through a folder others can write.
  fs.symlinkSync(mine, path.join(open, 'hop'))
  fs.symlinkSync(path.join(open, 'hop'), path.join(tmp, 'start'))
  assert.equal(sharedPlace(path.join(tmp, 'start'), you)?.at, open)
  fs.chmodSync(open, 0o1777)
  assert.equal(sharedPlace(path.join(open, 'av'), you), null, "as in /tmp, where only an entry's owner may move it")
  // The same, to someone these folders don't belong to.
  assert.equal(sharedPlace(mine, { ...you, uid: 54321 })?.who ?? 'root', you.uid === 0 ? 'root' : 'owner')
})

test('an AGENTVOICE_HOME others could change is refused before its .env is read, by every command', t => {
  const tmp = fs.realpathSync(tempDir(t, 'av-home-'))
  const you = { uid: process.geteuid?.() ?? 0, groupOfYours: () => false }
  const shared = path.join(tmp, "team's")
  const dir = path.join(shared, 'av')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(dir, '.env'), 'PLANTED=1\n', { mode: 0o600 })
  assert.equal(ownerDirProblem(dir, tmp, you), '')
  fs.chmodSync(shared, 0o777)
  assert.equal(
    ownerDirProblem(dir, tmp, you),
    "AGENTVOICE_HOME is ~/team's/av, and others could change what is in it: ~/team's, which its group or others can write to (its mode is 777; " +
      `to make it yours alone, run chmod go-w '${tmp}/team'\\''s' and this again). Its .env holds your keys and says what AgentVoice does, so give it a folder only you can change, such as ~/.agentvoice.`,
  )
  assert.match(ownerDirProblem(path.join(shared, 'new'), tmp, you), /others could change/, 'one init has yet to make, too')
  fs.chmodSync(shared, 0o700)
  fs.chmodSync(path.join(dir, '.env'), 0o666)
  assert.match(ownerDirProblem(dir, tmp, you), /av\/\.env, which its group or others can write to \(its mode is 666/)
  // ~/.agentvoice, in your home folder, is left to check's warnings.
  fs.mkdirSync(path.join(shared, '.agentvoice'))
  fs.chmodSync(shared, 0o777)
  assert.equal(ownerDirProblem(path.join(shared, '.agentvoice'), shared, you), '')
})

test('a CONTROL_SOCKET below a folder others could change is refused, though its own folder is private', t => {
  const tmp = tempDir(t, 'av-socket-')
  const shared = path.join(tmp, 'shared')
  const real = path.join(tmp, 'real')
  for (const dir of [shared, real, path.join(shared, 'av')]) fs.mkdirSync(dir, { mode: 0o700 })
  fs.symlinkSync(real, path.join(shared, 'link'))
  assert.equal(controlSocketProblem(path.join(shared, 'av/control.sock')), '')
  assert.equal(controlSocketProblem(path.join(shared, 'link/control.sock')), '')
  fs.chmodSync(shared, 0o777)
  for (const name of ['av', 'link']) assert.match(controlSocketProblem(path.join(shared, name, 'control.sock')), /can't be used: others could change .*shared, which its group or others can write to/)
})

test('a private file is written beside the old one and put in its place: a link is never written through, and a shared folder is refused', t => {
  const tmp = tempDir(t, 'av-private-')
  const target = path.join(tmp, 'theirs.txt')
  fs.writeFileSync(target, 'theirs\n', { mode: 0o644 })
  const file = path.join(tmp, 'out.json')
  fs.symlinkSync(target, file)
  writePrivate(file, 'mine\n')
  assert.equal(fs.readFileSync(target, 'utf8'), 'theirs\n')
  assert.ok(!fs.lstatSync(file).isSymbolicLink())
  assert.equal(fs.readFileSync(file, 'utf8'), 'mine\n')
  // One that was there, and open to others: whoever has it open doesn't see what is written.
  const old = path.join(tmp, 'old.json')
  fs.writeFileSync(old, 'old\n', { mode: 0o644 })
  const held = fs.openSync(old, 'r')
  writePrivate(old, 'new\n')
  assert.equal(fs.readFileSync(held, 'utf8'), 'old\n')
  fs.closeSync(held)
  assert.equal(fs.statSync(old).mode & 0o777, 0o600)
  const shared = path.join(tmp, 'shared')
  fs.mkdirSync(shared)
  fs.chmodSync(shared, 0o777)
  assert.throws(() => writePrivate(path.join(shared, 'x.json'), 'mine'), /can't be written there, for you only: others could change .*shared, which its group or others can write to/)
  assert.deepEqual(fs.readdirSync(shared), [])
  assert.match(privateProblem(shared), /isn't a plain file/)
  assert.deepEqual(fs.readdirSync(tmp).sort(), ['old.json', 'out.json', 'shared', 'theirs.txt'], 'no temporary file left')
})

test('a key with a line break in it is refused by name, never quoted, before it can be sent', t => {
  const key = `sk-made-up${'\n'}second-line`
  t.after(() => delete process.env.MADE_UP_API_KEY)
  process.env.MADE_UP_API_KEY = key
  assert.throws(() => required('MADE_UP_API_KEY'), (err: Error) => /^MADE_UP_API_KEY has a space, a line break or another character/.test(err.message) && !/made-up|second/.test(err.message))
  process.env.MADE_UP_API_KEY = ' sk-made-up_1.2-3 '
  assert.equal(required('MADE_UP_API_KEY'), 'sk-made-up_1.2-3')
  assert.deepEqual(['a b', 'a\tb', 'a\u0000b', 'aé', 'a\u200bb'].map(keyBroken), [true, true, true, true, true])
  assert.equal(redact('"abcd" is an invalid header value', ['abcd']), '"[key]" is an invalid header value')
  // npm run check: no request is made with one, and its output, which bug reports ask for, never holds it.
  const broken = { ANTHROPIC_API_KEY: key, DEEPGRAM_API_KEY: key, ELEVENLABS_API_KEY: key, ELEVENLABS_VOICE_ID: 'made-up-voice' }
  const run = command(ROOT, 'src/cli/check.ts', [], envFor({ OWNER_NAME: 'Sam', ...broken }), ROOT)
  assert.equal(run.status, 1)
  for (const name of ['ANTHROPIC_API_KEY', 'DEEPGRAM_API_KEY', 'ELEVENLABS_API_KEY']) assert.match(run.stdout, new RegExp(`✗ .*: ${name} has a space, a line break`))
  assert.doesNotMatch(run.stdout + run.stderr, /sk-made-up|second-line/)
})
