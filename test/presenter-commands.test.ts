// Two slide commands in one line, and a start at a slide, in a real MeetingSession (test/fixtures/presenter.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SLIDES_LINES } from '../src/consent.ts'
import { presenterSlides } from '../src/slides/presenter.ts'
import { parseScript } from '../src/slides/script.ts'
import { LONG, MANIFEST, SCRIPT, done, narrating, start, until, wait } from './fixtures/presenter.ts'

// --- Two commands, and a start at a slide ------------------------------------------------------------------------------

/** What the surface was asked to start and show, in order. */
const shownBy = (s: ReturnType<typeof start>) => s.surface.calls.filter(c => /^(?:start|show) /.test(c))

test('a start with a slide shows that slide first, with no other before it, and narrates from there', async () => {
  for (const line of ['Alex, start the presentation and go to page five.', 'Alex, start from slide 5.', 'Alex, start the presentation. Go to page five.']) {
    const s = start()
    await until(() => s.session.consentDone)
    s.said(line)
    await until(() => s.presenter.current === 'qa', line)
    assert.deepEqual(shownBy(s), ['start 3'], line)
    assert.deepEqual(s.after(SLIDES_LINES.canSee), ['We ship in March.', 'Thank you.'], line)
    assert.equal(s.answered.length, 0)
    done(s)
  }
})

test('"Go to page two." as a line of its own, without the name, straight after the start, while the slides load and after', async () => {
  for (const when of ['starting', 'checking'] as const) {
    const s = start({ timing: { canSeeQuietMs: 200 }, ...(when === 'starting' ? { voice: { [SLIDES_LINES.sharing]: 100 }, latency: 30 } : {}) })
    await until(() => s.session.consentDone)
    s.said('Alex, start the presentation.')
    await until(() => s.presenter.current === when, when)
    s.said('Go to page two.')
    await until(() => s.presenter.current === 'narrating')
    await until(() => s.after(SLIDES_LINES.canSee).length > 0)
    assert.equal(s.after(SLIDES_LINES.canSee)[0], 'Team is twelve dollars.', when)
    assert.equal(shownBy(s).at(1), 'show 1', when)
    assert.equal(s.answered.length, 0)
    done(s)
  }
  // A while after the command, or with none before it, it is a line like any other.
  const s = start({ timing: { secondCommandMs: 0, canSeeQuietMs: 200 } })
  await until(() => s.session.consentDone)
  s.said('Alex, start the presentation.')
  await until(() => s.spoken.includes(SLIDES_LINES.sharing))
  s.said('Go to page two.')
  await until(() => s.spoken.includes(SLIDES_LINES.canSee) && s.after(SLIDES_LINES.canSee).length > 0)
  assert.equal(s.after(SLIDES_LINES.canSee)[0], 'Hello everyone.')
  done(s)
})

test('a start at a slide the meeting does not have starts nothing, and says so', async () => {
  const s = start()
  await until(() => s.session.consentDone)
  for (const [line, answer] of [['Alex, start from slide 9.', "I don't have slide 9 to show."], ['Alex, start the presentation and go to slide three.', "I don't have slide 3 to show."]]) {
    s.said(line)
    await until(() => s.spoken.includes(answer), answer)
  }
  await wait(60)
  assert.equal(s.presenter.current, 'ready')
  assert.deepEqual(s.surface.calls, [])
  done(s)
})

test('two commands in one line are carried out in order: pause and go back, pause and go on a slide, go to a slide and carry on', async () => {
  const s = start({ voice: { ...LONG, 'Hello everyone.': 200 } })
  await narrating(s)
  await until(() => s.spoken.includes('Team is twelve dollars.'))
  s.said('Alex, pause and go back one slide.')
  await until(() => s.spoken.includes("Here's slide 1."))
  await wait(100)
  assert.deepEqual([s.presenter.status().slide, s.presenter.status().held, s.presenter.status().bookmark], [1, 'asked', 2])
  assert.equal(s.after("Here's slide 1.").length, 0, 'nothing more until "carry on"')
  s.said('Alex, go to slide one and carry on.')
  await until(() => s.after("Here's slide 1.").length > 0)
  assert.equal(s.after("Here's slide 1.")[0], 'Hello everyone.', 'narrated from there, though it is behind')
  assert.deepEqual([s.presenter.status().slide, s.presenter.status().detour], [1, false])
  s.said('Alex, next slide and pause.')
  await until(() => s.presenter.status().held === 'asked' && s.presenter.status().slide === 2)
  const said = s.spoken.length
  await wait(100)
  assert.equal(s.spoken.length, said, 'shown, and held')
  s.said('Alex, carry on.')
  await until(() => s.spoken.length > said)
  assert.equal(s.spoken[said], 'Team is twelve dollars.')
  // A slide the meeting doesn't have: none of it.
  s.said('Alex, go to slide 40 and pause.')
  await until(() => s.spoken.includes("I don't have slide 40 to show."))
  await until(() => s.presenter.current === 'narrating', 'it goes on: not paused')
  assert.equal(s.answered.length, 0)
  done(s)
})

