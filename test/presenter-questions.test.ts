// The presenter's time for questions, in a real MeetingSession (test/fixtures/presenter.ts): the wait after an answer,
// "Any questions so far?" between slides, and "never mind, carry on".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CHECKING_LINES, NOT_YET_LINE, PROGRESS_LINES, SLIDES_LINES } from '../src/consent.ts'
import { presenterSlides } from '../src/slides/presenter.ts'
import { parseScript } from '../src/slides/script.ts'
import { LONG, MANIFEST, SCRIPT, done, narrating, start, until, wait } from './fixtures/presenter.ts'

// --- After an answer, and "Any questions so far?" ------------------------------------------------------------------------

const ASKED = SLIDES_LINES.anythingElse
/** Asks mid-narration, and waits for the answer to have been said. */
async function answeredOnce(s: ReturnType<typeof start>, question: string, answer: string) {
  await narrating(s)
  await until(() => s.spoken.includes('Team is twelve dollars.'))
  await wait(50)
  s.said(question)
  await until(() => s.spoken.includes(answer), answer)
}

test('after an answer, a follow-up needs no name, and nothing of the slides is said between', async () => {
  const s = start({
    voice: LONG,
    timing: { followUpMs: 500 },
    answers: [[{ kind: 'say', text: 'It is per month.' }], [{ kind: 'say', text: 'The year after is the same.' }]],
  })
  await answeredOnce(s, 'Alex, is that per month?', 'It is per month.')
  await wait(300)
  // Talk that is not for it leaves the window open.
  s.said('Priya, can you follow up on that?')
  s.said("That's interesting.")
  s.said('Thanks.')
  await wait(300)
  assert.equal(s.presenter.status().held, 'question')
  s.said('And what about the year after?')
  await until(() => s.spoken.includes('The year after is the same.'))
  assert.equal(s.next('It is per month.'), 'The year after is the same.')
  assert.deepEqual(s.answered, ['Alex, is that per month?', 'And what about the year after?'])
  done(s)
})

test('after an answer, quiet: "Anything else on that, or shall I carry on?" once, then the slides go on by themselves', async () => {
  const s = start({ voice: LONG, timing: { followUpMs: 300 }, answers: [[{ kind: 'say', text: 'It is per month.' }]] })
  await answeredOnce(s, 'Alex, is that per month?', 'It is per month.')
  const at = s.spokenAt[s.spoken.indexOf('It is per month.')]
  await until(() => s.spoken.includes('Back to Pricing.'))
  assert.deepEqual(s.after('It is per month.').slice(0, 2), [ASKED, 'Back to Pricing.'])
  assert.ok(s.spokenAt[s.spoken.indexOf(ASKED)] - at >= 300, 'not before the wait is over')
  assert.ok(s.spokenAt[s.spoken.indexOf('Back to Pricing.')] - s.spokenAt[s.spoken.indexOf(ASKED)] >= 150)
  done(s)
})

test('the wait counts from the end of the answer, not from the question', async () => {
  const s = start({ voice: { ...LONG, 'It is per month.': 500 }, timing: { followUpMs: 200 }, answers: [[{ kind: 'say', text: 'It is per month.' }]] })
  await answeredOnce(s, 'Alex, is that per month?', 'It is per month.')
  await until(() => s.spoken.includes(ASKED))
  assert.ok(s.spokenAt[s.spoken.indexOf(ASKED)] - s.spokenAt[s.spoken.indexOf('It is per month.')] >= 690)
  done(s)
})

