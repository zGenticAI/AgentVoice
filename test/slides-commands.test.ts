// The slide commands the room may say by name, and the yes or no to the assistant's own questions: closed lists, the
// name first, the command the whole rest of its sentence. Every phrase of the design's table, and every negative.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { attention, saidAfterName } from '../src/brain/attention.ts'
import { isCancelRequest, isLeaveRequest } from '../src/brain/text.ts'
import { SLIDES_LINES } from '../src/consent.ts'
import type { AgentName } from '../src/identity.ts'
import { type OfferKind, type SlideCommand, invitesQuestion, lateNo, makeSlideCommands, neverMindCarryOn, offerCarriesOn, offerReply, offerToSomeone, slideCommand, slideRequest, stopsSlides, slideCommands, windowReply } from '../src/slides/commands.ts'

const POSITIVES: [string, SlideCommand][] = [
  ['Alex, start the presentation.', { kind: 'start' }],
  ['Alex, begin the slides.', { kind: 'start' }],
  ['Alex, start the deck please.', { kind: 'start' }],
  ['Alex, go ahead with the slides.', { kind: 'start' }],
  ['Alex, present your slides.', { kind: 'start' }],
  ['Alex, share your slides.', { kind: 'start' }],
  ['Alex, can you start presenting?', { kind: 'start' }],
  ['Alex, next slide.', { kind: 'next' }],
  ['Alex, next slide please.', { kind: 'next' }],
  ['alex next slide', { kind: 'next' }],
  ['Alex, next one.', { kind: 'next' }],
  ['Alex, skip this slide.', { kind: 'next' }],
  ['Ok Alex, next slide.', { kind: 'next' }],
  ['Thanks, Alex. Next slide please.', { kind: 'next' }],
  ['Alex, go back.', { kind: 'back' }],
  ['Alex, go back a slide.', { kind: 'back' }],
  ['Alex, back a slide.', { kind: 'back' }],
  ['Alex, previous slide.', { kind: 'back' }],
  ['Alex, go to slide 5.', { kind: 'goto', slide: 5 }],
  ['Alex, can you go to slide five?', { kind: 'goto', slide: 5 }],
  ['Alex, back to slide 3.', { kind: 'goto', slide: 3 }],
  ['Alex, show us slide twelve again.', { kind: 'goto', slide: 12 }],
  ['Alex, jump to slide 100.', { kind: 'goto', slide: 100 }],
  ['Alex, skip to slide twenty.', { kind: 'goto', slide: 20 }],
  ['Alex, go to the first slide.', { kind: 'goto', slide: 1 }],
  ['Alex, show the last slide.', { kind: 'goto', slide: 'last' }],
  ['Alex, go through that slide again.', { kind: 'restart' }],
  ['Alex, start this slide again.', { kind: 'restart' }],
  ['Alex, pause.', { kind: 'pause' }],
  ['Alex, wait.', { kind: 'pause' }],
  ['Alex, hold on.', { kind: 'pause' }],
  ['Alex, hang on.', { kind: 'pause' }],
  ['Alex, one moment.', { kind: 'pause' }],
  ['Alex, give me a second.', { kind: 'pause' }],
  ['Alex, carry on.', { kind: 'resume' }],
  ['Alex, continue.', { kind: 'resume' }],
  ['Alex, please continue.', { kind: 'resume' }],
  ['Alex, go on.', { kind: 'resume' }],
  ['Alex, keep going.', { kind: 'resume' }],
  ['Alex, resume.', { kind: 'resume' }],
  ['Alex, go ahead.', { kind: 'resume' }],
  ['Alex, back to the slides.', { kind: 'resume' }],
  ['Alex, go back to where you were.', { kind: 'resume' }],
  ['Alex, stop presenting.', { kind: 'stop' }],
  ['Alex, stop sharing.', { kind: 'stop' }],
  ['Alex, stop sharing your screen.', { kind: 'stop' }],
  ['Alex, stop sharing the slides.', { kind: 'stop' }],
  ['Alex, stop the presentation.', { kind: 'stop' }],
  ["Alex, that's enough slides.", { kind: 'stop' }],
  ...[
    'stop the screen sharing', 'stop the screen share', 'stop screen sharing', 'stop the sharing', 'stop screen share', 'end the screen share', 'end the screen sharing',
    'close the slides', 'close the presentation', 'you can stop sharing now', 'you can stop presenting now', 'you can stop the screen sharing', 'stop the screen-sharing',
    'can you stop the screen sharing please', 'can you please stop sharing your screen',
  ].map((said): [string, SlideCommand] => [`Alex, ${said}.`, { kind: 'stop' }]),
  // Speaking a slide's script: the one on screen, or one by its number.
  ...[
    'walk through it', 'please walk through it', 'walk us through it', 'go through it', 'talk us through it', 'present it', 'present this slide', 'explain this slide',
    'walk us through this slide', 'can you walk us through that slide', 'go through this slide', 'take us through the slide', 'can you explain this slide to us?', 'run through this one',
  ].map((said): [string, SlideCommand] => [`Alex, ${said}.`, { kind: 'present' }]),
  ['Alex, present slide 24.', { kind: 'present', slide: 24 }],
  ['Alex, walk us through slide twenty four.', { kind: 'present', slide: 24 }],
  ['Alex, can you also present page 24, please?', { kind: 'present', slide: 24 }],
  ['Alex, go through the last slide.', { kind: 'present', slide: 'last' }],
  ['Alex, go to slide twenty four and walk through it.', { kind: 'present', slide: 24 }],
  ['Alex, please go to slide number twenty four and walk through it.', { kind: 'present', slide: 24 }],
  ['Alex, go to slide twenty four and present it.', { kind: 'present', slide: 24 }],
  ['Alex, show slide 24 and present it.', { kind: 'present', slide: 24 }],
  ['Alex, go to slide 24. Walk us through it.', { kind: 'present', slide: 24 }],
  ['Alex, go to slide 24, then explain it.', { kind: 'present', slide: 24 }],
  ['Alex, go to slide 24 and tell us about it.', { kind: 'present', slide: 24 }],
  ...['present slide 24 for us', 'present slide 24 too', 'present the slide 24', 'go to slide 24 and present it again', 'go to slide 24 and explain it to us'].map((said): [string, SlideCommand] => [
    `Alex, ${said}.`, { kind: 'present', slide: 24 },
  ]),
  ...['walk us through it again', 'present it again', 'present the current slide', 'explain this slide again', "let's go over this slide"].map((said): [string, SlideCommand] => [`Alex, ${said}.`, { kind: 'present' }]),
  ...['go to slide 24. Can you walk us through it?', 'can you go to slide 24? Can you walk us through it?', 'go to slide 24. Could you explain it?', 'thanks. Present slide 24.'].map((said): [string, SlideCommand] => [
    `Alex, ${said}`, { kind: 'present', slide: 24 },
  ]),
  ...[
    'thank you. Can you present the backup slides?', 'thanks. Present the backup slides.', 'great. Present the backup slides.', 'yes, present the backup slides.', "let's see the backup slides.", "I'd like to see the backup slides.",
  ].map((said): [string, SlideCommand] => [`Alex, ${said}`, { kind: 'backup' }]),
  ...['next backup slide', 'go to the next backup slide', 'show us the next backup slide'].map((said): [string, SlideCommand] => [`Alex, ${said}.`, { kind: 'next', backup: true }]),
  ['Alex, previous backup slide.', { kind: 'back' }],
  // What follows is no question of it.
  ["Alex, go to slide 24 and walk through it. Then we'll take questions.", { kind: 'present', slide: 24 }],
  ['Alex, present this slide. Omar, can you mute?', { kind: 'present' }],
  ['Alex, explain this slide. Thanks.', { kind: 'present' }],
  // With thanks or "just" before it, and "for now" after it.
  ...[
    'thanks, you can stop sharing now', 'you can now stop sharing', "that's fine, you can stop sharing now", 'thank you. You can stop sharing now', 'great, you can stop sharing now',
    'just stop the screen sharing', 'stop the screen sharing for now', "that's fine. You can stop sharing now", "that's enough. Stop sharing", "that's okay. You can stop sharing", "that's all, you can stop sharing",
    'great, thanks, you can stop sharing now', 'perfect. You can stop sharing now', 'thanks a lot, you can stop sharing now', 'thank you very much. You can stop sharing now', 'thank you. Can you stop sharing', "you can stop sharing now, we're done",
 'stop presenting right now', 'stop the slide share',
  ].map((said): [string, SlideCommand] => [`Alex, ${said}.`, { kind: 'stop' }]),
  // Every backup slide.
  ...[
    'present the backup slides', 'present all the backup slides', 'can you also present all the backup slides?', 'go through the backup slides', 'present all of the backup slides',
    'show us the backup slides', 'present the back up slides', 'present the back-up slides', 'walk us through the backup slides', 'could you please go through all your backup slides',
    'also show us the backup slides', 'go to the backup slides', 'present the four backup slides', 'go through the backup slides one by one', 'present the backup slides as well, please',
  ].map((said): [string, SlideCommand] => [`Alex, ${said}`, { kind: 'backup' }]),
  ...['present the backup slides for us', 'present the backups', 'great, now present the backup slides', 'present the backup slides also'].map((said): [string, SlideCommand] => [`Alex, ${said}.`, { kind: 'backup' }]),
  ["Thanks, Alex. Let's go through the backup slides.", { kind: 'backup' }],
  ['Alex, show us the rest of the slides.', { kind: 'backup', rest: true }],
  ['Alex, present the remaining slides.', { kind: 'backup', rest: true }],
  // Fillers are read past, as the leave rule reads them: between the name and the command (below, for every kind),
  // inside the phrase, at its end, and before a full stop, when the command is read on into the next sentence.
  ...FILLED(),
  ['Alex, can you, uh, start the presentation?', { kind: 'start' }],
  ['Alex, start the, uh, presentation.', { kind: 'start' }],
  ['Alex, start the presentation, um, please.', { kind: 'start' }],
  ['Alex, start the presentation, um.', { kind: 'start' }],
  ['Alex, go to slide, er, five.', { kind: 'goto', slide: 5 }],
  ['Alex... um... next slide.', { kind: 'next' }],
  ['Alex — uh — next slide.', { kind: 'next' }],
  ['Alex, ummm, next slide.', { kind: 'next' }],
  ['Alex, ah, pause.', { kind: 'pause' }],
  ['Um, Alex, uh, start the presentation.', { kind: 'start' }],
  ['Alex, um. Start the presentation.', { kind: 'start' }],
  ['Alex, okay. Start the presentation.', { kind: 'start' }],
  ['Alex, so, um. Next slide.', { kind: 'next' }],
  ['Hello, Alex. Um, start the presentation.', { kind: 'start' }],
  ['Thanks, Alex. Um. Next slide.', { kind: 'next' }],
  // The name's own question or exclamation mark is no question: read on past a filler sentence after it, as after "Alex.".
  // A question mark, only when openers alone come before the name: then it only calls it.
  ['Alex? Um. Next slide.', { kind: 'next' }],
  ['Alex! Um. Next slide.', { kind: 'next' }],
  ['Alex? Okay. Next slide.', { kind: 'next' }],
  ['Okay, Alex? Um. Next slide.', { kind: 'next' }],
  ['Hey Alex? Okay. Next slide.', { kind: 'next' }],
  ['Hello, Alex! Um. Start the presentation.', { kind: 'start' }],
  ['Thanks, Alex! Um. Next slide.', { kind: 'next' }],
  ['What a great slide, Alex! Um. Next slide.', { kind: 'next' }],
  // "Oh", "well" and "actually" lead, as "so" and "okay" do.
  ['Alex, oh, next slide.', { kind: 'next' }],
  ['Alex, well, go back.', { kind: 'back' }],
  ['Alex, actually, stop presenting.', { kind: 'stop' }],
]

