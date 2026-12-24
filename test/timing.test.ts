// The log's [timing] line: how long each answer took, stage by stage. Times only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type Anthropic from '@anthropic-ai/sdk'
import { Brain } from '../src/brain/brain.ts'
import { AnswerTimer, type Stage, type TurnEnd } from '../src/pipeline/timing.ts'

/** A timer whose stages come at these times (ms after the turn ended). */
function timed(stages: [Stage, number][], turnEnd?: TurnEnd) {
  let now = 1000
  const timer = new AnswerTimer(turnEnd, () => now)
  for (const [stage, at] of stages) {
    now = 1000 + at
    timer.mark(stage)
  }
  return timer
}

test('the line says where the time went', () => {
  const timer = timed([['started', 0], ['first_words', 780], ['to_say', 1050], ['voice', 1620], ['sound', 1621]], { afterWordsMs: 610, trigger: 'model' })
  timer.cached(true)
  assert.equal(
    timer.line('answered'),
    'answered: first sound 1.62 s after the turn ended (Claude 1.05 s (first words 0.78 s), voice 0.57 s); the turn ended 0.61 s after its last word; prompt cache hit',
  )
})

test("waiting on purpose, the owner's session and a turn ended by timeout each show", () => {
  const timer = timed(
    [['started', 2000], ['to_say', 3000], ['voice', 3400], ['sound', 4400], ['session', 9000], ['session_sound', 9500], ['sound', 9999]],
    { afterWordsMs: 5000, trigger: 'timeout' },
  )
  timer.cached(false)
  assert.equal(
    timer.line('session_answered'),
    'session_answered: first sound 4.40 s after the turn ended (waited for the consent line 2.00 s, Claude 1.00 s, voice 0.40 s, waited for someone talking 1.00 s); ' +
      "the owner's session answered at 9.00 s, heard from 9.50 s; the turn ended 5.00 s after its last word; turn ended by timeout; prompt cache miss",
  )
})

test('an answer that came in parts says when the first and the last came', () => {
  let now = 0
  const timer = new AnswerTimer(undefined, () => now)
  for (now of [9000, 12_500, 18_200]) {
    timer.part()
    if (now === 9000) timer.mark('session_sound')
  }
  assert.match(timer.line('session_answered'), /the owner's session answered at 9\.00 s, heard from 9\.00 s, the last of its 3 parts came at 18\.20 s$/)
  // A look at a later part is no wait for the answer: only one before the first is told.
  timer.mark('looked')
  assert.doesNotMatch(timer.line('session_answered'), /still wanted/)
  const whole = new AnswerTimer(undefined, () => 5000)
  whole.part()
  assert.doesNotMatch(whole.line('session_answered'), /parts/)
})

test('a question that never got a sound says so, and only a plain word from speech recognition is logged', () => {
  assert.equal(timed([['started', 0]], { trigger: 'What about the budget?' }).line('failed'), 'failed: no sound')
})

/** A Claude that says one sentence; the first request text it was sent is in sent. */
function fakeClaude() {
  const sent: string[] = []
  const client = {
    messages: {
      stream: (body: { messages: { content: string }[] }) => {
        sent.push(body.messages[0].content)
        const handlers: ((delta: string) => void)[] = []
        return {
          on: (_: string, handler: (delta: string) => void) => handlers.push(handler),
          finalMessage: async () => {
            for (const handler of handlers) handler('In March. ')
            return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'In March.' }], usage: { cache_read_input_tokens: 4000 } }
          },
        }
      },
    },
  } as unknown as Pick<Anthropic, 'messages'>
  return { client, sent }
}

test('Claude is told when a question came in more than one go, and only then; the timer hears its first words and the cache', async () => {
  const { client, sent } = fakeClaude()
  const brain = new Brain(client)
  const heard: string[] = []
  const timing = { firstWords: () => heard.push('words'), cached: (hit: boolean) => heard.push(`cache ${hit}`) }
  const line = { transcript: '', latest: 'Alex, can you tell us when it ships?', brief: '', signal: new AbortController().signal }
  for await (const _ of brain.respond(line)) { /* drained */ }
  for await (const _ of brain.respond({ ...line, inParts: true, timing })) { /* drained */ }
  assert.doesNotMatch(sent[0], /more than one go/)
  assert.match(sent[1], /<\/latest>\n\nIt was said in more than one go\. .*nothing that was meant for someone else\.\n\nReply now\.$/)
  assert.equal(sent[1].replace(/It was said in more than one go\..*\n\n/, ''), sent[0], 'nothing else in the request changes')
  assert.deepEqual(heard, ['words', 'cache true'])
})
