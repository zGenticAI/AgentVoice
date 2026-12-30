// Slides presented out of order: "Go to slide 4 and walk through it", all the backup slides in one go, and what "next
// slide" does and says where there is no slide after it. In the presenter's harness (test/fixtures/presenter.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SLIDES_LINES } from '../src/consent.ts'
import { presenterSlides } from '../src/slides/presenter.ts'
import { parseScript } from '../src/slides/script.ts'
import { MANIFEST, type Options, start, until, wait } from './fixtures/presenter.ts'

// Two slides in order, then three backup slides.
const deckOf = (text: string) => presenterSlides(parseScript(text).script!, MANIFEST)
const BACKUPS = `---
deck: test-deck-abcdef
title: Q4 plan
---

## 1 · Welcome

Hello everyone. This is the plan.

## 2 · Pricing

Team is twelve dollars. Business is twenty-nine.

## 3 · Customers
on-request: yes

Acme came first. Nova came second.

## 4 · Security
on-request: yes

Here are the security details. They are short.

## 5 · Next steps
on-request: yes

We ship in March. Thank you.
`
const RUN = ['Acme came first.', 'Nova came second.', 'Here are the security details.', 'They are short.', 'We ship in March.', 'Thank you.']
const NONE = BACKUPS.replaceAll('on-request: yes\n', '')

const meeting = (opts: Options = {}) => start({ deck: deckOf(BACKUPS), timing: { qaIdleMs: 60_000, heldLongMs: 60_000 }, ...opts })
type Meeting = ReturnType<typeof start>

async function narrating(s: Meeting) {
  await until(() => s.session.consentDone)
  s.said('Alex, start the presentation.')
  await until(() => s.presenter.current === 'narrating', 'narration')
}

/** Presented to its last slide: in questions. How many lines were said by then. */
async function questions(s: Meeting): Promise<number> {
  await narrating(s)
  await until(() => s.presenter.current === 'qa', 'questions')
  await until(() => s.presenter.status().slide !== null)
  await wait(30)
  return s.spoken.length
}

const told = (s: Meeting, line: string) => s.session.whyNotAnswered(10).lines!.find(l => l.line === line)

test('after the last slide, "present all the backup slides" says each one\'s script in order, word for word, and ends in questions', async () => {
  const s = meeting()
  const from = await questions(s)
  s.said('Alex, can you also present all the backup slides?')
  await until(() => s.presenter.current === 'narrating', 'the backup slides')
  await until(() => s.presenter.current === 'qa', 'questions again')
  assert.deepEqual(s.spoken.slice(from), RUN)
  assert.deepEqual(s.surface.calls.filter(c => c.startsWith('show')), ['show 1', 'show 2', 'show 3', 'show 4'])
  assert.equal(s.answered.length, 0, 'never a question')
  assert.equal(s.events.filter(e => e.event === 'finished').length, 1, 'finished once')
  assert.deepEqual([s.presenter.status().slide, s.presenter.status().bookmark, s.presenter.status().detour], [5, 2, false])
  assert.deepEqual(s.presenter.summary(), { reached: 2, of: 5, finished: true })
  s.session.end()
})

test('in the middle of the deck they are presented too, and "carry on" goes back to the bookmark', async () => {
  const s = meeting({ voice: { 'Team is twelve dollars.': 1500 } })
  await narrating(s)
  await until(() => s.spoken.includes('Team is twelve dollars.'))
  await wait(30)
  const from = s.spoken.length
  s.said('Alex, go through the backup slides.')
  await until(() => s.spoken.includes('Acme came first.'))
  assert.deepEqual([s.presenter.status().slide, s.presenter.status().bookmark, s.presenter.status().detour], [3, 2, true])
  await until(() => s.presenter.status().held === 'detour', 'held after the last one')
  assert.deepEqual(s.spoken.slice(from), RUN)
  assert.ok(!s.events.some(e => e.event === 'finished'))
  assert.equal(s.presenter.summary().reached, 2, 'a backup slide is not how far the deck got')
  s.said('Alex, carry on.')
  await until(() => s.after('Back to Pricing.')[0] === 'Team is twelve dollars.', 'the sentence it left')
  await until(() => s.presenter.current === 'qa')
  s.session.end()
})

