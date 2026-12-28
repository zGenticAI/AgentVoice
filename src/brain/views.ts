// The words that go with a view the assistant offers unasked (SHARE_VIEWS; when it does is src/pipeline/listen.ts): asking it
// for none ("Alex, only speak when we ask"), asking for them again, and asking to hear the one its hand is up for ("What's
// your view, Alex?"). In English only. Closed lists, as in mode.ts: a line they don't know is read as ever.
import { type AgentName, fold, identity } from '../identity.ts'
import { offInBrief, saidToIt } from './humour.ts'

/** Whether what the owner wrote for the meeting turns its views off: a line such as "Views: off", "Opinions: none" or "No opinions". */
export const viewsOffByBrief = (...texts: readonly string[]): boolean => offInBrief('views|opinions', '(?:(?:give|share|offer) )?no (?:views|opinions)', texts)

const END = '(?: (?:please|now|today|here|ok|okay|thanks|thank you|for now|from now on|(?:in|during|for|on) (?:this|the|the rest of (?:this|the)) (?:meeting|call)|any ?more|at all|with us|unless we ask|unless asked))*$'
const VIEWS = '(?:views?|opinions?|thoughts?|comments?|ideas?|suggestions?|input|two cents|remarks?)'
const SPEAK = '(?:speak(?: up)?|talk|answer|reply|respond|say (?:something|anything)|(?:chime|jump|butt|cut|weigh|step) in|interrupt(?: us)?|comment|contribute|volunteer(?: anything)?|(?:give|share|offer)(?: us)? (?:your |any )?' + VIEWS + '|raise your hand)'
// "No" and "just" stay where they are the request: "no more opinions", "just answer when asked".
const POLITE = new RegExp(`^(?:(?:please|ok|okay|hey|no(?! (?:more|further|unsolicited|unasked|views|opinions|thoughts|comments|suggestions|interruptions)\\b)|alright|right|well|so|and|but|now|sorry|thanks|thank you|can you|could you|would you|will you|just(?! ${SPEAK})|lets|from now on|for now|id like you to|we need you to|i need you to|i want you to|we want you to) )*`)
const ASKED =
  '(?:(?:you are|youre|you get|being) )?(?:asked|called(?: on| upon)?|spoken to|addressed|needed|invited)' +
  '|(?:we|i|you|someone|somebody|anyone|anybody|people|one of us) (?:asks?|calls?(?: on)?|needs?|wants?|speaks? to|talks? to|address(?:es)?|says?)'
const ASKS = `(?:${ASKED})(?: (?:for )?(?:you|your ${VIEWS}|your name|it))?(?: (?:to|directly|by name|a question|something|for it|first))*`
const OFF = new RegExp(
  '^(?:' +
    [
      `(?:only|just) ${SPEAK} (?:when|if|once|after) ${ASKS}`, `${SPEAK} only (?:when|if|once|after) ${ASKS}`,
      `(?:dont|do not) ${SPEAK} (?:unless|until|till) ${ASKS}`, `(?:(?:stay|keep|be|remain) (?:quiet|silent)) (?:unless|until|till) ${ASKS}`,
      `keep (?:your|any|all your) ${VIEWS} to yourself`, `no (?:more |further |unsolicited |unasked )?(?:views|opinions|thoughts|comments|suggestions|interruptions)`,
      `(?:stop|quit) (?:sharing|giving|offering|volunteering|with)(?: us)? (?:your |any |any more |the )?(?:unsolicited )?${VIEWS}`, `(?:dont|do not) (?:share|give|offer|volunteer)(?: us)? (?:your |any |any more |more )?(?:unsolicited )?${VIEWS}`,
      '(?:stop|quit) (?:raising|putting up) your hand', '(?:dont|do not) (?:raise your hand|put your hand up)(?: again)?', 'stop (?:chiming|jumping|butting|cutting|weighing) in', 'stop (?:speaking up|interrupting(?: us)?|commenting|volunteering)',
      `well ask (?:you )?(?:for (?:your )?${VIEWS} )?(?:when|if) we (?:need|want) (?:you|it|them|one|your ${VIEWS})`,
    ].join('|') +
    ')' + END,
)
const MAY = '(?:you (?:can|may)|feel free to|its (?:ok|okay|fine) to|go ahead and|please)'
const ON = new RegExp(
  `^(?:${MAY} )?(?:(?:share|give|offer)(?: us)? your ${VIEWS}|speak up|(?:chime|jump|weigh) in|raise your hand|contribute)(?: (?:again|too|as well|any ?time|(?:when|whenever|if) you (?:have|see|think of|want to say) (?:something|anything|one)))*${END}`,
)
const HEAR = new RegExp(`^(?:(?:whats|what is|what are|(?:lets )?(?:hear|have)|give us|tell us|share|we(?:d| would) (?:like|love) to hear|id (?:like|love) to hear) your (?:view|opinion|thought|take|point|idea|suggestion|comment)s?|what do you think|what are you thinking|what (?:did|do) you want to say|whats on your mind|what is on your mind)(?: (?:then|about (?:this|that|it)|on (?:this|that|it)))?${END}`)

export interface ViewWords {
  /** "Alex, only speak when we ask" ('off') or "Alex, you can speak up again" ('on'), said to it by name and as all of the line. Else null. */
  request(line: string): 'off' | 'on' | null
  /** "What's your view, Alex?": an invitation, when its hand is up for a view. */
  invites(line: string): boolean
}

/** The rules for these names. Pure, as makeJokesRequest is. */
export function makeViewWords(agent: AgentName): ViewWords {
  const names = new Set([agent.name, ...agent.variants].map(fold))
  const said = (line: string) => (line.length > 200 ? null : saidToIt(names, line, '', words => words.replace(POLITE, '').trimEnd()))
  return {
    request: line => {
      const words = said(line)
      return !words ? null : OFF.test(words) ? 'off' : ON.test(words) ? 'on' : null
    },
    invites: line => HEAR.test(said(line) ?? ''),
  }
}
const RULES = makeViewWords(identity)
export const viewsRequest = RULES.request
export const invitesView = RULES.invites
