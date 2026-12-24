// "Alex, stay quiet", "Alex, answer in the chat" and "Alex, you can talk again": which lines ask for them, and that no
// other line does (src/brain/mode.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { type Mode, makeModeRules } from '../src/brain/mode.ts'
import { makeNameRules } from '../src/brain/text.ts'
import { ALEX_PROFILE } from '../src/identity.ts'
import { LANGUAGE_PACKS } from '../src/languages.ts'

const mode = makeModeRules(ALEX_PROFILE, null)
/** The lines of a list that are not read as wanted. */
const wrong = (lines: readonly string[], want: Mode | null, now: Mode, rules = mode) => lines.filter(l => (rules(l, now)?.mode ?? null) !== want).map(l => `${l} -> ${rules(l, now)?.mode}`)

test('stay quiet: said by name, as the whole request, for a while or until someone says so', () => {
  assert.deepEqual(wrong([
    'Alex, stay quiet.', 'alex stay quiet', 'Alex, please stay quiet for now.', 'Alex, can you stay quiet, please?', 'Alex. Stay quiet.', 'Stay quiet, Alex.', 'Thanks, stay quiet, Alex.', 'OK Alex, keep quiet please',
    'Alex, um, stay quiet.', 'Alec, stay silent.', 'Ionics, stay quiet.', 'Alex, stay quiet until I say so.', 'Alex, stay quiet while we talk about this.', 'Alex, stay quiet for the rest of the meeting.',
    'Alex, be quiet for now.', 'Alex, be quiet for the rest of the meeting.', 'Alex, be quiet until I tell you.', 'Alex, mute yourself.', 'Alex, go on mute.', "Alex, don't talk for now.", "Alex, don't say anything.",
    'Alex, I need you to stay quiet.', 'Alex, you can stay quiet now.', "Alex, stay quiet, we're talking about something private.", 'Alex, stay quiet. Sarah, what do you think?', 'Alex, just stay quiet, okay?',
  ], 'quiet', 'aloud'), [])
})

test('answer in the chat: from now on, and not for one answer or with a question', () => {
  assert.deepEqual(wrong([
    'Alex, answer in the chat.', 'alex answer in the chat', 'Alex, can you answer in the chat?', 'Alex, please reply in the chat from now on.', 'Alex, only answer in the chat.', 'Answer in the chat, Alex.', 'Alex, use the chat please.',
    'Alex, put your answers in the chat.', 'Alex, answer questions in the chat.', "Alex, answer in the chat, we're short of time.", 'Alex, you can answer in the chat.', 'Alex, answer in chat only.',
  ], 'chat', 'aloud'), [])
  assert.deepEqual(wrong([
    'Alex, can you answer that in the chat?', "Alex, answer in the chat, what's the timeline?", "Alex, answer in the chat. What's the timeline?", 'Alex, can you put the link in the chat?', "Alex, what's in the chat?", "Alex, what's the timeline? Answer in the chat.",
  ], null, 'aloud'), [])
})

test('you can talk again: only while it is quiet, or answers in the chat', () => {
  const lines = [
    'Alex, you can talk again.', 'alex you can talk again', 'Alex, you can talk now.', 'Alex, you can speak.', 'You can talk again, Alex.', 'Alex, start talking again.', 'Alex, unmute yourself.', 'Alex, unmute.', 'Alex, answer out loud again.',
    'Alex, please answer aloud.', "Alex, you don't have to stay quiet anymore.", 'Alex, come off mute.', 'Alex. You can talk again.', 'Alex, you can answer aloud again, thanks.', 'Alex, feel free to speak again.', "OK Alex, you can talk again, we're done with that.",
  ]
  for (const now of ['quiet', 'chat'] as const) assert.deepEqual(wrong(lines, 'aloud', now), [])
  assert.deepEqual(wrong(lines, null, 'aloud'), [])
  assert.equal(mode('Alex, answer in the chat.', 'quiet')?.mode, 'chat')
  assert.equal(mode('Alex, stay quiet.', 'chat')?.mode, 'quiet')
})