/** Every kind, with each filler between the name and the command: with commas, and without, as Flux may write it. */
function FILLED(): [string, SlideCommand][] {
  const kinds: [string, SlideCommand][] = [
    ['start the presentation', { kind: 'start' }],
    ['next slide', { kind: 'next' }],
    ['go back', { kind: 'back' }],
    ['go to slide 3', { kind: 'goto', slide: 3 }],
    ['go through that slide again', { kind: 'restart' }],
    ['pause', { kind: 'pause' }],
    ['carry on', { kind: 'resume' }],
    ['stop presenting', { kind: 'stop' }],
  ]
  return kinds.flatMap(([phrase, command]) =>
    ['uh', 'um', 'er', 'erm', 'hmm'].flatMap((filler): [string, SlideCommand][] => [
      [`Alex, ${filler}, ${phrase}.`, command],
      [`alex ${filler} ${phrase}`, command],
    ]),
  )
}

// Not commands: left to today's rules, and read exactly as before.
const NEGATIVES = [
  // "The last slide" to explain, or go over again, is the one just shown.
  'Alex, can you explain the last slide again?',
  'Alex, can we go over the last slide again?',
  'Alex, go through the last slide again.',
  'Alex, can you explain slide 4?',
  // With a question after it, the question is what they want answered.
  'Alex, can you explain this slide? Why is Team twelve dollars?',
  'Alex, explain this slide. The numbers look wrong to me.',
  'Alex, can you go through this? How does the pricing work?',
  'Alex, go to slide 24 and walk through it. What does it cost?',
  'Alex, go to slide 24. Can you walk us through it? What does it cost?',
  'Alex, thanks. Go back.',
  // Said to the others there.
  "Thanks, Alex. Let's go over this.",
  'Thanks, Alex. Shall we go through it?',
  "Okay, thanks Alex. Let's go over that one.",
  "Thanks, Alex. Let's do the other slides.",
  'Alex, can you give us the backup slides?',
  'Alex, pause and walk us through it.',
  'Alex, are there any backup slides?',
  'Alex, how many backup slides do you have?',
  'Alex, what do the backup slides say?',
  'Alex, present the backup slides to Sarah tomorrow.',
  'Alex, stop sharing your opinion.',
  'Alex, stop this slide.',
  'Alex, share the screen.',
  'Alex, explain that.',
  'Alex, explain it.',
  'Alex, can you walk us through the pricing?',
  'Alex, present it to the board.',
  'Alex, go to slide 24 and tell me the cost.',
  'Alex, go to slide 24 and present the backup slides.',
  'Alex, walk us through it and tell me the cost.',
  'Next slide.',
  'Next slide, Alex.',
  'Sarah, next slide please.',
  'Alex stopped at slide four.',
  'I asked Alex to go back.',
  'Alex, wait until Sarah joins.',
  'Alex, go back to the pricing and tell me the cost.',
  'Alex, next slide, and what does SSO cost?',
  'Alex, what is on this slide?',
  'Alex, can you continue the Acme contract?',
  'Alex, can you share your screen?',
  'Alex, stop.',
  'Alex, never mind.',
  'Alex, please leave.',
  'Should Alex start the presentation?',
  "Don't let Alex go back.",
]