test('"No, that\'s all.", "carry on" and "Alex, carry on" after an answer carry on at once; "Not yet." to the question holds', async () => {
  for (const line of ["No, that's all, thanks.", "That's fine.", 'Carry on.', 'Alex, carry on.']) {
    const s = start({ voice: LONG, timing: { followUpMs: 60_000 }, answers: [[{ kind: 'say', text: 'It is per month.' }]] })
    await answeredOnce(s, 'Alex, is that per month?', 'It is per month.')
    await wait(150)
    s.said(line)
    await until(() => s.spoken.includes('Back to Pricing.'), line)
    assert.equal(s.answered.length, 1, line)
    done(s)
  }
  const s = start({ voice: LONG, timing: { followUpMs: 60, offerMs: 60_000 }, answers: [[{ kind: 'say', text: 'It is per month.' }], [{ kind: 'say', text: 'Yes, all of them.' }]] })
  await answeredOnce(s, 'Alex, is that per month?', 'It is per month.')
  await until(() => s.spoken.includes(ASKED))
  await wait(100)
  s.said('Not yet.')
  await until(() => s.presenter.status().held === 'asked')
  s.said('Does it cover all the plans?')
  await until(() => s.spoken.includes('Yes, all of them.'), 'the question needs no name')
  await wait(150)
  assert.equal(s.presenter.current, 'held', 'only "carry on" carries on')
  done(s)
})

test('talk over "Anything else on that, or shall I carry on?" is the answer to it', async () => {
  const s = start({ voice: { ...LONG, [ASKED]: 400 }, paced: new Set([ASKED]), timing: { followUpMs: 60, offerMs: 60_000 }, answers: [[{ kind: 'say', text: 'It is per month.' }]] })
  await answeredOnce(s, 'Alex, is that per month?', 'It is per month.')
  await until(() => s.spoken.includes(ASKED))
  await wait(100)
  s.flux.turn('StartOfTurn', '')
  s.flux.turn('Update', 'No that is')
  s.flux.turn('EndOfTurn', "No, that's all.")
  await until(() => s.spoken.includes('Back to Pricing.'))
  done(s)
})

test('after "Of course, go ahead." the slides wait for the question, for longer', async () => {
  const s = start({
    voice: LONG, timing: { followUpMs: 60, inviteMs: 600 },
    answers: [[{ kind: 'say', text: 'Of course, go ahead.' }], [{ kind: 'say', text: 'It is per month.' }]],
  })
  await answeredOnce(s, 'Alex, can I ask a question?', 'Of course, go ahead.')
  await wait(400)
  assert.equal(s.presenter.status().held, 'question')
  assert.equal(s.after('Of course, go ahead.').length, 0, 'nothing said while they think')
  s.said('The twelve dollars, per month or per year')
  await until(() => s.spoken.includes('It is per month.'), 'the question, which needs neither the name nor a question mark')
  // No question comes: asked once, then on.
  await until(() => s.spoken.includes('Back to Pricing.'))
  done(s)
})

test('with SLIDES_FOLLOW_UP_SECONDS=0 the slides go on as they did: no window, and nothing asked', async () => {
  const s = start({ voice: LONG, answers: [[{ kind: 'say', text: 'It is per month.' }]] })
  await answeredOnce(s, 'Alex, is that per month?', 'It is per month.')
  await until(() => s.spoken.includes('Back to Pricing.'))
  assert.equal(s.next('It is per month.'), 'Back to Pricing.')
  done(s)
})

/** Seven slides, "One." to "Seven.", with the front matter and keys given. */
const seven = (front: string, keys: Record<number, string> = {}) => {
  const words = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven']
  const text = `---\ndeck: test-deck-abcdef\n${front}---\n${words.map((w, i) => `\n## ${i + 1} · Slide ${w}\n${keys[i + 1] ?? ''}\n${w}.\n`).join('')}`
  const parsed = parseScript(text)
  assert.deepEqual(parsed.errors, [])
  return presenterSlides(parsed.script!, { ...MANIFEST, pages: 7, slides: words.map((title, i) => ({ ...MANIFEST.slides[0], n: i + 1, title })) })
}
const CHECKS = SLIDES_LINES.questions
/** The spoken deck, from the first slide. */
const deckOf = (s: ReturnType<typeof start>) => s.spoken.slice(s.spoken.indexOf('One.'))

