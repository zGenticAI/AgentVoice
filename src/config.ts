import path from 'node:path'
import { isPrivateNetwork, isThisComputer } from './addresses.ts'
import { INSTALL_MODE, OWNER_DIR, PACKAGE_DIR, ROOT, pathSetting } from './env.ts'
import { WORDS } from './commands.ts'
import { type Names, identity } from './identity.ts'
import { LANGUAGE, type LanguageCode } from './languages.ts'
import { modelSettings } from './models/providers.ts'

export { INSTALL_MODE, OWNER_DIR, PACKAGE_DIR, ROOT, pathSetting }

function optional(name: string, fallback = ''): string {
  return process.env[name]?.trim() || fallback
}

// Read lazily, when first used, so the tests and npm run check load the modules without every key set.
export function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is not set. Add it to ${path.join(OWNER_DIR, '.env')}`)
  // Never quoted. Sent as a header, it would fail with an error that quotes all of it.
  if (name.endsWith('_API_KEY') && keyBroken(value)) throw new Error(`${name} has a space, a line break or another character no key has in it. Fix it in ${path.join(OWNER_DIR, '.env')}`)
  return value
}

/** Whether a key, spaces around it aside, holds what no key does: white space, or a character that isn't plain ASCII. */
export const keyBroken = (value: string): boolean => /[^\x21-\x7e]/.test(value.trim())

// Deepgram takes up to 100 keyterms and 500 tokens of them in all, and refuses the whole stream
// ("Keyterm limit exceeded") beyond that, which would leave the assistant deaf in every meeting.
// https://developers.deepgram.com/docs/flux/configure
export const MAX_KEYTERMS = 100
export const MAX_KEYTERM_TOKENS = 500
// A rough count, on the safe side: about 1.3 tokens a word, and at least 2 for any term.
const tokensIn = (term: string) => Math.max(2, Math.ceil(term.split(/\s+/).length * 1.3))

/**
 * Words Deepgram should listen out for: the assistant's name (always first), the owner's name and the company if
 * there is one, plus any extra ones, comma-separated. Terms past the limits are left out, with a warning. The name's
 * variants and mishearings are not added: they are what Deepgram writes when it gets the name wrong.
 */
export function keyterms(
  extra: string,
  warn: (message: string) => void = console.warn,
  id: Pick<Names, 'name' | 'owner' | 'company'> = identity,
): string[] {
  const seen = new Set<string>()
  const terms = [id.name, id.owner, id.company, ...extra.split(',').map(t => t.trim())].filter(
    t => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()),
  )
  const kept: string[] = []
  let tokens = 0
  for (const term of terms) {
    if (kept.length >= MAX_KEYTERMS || tokens + tokensIn(term) > MAX_KEYTERM_TOKENS) break
    kept.push(term)
    tokens += tokensIn(term)
  }
  const dropped = terms.slice(kept.length)
  if (dropped.length) {
    warn(`[stt] DEEPGRAM_KEYTERMS is over Deepgram's limit (${MAX_KEYTERMS} terms, about ${MAX_KEYTERM_TOKENS} tokens). Left out: ${dropped.join(', ')}`)
  }
  return kept
}

/**
 * The owner's Telegram chats they may send the assistant into a meeting from (with slides too), comma-separated. Only private
 * chats: a Telegram user's chat ID is a positive number, a group's negative, and anyone in a
 * group could ask. Anything else is left out, with a warning. None means the session only.
 */
export function telegramChats(raw: string, warn: (message: string) => void = console.warn): string[] {
  const chats: string[] = []
  for (const id of raw.split(',').map(t => t.trim()).filter(Boolean)) {
    if (/^[1-9]\d{0,19}$/.test(id)) chats.includes(id) || chats.push(id)
    else warn(`[join] ZOOM_JOIN_TELEGRAM_CHATS: "${id}" is not a private chat's ID, so it is left out`)
  }
  return chats
}

/**
 * A cap from .env: a positive number (a whole one when `whole`), at most `max`. Anything else gets the
 * default, with a warning, so a typo never turns a cap off.
 */
