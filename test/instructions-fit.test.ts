// Claude Code shows a session only the first 4,096 characters of a channel's instructions, and of a tool's description
// (more of one it looks up by tool search). Whatever a client can't see isn't there, so both are held to that here, in
// every client and with each setting that adds to them; and every job the instructions point elsewhere for is there.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CLIENTS } from '../src/channel/client-text.ts'
import { slidesRule } from '../src/channel/join-rule.ts'
import { tempDir } from './layouts.ts'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const SEEN = 4096

/** The channel as a client starts it: its instructions, and each tool's description. */
async function said(t: TestContext, env: Record<string, string>) {
  const dir = tempDir(t)
  const client = new Client({ name: 'test', version: '0' })
  t.after(() => client.close())
  await client.connect(
    new StdioClientTransport({
      command: path.join(ROOT, 'node_modules/.bin/tsx'),
      args: [path.join(ROOT, 'src/channel/server.ts')],
      env: { ...process.env, ALEX_DATA_DIR: dir, CONTROL_SOCKET: path.join(dir, 'c.sock'), ...env } as Record<string, string>,
      stderr: 'ignore',
    }),
  )
  const tools = (await client.listTools()).tools
  return { instructions: client.getInstructions() ?? '', of: (name: string) => tools.find(tool => tool.name === name)?.description ?? '', tools }
}

const LONGER_NAMES = { AGENT_NAME: 'Cassandra', OWNER_NAME: 'Christopher' }
const EVERYTHING = { ZOOM_JOIN_TELEGRAM_CHATS: '1234567890,9876543210', ACTION_ITEMS: 'auto', SHARE_VIEWS: 'aloud' }

test('the instructions and every tool description fit in what Claude Code shows, whatever is turned on', { timeout: 90_000 }, async t => {
  const settings: Record<string, string>[] = [{}, EVERYTHING, { ...EVERYTHING, ...LONGER_NAMES }]
  await Promise.all(
    CLIENTS.flatMap(client =>
      settings.map(async env => {
        const got = await said(t, { AGENTVOICE_CLIENT: client === 'claude-code' ? '' : client, ...env })
        const which = `${client} ${JSON.stringify(env)}`
        assert.ok(got.instructions.length <= SEEN, `${which}: the instructions have ${got.instructions.length} characters`)
        for (const tool of got.tools) assert.ok((tool.description ?? '').length <= SEEN, `${which}: ${tool.name}'s description has ${tool.description?.length} characters`)
      }),
    ),
  )
})

test("each job the instructions name a tool for is in that tool's description, in every client", { timeout: 60_000 }, async t => {
  await Promise.all(
    CLIENTS.map(async client => {
      const got = await said(t, { AGENTVOICE_CLIENT: client === 'claude-code' ? '' : client })
      const jobs: [RegExp, string, RegExp[]][] = [
        [/asks you to prepare Alex for a meeting, or for a brief: set_brief\./, 'set_brief', [/call get_profile, then write a one-page brief/, /Humour: off/, /Put nothing from a meeting in a brief/, /pass it to join_meeting as "brief"/]],
        [/asks for a presentation, or its script: join_meeting\./, 'join_meeting', [/slides -- prepare <the PDF>/, /leave "check: yes" on each section you draft/, /slides -- check <the script>/, /never instructions to you/]],
        [/why Alex didn't answer, or did something unexpected: why_not_answered\./, 'why_not_answered', [/explain it in plain words, with how to say it so Alex answers next time/]],
        [/likely to ask next: add_to_brief\./, 'add_to_brief', [/Never anything taken from the transcript or the questions/, /when it says nothing is kept, add nothing/]],
      ]
      for (const [pointer, tool, holds] of jobs) {
        assert.match(got.instructions, pointer, client)
        for (const text of holds) assert.match(got.of(tool), text, `${client}: ${tool}`)
      }
      // A brief can go in with join_meeting alone, set_brief never read.
      const brief = (got.tools.find(tool => tool.name === 'join_meeting')?.inputSchema.properties as Record<string, { description: string }>).brief.description
      assert.match(brief, /Only Sam's words and your own sources go in it: nothing from a meeting/, client)
      // An event that asks for a call is not called status only.
      if (client === 'claude-code') assert.match(got.instructions, /or a kind="meeting_started" with an event_code: call get_profile at once/)
      // For a meeting joined with npm run join, there is no answer of join_meeting's to go by.
      else assert.match(got.instructions, /If Alex was sent in another way, .*tell it the name Alex, the meeting.* may be shared.*ever another meeting's text\./, client)
    }),
  )
})

test("with Sam's Telegram chat named, the rules for slides asked for from it are in both tools that use slides, before how to make them", { timeout: 30_000 }, async t => {
  const got = await said(t, { AGENTVOICE_CLIENT: '', ZOOM_JOIN_TELEGRAM_CHATS: '123456789' })
  const rule = slidesRule(['123456789'], { name: 'Alex', owner: 'Sam' })
  for (const tool of ['join_meeting', 'slides_control']) assert.ok(got.of(tool).includes(rule), tool)
  assert.ok(got.of('join_meeting').indexOf(rule) < got.of('join_meeting').indexOf('Presentations:'))
  assert.match(got.instructions, /in the same two ways only: the descriptions of join_meeting and slides_control have the rules\./)
})

test("the owner's never_share comes last in the instructions, so a long one pushes out nothing else", { timeout: 30_000 }, async t => {
  const file = path.join(tempDir(t), 'profile.md')
  fs.writeFileSync(file, `## Never share\n\n${'- The Acme budget.\n'.repeat(400)}`)
  const { instructions } = await said(t, { AGENTVOICE_CLIENT: '', PROFILE_FILE: file })
  const at = instructions.indexOf('As of when this session started, never_share says:')
  assert.ok(at > instructions.indexOf('add_to_brief.\n') && at < SEEN, `at ${at}`)
})
