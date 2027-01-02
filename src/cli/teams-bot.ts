// npm run teams-bot (agentvoice teams-bot): gets this computer ready for AgentVoice's own Microsoft Teams bot
// (TEAMS_BOT=own, src/teams/), in place of Recall.ai's. It says what the bot is, what it costs and where the meeting's
// sound goes, and asks once before Microsoft's calling kit is downloaded, which comes under Microsoft's own licence.
// teams-bot -- status says what is still to do, and teams-bot -- off deletes the kit.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import { WORDS } from '../commands.ts'
import { config } from '../config.ts'
import { tildePath } from '../home.ts'
import { prepareDataDir } from '../local-token.ts'
import { identity } from '../identity.ts'
import { TeamsBots } from '../teams/bot.ts'
import { KIT_LICENCE, KIT_VERSION, hasKit, installKit, licenceFile, removeKit, teamsDir } from '../teams/kit.ts'
import { printableLine } from '../terminal.ts'

export const TEAMS_BOT_USAGE = [
  `Usage: ${WORDS.run('teams-bot')} ${WORDS.optional('--yes')}`,
  `       ${WORDS.run('teams-bot', 'status')}`,
  `       ${WORDS.run('teams-bot', 'off')}`,
].join('\n')

export type TeamsBotArgs = { action: 'on'; yes: boolean } | { action: 'off' } | { action: 'status' }

export function teamsBotArgs(argv: readonly string[]): TeamsBotArgs | { problem: string } {
  const [first, ...rest] = argv
  if (first === undefined) return { action: 'on', yes: false }
  if (rest.length) return { problem: 'Too many arguments.' }
  if (first === '--yes' || first === '-y') return { action: 'on', yes: true }
  if (first === 'off' || first === 'status') return { action: first }
  return { problem: `Unknown option ${printableLine(first)}.` }
}

/** What the owner agrees to: what it is, what it costs, what is downloaded and under whose terms. */
export function whatTheBotIs(): string {
  return [
    `With this, ${identity.name} joins Microsoft Teams meetings with a bot of its own that runs on this computer, instead of Recall.ai's.`,
    'Zoom and Google Meet meetings still go through Recall.ai.',
    '',
    `  - It opens a Google Chrome window for each meeting, and joins as a guest by the name "${identity.botName}".`,
    '    Someone in the meeting has to let it in from the lobby. An organisation can keep such guests, or bots, out of its meetings.',
    '  - It needs an Azure Communication Services resource of yours, which Microsoft bills by the minute of a call.',
    "  - The meeting's sound goes from Microsoft to this computer, and not through Recall.ai or your tunnel.",
    `  - It downloads Microsoft's calling kit (@azure/communication-calling ${KIT_VERSION}, about 40 MB while it installs) from npm into`,
    `    ${tildePath(teamsDir(config.dataDir))}. Each file is checked against the checksum this version of AgentVoice names.`,
    "  - The kit is not AgentVoice's, and has a licence of Microsoft's own, which you accept by using it. It allows its use \"to develop",
    '    and test your applications", and does not say plainly whether everyday use is covered. Read it before you go on, and ask',
    `    Microsoft if you are not sure: ${KIT_LICENCE}`,
    "  - It can't join Teams meetings for personal use (teams.live.com links), and Zoom and Google Meet stay with Recall.ai.",
    `    ${WORDS.doc('teams-bot')} has the rest.`,
  ].join('\n')
}

async function agreed(): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  // Ctrl-C and Ctrl-D close it with no answer.
  const closed = new Promise<string>(resolve => rl.once('close', () => resolve('')))
  const answer = await Promise.race([rl.question("\nDownload the kit, and accept Microsoft's licence for it? [y/N] ").catch(() => ''), closed])
  rl.close()
  return /^y(es)?$/i.test(answer.trim())
}

/** What is still to do before a Teams meeting can be joined with it, or ''. */
export function teamsBotLacks(): string {
  if (config.teamsBotProblem) return config.teamsBotProblem
  if (config.teamsBot !== 'own') return `TEAMS_BOT is not set to own: set TEAMS_BOT=own in ${WORDS.envFile}, then restart the voice service. Until then, Teams meetings go through Recall.ai.`
  return new TeamsBots({ connection: config.acsConnection, botName: identity.botName, dataDir: config.dataDir, chromePath: config.chromePath, windowUrl: () => '', onOver: () => {} }).problem()
}

function status(): number {
  const lacks = teamsBotLacks()
  console.log(hasKit(config.dataDir) ? `Microsoft's calling kit ${KIT_VERSION} is on this computer (its licence: ${tildePath(licenceFile(config.dataDir))}).` : "Microsoft's calling kit is not on this computer.")
  console.log(lacks || 'The Teams bot is set up. If you have just changed a setting, restart the voice service.')
  return lacks ? 1 : 0
}

async function on(yes: boolean): Promise<number> {
  console.log(whatTheBotIs())
  if (!yes) {
    if (!process.stdin.isTTY) {
      console.error(`\nNothing was changed. To accept the licence and download the kit without being asked: ${WORDS.run('teams-bot', '--yes')}`)
      return 1
    }
    if (!(await agreed())) {
      console.log('Nothing was changed.')
      return 1
    }
  }
  prepareDataDir(config.dataDir)
  console.log("\nDownloading Microsoft's kit…")
  await installKit(config.dataDir)
  console.log("Microsoft's kit is on this computer.")
  const lacks = teamsBotLacks()
  console.log(lacks ? `Still to do: ${lacks}` : 'The Teams bot is set up: restart the voice service if it is running.')
  return 0
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = teamsBotArgs(argv)
  if ('problem' in args) {
    console.error(`${args.problem}\n${TEAMS_BOT_USAGE}`)
    return 2
  }
  if (args.action === 'status') return status()
  if (args.action === 'off') {
    console.log(removeKit(config.dataDir) ? "Microsoft's calling kit is deleted from this computer." : "Microsoft's calling kit was not on this computer.")
    if (config.teamsBot === 'own') console.log(`TEAMS_BOT is still own in ${WORDS.envFile}: take it out, then restart the voice service, to join Teams meetings with Recall.ai again.`)
    return 0
  }
  return on(args.yes)
}

const entry = process.argv[1]
if (entry && import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(entry))).href) {
  process.exitCode = await main(process.argv.slice(2)).catch((err: Error) => {
    console.error(printableLine(err.message))
    return 1
  })
}