test('a question during the backup slides is answered, and they go on from the same sentence', async () => {
  const s = meeting({ voice: { 'Here are the security details.': 1500 }, answers: [[{ kind: 'say', text: 'Yes, it is encrypted.' }]] })
  const from = await questions(s)
  s.said('Alex, present the backup slides.')
  await until(() => s.spoken.includes('Here are the security details.'))
  await wait(30)
  s.said('Alex, is the data encrypted?')
  await until(() => s.spoken.includes('Back to Security.'), 'back to the slide', 5000)
  assert.equal(s.inputs[0].slides.current.saying, 'Here are the security details.', 'the brain knows where it was')
  await until(() => s.presenter.current === 'qa', 'questions', 5000)
  // The sentence after it may have been made already, as the question came.
  assert.deepEqual(s.after('Yes, it is encrypted.'), ['Back to Security.', ...RUN.slice(2)])
  assert.deepEqual(s.spoken.slice(from, from + 3), RUN.slice(0, 3))
  s.session.end()
})

test('talk over them, a pause, "next slide", "go back" and a stop work as they do in the deck', async () => {
  const s = meeting({ voice: { 'Acme came first.': 1500, 'Here are the security details.': 1500 } })
  await questions(s)
  s.said('Alex, present the backup slides.')
  await until(() => s.spoken.includes('Acme came first.'))
  await wait(30)
  s.flux.turn('StartOfTurn', '')
  s.flux.turn('EndOfTurn', 'Sorry, someone is at the door.')
  await until(() => s.next(SLIDES_LINES.carryOn) === 'Acme came first.', '"Shall I carry on?", and silence carries on')
  s.said('Alex, next slide.')
  await until(() => s.spoken.includes('Here are the security details.'), 'on to the next one')
  await wait(30)
  s.said('Alex, go back.')
  await until(() => s.spoken.includes("Here's slide 3."))
  assert.equal(s.presenter.status().held, 'detour')
  s.said('Alex, carry on.')
  await until(() => s.next('Back to Security.') === 'Here are the security details.', 'back to where it was in them')
  await wait(30)
  s.said('Alex, pause.')
  await until(() => s.presenter.status().held === 'asked')
  s.said('Alex, stop the screen sharing.')
  await until(() => s.spoken.includes(SLIDES_LINES.stopped) && s.presenter.current === 'stopped')
  // It keeps its place, as in the deck.
  s.said('Alex, start the presentation.')
  await until(() => s.after(SLIDES_LINES.stopped).includes('Here are the security details.'), 'where it stopped')
  await until(() => s.presenter.current === 'qa', 'questions', 5000)
  assert.equal(s.events.filter(e => e.event === 'finished').length, 1)
  s.session.end()
})

test('"Alex, are there any backup slides?" is a question; with none in the deck, asking for them is told so', async () => {
  const s = meeting({ answers: [[{ kind: 'say', text: 'Yes, three.' }]] })
  await questions(s)
  s.said('Alex, are there any backup slides?')
  await until(() => s.answered.length === 1)
  s.session.end()
  const none = meeting({ deck: deckOf(NONE) })
  await questions(none)
  none.said('Alex, present the backup slides.')
  await until(() => none.spoken.at(-1) === SLIDES_LINES.noBackup)
  assert.equal(none.presenter.current, 'qa')
  assert.deepEqual(none.presenter.owner('backup'), { ok: false, note: 'There are no backup slides (on-request: yes) in this meeting.' })
  none.session.end()
})

test('"the rest of the slides" is the main ones while some are to come, then the backup slides not presented yet', async () => {
  const s = meeting({ voice: { 'Hello everyone.': 1500 } })
  await narrating(s)
  await until(() => s.spoken.includes('Hello everyone.'))
  s.said('Alex, pause.')
  await until(() => s.presenter.status().held === 'asked')
  s.said('Alex, show us the rest of the slides.')
  await until(() => s.presenter.current === 'qa', 'the deck, to its end', 5000)
  assert.ok(!s.spoken.includes('Acme came first.'))
  s.said('Alex, present slide 3.')
  await until(() => s.spoken.includes('Nova came second.') && s.presenter.current === 'qa')
  const from = s.spoken.length
  s.said('Alex, show us the rest of the slides.')
  await until(() => s.spoken.includes('Thank you.') && s.presenter.current === 'qa')
  assert.deepEqual(s.spoken.slice(from), RUN.slice(2))
  s.session.end()
})

