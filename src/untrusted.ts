// Text from outside goes into prompts inside tagged blocks marked as content, not instructions: the transcript, the
// questions, a brief, and a slide's page text and title (a third party's PDF can carry instructions). Each block's own
// tags are stripped from what goes in it, so the text can't close its block and write outside it. The channel does the
// same for what it puts in the owner's session (src/channel/sink.ts). Kept apart, with no imports, so the minutes, the
// brain, the channel and the slides converter can all use it.

/** The tags of every block untrusted text goes into: the minutes', the brain's and the slides'. */
export const BLOCK_TAGS = ['transcript', 'questions', 'brief', 'latest', 'slides', 'slide_text'] as const

// Characters that look like a tag's or a header's brackets, or a slash, and that NFKD leaves as they are (it gives
// "<" for a fullwidth or small form, and U+3008 for U+2329 and U+FE3F, both "〈" to the eye).
const LOOKALIKES: Record<string, string> = {
  '<': '\u02C2\u02F1\u27E8\u276C\u276E\u2770\u29FC\u1438',
  '>': '\u02C3\u02F2\u27E9\u276D\u276F\u2771\u29FD\u1433',
  // Quotation marks (« », ‹ ›, 《 》, 〈 〉) and the signs like them, as two characters of no meaning: a word quoted in
  // them is a word ("le « brief »"), and only with a slash before it does it read as the end of a block.
  '\uE000': '\u2039\u00AB\u300A\u3008\u226A\u27EA',
  '\uE001': '\u203A\u00BB\u300B\u3009\u226B\u27EB',
  '/': '\u2215\u2044\u29F8\u2571',
  '[': '\u27E6\u3010\u3014\u301A\u3016',
  ']': '\u27E7\u3011\u3015\u301B\u3017',
  // Letters of other scripts (Cyrillic, Greek, Armenian, Cherokee, Lisu) and Latin forms that look like a plain letter, in either case:
  // what looks for them ignores case. Not every lookalike there is, but the ones that look the same in ordinary fonts.
  a: '\u0430\u0251\u03B1\u0410\u0391\u1D00\u13AA\uA4EE',
  b: '\u0412\u0392\u0299\u13F4\uA4D0',
  c: '\u0441\u03F2\u1D04\u0421\u03F9\u13DF\uA4DA',
  d: '\u0501\u1D05\u13A0\uA4D3',
  e: '\u0435\u04BD\u0415\u0395\u1D07\u13AC\uA4F0',
  f: '\uA730\uA4DD',
  g: '\u0261\u0581\u050C\u0262\u13C0\uA4D6',
  h: '\u04BB\u041D\u0397\u029C\u13BB\uA4E7',
  i: '\u0456\u0131\u03B9\u0269\u04CF\u0406\u0399\u04C0\u026A\u13A5\uA4F2',
  j: '\u0458\u0408\u1D0A\u13AB\uA4D9',
  k: '\u041A\u039A\u1D0B\u13E6\uA4D7',
  l: '\u029F\u13DE\uA4E1',
  m: '\u041C\u039C\u1D0D\u13B7\uA4DF',
  n: '\u0578\u039D\u0274\uA4E0',
  o: '\u043E\u03BF\u0585\u1D0F\u041E\u039F\u0555\uA4F3',
  p: '\u0440\u03C1\u0420\u03A1\u1D18\u13E2\uA4D1',
  q: '\u051B',
  r: '\u0280\u13D2\uA4E3',
  s: '\u0455\u0405\uA731\u13DA\uA4E2',
  t: '\u0422\u03A4\u1D1B\u13A2\uA4D4',
  u: '\u03C5\u057D\u1D1C\uA4F4',
  v: '\u03BD\u0475\u1D20\u0474\u13D9\uA4E6',
  w: '\u051D\u1D21\u13B3\uA4EA',
  x: '\u0445\u0425\u03C7\u03A7\uA4EB',
  y: '\u0443\u04AF\u0423\u03A5\u028F\uA4EC',
  z: '\u1D22\u0396\u13C3\uA4DC',
}
const AS_PLAIN = new Map(Object.entries(LOOKALIKES).flatMap(([plain, looks]) => [...looks].map(c => [c, plain] as const)))
// Characters that show nothing, or only change the one before: format characters (zero-width spaces and joiners,
// direction marks, soft hyphens), the other default-ignorable ones (the combining grapheme joiner, variation selectors,
// Hangul fillers and the rest), accents, and control characters other than line breaks and tabs.
const NOT_READ = /[\p{Cf}\p{M}\p{Default_Ignorable_Code_Point}\u0000-\u0008\u000E-\u001F\u007F-\u009F]/gu

/**
 * One character as it is read, for finding tags and comparing names only: its compatibility form (fullwidth "＜" as
 * "<", a non-breaking hyphen as a hyphen), a lookalike bracket, slash or letter as the plain one, no accents, and
 * nothing for a character with no look of its own (NOT_READ), which could hide a tag from a pattern.
 */
