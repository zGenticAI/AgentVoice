// Checks the assistant's name, the owner's settings and profile, the Recall region and the bot page, then the speech,
// answer and voice services with a tiny real request each: npm run check
// Prints what works and what doesn't, and what the assistant will say and be told with these settings (the consent
// line, the chat notice, the participant-list name and the start of its rules), so they can be read before a meeting
// hears them. Never prints the keys themselves.
import path from 'node:path'
import Anthropic from '@anthropic-ai/sdk'
import WebSocket from 'ws'
import { Brain, spokenThinking, systemPrompt } from '../brain/brain.ts'
import { MAX_BRIEF_CHARS } from '../brief.ts'
import { WORDS } from '../commands.ts'
import { INSTALL_MODE, OWNER_DIR, PACKAGE_DIR, VOICE_MODELS, config, keyBroken, publicUrlProblem, recallRegionProblem } from '../config.ts'
import { HOME_SETTING } from '../env.ts'
import { PACKAGE_VERSION, tildePath } from '../home.ts'
import { serviceKind } from '../service/units.ts'
import { agentvoiceCommand } from '../setup/node-path.ts'
import { cloneFileWarnings } from '../local-token.ts'
import { cloneHomeNote, folderReport } from './check-folders.ts'
import { PACK } from '../languages.ts'
import { automaticTunnel, tunnelOutdated } from '../tunnel/program.ts'
import { BACK_LINE, GOODBYE_LINE, HELLO_LINE, IN_CHAT_POST, JOIN_LINE, NO_JOKES_LINE, NOT_YET_LINE, POSTED_LINE, PROGRESS_LINES, QUIET_POST, SLIDES_LINES, SLOW_LINES, SOURCE_LINES, joinChatMessage } from '../consent.ts'
import { IDENTITY_WARNINGS, identity } from '../identity.ts'
import { MINUTES_MAX_TOKENS } from '../minutes.ts'
import { modelClient } from '../models/client.ts'
import { ModelError } from '../models/compatible.ts'
import { checkName, checkOwner, describeName } from '../name-check.ts'
import { SAMPLE_RATE } from '../pipeline/deepgram.ts'
import { defaultVoiceProblem } from '../default-voices.ts'
import { synthesize } from '../pipeline/tts.ts'
import { agentPageFileProblem } from '../pages.ts'
import { PROFILE, PROFILE_SECTIONS, type ProfileSection } from '../profile.ts'
import { teamsBotLacks } from './teams-bot.ts'
import { PROBE_ON } from '../speakers/probe.ts'
import { printableLine, redact } from '../terminal.ts'

// Every key and token in the settings, so that no error printed here can hold one.
const SECRETS = Object.entries(process.env).filter(([n, v]) => /(KEY|TOKEN|SECRET|CONNECTION_STRING)$/.test(n) && (v?.trim().length ?? 0) >= 8).map(([, v]) => (v as string).trim())

function keyShape(name: string): string {
  const raw = process.env[name]
  if (!raw?.trim()) return `${name} is empty in ${WORDS.envFile}`
  if (/^["']|["']$/.test(raw.trim())) return `${name} has quote marks around it; remove them`
  if (raw !== raw.trim()) return `${name} has spaces around it; remove them`
  if (keyBroken(raw)) return `${name} has a space, a line break or another character no key has in it; paste it again`
  return ''
}

/** What a model wrote, as this terminal can show it. */
const shown = (text: string) => printableLine(redact(text, SECRETS))

async function checkAnthropic(): Promise<string> {
  const msg = await new Anthropic().messages.create({
    model: config.model,
    max_tokens: 64,
    thinking: spokenThinking(config.model), // as the meeting's replies do, so the check proves the model takes it
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content: 'Say "ready" and nothing else.' }],
  })
  const text = msg.content.find(b => b.type === 'text')
  return `${config.model} replied "${text?.type === 'text' ? shown(text.text.trim()) : '(no text)'}"`
}

/** The slowest first sentence (ms) that doesn't leave a meeting waiting. */
const PROMPT_ENOUGH_MS = 3_000

/**
 * The model of another provider (MODEL_PROVIDER), asked as a meeting asks it: with the whole rules and the tools, since
 * some models take one and not the other. Then whether it hands a question about the owner's work to their session.
 */
