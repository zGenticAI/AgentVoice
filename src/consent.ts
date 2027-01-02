// The consent wording: what the assistant says and posts word for word. It tells the meeting the assistant is an
// AI, that it is transcribing, that it can agree to nothing, and how to make it leave, and that never changes.
// Only the names in it are settings: the assistant's and its owner's (src/identity.ts), filled in once, at start-up.
// The company is never in it. Whoever runs the assistant is responsible for the wording being right where they and
// the people they meet are: review it against the recording and consent rules that apply there before use.
import { type ShareViews, config } from './config.ts'
import { type Names, defaultBotName, identity } from './identity.ts'
import type { Source } from './brain/details.ts'
import { type LanguagePack, PACK } from './languages.ts'

/** Said where it may offer views, once someone has asked it not to. In English only, as the views are. */
export const NO_VIEWS_LINE = "Sure. I'll speak only when asked."

/** Everything the assistant says word for word, for one assistant and owner. */
export interface ConsentLines {
  /** Said on joining, always in full. */
  join: string
  /** The goodbye after a request to leave. */
  leave: string
  /** Said, in turn, while a question goes to the owner's session. */
  checking: readonly string[]
  /** Said, in turn, every ten seconds or so, while the owner's session is slow to answer. */
  progress: readonly string[]
  /** Said when the owner's session can't be reached. */
  offline: string
  /** Said when it has given no answer in time: one that still comes goes to the chat. */
  notYet: string
  /** Said when Claude declines to answer. */
  refusal: string
  /** Said, in turn, once a question, when Claude is slow to start its answer. */
  slow: readonly string[]
  /** Said when an answer failed (Claude or ElevenLabs), before or partway through it. */
  failed: string
  /** Said when the meeting lets it answer aloud again (src/brain/mode.ts). */
  back: string
  /** Posted in the chat, not said: it stays quiet, or answers there, from now on, and how to undo that. */
  quiet: string
  inChat: string
  /** Said when all of an answer went to the chat. */
  posted: string
  /** Said back to a hello, and to a goodbye (src/brain/courtesy.ts): short, and with nobody's name in them. */
  hello: string
  goodbye: string
  /** Said once someone has asked for no jokes (src/brain/humour.ts). */
  noJokes: string
  /** Said once someone has asked it to speak only when asked, where it may offer views (src/brain/views.ts): in English only. */
  noViews?: string
  /** Under an answer's details in the chat: where it came from (src/brain/details.ts). */
  sources: Record<Source, string>
}

/** What the joining line says of the views it may offer unasked (SHARE_VIEWS). */
const VIEWS_JOIN: Record<ShareViews, string> = { off: '', hand: ', and raise my hand when I have a view to offer', aloud: ', and now and then offer a view of my own' }

/**
 * The fixed lines for this assistant and owner. They name the owner, never with a pronoun, so none needs setting. views: SHARE_VIEWS,
 * which the joining line then tells the meeting.
 */
export function consentLines(id: Pick<Names, 'name' | 'owner'>, views: ShareViews = 'off'): ConsentLines {
  const { name, owner } = id
  return {
    // Said when the assistant joins, and always in full, since it tells the meeting how to make it leave: talking
    // over it or "<name>, never mind" doesn't stop it. A leave request, its removal or the end of the session do
    // (src/pipeline/session.ts). The phrase it teaches is checked at start-up to be a leave request (src/name-check.ts).
    join:
      `Hi everyone, I'm ${name}, ${owner}'s AI assistant. I'm transcribing this meeting so I can answer questions ` +
      `when you say my name${VIEWS_JOIN[views]}. I can't agree to anything for ${owner}. ` +
      `If you'd like me to leave, say "${name}, please leave", or remove me from the meeting.`,
    leave: "Of course. I'm leaving now, and I'll delete my transcript of this meeting.",
    // Said while a question goes to the owner's session: the question is sent first, so the session is already on it
    // as the assistant says this. They are taken in turn, so several hand-offs in one meeting don't all sound the
    // same.
    checking: [`Let me check that with ${owner}'s notes.`, `One moment, I'll check ${owner}'s notes.`, `Let me look that up in ${owner}'s notes.`],
    // Said while the owner's session takes a while to answer, so the meeting knows the assistant is still on it.
    progress: ['Still checking. One moment.', "I'm still looking into it.", "I haven't got it yet, I'm still looking."],
    offline: `I can't reach ${owner}'s notes right now, so I'll pass that question on to ${owner}.`,
    notYet: "I don't have that answer yet. I'll post it in the chat if it comes.",
    refusal: `Sorry, I can't help with that one. I'll leave it for ${owner}.`,
    slow: ['One moment.', 'Let me think.', 'Give me a second.'],
    failed: 'Sorry, something went wrong there. You can ask me again.',
    back: "Sure. I'll answer aloud again.",
    quiet: `I'll stay quiet. To have me answer again, say "${name}, you can talk again".`,
    inChat: `I'll answer in this chat from now on. To have me answer aloud again, say "${name}, you can talk again".`,
    posted: "I've put that in the chat.",
    hello: 'Hi there.',
    goodbye: 'Bye, take care.',
    noJokes: 'Sure, no more jokes.',
    ...(views === 'off' ? {} : { noViews: NO_VIEWS_LINE }),
    sources: {
      brief: `From ${owner}'s brief for this meeting.`,
      session: `From ${owner}'s notes.`,
      slides: `From ${owner}'s slides.`,
      meeting: 'From what was said in this meeting.',
      general: `General knowledge, not from ${owner}'s notes.`,
    },
  }
}

