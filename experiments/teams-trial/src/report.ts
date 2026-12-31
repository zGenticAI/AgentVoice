import { median } from './signal.ts'

// What the trial found, and how it reads. The report holds no meeting link, no names and nothing anyone said: people
// are "Person 1", "Person 2". So it can be passed on.

/** How the owner says the call ended, to set beside the code Teams gave. */
export const ENDINGS = {
  refused: 'Refused at the door',
  waited: 'Nobody let it in',
  removed: 'Removed by someone',
  ended: 'The meeting was ended for everyone',
  network: 'The network was cut',
  left: 'It left when told to',
  other: 'Something else',
} as const
export type Ending = keyof typeof ENDINGS

/** What only a person in the meeting can say. */
export const QUESTIONS = {
  flagged: 'Did Teams warn that it may be a bot, or ask you to confirm before letting it in?',
  named: 'Did its name in the participant list say that it is an AI assistant?',
  heard: 'Did people hear it clearly?',
  tile: 'Did people see its camera picture, with the clock running?',
  slide: 'Did people see its slide, sharp enough to read?',
  echo: 'Did anyone hear an echo, or hear the meeting twice?',
} as const
export type Question = keyof typeof QUESTIONS
export type Answer = 'yes' | 'no'

export interface Attempt {
  /** When it asked to join (ISO). */
  started: string
  /** The call's states, each with how long after asking (ms). */
  states: { state: string; at: number }[]
  /** How long it waited at the door (ms), once it was let in or turned away. */
  waited?: number
  admitted: boolean
  end?: { code: number; subCode: number; categories: string[] }
  /** What really happened, by the owner. */
  really?: Ending
}

export interface Report {
  version: 1
  kit: string
  browser: string
  headless: boolean
  system: string
  attempts: Attempt[]
  /** The meeting's sound reached the page. */
  sound?: 'yes' | 'silent so far' | string
  /** Alex to the other test guest, and the other way (ms), one figure per try; null where it wasn't heard. */
  out: (number | null)[]
  in: (number | null)[]
  /** The tries that weren't heard: how near the best match came (0 to 1), and how loud the meeting was then (dB). */
  missed: { way: 'out' | 'in'; match: number; level: number }[]
  /** How long the others still heard it after it was told to stop (ms). */
  tail: (number | null)[]
  /** Its own chirp in what it heard itself: how well it matched (0 to 1), how loud (dB) and how much later (ms). */
  own: { match: number; level: number; after: number }[]
  /** What Teams sent of the camera and the slide. */
  camera?: { width: number; height: number; fps: number }
  screen?: { width: number; height: number; fps: number }
  share?: string
  /** Speaking marks: how many people had any, and how long after the sound each came (ms). */
  people: number
  speakers: number
  marks: number[]
  chat?: { write?: string; read?: string }
  recording?: string
  /** Everything else worth knowing, with how long after joining (s). */
  notes: { at: number; text: string }[]
  answers: Partial<Record<Question, Answer>>
}

export function emptyReport(kit = ''): Report {
  return {
    version: 1, kit, browser: '', headless: false, system: '', attempts: [], out: [], in: [], missed: [], tail: [], own: [],
    people: 0, speakers: 0, marks: [], notes: [], answers: {},
  }
}

/** What Microsoft's list of codes says an ending was: https://learn.microsoft.com, "call end" codes. */
export function meaning(end: { code: number; subCode: number }, admitted: boolean): 'removed' | 'ended' | 'network' | 'left' | 'unknown' {
  if (end.code === 0 && end.subCode === 0) return 'left'
  if (end.subCode === 5000 || end.subCode === 5300) return admitted ? 'removed' : 'unknown'
  if (end.subCode === 4097 || end.subCode === 5003) return admitted ? 'ended' : 'unknown'
  if ([3100, 3101, 4502, 301005].includes(end.subCode) || (end.code === 496 && end.subCode === 7)) return 'network'
  return 'unknown'
}

const ms = (values: (number | null)[]) => {
  const got = values.filter(v => v !== null).sort((a, b) => a - b)
  if (!values.length) return 'not measured'
  if (!got.length) return `not heard (${values.length} tries)`
  return `${Math.round(median(got)!)} ms (${Math.round(got[0])} to ${Math.round(got[got.length - 1])}, heard ${got.length} of ${values.length})`
}
const size = (v?: { width: number; height: number; fps: number }) =>
  v ? `${v.width}x${v.height}, ${Math.round(v.fps)} pictures a second` : 'not measured'

/** Its own sound counts as an echo from this loudness on (dB): fainter is a trace from someone's speakers. */
const ECHO = -50