async function checkOtherModel(): Promise<string> {
  const brain = new Brain()
  /** Asked in a row, a small account may be told to wait a minute, which no meeting does: that is no wrong setting. */
  const ask = async (latest: string, brief = '', transcript = '') => {
    try {
      return await once(latest, brief, transcript)
    } catch (err) {
      const wait = err instanceof ModelError && err.status === 429 ? err.retryAfterMs : undefined
      if (wait === undefined || wait > 70_000) throw err
      console.log(`  ${config.models.label} asks to wait ${Math.ceil(wait / 1000)} s before the next question: a low limit a minute may leave questions in a meeting unanswered.`)
      await new Promise(resolve => setTimeout(resolve, wait + 500))
      return once(latest, brief, transcript)
    }
  }
  const once = async (latest: string, brief: string, transcript: string) => {
    const from = performance.now()
    const said: string[] = []
    let first = 0
    let handed = false
    for await (const event of brain.respond({ transcript, latest, brief, signal: AbortSignal.timeout(120_000) })) {
      if (event.kind === 'refused') throw new Error(`${config.model} declined to answer`)
      if (event.kind === 'say') said.push(event.text)
      if (event.kind === 'say') first ||= performance.now() - from
      if (event.kind === 'ask_session') handed = true
    }
    return { said: said.join(' '), first, handed }
  }
  const ready = await ask(`${identity.name}, say "ready" and nothing else.`)
  // As long as a meeting's: a model with too little room loses the start of it, without a word. And the first request may
  // have been made more than once, to learn what this service takes, so this is the one to time.
  const talk = (chars: number) => Array.from({ length: Math.ceil(chars / 70) }, (_, i) => `Week ${i + 1}: Priya went through the open points with Omar, and nothing changed.`).join('\n').slice(0, chars)
  const long = await ask(`${identity.name}, what is the code word for the Acme pilot?`, `The code word for the Acme pilot is Tangerine.\n${talk(MAX_BRIEF_CHARS - 100)}`, talk(12_000))
  const work = await ask(`${identity.name}, which release did ${identity.owner} ship last week, and what was in it?`)
  // With the limit the minutes have, which some models and accounts don't take.
  await modelClient().messages.create(
    { model: config.minutesModel, max_tokens: MINUTES_MAX_TOKENS, output_config: { effort: 'medium' }, messages: [{ role: 'user', content: 'Say "ready" and nothing else.' }] },
    { signal: AbortSignal.timeout(120_000) },
  )
  const warnings = [
    ready.handed || !ready.said ? `asked to say one word, it handed the question to your session instead. It may do so with every question: try another model (${WORDS.doc('models')}).` : '',
    ready.said.length > 60 ? 'asked to say one word, it said more. If that is its thinking, turn on the reasoning parser of the server it runs on, or it will think aloud in a meeting.' : '',
    /tangerine/i.test(long.said) ? '' : `with a brief as long as a meeting may have, it didn't find what the brief starts with. Give it a larger context, or try another model (${WORDS.doc('models')}).`,
    long.first > PROMPT_ENOUGH_MS ? `its first sentence took ${(long.first / 1000).toFixed(1)} s: in a meeting, over ${PROMPT_ENOUGH_MS / 1000} s feels slow. Try a faster model.` : '',
    work.handed ? '' : `asked about ${identity.owner}'s work, it answered itself instead of handing the question to your session. It may guess in a meeting: try another model (${WORDS.doc('models')}).`,
  ].filter(Boolean)
  return `${config.model} replied "${shown(ready.said).slice(0, 200) || '(no text)'}"${long.first ? `, and began an answer from a long brief after ${(long.first / 1000).toFixed(2)} s` : ''}${work.handed ? ', and handed a question to your session' : ''}${warnings.map(w => `\n  Warning: ${w}`).join('')}`
}