test('for how long: to the end, for a time, or while something goes on; "for a second" only stops it', () => {
  assert.deepEqual(wrong([
    'Alex, stay quiet until the end of the call.', 'Alex, please be quiet until the end of this call.', 'Alex, stay quiet until the questions.', 'Alex, stay quiet for ten minutes.', 'Alex, be quiet for ten minutes.', 'Alex, stay quiet until I say you can talk.', 'Alex, stay quiet until I have asked Bob about it.', 'Alex, I would like you to stay quiet.', 'Alex, stay quiet and just listen.', 'Alex, stay quiet the rest of the meeting.',
  ], 'quiet', 'aloud'), [])
  assert.deepEqual(wrong([
    'Alex, answer in the chat for the rest of the meeting.', 'Alex, answer in the chat until the end.', 'Alex, answer in the chat while Priya is presenting.', 'Alex, please answer in the chat during the demo.',
    'Alex, stay quiet, just answer in the chat.', "Alex, don't talk, answer in the chat.", 'Alex, stay quiet and answer in the chat.', 'Alex, stay quiet. Just answer in the chat.', 'Alex, stay quiet but answer in the chat.', 'Alex, answer in the chat. Do not talk.', 'Alex, can you answer in the chat, for the rest of the meeting?',
  ], 'chat', 'aloud'), [])
  assert.deepEqual(wrong([
    'Alex, be quiet for a second.', 'Alex, be quiet for a moment, please.', 'Alex, stay quiet until we need you.', 'Alex, stay quiet until someone asks you.', 'Alex, stay quiet except for questions.', 'Alex, stay quiet unless you are asked.',
    'Alex, answer in the chat for the question Omar asked.', 'Alex, answer in the chat, tell us the timeline.', "Alex, answer in the chat while we talk: what's the timeline?", 'Alex, answer in the chat for the rest of the call, what is the budget?',
  ], null, 'aloud'), [])
})

test('more ways to make it talk again; "answer again" in the chat asks for the answer, not for its voice', () => {
  assert.deepEqual(wrong([
    'Alex, you can now talk again.', 'Alex, you can answer.', 'Alex, you can answer now.', 'Alex, you can unmute.', 'Alex, can you speak?', "Alex, you're allowed to talk again.", 'Alex, stop being quiet.', 'Alex, no need to stay quiet anymore.', 'Alex, please speak.',
  ], 'aloud', 'quiet'), [])
  assert.deepEqual(wrong(['Alex, please answer now.', 'Alex, answer again.', 'Alex, can you speak to the budget?', 'Alex, can you answer?'], null, 'chat'), [])
  assert.deepEqual(wrong(['Alex, answer out loud again.', 'Alex, you can now talk again.', 'Alex, stop answering in the chat.', 'Alex, you can stop being quiet.'], 'aloud', 'chat'), [])
})

test('"you can talk again" with a question asks for its answer too', () => {
  for (const line of ["Alex, you can talk again. What's the timeline?", "Alex, you can talk again, what's the timeline?", 'Alex, you can talk again. Can you tell us the timeline', 'You can talk again, Alex. What is the timeline?']) {
    assert.deepEqual(mode(line, 'quiet'), { mode: 'aloud', asks: true }, line)
  }
  assert.deepEqual(mode("Alex, you can talk again. We're done with that.", 'quiet'), { mode: 'aloud', asks: false })
  for (const line of ['Alex, ya puedes hablar. ¿Cuál es el plazo?', 'Alex, ya puedes hablar, ¿cuál es el plazo?']) {
    assert.deepEqual(makeModeRules(ALEX_PROFILE, LANGUAGE_PACKS.es)(line, 'quiet'), { mode: 'aloud', asks: true }, line)
  }
})