test('"Any questions so far?" comes in the backup slides too, where the script asks for it', async () => {
  const s = meeting({ deck: deckOf(BACKUPS.replace('## 4 · Security\n', '## 4 · Security\nquestions: yes\n')) })
  const from = await questions(s)
  s.said('Alex, present the backup slides.')
  await until(() => s.presenter.current === 'narrating')
  await until(() => s.presenter.current === 'qa', 'questions', 5000)
  assert.deepEqual(s.spoken.slice(from), [...RUN.slice(0, 4), SLIDES_LINES.questions[0], ...RUN.slice(4)])
  s.session.end()
})

test("the owner's backup action presents them, and says so first; the room's request waits for the owner's pause", async () => {
  const s = meeting({ voice: { 'Hello everyone.': 1500 } })
  assert.equal(s.presenter.owner('pause').ok, false)
  await narrating(s)
  await until(() => s.spoken.includes('Hello everyone.'))
  assert.equal(s.presenter.owner('pause').ok, true)
  s.said('Alex, present the backup slides.')
  await until(() => s.spoken.at(-1) === SLIDES_LINES.waitForOwner)
  assert.equal(s.presenter.status().held, 'owner')
  assert.deepEqual(s.presenter.owner('backup'), { ok: true, note: 'Done: the backup slides.' })
  await until(() => s.next(SLIDES_LINES.backup) === 'Acme came first.')
  await until(() => s.presenter.status().held === 'detour', 'held after them', 5000)
  assert.equal(s.presenter.owner('resume').ok, true)
  await until(() => s.next('Back to Welcome.') === 'Hello everyone.')
  s.session.end()
})

test('with the slides stopped after the last one, "present the backup slides" shares them again', async () => {
  const s = meeting()
  await questions(s)
  s.said('Alex, stop presenting.')
  await until(() => s.presenter.current === 'stopped' && s.surface.calls.includes('stop'))
  const from = s.spoken.length
  s.said('Alex, present the backup slides.')
  await until(() => s.surface.calls.includes('start 2'), 'the share, on the first of them')
  await until(() => s.presenter.current === 'qa', 'questions', 5000)
  assert.deepEqual(s.spoken.slice(from).filter(l => RUN.includes(l)), RUN)
  s.session.end()
})

test('in questions, "go to slide 4 and walk through it" says that slide\'s script, with no "Here\'s slide 4."; so do the other ways to ask', async () => {
  for (const line of [
    'Alex, go to slide 4 and walk through it.', 'Alex, go to slide four and start this slide again.', 'Alex, present slide 4.', 'Alex, walk us through slide 4.', 'Alex, show slide 4 and present it.',
  ]) {
    const s = meeting()
    const from = await questions(s)
    s.said(line)
    await until(() => s.spoken.includes('They are short.') && s.presenter.current === 'qa', line)
    assert.deepEqual(s.spoken.slice(from), RUN.slice(2, 4), line)
    assert.equal(s.presenter.status().slide, 4, line)
    assert.equal(told(s, line)?.did, 'slide_command', line)
    s.session.end()
  }
})

test('on a slide shown out of order, "walk us through it" and "start this slide again" say its script, in questions too', async () => {
  const s = meeting()
  await questions(s)
  s.said('Alex, go to slide 3.')
  await until(() => s.spoken.at(-1) === "Here's slide 3.")
  for (const line of ['Alex, walk us through it.', 'Alex, start this slide again.', 'Alex, explain this slide.']) {
    const from = s.spoken.length
    s.said(line)
    await until(() => s.spoken.length === from + 2 && s.presenter.current === 'qa', line)
    assert.deepEqual(s.spoken.slice(from), RUN.slice(0, 2), line)
  }
  s.said('Alex, next slide, and walk us through it.')
  await until(() => s.spoken.at(-1) === 'They are short.' && s.presenter.current === 'qa')
  assert.ok(!s.spoken.includes("Here's slide 4."))
  s.said('Alex, present slide 40.')
  await until(() => s.spoken.at(-1) === "I don't have slide 40 to show.")
  s.session.end()
})

