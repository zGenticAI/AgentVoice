// What the room may tell the assistant about its slides, by name: start, next, back, go to slide N, start this slide
// again, walk us through it, present the backup slides, pause, carry on, stop presenting. A closed list of phrases, read the
// way the leave rule reads "please leave" (saidAfterName in src/brain/attention.ts): the name comes first, and the command is the whole rest of its sentence,
// with only "please", "thanks" or "now" after it, or another command from the same list (see sequence): "Alex, start
// the presentation and go to page four.", "Alex, pause, then go back one slide.", "Alex, start the presentation. Go to
// page four." All of it is commands, or none of it is one. Fillers don't count, wherever they are, as the leave rule skips them
// ("Alex, uh, start the presentation."), and when only fillers or lead words follow the name before a full stop, the
// next sentence is read too ("Alex, um. Start the presentation."). So "Next slide, Alex.", "Alex stopped at slide
// four.", "I asked Alex to go back.", "Alex, wait until Sarah joins.", "Alex, next slide, and what does SSO cost?" and
// "What do you think, Alex? Um. Next slide." (see readOn) are not commands: they go to the attention rules as any
// other line. In a window the assistant opened ("Shall I carry on?"), a line is also read without the name. "Alex,
// stop." stays today's cancel, which the session checks first.
//
// windowReply reads the answer to the assistant's own questions in a window. "Shall I carry on?" takes a closed list of
// yes and no. "Can everyone see my slides?" is answered in sentences ("Yes, we can see them.", "I don't see anything.",
// "It's just black."), so it is read more loosely, and "hold on" or "wait" there asks for a moment (the slides may
// still be loading for them), never a no. Anything else is not an answer, and is handled as any line in a window: it
// is answered.
//
// Only in a meeting with slides: the session runs the commands after the leave and cancel checks and before attention,
// so "please leave" always wins, and a meeting without slides reads every line exactly as before.
import { type ReadOn, makeAttention } from '../brain/attention.ts'
import { makeNameRules } from '../brain/text.ts'
import { type AgentName, identity } from '../identity.ts'

export type SlideCommand =
  | { kind: 'back' | 'restart' | 'pause' | 'resume' | 'stop' }
  /** backup: "next backup slide", which from a slide of the deck is the first of them. */
  | { kind: 'next'; backup?: true }
  /** slide: the slide to start from, when one was said ("start from slide 4"): a page number, or the last slide. */
  | { kind: 'start'; slide?: number | 'last' }
  /** slide: a page number as said, or the last slide. */
  | { kind: 'goto'; slide: number | 'last' }
  /** Speak a slide's script from its start: the one on screen, or slide, when one was said ("present slide 24"). */
  | { kind: 'present'; slide?: number | 'last' }
  /** Every backup slide, one after another. rest: it was asked for as "the rest of the slides", which may mean the main ones. */
  | { kind: 'backup'; rest?: true }

export type CommandKind = SlideCommand['kind']

/** Slide numbers as words: one to a hundred, which no deck goes past. Any figure is read: one the meeting has no slide for is told. */
const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
}
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 }
const NUMBER = `(\\d{1,3}|(?:one|a)\\s+hundred|(?:${Object.keys(TENS).join('|')})(?:[\\s-]+(?:${Object.keys(NUMBER_WORDS).slice(0, 9).join('|')}))?|${Object.keys(NUMBER_WORDS).join('|')})`

/** The number of a place as NUMBER found it, in lower case. */
function numberOf(place: string): number {
  if (/^\d+$/.test(place)) return Number(place)
  if (place.endsWith('hundred')) return 100
  return place.split(/[\s-]+/).reduce((sum, word) => sum + (TENS[word] ?? NUMBER_WORDS[word]), 0)
}

// Before the command: polite words, and "can you". After it: "please", "thanks" or "now", and the end of the sentence.
// A lead word may end a sentence of its own ("Alex, okay. Start the presentation.": see readOn below). "Oh", "well" and
// "actually" are words, not the sounds of FILLER below: like "okay" and "so", they are taken only before the command.
const LEAD_WORDS = ['please', 'ok', 'okay', 'so', 'now', 'right', 'oh', 'well', 'actually']
const LEAD =
  String.raw`^[,.:;!?\s\-–—]*(?:(?:${LEAD_WORDS.join('|')})[,.\s]+)*` +
  String.raw`(?:(?:(?:can|could|would|will)\s+you|(?:can|could|shall)\s+we|let['’]?s)\s+)?(?:(?:please|also)\s+){0,2}`
const TAIL = String.raw`(?:[,\s]+(?:please|(?:(?:right|for)\s+)?now|thanks|thank\s+you))*\s*[.!?]*\s*$`
const THE = String.raw`(?:the\s+|your\s+|my\s+)?`
const SLIDE_WORD = String.raw`(?:slide|page)`
const DECK = String.raw`(?:presentation|slides|deck|slideshow)`
/** A slide by its number, or the first or the last one. Its one group that matched is which. */
const PLACE = String.raw`(?:(?:the\s+)?${SLIDE_WORD}\s+(?:number\s+)?${NUMBER}|the\s+(first|last)\s+${SLIDE_WORD})`
const GO = String.raw`(?:go|move|jump|skip|turn|switch|flip|advance|take\s+(?:us|me))`
const MOMENT = String.raw`(?:moment|sec(?:ond)?|minute|min)`
const US = String.raw`(?:\s+(?:us|me|everyone|everybody))?`
/** Sharing the screen, as people name it: "the screen sharing", "the screen share", "the sharing". */
const SHARING = String.raw`(?:(?:(?:screen|slide)[\s-]*)?sharing|(?:screen|slide)[\s-]*share|share)`
/** Thanks or praise before a stop or a slide to present: "Alex, thanks, you can stop sharing now." Of the other commands, it is no part. */
const PRAISE = String.raw`(?:(?:thanks|thank\s+you)(?:\s+(?:a\s+lot|(?:so|very)\s+much))?|great|perfect|lovely|good|alright|that['’]?s\s+(?:fine|ok(?:ay)?|great|good|enough|all|it)|that\s+was\s+(?:great|good|perfect|lovely|very\s+good))`
const THANKS = String.raw`(?:(?:${PRAISE}|yes|yeah|sure)[,.!\s]+(?:(?:and|but)\s+)?){0,3}(?:(?:now|just|please|you\s+(?:can|could|may)|(?:can|could|would|will)\s+you)[,\s]+){0,4}`
/** After a stop: "You can stop sharing now, we're done." */
const DONE = String.raw`(?:(?:\s+now)?[,\s]+we(?:['’]re|\s+are)\s+(?:all\s+)?(?:done|finished))?`
/** "Walk us through", "go through", "present": the words before what is to be presented. */
const PRESENT = String.raw`(?:(?:walk|talk|take|run|guide|lead)${US}\s+through|(?:go|run)\s+(?:through|over)|present)`
/** The slide on screen. "That" alone is as likely what someone said, so it is not one. */
const THIS_SLIDE = String.raw`(?:(?:this|that|the(?:\s+current)?)\s+(?:${SLIDE_WORD}|one)|it|this)`
/** After what is to be presented: "for us", "too", "again". */
const FOR_US = String.raw`(?:\s+(?:(?:to|for|with)\s+(?:us|me|everyone|everybody)|as\s+well|too|also|again))*`
/** Backup slides, as Flux may write them, and one of them. */
const BACKUP = String.raw`(?:back[\s-]*up|extra|additional|spare|appendix)\s+(?:slides|pages|ones)`
const BACKUP_ONE = String.raw`(?:back[\s-]*up|extra|additional|spare|appendix)\s+${SLIDE_WORD}`
const BACKUP_SLIDES = String.raw`(?:(?:all|each|every\s+one)\s+(?:of\s+)?)?(?:(?:the|your|my|our|those|these)\s+)?(?:(?:four|three|two|five|six|\d{1,2}|other|remaining)\s+)?${BACKUP}`

