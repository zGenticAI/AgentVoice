// What AgentVoice prints in your terminal: text it didn't write itself (a file's name, a script's heading, a record in
// the folder you are in) as characters only, and paths in a command you may paste, quoted so a shell takes them as
// they are. No imports but Node's own: src/home.ts and the slide converter's parent load it.
import os from 'node:os'
import path from 'node:path'

/** A control character, or a line break of Unicode's: no path with one goes into a config (it would end a TOML or unit line). */
export const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

// Control characters (an escape sequence starts with one), and the format characters that reorder or hide text. The two
// joiners stay: names in several scripts, and some emoji, need them.
const UNPRINTABLE = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\u2028\u2029]/gu

const escaped = (c: string) => {
  const code = c.codePointAt(0) as number
  return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`
}

/** One line for the terminal, each character it might act on shown as \u001b and the like, line breaks and tabs too. */
export const printableLine = (text: string): string => text.replace(UNPRINTABLE, escaped)

/** Text for the terminal, the same way, but its line breaks and tabs kept. */
export const printable = (text: string): string => text.replace(UNPRINTABLE, c => (c === '\n' || c === '\t' ? c : escaped(c)))

/** A path as a shell takes it: as it is when nothing in it means anything to one, else in single quotes. */
export function shellArg(p: string): string {
  // A name that starts with "-" would be read as an option.
  const file = p.startsWith('-') ? `./${p}` : p
  return /^(?:~\/)?[\w@%+=:,./-]+$/.test(file) ? file : `'${file.replace(/'/g, "'\\''")}'`
}

/** A path in a command, short: ~/... unless it needs quotes, which "~" can't be in. */
export function shellPath(p: string, home = os.homedir()): string {
  const short = shellArg(tildePath(p, home))
  return short.startsWith("'") ? shellArg(p) : short
}

/** A path as people read it: the home folder as "~" (for messages; never for files that are written). */
export function tildePath(file: string, home = os.homedir()): string {
  const rel = path.relative(home, file)
  if (rel === '') return '~'
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return file
  return `~/${rel}${file.endsWith(path.sep) ? path.sep : ''}`
}

/** Replaces every secret in a text with [key]: nothing printed or written may hold one, whoever wrote it. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) if (secret && secret.length >= 4) out = out.split(secret).join('[key]')
  return out
}