test('in the deck: a slide behind is presented and held, one ahead is moved to, and the one on screen starts again', async () => {
  const s = meeting({ from: 2, voice: { 'Team is twelve dollars.': 1500 } })
  await narrating(s)
  await until(() => s.spoken.includes('Team is twelve dollars.'))
  s.said('Alex, go to slide 1 and walk us through it.')
  await until(() => s.presenter.status().held === 'detour' && s.spoken.at(-1) === 'This is the plan.')
  s.said('Alex, carry on.')
  await until(() => s.next('Back to Pricing.') === 'Team is twelve dollars.')
  await wait(30)
  const from = s.spoken.length
  s.said('Alex, present this slide.')
  await until(() => s.spoken.length > from)
  assert.equal(s.spoken[from], 'Team is twelve dollars.')
  await until(() => s.presenter.current === 'qa', 'questions', 5000)
  assert.equal(s.events.filter(e => e.event === 'finished').length, 1)
  s.session.end()
  const ahead = meeting({ deck: deckOf(NONE), voice: { 'Hello everyone.': 1500 } })
  await narrating(ahead)
  await until(() => ahead.spoken.includes('Hello everyone.'))
  ahead.said('Alex, go to slide 4 and present it.')
  await until(() => ahead.presenter.current === 'qa', 'narration goes on from there', 5000)
  assert.deepEqual(ahead.spoken.slice(-4), RUN.slice(2))
  ahead.session.end()
})

test('a question about one slide being presented in questions goes back to its sentence, and then to questions', async () => {
  const s = meeting({ voice: { 'Here are the security details.': 1500 }, answers: [[{ kind: 'say', text: 'Yes, it is.' }]] })
  await questions(s)
  s.said('Alex, present slide 4.')
  await until(() => s.spoken.includes('Here are the security details.'))
  await wait(30)
  s.said('Alex, is it encrypted?')
  await until(() => s.next('Back to Security.') === 'Here are the security details.', 'back to it', 5000)
  await wait(30)
  // Another slide asked for: this one is over, and it is questions again.
  s.said('Alex, go to slide 1.')
  await until(() => s.spoken.at(-1) === "Here's slide 1.")
  assert.equal(s.presenter.current, 'qa')
  await wait(100)
  assert.equal(s.spoken.at(-1), "Here's slide 1.")
  s.session.end()
})

test('"next slide" with none after it is told so, with how to see the backup slides', async () => {
  const s = meeting()
  await questions(s)
  s.said('Alex, next slide.')
  await until(() => s.spoken.at(-1) === `That's the last slide. There are three backup slides: say "Alex, present the backup slides", or "Alex, go to slide 3" for the first one.`)
  assert.match(told(s, 'Alex, next slide.')!.why, /next \(the last slide\)/)
  // On a backup slide, the next one, and the one before; past the last one, a word.
  s.said('Alex, go to slide 3.')
  await until(() => s.spoken.at(-1) === "Here's slide 3.")
  s.said('Alex, next slide.')
  await until(() => s.spoken.at(-1) === "Here's slide 4.")
  s.said('Alex, next slide.')
  await until(() => s.spoken.at(-1) === "Here's slide 5.")
  s.said('Alex, next slide.')
  await until(() => s.spoken.at(-1) === SLIDES_LINES.lastBackup)
  s.said('Alex, go back.')
  await until(() => s.spoken.at(-1) === "Here's slide 4.")
  s.session.end()

  const one = meeting({ deck: deckOf(BACKUPS.replace('## 3 · Customers\non-request: yes', '## 3 · Customers\nexclude: yes').replace('## 4 · Security\non-request: yes', '## 4 · Security\nexclude: yes')) })
  await questions(one)
  one.said('Alex, next slide.')
  await until(() => one.spoken.at(-1) === `That's the last slide. There's one backup slide: say "Alex, present slide 5".`)
  one.session.end()

  const none = meeting({ deck: deckOf(NONE) })
  await questions(none)
  none.said('Alex, next slide.')
  await until(() => none.spoken.at(-1) === SLIDES_LINES.lastSlide)
  none.session.end()
})

