// What the Teams bot (TEAMS_BOT=own, src/teams/bot.ts) needs on this computer: Microsoft's calling kit, the one part that
// can join a Teams meeting as a guest, and the folder it is kept in. AgentVoice never carries the kit: it comes under
// Microsoft's own licence terms, so npm run teams-bot has the owner read and accept those, and only then downloads it from
// npm, each package checked against the checksum in kit-lock.json, and packs it into the one file the bot's window loads.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { promisify } from 'node:util'
import { WORDS } from '../commands.ts'
import { writePrivate } from '../tunnel/program.ts'

const run = promisify(execFile)

const LOCK = path.join(import.meta.dirname, 'kit-lock.json')
export const KIT_VERSION = '2.0.0'
export const KIT_LICENCE = `https://www.npmjs.com/package/@azure/communication-calling/v/${KIT_VERSION}?activeTab=code`

/** The folder the Teams bot keeps its few files in. */
export const teamsDir = (dataDir: string): string => path.join(dataDir, 'teams')
/** The kit, as the bot's window loads it. Named by version, so a newer AgentVoice asks for its own. */
export const kitFile = (dataDir: string): string => path.join(teamsDir(dataDir), `kit-${KIT_VERSION}.js`)
export const licenceFile = (dataDir: string): string => path.join(teamsDir(dataDir), `kit-${KIT_VERSION}-licence.txt`)
export const profilesDir = (dataDir: string): string => path.join(teamsDir(dataDir), 'profiles')

export const hasKit = (dataDir: string): boolean => fs.existsSync(kitFile(dataDir))

// All the bot's window uses of the kit (public/teams.js).
const ENTRY = `export { CallClient, Features, LocalAudioStream, LocalVideoStream } from '@azure/communication-calling'
export { AzureCommunicationTokenCredential } from '@azure/communication-common'
`
const DOWNLOAD_MS = 10 * 60_000

/** npm's own reason for a failure, in a line. */
const npmProblem = (err: unknown): string => {
  const { stderr = '', message = '' } = err as { stderr?: string; message?: string }
  const lines = `${stderr}\n${message}`.split('\n').map(l => l.replace(/^npm (error|ERR!)\s*/, '').trim())
  return (lines.find(l => l && !/^(code|syscall|errno) /.test(l)) ?? 'npm failed').slice(0, 300)
}

/** Downloads the kit, and packs it for the bot's window. Only once the owner has accepted Microsoft's terms (src/cli/teams-bot.ts). */
export async function installKit(dataDir: string): Promise<void> {
  const dir = teamsDir(dataDir)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  // Of a download that was stopped with Ctrl-C.
  for (const file of fs.readdirSync(dir)) if (file.startsWith('download-')) fs.rmSync(path.join(dir, file), { recursive: true, force: true })
  const work = fs.mkdtempSync(path.join(dir, 'download-'))
  try {
    const lock = fs.readFileSync(LOCK, 'utf8')
    const { name, dependencies } = (JSON.parse(lock) as { packages: Record<string, { name: string; dependencies: object }> }).packages['']
    fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name, private: true, dependencies }))
    fs.writeFileSync(path.join(work, 'package-lock.json'), lock)
    // ci: exactly the packages of the lock file, each checked against its checksum there. None of their scripts are run.
    await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: work, timeout: DOWNLOAD_MS, maxBuffer: 16 * 1024 * 1024 }).catch(err => {
      throw new Error(`Microsoft's kit could not be downloaded from npm: ${npmProblem(err)}`)
    })
    // esbuild comes with tsx, which runs AgentVoice itself.
    const { build } = createRequire(createRequire(import.meta.url).resolve('tsx/package.json'))('esbuild') as {
      build(options: object): Promise<{ outputFiles: { text: string }[] }>
    }
    const { outputFiles } = await build({
      stdin: { contents: ENTRY, resolveDir: work },
      absWorkingDir: work,
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      target: 'chrome130',
      logLevel: 'silent',
      define: { global: 'globalThis' },
    })
    fs.copyFileSync(path.join(work, 'node_modules/@azure/communication-calling/LICENSE'), licenceFile(dataDir))
    writePrivate(kitFile(dataDir), outputFiles[0].text)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
  // An earlier version's.
  for (const file of fs.readdirSync(dir)) if (/^kit-.*\.(js|txt)$/.test(file) && !file.startsWith(`kit-${KIT_VERSION}`)) fs.rmSync(path.join(dir, file), { force: true })
}

/** Deletes the kit. Returns whether there was one. */
export function removeKit(dataDir: string): boolean {
  const was = hasKit(dataDir)
  fs.rmSync(teamsDir(dataDir), { recursive: true, force: true })
  return was
}

export const KIT_MISSING = `Microsoft's calling kit is not on this computer: run ${WORDS.run('teams-bot')} once, which downloads it.`