export function cap(
  name: string,
  raw: string,
  fallback: number,
  opts: { max?: number; whole?: boolean } = {},
  warn: (message: string) => void = console.warn,
): number {
  if (!raw.trim()) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0 || (opts.whole && !Number.isInteger(value))) {
    warn(`[config] ${name}=${raw} is not a positive ${opts.whole ? 'whole number' : 'number'}, so the default ${fallback} is used`)
    return fallback
  }
  if (opts.max !== undefined && value > opts.max) {
    warn(`[config] ${name}=${raw} is more than ${opts.max}, so ${opts.max} is used`)
    return opts.max
  }
  return value
}

/** A wait from .env, in seconds, where 0 means none: from 0 to `max`. Anything else gets the default, with a warning. */
export function waitSeconds(name: string, raw: string, fallback: number, max: number, warn: (message: string) => void = console.warn): number {
  if (!raw.trim()) return fallback
  const value = Number(raw)
  if (Number.isFinite(value) && value >= 0 && value <= max) return value
  warn(`[config] ${name}=${raw} is not a number of seconds from 0 to ${max}, so the default ${fallback} is used`)
  return fallback
}

/**
 * SPEAKER_PROBE: whether this service may measure who is speaking, for meetings joined with --speaker-probe
 * (docs/speaker-probe.md). Only 1 or true turns it on; anything else is off, with a warning, so a typo never turns it on.
 */
export function speakerProbeSetting(raw: string, warn: (message: string) => void = console.warn): boolean {
  return onSetting('SPEAKER_PROBE', 'the speaker probe is off', raw, warn)
}

/** Presenting is in English only: its lines and the commands for it are. So nowhere, with a warning, in any other language. */
export function slidesInLanguage(platforms: SlidesPlatform[], language: LanguageCode, warn: (message: string) => void = console.warn): SlidesPlatform[] {
  if (language === 'en' || !platforms.length) return platforms
  warn(`[config] MEETING_LANGUAGE is ${language}, and slides are presented in English only, so SLIDES_PLATFORMS is ignored`)
  return []
}

/**
 * CHAT_QUESTIONS: whether the assistant reads the meeting chat and answers there what is typed to it (src/chat.ts). Off
 * unless set, as SPEAKER_PROBE is.
 */
export function chatQuestionsSetting(raw: string, warn: (message: string) => void = console.warn): boolean {
  return onSetting('CHAT_QUESTIONS', 'questions in the meeting chat are not answered', raw, warn)
}

/**
 * CHAT_DETAILS: whether an answer said aloud may put its figures, links and source in the meeting chat (src/brain/details.ts).
 * On unless it is 0 or false; anything else leaves it on, with a warning.
 */
export function chatDetailsSetting(raw: string, warn: (message: string) => void = console.warn): boolean {
  const value = raw.trim().toLowerCase()
  if (value === '0' || value === 'false') return false
  if (value && value !== '1' && value !== 'true') warn(`[config] CHAT_DETAILS=${raw.trim()} is not 0 or false, so the details of an answer still go to the chat`)
  return true
}

/** RAISE_HAND: whether the assistant raises its hand for a question nobody answers (src/pipeline/hand.ts). Off unless it is 1 or true. */
export function raiseHandSetting(raw: string, warn: (message: string) => void = console.warn): boolean {
  return onSetting('RAISE_HAND', 'the assistant never raises its hand', raw, warn)
}

/** What the owner's session does with a meeting's action items: nothing, register the ones the owner picks, or register them by itself. */
export type ActionItems = 'off' | 'ask' | 'auto'

/**
 * ACTION_ITEMS: whether the assistant takes down action items, and the owner's session registers them in the owner's backlog
 * after the meeting (src/channel/action-items.ts). ask, 1 or true: the session asks the owner which. auto: without asking.
 * Off unless it is one of those, with a warning for anything else, so a typo never turns it on.
 */