/** The phrases of each command, as patterns over the words after the name. In this order: the first full match wins. */
const RULES: readonly [CommandKind, RegExp][] = [
  [
    'start',
    new RegExp(
      [
        String.raw`(?:(?:start|begin)\s+${THE}${DECK}|go\s+ahead\s+with\s+${THE}${DECK}|(?:present|share)\s+${THE}${DECK}|start\s+presenting)` +
          String.raw`(?:\s+again)?(?:\s+(?:from|at|on|with)\s+${PLACE})?`,
        // "Start from slide four.", and "carry on from slide four", which starts there when nothing is being presented.
        String.raw`(?:start|begin|carry\s+on|continue|resume)(?:\s+(?:again|${THE}${DECK}))?\s+(?:from|at|with)\s+${PLACE}`,
      ].join('|'),
    ),
  ],
  [
    'stop',
    new RegExp(
      [
        // "You can stop sharing now.", "Thanks, you can now stop sharing.": "can you" is a lead of any command.
        String.raw`${THANKS}stop\s+presenting${DONE}`,
        String.raw`${THANKS}stop\s+sharing(?:\s+(?:your\s+|the\s+)?(?:screen|${DECK}))?${DONE}`,
        String.raw`${THANKS}(?:stop|end|close)\s+(?:the\s+|your\s+)?(?:${DECK}|${SHARING})${DONE}`,
        String.raw`stop\s+showing\s+(?:us\s+)?(?:the\s+|your\s+)?${DECK}`,
        String.raw`no\s+more\s+slides`,
        String.raw`that['’]?s\s+enough\s+slides`,
      ].join('|'),
    ),
  ],
  [
    'restart',
    new RegExp(
      [
        String.raw`(?:go\s+(?:through|over)|start|restart|do)\s+(?:that|this|the)\s+(?:${SLIDE_WORD}|one)\s+again`,
        String.raw`go\s+(?:through|over)\s+(?:that|this|it)\s+again`,
        String.raw`restart\s+(?:that|this|the)\s+${SLIDE_WORD}`,
      ].join('|'),
    ),
  ],
  [
    'backup',
    new RegExp(
      [
        // "Present all the backup slides", "go through the backup slides", "show us the backup slides as well".
        String.raw`${THANKS}(?:${PRESENT}|show${US}|(?:(?:i|we)(?:['’]d|\s+would)\s+like\s+to\s+)?(?:see|look\s+at)|share|do|start(?:\s+with)?|(?:go|move|jump|skip)\s+(?:on\s+)?to|(?:carry\s+on|continue)\s+with)\s+` +
          String.raw`(?:${BACKUP_SLIDES}|((?:all\s+(?:of\s+)?)?(?:the\s+rest\s+of\s+(?:the|your)\s+(?:slides|pages|deck|presentation)|(?:the|your)\s+(?:remaining|other)\s+(?:slides|pages))))` +
          String.raw`(?:\s+(?:(?:to|for|with)\s+(?:us|me|everyone|everybody)|as\s+well|too|also|again|in\s+order|one\s+by\s+one|one\s+after\s+(?:another|the\s+other)|in\s+one\s+go))*`,
        String.raw`${THANKS}(?:present|show${US}|go\s+through)\s+(?:all\s+)?(?:the|your)\s+back[\s-]*ups${FOR_US}`,
      ].join('|'),
    ),
  ],
  [
    'present',
    new RegExp(
      [
        // "Walk us through slide 24", "present this slide", "go through it". "Explain" is one only of the slide on screen, and
        // with the word slide: "Alex, explain that." is about what was said, and "Alex, explain slide 4." is answered.
        String.raw`${THANKS}${PRESENT}\s+${PLACE}${FOR_US}`,
        String.raw`${PRESENT}\s+${THIS_SLIDE}${FOR_US}`,
        String.raw`explain(?:\s+to\s+us)?\s+(?:this|that|the(?:\s+current)?)\s+${SLIDE_WORD}${FOR_US}`,
      ].join('|'),
    ),
  ],
  [
    'goto',
    new RegExp(
      String.raw`(?:${GO}\s+(?:(?:back|on|ahead|forward|straight|right|over)\s+)?to|show(?:\s+(?:us|me))?|back\s+to)\s+` +
        String.raw`${PLACE}(?:\s+again)?`,
    ),
  ],
  [
    'resume',
    new RegExp(
      [
        String.raw`carry\s+on(?:\s+with\s+the\s+(?:presentation|slides))?`,
        String.raw`continue(?:\s+the\s+(?:presentation|slides))?`,
        String.raw`go\s+on`,
        String.raw`keep\s+going`,
        String.raw`resume(?:\s+the\s+(?:presentation|slides))?`,
        String.raw`go\s+ahead`,
        String.raw`(?:go\s+)?back\s+to\s+(?:the\s+)?(?:presentation|slides)`,
        String.raw`(?:go\s+)?back\s+to\s+where\s+you\s+were`,
      ].join('|'),
    ),
  ],
  [
    'next',
    new RegExp(
      [
        String.raw`(?:the\s+)?next\s+(?:${SLIDE_WORD}|one|(${BACKUP_ONE}))`,
        String.raw`${GO}(?:\s+(?:on|ahead|forward))?\s+to\s+(?:the\s+)?next\s+(?:${SLIDE_WORD}|one|(${BACKUP_ONE}))`,
        String.raw`show(?:\s+(?:us|me))?\s+(?:the\s+)?next\s+(?:${SLIDE_WORD}|(${BACKUP_ONE}))`,
        String.raw`(?:go|move)\s+(?:forward|ahead)\s+(?:a|one)\s+${SLIDE_WORD}`,
        String.raw`skip\s+(?:this|that)\s+(?:${SLIDE_WORD}|one)`,
        String.raw`(?:turn|flip)\s+(?:the|over\s+the)\s+page`,
        String.raw`advance(?:\s+(?:the|a|one)\s+${SLIDE_WORD})`,
      ].join('|'),
    ),
  ],
  [
    'back',
    new RegExp(
      [
        String.raw`(?:go|move)\s+back(?:\s+(?:by\s+)?(?:a|one)\s+${SLIDE_WORD})?`,
        String.raw`back\s+(?:a|one)\s+${SLIDE_WORD}`,
        String.raw`(?:(?:go|move)\s+)?(?:a|one)\s+${SLIDE_WORD}\s+back`,
        String.raw`(?:(?:${GO}\s+)?(?:back\s+)?to\s+|show(?:\s+(?:us|me))?\s+)?(?:the\s+)?previous\s+(?:${SLIDE_WORD}|one|${BACKUP_ONE})(?:\s+again)?`,
        String.raw`(?:(?:${GO}\s+)?(?:back\s+)?to\s+|show(?:\s+(?:us|me))?\s+)?the\s+(?:${SLIDE_WORD}|one)\s+before(?:\s+(?:this|that)(?:\s+(?:${SLIDE_WORD}|one))?)?`,
      ].join('|'),
    ),
  ],
  [
    'pause',
    new RegExp(
      [
        String.raw`pause(?:\s+(?:the\s+)?(?:presentation|slides))?`,
        String.raw`(?:wait|hold\s+on|hang\s+on)(?:\s+(?:for\s+)?(?:just\s+)?(?:a|one)\s+${MOMENT})?`,
        String.raw`(?:just\s+)?(?:one|a)\s+${MOMENT}`,
        String.raw`give\s+(?:me|us)\s+a\s+${MOMENT}`,
      ].join('|'),
    ),
  ],
]

// After a move, what "it" and "that" are is plain: the slide asked for. "Go to slide 24 and explain it."
const PRESENT_THAT = new RegExp(
  `${LEAD}(?:` +
    String.raw`(?:${PRESENT}|explain|read(?:\s+out)?|narrate|tell\s+(?:us|me)\s+about)\s+(?:${THIS_SLIDE}|that)${FOR_US}` +
    `)${TAIL}`,
  'i',
)
// "Present the next slide.", "Walk us through the previous slide.": the move, and then that slide's script.
const PRESENT_NEIGHBOUR = new RegExp(`${LEAD}${PRESENT}` + String.raw`\s+(?:the\s+)?(next|previous)\s+(?:${SLIDE_WORD}|one)${TAIL}`, 'i')

