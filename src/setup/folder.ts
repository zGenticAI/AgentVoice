// The session folder agentvoice setup makes for a coding client: the folder you start Claude Code, Codex or OpenCode in
// for meetings. What it holds is within the meeting-assistant's reach (Claude Code reads it without asking, Codex's
// commands may write it), and meeting text reaching the agent is the main risk, so setup takes only a folder made for
// it: one that isn't there yet, an empty one, or one it set up before for this AgentVoice folder. Never your home
// folder, your AgentVoice folder (Codex leaves placeholder files for the paths it may not read in the folders it may
// write, and a placeholder local-token would stop the voice service), the package's folder, a clone, or a folder in
// another Git repository (the client would take the whole repository as the project). And it must be yours, in folders
// only you or root can change: anyone else who can change it could replace the floor and the configs setup writes there,
// which the client loads when it starts in it (an empty one of yours is made 0700, as a new one is). A folder your own
// group can write counts as yours alone when no one else is in that group (the group of your own that Ubuntu and Fedora
// give each user, with a umask of 002); for any other, setup names the chmod that makes a folder of yours yours alone.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CLONE_SETUP } from '../commands.ts'
import { PACKAGE_NAME, isWithin, realPath, tildePath } from '../home.ts'
import { CLIENT_NAMES } from '../channel/client-text.ts'
import { othersCanChange, othersRefusal, youAre } from '../ownership.ts'
import { CONTROL, shellArg } from '../terminal.ts'
import { type Client, MANIFEST, type Manifest, SetupError, isKnown, readManifest, sameFolder, sessionExample } from './files.ts'

export { sessionExample }

/** The characters Claude Code's rules (and Codex's, OpenCode's) read as a pattern, not as part of a path. */
export const GLOB = /[*?[\]{}()]/

/** "~" and "~/x" as the home folder; anything else as given. */
export function expandHome(p: string, homeDir: string = os.homedir()): string {
  return p === '~' ? homeDir : p.startsWith('~/') ? path.join(homeDir, p.slice(2)) : p
}

/** The session folder: the one given (else the current one), "~" expanded, links resolved as far as it exists. */
export function sessionFolder(given: string | undefined, cwd: string = process.cwd(), homeDir: string = os.homedir()): string {
  return realPath(path.resolve(cwd, expandHome(given ?? '.', homeDir)))
}

/** The program a command name runs, found on PATH as a shell finds it, or null. */
export function onPath(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const file = path.join(dir, command)
    try {
      const stat = fs.statSync(file)
      if (stat.isFile()) {
        fs.accessSync(file, fs.constants.X_OK)
        return file
      }
    } catch {
      // Not there, or not one it can run: the next folder.
    }
  }
  return null
}

/** git's environment for setup's own calls: none of a GIT_DIR or GIT_WORK_TREE the shell may carry, which would point it elsewhere. */
export function gitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean = { ...env }
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete clean[name]
  return clean
}

/** The nearest folder of this path that exists. */
function nearestExisting(p: string): string {
  let at = path.resolve(p)
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at)
  return at
}