function checkDeepgram(): Promise<string> {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({ model: 'flux-general-en', encoding: 'linear16', sample_rate: String(SAMPLE_RATE) })
    const ws = new WebSocket(`wss://api.deepgram.com/v2/listen?${params}`, {
      headers: { Authorization: `Token ${process.env.DEEPGRAM_API_KEY?.trim()}` },
    })
    const timer = setTimeout(() => (ws.terminate(), reject(new Error('no answer from Deepgram within 10 seconds'))), 10_000)
    ws.on('unexpected-response', (_req, res) => {
      let body = ''
      res.on('data', (c: Buffer) => (body += c))
      res.on('end', () => (clearTimeout(timer), reject(new Error(`refused (${res.statusCode}): ${body.slice(0, 300)}`))))
    })
    ws.on('error', err => (clearTimeout(timer), reject(err)))
    ws.on('open', () => ws.send(Buffer.alloc(SAMPLE_RATE * 2 * 0.5))) // half a second of silence
    ws.on('message', data => {
      const msg = JSON.parse(data.toString())
      if (msg.type === 'Error') return clearTimeout(timer), ws.terminate(), reject(new Error(msg.description ?? data.toString()))
      clearTimeout(timer)
      ws.send(JSON.stringify({ type: 'CloseStream' }))
      setTimeout(() => ws.terminate(), 200)
      resolve(`Flux stream opened (first message: ${msg.type})`)
    })
  })
}

async function checkElevenLabs(): Promise<string> {
  let bytes = 0
  let first = 0
  const from = performance.now()
  // The name, so the first spoken words are how the voice says it.
  for await (const chunk of synthesize(`Hello, this is ${identity.name}.`)) {
    first ||= performance.now() - from
    bytes += chunk.length
  }
  if (!bytes) throw new Error('no audio came back')
  return `voice ${process.env.ELEVENLABS_VOICE_ID?.trim()} returned ${(bytes / 2 / SAMPLE_RATE).toFixed(1)} s of audio, the first after ${(first / 1000).toFixed(2)} s (${config.voiceModel})`
}

const checks: [string, string[], () => Promise<string>][] = [
  config.models.provider === 'anthropic'
    ? ['Anthropic', ['ANTHROPIC_API_KEY'], checkAnthropic]
    : [config.models.label, config.models.needsKey || process.env.MODEL_API_KEY?.trim() ? ['MODEL_API_KEY'] : [], checkOtherModel],
  ['Deepgram', ['DEEPGRAM_API_KEY'], checkDeepgram],
  ['ElevenLabs', ['ELEVENLABS_API_KEY', 'ELEVENLABS_VOICE_ID'], checkElevenLabs],
]

// Installed from npm: where everything is, first, and what to fix there (warnings). A clone ignores AGENTVOICE_HOME,
// which is said only when it is set.
if (INSTALL_MODE === 'installed') {
  const [node, bin] = agentvoiceCommand()
  const report = folderReport({
    home: OWNER_DIR,
    fromSetting: Boolean(HOME_SETTING.value?.trim()),
    dataDir: config.dataDir,
    packageDir: PACKAGE_DIR,
    version: PACKAGE_VERSION,
    profileFile: PROFILE.file,
    cwd: process.cwd(),
    node,
    bin,
    label: config.serviceLabel,
    kind: serviceKind(),
  })
  console.log(`${report.join('\n')}\n`)
} else {
  const note = cloneHomeNote(HOME_SETTING.value)
  if (note) console.log(note)
  for (const warning of cloneFileWarnings(OWNER_DIR)) console.log(`  Warning: ${warning}`)
}

let failed = 0
// The name first: the service won't start with one that has errors.
const named = checkName(identity)
const nameNote = `${WORDS.run('check-name')} tries it on about 1,900 meeting lines`
if (named.errors.length) {
  failed++
  console.log(`✗ Name: ${describeName(identity)}\n${named.errors.map(e => `    ${e}`).join('\n')}\n    (${nameNote}.)`)
} else {
  console.log(`✓ Name: ${describeName(identity)}, bot name "${identity.botName}" (${nameNote})`)
}
// What reading .env warned about (a stale ALEX_BOT_NAME, a renamed variable): the service writes it at start-up too.
for (const warning of [...IDENTITY_WARNINGS.map(w => w.replace(/^\[identity\] /, '')), ...named.warnings]) console.log(`  Warning: ${warning}`)

// The owner: the service and the channel refuse to start without OWNER_NAME, or with a setting that can't go into text.
const owned = checkOwner(identity)
const ownerLine = [
  `"${identity.owner}"`,
  identity.ownerFull !== identity.owner ? `full name "${identity.ownerFull}"` : '',
  identity.company ? `company "${identity.company}"` : 'no company',
].filter(Boolean).join(', ')
if (owned.errors.length) {
  failed++
  console.log(`✗ Owner: ${owned.errors.join('\n    ')}`)
} else {
  console.log(`✓ Owner: ${ownerLine}`)
}
for (const warning of owned.warnings) console.log(`  Warning: ${warning}`)

