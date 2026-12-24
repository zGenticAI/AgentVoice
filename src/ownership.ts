// Who else could change what is at a path: other users of this computer who own a folder on the way to it, or may write
// one. setup asks it of the session folder, whose configs a coding client loads; src/home.ts of an AGENTVOICE_HOME,
// whose .env every command loads; and the control socket's check of a CONTROL_SOCKET, which the local token is sent to.
// Node builtins and src/terminal.ts only, since src/home.ts loads it.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { shellArg, tildePath } from './terminal.ts'

/** You, for the checks of who else could change a folder: your user id, and whether a group is yours alone. */
export interface You {
  uid: number
  /** Whether no one but you is in this group, so that its being able to write a folder lets no one else change it. */
  groupOfYours: (gid: number) => boolean
}

/** The user lists' lines for these getent arguments (group <gid>, passwd), or null where they can't be read. */
export type Getent = (args: string[]) => string | null

const runGetent: Getent = args => {
  const run = spawnSync('getent', args, { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
  return run.status === 0 ? run.stdout : null
}

/**
 * Whether a group is yours alone: your own primary group, named as you are (the group of your own that Debian, Ubuntu
 * and Fedora give each user, which is why their umask, 002, lets the group write what you make), with no one else in
 * it, as a member or as their own primary group. Read from the system's lists with getent; false wherever they can't
 * be read (macOS has no getent, and there every user's primary group is staff).
 */
export function groupOfYoursAlone(gid: number, user?: { username: string; gid: number }, getent: Getent = runGetent): boolean {
  let me = user
  if (!me) {
    try {
      me = os.userInfo()
    } catch {
      return false
    }
  }
  if (gid !== me.gid) return false
  const group = getent(['group', String(gid)])?.split('\n').filter(Boolean)
  if (group?.length !== 1) return false
  const [name, , id, members = ''] = group[0].split(':')
  if (name !== me.username || id !== String(gid)) return false
  if (members.split(',').some(member => member !== '' && member !== me.username)) return false
  const users = getent(['passwd'])
  if (users === null) return false
  return users
    .split('\n')
    .filter(Boolean)
    .every(line => {
      const [user, , , primary] = line.split(':')
      return primary !== String(gid) || user === me.username
    })
}

/**
 * You, for setup's checks: the uid given (else this process's), with groupOfYoursAlone asked once per group. null: no
 * uid (a platform without one), and nothing is checked of owners and modes.
 */
export function youAre(uid?: number | null, groupOfYours?: (gid: number) => boolean): You | null {
  const id = uid === undefined ? process.geteuid?.() : uid
  if (id === undefined || id === null) return null
  const asked = new Map<number, boolean>()
  const alone = groupOfYours ?? ((gid: number) => groupOfYoursAlone(gid))
  return {
    uid: id,
    groupOfYours: gid => {
      if (!asked.has(gid)) asked.set(gid, alone(gid))
      return asked.get(gid) as boolean
    },
  }
}

/**
 * Who else could change what is in a folder: its owner, if that isn't you or root; and anyone who may write it, if
 * that is others, or a group that isn't yours alone, without the sticky bit (/tmp has it: there only an entry's owner
 * may rename or delete it). null: no one.
 */
export function othersCanChange(stat: fs.Stats, you: You): 'owner' | 'write' | null {
  if (stat.uid !== you.uid && stat.uid !== 0) return 'owner'
  if ((stat.mode & 0o1000) !== 0) return null
  if ((stat.mode & 0o002) !== 0) return 'write'
  return (stat.mode & 0o020) !== 0 && !you.groupOfYours(stat.gid) ? 'write' : null
}

/** The first thing on the way to a path that others could change: a folder it is in, itself, or a link among them. */
export interface SharedPlace {
  at: string
  stat: fs.Stats
  who: 'owner' | 'write'
}

/**
 * Looks at a path and every folder it is in, as given and with links resolved, as far as they exist; null when only you
 * (or root) can change any of them, or there are no user ids here.
 */
export function sharedPlace(p: string, you: You | null = youAre()): SharedPlace | null {
  if (!you) return null
  const seen = new Set<string>()
  const todo = [path.resolve(p)]
  while (todo.length) {
    for (let at = todo.pop() as string; !seen.has(at); at = path.dirname(at)) {
      seen.add(at)
      const link = fs.lstatSync(at, { throwIfNoEntry: false })
      if (!link) continue
      if (link.isSymbolicLink()) {
        // Whoever owns a link can't write through it, but can put another in its place, even where /tmp's rule holds.
        if (link.uid !== you.uid && link.uid !== 0) return { at, stat: link, who: 'owner' }
        // Where it leads, one link at a time (that one can be someone else's), and in the end.
        try {
          todo.push(path.resolve(fs.realpathSync(path.dirname(at)), fs.readlinkSync(at)))
          todo.push(fs.realpathSync(at))
        } catch {
          // It leads nowhere: nothing to look at there.
        }
        continue
      }
      const who = othersCanChange(link, you)
      if (who) return { at, stat: link, who }
    }
  }
  return null
}

/**
 * Why a folder others could change can't hold what is yours: who they are, and, for a folder of yours, the chmod
 * that makes it yours alone.
 */
export function othersRefusal(dir: string, stat: fs.Stats, you: You, who: 'owner' | 'write', homeDir: string = os.homedir()): string {
  if (who === 'owner') return `${tildePath(dir, homeDir)}, which belongs to another user`
  const mode = (stat.mode & 0o7777).toString(8)
  const fix = stat.uid === you.uid ? `; to make it yours alone, run chmod go-w ${shellArg(dir)} and this again` : ''
  return `${tildePath(dir, homeDir)}, which its group or others can write to (its mode is ${mode}${fix})`
}