export function actionItemsSetting(raw: string, warn: (message: string) => void = console.warn): ActionItems {
  const value = raw.trim().toLowerCase()
  if (['ask', '1', 'true'].includes(value)) return 'ask'
  if (value === 'auto') return 'auto'
  if (value && !['0', 'false', 'off'].includes(value)) warn(`[config] ACTION_ITEMS=${raw.trim()} is not ask or auto, so no action items are registered`)
  return 'off'
}

/** Whether the assistant may offer a view nobody asked for: never, by raising its hand, or by saying it. */
export type ShareViews = 'off' | 'hand' | 'aloud'

/**
 * SHARE_VIEWS: whether the owner's session follows the meeting's talk and may have the assistant offer a view of its own
 * (src/pipeline/listen.ts). hand, 1 or true: it raises its hand, and says the view once told to go ahead. aloud: it says it at the
 * next pause. Off unless it is one of those, with a warning for anything else, so a typo never turns it on.
 */
export function shareViewsSetting(raw: string, warn: (message: string) => void = console.warn): ShareViews {
  const value = raw.trim().toLowerCase()
  if (['hand', '1', 'true'].includes(value)) return 'hand'
  if (value === 'aloud') return 'aloud'
  if (value && !['0', 'false', 'off'].includes(value)) warn(`[config] SHARE_VIEWS=${raw.trim()} is not hand or aloud, so the assistant offers no views of its own`)
  return 'off'
}

/** The same in a meeting's language: what stops it ("Alex, only speak when asked") is read in English only, so elsewhere it is off. */
export function viewsInLanguage(mode: ShareViews, language: LanguageCode, warn: (message: string) => void = console.warn): ShareViews {
  if (mode === 'off' || language === 'en') return mode
  warn(`[config] SHARE_VIEWS works in English only, so with MEETING_LANGUAGE=${language} the assistant offers no views of its own`)
  return 'off'
}

/** The raised hand in a meeting's language: only the English rules exist, so with another MEETING_LANGUAGE it is off, with a warning. */
export function handInLanguage(on: boolean, language: LanguageCode, warn: (message: string) => void = console.warn): boolean {
  if (on && language !== 'en') warn(`[config] RAISE_HAND works in English only, so with MEETING_LANGUAGE=${language} the assistant never raises its hand`)
  return on && language === 'en'
}

/**
 * VOICE_SPEED and VOICE_STABILITY: how the ElevenLabs voice speaks, within what ElevenLabs takes. One that isn't set isn't
 * sent, so the voice stays as it is in the ElevenLabs account. A value out of range is ignored, with a warning.
 */
export function voiceSettings(raw: { speed: string; stability: string }, warn: (message: string) => void = console.warn): { speed?: number; stability?: number } {
  const within = (name: string, value: string, min: number, max: number) => {
    const text = value.trim()
    const n = Number(text)
    if (!text) return undefined
    if (Number.isFinite(n) && n >= min && n <= max) return n
    warn(`[config] ${name}=${text} is not a number from ${min} to ${max}, so the voice's own setting is used`)
    return undefined
  }
  const speed = within('VOICE_SPEED', raw.speed, 0.7, 1.2)
  const stability = within('VOICE_STABILITY', raw.stability, 0, 1)
  return { ...(speed === undefined ? {} : { speed }), ...(stability === undefined ? {} : { stability }) }
}

/** VOICE_MODEL's values, and the ElevenLabs model each one is. */
export const VOICE_MODELS = { flash: 'eleven_flash_v2_5', 'v4-turbo': 'eleven_v4_turbo' } as const

/** VOICE_MODEL: the ElevenLabs model the voice is made with. Flash unless it names v4 Turbo; anything else is Flash, with a warning. */
export function voiceModelSetting(raw: string, warn: (message: string) => void = console.warn): string {
  const text = raw.trim().toLowerCase()
  const found = Object.entries(VOICE_MODELS).find(([name, id]) => text === name || text === id)
  if (text && !found) warn(`[config] VOICE_MODEL=${raw.trim()} is not one of ${Object.keys(VOICE_MODELS).join(', ')}, so flash is used`)
  return found?.[1] ?? VOICE_MODELS.flash
}