test('with questions-every: 3 it asks after slides 3 and 6 in turn, and silence or "no" carries on; without it, never', async () => {
  const s = start({ deck: seven('questions-every: 3\n') })
  s.surface.calls.length = 0
  await narrating(s)
  await until(() => s.spoken.includes(CHECKS[0]))
  await until(() => s.surface.calls.includes('questions on'), 'the slides page says so')
  assert.equal(s.presenter.status().held, 'questions')
  const doing = () => s.ws.sent.filter((m): m is string => typeof m === 'string').map(m => JSON.parse(m)).filter(m => m.type === 'doing').map(m => m.state)
  await until(() => doing().at(-1) === 'taking questions', 'and so does the camera tile')
  await until(() => s.spoken.includes('Four.'))
  await until(() => s.surface.calls.at(-1) !== 'questions on' && s.surface.calls.includes('questions off'))
  assert.notEqual(doing().at(-1), 'taking questions')
  await until(() => s.presenter.current === 'qa')
  assert.deepEqual(deckOf(s), ['One.', 'Two.', 'Three.', CHECKS[0], 'Four.', 'Five.', 'Six.', 'Seven.'], 'not just before the last slide')
  done(s)

  const eight = start({ deck: seven('questions-every: 2\n'), timing: { questionsMs: 60_000 } })
  await narrating(eight)
  await until(() => eight.spoken.includes(CHECKS[0]))
  await wait(50)
  eight.said('No.')
  await until(() => eight.spoken.includes(CHECKS[1]))
  await wait(50)
  eight.said("No, we're good, carry on.")
  await until(() => eight.presenter.current === 'qa')
  assert.deepEqual(deckOf(eight), ['One.', 'Two.', CHECKS[0], 'Three.', 'Four.', CHECKS[1], 'Five.', 'Six.', 'Seven.'])
  assert.equal(eight.answered.length, 0)
  done(eight)

  const off = start({ deck: seven('') })
  await narrating(off)
  await until(() => off.presenter.current === 'qa')
  assert.deepEqual(deckOf(off), ['One.', 'Two.', 'Three.', 'Four.', 'Five.', 'Six.', 'Seven.'])
  assert.ok(!off.surface.calls.some(c => c.startsWith('questions')))
  done(off)
})

test('a question at "Any questions so far?" needs no name; follow-ups neither; then the next slide, and not the question again at once', async () => {
  const s = start({
    deck: seven('questions-every: 2\n'), timing: { questionsMs: 60_000, followUpMs: 200 },
    answers: [[{ kind: 'say', text: 'It is per month.' }], [{ kind: 'say', text: 'The same.' }]],
  })
  await narrating(s)
  await until(() => s.spoken.includes(CHECKS[0]))
  await wait(50)
  s.said('Priya, did you want to ask something?')
  s.said('Is that per month?')
  await until(() => s.spoken.includes('It is per month.'))
  await wait(60)
  s.said('And the year after, is that the same?')
  await until(() => s.presenter.current === 'qa')
  assert.deepEqual(s.answered, ['Is that per month?', 'And the year after, is that the same?'])
  assert.deepEqual(deckOf(s), ['One.', 'Two.', CHECKS[0], 'It is per month.', 'The same.', ASKED, 'Three.', 'Four.', 'Five.', 'Six.', 'Seven.'])
  done(s)
})