test('every phrase of the table is its command', () => {
  for (const [line, command] of POSITIVES) assert.deepEqual(slideCommand(line), command, line)
})

test('none of the negatives is a command: the name must come first, and the command must be the whole sentence', () => {
  for (const line of NEGATIVES) assert.equal(slideCommand(line), null, line)
})

test('a filler makes no command of a line that is not one: the command is still the whole sentence', () => {
  // Each negative said to Alex, with a filler after the name.
  for (const line of NEGATIVES.filter(l => l.startsWith('Alex, ')).map(l => l.replace('Alex, ', 'Alex, um, '))) {
    assert.equal(slideCommand(line), null, line)
  }
  for (const line of [
    'Alex, um, next slide, and what does it cost?',
    'Alex, uh, wait until Sarah joins.',
    // Read on only past fillers and lead words, and a full stop: not past a question mark, a question or another name.
    'Alex, okay? Next slide.',
    'Alex, okay! Next slide.',
    'Alex? Okay? Next slide.',
    // A mark after a filler is not the name's own, wherever the filler leaves it.
    'Alex, um? Next slide.',
    'Alex, hmm? Next slide.',
    'Alex, um! Next slide.',
    'Alex, um... ? Next slide.',
    'Alex, um. What does it cost?',
    'Alex? Um. What does it cost?',
    'Alex, um. Sarah, next slide.',
    'Alex, um, I think. Next slide.',
    // A word with a filler in it stays whole.
    'Alex, uh-huh, next slide.',
    // Without the name, outside a window.
    'Uh, next slide.',
  ]) {
    assert.equal(slideCommand(line), null, line)
  }
})