/** The voice settings the model takes: v4 Turbo has no speed, so one that is set is left out, with a warning. */
export function voiceSettingsFor(model: string, voice: ReturnType<typeof voiceSettings>, warn: (message: string) => void = console.warn): ReturnType<typeof voiceSettings> {
  if (model !== VOICE_MODELS['v4-turbo'] || voice.speed === undefined) return voice
  warn('[config] VOICE_SPEED does nothing with VOICE_MODEL=v4-turbo: that model has no speed setting')
  const { speed: _, ...rest } = voice
  return rest
}

/**
 * HUMOUR: whether the assistant may answer a joke or a tease said to it with a light line of its own (src/brain/humour.ts).
 * On unless it is 0 or false; anything else leaves it on, with a warning.
 */
export function humourSetting(raw: string, warn: (message: string) => void = console.warn): boolean {
  const value = raw.trim().toLowerCase()
  if (value === '0' || value === 'false') return false
  if (value && value !== '1' && value !== 'true') warn(`[config] HUMOUR=${raw.trim()} is not 0 or false, so the assistant may still take a joke`)
  return true
}

/**
 * VOICE_EXPRESSIONS: whether the assistant's voice may act out an expression, such as a chuckle (src/brain/expressions.ts).
 * On with v4 Turbo unless it is 0 or false, with a warning for anything else. Never with Flash, which would read the words out.
 */
export function voiceExpressionsSetting(raw: string, model: string, warn: (message: string) => void = console.warn): boolean {
  const value = raw.trim().toLowerCase()
  const off = value === '0' || value === 'false'
  if (model !== VOICE_MODELS['v4-turbo']) {
    if (value && !off) warn(`[config] VOICE_EXPRESSIONS=${raw.trim()} does nothing without VOICE_MODEL=v4-turbo: only that model has expressions`)
    return false
  }
  if (value && !off && value !== '1' && value !== 'true') warn(`[config] VOICE_EXPRESSIONS=${raw.trim()} is not 0 or false, so the voice may still act out an expression`)
  return !off
}

function onSetting(name: string, off: string, raw: string, warn: (message: string) => void): boolean {
  const value = raw.trim()
  if (value === '1' || value.toLowerCase() === 'true') return true
  if (value) warn(`[config] ${name}=${value} is not 1 or true, so ${off}`)
  return false
}

/** The platforms SLIDES_PLATFORMS may list: the ids meetingPlatform (src/recall.ts) gives. */
export const SLIDES_PLATFORM_IDS = ['zoom', 'google_meet', 'microsoft_teams'] as const
export type SlidesPlatform = (typeof SLIDES_PLATFORM_IDS)[number]

/**
 * SLIDES_PLATFORMS: where Alex may present slides, comma-separated (zoom, google_meet, microsoft_teams). Empty unless
 * set, so presenting is off everywhere until the owner turns a platform on, once the screen-share test has passed there
 * (docs/share-test.md): whether a share leaves the camera page running is known only from a real meeting. An entry
 * that is not one of them is left out, with a warning, so a typo never turns a platform on.
 */
export function slidesPlatformsSetting(raw: string, warn: (message: string) => void = console.warn): SlidesPlatform[] {
  return platformsSetting('SLIDES_PLATFORMS', raw, warn)
}

/**
 * SPEAKER_NAMES: where the transcript says who spoke, with the names the meeting shows (src/speakers/names.ts), listed as
 * SLIDES_PLATFORMS is. Empty unless set: how well Recall's events line up with what was said differs by platform, and
 * is known only from a real meeting (docs/speaker-names.md).
 */
export function speakerNamesSetting(raw: string, warn: (message: string) => void = console.warn): SlidesPlatform[] {
  return platformsSetting('SPEAKER_NAMES', raw, warn)
}