/** The top of the Git work tree this path is in (as far as it exists), or null if it is in none. */
export function gitTopLevel(p: string): string | null {
  const run = spawnSync('git', ['-C', nearestExisting(p), 'rev-parse', '--show-toplevel'], { encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'] })
  const top = run.status === 0 ? run.stdout.trim() : ''
  return top ? realPath(top) : null
}

/** Whether a folder is a clone of AgentVoice (or a copy of one): its package.json and the channel's code. */
export function isAgentVoiceClone(folder: string): boolean {
  try {
    const name = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8')).name
    return (name === 'agent-voice' || name === PACKAGE_NAME) && fs.existsSync(path.join(folder, 'src/channel/server.ts'))
  } catch {
    return false
  }
}

export interface FolderCheck {
  /** The session folder (links resolved). */
  folder: string
  client: Client
  /** The AgentVoice folder, its data folder (config.dataDir) and the package's folder. */
  ownerDir: string
  dataDir: string
  packageDir: string
  homeDir?: string
  /** Your user id: process.geteuid's unless given; null for none (a platform without one): nothing is checked of owners and modes. */
  uid?: number | null
  /** Whether no one but you is in a group (groupOfYoursAlone, from the system's lists, unless given). */
  groupOfYours?: (gid: number) => boolean
  /** Whether a record in the folder is of one setup made (isKnown's, unless given). */
  known?: (manifest: Manifest) => boolean
  /** --known-folder: you say setup made the folder, which the list doesn't have. */
  sayKnown?: boolean
}

/**
 * Checks the session folder as setup takes it, and throws SetupError saying why one can't be used. Returns whether it
 * is there, and the record of an earlier setup there for this AgentVoice folder.
 */
export function checkSessionFolder({ folder, client, ownerDir, dataDir, packageDir, homeDir = os.homedir(), uid, groupOfYours, known = m => isKnown(m, ownerDir), sayKnown = false }: FolderCheck): { exists: boolean; manifest: Manifest | null } {
  const you = youAre(uid, groupOfYours)
  const shown = tildePath(folder, homeDir)
  const example = sessionExample(client)
  for (const [what, p] of [['The session folder', folder], ['Your AgentVoice folder', ownerDir], ['The data folder', dataDir]] as const) {
    if (CONTROL.test(p)) throw new SetupError(`${what} (${JSON.stringify(p)}) has a control character in its path, which can't go into a client's config: use a folder without one.`)
  }
  const real = realPath(folder)
  if (real === path.parse(real).root || real === realPath(homeDir)) {
    throw new SetupError(`${shown} is ${real === path.parse(real).root ? 'your whole disk' : 'your home folder'}. Make a folder for your meeting sessions and run this in it, for example: ${example}`)
  }
  for (const [name, dir] of [['your AgentVoice folder', ownerDir], ['its data folder', dataDir]] as const) {
    if (isWithin(folder, dir) || isWithin(dir, folder)) {
      throw new SetupError(
        `${shown} is ${isWithin(folder, dir) ? (sameFolder(folder, dir) ? name : `inside ${name}`) : `a folder that holds ${name}`} (${tildePath(dir, homeDir)}). ` +
          'Your coding client must start somewhere else: Codex lets its commands write the folder it starts in, and leaves ' +
          'placeholder files there for the ones it may not read; and the meeting-assistant would have that folder (your ' +
          `keys, the local token, the transcripts) within its reach. Make a folder of its own for your meeting sessions, for example: ${example}`,
      )
    }
  }
  if (isWithin(folder, packageDir)) {
    throw new SetupError(`${shown} is inside the installed package (${packageDir}), which npm replaces on every upgrade. Make a folder for your meeting sessions, for example: ${example}`)
  }
  // The folder must be yours, and every folder it is in one that only you (or root) can change: whoever else can could
  // rename yours away and put one of their own in its place, or change the floor and the configs setup writes in it,
  // which your coding client loads when it starts there. (A clone's session folder is the clone itself.)
  if (you) {
    const own = fs.lstatSync(folder, { throwIfNoEntry: false })
    if (own?.isDirectory() && own.uid !== you.uid) {
      throw new SetupError(
        `${shown} belongs to another user, who could change the floor and the client configs setup writes there. ` +
          `Make a folder of your own for your meeting sessions, for example: ${example}`,
      )
    }
    for (let dir = path.dirname(real); ; dir = path.dirname(dir)) {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
      const who = stat ? othersCanChange(stat, you) : null
      if (stat && who) {
        throw new SetupError(
          `${shown} is in ${othersRefusal(dir, stat, you, who, homeDir)}, so they could put a folder of their own in its place, ` +
            `with other client configs. Make the session folder where only you can change it, for example: ${example}`,
        )
      }
      if (path.dirname(dir) === dir) break
    }
  }
  if (isAgentVoiceClone(folder)) throw new SetupError(`${shown} is a clone of AgentVoice: ${CLONE_SETUP}.`)
  const top = gitTopLevel(folder)
  if (top !== null && !sameFolder(top, folder)) {
    throw new SetupError(
      `${shown} is inside the Git repository ${tildePath(top, homeDir)}, and your coding client would take that whole ` +
        `repository as the project. Make the session folder outside it, for example: ${example}`,
    )
  }
  for (const [what, p] of [['Your AgentVoice folder', ownerDir], ['The data folder', dataDir]] as const) {
    if (GLOB.test(p)) {
      throw new SetupError(
        `${what} (${p}) has one of * ? [ ] { } ( ) in its path, which the clients' rules read as a pattern, so the rules ` +
          'setup writes for it would match other files: give AgentVoice a folder without them (AGENTVOICE_HOME, or ALEX_DATA_DIR for the data folder).',
      )
    }
  }

  const stat = fs.statSync(folder, { throwIfNoEntry: false })
  if (!stat) return { exists: false, manifest: null }
  if (!stat.isDirectory()) throw new SetupError(`${shown} is a file, not a folder. Make a folder for your meeting sessions, for example: ${example}`)
  const empty = () => fs.readdirSync(folder).every(name => name === '.DS_Store')
  if (empty()) {
    // An empty folder of yours (mkdir under a umask of 002 makes it group-writable): made 0700, as setup makes a new
    // one, and looked at again, so that nothing put in it before then is taken.
    if ((stat.mode & 0o077) !== 0) {
      fs.chmodSync(folder, 0o700)
      if (empty()) return { exists: true, manifest: null }
    } else return { exists: true, manifest: null }
  }
  const manifest = readManifest(folder)
  if (manifest && sameFolder(manifest.home, ownerDir)) {
    if (you && othersCanChange(stat, you)) {
      throw new SetupError(
        `${shown} can be written by its group or others (its mode is ${(stat.mode & 0o777).toString(8)}), so the floor and the client ` +
          `configs setup wrote there may have been changed. Check what is in it, then run chmod 700 ${shellArg(folder)} ` +
          `and this again; or set up a new, empty folder, for example: ${example}`,
      )
    }
    // The record is a file like any other, which a repository you cloned or an archive you unpacked can hold, with
    // settings (hooks, allowed commands) that setup would keep: only the list in your AgentVoice folder says setup made it.
    if (!sayKnown && !known(manifest)) {
      throw new SetupError(
        `${shown} has a record of agentvoice setup, but isn't on your AgentVoice folder's list of the folders setup made. ` +
          'If it came from somewhere else (a repository, an archive), don\'t start a coding client in it: its settings can run commands. ' +
          'If you made it yourself with agentvoice setup 0.4.0 or earlier, which kept no list, look at the settings in it ' +
          `(.claude/, .codex/ and .opencode/), then run this again with --known-folder. Or set up a new, empty folder, for example: ${example}`,
      )
    }
    // Codex lets its commands write the folder it starts in, the other clients' settings, agent and channel command there
    // included: they would load what a command left. So Codex has a folder of its own.
    const others = (Object.keys(manifest.clients) as Client[]).filter(other => other !== client && (other === 'codex' || client === 'codex'))
    if (others.length) {
      throw new SetupError(
        `${shown} is set up for ${others.map(other => CLIENT_NAMES[other]).join(' and ')}, and Codex can't share a folder with another client: its commands can ` +
          `write the folder it starts in, and so change what the other one is told it may do. Give ${CLIENT_NAMES[client]} a folder of its own, for example: ${example}`,
      )
    }
    return { exists: true, manifest }
  }
  if (manifest) {
    throw new SetupError(
      `${shown} was set up for another AgentVoice folder, ${tildePath(manifest.home, homeDir)} (its ${MANIFEST}), not ${tildePath(ownerDir, homeDir)}. ` +
        `Set up a new, empty folder for this one, for example: ${example}`,
    )
  }
  throw new SetupError(
    `${shown} already holds files that agentvoice setup didn't make. The folder you start your coding client in for ` +
      'meetings gives the meeting-assistant its reach (Claude Code reads it without asking, Codex may write it), so setup ' +
      `takes a new, empty folder: ${example}`,
  )
}

/** Makes the session folder a Git repository of its own, if it isn't one: each client then takes it as the project's root. */
export function gitInit(folder: string): boolean {
  if (fs.existsSync(path.join(folder, '.git'))) return false
  const run = spawnSync('git', ['-C', folder, 'init', '-q'], { encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
  if (run.status !== 0) throw new SetupError(`git init in ${tildePath(folder)} failed: ${(run.stderr || run.stdout).trim() || `exit ${run.status}`}`)
  return true
}