test('a question that ends on the name is not read past: it is a question to Alex, and is answered', () => {
  // The name's own question mark only calls it when openers alone come before the name ("Alex?", "Okay, Alex?").
  // After other words, it ends a question to it, and a filler sentence then a command after it make no command of it.
  for (const line of [
    'What do you think, Alex? Okay. Next slide.',
    'What do you think, Alex? Um. Next slide.',
    'Can you hear me, Alex? Okay. Start the presentation.',
    'Any thoughts, Alex? Um. Stop presenting.',
    'What does it cost, Alex? Okay. Go back.',
  ]) {
    assert.equal(slideCommand(line), null, line)
    assert.equal(attention(line), 'asked', line)
  }
})

test('a long run of dots, or of "…", with no filler after it is read at once', () => {
  // A run of dots could be split many ways: it is taken whole, so the time grows with the line, not with the splits.
  for (const line of ['Alex, ' + '.'.repeat(36) + ' what', 'Alex, ' + '…'.repeat(12) + ' w', '.'.repeat(36) + ' what']) {
    const from = performance.now()
    assert.equal(slideCommand(line), null)
    assert.equal(slideCommand(line, { inWindow: true }), null)
    const ms = performance.now() - from
    assert.ok(ms < 250, `${line.length} characters: ${ms.toFixed(0)} ms`)
  }
  assert.deepEqual(slideCommand('Alex, ' + '.'.repeat(36) + ' um, next slide.'), { kind: 'next' })
})

test('the leave rule reads what follows the name as before: only the slide commands read on past a filler', () => {
  assert.deepEqual(saidAfterName('Alex, um. Start the presentation.'), [', um. '])
  assert.deepEqual(saidAfterName('Hello, Alex. Um, start the presentation.'), ['. Um, start the presentation.'])
  assert.equal(isLeaveRequest('Alex, um. Please leave.'), false)
  assert.equal(isLeaveRequest('Alex, uh, please leave.'), true)
})

test('"Alex, stop." stays a cancel and "please leave" a leave: the session checks those first, and neither is a command', () => {
  assert.equal(isCancelRequest('Alex, stop.'), true)
  assert.equal(slideCommand('Alex, stop.'), null)
  assert.equal(isLeaveRequest('Alex, please leave.'), true)
  assert.equal(slideCommand('Alex, please leave.'), null)
  // And the commands are neither: they never stop Alex as a cancel would, nor make it leave.
  for (const [line] of POSITIVES) {
    assert.equal(isLeaveRequest(line), false, line)
    // "That's fine" before a stop reads as one, so the session asks for the stop first (stopsSlides).
    assert.equal(isCancelRequest(line) && !stopsSlides(line), false, line)
  }
})

test("today's readings of the commands are unchanged: the matcher is only an extra step in a meeting with slides", () => {
  // As the design found them: "next slide" is nothing asked, "go to slide 5" a question. The command step runs first.
  assert.equal(attention('Alex, next slide.'), 'nothing_asked')
  assert.equal(attention('Alex, go to slide 5.'), 'asked')
  assert.equal(attention('Alex, stop presenting.'), 'nothing_asked')
})

test('in a window the assistant opened, a command needs no name; outside one it does', () => {
  assert.deepEqual(slideCommand('Next slide.', { inWindow: true }), { kind: 'next' })
  assert.deepEqual(slideCommand('Go on.', { inWindow: true }), { kind: 'resume' })
  assert.deepEqual(slideCommand('Hold on.', { inWindow: true }), { kind: 'pause' })
  assert.deepEqual(slideCommand('Go to slide 4.', { inWindow: true }), { kind: 'goto', slide: 4 })
  assert.deepEqual(slideCommand('Uh, next slide.', { inWindow: true }), { kind: 'next' })
  assert.deepEqual(slideCommand('Um. Go on.', { inWindow: true }), { kind: 'resume' })
  assert.deepEqual(slideCommand('Okay. Next slide.', { inWindow: true }), { kind: 'next' })
  assert.equal(slideCommand('Hold on.'), null)
  assert.equal(slideCommand('Uh, next slide.'), null)
  assert.equal(slideCommand('Sure.', { inWindow: true }), null)
  assert.equal(slideCommand('What does it cost?', { inWindow: true }), null)
})