test("two commands and the owner's pause: the slide is shown, and only the owner carries on", async () => {
  const s = start({ voice: LONG })
  await narrating(s)
  s.presenter.owner('pause')
  s.said('Alex, go to slide two and carry on.')
  await until(() => s.spoken.includes(SLIDES_LINES.waitForOwner))
  assert.deepEqual([s.presenter.status().slide, s.presenter.status().held], [2, 'owner'])
  done(s)
})

test('a silent slide (hold only) is shown for its hold, in its turn', async () => {
  const text = SCRIPT.replace('## 2 · Pricing\n\nTeam is twelve dollars. Business is twenty-nine. Any questions so far?', '## 2 · Pricing\nhold: 0.2s')
  const s = start({ deck: presenterSlides(parseScript(text).script!, MANIFEST) })
  await narrating(s)
  await until(() => s.surface.calls.includes('show 1'), 'the silent slide')
  const at = Date.now()
  await until(() => s.surface.calls.includes('show 3'))
  assert.ok(Date.now() - at >= 180, 'its hold')
  await until(() => s.presenter.current === 'qa')
  done(s)
})

test('"go to slide 5" at "Can everyone see my slides?" shows it, and "No." after it is still the answer', async () => {
  const s = start({ timing: { canSeeQuietMs: 60_000, canSeeWindowMs: 60_000 } })
  await until(() => s.session.consentDone)
  s.said('Alex, start the presentation.')
  await until(() => s.spoken.includes(SLIDES_LINES.canSee))
  await wait(50)
  s.said('Alex, go to slide 5.')
  await until(() => shownBy(s).length === 2)
  await wait(50)
  s.said("No, I can't see anything.")
  await until(() => s.surface.calls.includes('stop'), 'the share stops')
  assert.ok(!s.spoken.includes('We ship in March.'))
  done(s)
})

test('a line that asks for the slides to be moved in words Alex does not act on is answered, with the nearest phrase', async () => {
  const s = start({ voice: LONG, answers: [[{ kind: 'say', text: 'Say "Alex, next slide".' }]] })
  await narrating(s)
  await until(() => s.spoken.includes('Team is twelve dollars.'))
  await wait(50)
  s.said('Alex, I want to go to slide four.')
  await until(() => s.answered.length === 1, 'it reaches Claude')
  done(s)
})

test('"Alex, pause and go to slide 5" at "Can everyone see my slides?" shows it and waits; with "carry on" the slides begin there', async () => {
  for (const [line, begins] of [['Alex, pause and go to slide 5.', false], ['Alex, go to slide 5 and carry on.', true]] as const) {
    const s = start({ timing: { canSeeQuietMs: 60_000, canSeeWindowMs: 60_000 } })
    await until(() => s.session.consentDone)
    s.said('Alex, start the presentation.')
    await until(() => s.spoken.includes(SLIDES_LINES.canSee))
    await wait(50)
    s.said(line)
    await until(() => shownBy(s).length === 2)
    if (!begins) {
      await wait(200)
      assert.ok(!s.spoken.includes('We ship in March.'), 'it waits')
      assert.equal(s.presenter.status().held, 'asked')
      s.said('Alex, carry on.')
    }
    await until(() => s.presenter.current === 'qa', line)
    assert.deepEqual(shownBy(s), ['start 0', 'show 3'], line)
    assert.ok(s.spoken.includes('We ship in March.') && !s.spoken.includes('Team is twelve dollars.'), line)
    done(s)
  }
})

test('"Alex, pause and go to slide 5" while the slides load: they come up there, and wait', async () => {
  const s = start({ voice: { [SLIDES_LINES.sharing]: 100 }, latency: 30 })
  await until(() => s.session.consentDone)
  s.said('Alex, start the presentation.')
  await until(() => s.presenter.current === 'starting')
  s.said('Alex, pause and go to slide 5.')
  await until(() => s.presenter.status().held === 'asked')
  await wait(200)
  assert.ok(!s.spoken.includes('We ship in March.'))
  s.said('Alex, carry on.')
  await until(() => s.spoken.includes('We ship in March.'))
  assert.ok(!s.spoken.includes('Team is twelve dollars.'))
  done(s)
})

test('what is said to it about slides, or on the way to the next topic, is not answered when it asks nothing of them now', async () => {
  for (const line of ['Thanks, Alex. Moving on.', 'Alex, we need to finish the slides by Friday.']) {
    const s = start({ voice: LONG, answers: [[{ kind: 'say', text: 'You can say "Alex, next slide".' }]] })
    await until(() => s.session.consentDone)
    s.said('Alex, I want to go to slide four.')
    await wait(80)
    assert.equal(s.answered.length, 0, 'nothing is being presented')
    await narrating(s)
    await until(() => s.spoken.includes('Team is twelve dollars.'))
    s.said(line)
    await wait(80)
    assert.equal(s.answered.length, 0, line)
    done(s)
  }
})