test('after thanks, only "you can talk again" is for it; after its name alone, a remark that names nobody may follow', () => {
  assert.deepEqual(wrong(['Thanks, Alex. You can talk again.', 'Welcome back, Alex. You can talk again.', "Alex. You can talk again, we're done.", "Alex. You can talk again, what's the timeline?"], 'aloud', 'quiet'), [])
  assert.deepEqual(wrong(['Alex. Stay quiet, this part is private.'], 'quiet', 'aloud'), [])
})

test('said to someone else: after thanks or a greeting, with their name, or in a window where the name is left out', () => {
  assert.deepEqual(wrong([
    'Thanks, Alex. Please stay on mute while Priya presents.', 'Thanks, Alex. Can you mute yourself, Bob?', 'Thanks, Alex. Please mute, everyone.', 'Hi Alex. Please stay muted during the presentation.', 'Thanks, Alex. Please use the chat, everyone.', 'Alex. Please mute, everyone.',
  ], null, 'aloud'), [])
  assert.deepEqual(wrong(['Thanks, Alex. You can speak, Priya.', 'Alex. You can speak, Priya.'], null, 'quiet'), [])
  const nameless = (line: string, now: Mode) => mode(line, now, 'nameless')?.mode ?? null
  for (const line of ['Sorry, can you mute yourself please?', 'Please mute.', 'Please use the chat.', "Don't talk now.", 'Stay quiet, Sarah.', 'Stay on mute.', 'Stay quiet for now.', 'Please keep quiet while Priya presents.', 'Please put your answers in the chat, thanks.', 'Can you reply in the chat, please?']) assert.equal(nameless(line, 'aloud'), null, line)
  for (const line of ['You can speak.', 'Unmute yourself.', 'You can talk now, Priya.']) assert.equal(nameless(line, 'chat'), null, line)
  assert.equal(nameless('You can talk again.', 'chat'), 'aloud')
  assert.equal(mode('Mute yourself.', 'aloud', 'called')?.mode, 'quiet')
  const es = makeModeRules(ALEX_PROFILE, LANGUAGE_PACKS.es)
  assert.equal(es('Silénciate.', 'aloud', 'nameless'), null)
  assert.equal(es('Responde en el chat.', 'aloud', 'nameless'), null)
  assert.equal(es('Gracias, Alex. Puedes volver a hablar.', 'quiet')?.mode, 'aloud')
  assert.equal(es('Alex, puedes hablar, ya hemos terminado.', 'quiet')?.mode, 'aloud')
})

test('what is not such a request: other words, no name, or one that waits to be asked', () => {
  for (const now of ['aloud', 'quiet', 'chat'] as const) {
    assert.deepEqual(wrong([
      'Stay quiet.', 'Please stay quiet, Sarah.', 'Alex stayed quiet.', 'I told Alex to stay quiet.', 'Alex, why did you stay quiet?', 'Alex, stay quiet until we ask you something.', 'Alex, stay quiet unless someone calls you.', "Alex, don't stay quiet.",
      'Alex, be quiet.', 'Alex, stop.', 'Alex, mute Sarah.', "Alex, don't talk about the merger.", 'Alex, please leave.', 'Alex, can you talk about the budget?', "Alex, you can talk to Sam's team about it.", 'We answer in the chat.', 'Alexis, stay quiet.', 'Did Alex answer in the chat?',
      'Should Alex stay quiet?', '', '...', 'Alex?', `Alex, ${'please '.repeat(200)}stay quiet.`,
    ], null, now), [])
  }
})

test('no line of the recorded corpus is one', () => {
  const corpus = JSON.parse(fs.readFileSync(new URL('./fixtures/name-corpus.json', import.meta.url), 'utf8'))
  const lines: string[] = corpus.lines.map((l: { line: string }) => l.line.replaceAll('{Name}', 'Alex').replaceAll('{name}', 'alex'))
  assert.ok(lines.length > 1000)
  const read = lines.flatMap(l => (['aloud', 'quiet'] as const).flatMap(now => (mode(l, now) ? [`${now}: ${l} -> ${mode(l, now)!.mode}`] : [])))
  assert.deepEqual(read, [])
})