const COMPILED = RULES.map(([kind, re]) => [kind, new RegExp(`${LEAD}(?:${re.source})${TAIL}`, 'i')] as const)

// The sounds of someone thinking, as the attention rules know them (FILLER in src/brain/attention.ts): um, uh, er, erm,
// hmm and ah, drawn out or not. None carries meaning in a command, so they are dropped wherever they are, with the
// commas, dashes and dots around them: "Alex, uh, start the presentation.", "Alex, start the, um, presentation.",
// "Alex, go to slide, er, five.", "Alex, next slide, um, please." A word joined to them stays whole ("uh-huh"). A run
// of dots ("...", or "…") is taken whole, so that a long one with no filler after it costs no more than a short one.
const FILLER = String.raw`(?:u+h*m+|u+h+|e+r+m*|h+m+|a+h+)`
const SOFT = String.raw`(?:[\s,;:\-–—]|\.{2,}(?!\.))`
const FILLERS = new RegExp(String.raw`${SOFT}*(?<![\p{L}\p{N}'’\-])${FILLER}(?![\p{L}\p{N}'’\-])${SOFT}*`, 'giu')

/** The words to match, without fillers. */
function commandWords(said: string): string {
  // Accents are no part of these phrases, and curly apostrophes are written as Flux writes them. In NFKC "…" is "...".
  // A filler that was a sentence of its own leaves only its full stop: that goes too ("Next slide. Um. Go back.").
  return said.normalize('NFKC').replace(FILLERS, ' ').replace(/([.!?])\s+\.(?=\s|$)/g, '$1')
}

// Nothing yet: what follows the name is only fillers, lead words, commas and full stops. Then the next sentence is read
// too: "Alex, um. Start the presentation.", "Alex, okay. Next slide." (saidAfterName's readOn). Not past a question
// mark or an exclamation mark after a filler or a lead word: "Alex, okay? Next slide." and "Alex, um? Next slide." stay
// a question to it. The name's own mark, right after it, is read as a full stop when it asks nothing: an exclamation
// mark ("Hello, Alex! Um. Start the presentation."), or a question mark when only openers come before the name, so
// that it only calls it ("Alex? Um. Next slide.", as "Alex? Next slide.", and "Okay, Alex? Um. Next slide."). After
// other words, the question mark ends a question to it, which is answered: "What do you think, Alex? Okay. Next slide."
const NOTHING_YET = new RegExp(String.raw`^(?:[\s,.:;\-–—]|\b(?:${LEAD_WORDS.join('|')})\b)*$`, 'i')
const readOn: ReadOn = (said, first) => NOTHING_YET.test(commandWords(said.replace(first ? /^\s*[?!]+/ : /^\s*!+/, '')))