/**
 * What the assistant posts in the chat as it raises its hand (RAISE_HAND, in English only): the subject, in the question's own
 * words, or none (topicOf, src/brain/hand.ts), and how to hear it.
 */
export function handPost(topic: string, name = identity.name): string {
  return `✋ I have ${topic ? `something on ${topic}` : 'an answer to that question'}. Say "Go ahead, ${name}" to hear it.`
}

/**
 * The notice posted in the meeting chat when the assistant joins. With slides: the variant for a meeting it has slides
 * to present in, which says so and how to pause them. With names: it says the transcript has who spoke. With chat:
 * it says the assistant reads this chat, and that a leave request may be typed. With hand (English only): it says the assistant
 * may look for an answer that nobody asked it for, and raise its hand. With actionItems: that
 * the summary's action items may go into the owner's task list. With views (English only): that the owner's session follows
 * the talk, and may have it offer a view, and how to stop that. It is set when the bot is created, so it
 * never changes later.
 */
export function joinChatMessage(
  id: Pick<Names, 'name' | 'owner'> = identity,
  retentionDays = config.retentionDays,
  opts: { slides?: boolean; names?: boolean; chat?: boolean; hand?: boolean; actionItems?: boolean; views?: ShareViews } = {},
  pack: LanguagePack | null = PACK,
): string {
  // In a meeting that isn't in English: in its language first, then in English, for whoever doesn't read it.
  if (pack) return `${pack.notice(id, retentionDays, opts)}\n\n${joinChatMessage(id, retentionDays, opts, null)}`
  const { name, owner } = id
  const names = opts.names ? ', noting who said what by the names shown here,' : ''
  const transcribe = `I transcribe this meeting${names}${opts.chat ? `${names ? '' : ','} and read this chat,` : ''}`
  const say = opts.chat ? 'say or type' : 'say'
  const hand = opts.hand ? ' If nobody answers a question, I may check whether I have the answer, and raise my hand on my camera and in this chat.' : ''
  const items = opts.actionItems ? ` Its action items may go into ${owner}'s task list.` : ''
  const offers = opts.views === 'aloud' ? 'offer a view of my own' : 'raise my hand to offer a view'
  const views =
    !opts.views || opts.views === 'off' ? '' : ` ${owner}'s AI coding session follows the talk too, and may have me ${offers}: to stop that, ${say} "${name}, only speak when asked".`
  if (opts.slides) {
    return (
      `${defaultBotName(name, owner)} has joined. ${transcribe} to answer questions when asked by name, ` +
      `and I'll present slides ${owner} prepared when asked.${hand}${views} Afterwards I send ${owner} a summary to keep.${items} I keep no ` +
      `recording of the meeting, and I delete my own transcripts and summaries after ${retentionDays} days. To pause my ` +
      `slides, say "${name}, pause". To stop me, ${say} "${name}, please leave" or remove me.`
    )
  }
  return (
    `${defaultBotName(name, owner)} has joined. ${transcribe} to answer questions when asked by name, ` +
    `and afterwards I send ${owner} a summary to keep.${items}${hand}${views} I keep no recording of the meeting, and I delete my own ` +
    `transcripts and summaries after ${retentionDays} days. To keep me quiet, say "${name}, stay quiet". To stop me, ${say} "${name}, please leave" or remove me.`
    // A link to your own privacy notice could follow here (the README's "Responsible use" says what it should cover).
  )
}

/** The meeting platforms, by the ids src/recall.ts gives them. */
export type HintPlatform = 'zoom' | 'google_meet' | 'microsoft_teams'