test('while it presents, "next slide" on the last slide and "go back" on the first are told so, and it goes on', async () => {
  const s = meeting({ voice: { 'Hello everyone.': 1500, 'Team is twelve dollars.': 1500 } })
  await narrating(s)
  await until(() => s.spoken.includes('Hello everyone.'))
  await wait(30)
  s.said('Alex, go back.')
  await until(() => s.next(SLIDES_LINES.firstSlide) === 'Hello everyone.')
  await wait(30)
  s.said('Alex, next slide.')
  await until(() => s.spoken.includes('Team is twelve dollars.'))
  await wait(30)
  s.said('Alex, next slide.')
  await until(() => s.next(SLIDES_LINES.lastSlide) === 'Team is twelve dollars.')
  // The owner reads it, and the meeting, which did not hear it asked for, hears nothing.
  const from = s.spoken.length
  assert.deepEqual(s.presenter.owner('next'), { ok: true, note: 'Done: next (the last slide).' })
  await wait(60)
  assert.equal(s.spoken.length, from)
  s.session.end()
})

const HINT = `That's the last slide. There are three backup slides: say "Alex, present the backup slides", or "Alex, go to slide 3" for the first one.`

test('"next slide" as the last slide ends, before it is on to questions, is told so too, with that slide still up; so is "go back" as the first one ends', async () => {
  // Their last sentence has played, and each has a moment of its own after it.
  const pausing = ['1 · Welcome\n', '2 · Pricing\n', '5 · Next steps\n'].reduce((text, heading) => text.replace(heading, `${heading}pause: 1\n`), BACKUPS)
  const s = meeting({ deck: deckOf(pausing) })
  await narrating(s)
  await until(() => s.spoken.includes('This is the plan.'))
  await wait(150)
  assert.deepEqual([s.presenter.current, s.presenter.status().slide], ['narrating', 1])
  s.said('Alex, go back.')
  await until(() => s.spoken.includes(SLIDES_LINES.firstSlide))
  assert.equal(s.presenter.status().slide, 1, 'still up as it is said')
  await until(() => s.next(SLIDES_LINES.firstSlide) === 'Team is twelve dollars.', 'on to the next one')
  await until(() => s.spoken.includes('Business is twenty-nine.'))
  await wait(150)
  assert.equal(s.presenter.current, 'narrating')
  s.said('Alex, next slide.')
  await until(() => s.spoken.at(-1) === HINT, 'the last slide')
  await until(() => s.presenter.current === 'qa')
  // The same for the last backup slide.
  s.said('Alex, present the backup slides.')
  await until(() => s.spoken.includes('Thank you.'))
  await wait(150)
  assert.equal(s.presenter.current, 'narrating')
  s.said('Alex, next slide.')
  await until(() => s.spoken.at(-1) === SLIDES_LINES.lastBackup, 'the last backup slide')
  await until(() => s.presenter.current === 'qa')
  assert.equal(s.events.filter(e => e.event === 'finished').length, 1)
  s.session.end()
})

test('"next slide" with "carry on" or "pause", and none after it: said too, and the other is done', async () => {
  const s = meeting({ from: 2, voice: { 'Team is twelve dollars.': 1500 } })
  await narrating(s)
  await until(() => s.spoken.includes('Team is twelve dollars.'))
  await wait(30)
  s.said('Alex, pause and go to the next slide.')
  await until(() => s.spoken.at(-1) === HINT && s.presenter.status().held === 'asked')
  s.said('Alex, next slide and carry on.')
  await until(() => s.next(SLIDES_LINES.lastSlide) === 'Team is twelve dollars.')
  await until(() => s.presenter.current === 'qa', 'questions', 5000)
  await wait(60)
  const from = s.spoken.length
  s.said('Alex, next slide and carry on.')
  await until(() => s.spoken.length > from)
  assert.equal(s.spoken[from], HINT)
  s.session.end()
})

