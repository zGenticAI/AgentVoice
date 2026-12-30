// How long each answer took, stage by stage, for the service's log: one [timing] line per question, so a slow answer in a
// real meeting shows where its time went. Only times, how the turn ended, what came of the question and whether Claude's
// prompt cache was used: never a word of what was said, nor who or which meeting.
import { config } from '../config.ts'
import type { Outcome } from './verdicts.ts'

/** What a stage of an answer is marked for, in the order they usually come. */
export type Stage =
  /** The answer starts: at once, unless the question waited for the consent line. */
  | 'started'
  /** Claude's first words. */
  | 'first_words'
  /** The first thing to say is ready: Claude's first whole sentence, or a fixed line. */
  | 'to_say'
  /** The first of its audio is here. */
  | 'voice'
  /** The first of its audio went out to the page. Later than voice when Alex waited for someone to finish talking. */
  | 'sound'
  /** The owner's session answered. */
  | 'session'
  /** People had talked on meanwhile, and Claude has read whether the meeting still wants the answer. */
  | 'looked'
  /** The first of the session's answer went out to the page. */
  | 'session_sound'

/** How the speaker's turn ended, as speech recognition told it. */
export interface TurnEnd {
  /** How long after the last new word it recognised (ms), if it had sent the turn's words before the end. */
  afterWordsMs?: number
  /** What ended it: 'model', 'timeout', 'manual' or 'dropped' (TurnInfo.trigger). */
  trigger?: string
}

const seconds = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(2)} s`

/** Times one answer, from the end of the turn that asked for it. */
export class AnswerTimer {
  private readonly from: number
  private readonly at = new Map<Stage, number>()
  private cache: boolean | undefined
  private parts = 0
  private lastPart = 0

  constructor(
    private readonly turnEnd: TurnEnd = {},
    private readonly now: () => number = () => performance.now(),
  ) {
    this.from = now()
  }

  /** The answer got this far just now. Only the first time counts. */
  mark(stage: Stage): void {
    if (!this.at.has(stage)) this.at.set(stage, this.now() - this.from)
  }

  /** The owner's session answered, or sent the next part of its answer, just now. */
  part(): void {
    this.mark('session')
    this.parts++
    this.lastPart = this.now() - this.from
  }

  /** Whether Claude read the start of the request from its prompt cache. */
  cached(hit: boolean): void {
    this.cache ??= hit
  }

  /** The log's line, without its [timing] tag. */
  line(outcome: Outcome): string {
    const { at } = this
    const started = at.get('started') ?? 0
    const said = at.get('to_say')
    const words = at.get('first_words')
    const voice = at.get('voice')
    const sound = at.get('sound')
    const stages: string[] = []
    if (started >= 10) stages.push(`waited for the consent line ${seconds(started)}`)
    if (said !== undefined) stages.push(`${config.models.called} ${seconds(said - started)}${words === undefined ? '' : ` (first words ${seconds(words - started)})`}`)
    if (voice !== undefined) stages.push(`voice ${seconds(voice - (said ?? started))}`)
    // Under this, it is only the time between two lines of code.
    if (sound !== undefined && voice !== undefined && sound - voice >= 10) stages.push(`waited for someone talking ${seconds(sound - voice)}`)
    const parts = [
      `${outcome}: ${sound === undefined ? 'no sound' : `first sound ${seconds(sound)} after the turn ended`}${stages.length ? ` (${stages.join(', ')})` : ''}`,
    ]
    const session = at.get('session')
    if (session !== undefined) {
      const heard = at.get('session_sound')
      const looked = at.get('looked')
      // Once the meeting has heard the first part, a look at a later one is no wait for the answer.
      const look = looked === undefined || (heard !== undefined && looked > heard) ? '' : `, whether it was still wanted took ${seconds(looked - session)}`
      parts.push(`the owner's session answered at ${seconds(session)}${look}${heard === undefined ? '' : `, heard from ${seconds(heard)}`}${this.parts > 1 ? `, the last of its ${this.parts} parts came at ${seconds(this.lastPart)}` : ''}`)
    }
    const { afterWordsMs, trigger } = this.turnEnd
    if (afterWordsMs !== undefined) parts.push(`the turn ended ${seconds(afterWordsMs)} after its last word`)
    // Said by speech recognition, so only a plain word goes into the log.
    if (trigger && trigger !== 'model' && /^[a-z_]{1,20}$/.test(trigger)) parts.push(`turn ended by ${trigger}`)
    if (this.cache !== undefined) parts.push(`prompt cache ${this.cache ? 'hit' : 'miss'}`)
    return parts.join('; ')
  }
}