// The profile: which sections were found, so a misspelt heading is seen before a meeting misses it. Named from the
// owner's folder (this folder, in a clone), or in full when it is outside it.
const outside = INSTALL_MODE === 'installed' ? tildePath(PROFILE.file) : PROFILE.file
const relative = path.relative(OWNER_DIR, PROFILE.file).startsWith('..') ? outside : path.relative(OWNER_DIR, PROFILE.file)
const keys = Object.keys(PROFILE_SECTIONS) as ProfileSection[]
const found = keys.filter(key => PROFILE.sections[key]).map(key => PROFILE_SECTIONS[key])
const defaults = keys.filter(key => !PROFILE.sections[key]).map(key => PROFILE_SECTIONS[key])
if (PROFILE.problem) {
  failed++
  console.log(`✗ Profile: ${PROFILE.problem}`)
} else if (!PROFILE.found) {
  console.log(`  Profile: none at ${relative}, so every section has its generic default (${WORDS.startProfile}).`)
} else {
  console.log(
    `✓ Profile: ${relative}: ${found.length ? found.join(', ') : 'no sections'}` +
      (defaults.length ? `; the generic default for ${defaults.join(', ')}` : ''),
  )
}
for (const warning of PROFILE.warnings) console.log(`  Warning: ${warning.replace(/^\[profile\] /, '')}`)

// What the meeting hears and the model is told, with these settings: read them before a meeting does.
if (!owned.errors.length && !named.errors.length) {
  const chat = config.chatQuestions
  const hand = config.raiseHand
  const views = config.shareViews
  const actionItems = config.actionItems !== 'off'
  const rules = systemPrompt(identity, PROFILE, { names: config.speakerNames.length > 0, details: config.chatDetails, humour: config.humour, expressive: config.voiceExpressions, actionItems }).split('\n')
  console.log(`  Consent line: ${JOIN_LINE}`)
  console.log(`  Chat notice: ${joinChatMessage(undefined, undefined, { chat, hand, actionItems, views })}`)
  // Where SPEAKER_NAMES is on, the notice says names are noted.
  if (config.speakerNames.length) console.log(`  Chat notice with speaker names: ${joinChatMessage(undefined, undefined, { names: true, chat, hand, actionItems, views })}`)
  // The Teams bot of its own reads no chat and notes no names, whatever those settings say.
  if (config.teamsBot === 'own' && (chat || config.speakerNames.length)) console.log(`  Chat notice in Teams meetings: ${joinChatMessage(undefined, undefined, { hand, actionItems, views })}`)
  // A meeting with slides says more: read these before turning presenting on (SLIDES_PLATFORMS). In English only.
  if (!PACK) {
    console.log(`  Consent line with slides: ${SLIDES_LINES.join}`)
    console.log(`  Chat notice with slides: ${joinChatMessage(undefined, undefined, { slides: true, chat, hand, actionItems, views })}`)
  }
  console.log(`  Spoken answers' rules start: ${rules[0]}\n    ${rules[1]}`)
}

// Recall: its key works in one region only, and there is no default. The key itself is first used by a join.
const region = recallRegionProblem(config.recallRegion)
// Nor is it needed for Teams meetings alone, with a Teams bot of its own (as src/server.ts has it).
const withoutRecall = config.teamsBot === 'own' && !config.recallRegion && !process.env.RECALL_API_KEY?.trim()
if (withoutRecall) {
  console.log('  Recall: not set up, so only Microsoft Teams meetings can be joined')
} else if (region) {
  failed++
  console.log(`✗ Recall: ${region}`)
} else {
  console.log(`✓ Recall: region ${config.recallRegion} (the key is first used when the assistant joins a meeting)`)
}

// The bot for Teams meetings: Recall's, or AgentVoice's own with TEAMS_BOT=own.
if (config.teamsBot === 'own' || config.teamsBotProblem) {
  const lacks = teamsBotLacks()
  if (lacks) failed++
  console.log(lacks ? `✗ Teams bot: ${lacks}` : "✓ Teams bot: AgentVoice's own, on this computer (TEAMS_BOT; your Azure resource is first used when it joins a meeting)")
}