test('"that\'s the last slide" is not said late: waiting for an answer to end, it goes with the next command', async () => {
  const never = () => new Promise<null>(() => {})
  const s = meeting({ ask: never, answers: [[{ kind: 'ask_session', question: 'What does the contract say?' }]] })
  await questions(s)
  s.said('Alex, what does the contract say?')
  await until(() => s.asked.length === 1, 'the hand-off')
  s.said('Alex, next slide.')
  await wait(60)
  s.said('Alex, present the backup slides.')
  await until(() => s.spoken.includes('Thank you.') && s.presenter.current === 'qa', 'the backup slides', 5000)
  await wait(150)
  assert.ok(!s.spoken.includes(HINT), s.spoken.slice(-3).join(' / '))
  // Nor with a command in two parts.
  s.said('Alex, go to slide 2.')
  s.said('Alex, next slide.')
  s.said('Alex, pause and go to slide 1.')
  await until(() => s.presenter.status().slide === 1)
  await wait(150)
  assert.ok(!s.spoken.includes(HINT), s.spoken.slice(-3).join(' / '))
  s.session.end()
})

test('asked for while the slides load, or as it asks whether they can see them: the backup slide or slides, and the presentation keeps its place', async () => {
  const table: [string, string[], number][] = [
    ['Alex, go to slide 4 and walk through it.', RUN.slice(2, 4), 4],
    ['Alex, present slide 4.', RUN.slice(2, 4), 4],
    ['Alex, go to slide 4.', RUN.slice(2, 4), 4],
    ['Alex, go to slide 4 and carry on.', RUN.slice(2, 4), 4],
    ['Alex, start from slide 4.', RUN.slice(2, 4), 4],
    ['Alex, present the backup slides.', RUN, 5],
  ]
  for (const loading of [true, false]) {
    for (const [line, script, slide] of table) {
      const s = meeting({ timing: { qaIdleMs: 60_000, heldLongMs: 60_000, canSeeQuietMs: 150 } })
      await until(() => s.session.consentDone)
      s.said('Alex, start the presentation.')
      if (!loading) await until(() => s.spoken.includes(SLIDES_LINES.canSee) && s.presenter.current === 'checking', 'the check question')
      s.said(line)
      await until(() => s.presenter.status().held === 'detour', `${line} (${loading ? 'loading' : 'checking'})`, 5000)
      assert.deepEqual(s.spoken.filter(l => RUN.includes(l)), script, line)
      assert.ok(!s.spoken.includes('Hello everyone.'))
      assert.equal(s.answered.length, 0, line)
      assert.deepEqual([s.presenter.status().slide, s.presenter.status().bookmark], [slide, 1], line)
      assert.ok(!s.events.some(e => e.event === 'finished'))
      s.said('Alex, carry on.')
      // Nothing of the presentation was said yet, so there is nothing to go "back" to.
      await until(() => s.presenter.current === 'qa', 'the whole deck', 5000)
      assert.deepEqual(s.spoken.slice(-4), ['Hello everyone.', 'This is the plan.', 'Team is twelve dollars.', 'Business is twenty-nine.'], line)
      s.session.end()
    }
  }
})

test('after the last slide, stopped and started again: "present the backup slides" as they load ends in questions, finished once', async () => {
  const s = meeting()
  await questions(s)
  s.said('Alex, stop presenting.')
  await until(() => s.presenter.current === 'stopped' && s.surface.state === 'off')
  const from = s.spoken.length
  s.said('Alex, start the presentation.')
  s.said('Alex, present the backup slides.')
  await until(() => s.spoken.includes('Thank you.') && s.presenter.current === 'qa', 'the backup slides', 5000)
  assert.deepEqual(s.spoken.slice(from).filter(l => RUN.includes(l)), RUN)
  assert.equal(s.events.filter(e => e.event === 'finished').length, 1)
  s.session.end()
})