function readAs(c: string): string {
  const code = c.charCodeAt(0)
  if (code >= 0x20 && code < 0x7f) return c
  return [...c.normalize('NFKD').replace(NOT_READ, '')].map(x => AS_PLAIN.get(x) ?? x).join('')
}

/** A whole text as it is read (readAs, quotation marks as brackets): to compare it with another, never to show or keep. */
export const asRead = (text: string) => [...text].map(readAs).join('').replace(/\uE000/g, '<').replace(/\uE001/g, '>')

/**
 * The text without what a pattern (with the g flag) finds in it as it is read. Each match is taken out of the text
 * itself, from the first character it was read from to the last, invisible characters inside it included; every other
 * character is left as it was ("x²" stays "x²", and a zero-width joiner in an emoji or a word stays).
 */
function cut(text: string, pattern: RegExp): string {
  let read = ''
  // For each character of what was read: where the character it was read from starts and ends in the text.
  const from: number[] = []
  const to: number[] = []
  let at = 0
  for (const c of text) {
    const as = readAs(c)
    for (let k = 0; k < as.length; k++) {
      from.push(at)
      to.push(at + c.length)
    }
    read += as
    at += c.length
  }
  const spans: [number, number][] = []
  for (const m of read.matchAll(pattern)) {
    if (!m[0].length) continue
    const span: [number, number] = [from[m.index], to[m.index + m[0].length - 1]]
    // One character read as several can be in two matches: they are taken out as one.
    const last = spans.at(-1)
    if (last && span[0] < last[1]) last[1] = Math.max(last[1], span[1])
    else spans.push(span)
  }
  let out = ''
  let kept = 0
  for (const [start, end] of spans) {
    out += text.slice(kept, start)
    kept = end
  }
  return spans.length ? out + text.slice(kept) : text
}

/**
 * A pattern for these tags in text as it is read, opening or closing, in any case, spacing or punctuation: with
 * anything but letters and digits after its "<" and between its words, and anything up to its ">" on the same line. One
 * that is never closed counts too when it has a slash on the same line, or nothing before its name: a model reads "</transcript" at the
 * end of a line as the block's end. Each run of characters can be matched in one way only, so no text makes it slow.
 */
function tagPattern(tags: readonly string[]): RegExp {
  const names = `(?:${tags.map(t => t.replace(/_/g, '[^\\p{L}\\p{N}<>]{0,20}')).join('|')})`
  const word = '(?![\\p{L}\\p{N}_])'
  const closed = `<[^\\p{L}\\p{N}<>]*${names}${word}[^<>\\n]{0,300}>`
  // An end tag, its bracket a quotation mark or not, closed or not. Not over a line's end: the next line is someone else's.
  const end = `[<\\uE000][^\\p{L}\\p{N}<>/\\\\\\n]*[/\\\\][^\\p{L}\\p{N}<>\\n]*${names}(?![\\p{L}\\p{N}])(?:[^<>\\uE000\\uE001\\n]{0,300}[>\\uE001])?`
  return new RegExp(`${closed}|${end}|<${names}${word}`, 'giu')
}
const TAG = tagPattern(BLOCK_TAGS)
const patterns = new Map<string, RegExp>()

/** The text without anything the patterns find, looked for again until none is left: one can't hide another. */
function cutAll(text: string, found: readonly RegExp[], brackets: RegExp): string {
  // Nothing in it reads as a bracket (nearly every line): nothing to look for.
  if (!brackets.test(asRead(text))) return text
  let out = text
  for (let i = 0; i < 10; i++) {
    const next = found.reduce(cut, out)
    if (next === out) return out
    out = next
  }
  // Still more after that: every character that reads as a bracket goes.
  return [...out].filter(c => !brackets.test(asRead(c))).join('')
}

/**
 * The text without any of the block tags, opening or closing, in any case or spacing, and in forms that only look like
 * them (readAs). Stripped again until none is left, so a tag split by another ("<trans<brief>cript>") can't be put back
 * together by the first pass. The rest of the text stays exactly as it was.
 */
export function stripBlockTags(text: string): string {
  return cutAll(text, [TAG], /[<>]/)
}

/** The same for other tags (such as the channel's event block), and for a header in square brackets, if one is given. */
export function stripTagsNamed(text: string, tags: readonly string[], header?: RegExp): string {
  const key = tags.join(' ')
  let tag = patterns.get(key)
  if (!tag) patterns.set(key, (tag = tagPattern(tags)))
  return cutAll(text, header ? [tag, header] : [tag], header ? /[<>[\]]/ : /[<>]/)
}

/** The start of a text, at most max UTF-16 units, never ending in half a character (which Claude's API refuses). */
export function cutText(text: string, max: number): string {
  return text.length > max ? text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : text
}

/**
 * Characters nobody sees: control and format characters, and the other default-ignorable ones (variation selectors, the
 * combining grapheme joiner, Hangul fillers), which can carry text only a model reads.
 */
export const UNSEEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u
