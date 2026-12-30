// Cloudflare's tunnel program (cloudflared) for the automatic tunnel, and whether the owner has turned that tunnel on.
// It is off until the owner says yes once to agentvoice tunnel (npm run tunnel in a clone): the yes is kept in
// data/tunnel/automatic.json with the program it was given for, since the installed service has no terminal to ask in.
// A cloudflared that is already on this computer is used as it is. Otherwise one version, pinned here, is downloaded
// from Cloudflare's own releases, and kept only if it is byte for byte the file this version of AgentVoice names.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { WORDS } from '../commands.ts'

const run = promisify(execFile)

export const CLOUDFLARED_VERSION = '2026.12.2'
const RELEASES = 'https://github.com/cloudflare/cloudflared/releases/download'

interface Download {
  file: string
  /** SHA-256 of the file as downloaded. */
  sha256: string
  /** SHA-256 of the program itself: what Cloudflare's release notes give. For Linux the file is the program. */
  program: string
  /** Its size, for the question (MB). */
  mb: number
}

// To move to another version: take each program's hash from Cloudflare's release notes, and the archives' from the files.
export const DOWNLOADS: Readonly<Record<string, Download>> = {
  'linux-x64': {
    file: 'cloudflared-linux-amd64',
    sha256: '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2',
    program: '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2',
    mb: 41,
  },
  'linux-arm64': {
    file: 'cloudflared-linux-arm64',
    sha256: '4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947',
    program: '4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947',
    mb: 38,
  },
  'darwin-x64': {
    file: 'cloudflared-darwin-amd64.tgz',
    sha256: 'f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97',
    program: '9baf2bba0c2d8e7cf4e78e7a452cd69a045d4c02d4b46e2267d2bb8e5230bbe7',
    mb: 22,
  },
  'darwin-arm64': {
    file: 'cloudflared-darwin-arm64.tgz',
    sha256: '9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3',
    program: 'fc141a98e7ea45a691b9c5b72fde614b1e5f17bf4ae3e499084a8da6d6595082',
    mb: 20,
  },
}

/** The download for a computer, or undefined where there is none (its owner installs cloudflared then). */
export const downloadFor = (platform: string = process.platform, arch: string = process.arch): Download | undefined =>
  Object.hasOwn(DOWNLOADS, `${platform}-${arch}`) ? DOWNLOADS[`${platform}-${arch}`] : undefined

export const downloadUrl = (d: Download): string => `${RELEASES}/${CLOUDFLARED_VERSION}/${d.file}`

/** The folder the automatic tunnel keeps its few files in. */
export const tunnelDir = (dataDir: string): string => path.join(dataDir, 'tunnel')
const settingFile = (dataDir: string): string => path.join(tunnelDir(dataDir), 'automatic.json')

export interface AutomaticTunnel {
  /** The program's absolute path. */
  program: string
  /** The version downloaded, or '' for one that was on this computer already. */
  downloaded: string
}