/**
 * What the assistant says word for word in a meeting it has slides to present in (docs/presenting.md). Only the names
 * in them are settings. None names a slide: "Back to <title>." and "Here's slide N." are said live, never kept, since
 * they would put the deck's content on disk with the kept lines.
 */
export interface SlidesLines {
  /**
   * The consent line in a meeting with slides, said in full, as the other one is, with how a presentation starts.
   */
  join: string
  /** Said as the share is asked for: loading can take a few seconds. */
  sharing: string
  /** Asked once, after the first slide is up: nothing tells the service that the platform shows the share. */
  canSee: string
  /** Asked once the room is quiet after someone talked over the narration. */
  shallCarryOn: string
  /** After an answer, once the room has been quiet for a while: the person who asked may want to know more. */
  anythingElse: string
  /** Asked between two slides, in turn, where the script says so (questionPlaces in src/slides/script.ts). */
  questions: readonly string[]
  carryOn: string
  /** "<name>, stop presenting". */
  stopped: string
  /**
   * In questions after the last slide, two minutes with nothing said to the assistant by name: said once the room is
   * quiet, then the share stops. It says how to bring the slides back.
   */
  idleStop: string
  /** The share was refused (Recall's answer). */
  shareFailed: string
  /** Recall took the share, but the page never linked up, or never showed the first slide. */
  notLoading: string
  /** The page stopped acknowledging slides. */
  stuck: string
  /** Something else went wrong with the share: a contested link, or a fault of its own. */
  problem: string
  /** Someone else shares their screen now, which ended its share. */
  taken: string
  /** The share ended by itself, or someone ended it: it can start again. */
  ended: string
  /** The share was asked for too often. */
  rateLimited: string
  /** Speech recognition was lost: it never talks on when it can't hear "please leave". */
  deaf: string
  /** ElevenLabs failed twice: played from the kept audio, which needs no ElevenLabs. */
  voice: string
  /** The owner's stop or end: nobody in the room asked, so it answers no one. */
  stoppedForOwner: string
  /** A room "carry on" while the owner has paused the deck. */
  waitForOwner: string
  /** The owner's wrap_up. */
  wrapUp: string
  /** The owner's action to present the backup slides: the meeting did not hear it asked for. */
  backup: string
  /** Asked for the backup slides, in a deck that has none. */
  noBackup: string
  /** "Next slide" on the last slide, or the last backup slide, and "go back" on the first one: there is none that way. */
  lastSlide: string
  lastBackup: string
  firstSlide: string
  /** Said after a "no" to canSee: which host setting lets the assistant share, per platform. */
  hints: Record<HintPlatform, string>
}

/** The fixed lines of a meeting with slides, for this assistant and owner (slidesLines). */
export function slidesLines(id: Pick<Names, 'name' | 'owner'>, views: ShareViews = 'off'): SlidesLines {
  const { name, owner } = id
  const again = `then say "${name}, start the presentation" again.`
  return {
    join:
      `Hi everyone, I'm ${name}, ${owner}'s AI assistant. I'm transcribing this meeting so I can answer questions ` +
      `when you say my name${VIEWS_JOIN[views]}. I also have slides to present for ${owner}: say "${name}, start the presentation" when ` +
      `you're ready. I can't agree to anything for ${owner}. ` +
      `If you'd like me to leave, say "${name}, please leave", or remove me from the meeting.`,
    sharing: "I'm sharing my slides now. They can take a few seconds to appear.",
    canSee: 'Can everyone see my slides?',
    shallCarryOn: 'Shall I carry on?',
    anythingElse: 'Anything else on that, or shall I carry on?',
    questions: ['Any questions so far?', 'Any questions before I go on?', 'Does anyone have a question at this point?'],
    carryOn: "I'll carry on.",
    stopped: "Sure, I'll stop sharing my slides.",
    idleStop: `I'll stop sharing my slides for now. Say "${name}, start the presentation" to bring them back.`,
    stoppedForOwner: "I'll stop sharing my slides now.",
    shareFailed: "I couldn't share my slides.",
    notLoading: "My slides didn't load, so I've stopped sharing them.",
    stuck: "My slides seem stuck, so I've stopped sharing them.",
    problem: "My slides had a problem, so I've stopped sharing them.",
    taken: `Someone else is sharing now, so I've stopped my slides. Say "${name}, start the presentation" when you want them back.`,
    ended: `My slides have stopped sharing. Say "${name}, try again" to bring them back.`,
    rateLimited: "I'll leave the slides off for now.",
    deaf: "I can't hear the meeting right now, so I'll pause my slides.",
    voice: "I'm having trouble with my voice; one moment.",
    waitForOwner: `I'll wait for ${owner} on that.`,
    wrapUp: 'Let me jump to the last slide.',
    backup: "I'll go through the backup slides now.",
    noBackup: "I don't have any backup slides.",
    lastSlide: "That's the last slide.",
    lastBackup: "That's the last backup slide.",
    firstSlide: "That's the first slide.",
    // Zoom's co-host is left out until a test shows a guest bot can be made one.
    hints: {
      zoom: `It looks like I can't share my screen here. The host can allow screen sharing for all participants; ${again}`,
      google_meet: `It looks like I can't share my screen here. The host can turn on screen sharing for everyone in Host controls, or make me a co-host; ${again}`,
      microsoft_teams: `It looks like I can't share my screen here. The organizer can make me a presenter from the participant list; ${again}`,
    },
  }
}