test('"Any questions so far?" is not asked where a question was just answered; "Yes." waits for the question; the next slide can be asked for', async () => {
  const s = start({ deck: seven('questions-every: 3\n'), voice: { 'Two.': 200 }, answers: [[{ kind: 'say', text: 'It is.' }]] })
  await narrating(s)
  await until(() => s.spoken.includes('Two.'))
  await wait(50)
  s.said('Alex, is this recorded?')
  await until(() => s.presenter.current === 'qa')
  assert.ok(!s.spoken.includes(CHECKS[0]))
  done(s)

  const t = start({ deck: seven('', { 1: 'questions: yes\n', 2: 'questions: yes\n' }), timing: { questionsMs: 100, inviteMs: 60_000 } })
  await narrating(t)
  await until(() => t.spoken.includes(CHECKS[0]))
  await wait(40)
  t.said('Yes.')
  await wait(200)
  assert.equal(t.presenter.status().held, 'questions', 'it waits for the question')
  t.said('Next slide.')
  await until(() => t.spoken.includes('Two.'))
  assert.equal(t.next(CHECKS[0]), 'Two.')
  done(t)
})

// --- "Never mind, carry on" ----------------------------------------------------------------------------------------------

test('"Alex, that\'s okay. Carry on." while it answers drops the question, and the slides go on; "Alex, never mind." alone holds them', async () => {
  for (const line of ["Alex, that's okay. Carry on.", 'Alex, never mind, carry on.', "Alex, that's fine, carry on."]) {
    const s = start({ voice: { ...LONG, 'It is a long story.': 2000 }, answers: [[{ kind: 'say', text: 'It is a long story.' }]] })
    await answeredOnce(s, 'Alex, is that per month?', 'It is a long story.')
    await wait(50)
    s.said(line)
    await until(() => s.after('It is a long story.').length > 0, line)
    assert.equal(s.after('It is a long story.')[0], 'Team is twelve dollars.', line)
    assert.equal(s.answered.length, 1)
    done(s)
  }
  const s = start({ voice: { ...LONG, 'It is a long story.': 2000 }, answers: [[{ kind: 'say', text: 'It is a long story.' }]] })
  await answeredOnce(s, 'Alex, is that per month?', 'It is a long story.')
  await wait(50)
  s.said('Alex, never mind.')
  await wait(200)
  assert.equal(s.presenter.status().held, 'asked')
  assert.equal(s.after('It is a long story.').length, 0)
  done(s)
})

// --- The owner's session never answers -----------------------------------------------------------------------------------

test("no answer from Sam's session: something is said all along, then that there is none yet, and the slides go on", async () => {
  const s = start({
    voice: LONG,
    progressAfterMs: 60,
    answers: [[{ kind: 'ask_session', question: 'Is that per month?' }], [{ kind: 'say', text: 'The price is per seat.' }]],
    ask: async (_signal, gaveUp) => {
      await wait(500)
      gaveUp('timeout')
      return null
    },
  })
  await narrating(s)
  await until(() => s.spoken.includes('Team is twelve dollars.'))
  await wait(60)
  s.said('Alex, is that per month?')
  await until(() => s.spoken.includes(NOT_YET_LINE))
  const said = s.spoken.slice(s.spoken.indexOf(CHECKING_LINES[0]))
  assert.deepEqual(said.slice(1, 4), [...PROGRESS_LINES], 'again and again, in other words')
  await until(() => s.after('The price is per seat.').length > 0, 'the slides go on by themselves')
  assert.equal(s.next(NOT_YET_LINE), 'The price is per seat.', 'what the brief does say')
  assert.equal(s.next('The price is per seat.'), 'Back to Pricing.')
  assert.equal(s.asked.length, 1)
  done(s)
})

test('"Alex, that\'s okay. Carry on." while it waits for Sam\'s session stops the wait, and the slides go on', async () => {
  let stopped = false
  const s = start({
    voice: LONG,
    answers: [[{ kind: 'ask_session', question: 'Is that per month?' }]],
    ask: signal => new Promise(r => signal.addEventListener('abort', () => (stopped = true, r(null)))),
  })
  await narrating(s)
  await until(() => s.spoken.includes('Team is twelve dollars.'))
  await wait(60)
  s.said('Alex, is that per month?')
  await until(() => s.spoken.includes(CHECKING_LINES[0]))
  await wait(60)
  s.said("Alex, that's okay. Carry on.")
  await until(() => s.after(CHECKING_LINES[0]).length > 0, 'the slides')
  assert.equal(s.next(CHECKING_LINES[0]), 'Team is twelve dollars.')
  assert.equal(stopped, true)
  assert.equal(s.answered.length, 1)
  done(s)
})