/** The automatic tunnel's setting: null while it is off, a problem when it is on and can't be used. */
export function automaticTunnel(dataDir: string): AutomaticTunnel | { problem: string } | null {
  let text: string
  try {
    text = fs.readFileSync(settingFile(dataDir), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    return { problem: `The automatic tunnel's setting can't be read (${(err as NodeJS.ErrnoException).code ?? 'error'}).` }
  }
  let saved: Partial<AutomaticTunnel> | null
  try {
    saved = JSON.parse(text) as Partial<AutomaticTunnel> | null
  } catch {
    saved = null
  }
  const program = saved?.program
  if (typeof program !== 'string' || !path.isAbsolute(program)) return { problem: "The automatic tunnel's setting is damaged." }
  if (!isProgram(program)) return { problem: `The automatic tunnel's program is not there any more (${program}).` }
  return { program, downloaded: typeof saved?.downloaded === 'string' ? saved.downloaded : '' }
}

/** Makes the tunnel's folder, which only you can open. */
export function prepareTunnelDir(dataDir: string): string {
  const dir = tunnelDir(dataDir)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  return dir
}

/** Turns the automatic tunnel on, with this program. */
export function turnOn(dataDir: string, tunnel: AutomaticTunnel): void {
  prepareTunnelDir(dataDir)
  writePrivate(settingFile(dataDir), `${JSON.stringify(tunnel, null, 2)}\n`)
}

/** What to do about a cloudflared that an earlier version of AgentVoice downloaded, or ''. It never updates itself. */
export function tunnelOutdated({ downloaded }: AutomaticTunnel): string {
  return downloaded && downloaded !== CLOUDFLARED_VERSION
    ? `This version of AgentVoice names a newer cloudflared (${CLOUDFLARED_VERSION}, not ${downloaded}): run ${WORDS.run('tunnel')} again to download it.`
    : ''
}

/** Turns it off. The downloaded program stays, for the next time. Returns whether it was on. */
export function turnOff(dataDir: string): boolean {
  const was = fs.existsSync(settingFile(dataDir))
  fs.rmSync(settingFile(dataDir), { force: true })
  return was
}

export function writePrivate(file: string, text: string): void {
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.chmodSync(tmp, 0o600) // the mode applies only when the file is made
  fs.renameSync(tmp, file)
}

function isProgram(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

// Where Homebrew and Cloudflare's packages put it, for a PATH that leaves them out.
const USUAL_PLACES = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/home/linuxbrew/.linuxbrew/bin']

/**
 * A cloudflared already on this computer, or ''. Only from absolute folders of PATH, and never a node_modules one, which
 * npm run puts first: a package there isn't one the owner installed as a program.
 */
export function installedProgram(env: NodeJS.ProcessEnv = process.env, usual: readonly string[] = USUAL_PLACES): string {
  const folders = [...(env.PATH ?? '').split(path.delimiter), ...usual]
  for (const folder of folders) {
    if (!path.isAbsolute(folder) || folder.split(path.sep).includes('node_modules')) continue
    const file = path.join(folder, 'cloudflared')
    if (isProgram(file)) return file
  }
  return ''
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const DOWNLOAD_MS = 5 * 60_000

/**
 * Downloads the pinned cloudflared into the tunnel's folder, and returns its path. Nothing of it is kept or run unless
 * the file, and the program in it, are the ones named above.
 */
export async function download(
  dataDir: string,
  { which = downloadFor(), fetch: get = fetch }: { which?: Download; fetch?: typeof fetch } = {},
): Promise<string> {
  if (!which) throw new Error(`There is no download for this computer (${process.platform}, ${process.arch}).`)
  const dir = prepareTunnelDir(dataDir)
  const file = path.join(dir, `cloudflared-${CLOUDFLARED_VERSION}`)
  // Downloaded before, and still the same.
  if (isProgram(file) && sha256(fs.readFileSync(file)) === which.program) return file
  let bytes: Uint8Array
  try {
    const res = await get(downloadUrl(which), { signal: AbortSignal.timeout(DOWNLOAD_MS) })
    if (!res.ok) throw new Error(`the answer was ${res.status}`)
    bytes = new Uint8Array(await res.arrayBuffer())
  } catch (err) {
    const cause = (err as { cause?: { code?: unknown } }).cause?.code
    throw new Error(`cloudflared could not be downloaded from github.com: ${typeof cause === 'string' ? cause : (err as Error).message}.`)
  }
  const wrong = 'The downloaded file is not the cloudflared this version of AgentVoice names (its checksum differs), so it was thrown away.'
  if (sha256(bytes) !== which.sha256) throw new Error(wrong)
  const work = fs.mkdtempSync(path.join(dir, 'download-'))
  try {
    let program = path.join(work, 'cloudflared')
    if (which.file.endsWith('.tgz')) {
      const archive = path.join(work, 'archive.tgz')
      fs.writeFileSync(archive, bytes, { mode: 0o600 })
      const out = path.join(work, 'out')
      fs.mkdirSync(out)
      await run('tar', ['-xzf', archive, '-C', out, 'cloudflared'])
      program = path.join(out, 'cloudflared')
      if (sha256(fs.readFileSync(program)) !== which.program) throw new Error(wrong)
    } else {
      fs.writeFileSync(program, bytes)
    }
    fs.chmodSync(program, 0o700)
    fs.renameSync(program, file)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
  return file
}