/** A setting that lists meeting platforms. */
function platformsSetting(name: string, raw: string, warn: (message: string) => void): SlidesPlatform[] {
  const platforms: SlidesPlatform[] = []
  for (const entry of raw.split(',').map(t => t.trim()).filter(Boolean)) {
    const id = entry.toLowerCase()
    if ((SLIDES_PLATFORM_IDS as readonly string[]).includes(id)) {
      if (!platforms.includes(id as SlidesPlatform)) platforms.push(id as SlidesPlatform)
    } else {
      warn(`[config] ${name}: "${entry}" is not one of ${SLIDES_PLATFORM_IDS.join(', ')}, so it is left out`)
    }
  }
  return platforms
}

/**
 * Settings an older install may still have in .env that do nothing now: a warning for each, which the service
 * says once at start.
 */
export function retiredSettings(env: NodeJS.ProcessEnv): string[] {
  const warnings: string[] = []
  if (env.CONTROL_PORT?.trim()) {
    warnings.push(
      `[config] CONTROL_PORT does nothing now: ${WORDS.run('join')} and the zoom-meeting channel reach the service through its ` +
        `control socket (CONTROL_SOCKET, control.sock in the data folder unless set). Remove CONTROL_PORT from ${WORDS.envFile}.`,
    )
  }
  if (env.AGENT_PAGE_TOKEN?.trim()) {
    warnings.push(`[config] AGENT_PAGE_TOKEN does nothing now: each meeting's page gets a secret of its own. Remove it from ${WORDS.envFile}.`)
  }
  if (env.ALEX_MODEL?.trim() && !env.AGENT_MODEL?.trim()) {
    warnings.push(`[config] ALEX_MODEL is now called AGENT_MODEL. It still works for now: rename it in ${WORDS.envFile}.`)
  }
  return warnings
}

/** Which bot joins Microsoft Teams meetings: Recall.ai's, or AgentVoice's own (src/teams/), only when it is asked for by name. */
export const teamsBotSetting = (value: string): 'recall' | 'own' => (value.trim().toLowerCase() === 'own' ? 'own' : 'recall')

/** Why TEAMS_BOT can't be used, or ''. The service then doesn't start, and never guesses: it decides which company the meeting's sound goes to. */
export const teamsBotProblem = (value: string): string =>
  ['', 'recall', 'own'].includes(value.trim().toLowerCase()) ? '' : `TEAMS_BOT is "${value.trim()}": use own (AgentVoice's own Teams bot, on this computer) or recall (Recall.ai's, the default).`

/** The regions Recall runs in. A Recall API key works in its own region only, so there is no default. */
export const RECALL_REGIONS = ['us-east-1', 'us-west-2', 'eu-central-1', 'ap-northeast-1'] as const

/** Why RECALL_REGION can't be used, or '' when it can. */
export function recallRegionProblem(region: string): string {
  const regions = `${RECALL_REGIONS.slice(0, -1).join(', ')} or ${RECALL_REGIONS.at(-1)}`
  if (!region) return `RECALL_REGION is not set. Set it in ${WORDS.envFile} to the region of your Recall account (${regions}): its API key works there only.`
  if (!(RECALL_REGIONS as readonly string[]).includes(region)) return `RECALL_REGION is "${region}", which is not a Recall region: use ${regions}.`
  return ''
}

/**
 * Why PUBLIC_URL can't be the bot page's address, or '' when it can. Recall's bot loads the page from the internet,
 * so it has to be the tunnel's https address, with nothing after it (the page is <address>/agent): with anything
 * else the bot joins the meeting, posts the chat notice, and stays there silent until the page wait runs out
 * (15 minutes) or it is asked to leave. A name that resolves to a private address can't be told from here: the curl
 * of <address>/health from outside your network shows that.
 */