test('the yes and no reader: a closed list, one or the other; anything else is answered as a line', () => {
  for (const yes of ['Yes.', 'Yeah.', 'Yep!', 'Sure.', 'Go ahead.', 'Please do.', 'Carry on.', 'Go on.', 'We can.', 'Looks good.', 'All good, thanks.', 'Yes, we can.', 'Yeah, looks good.', 'Alex, yes.', 'Okay.']) {
    assert.equal(windowReply(yes), 'yes', yes)
  }
  for (const no of ['No.', 'Nope.', 'Not yet.', 'Wait.', 'Hold on.', "We can't.", "I can't see it.", 'Nothing.', 'No, nothing.', "No, I can't see anything.", 'Um, no.']) {
    assert.equal(windowReply(no), 'no', no)
  }
  for (const neither of ['Yes, but wait.', 'What was the price again?', 'I think so, but the text is small.', '', 'Next slide.', 'No idea, ask Sam.']) {
    assert.equal(windowReply(neither), null, neither)
  }
})

test('"Can everyone see my slides?" is answered in sentences: read more loosely, and "hold on" there asks for a moment', () => {
  const table: [string, 'yes' | 'no' | 'wait' | null][] = [
    // Yes, as people say it.
    ['Yes.', 'yes'], ['Yes we can.', 'yes'], ['Yes, we can see them.', 'yes'], ['Yes, I can see it.', 'yes'], ['We can see it.', 'yes'],
    ['Yep, I can see them.', 'yes'], ['I can see it.', 'yes'], ['We see it.', 'yes'], ['Mm-hm.', 'yes'], ['Uh-huh.', 'yes'],
    ['Yes, looks great.', 'yes'], ['Looks good.', 'yes'], ['Oh nice, there it is.', 'yes'], ['Um, yes.', 'yes'], ['Perfect.', 'yes'],
    ["No, no, it's fine, we can see it.", 'yes'],
    // No, as people say it: what they can't see, or what they see instead.
    ['No.', 'no'], ['Nope.', 'no'], ['Not yet.', 'no'], ['Nothing.', 'no'], ["No, we can't see anything.", 'no'], ["I can't.", 'no'],
    ["I don't see anything.", 'no'], ["We don't see them.", 'no'], ["We can't see your slides.", 'no'], ["No, it's not showing.", 'no'],
    ['No, we just see your camera.', 'no'], ["It's just black.", 'no'], ['Only a black screen.', 'no'], ['Nobody can see it.', 'no'],
    ['I can see your camera but not the slides.', 'no'], ["Alex, we can't see it.", 'no'],
    // A moment: the slides may still be loading for them.
    ['Hold on.', 'wait'], ['Wait.', 'wait'], ['Hang on.', 'wait'], ['One moment.', 'wait'], ['Give it a second.', 'wait'], ["It's still loading.", 'wait'],
    // Neither: answered as any line in a window.
    ['Yes, but it\'s a bit small.', null], ["Yes, what's the agenda?", null], ["I don't know.", null], ['No problem.', null],
    ['No idea, ask Sam.', null], ['Thanks.', null], ['Next slide.', null], ['', null],
    // A yes with a remark, a question, or a line that says "can't see" or "black" about something else: never a no, and
    // answered as a line.
    ['Looks good, but the chart is blank.', null], ["Yes. Alex, what's the black bar at the top?", null],
    ["I can't see anything wrong with it.", null], ["I don't see why not.", null], ["I can't hear you.", null],
    ["Alex, can you go back? I couldn't see the numbers.", null], ["Alex, why can't I see the prices?", null],
    // Black or blank as the whole of what they see is still a no.
    ['The screen is blank.', 'no'], ['I see a black screen.', 'no'], ["We can't see it yet.", 'no'],
  ]
  for (const [line, reading] of table) assert.equal(windowReply(line, 'can_see'), reading, line)
  // The first line after narration took over: a plain no without the name, never a question or a line said to it.
  for (const line of ["No, we can't see it.", "It's just black.", "We don't see anything.", 'Nope.', "Nothing's showing."]) {
    assert.equal(lateNo(line), true, line)
  }
  for (const line of [
    "Alex, can you go back? I couldn't see the numbers.", "Alex, why can't I see the prices?", "Alex, we can't see it.",
    'Looks good, but the chart is blank.', "Yes. Alex, what's the black bar at the top?", "I can't see anything wrong with it.",
    "I don't see why not.", "No, no, it's fine, we can see it.", "Can't see it?", 'The chart is blank.',
  ]) {
    assert.equal(lateNo(line), false, line)
  }
  // "Shall I carry on?" keeps its closed list: "wait" and "hold on" are a no there, and "mm-hm" a yes.
  for (const [line, reading] of [['Wait.', 'no'], ['Hold on.', 'no'], ['Mm-hm.', 'yes'], ['Uh-huh.', 'yes'], ['Yes, we can see them.', null]] as const) {
    assert.equal(windowReply(line), reading, line)
  }
})

test("the phrases the slides lines teach work for any name, and a spelling counts as the name does for leaving: it doesn't", () => {
  const nova: AgentName = { name: 'Nova', variants: ['novah'], misheard: ['novel'], leaveMisheard: ['novel'] }
  const rules = makeSlideCommands(nova)
  assert.match(SLIDES_LINES.join, /"Alex, start the presentation"/)
  assert.deepEqual(rules.command('Nova, start the presentation.'), { kind: 'start' })
  assert.deepEqual(rules.command('Novel, next slide.'), { kind: 'next' }, 'a mishearing that counts for leaving counts here too')
  assert.equal(rules.command('Alex, next slide.'), null, 'not another name')
  assert.equal(rules.windowReply('Nova, yes.'), 'yes')
})

