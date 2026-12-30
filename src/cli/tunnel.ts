// npm run tunnel (agentvoice tunnel): turns the automatic tunnel on, for an owner who has no public address to give the
// meeting bot. It says what the tunnel is and what passes through it, and asks once before anything is downloaded or
// turned on; the voice service opens the tunnel from its next start (src/tunnel/quick.ts). tunnel -- off turns it off,
// and tunnel -- status says where it stands. PUBLIC_URL, when it is set, is used instead of the automatic tunnel.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import { WORDS } from '../commands.ts'
import { config } from '../config.ts'
import { tildePath } from '../home.ts'
import { prepareDataDir } from '../local-token.ts'
import { identity } from '../identity.ts'
import { printableLine } from '../terminal.ts'
import { CLOUDFLARED_VERSION, automaticTunnel, download, downloadFor, installedProgram, tunnelDir, tunnelOutdated, turnOff, turnOn } from '../tunnel/program.ts'
import { controlCall, controlToken } from './control-call.ts'

export const TUNNEL_USAGE = [
  `Usage: ${WORDS.run('tunnel')} ${WORDS.optional('--yes')}`,
  `       ${WORDS.run('tunnel', 'status')}`,
  `       ${WORDS.run('tunnel', 'off')}`,
].join('\n')

export type TunnelArgs = { action: 'on'; yes: boolean } | { action: 'off' } | { action: 'status' }

export function tunnelArgs(argv: readonly string[]): TunnelArgs | { problem: string } {
  const [first, ...rest] = argv
  if (first === undefined) return { action: 'on', yes: false }
  if (rest.length) return { problem: 'Too many arguments.' }
  if (first === '--yes' || first === '-y') return { action: 'on', yes: true }
  if (first === 'off' || first === 'status') return { action: first }
  return { problem: `Unknown option ${printableLine(first)}.` }
}

/** What the owner agrees to: what it is, what passes through it, what is run. */
export function whatItIs(program: string): string {
  const d = downloadFor()
  return [
    `${identity.name} joins a meeting through a bot on the internet, which has to reach this computer. The automatic tunnel gives`,
    'this computer a public https address for that: a free quick tunnel from Cloudflare, with no account and no domain.',
    '',
    `  - The voice service opens it each time it starts, with a new address (https://….trycloudflare.com), and closes it when it stops.`,
    "  - Anyone who has the address can open only the bot's page. A meeting's audio also needs that meeting's own key and token,",
    '    which only its bot is given.',
    "  - The bot's page and the meeting's audio pass through Cloudflare, which could read them, as with any tunnel of theirs.",
    '    There is no account, so no data processing agreement covers it: where you need one, use a tunnel of your own account.',
    '  - Cloudflare offers quick tunnels for trying things out, and promises no uptime. If the tunnel ends during a meeting,',
    `    ${identity.name} drops out of it. For meetings that matter, set up a permanent tunnel: ${WORDS.doc('setup')}`,
    "  - Using it means accepting Cloudflare's terms: https://www.cloudflare.com/website-terms/",
    program
      ? `  - It runs the cloudflared that is already on this computer: ${tildePath(program)}`
      : `  - It downloads Cloudflare's program, cloudflared ${CLOUDFLARED_VERSION} (${d?.mb} MB), from github.com/cloudflare/cloudflared into\n    ${tildePath(tunnelDir(config.dataDir))}, and checks that it is the file this version of AgentVoice names.`,
  ].join('\n')
}

async function agreed(): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  // Ctrl-C and Ctrl-D close it with no answer.
  const closed = new Promise<string>(resolve => rl.once('close', () => resolve('')))
  const answer = await Promise.race([rl.question('\nTurn it on? [y/N] ').catch(() => ''), closed])
  rl.close()
  return /^y(es)?$/i.test(answer.trim())
}

async function on(yes: boolean): Promise<number> {
  const program = installedProgram()
  if (!program && !downloadFor()) {
    console.error(`cloudflared is not on this computer, and there is no download for it (${process.platform}, ${process.arch}). Install it, then try again.`)
    return 1
  }
  console.log(whatItIs(program))
  if (!yes) {
    if (!process.stdin.isTTY) {
      console.error(`\nNothing was changed. To turn it on without being asked: ${WORDS.run('tunnel', '--yes')}`)
      return 1
    }
    if (!(await agreed())) {
      console.log('Nothing was changed.')
      return 1
    }
  }
  prepareDataDir(config.dataDir)
  if (!program) console.log(`\nDownloading cloudflared ${CLOUDFLARED_VERSION}…`)
  const use = program || (await download(config.dataDir))
  turnOn(config.dataDir, { program: use, downloaded: program ? '' : CLOUDFLARED_VERSION })
  console.log(`\nThe automatic tunnel is on. Start the voice service, or restart it if it is running: ${WORDS.start}, or ${WORDS.serviceInstall}.`)
  if (config.publicUrl) console.log(`PUBLIC_URL is set in ${WORDS.envFile}, and is used instead: take it out to use the automatic tunnel.`)
  return 0
}

async function status(): Promise<number> {
  const tunnel = automaticTunnel(config.dataDir)
  const access = controlToken()
  const reply = 'problem' in access ? null : await controlCall(access.token, 'GET', '/health', '', 5_000)
  const running = !!reply && !(reply instanceof Error) && reply.status === 200
  const { public_address = '', public_address_problem = '' } = (running ? JSON.parse(reply.body) : {}) as Record<string, string | undefined>
  // What the running service still has open, whatever was changed since it started.
  const still = public_address !== config.publicUrl && /\.trycloudflare\.com$/.test(public_address) && (!tunnel || config.publicUrl)
  const stillOpen = () => still && console.log(printableLine(`The running voice service still has it open, at ${public_address}: restart the service to close it.`))
  if (config.publicUrl) {
    console.log(`PUBLIC_URL is set (${config.publicUrl}), so the automatic tunnel isn't used.`)
    stillOpen()
    return 0
  }
  if (!tunnel) {
    console.log(`The automatic tunnel is off. To turn it on: ${WORDS.run('tunnel')}`)
    stillOpen()
    return 0
  }
  if ('problem' in tunnel) {
    console.log(`${tunnel.problem} To turn it on again: ${WORDS.run('tunnel')}`)
    return 1
  }
  console.log(`The automatic tunnel is on, with ${tildePath(tunnel.program)}.`)
  if (tunnelOutdated(tunnel)) console.log(tunnelOutdated(tunnel))
  if (!running) {
    console.log('The voice service is not running, so there is no address now.')
    return 0
  }
  if (public_address) console.log(printableLine(`The public address now: ${public_address}`))
  if (public_address_problem) console.log(printableLine(public_address_problem))
  if (!public_address && !public_address_problem) console.log('The voice service was started before the tunnel was turned on: restart it.')
  return 0
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = tunnelArgs(argv)
  if ('problem' in args) {
    console.error(`${args.problem}\n${TUNNEL_USAGE}`)
    return 2
  }
  if (args.action === 'status') return status()
  if (args.action === 'off') {
    const was = turnOff(config.dataDir)
    console.log(was ? 'The automatic tunnel is off. Restart the voice service if it is running: it closes the tunnel as it stops.' : 'The automatic tunnel was off already.')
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