export function publicUrlProblem(url: string): string {
  const example = 'such as https://assistant.example.com'
  if (!url) return `PUBLIC_URL is not set. Set it in ${WORDS.envFile} to your tunnel's https address (${example}), or have the service open a free tunnel by itself: ${WORDS.run('tunnel')}.`
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return `PUBLIC_URL is "${url}", which is not an address. Set it to your tunnel's https address (${example}).`
  }
  if (parsed.protocol !== 'https:') return `PUBLIC_URL is "${url}": it has to be your tunnel's https address (${example}), since the meeting bot loads its page from it.`
  if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
    return `PUBLIC_URL is "${url}": give only your tunnel's address, with no path, ?query or #part (${example}). The bot's page is that address followed by /agent.`
  }
  if (isThisComputer(parsed.hostname)) {
    return `PUBLIC_URL is "${url}", this computer's own address, which the meeting bot can't reach: set it to your tunnel's https address (${example}).`
  }
  if (isPrivateNetwork(parsed.hostname)) {
    return `PUBLIC_URL is "${url}", an address on a private network, which the meeting bot on the internet can't reach: set it to your tunnel's https address (${example}).`
  }
  return ''
}

/** The name the install script gives the installed service (launchd label, systemd unit), unless SERVICE_LABEL says another. */
export const DEFAULT_SERVICE_LABEL = 'local.agent-voice'

// Whose model answers, and which: MODEL_PROVIDER, MODEL_BASE_URL, AGENT_MODEL and MINUTES_MODEL.
const models = modelSettings(process.env)
// ALEX_DATA_DIR: the tests point it at a folder of their own, so they never touch real transcripts. Otherwise data/ in
// the owner's folder (this folder, in a clone).
const dataDir = optional('ALEX_DATA_DIR') || path.join(OWNER_DIR, 'data')
const voiceModel = voiceModelSetting(optional('VOICE_MODEL'))