test('talk over "Shall I carry on?" is the answer to it, and never leaves the slides stopped', async () => {
  const ASK = SLIDES_LINES.shallCarryOn
  for (const [reply, kept] of [['Yes, please.', false], ['No, wait.', true]] as const) {
    const s = start({ voice: { ...LONG, [ASK]: 400 }, paced: new Set([ASK]) })
    await narrating(s)
    await until(() => s.spoken.includes('Team is twelve dollars.'))
    await wait(50)
    s.said('Is that the price from last year or the new one')
    await until(() => s.spoken.includes(ASK))
    await wait(100)
    s.flux.turn('StartOfTurn', '')
    s.flux.turn('Update', reply)
    s.flux.turn('EndOfTurn', reply)
    if (kept) {
      await wait(300)
      assert.equal(s.presenter.status().held, 'asked', reply)
    } else await until(() => s.after(ASK).includes('Team is twelve dollars.'), reply)
    done(s)
  }
})

test('in the window after an answer, "Alex?" still takes the next line, and praise or a line to someone by name is left alone', async () => {
  const s = start({ voice: LONG, timing: { followUpMs: 400, offerMs: 60_000 }, answers: [[{ kind: 'say', text: 'It is per month.' }], [{ kind: 'say', text: 'Yearly is cheaper.' }]] })
  await answeredOnce(s, 'Alex, is that per month?', 'It is per month.')
  await wait(100)
  s.said('Alex?')
  await wait(600) // the slides' own window is over by now
  s.said('And yearly')
  await until(() => s.spoken.includes('Yearly is cheaper.'), 'the line after "Alex?"')
  assert.equal(s.answered.length, 2, 'the name alone is no question')
  done(s)

  const t = start({ voice: LONG, timing: { followUpMs: 60, inviteMs: 60_000 }, answers: [[{ kind: 'say', text: 'Of course, go ahead.' }], [{ kind: 'say', text: 'It is per month.' }]] })
  await answeredOnce(t, 'Alex, can I ask a question?', 'Of course, go ahead.')
  await wait(100)
  for (const line of ['Alex, nice work.', 'Omar, can you mute yourself?']) {
    t.said(line)
    await wait(80)
    assert.equal(t.answered.length, 1, line)
  }
  t.said('The twelve dollars, per month or per year')
  await until(() => t.spoken.includes('It is per month.'), 'the window is still open')
  done(t)
})

test('a silent slide that asks for questions goes on to the next one after them, and is not shown for its time again', async () => {
  const text = SCRIPT.replace('## 2 · Pricing\n\nTeam is twelve dollars. Business is twenty-nine. Any questions so far?', '## 2 · Pricing\nhold: 1.5s\nquestions: yes')
  const s = start({ deck: presenterSlides(parseScript(text).script!, MANIFEST) })
  await narrating(s)
  await until(() => s.spoken.includes(SLIDES_LINES.questions[0]))
  const at = Date.now()
  await until(() => s.surface.calls.includes('show 3'))
  assert.ok(Date.now() - at < 1300, `${Date.now() - at} ms`)
  done(s)
})

test('"Not now.", "That\'s enough." and "Not yet." to "Any questions so far?" mean no: the slides go on', async () => {
  for (const line of ['Not now, thanks.', "That's enough.", 'Not yet.']) {
    const s = start({ deck: seven('', { 1: 'questions: yes\n' }), timing: { questionsMs: 60_000, inviteMs: 60_000 } })
    await narrating(s)
    await until(() => s.spoken.includes(CHECKS[0]))
    await wait(40)
    s.said(line)
    await until(() => s.after(CHECKS[0]).includes('Two.'), line)
    assert.equal(s.answered.length, 0, line)
    done(s)
  }
})