test('next, back and stop are read in the ways people say them, "page" as well as "slide"', () => {
  const said: Record<string, string[]> = {
    next: [
      'next slide', 'go to next slide', 'go to the next slide', 'move to the next slide', 'next page', 'go to the next page', 'move on to the next slide',
      'can you go to the next slide?', 'skip this page', 'go forward one slide', 'turn the page', 'advance to the next slide', 'take us to the next slide',
    ],
    back: [
      'go back', 'previous slide', 'go to previous slide', 'go to the previous slide', 'go back to the previous slide', 'can you go back to the previous slide?',
      'previous page', 'go back one page', 'one page back', 'go to the one before', 'move back a slide', 'move to the previous page', 'can we go back one slide?',
    ],
    stop: ['stop presentation', 'stop the presentation', 'stop the slides', 'stop sharing your slides', 'end the presentation', 'stop showing the slides', 'no more slides'],
    pause: ['hold on a second', 'hang on a minute', 'wait for a moment', 'just a second'],
    restart: ['start this page again'],
  }
  for (const [kind, lines] of Object.entries(said)) for (const line of lines) assert.deepEqual(slideCommands(`Alex, ${line}`), [{ kind }], line)
  for (const [line, slide] of [
    ['move to page four', 4], ['switch to slide 5', 5], ['take us to slide twenty-one', 21], ['go straight to slide forty two', 42], ['go to slide one hundred', 100],
    // The meeting has no such slide, and Alex says so.
    ['go to slide 101', 101], ['go to slide 0', 0],
  ] as const) assert.deepEqual(slideCommands(`Alex, ${line}.`), [{ kind: 'goto', slide }], line)
  // Still questions, or nothing for the slides at all.
  for (const line of [
    'Alex, what is on the next page?', 'Alex, was that on the previous slide?', 'Alex, go back to the pricing and tell me the cost.', 'Alex, what did the one before say?',
    'Alex, stop the presentation from crashing.', 'Alex, is there a next slide?', 'Alex, go back to what you said about support.', 'We should go back one page.',
  ]) assert.equal(slideCommands(line), null, line)
})

test('two commands in one line, or in two sentences: both, in order; a start with a slide is one; with anything else in it, neither', () => {
  const table: [string, SlideCommand[]][] = [
    ['Alex, start the presentation and go to slide four.', [{ kind: 'start', slide: 4 }]],
    ['Alex, start the presentation and go to page 4.', [{ kind: 'start', slide: 4 }]],
    ['Alex, start from slide 4.', [{ kind: 'start', slide: 4 }]],
    ['Alex, start the presentation from page four, please.', [{ kind: 'start', slide: 4 }]],
    ['Alex, share the slides again and go to page 4.', [{ kind: 'start', slide: 4 }]],
    ['Alex, can you share the presentation again and then go to page four?', [{ kind: 'start', slide: 4 }]],
    ['Alex, start the presentation. Go to page four.', [{ kind: 'start', slide: 4 }]],
    ['Alex, start the presentation. Um. Then go to page four.', [{ kind: 'start', slide: 4 }]],
    ['Alex, start the presentation. Alex, go to the last slide.', [{ kind: 'start', slide: 'last' }]],
    ['Alex, pause and go back one slide.', [{ kind: 'pause' }, { kind: 'back' }]],
    ['Alex, go to slide six and carry on.', [{ kind: 'goto', slide: 6 }, { kind: 'resume' }]],
    ['Alex, go back one slide, then start this slide again.', [{ kind: 'back' }, { kind: 'restart' }]],
    // However the sentence is punctuated, and with a number of two words.
    ['Alex, start the presentation, go to slide 4.', [{ kind: 'start', slide: 4 }]],
    ['Alex, start the presentation. Go to slide twenty-one.', [{ kind: 'start', slide: 21 }]],
    ['Alex, start the presentation. Alex, go to slide 101.', [{ kind: 'start', slide: 101 }]],
    ['Alex, wait, go back.', [{ kind: 'pause' }, { kind: 'back' }]],
    // The same again, since nothing moved yet, is one move; with "and" it is two.
    ['Alex, next slide. Next slide.', [{ kind: 'next' }]],
    ['Alex, next slide, next slide.', [{ kind: 'next' }]],
    ['Alex, go back. Alex, go back.', [{ kind: 'back' }]],
    ['Alex, next slide and then next slide.', [{ kind: 'next' }, { kind: 'next' }]],
    ['Alex, start the presentation. Thanks for waiting, everyone.', [{ kind: 'start' }]],
    ['Alex, start the presentation and present slide 2.', [{ kind: 'start', slide: 2 }]],
    ['Alex, start the presentation and walk us through it.', [{ kind: 'start' }]],
    ['Alex, present slide 5 and then carry on.', [{ kind: 'goto', slide: 5 }, { kind: 'resume' }]],
    ['Alex, walk us through this slide and carry on.', [{ kind: 'restart' }, { kind: 'resume' }]],
    ['Alex, present the backup slides and carry on.', [{ kind: 'backup' }]],
    ['Alex, next slide, and walk us through it.', [{ kind: 'next' }, { kind: 'present' }]],
    ['Alex, next slide. Can you walk us through it?', [{ kind: 'next' }, { kind: 'present' }]],
    // The second sentence is said to someone else, or is no command: the first one stands.
    ['Alex, next slide. Thanks for waiting, everyone.', [{ kind: 'next' }]],
    ['Alex, hold on. Go ahead, Omar.', [{ kind: 'pause' }]],
  ]
  for (const [line, commands] of table) assert.deepEqual(slideCommands(line), commands, line)
  for (const line of [
    'Alex, next slide, and what does SSO cost?', 'Alex, go to slide four and tell me the cost.', 'Alex, start the presentation and share the agenda with Omar.',
    'Alex, stop presenting and go to slide 4.',
    // Never from the first slide, when another place was asked for.
    'Alex, start the presentation. Go to the pricing slide.', 'Alex, start the presentation. Alex, skip to slide 2000.',
  ]) assert.equal(slideCommands(line), null, line)
  assert.equal(slideCommand('Alex, pause and go back one slide.'), null, 'one command is not two')
})