export const config = {
  // The public listener: the tunnel points here, and it serves only what the meeting bot needs. It binds to
  // HOST, this machine only unless set, since the tunnel connects from here.
  port: Number(optional('PORT', '8787')),
  host: optional('HOST', '127.0.0.1'),
  // The control listener: /api/join (npm run join), /bridge (the zoom-meeting channel) and the detailed /health. A
  // Unix socket in the data folder, which only you can open, unless CONTROL_SOCKET names another path (a relative
  // one is taken from this folder, so the service, the join CLI and the channel all find the same one).
  controlSocket: pathSetting(optional('CONTROL_SOCKET') || path.join(dataDir, 'control.sock')),
  // Cost caps: how many meetings the assistant is in at once, and how long it stays in one (a day at most).
  maxMeetings: cap('MAX_MEETINGS', optional('MAX_MEETINGS'), 3, { whole: true }),
  maxMeetingMinutes: cap('MAX_MEETING_MINUTES', optional('MAX_MEETING_MINUTES'), 180, { max: 1440 }),
  // Empty unless set: there is no address that would work by default (see publicUrlProblem). The automatic tunnel, once
  // it is turned on, makes one while this is empty (src/tunnel/).
  publicUrl: optional('PUBLIC_URL').replace(/\/+$/, ''),
  models,
  model: models.model,
  // The model that writes the minutes once a meeting is over: the same as the spoken answers' unless set.
  minutesModel: models.minutesModel,
  // AGENT_BOT_NAME (or the older ALEX_BOT_NAME), else made from the name: see src/identity.ts.
  botName: identity.botName,
  // No default: the service refuses to start until it is one of RECALL_REGIONS (recallRegionProblem), unless it has a
  // Teams bot of its own and nothing of Recall's is set.
  recallRegion: optional('RECALL_REGION'),
  // The bot for Teams meetings (src/teams/): the Azure resource it joins with, the Chrome it runs in, and whether that
  // Chrome shows its window.
  teamsBot: teamsBotSetting(optional('TEAMS_BOT')),
  teamsBotProblem: teamsBotProblem(optional('TEAMS_BOT')),
  acsConnection: optional('ACS_CONNECTION_STRING'),
  chromePath: optional('CHROME_PATH') && pathSetting(optional('CHROME_PATH')),
  teamsBotWindow: optional('TEAMS_BOT_WINDOW').toLowerCase() !== 'false',
  // How long transcripts and minutes are kept.
  retentionDays: Number(optional('TRANSCRIPT_RETENTION_DAYS', '30')),
  // How long a prepared slide deck (data/decks) is kept after it was last used: prepared, checked or sent into a
  // meeting.
  deckRetentionDays: cap('DECK_RETENTION_DAYS', optional('DECK_RETENTION_DAYS'), 30, { max: 3650 }),
  // How long the assistant waits for the owner's session to answer a question before it tells the meeting it has no answer yet.
  sessionAnswerSeconds: cap('SESSION_ANSWER_SECONDS', optional('SESSION_ANSWER_SECONDS'), 30, { max: 120 }),
  // Presenting: how long the slides wait for a follow-up once a question has been answered (0: they go on at once).
  slidesFollowUpSeconds: waitSeconds('SLIDES_FOLLOW_UP_SECONDS', optional('SLIDES_FOLLOW_UP_SECONDS'), 7, 60),
  deepgramKeyterms: keyterms(optional('DEEPGRAM_KEYTERMS')),
  // ElevenLabs' zero retention mode (enterprise accounts only): the assistant's speech is not kept in its history.
  elevenLabsZeroRetention: optional('ELEVENLABS_ZERO_RETENTION').toLowerCase() === 'true',
  joinTelegramChats: telegramChats(optional('ZOOM_JOIN_TELEGRAM_CHATS')),
  dataDir,
  // A bot page of your own, served at /agent instead of public/agent.html (src/pages.ts says what it must do), or ''.
  agentPageFile: optional('AGENT_PAGE_FILE') && pathSetting(optional('AGENT_PAGE_FILE')),
  // What scripts/install-service.sh names the installed service: the service only says it, to say how to stop it.
  serviceLabel: optional('SERVICE_LABEL', DEFAULT_SERVICE_LABEL),
  // For test meetings only: a meeting joined with npm run join -- "<link>" --speaker-probe also measures how Recall's
  // participant events line up with what the assistant hears (src/speakers/probe.ts). Off unless set.
  speakerProbe: speakerProbeSetting(optional('SPEAKER_PROBE')),
  // Whether questions typed in the meeting chat are answered there: not unless set (chatQuestionsSetting).
  chatQuestions: chatQuestionsSetting(optional('CHAT_QUESTIONS')),
  // Whether an answer said aloud may put its details in the meeting chat: yes unless turned off (chatDetailsSetting).
  chatDetails: chatDetailsSetting(optional('CHAT_DETAILS')),
  // Whether its voice may act out an expression, such as a chuckle (voiceExpressionsSetting).
  voiceExpressions: voiceExpressionsSetting(optional('VOICE_EXPRESSIONS'), voiceModel),
  // Whether it may take a joke: yes unless turned off, here, in a meeting's brief or by someone in it (humourSetting).
  humour: humourSetting(optional('HUMOUR')),
  // The ElevenLabs model the voice is made with (voiceModelSetting), and its speed and stability, where set (voiceSettings).
  voiceModel,
  voice: voiceSettingsFor(voiceModel, voiceSettings({ speed: optional('VOICE_SPEED'), stability: optional('VOICE_STABILITY') })),
  // Whether it raises its hand for a question nobody answers: not unless set, and in English only (raiseHandSetting).
  raiseHand: handInLanguage(raiseHandSetting(optional('RAISE_HAND')), LANGUAGE),
  // Whether it takes down action items for the owner's session to register in the owner's backlog: not unless set (actionItemsSetting).
  actionItems: actionItemsSetting(optional('ACTION_ITEMS')),
  // Whether the owner's session may have it offer a view nobody asked for: not unless set, and in English only (shareViewsSetting).
  shareViews: viewsInLanguage(shareViewsSetting(optional('SHARE_VIEWS')), LANGUAGE),
  // Where the transcript names who spoke: nowhere unless set (speakerNamesSetting).
  speakerNames: speakerNamesSetting(optional('SPEAKER_NAMES')),
  // Where a meeting joined with slides may be presented in: none unless set (slidesPlatformsSetting).
  slidesPlatforms: slidesInLanguage(slidesPlatformsSetting(optional('SLIDES_PLATFORMS')), LANGUAGE),
}