test('"Thanks, carry on." after an answer carries on, though someone had asked the slides to wait', async () => {
  for (const line of ['Thanks, carry on.', "No, that's all, carry on."]) {
    const s = start({ voice: LONG, timing: { followUpMs: 60_000 }, answers: [[{ kind: 'say', text: 'It is per month.' }]] })
    await narrating(s)
    await until(() => s.spoken.includes('Team is twelve dollars.'))
    await wait(50)
    s.said('Alex, pause.')
    await until(() => s.presenter.status().held === 'asked')
    s.said('Alex, is that per month?')
    await until(() => s.spoken.includes('It is per month.'))
    await wait(100)
    s.said(line)
    await until(() => s.after('It is per month.').includes('Team is twelve dollars.'), line)
    assert.equal(s.answered.length, 1, line)
    done(s)
  }
})

test('talk over "Shall I carry on?" that lasts longer than its window is still the answer, and side talk has it asked again', async () => {
  const ASK = SLIDES_LINES.shallCarryOn
  for (const [reply, then] of [['No, wait.', 'held'], ['the number we had for the other plan was much higher', 'again']] as const) {
    const s = start({ voice: { ...LONG, [ASK]: 400 }, paced: new Set([ASK]) })
    await narrating(s)
    await until(() => s.spoken.includes('Team is twelve dollars.'))
    await wait(50)
    s.said('Is that the price from last year or the new one')
    await until(() => s.spoken.includes(ASK))
    await wait(100)
    const before = s.spoken.length
    s.flux.turn('StartOfTurn', '')
    s.flux.turn('Update', reply)
    await wait(400) // the window is 150 ms here
    assert.equal(s.spoken.length, before, 'nothing while they talk')
    s.flux.turn('EndOfTurn', reply)
    if (then === 'held') {
      await wait(300)
      assert.equal(s.presenter.status().held, 'asked')
      assert.equal(s.spoken.length, before)
    } else {
      await until(() => s.spoken.length > before)
      assert.equal(s.spoken[before], ASK)
    }
    assert.equal(s.answered.length, 0)
    done(s)
  }
})

test('"go back a slide" and "next slide" at "Any questions so far?" come back to the slide it was asked on', async () => {
  const s = start({ deck: seven('', { 3: 'questions: yes\n' }), timing: { questionsMs: 60_000 } })
  await narrating(s)
  await until(() => s.spoken.includes(CHECKS[0]))
  await wait(40)
  const from = s.surface.calls.length
  const shown = () => s.surface.calls.slice(from).filter(c => c.startsWith('show '))
  s.said('Alex, go back a slide.')
  await until(() => shown().length === 1)
  await wait(60)
  s.said('Alex, next slide.')
  await until(() => shown().length === 2)
  assert.deepEqual(shown(), ['show 1', 'show 2'])
  await wait(60)
  s.said('Alex, next slide.')
  await until(() => shown().length === 3)
  assert.equal(shown()[2], 'show 3')
  done(s)
})

test('stopped at "Any questions so far?" and started again, the page does not say it is taking questions', async () => {
  const s = start({ deck: seven('', { 1: 'questions: yes\n' }), timing: { questionsMs: 60_000 }, delay: {} })
  await narrating(s)
  await until(() => s.spoken.includes(CHECKS[0]))
  await wait(40)
  assert.equal(s.surface.calls.at(-1), 'questions on')
  s.said('Alex, stop presenting.')
  await until(() => s.surface.calls.includes('stop'))
  await wait(60)
  s.said('Alex, start the presentation.')
  await until(() => s.presenter.current === 'starting' || s.presenter.current === 'checking')
  s.said('Alex, never mind.')
  await wait(100)
  assert.equal(s.surface.calls.slice(s.surface.calls.indexOf('stop')).includes('questions on'), false)
  done(s)
})