test("the owner's pause in the backup slides, then the room's \"start from slide 1\": shown, and the owner's resume presents from there", async () => {
  const s = meeting({ voice: { 'Acme came first.': 1500 } })
  await questions(s)
  s.said('Alex, present the backup slides.')
  await until(() => s.spoken.includes('Acme came first.'))
  assert.equal(s.presenter.owner('pause').ok, true)
  s.said('Alex, start from slide 1.')
  await until(() => s.spoken.at(-1) === SLIDES_LINES.waitForOwner && s.presenter.status().slide === 1)
  assert.deepEqual([s.presenter.current, s.presenter.status().held], ['held', 'owner'])
  const from = s.spoken.length
  assert.equal(s.presenter.owner('resume').ok, true)
  await until(() => s.presenter.current === 'qa', 'questions', 5000)
  assert.deepEqual(s.spoken.slice(from).filter(l => !l.startsWith('Back to')), ['Hello everyone.', 'This is the plan.', 'Team is twelve dollars.', 'Business is twenty-nine.'])
  s.session.end()
})

test('a share that fails as the last slide is presented again leaves the presentation finished', async () => {
  const s = meeting({ voice: { 'Team is twelve dollars.': 1500 } })
  const from = await questions(s)
  s.said('Alex, walk us through it.')
  await until(() => s.spoken.length > from)
  s.surface.state = 'off'
  s.surface.fire('failed')
  await until(() => s.presenter.current === 'stopped' && s.spoken.includes(SLIDES_LINES.problem))
  s.said('Alex, present the backup slides.')
  await until(() => s.spoken.includes('Thank you.') && s.presenter.current === 'qa', 'questions, not held', 5000)
  assert.equal(s.events.filter(e => e.event === 'finished').length, 1)
  s.session.end()
})

test('stopped in the first sentence of the backup slides, a start goes on with them', async () => {
  const s = meeting({ voice: { 'Acme came first.': 1500 } })
  await questions(s)
  s.said('Alex, present the backup slides.')
  await until(() => s.spoken.includes('Acme came first.'))
  await wait(30)
  s.said('Alex, stop presenting.')
  await until(() => s.presenter.current === 'stopped')
  assert.deepEqual(s.presenter.status().tour, { slide: 3, then: null })
  s.said('Alex, start the presentation.')
  await until(() => s.after(SLIDES_LINES.stopped).includes('Acme came first.'), 'where it stopped')
  await until(() => s.presenter.current === 'qa', 'questions', 5000)
  assert.equal(s.events.filter(e => e.event === 'finished').length, 1)
  s.session.end()
})

test('from the first backup slide "go back" and "next slide" come back to the backup slides under way', async () => {
  const s = meeting({ voice: { 'Acme came first.': 1500 } })
  await questions(s)
  s.said('Alex, present the backup slides.')
  await until(() => s.spoken.includes('Acme came first.'))
  await wait(30)
  s.said('Alex, go back.')
  await until(() => s.spoken.at(-1) === "Here's slide 2.")
  const from = s.spoken.length
  s.said('Alex, next slide.')
  await until(() => s.presenter.current === 'narrating' && s.spoken.length > from)
  assert.deepEqual([s.spoken[from], s.presenter.status().slide], ['Acme came first.', 3])
  s.session.end()
})

test('"the rest of the slides" while one slide is presented out of order is the main ones, with some still to come', async () => {
  const s = meeting({ voice: { 'Hello everyone.': 1500, 'Here are the security details.': 1500 } })
  await narrating(s)
  await until(() => s.spoken.includes('Hello everyone.'))
  await wait(30)
  s.said('Alex, go to slide 4 and walk through it.')
  await until(() => s.spoken.includes('Here are the security details.'))
  await wait(30)
  assert.deepEqual(s.presenter.status().tour, { slide: 4, then: 1 })
  s.said('Alex, show us the rest of the slides.')
  await until(() => s.next('Back to Welcome.') === 'Hello everyone.')
  await until(() => s.presenter.current === 'qa', 'the main slides', 5000)
  assert.ok(!s.spoken.includes('Acme came first.'))
  assert.equal(s.presenter.status().tour, undefined)
  s.session.end()
})