test('after an answer, or at "Any questions so far?": no more, a moment, only thanks, or a line for whoever it is for', () => {
  const kinds: OfferKind[] = ['follow_up', 'invited', 'questions', 'anything_else']
  const table: [string, string][] = [
    ['No.', 'done done done done'], ["No, that's all, thank you.", 'done done done done'], ['Nothing from me.', 'done done done done'], ["We're good, carry on.", 'done done done done'],
    ['You can carry on.', 'done done done done'], ['Never mind.', 'done done done done'], ["Alex, that's all, thanks.", 'done done done done'],
    ['Hold on.', 'wait wait wait wait'], ['Yes, one moment, please.', 'wait wait wait wait'],
    ['Not now, thanks.', 'done done done done'], ["That's enough.", 'done done done done'], ['Not yet.', 'wait wait done wait'],
    ['Hold on a second.', 'wait wait wait wait'], ['Yes, I have one.', 'wait wait wait wait'], ['Let me think for a second.', 'wait wait wait wait'],
    // Said to whoever has the question; with more, or by name, it carries on.
    ['Go ahead.', 'wait wait wait done'], ['Please do.', 'wait wait wait done'], ['No, go ahead.', 'done done done done'], ['Alex, go ahead.', 'done done done done'],
    ['No thanks, all good, thank you.', 'done done done done'],
    ['Yes.', 'nothing wait wait done'], ['Thanks.', 'nothing wait done done'], ['Thanks, Alex.', 'nothing wait done done'], ['Okay.', 'nothing wait nothing done'],
    ['Hold on, Alex.', 'wait wait wait wait'], ['Wait, Alex.', 'wait wait wait wait'], ['Not yet, Alex.', 'wait wait done wait'], ['Alex, not yet.', 'wait wait done wait'],
    ['Actually, yes.', 'nothing wait wait wait'], ['Yes, actually.', 'nothing wait wait wait'], ['Yes, there is.', 'wait wait wait wait'], ['Yes, one more thing.', 'wait wait wait wait'],
    ['Thanks, Alex. Moving on.', 'done done done done'], ["Okay Alex, let's move on.", 'done done done done'],
    ['What about support?', '- - - -'], ['Alex, hold on.', '- - - -'], ['Alex, never mind.', '- - - -'], ['No, but what about support', '- - - -'], ['Is that all?', '- - - -'], ['Go ahead, Omar.', '- - - -'],
  ]
  for (const [line, readings] of table) assert.equal(kinds.map(kind => offerReply(line, kind) ?? '-').join(' '), readings, line)
  for (const [said, answer] of [
    ['Alex, can I ask a question?', 'Sure.'], ['Alex, I have a quick question about this.', 'Yes?'], ['Alex, one thing.', 'Of course, go ahead.'], ['Alex, can I ask you something?', "Sure, what's your question?"], ['Alex?', "I'm listening."],
  ]) assert.ok(invitesQuestion(said, answer), said)
  for (const [said, answer] of [['Alex, what does it cost?', 'Twelve dollars.'], ['Alex, can I ask a question about the price: is it monthly?', 'It is.'], ['Alex, who goes ahead?', 'Omar goes ahead with the pilot.']]) {
    assert.ok(!invitesQuestion(said, answer), said)
  }
})

test('"never mind" with "carry on" after it carries on; alone, or with the rest said to someone else, it does not', () => {
  for (const line of [
    "Alex, that's okay. Carry on.", 'Alex, never mind, carry on.', "Alex, that's fine, carry on.", 'Alex, never mind. Continue.', 'Alex, never mind, go on.', 'Alex, forget it, you can carry on with the slides.',
    'Never mind, Alex. Carry on.', 'Never mind Alex, carry on.', 'Alex, never mind. Alex, carry on.', 'Alex, never mind, thanks. Carry on.',
  ]) assert.ok(neverMindCarryOn(line), line)
  for (const line of ['Alex, never mind.', "Alex, that's okay.", 'Alex, carry on.', 'Alex, never mind. Sarah, carry on.', 'Alex, never mind. Go ahead.', 'Never mind, carry on.']) assert.ok(!neverMindCarryOn(line), line)
})

test('"Shall I carry on?" gets its answer in more words too; and what people may be saying to each other', () => {
  for (const line of ['Yes, you can carry on.', 'Yes, please continue.', 'Moving on.', 'No, carry on.']) assert.equal(windowReply(line), 'yes', line)
  for (const line of ['No, give us a moment.', 'Hold on, Alex.', 'Not yet, Alex.', 'No, not now.']) assert.equal(windowReply(line), 'no', line)
  for (const line of ['Give Priya a moment.', 'And what did they pay?', 'That was the old plan.', 'Alex, hold on, what did they pay?']) assert.equal(windowReply(line), null, line)
  for (const line of ['Go ahead.', 'No.', 'No, go ahead.', 'Nothing.']) assert.ok(offerToSomeone(line), line)
  for (const line of ['No, Alex.', "No, that's all.", 'Carry on.', 'Yes.']) assert.ok(!offerToSomeone(line), line)
})