// The bot's link: the tunnel's https address the bot loads its page from. That the tunnel works is for curl to show once
// the service runs: this only checks what the settings can show. The automatic tunnel's is made at each start.
const automatic = config.publicUrl ? null : automaticTunnel(config.dataDir)
const link = automatic ? ('problem' in automatic ? `${automatic.problem} Turn it on again: ${WORDS.run('tunnel')}.` : '') : publicUrlProblem(config.publicUrl)
if (withoutRecall) {
  // The Teams bot loads its page from this computer.
} else if (link) {
  failed++
  console.log(`✗ Bot link: ${link}`)
} else if (automatic && 'program' in automatic) {
  console.log(`✓ Bot link: the automatic tunnel, with a new address at each start (once the service runs, ${WORDS.run('tunnel', 'status')} says which)`)
  if (tunnelOutdated(automatic)) console.log(`  ${tunnelOutdated(automatic)}`)
} else {
  console.log(`✓ Bot link: ${config.publicUrl}/agent (once the service runs, curl ${config.publicUrl}/health should print {"ok":true})`)
}

// The bot page: public/agent.html, or one of your own that keeps the contract (src/pages.ts).
const page = agentPageFileProblem(config.agentPageFile, identity)
if (page) {
  failed++
  console.log(`✗ Bot page: ${page}`)
} else {
  console.log(`✓ Bot page: ${config.agentPageFile || 'public/agent.html'}`)
}

// The speaker probe: for test meetings only, so it is said whenever it is on.
console.log(config.speakerProbe ? `  Speaker probe: on. ${PROBE_ON}` : `  Speaker probe: off (SPEAKER_PROBE, for test meetings only: ${WORDS.doc('speaker-probe')})`)
// Neither the names nor the chat's questions work with the Teams bot of its own yet.
const notInTeams = config.teamsBot === 'own' ? ', but not in Teams meetings, with the bot of its own' : ''
// Speaker names: off on each platform until SPEAKER_NAMES lists it.
console.log(
  config.speakerNames.length
    ? `  Speaker names: the transcript names who spoke on ${config.speakerNames.join(', ')}${notInTeams} (SPEAKER_NAMES)`
    : `  Speaker names: off, so everyone but ${identity.name} is "Speaker" (SPEAKER_NAMES: ${WORDS.doc('speaker-names')})`,
)
// The language of the meetings: English unless MEETING_LANGUAGE names another.
console.log(`  Meeting language: ${PACK ? `${PACK.english}, and English` : 'English'} (MEETING_LANGUAGE)`)
if (PACK) {
  console.log(`  Asked to stay quiet, to answer in the chat, and to talk again: ${[QUIET_POST, IN_CHAT_POST, BACK_LINE].join(' | ')}`)
  console.log(`  While it takes a moment, and while your session looks something up: ${[...SLOW_LINES, ...PROGRESS_LINES, NOT_YET_LINE].join(' | ')}`)
  console.log(`  Said back to a hello, a goodbye and "no jokes": ${[HELLO_LINE, GOODBYE_LINE, NO_JOKES_LINE].join(' | ')}`)
  console.log(`  Under details in the chat, and said when all of an answer went there: ${[...Object.values(SOURCE_LINES), POSTED_LINE].join(' | ')}`)
  console.log(`  Warning: have someone who speaks ${PACK.english} read the consent line, the chat notice and these lines before you use them.`)
}
// Questions typed in the meeting chat: off unless CHAT_QUESTIONS is on.
console.log(`  Questions in the meeting chat: ${config.chatQuestions ? `answered there${notInTeams}` : 'not read'} (CHAT_QUESTIONS)`)
// Its hand, for a question put to the room that nobody answers: off unless RAISE_HAND is on.
console.log(`  Raised hand: ${config.raiseHand ? 'for a question nobody answers, when your brief has the answer' : 'never'} (RAISE_HAND)`)
// The meeting's action items, for the owner's session to register: off unless ACTION_ITEMS is ask or auto.
const ITEMS = { off: 'only in the minutes', ask: 'your session registers the ones you pick', auto: 'your session registers them without asking' }
console.log(`  Action items: ${ITEMS[config.actionItems]} (ACTION_ITEMS)`)
// A view of its own that nobody asked for, when the owner's session judges it worth it: off unless SHARE_VIEWS is hand or aloud.
const VIEWS = { off: 'only when someone asks for them', hand: 'your session follows the talk, and has it raise its hand to offer one', aloud: 'your session follows the talk, and has it offer one aloud at a pause' }
console.log(`  Views of its own: ${VIEWS[config.shareViews]} (SHARE_VIEWS)`)
// The figures, links and source of an answer said aloud: in the chat unless CHAT_DETAILS is off.
console.log(`  Details of an answer: ${config.chatDetails ? 'posted in the meeting chat when they are better read than heard' : 'not posted'} (CHAT_DETAILS)`)
// A light word back to a joke: unless HUMOUR is off.
console.log(`  Jokes: ${config.humour ? 'answered in a few words, unless a meeting\'s brief says "Humour: off"' : 'never answered with one'} (HUMOUR)`)
// The voice's model, and its own settings, unless VOICE_SPEED or VOICE_STABILITY is set.
const voice = [config.voice.speed === undefined ? '' : `speed ${config.voice.speed} (VOICE_SPEED)`, config.voice.stability === undefined ? '' : `stability ${config.voice.stability} (VOICE_STABILITY)`].filter(Boolean)
console.log(`  Voice model: ${config.voiceModel === VOICE_MODELS.flash ? 'Flash v2.5' : 'v4 Turbo'} (VOICE_MODEL)`)
console.log(`  Voice: ${voice.join(', ') || 'as it is set in your ElevenLabs account (VOICE_SPEED, VOICE_STABILITY)'}`)
if (config.voiceModel !== VOICE_MODELS.flash) console.log(`  Expressions, such as a chuckle: ${config.voiceExpressions ? 'now and then, in its own answers' : 'none'} (VOICE_EXPRESSIONS)`)
const voiceGoing = defaultVoiceProblem(process.env.ELEVENLABS_VOICE_ID)
if (voiceGoing) console.log(`  Warning: ${voiceGoing}`)
// Presenting slides: off on each platform until the screen-share test has passed there and SLIDES_PLATFORMS lists it.
if (PACK) console.log('  Slides: presenting is in English only, so it is off (MEETING_LANGUAGE)')
else console.log(
  config.slidesPlatforms.length
    ? `  Slides: presenting is on for ${config.slidesPlatforms.join(', ')} (SLIDES_PLATFORMS)`
    : `  Slides: presenting is off on every platform (SLIDES_PLATFORMS: add one once the screen-share test passes there, ${WORDS.doc('share-test')})`,
)

