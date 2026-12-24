// get_meeting_record's text: which file it reads, in parts, and what it says when there is nothing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { RECORD_CHARS, recordText } from '../src/channel/record-tool.ts'
import type { MeetingEnd } from '../src/channel/questions.ts'
import { tempDir } from './layouts.ts'

const end = (more: Partial<MeetingEnd>) => ({ transcript_file: '', minutes_file: '', ...more }) as MeetingEnd

test('a long record comes in parts, each saying where the next starts, with no character cut in two', t => {
  const dir = tempDir(t)
  const dirs = { minutes: dir, transcript: dir }
  const text = `${'a'.repeat(RECORD_CHARS - 1)}\u{1F600}${'b'.repeat(100)}`
  const file = path.join(dir, 'm1.md')
  fs.writeFileSync(file, text)
  const ask = (from?: number) => recordText({ meeting: 'm1', part: 'transcript', from }, end({ transcript_file: file }), dirs)
  const body = (r: string) => /<meeting_record>\n([\s\S]*)\n<\/meeting_record>$/.exec(r)?.[1] ?? ''
  const first = ask()
  assert.ok(first.includes(`Characters 0 to ${RECORD_CHARS - 1} of ${text.length}: call again with from ${RECORD_CHARS - 1} for the rest.`), first.slice(0, 300))
  const second = ask(RECORD_CHARS - 1)
  assert.doesNotMatch(second, /call again/)
  assert.equal(body(first) + body(second), text)
  assert.equal(body(ask(10 ** 9)), '')
})

test('only a plain file in the folder such records are in is read: no link, no other folder', t => {
  const tmp = tempDir(t)
  const dirs = { minutes: path.join(tmp, 'minutes'), transcript: path.join(tmp, 'transcripts') }
  for (const dir of [...Object.values(dirs), path.join(tmp, 'other'), path.join(dirs.minutes, 'sub')]) fs.mkdirSync(dir)
  const secret = path.join(tmp, 'other/secret.md')
  fs.writeFileSync(secret, 'SECRET')
  fs.writeFileSync(path.join(dirs.minutes, 'sub/x.md'), 'SECRET')
  fs.symlinkSync(secret, path.join(dirs.minutes, 'link.md'))
  for (const file of [secret, path.join(dirs.minutes, '../other/secret.md'), path.join(dirs.minutes, 'link.md'), path.join(dirs.minutes, 'sub/x.md'), path.join(dirs.minutes, 'gone.md'), dirs.minutes, 'minutes/m1.md']) {
    assert.match(recordText({ meeting: 'm1', part: 'minutes' }, end({ minutes_file: file }), dirs), /^Nothing to show: the minutes file is not there any more, or can't be read\.$/, file)
  }
})

test('with no record it says why', () => {
  const dirs = { minutes: '/m', transcript: '/t' }
  const ask = (part: string, e: MeetingEnd | null) => recordText({ meeting: 'm1', part }, e, dirs)
  assert.match(ask('transcript', end({})), /deleted at a participant's request/)
  assert.match(ask('minutes', end({ no_minutes: 'the meeting was too short.' })), /^Nothing to show: the meeting was too short\.$/)
  assert.match(ask('minutes', end({ minutes_error: 'HTTP 500' })), /writing the minutes failed \(HTTP 500\)/)
  assert.match(ask('minutes', null), /has not heard a meeting with that key end/)
})