test('after an answer, what people say to each other neither carries the slides on nor asks Alex', async () => {
  const s = start({ voice: LONG, timing: { followUpMs: 60_000 }, answers: [[{ kind: 'say', text: 'It is per month.' }], [{ kind: 'say', text: 'No, only this year.' }], [{ kind: 'say', text: 'For everyone.' }]] })
  await answeredOnce(s, 'Alex, is that per month?', 'It is per month.')
  await wait(100)
  for (const line of ['Is that what we pay now, Priya?', 'No.', 'Priya, what did we pay last year?', 'Nothing.', 'Thanks.']) {
    s.said(line)
    await wait(80)
  }
  assert.equal(s.presenter.status().held, 'question')
  assert.equal(s.after('It is per month.').length, 0, 'still waiting')
  // They have been at it for a while: the talk is theirs, until someone says the name.
  const live = s.session as any
  assert.notEqual(live.offerAside, null)
  live.offerAside -= 20_000
  s.said('And how many seats was that?')
  await wait(80)
  assert.equal(s.answered.length, 1)
  s.said('Alex, is that every year?')
  await until(() => s.spoken.includes('No, only this year.'))
  await wait(80)
  s.said('And for new customers too?')
  await until(() => s.spoken.includes('For everyone.'), 'a new answer, a new wait')
  done(s)
})

test('"Go ahead." after an answer or at "Any questions so far?" is for whoever has a question: the slides wait for it', async () => {
  const s = start({ deck: seven('', { 1: 'questions: yes\n' }), timing: { questionsMs: 60_000, inviteMs: 60_000 }, answers: [[{ kind: 'say', text: 'It is per month.' }]] })
  await narrating(s)
  await until(() => s.spoken.includes(CHECKS[0]))
  await wait(40)
  s.said('Go ahead.')
  await wait(150)
  assert.equal(s.after(CHECKS[0]).length, 0)
  s.said('The twelve dollars, per month or per year')
  await until(() => s.spoken.includes('It is per month.'))
  done(s)
})

test('"Hold on, Alex." after an answer holds the slides, as "Hold on." does', async () => {
  for (const line of ['Hold on, Alex.', 'Not yet, Alex.', 'Actually, yes.']) {
    const s = start({ voice: LONG, timing: { followUpMs: 60, offerMs: 150, inviteMs: 60_000 }, answers: [[{ kind: 'say', text: 'It is per month.' }]] })
    await answeredOnce(s, 'Alex, is that per month?', 'It is per month.')
    await until(() => s.spoken.includes(ASKED))
    await wait(50)
    s.said(line)
    await wait(350)
    assert.equal(s.presenter.status().held, 'asked', line)
    assert.equal(s.after(ASKED).length, 0, line)
    done(s)
  }
})

test('side talk that goes on past the time of "Shall I carry on?" is not answered, though it ends on a question', async () => {
  const ASK = SLIDES_LINES.shallCarryOn
  const s = start({ voice: { ...LONG, [ASK]: 100 }, paced: new Set([ASK]) })
  await narrating(s)
  await until(() => s.spoken.includes('Team is twelve dollars.'))
  await wait(50)
  s.said('Is that the price from last year or the new one')
  await until(() => s.spoken.includes(ASK))
  await wait(170)
  const before = s.spoken.length
  s.flux.turn('StartOfTurn', '')
  s.flux.turn('Update', 'We sent them the offer')
  await wait(400) // the window is 150 ms here
  s.flux.turn('EndOfTurn', 'We sent them the offer in May, and what did the customer say about it?')
  await until(() => s.spoken.length > before)
  assert.equal(s.spoken[before], ASK, 'asked again')
  assert.equal(s.answered.length, 0)
  s.said('Yes, you can carry on.')
  await until(() => s.after(ASK).includes('Team is twelve dollars.'))
  done(s)
})