/** What would stop the project, each "good", "stop" or "not known yet", with the reason. */
export function verdicts(r: Report, found: number): { what: string; result: 'good' | 'stop' | 'not known yet'; why: string }[] {
  const admitted = r.attempts.filter(a => a.admitted).length
  const traces = r.own.filter(o => o.match >= found)
  const echoes = traces.filter(o => o.level >= ECHO)
  const hears = r.in.some(v => v !== null)
  const outs = r.out.filter(v => v !== null)
  const delay = outs.length * 2 >= r.out.length ? median(outs) : null
  const codes = (really: Ending) => r.attempts.filter(a => a.end && a.admitted && a.really === really).map(a => a.end!)
  const pairs = (really: Ending) => [...new Set(codes(really).map(end => `${end.code}/${end.subCode}`))]
  const removed = pairs('removed')
  const ended = pairs('ended')
  const mixed = removed.some(pair => ended.includes(pair))
    || codes('removed').some(end => meaning(end, true) === 'ended') || codes('ended').some(end => meaning(end, true) === 'removed')
  return [
    {
      what: 'It is let in, openly named as an AI',
      result: admitted ? (r.answers.named === 'no' ? 'not known yet' : 'good') : r.attempts.some(a => a.really === 'refused') ? 'stop' : 'not known yet',
      why: `let in ${admitted} of ${r.attempts.length} times`
        + (r.answers.flagged === 'yes' ? '; Teams warned that it may be a bot' : '')
        + (r.answers.named === 'no' ? "; people didn't see that it is an AI" : ''),
    },
    {
      what: "The meeting's sound reaches it",
      result: r.sound === 'yes' ? 'good' : r.sound && r.sound !== 'silent so far' ? 'stop' : 'not known yet',
      why: r.sound ?? 'not joined yet',
    },
    {
      what: "It doesn't hear itself",
      result: echoes.length && echoes.length * 2 >= r.own.length ? 'stop' : r.own.length && !traces.length && hears && outs.length ? 'good' : 'not known yet',
      why: !r.own.length ? 'not measured'
        : traces.length ? `it heard itself in ${traces.length} of ${r.own.length} tries: ${traces.map(o => `${o.level} dB after ${o.after} ms`).join(', ')}${echoes.length * 2 >= r.own.length ? '' : ' (faint, or only now and then: perhaps from someone\'s speakers)'}`
          : hears ? `in none of ${r.own.length} tries` : 'it heard no test sound at all, so this proves nothing',
    },
    {
      what: 'People hear it soon enough (400 ms at most one way)',
      result: delay === null ? 'not known yet' : delay <= 400 ? 'good' : 'stop',
      why: ms(r.out),
    },
    {
      what: '"Removed" and "meeting ended" can be told apart',
      result: mixed ? 'stop' : removed.length && ended.length ? 'good' : 'not known yet',
      why: `removed: ${removed.join(', ') || 'not tried'}; ended for everyone: ${ended.join(', ') || 'not tried'}`,
    },
  ]
}

/** The report as text, to read or to paste. */
export function summary(r: Report, found: number): string {
  const lines = ['# Teams trial', '', '| Question | Result | Why |', '| --- | --- | --- |']
  for (const v of verdicts(r, found)) lines.push(`| ${v.what} | **${v.result}** | ${v.why} |`)
  lines.push('', '## Measured', '')
  lines.push(`- Browser: ${r.browser || 'not known'}${r.headless ? ', without a window' : ''}; ${r.system || 'system not known'}; Microsoft's kit ${r.kit}`)
  lines.push(`- From it to the others: ${ms(r.out)}`, `- From the others to it: ${ms(r.in)}`, `- Still heard after it stopped: ${ms(r.tail)}`)
  if (r.missed.length) lines.push(`- Test sounds not recognised: ${r.missed.map(m => `${m.way === 'out' ? 'from it' : 'to it'}, best match ${m.match.toFixed(2)} of the ${found} needed, meeting at ${m.level} dB`).join('; ')}`)
  lines.push(`- Camera as sent: ${size(r.camera)}`, `- Slide as sent: ${size(r.screen)}${r.share ? ` (${r.share})` : ''}`)
  lines.push(`- Speaking marks: ${r.speakers} of ${r.people} people had one; how long after the sound: ${ms(r.marks)}`)
  lines.push(`- Meeting chat: writing: ${r.chat?.write ?? 'not tried'}; reading: ${r.chat?.read ?? 'not tried'}`)
  lines.push(`- Teams recording or transcription: ${r.recording ?? 'none seen'}`)
  lines.push('', '## Each time it joined', '')
  r.attempts.forEach((a, i) => {
    const states = a.states.map(s => `${s.state} ${(s.at / 1000).toFixed(1)} s`).join(', ')
    const end = a.end ? `Teams gave ${a.end.code}/${a.end.subCode}${a.end.categories.length ? ` (${a.end.categories.join(', ')})` : ''}, ${({ removed: 'which its list calls removed', ended: 'which its list calls ended for everyone', network: 'which its list calls a lost connection', left: 'which its list calls leaving by itself', unknown: "a code this trial doesn't know" })[meaning(a.end, a.admitted)]}` : 'no end yet'
    lines.push(`${i + 1}. ${a.admitted ? 'Let in' : 'Not let in'}. ${states}. ${end}. Really: ${a.really ? ENDINGS[a.really].toLowerCase() : 'not said'}.`)
  })
  if (!r.attempts.length) lines.push('It has not joined yet.')
  lines.push('', '## What people saw and heard', '')
  for (const [key, text] of Object.entries(QUESTIONS)) lines.push(`- ${text} ${r.answers[key as Question] ?? 'not answered'}`)
  if (r.notes.length) lines.push('', '## Notes', '', ...r.notes.map(n => `- ${n.at.toFixed(1)} s: ${n.text}`))
  return lines.join('\n') + '\n'
}