test('a line said over and over is read at once: the lists of phrases overlap, and no way to split them is tried twice', () => {
  for (const line of ['please ', 'now, ', 'too ', 'present ', 'you can ', 'also again ', 'screen sharing ', 'present the backup slides too ', 'no thanks ', 'thanks ', 'thank you ', "that's all good ", 'please, ', 'next slide, ', 'never mind, ', 'carry on. '].flatMap(p => [p.repeat(400) + 'everyone', `Alex, ${p.repeat(400)}`])) {
    const from = performance.now()
    for (const kind of ['follow_up', 'invited', 'questions', 'anything_else'] as const) offerReply(line, kind)
    offerCarriesOn(line)
    slideCommands(line, { inWindow: true })
    neverMindCarryOn(line)
    slideRequest(line)
    stopsSlides(line)
    const ms = performance.now() - from
    assert.ok(ms < 400, `${line.slice(0, 20)}...: ${ms.toFixed(0)} ms`)
  }
})

test('"carry on" with thanks, and requests about the slides in other words', () => {
  for (const line of ['Thanks, carry on.', "No, that's all, carry on.", 'No, please continue.', 'Yes, go on.']) assert.ok(offerCarriesOn(line), line)
  for (const line of ['No.', "That's all, thanks.", 'All good.']) assert.ok(!offerCarriesOn(line), line)
  for (const line of ['Alex, I want to go to slide four.', 'Alex, move on.', 'Alex, finish the presentation.', 'Alex, next slide, next slide, next slide.', 'Alex, scroll down the page.', 'Alex, start the deck over.', 'Alex, put the slides back up.',
    // The screen, and sharing it, are the slides too.
    'Alex, stop this slide.', 'Alex, turn off the screen share.', 'Alex, stop with the screen sharing.', 'Alex, cancel the screen share.', 'Alex, unshare your screen.', 'Alex, no more screen sharing.', 'Alex, remove the screen share.',
    'Alex, drop the screen share.', 'Alex, exit the screen share.', 'Alex, stop sharing your screen with us.', 'Alex, we want you to stop the screen sharing.', 'Alex, you can close the slides for a moment.', 'Alex, kill the screen share.',
    'Alex, cut the sharing.', 'Alex, hide the slides.', 'Thanks, Alex. You can now hide the slides.', 'Thanks, Alex. You can take the slides down.', 'Thanks, Alex. Put the slides back up.', 'Okay, Alex. You can share the slides now.', 'Alex, quit the presentation.', 'Alex, disable the screen share.',
    'Alex, present slides 24 and 25.', 'Alex, present all the backup slides you have.', 'Alex, present the backup slides, then take questions.']) {
    assert.equal(slideCommands(line), null, line)
    assert.ok(slideRequest(line), line)
  }
  for (const line of [
    'Thanks, Alex. Moving on.', "Okay Alex, let's move on.", 'Alex, we need to move on.', 'Alex, we need to finish the slides by Friday.', 'Alex, get the slides to Sarah later.', 'Alex, get the slides to Sarah.', 'Alex, share the slides with the team.', 'Alex, bring the slides to the meeting tomorrow.',
    'Alex, the slides look great.', "Alex, don't go to the next slide yet.", 'Alex, thanks for the slides.', 'Alex, nice slide.', 'I want to go to slide four.', 'Alex, can you show the numbers on this slide?',
    // Another screen, and sharing something else.
    'Alex, stop sharing your opinion.', "Thanks, Alex. Let's get into the revenue sharing.", "Thanks, Alex. I'd like to share my screen now.", "Thanks, Alex. Let's start with the login screen.",
    "Thanks, Alex. Let's go back to the home screen design.", "Alex, let's skip the welcome screen.", "Alex, let's stop the data sharing.", 'Alex, take care of the sharing.', 'Alex, get that ready for sharing.', 'Alex, cancel the meeting.',
    'Thanks, Alex. We need to finish the deck.',
    // To whoever speaks next.
    'Thanks, Alex. You can share your screen now.', 'Thanks, Alex. You can start sharing now.', 'Thanks, Alex. Share your screen, please.', "Thanks, Alex. I'd like to start sharing.", 'Thank you, Alex. You can start with the pricing page.',
    'Great, Alex. You can take over the presentation.', 'Thanks, Alex. You should put that on the pricing page.', 'Thanks, Alex. Share the deck with everyone.', "Thanks, Alex. Let's put it on the screen.",
  ]) assert.ok(!slideRequest(line), line)
})

test('a line that only stops the slides is no "never mind", whatever comes before it', () => {
  for (const line of ["Alex, that's fine, you can stop sharing now.", "Alex, that's enough, stop sharing.", 'Alex, stop the screen sharing.']) assert.ok(stopsSlides(line), line)
  for (const line of ["Alex, that's fine.", 'Alex, stop.', "Alex, that's fine, carry on.", 'Alex, stop sharing your opinion.', "That's fine, you can stop sharing now."]) assert.ok(!stopsSlides(line), line)
})