/** Every line of a meeting with slides, the consent line included, for the line cache. */
export function slidesFixedLines(lines: SlidesLines): readonly string[] {
  const { hints, ...said } = lines
  return [...Object.values(said).flat(), ...Object.values(hints)]
}

/**
 * Every line the assistant says word for word. Their audio is made once per voice and kept on disk
 * (src/pipeline/line-cache.ts), so they play at once. Nothing else it says is ever kept that way. A new name
 * makes new lines, so their audio is made again at the next start, and the old files are removed.
 */
export function fixedLines(lines: ConsentLines): readonly string[] {
  return [lines.join, lines.leave, ...lines.checking, ...lines.progress, lines.offline, lines.notYet, lines.refusal, ...lines.slow, lines.failed, lines.back, lines.posted, lines.hello, lines.goodbye, lines.noJokes, ...(lines.noViews ? [lines.noViews] : [])]
}

// The lines for the assistant this process is, in the language of its meetings (MEETING_LANGUAGE, src/languages.ts).
const LINES: ConsentLines = PACK ? PACK.lines(identity) : consentLines(identity, config.shareViews)

export const JOIN_LINE = LINES.join
export const LEAVE_LINE = LINES.leave
export const CHECKING_LINES: readonly string[] = LINES.checking
export const CHECKING_LINE = CHECKING_LINES[0]
export const PROGRESS_LINES: readonly string[] = LINES.progress
export const PROGRESS_LINE = PROGRESS_LINES[0]
export const SESSION_OFFLINE_LINE = LINES.offline
export const NOT_YET_LINE = LINES.notYet
export const REFUSAL_LINE = LINES.refusal
export const SLOW_LINES: readonly string[] = LINES.slow
export const SLOW_LINE = SLOW_LINES[0]
export const FAILED_LINE = LINES.failed
export const BACK_LINE = LINES.back
export const QUIET_POST = LINES.quiet
export const IN_CHAT_POST = LINES.inChat
export const POSTED_LINE = LINES.posted
export const HELLO_LINE = LINES.hello
export const GOODBYE_LINE = LINES.goodbye
export const NO_JOKES_LINE = LINES.noJokes
export const SOURCE_LINES = LINES.sources
// A meeting whose brief says "Views: off" is not told of any (joinLine).
const NO_VIEWS_JOINS = PACK || config.shareViews === 'off' ? null : [consentLines(identity).join, slidesLines(identity).join]
export const FIXED_LINES: readonly string[] = [...fixedLines(LINES), ...(NO_VIEWS_JOINS ? [NO_VIEWS_JOINS[0]] : [])]

// The lines of a meeting with slides, for the assistant this process is.
export const SLIDES_LINES = slidesLines(identity, PACK ? 'off' : config.shareViews)
export const SLIDES_FIXED_LINES: readonly string[] = [...slidesFixedLines(SLIDES_LINES), ...(NO_VIEWS_JOINS ? [NO_VIEWS_JOINS[1]] : [])]

/** The line one meeting is told on joining: with slides or without, and with the views it may be offered. */
export function joinLine(slides: boolean, views: ShareViews): string {
  if (PACK) return slides ? SLIDES_LINES.join : LINES.join
  return slides ? slidesLines(identity, views).join : consentLines(identity, views).join
}

/**
 * The lines the line cache keeps: the fixed lines, and the slides lines too once presenting is on for any platform
 * (SLIDES_PLATFORMS), or a Teams bot of its own is. With it off, no meeting can have slides, so nothing more is made or kept.
 */
export function cachedLines(slidesPlatforms: readonly string[] = config.slidesPlatforms): readonly string[] {
  return slidesPlatforms.length ? [...FIXED_LINES, ...SLIDES_FIXED_LINES] : FIXED_LINES
}