// What reads like a slide to present, and is as likely something else. "Let's go over this." and "Thanks, Alex. Shall we go
// through it?" turn to the others there, unless the slide is named; so does "Let's do the other slides." And "the last
// slide" to go over, or through again, is the one just shown, not the deck's last: that is answered.
const WITH_THE_OTHERS = /\b(?:let['’]?s|(?:can|could|shall)\s+we)\b/i
function meantOtherwise(kind: CommandKind, place: string | undefined, plain: string): boolean {
  if (kind === 'backup') return place !== undefined && WITH_THE_OTHERS.test(plain) && /\b(?:do|other|remaining)\b/i.test(plain)
  if (kind !== 'present') return false
  if (place) return place === 'last' && !/\bpresent\b/i.test(plain) && /\b(?:again|over)\b/i.test(plain)
  return WITH_THE_OTHERS.test(plain) && !/\b(?:slide|page)\b/i.test(plain)
}

// After "explain this slide", what may still be a command: thanks, and nothing more. After any other slide to present, a
// question makes the line one: "Alex, can you go through this? How does the pricing work?"
const ONLY_THANKS = new RegExp(String.raw`^(?:[\s,.!;:\-–—]|\b(?:please|okay|ok|yes|yeah|sure|${PRAISE})\b)*$`, 'i')
const ASKS = /\?|^[\s,.!;:\-–—]*(?:(?:and|but|so)\s+)?(?:what|why|how|when|where|who|which|is|are|does|do|did|can|could|would|should|tell)\b/i
/** Said to someone else: "Omar, can you mute?" */
const TO_SOMEONE = /^[\s,.!;:\-–—]*(?!(?:And|But|So|Also|Oh|Well|Now|Okay|Ok|Actually)\b)\p{Lu}\p{Ll}+,\s/u
/** rest: what follows the command, of which the next sentence counts. */
function goesOnToAsk(said: string, rest: string): boolean {
  const next = /^[\s,.!;:\-–—]*[^.!?]*[.!?]*/.exec(rest)?.[0] ?? ''
  if (TO_SOMEONE.test(next)) return false
  return /\bexplain\b/i.test(said) ? !ONLY_THANKS.test(next) : ASKS.test(next)
}

/** A command in words said to the assistant (after its name, or the whole line in a window), or null. */
function readCommand(said: string): SlideCommand | null {
  return readWords(commandWords(said))
}

/** The same, without the fillers already (commandWords). */
function readWords(plain: string): SlideCommand | null {
  for (const [kind, re] of COMPILED) {
    const m = re.exec(plain)
    if (!m) continue
    const place = m.slice(1).find(Boolean)?.toLowerCase()
    if (meantOtherwise(kind, place, plain)) return null
    if (kind === 'backup') return place ? { kind, rest: true } : { kind }
    if (kind === 'next') return place ? { kind, backup: true } : { kind }
    if (kind !== 'goto' && kind !== 'start' && kind !== 'present') return { kind }
    if (!place) return kind === 'present' ? { kind } : { kind: 'start' }
    if (place === 'last') return { kind, slide: 'last' }
    return { kind, slide: place === 'first' ? 1 : numberOf(place) }
  }
  return null
}

const MOVES: ReadonlySet<CommandKind> = new Set(['goto', 'next', 'back', 'restart'])
/** The moves that say where to: after one, "walk us through it" is about that slide. */
const MOVES_TO: ReadonlySet<CommandKind> = new Set(['goto', 'next', 'back'])
// Where one command may end and the next begin: "and", "then", "and then", a comma, or the end of a sentence.
const JOINT = /[,;\s]+(?:and\s+then|and|then)[,\s]+|[,;]\s+|[.!?]+\s+(?:(?:and\s+then|and|then)[,\s]+)?/gi
const WITH_AND = /\b(?:and|then)\b/i
/** Two commands are never longer than this, so a long line is not tried at each of its commas. */
const TWO_COMMANDS_CHARS = 200
// "Alex, go back a slide. Go ahead.": in a sentence of its own, that may well be said to whoever was asking.
const MAYBE_TO_SOMEONE = /^[\s,]*go\s+(?:ahead|on)\b/i
// "Go to the pricing slide.", "Go to slide 2000.": a place to go to, where no command was read. After a start, that
// place is where it was to start (startsElsewhere).
const TO_A_PLACE = new RegExp(String.raw`${LEAD}(?:${GO}|show|start|begin)\b`, 'i')

/**
 * Two commands that make sense together, in the order to carry them out, or null. A start with a slide is one command:
 * the slides then start there. So is a slide to go to with "walk us through it": that slide is presented. Moves go with each
 * other, with a pause and with "carry on". A slide to present goes with a start and with "carry on", and the backup slides
 * with "carry on", which they do. A stop goes with nothing, and a pause not with "carry on": "Alex, hold on. Carry on." is a
 * pause, and what follows is said to someone else. The same one again ("Alex, next slide. Next slide.") is said twice
 * because nothing moved yet: one, unless "and" joins them.
 */
function together(a: SlideCommand, b: SlideCommand, joint: string): SlideCommand[] | null {
  if (a.kind === b.kind && (a as { slide?: unknown }).slide === (b as { slide?: unknown }).slide && !WITH_AND.test(joint)) return [a]
  const from = a.kind === 'goto' ? a : b.kind === 'goto' ? b : null
  const start = a.kind === 'start' ? a : b.kind === 'start' ? b : null
  if (start && a === start && b.kind === 'present') {
    if (b.slide === undefined) return [start]
    return start.slide === undefined ? [{ kind: 'start', slide: b.slide }] : null
  }
  if (start) return from && start.slide === undefined ? [{ kind: 'start', slide: from.slide }] : null
  if (a.kind === 'backup' && b.kind === 'resume') return [a]
  if (a.kind === 'stop' || b.kind === 'stop' || a.kind === 'backup' || b.kind === 'backup') return null
  if (a.kind === 'present') return b.kind !== 'resume' ? null : [a.slide === undefined ? { kind: 'restart' } : { kind: 'goto', slide: a.slide }, b]
  if (b.kind === 'present') return !MOVES_TO.has(a.kind) || b.slide !== undefined ? null : a.kind === 'goto' ? [{ kind: 'present', slide: a.slide }] : [a, b]
  return MOVES.has(a.kind) || MOVES.has(b.kind) ? [a, b] : null
}

/** The commands in words said to the assistant: one, or two together (never part of a line), or null. */
function sequence(said: string): SlideCommand[] | null {
  const one = readCommand(said)
  if (one) return [one]
  const plain = commandWords(said)
  if (plain.length > TWO_COMMANDS_CHARS) return null
  const neighbour = PRESENT_NEIGHBOUR.exec(plain)?.[1].toLowerCase()
  if (neighbour) return [{ kind: neighbour === 'next' ? 'next' : 'back' }, { kind: 'present' }]
  for (const joint of plain.matchAll(JOINT)) {
    const rest = plain.slice(joint.index + joint[0].length)
    const first = readWords(plain.slice(0, joint.index))
    const second = first && (readWords(rest) ?? (MOVES_TO.has(first.kind) && PRESENT_THAT.test(rest) ? { kind: 'present' as const } : null))
    if (!first || !second) continue
    if (second.kind === 'resume' && (/^[.!?]/.test(joint[0]) || !WITH_AND.test(joint[0])) && MAYBE_TO_SOMEONE.test(rest)) return null
    return together(first, second, joint[0])
  }
  return null
}

/** Whether a sentence after "start the presentation" names a slide to go to that sequence could not read. */
function startsElsewhere(next: string): boolean {
  const sentence = commandWords(next).replace(/^[\s,.:;!?\-–—]+/, '').split(/[.!?]/)[0]
  return TO_A_PLACE.test(sentence) && /\b(?:to|at|from|show|with)\b/i.test(sentence) && /\b(?:slide|page)\b/i.test(sentence) && !/\bnext\b/i.test(sentence)
}

// A request about the slides in words none of the phrases have ("Alex, I want to go to slide four.", "Alex, move on.").
// What it asks for has to come first, and the slides after it, so "Alex, the slides look great." is not one. For what may
// as well be said of the deck as a file ("finish", "share"), they come last: "Alex, get the slides to Sarah." is not one.
// The screen, and sharing it, are the slides too ("Alex, turn off the screen share."), at the end of what is asked, since
// "Alex, stop sharing your opinion." is about something else. So are "the login screen" and "the revenue sharing".
const SLIDES_WORD = String.raw`\b(?:slides?|pages?|deck|presentation|slideshow)\b`
const SCREEN = String.raw`\b(?:(?:the|your)\s+screen|(?:screen|slide)[\s-]*shar(?:e|ing))\b`
const ASKED_TO = String.raw`(?:(?:i(?:['’]d|\s+would)?\s+(?:want|like|need)\s+(?:you\s+)?to|we(?:['’]d|\s+would)?\s+(?:want|like|need)\s+you\s+to|you\s+(?:can|could|may|should))\s+(?:(?:now|just|please)\s+)*)?`
const ABOUT_SLIDES = new RegExp(
  String.raw`${LEAD}(?:(?:thanks|thank\s+you|great|perfect)[,\s]+(?:now\s+)?)?(?:(?:(?:i|we)(?:['’]d|\s+would)?\s+(?:want|like|need)\s+(?:you\s+)?to\s+)?` +
    String.raw`(?:go|move|jump|skip|turn|switch|flip|scroll|advance|proceed|take|bring|show)\b[^.!?]*${SLIDES_WORD}|` +
    ASKED_TO +
    String.raw`(?:(?:get|stop|end|finish|close|leave|start|begin|restart|repeat|resume|continue|pause|share|present|put|turn|switch|take|cut|kill|hide|quit|disable)\b[^.!?]*(?:${SLIDES_WORD}|${SCREEN})|` +
    String.raw`(?:stop|end|finish|start|pause|resume|quit|kill|cut)\s+(?:the\s+|your\s+)?sharing\b|` +
    String.raw`(?:cancel|remove|drop|exit|unshare|no\s+more|enough)\b(?:\s+of)?(?:\s+(?:the|your|this|that))?\s+(?:screen|(?:screen[\s-]*)?shar(?:e|ing))\b)` +
    String.raw`(?:\s+(?:up|back|down|on|off|over|here|again|too|(?:(?:right|for)\s+)?now|please|(?:for|with|to)\s+(?:us|everyone)|for\s+a\s+${MOMENT}|from\s+the\s+(?:top|start|beginning)))*[,\s]*(?:please|thanks|thank\s+you)?\s*(?:[.!]|$)|` +
    // "Present slides 24 and 25.", "Present all the backup slides you have."
    String.raw`present\b[^.!?]*\b(?:${SLIDE_WORD}s?\s+(?:number\s+)?${NUMBER}|${BACKUP})\b|` +
    String.raw`(?:next|previous)\s+(?:slide|page)[,\s]+(?:next|previous)\b)`,
  'i',
)
// "Thanks, Alex. You can share your screen now.": to whoever speaks next, and no request of the assistant. Where it is to end
// what it shares ("Thanks, Alex. You can hide the slides."), it is one.
const HANDED_OVER = new RegExp(
  String.raw`${LEAD}(?:you\s+(?:can|could|may|should)\s+(?!(?:(?:now|just|please)\s+)*(?:stop|end|close|hide|turn|cut|kill|quit|disable|cancel|remove|drop|exit|unshare|take\b[^.!?]*\b(?:down|off))\b)|` +
    String.raw`(?:i(?:['’]d|\s+would)\s+like\s+to\s+)?(?:share|start|begin|put)\b[^.!?]*\b(?:screen|sharing|with\s+everyone)\b)`,
  'i',
)
/** Work on the slides for another day, not something to do with them now. */
const ANOTHER_DAY = /\b(?:by|tomorrow|tonight|yesterday|later|afterwards|next\s+(?:week|month|time)|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/i
// "Alex, move on.": only that, and not what someone says to the room ("Thanks, Alex. Moving on.", "Alex, let's move on.").
const MOVE_ON = /^[\s,.:;!?\-–—]*(?:please\s+)?move\s+on(?:[,\s]+(?:please|now))*[\s.!]*$/i

const onlyThanks: ReadOn = said => ONLY_THANKS.test(said)

// After a command that is a sentence of its own, the next one is read too, in case it is a second command.
const readOnToSecond: ReadOn = (said, first) => readOn(said, first) || readCommand(said) !== null

// The answers to the assistant's own questions ("Shall I carry on?", "Can everyone see my slides?"): only these, alone
// or together, with "please", "thanks", fillers and the name allowed around them.
const YES = [
  'yes', 'yeah', 'yep', 'yup', 'sure', 'go ahead', 'please do', 'carry on', 'go on', 'we can', 'i can', 'looks good', 'all good',
  'ok', 'okay', 'mm-hm', 'mm-hmm', 'mm hm', 'mhm', 'uh-huh', 'uh huh',
]
const NO = [
  'no', 'nope', 'not yet', 'wait', 'hold on', "we can't", "we cannot", "i can't", 'i cannot', "i can't see it", "we can't see it",
  "i can't see them", "we can't see them", "i can't see anything", "we can't see anything", 'nothing', 'not really', 'not now', 'not right now',
]
// The answers to "Any questions so far?" and "Anything else on that, or shall I carry on?" (offerReply). NO_MORE: nothing
// more to ask, so it carries on. Thanks alone says so too, once it has asked. A moment asked for keeps the slides held.
const NO_MORE = [
  'no', 'nope', 'nah', 'none', 'nothing', 'not now', 'not right now', 'not just now', 'not at the moment', 'not for now', "that's enough", 'enough',
  "that'll do", 'that will do', 'no need', 'not needed', 'forget it', 'forget that', 'skip it', 'skip that', "don't worry", "don't worry about it", 'nothing else', 'nothing from me', 'nothing more', 'not really', 'not from me', 'not for me', 'no thanks',
  'no questions', 'no question', 'no more', 'no more questions', 'no other questions', 'no further questions', 'no questions from me',
  "that's all", "that's it", "that's everything", "that's fine", "that's ok", "that's okay", "that's good", "that's all good",
  'all good', 'all clear', 'all fine', "we're good", "i'm good", "we're fine", "i'm fine", "we're ok", "we're okay", "i'm ok", "i'm okay", "we're all good",
  "it's fine", "it's ok", "it's okay", "it's clear", "that's clear", 'no worries',
  'carry on', 'go on', 'go ahead', 'keep going', 'continue', 'move on', 'moving on', 'please do', 'you can carry on', 'you can go on', 'you can continue',
  "let's carry on", "let's continue", "let's go on", "let's move on", 'shall we carry on', 'you can move on',
]
/** Of those, the ones that say to carry on, and not only that there is nothing to ask. */
const CARRY_ON = NO_MORE.filter(p => /\b(?:carry on|go on|go ahead|keep going|continue|mov(?:e|ing) on|please do)$/.test(p) && p !== 'shall we carry on')
/** While there is time for questions, more likely said to whoever has one. */
const GO_AHEAD = ['go ahead', 'go on', 'please do']
/** What people also say to each other: once some of them have talked in the window, no answer to the assistant. */
const TO_EACH_OTHER = [...GO_AHEAD, 'no', 'nope', 'nah', 'none', 'nothing', 'not really', 'not from me', 'not for me']
const AGREED = ['yes', 'yeah', 'yep', 'yup', 'sure', 'ok', 'okay', 'alright', 'mm-hm', 'mm-hmm', 'mm hm', 'mhm', 'uh-huh', 'uh huh', 'right']
const THANKED = ['thanks', 'thank you', 'great', 'perfect', 'got it', 'cool', 'lovely', 'excellent', 'makes sense', 'that makes sense', 'understood', 'clear', 'very clear', 'very good', 'good', 'nice', 'i see']
const A_MOMENT = new RegExp(
  String.raw`^(?:(?:yes|yeah|no|oh|um|uh|er|sorry|actually|please)[,.\s]+)*(?:not\s+yet|(?:wait|hold\s+on|hang\s+on)(?:\s+(?:for\s+)?(?:just\s+)?(?:a|one)\s+${MOMENT})?|(?:just\s+)?(?:one|a)\s+${MOMENT}|give\s+(?:me|us)\s+a\s+${MOMENT}|` +
    // "Yes, I have one.", "Yes, a quick one.": the question comes next.
    String.raw`(?:(?:i|we)(?:\s+do)?\s+have|(?:i|we)['’]ve\s+got|i['’]d\s+have)\s+(?:one|another(?:\s+one)?|a\s+(?:quick|small|short)\s+one)|(?:just\s+)?a\s+(?:quick|small|short)\s+one|` +
    String.raw`there\s+is(?:\s+one)?|(?:i|we)\s+do|(?:just\s+)?one\s+(?:more|(?:more\s+)?thing)|` +
    String.raw`let\s+me\s+(?:think|see)(?:\s+(?:for\s+)?a\s+${MOMENT}|\s+about\s+(?:it|that))?)(?:[,\s]+(?:please|thanks))*[.!\s]*$`,
  'i',
)
const NOT_YET = /\bnot\s+yet\b/i
const AROUND = ['please', 'thanks', 'thank you', 'um', 'uh', 'er', 'erm', 'hmm', 'oh', 'well', 'actually']

const phrase = (list: readonly string[]) => list.map(p => p.replace(/'/g, "['’]").replace(/\s+/g, '\\s+')).join('|')

// The answer to "Can everyone see my slides?", read in this order: what they can't see (or see instead), what they
// can see, a moment asked for, then a line that starts with a no or a yes. Over the line without the name and fillers
// in front, in lower case, with plain apostrophes.
//
// What they can't see ends its clause, with at most a word like "yet" after it. "I can't see anything wrong with it"
// and "I don't see why not" go on, so they are no answer.
const UNTIL = String.raw`(?:\s+(?:yet|at\s+all|now|right\s+now|either|here|for\s+(?:me|us)|on\s+(?:my|our)\s+(?:end|side|screen)))*(?=\s*(?:[.!,;]|$))`
const CANT_SEE = String.raw`(?:can'?t|cannot|can\s+not|don'?t|do\s+not|doesn'?t|does\s+not|didn'?t|did\s+not|couldn'?t|could\s+not|not\s+able\s+to)\s+(?:\w+\s+){0,2}?see(?:\s+(?:it|them|anything|a\s+thing|(?:the|your|any)\s+(?:slides?|screen|presentation|deck)))?`
const NOT_UP = String.raw`(?:not|isn'?t|aren'?t|nothing'?s?)\s+(?:showing(?:\s+up)?|coming\s+(?:up|through)|loading|loaded|there|visible|appearing|shared)`
const CAMERA = String.raw`(?:just|only)\s+(?:see\s+)?(?:your|the|a)\s+(?:camera|video|face|tile)`
// "I can see your camera but not the slides.": the one no a line with "but" can be.
const SEE_NOT_SLIDES = /\bnot\s+(?:the|your)\s+(?:slides?|screen|presentation)\b/
// Anywhere in a short line that is no question and has no "but".
const SEE_NO = new RegExp(
  [
    String.raw`\b${CANT_SEE}${UNTIL}`,
    String.raw`\bsee\s+nothing${UNTIL}`,
    String.raw`\b(?:black|blank)\s+(?:screen|box|square|page|window|rectangle)${UNTIL}`,
    String.raw`\b${CAMERA}${UNTIL}`,
    String.raw`\b${NOT_UP}${UNTIL}`,
    String.raw`\bnothing\s+(?:yet|there|on\s+(?:the\s+)?screen)${UNTIL}`,
    SEE_NOT_SLIDES.source,
  ].join('|'),
)
// A line that is only one of those, with who or what it is about in front: "We don't see anything.", "It's just
// black.", "The screen is blank." Black and blank are a no only so, as the whole of what is seen: "the chart is blank"
// and "the black bar at the top" are about a slide. And as narration begins, only such a line is a no (lateNo).
const SEE_NO_LINE = new RegExp(
  String.raw`^(?:(?:we|i|you|everyone|everybody|it|it'?s|it\s+is|that'?s|they'?re|they\s+are|there'?s|there\s+is|(?:the|your)\s+(?:slides?|screen|presentation)(?:\s+(?:is|are)|'s)?|all\s+(?:i|we)\s+(?:see|get|have)\s+is)\s+)?` +
    String.raw`(?:(?:just|only|still|all|completely)\s+)?` +
    String.raw`(?:${CANT_SEE}|${NOT_UP}|see\s+nothing|${CAMERA}|(?:(?:see|get|have)\s+)?(?:(?:just|only)\s+)?(?:a\s+)?(?:black|blank)(?:\s+(?:screen|box|square|page|window|rectangle))?)` +
    String.raw`${UNTIL}[.!\s]*$`,
)
const SEE_YES = new RegExp(
  [
    String.raw`\b(?:we|i|everyone|everybody|all\s+of\s+us)\s+can\s+(?:\w+\s+)?see\b`,
    String.raw`^can\s+see\b`,
    String.raw`\b(?:i|we)\s+(?:see|got)\s+(?:it|them|the\s+slides?|your\s+(?:slides?|screen))\b`,
    String.raw`\bthere\s+it\s+is\b`,
    String.raw`\b(?:looks|looking)\s+(?:good|great|fine|clear|ok|okay|perfect)\b`,
    String.raw`\b(?:it'?s|they'?re)\s+(?:up|showing|there|visible)\b`,
  ].join('|'),
)
const SEE_WAIT =
  /^(?:wait|hold\s+on|hang\s+on|(?:one|just\s+a)\s+(?:moment|sec(?:ond)?|minute|min)|give\s+(?:it|me|us)\s+a\s+(?:moment|sec(?:ond)?|minute|min)|(?:it'?s\s+)?still\s+loading|it'?s\s+loading|loading)\b/
// "We can't" is a no when it ends there or says what they can't see ("I can't hear you" is no answer).
const SEE_NO_START = new RegExp(
  String.raw`^(?:no(?!\s+(?:problem|worries|idea)\b)|nope|nah|nothing(?!'?s?\s+wrong\b)|not\s+(?:yet|really|at\s+all)|nobody|no\s+one|(?:we|i)\s+(?:${CANT_SEE}|can'?t|cannot|can\s+not)${UNTIL})\b`,
)
// "We can", not "we can't" or "I cannot".
const SEE_YES_START = /^(?:yes|yeah|yep|yup|ya|yah|sure|ok|okay|all\s+good|perfect|great|absolutely|definitely|mm-?\s*hmm?|mhm|uh-?\s*huh|(?:we|i)\s+can(?!'|not\b|\s+not\b)|got\s+it)\b/

export interface SlideCommands {
  /**
   * The command in a line said to the assistant by name, or, in a window it opened (inWindow), said without it. Null
   * for anything else, which is left to the attention rules.
   */
  command(text: string, opts?: { inWindow?: boolean }): SlideCommand | null
  /**
   * The same for a line that may hold two commands ("pause and go back one slide"), in the order to carry them out. Null
   * when any part of its sentence is something else. A second sentence that is no command leaves the first one standing.
   */
  commands(text: string, opts?: { inWindow?: boolean }): SlideCommand[] | null
  /**
   * A yes or a no to the assistant's own question, or null when the line is neither. can_see: the answer to "Can
   * everyone see my slides?", where "wait" asks for a moment; carry_on (the default): to "Shall I carry on?", where
   * "wait" is a no.
   */
  windowReply(text: string, kind?: WindowKind): WindowAnswer
  /**
   * The first line after narration took over from "Can everyone see my slides?" while its window was open: true when it
   * is still a no to it. Only a line without the name and with no question, that starts with a no or is one whole.
   */
  lateNo(text: string): boolean
  /**
   * What a line in one of those windows says, when it asks nothing: done (nothing more to ask: carry on), wait (a question
   * is coming), nothing ("Thanks.", "Okay."), or null for any other line. Only the whole line counts.
   */
  offerReply(text: string, kind: OfferKind): OfferReply
  /**
   * Whether such a line may as well be said to someone else there ("Go ahead.", "No."), once people have talked to each
   * other in the window. Not by name, nor with more in it that only the assistant's question has as an answer.
   */
  offerToSomeone(text: string): boolean
  /**
   * Whether such a line also says to carry on ("Thanks, carry on."), and not only that there is nothing more to ask: slides
   * that wait for that go on.
   */
  offerCarriesOn(text: string): boolean
  /**
   * Whether a line said to it by name asks something of the slides in words that are none of the phrases ("Alex, I want to
   * go to slide four."). It is answered, with the nearest phrase, even where the attention rules read nothing asked.
   */
  slideRequest(text: string): boolean
  /** Whether a line only asks to stop the slides: "Alex, that's fine, you can stop sharing now." is no "never mind". */
  stopsSlides(text: string): boolean
  /**
   * "Alex, that's okay. Carry on." or "Alex, never mind, carry on.": what it was doing is not wanted any more, and the
   * slides are. "Alex, never mind." alone is not one: it holds them.
   */
  neverMindCarryOn(text: string): boolean
  /** What asks for the slides back right after the share broke off: "try again", "share it again" (again), or "carry on" (carry_on). */
  again(text: string): 'again' | 'carry_on' | null
  /**
   * A start as speech recognition miswrites it, where nothing is presented yet or the share broke off: "Alex started
   * presentation.", or with a word that sounds like one of the name's mishearings. Nothing but that in the line, and the
   * slide to start from.
   */
  startMisheard(text: string): SlideCommand[] | null
}

const STARTED = /^(?:(?:hey|hi|ok|okay|so|yes|um+|uh+|please)[\s,]+)?(\p{L}+)[\s,]+(?:start|started|starts|starting)\s+(?:(?:the|your|a|my)\s+)?(?:presentation|presenting|slides|slide\s+deck|deck|slideshow)(?![\p{L}\p{N}])([^?]*)$/u

const ONCE_MORE = String.raw`(?:again|once\s+more|one\s+more\s+time)`
const AGAIN = new RegExp(
  String.raw`^(?:(?:please|just|ok|okay|so|now|yes|yeah|sorry|well|um+|uh+|er+m*|let'?s|maybe|(?:can|could|would|will)\s+(?:you|we))[\s,]+)*(?:try|share|start|present)(?:\s+(?:to|share|sharing|start|starting|presenting|that|this|it|them|your|the|my|screen|slides?|presentation))*\s+${ONCE_MORE}(?:[\s,]+(?:please|now|thanks|thank\s+you))*[\s,]*$`,
)
// "Thanks Alex, let's carry on.": the meeting goes on, without the slides.
const ROOM_GOES_ON = /\b(?:let'?s|we|thanks|thank\s+you|cheers)\b/

/**
 * What a window after an answer or at "Any questions so far?" is for. follow_up: the quiet after an answer. invited: the
 * answer invited a question ("Of course, go ahead."). questions: "Any questions so far?". anything_else: "Anything else on
 * that, or shall I carry on?".
 */
export type OfferKind = 'follow_up' | 'invited' | 'questions' | 'anything_else'
export type OfferReply = 'done' | 'wait' | 'nothing' | null
export type WindowKind = 'carry_on' | 'can_see'
export type WindowAnswer = 'yes' | 'no' | 'wait' | null

/** The rules for these names. Pure: the tests and src/name-check.ts make them for any name. */
export function makeSlideCommands(agent: AgentName): SlideCommands {
  const { saidAfterName } = makeAttention(agent)
  const { isCancelRequest } = makeNameRules(agent)
  const names = [agent.name, ...agent.variants].map(fold)
  const filler = `(?:${phrase(AROUND)}|${names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`
  const answer = (list: readonly string[]) =>
    new RegExp(`^(?:[,.!?:;\\s\\-–—]|${filler}\\b)*(?:${phrase(list)})\\b(?:(?:[,.!?:;\\s\\-–—]|${filler}\\b|(?:${phrase(list)})\\b))*$`, 'i')
  const yes = answer(YES)
  const no = answer(NO)
  // Read one phrase at a time, the longest first, and never back over one: these lists overlap ("no", "thanks", "no thanks"),
  // and one expression for a whole line would try every way to split "no thanks no thanks ..." that people may say.
  const offers = [...NO_MORE, ...AGREED, ...THANKED, 'never mind']
  const token = new RegExp(
    `(?:[,.!?:;\\s\\-–—]+|(?<!['’])(?:${[...new Set([...offers, ...AROUND, ...names])].sort((a, b) => b.length - a.length).map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/'/g, "['’]").replace(/\s+/g, '\\s+')).join('|')})(?![\\p{L}\\p{N}'’]))`,
    'iuy',
  )
  const offered = (plain: string): boolean => {
    for (token.lastIndex = 0; token.lastIndex < plain.length; ) if (!token.test(plain)) return false
    return has(offers, plain)
  }
  const has = (list: readonly string[], plain: string) => new RegExp(`(?<![\\p{L}\\p{N}'’-])(?:${phrase(list)})(?![\\p{L}\\p{N}'’-])`, 'iu').test(plain)
  // What may come before an answer: punctuation, fillers, "so", "oh" and the name. Not the "uh" of "uh-huh".
  const lead = new RegExp(`^(?:[,.!?:;\\s\\-–—]|(?:${filler}|so|oh|ah|hey|and|well)\\b(?!-))*`, 'i')
  // Any of its names, spellings or mishearings: the line was said to it.
  const anyName = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${[...names, ...agent.misheard.map(fold)].map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}])`,
    'u',
  )
  const thankedFirst = new RegExp(`(?<![\\p{L}\\p{N}])(?:thanks|thank\\s+you|cheers|great|perfect|lovely)(?![\\p{L}\\p{N}])[^.!?]*${anyName.source}`, 'iu')
  // The names, and the words that may be around a phrase: what is left of a clause says what it says.
  const around = new RegExp(`(?<![\\p{L}\\p{N}'’-])(?:${filler}|${anyName.source})(?![\\p{L}\\p{N}'’-])`, 'giu')
  const namedFirst = new RegExp(`^[\\s,]*(?:${anyName.source})[\\s,.!:]*`, 'iu')
  const namedLast = new RegExp(`[\\s,]*(?:${anyName.source})[\\s,.!]*$`, 'iu')
  const openedByName = new RegExp(`^[\\s,]*(?:(?:hey|hi|hello|ok|okay|alright|right|so|yes|yeah|sorry|well|oh|and|now|um|uh)[\\s,]+)*(?:${anyName.source})[\\s,:]*`, 'iu')
  const plainOf = (text: string) => fold(text).trim()
  const seeLine = (plain: string) => plain.replace(/[‘’]/g, "'").replace(lead, '')
  const commands: SlideCommands['commands'] = (text, opts = {}) => {
    const alone = saidAfterName(text, readOn)
    const withNext = alone.length ? saidAfterName(text, readOnToSecond) : []
    const read = alone.map((said, i) => sequence(withNext[i]) ?? sequence(said))
    const at = read.findIndex(Boolean)
    if (at >= 0) {
      // The name said again before the second one: "Alex, start the presentation. Alex, go to page four."
      const [first, second] = [read[at]!, read[at + 1]]
      const both = first.length === 1 && second?.length === 1 && together(first[0], second[0], '. ')
      if (both) return both
      // "Alex, start the presentation. Go to the pricing slide.": not from the first slide then, with nothing said about it.
      if (first.length === 1 && first[0].kind === 'start' && first[0].slide === undefined) {
        const after = withNext[at].slice(alone[at].length)
        if (startsElsewhere(after) || (!second && alone[at + 1] !== undefined && startsElsewhere(alone[at + 1]))) return null
      }
      // "Alex, can you explain this slide? Why is Team twelve dollars?": the question is what they want answered.
      if (first.at(-1)!.kind === 'present' && goesOnToAsk(alone[at], saidAfterName(text, () => true)[at].slice((sequence(withNext[at]) ? withNext : alone)[at].length))) return null
      return first
    }
    // "Alex, thank you. You can stop sharing now.", "Alex, great. Present the backup slides."
    const thanked = saidAfterName(text, onlyThanks)
      .map(sequence)
      .find(said => said?.length === 1 && (said[0].kind === 'stop' || said[0].kind === 'backup' || (said[0].kind === 'present' && said[0].slide !== undefined)))
    if (thanked) return thanked
    return opts.inWindow ? sequence(text) : null
  }
  const offerReply: SlideCommands['offerReply'] = (text, kind) => {
    const plain = plainOf(text)
    if (!plain || plain.includes('?')) return null
    const named = anyName.test(plain)
    // "Alex, hold on." is a pause, which waits for "carry on"; "Hold on, Alex." is no command, and asks for a moment. "Not
    // yet." to "Any questions so far?" is that there are none.
    const said = named ? plain.replace(namedFirst, '').replace(namedLast, '') : plain
    if (A_MOMENT.test(said) && !(named && commands(text))) return kind === 'questions' && NOT_YET.test(said) ? 'done' : 'wait'
    if (!offered(plain)) return null
    if (kind !== 'anything_else' && !named && has(GO_AHEAD, plain) && !has(NO_MORE.filter(p => !GO_AHEAD.includes(p)), plain)) return 'wait'
    if (has(NO_MORE, plain)) return 'done'
    // "Actually, yes." to "Anything else on that, or shall I carry on?": there is something else.
    if (kind === 'anything_else' && has(['actually'], plain) && has(['yes', 'yeah', 'yep', 'yup'], plain)) return 'wait'
    // "Alex, never mind." holds the slides, here as anywhere.
    if (has(['never mind'], plain)) return named ? null : 'done'
    if (kind === 'follow_up') return 'nothing'
    if (kind === 'invited') return 'wait'
    if (kind === 'questions' && !has(THANKED, plain)) return has(['yes', 'yeah', 'yep', 'yup'], plain) ? 'wait' : 'nothing'
    return 'done'
  }
  const again: SlideCommands['again'] = text => {
    const plain = plainOf(text).replace(/[‘’]/g, "'")
    const read = commands(text, { inWindow: true })
    if (read?.length === 1 && read[0].kind === 'resume') return ROOM_GOES_ON.test(plain) ? null : 'carry_on'
    // Any of its sentences: "Alex, your slides stopped. Can you share them again?" What comes before the name is a hello, a word such
    // as "okay", or the request itself.
    const asked = plain.split(/[.!?;]+/).some(said => {
      // Longer than anyone asks it in.
      if (said.length > 200) return false
      const after = said.replace(openedByName, '')
      return AGAIN.test(after.replace(namedLast, '').trim())
    })
    return asked ? 'again' : null
  }
  // Words that end as a mishearing of the name does, but no short ones, which are more often someone's name.
  const endings = agent.misheard.map(fold).filter(m => m.length >= 6).map(m => m.slice(-4))
  const startMisheard: SlideCommands['startMisheard'] = text => {
    if (text.length > 120) return null
    const [, word, rest] = STARTED.exec(plainOf(text)) ?? []
    if (!word || !(names.includes(word) || (word.length >= 6 && endings.some(end => word.endsWith(end))))) return null
    const read = commands(`${agent.name}, start the presentation${rest}`)
    if (read?.length !== 1 || read[0].kind !== 'start') return null
    // "Alex started the presentation. Then it stopped.": a remark. Only a slide to start from, or thanks, may come after.
    const on = /[.!;:][\s.!;:]*(\p{L}.*)$/u.exec(rest)?.[1]
    return !on || read[0].slide !== undefined || /^(?:(?:please|now|thanks|thank\s+you)[\s,.!]*)+$/.test(on) ? read : null
  }
  const carriesOn = (text: string) => has(CARRY_ON, plainOf(text))
  return {
    again,
    startMisheard,
    command(text, opts = {}) {
      const read = commands(text, opts)
      return read?.length === 1 ? read[0] : null
    },
    commands,
    windowReply(text, kind = 'carry_on') {
      const plain = text.normalize('NFD').replace(/\p{M}/gu, '').trim()
      if (!plain) return null
      if (kind === 'can_see') return seeReply(seeLine(plainOf(text)))
      // Only one or the other: "No, not yet." is a no, and "Yes, but wait." neither (it is answered as a line).
      if (no.test(plain)) return 'no'
      if (yes.test(plain)) return 'yes'
      // In more words: "Yes, you can carry on.", "No, give us a moment."
      const more = offerReply(text, 'anything_else')
      return more === 'wait' ? 'no' : more === 'done' && carriesOn(text) ? 'yes' : null
    },
    offerReply,
    offerToSomeone(text) {
      const plain = plainOf(text)
      return !anyName.test(plain) && has(TO_EACH_OTHER, plain) && !has(NO_MORE.filter(p => !TO_EACH_OTHER.includes(p)), plain)
    },
    offerCarriesOn: carriesOn,
    slideRequest(text) {
      if (text.includes('?') || /\b(?:not|never|don['’]?t|didn['’]?t|won['’]?t|can['’]?t|cannot)\b/i.test(text)) return false
      const handing = thankedFirst.test(fold(text))
      return saidAfterName(text, readOn).some(said => {
        const plain = commandWords(said).slice(0, TWO_COMMANDS_CHARS)
        return (ABOUT_SLIDES.test(plain) && !ANOTHER_DAY.test(plain) && !(handing && HANDED_OVER.test(plain))) || MOVE_ON.test(plain)
      })
    },
    stopsSlides(text) {
      const read = commands(text)
      return read?.length === 1 && read[0].kind === 'stop'
    },
    neverMindCarryOn(text) {
      const plain = commandWords(text)
      if (plain.length > TWO_COMMANDS_CHARS || !isCancelRequest(text)) return false
      for (const joint of plain.matchAll(/[,.!;\s\-–—]+(?:(?:and|then|so|but|you\s+can|please|just|let['’]?s)[,\s]+)*/gi)) {
        const said = plain.slice(joint.index + joint[0].length)
        const rest = said.replace(namedFirst, '')
        if (readWords(rest)?.kind !== 'resume' || (rest === said && /[.!]/.test(joint[0]) && /^go\s+ahead\b/i.test(rest))) continue
        // What comes straight before it, but for the name and "thanks": "never mind. Sarah, carry on." is said to someone else.
        const head = plain.slice(0, joint.index).split(/[,.!;–—]+/).map(part => part.replace(around, ' ').trim()).findLast(part => /\p{L}/u.test(part))
        if (head && isCancelRequest(`${agent.name}, ${head}`)) return true
      }
      return false
    },
    lateNo(text) {
      const plain = plainOf(text)
      // Said to it, or a question ("Alex, why can't I see the prices?"): narration has begun, so the attention rules
      // answer it, and the slides go on.
      if (!plain || plain.includes('?') || anyName.test(plain)) return false
      const line = seeLine(plain)
      return seeReply(line) === 'no' && (SEE_NO_START.test(line) || SEE_NO_LINE.test(line))
    },
  }
}

/** Lower case, without accents. */
function fold(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
}

// The rules for the assistant this process is (src/identity.ts).
const COMMANDS = makeSlideCommands(identity)

/** The command in a line said to the assistant (see makeSlideCommands), or null. */
export function slideCommand(text: string, opts: { inWindow?: boolean } = {}): SlideCommand | null {
  return COMMANDS.command(text, opts)
}

/** The commands in a line said to the assistant, one or two (see makeSlideCommands), or null. */
export function slideCommands(text: string, opts: { inWindow?: boolean } = {}): SlideCommand[] | null {
  return COMMANDS.commands(text, opts)
}

/**
 * The answer to "Can everyone see my slides?" (see SEE_NO and the rest). A line with "but", or with a question, is no
 * plain yes or no: it is answered as a line ("Yes, but can you make it bigger?", "Looks good, but the chart is blank.",
 * "Yes. Alex, what's the black bar at the top?"). Only a line that starts with a no, or says the slides are missing
 * after its "but", is a no all the same. Nor is a long line a no for a phrase in it: it is a remark.
 */
function seeReply(line: string): WindowAnswer {
  if (!line) return null
  const asks = line.includes('?')
  const remark = /\b(?:but|though|although|except)\b/.test(line)
  const short = line.split(/\s+/).length <= 12
  if (!asks && !remark && short && (SEE_NO.test(line) || SEE_NO_LINE.test(line))) return 'no'
  if (!asks && remark && SEE_NOT_SLIDES.test(line)) return 'no'
  if (!asks && !remark && SEE_YES.test(line)) return 'yes'
  if (SEE_WAIT.test(line)) return 'wait'
  if (SEE_NO_START.test(line)) return 'no'
  if (!asks && !remark && SEE_YES_START.test(line)) return 'yes'
  return null
}

/** Whether a line asks for the slides back after the share broke off (see SlideCommands.again). */
export function slidesAgain(text: string): 'again' | 'carry_on' | null {
  return COMMANDS.again(text)
}

/** A start that speech recognition miswrote (see SlideCommands.startMisheard), or null. */
export function slidesStartMisheard(text: string): SlideCommand[] | null {
  return COMMANDS.startMisheard(text)
}

/** A yes or a no to the assistant's own question in its window (see SlideCommands.windowReply), or null. */
export function windowReply(text: string, kind?: WindowKind): WindowAnswer {
  return COMMANDS.windowReply(text, kind)
}

/** What a line after an answer, or at "Any questions so far?", says when it asks nothing (see SlideCommands.offerReply). */
export function offerReply(text: string, kind: OfferKind): OfferReply {
  return COMMANDS.offerReply(text, kind)
}

/** Whether such a line may be said to someone else (see SlideCommands.offerToSomeone). */
export function offerToSomeone(text: string): boolean {
  return COMMANDS.offerToSomeone(text)
}

/** Whether such a line also says to carry on (see SlideCommands.offerCarriesOn). */
export function offerCarriesOn(text: string): boolean {
  return COMMANDS.offerCarriesOn(text)
}

/** A request about the slides that is none of the phrases (see SlideCommands.slideRequest). */
export function slideRequest(text: string): boolean {
  return COMMANDS.slideRequest(text)
}

// "Can I ask a question?", "I have a question": the question itself is still to come.
const ASKS_TO_ASK = /\b(?:(?:can|could|may|might)\s+i\s+(?:just\s+|quickly\s+)?ask\s+(?:you\s+)?(?:a|another|one\s+more|something|a\s+few)|(?:i\s+have|i['’]ve\s+got|i\s+got|i['’]d\s+like\s+to\s+ask|we\s+have|there['’]s)\s+(?:a|another|one\s+more|one)(?:\s+(?:quick|short|small|more|other))?)(?:\s+(?:quick|short|small|more|other))*(?:\s+(?:questions?|things?))?(?:\s+(?:here|for\s+you|on\s+(?:that|this)|about\s+(?:that|this)|please|too|as\s+well))*[\s.?!]*$/i
// "Of course, go ahead.", "Sure, what's your question?": an answer that asks for one.
const ASKS_FOR_ONE = /\b(?:go\s+(?:right\s+)?ahead|go\s+for\s+it|(?:ask|fire|please\s+ask)\s+away|i['’]m\s+(?:all\s+ears|listening)|what(?:['’]s|\s+is)\s+(?:your|the|on\s+your)\s+(?:question|mind)|what\s+would\s+you\s+like\s+to\s+(?:know|ask)|let['’]s\s+hear\s+it|(?:happy|glad)\s+to\s+(?:take|answer)\s+(?:it|that|them|a\s+question|questions|your\s+questions?))[\s.?!]*$/i

/** Whether a line said to the assistant, or its answer, leaves the question itself still to come. */
export const invitesQuestion = (said: string, answer: string): boolean => ASKS_TO_ASK.test(said) || ASKS_FOR_ONE.test(answer)

/** "Alex, never mind, carry on." (see SlideCommands.neverMindCarryOn). */
export function neverMindCarryOn(text: string): boolean {
  return COMMANDS.neverMindCarryOn(text)
}

/** Whether the first line after narration took over from "Can everyone see my slides?" still says no to it. */
export function lateNo(text: string): boolean {
  return COMMANDS.lateNo(text)
}

/** Whether a line only asks to stop the slides, whatever else it could be read as (see SlideCommands.stopsSlides). */
export function stopsSlides(text: string): boolean {
  return COMMANDS.stopsSlides(text)
}