const LINES: Record<string, { quiet: string[]; chat: string[]; aloud: string[]; none: string[] }> = {
  es: { quiet: ['Alex, quédate en silencio hasta el final de la reunión.', 'Alex, quédate en silencio, por favor.', 'Quédate callado, Alex.', 'Alex. Guarda silencio.'], chat: ['Alex, responde en el chat a partir de ahora.', 'Alex, responde en el chat.', 'Alex, por favor, contesta en el chat.'], aloud: ['Alex, puedes hablar.'], none: ['Alex, silencio.', 'Alex responde en el chat.', 'Alex, ¿qué hay en el chat?', 'Quédate en silencio.'] },
  fr: { quiet: ["Alex, reste silencieux jusqu'à la fin de la réunion.", 'Alex, reste silencieux.', "Alex, s'il te plaît, reste en silence.", 'Restez silencieux, Alex.'], chat: ['Alex, réponds dans le chat.', 'Alex, vous pouvez répondre dans le chat ?'], aloud: ['Alex, tu peux parler.'], none: ['Alex, tais-toi.', 'Alex reste silencieux.', 'Alex, réponds à Marie dans le chat.', "Alex, qu'est-ce qu'il y a dans le chat ?"] },
  de: { quiet: ['Alex, bleib bitte still bis zum Ende.', 'Alex, bleib still.', 'Alex, bitte bleiben Sie ruhig.', 'Bleib still, Alex.'], chat: ['Alex, antworte im Chat.', 'Alex, bitte antworten Sie nur im Chat.'], aloud: ['Alex, du kannst wieder sprechen.', 'Alex, du kannst jetzt wieder sprechen.'], none: ['Alex, sei still.', 'Alex, was steht im Chat?', 'Bleib still.', 'Alex, stopp.'] },
  pt: { quiet: ['Alex, fique em silêncio até o fim da reunião.', 'Alex, fica em silêncio.', 'Alex, por favor, fique quieto.', 'Fique em silêncio, Alex.'], chat: ['Alex, responda no chat.', 'Alex, pode responder no chat?'], aloud: ['Alex, já pode falar.'], none: ['Alex, silêncio.', 'Alex fica em silêncio.', 'Alex, o que está no chat?'] },
  it: { quiet: ['Alex, resta in silenzio fino alla fine.', 'Alex, resta in silenzio.', 'Alex, per favore, stai zitto.', 'Resti in silenzio, Alex.'], chat: ['Alex, rispondi in chat.', 'Alex, puoi rispondere nella chat?'], aloud: ['Alex, puoi parlare.'], none: ['Alex, silenzio.', 'Alex resta in silenzio.', "Alex, cosa c'è nella chat?"] },
}
for (const pack of Object.values(LANGUAGE_PACKS)) {
  test(`${pack.english}: the same three, its own words and the English ones; the phrases it teaches work, and "be quiet" stays "stop"`, () => {
    const rules = makeModeRules(ALEX_PROFILE, pack)
    const t = LINES[pack.code]
    const { isCancelRequest, isLeaveRequest } = makeNameRules(ALEX_PROFILE, pack)
    assert.deepEqual([
      ...wrong([...t.quiet, pack.quietPhrase('Alex'), 'Alex, stay quiet.'], 'quiet', 'aloud', rules),
      ...wrong([...t.chat, 'Alex, answer in the chat.'], 'chat', 'aloud', rules),
      ...wrong([...t.aloud, pack.aloudPhrase('Alex'), 'Alex, you can talk again.'], 'aloud', 'quiet', rules),
      ...wrong(t.aloud, null, 'aloud', rules),
      ...wrong([...t.none, pack.leavePhrase('Alex'), pack.samples.question('Alex'), pack.samples.mention('Alex')], null, 'quiet', rules),
    ], [])
    for (const line of [...t.quiet, ...t.chat, ...t.aloud]) assert.ok(!isLeaveRequest(line) && !isCancelRequest(line), line)
  })
}