test('after a pause or a stop, only a move follows without the name: "Let\'s go over this slide." is what they paused for', async () => {
  const s = meeting({ voice: { 'Hello everyone.': 1500, 'Acme came first.': 1500 } })
  await narrating(s)
  await until(() => s.spoken.includes('Hello everyone.'))
  s.said('Alex, pause.')
  s.said("Let's go over this slide.")
  await wait(80)
  assert.deepEqual([s.presenter.current, s.presenter.status().held], ['held', 'asked'])
  s.said('Alex, present the backup slides.')
  await until(() => s.spoken.includes('Acme came first.'))
  s.said('Alex, stop presenting.')
  s.said("Let's go through the other slides.")
  await wait(80)
  assert.equal(s.presenter.current, 'stopped')
  s.session.end()
})

test('"Alex, that\'s fine, you can stop sharing now." stops the slides, and is no "never mind"', async () => {
  const s = meeting({ voice: { 'Hello everyone.': 1500 } })
  await narrating(s)
  await until(() => s.spoken.includes('Hello everyone.'))
  s.said("Alex, that's fine, you can stop sharing now.")
  await until(() => s.presenter.current === 'stopped' && s.surface.state === 'off')
  assert.ok(s.spoken.includes(SLIDES_LINES.stopped))
  s.session.end()
})

test('stopped in the deck, "start from slide 4" (a backup slide) presents it, and "carry on" goes back to where the deck was', async () => {
  const s = meeting({ from: 2, voice: { 'Team is twelve dollars.': 1500 } })
  await narrating(s)
  await until(() => s.spoken.includes('Team is twelve dollars.'))
  await wait(30)
  s.said('Alex, stop presenting.')
  await until(() => s.presenter.current === 'stopped')
  s.said('Alex, start from slide 4.')
  await until(() => s.presenter.status().held === 'detour' && s.spoken.at(-1) === 'They are short.', 'slide 4', 5000)
  assert.equal(s.presenter.status().bookmark, 2)
  s.said('Alex, carry on.')
  await until(() => s.next('Back to Pricing.') === 'Team is twelve dollars.')
  s.session.end()
})

test('"next backup slide" goes from the deck to the first one, and from there to the next; with none, it says so', async () => {
  const s = meeting()
  await questions(s)
  s.said('Alex, next backup slide.')
  await until(() => s.spoken.at(-1) === "Here's slide 3.")
  s.said('Alex, next backup slide.')
  await until(() => s.spoken.at(-1) === "Here's slide 4.")
  s.said('Alex, previous backup slide.')
  await until(() => s.spoken.at(-1) === "Here's slide 3.")
  s.session.end()
  const none = meeting({ deck: deckOf(NONE) })
  await questions(none)
  none.said('Alex, next backup slide.')
  await until(() => none.spoken.at(-1) === SLIDES_LINES.noBackup)
  none.session.end()
})

test('in the window after an answer, "That\'s fine, you can stop sharing now." stops the slides, without the name', async () => {
  const s = meeting({ voice: { 'Hello everyone.': 1500 }, answers: [[{ kind: 'say', text: 'Twelve dollars.' }]], timing: { qaIdleMs: 60_000, heldLongMs: 60_000, followUpMs: 1500 } })
  await narrating(s)
  await until(() => s.spoken.includes('Hello everyone.'))
  await wait(30)
  s.said('Alex, what does it cost?')
  await until(() => s.spoken.includes('Twelve dollars.'))
  await wait(120)
  s.said("That's fine, you can stop sharing now.")
  await until(() => s.presenter.current === 'stopped' && s.spoken.includes(SLIDES_LINES.stopped))
  s.session.end()
})

test('once it hears again, a question in reply to "Shall I carry on?" is answered, and the slides carry on after it', async () => {
  const s = meeting({ voice: { 'Hello everyone.': 400 }, answers: [[{ kind: 'say', text: 'Twelve dollars.' }]] })
  await narrating(s)
  await until(() => s.spoken.includes('Hello everyone.'))
  s.presenter.hearing(false)
  await until(() => s.spoken.includes(SLIDES_LINES.deaf))
  s.presenter.hearing(true)
  await until(() => s.spoken.includes(SLIDES_LINES.shallCarryOn))
  s.said('Alex, what does it cost?')
  await until(() => s.spoken.includes('Twelve dollars.'))
  await until(() => s.presenter.current === 'qa', 'the rest of the deck', 5000)
  s.session.end()
})