// Whose model answers, and so where the meeting's words go. The service won't start with a provider it can't be sure of.
const { models } = config
if (models.problem) {
  failed++
  console.log(`✗ Model: ${models.problem}`)
} else {
  // A gateway, which the SDK reads by itself. Its origin alone: the rest can hold a key.
  const gateway = process.env.ANTHROPIC_BASE_URL?.trim() ?? ''
  const claude = URL.canParse(gateway) ? `Claude, at ${new URL(gateway).origin} (ANTHROPIC_BASE_URL)` : 'Claude, at Anthropic (MODEL_PROVIDER)'
  // Ollama serves its cloud's models from the same local address.
  const cloud = [models.model, models.minutesModel].some(model => /[:-]cloud$/i.test(model))
  const where = models.provider === 'anthropic' ? claude : `${models.label} at ${models.baseUrl}${!models.local ? '' : cloud ? ", which passes the words on to Ollama's cloud" : ', on your own computer or network'} (MODEL_PROVIDER)`
  console.log(`  Answers and minutes: from ${where}`)
}

for (const [name, keys, run] of models.problem ? checks.slice(1) : checks) {
  const shape = keys.map(keyShape).filter(Boolean)
  if (shape.length) {
    failed++
    console.log(`✗ ${name}: ${shape.join('; ')}`)
    continue
  }
  try {
    console.log(`✓ ${name}: ${await run()}`)
  } catch (err) {
    failed++
    // Whatever a library's message quotes, never a key.
    const detail = err instanceof ModelError ? err.detail().slice(0, 400) : ''
    // OpenAI's newest models take tools only where this doesn't ask.
    const other = /\/v1\/responses/.test(detail) ? ` This model can't be used here, whatever that suggests: set AGENT_MODEL to another (${WORDS.doc('models')}).` : ''
    console.log(`✗ ${name}: ${printableLine(redact(`${(err as Error).message}${detail ? `: ${detail}` : ''}`, SECRETS))}${other}`)
  }
}
console.log(
  failed ? `\n${failed} check(s) failed. Fix ${WORDS.envFile}, then run ${WORDS.run('check')} again.` : `\nThe settings are complete, and ${models.provider === 'compatible' ? 'the model' : models.label}, Deepgram and ElevenLabs all work.`,
)
process.exit(failed ? 1 : 0)
