// What of a model's text is its answer. A model behind an OpenAI-compatible endpoint can write two things into the text
// that Claude never does: its thinking ("<think>…</think>"), and a tool call the server didn't recognise as one
// ('<tool_call>{"name": …}'). Said aloud in a meeting, the first could tell people what the brief keeps from them. So
// neither is ever passed on: thinking is dropped, and a tool call written as text is made one.

/** A tool call as the reply has it. */
export interface ToolCall {
  name: string
  input: Record<string, unknown>
}

// How models mark their thinking, where the server they run on leaves that in the text: most as <think>, Mistral's as
// [THINK], Cohere's as <|START_THINKING|>, Google's Gemma and OpenAI's gpt-oss as a channel beside the "final" one.
const THINKING = '(?:seed:)?(?:think|thinking|thought|reasoning)'
const OPENS = new RegExp(`<${THINKING}>|\\[THINK\\]|<\\|START_THINKING\\|>|<\\|channel>|<\\|channel\\|>(?:analysis|commentary)`, 'i')
const CLOSES = new RegExp(`</${THINKING}>|\\[/THINK\\]|<\\|END_THINKING\\|>|<channel\\|>|<\\|channel\\|>final[^<]{0,20}<\\|message\\|>`, 'i')
const CALL = /<(?:[a-z]+:)?tool_calls?>|<｜DSML|<function[=_]|<\|tool|<tool_|<｜tool|\[TOOL_(?:REQUEST|CALLS)\]|<\|python_tag\|>/i
// Any other mark of a model's own, such as <|im_end|>: never a word of the answer.
const MARK = /<\|(?!channel)[a-z_]{1,30}\|>/i
// The start of any of those, at the end of what has come so far: wait for the rest of it.
const MAY_OPEN = /(?:<\|channel\|>[a-z]{0,12}(?:<\|?[a-z]{0,8}\|?)?|<[|｜/]?[a-z_:]{0,30}[|｜]?|\[\/?[A-Z_]{0,14})$/i
/** Longer than any mark that ends the thinking. */
const LONGEST_END = 60

/** Splits a reply's text, as it streams, into what may be passed on and what may not. */
export class AnswerText {
  /** Everything passed on so far. */
  text = ''
  /** Its thinking came with an end and no beginning (some servers leave the beginning out), so some of it was passed on. */
  leaked = false
  private waiting = ''
  private held = ''
  private mode: 'answer' | 'thinking' | 'held' = 'answer'

  /** tools: the names of the tools the request offered. Without any, nothing is taken for a call. */
  constructor(private readonly tools: readonly string[] = []) {}

  /** What of the text may be passed on now. */
  push(delta: string): string {
    this.waiting += delta
    const before = this.text.trim()
    let out = ''
    for (;;) {
      if (this.mode === 'held') {
        this.held += this.waiting
        this.waiting = ''
        return out
      }
      if (this.mode === 'thinking') {
        const end = CLOSES.exec(this.waiting)
        if (!end) {
          this.waiting = this.waiting.slice(-LONGEST_END)
          return out
        }
        this.waiting = this.waiting.slice(end.index + end[0].length)
        this.mode = 'answer'
        continue
      }
      // Nothing of the answer has come yet: no blank lines before it, and one that starts as code or JSON is a tool call
      // until it turns out not to be. So is one that starts with a tool's name. What is said in a meeting starts with neither.
      if (!this.text && !out) {
        this.waiting = this.waiting.trimStart()
        if (this.tools.length && (/^(?:[{]|\[\s*[{]|```)/.test(this.waiting) || this.tools.some(tool => this.waiting.startsWith(tool)))) {
          this.mode = 'held'
          continue
        }
        if (this.tools.length && (/^(?:`{1,2}|\[\s*)$/.test(this.waiting) || this.tools.some(tool => tool.startsWith(this.waiting)))) return out
      }
      const marks = [OPENS, CLOSES, ...(this.tools.length ? [CALL] : []), MARK]
      const [found] = marks.map(mark => mark.exec(this.waiting)).filter(m => m !== null).sort((a, b) => a.index - b.index)
      if (!found) {
        const wait = MAY_OPEN.exec(this.waiting)?.index ?? this.waiting.length
        out += this.pass(this.waiting.slice(0, wait))
        this.waiting = this.waiting.slice(wait)
        return out
      }
      out += this.pass(this.waiting.slice(0, found.index))
      if (this.tools.length && CALL.test(found[0])) {
        this.waiting = this.waiting.slice(found.index)
        this.mode = 'held'
        continue
      }
      this.waiting = this.waiting.slice(found.index + found[0].length)
      if (OPENS.test(found[0])) this.mode = 'thinking'
      else if (CLOSES.test(found[0])) {
        this.leaked ||= before !== ''
        // All of it so far was thinking.
        this.text = ''
        out = ''
      }
    }
  }

  /** The text has ended: the last of what may be passed on, and the tool calls that were written in it. */
  end(): { text: string; calls: ToolCall[] } {
    if (this.mode === 'thinking') return { text: '', calls: [] }
    if (this.mode === 'answer') {
      const text = this.pass(this.waiting)
      this.waiting = ''
      return { text, calls: [] }
    }
    const calls = writtenCalls(this.held, this.tools)
    // A code block after all: an answer, if an odd one.
    return { text: !calls.length && this.held.startsWith('```') ? this.pass(this.held) : '', calls }
  }

  private pass(text: string): string {
    this.text += text
    return text
  }
}

/** The calls of known tools in text that was meant as a tool call, in the ways models write them. */
export function writtenCalls(held: string, tools: readonly string[]): ToolCall[] {
  const calls: ToolCall[] = []
  // <function=name><parameter=key>value</parameter></function>
  for (const [, name, body] of held.matchAll(/<function=([\w-]{1,64})>([\s\S]*?)(?:<\/function>|$)/g)) {
    const input = Object.fromEntries([...body.matchAll(/<parameter=([\w-]{1,64})>([\s\S]*?)<\/parameter>/g)].map(([, key, value]) => [key, value.trim()]))
    if (tools.includes(name)) calls.push({ name, input })
  }
  // <invoke name="name"><parameter name="key">value</parameter></invoke>, with "｜DSML｜" before each word in DeepSeek's.
  for (const [, name, body] of held.replaceAll('｜DSML｜', '').matchAll(/<invoke name="([\w-]{1,64})">([\s\S]*?)(?:<\/invoke>|$)/g)) {
    const input = Object.fromEntries([...body.matchAll(/<parameter name="([\w-]{1,64})"[^>]{0,40}>([\s\S]*?)<\/parameter>/g)].map(([, key, value]) => [key, value.trim()]))
    if (tools.includes(name)) calls.push({ name, input })
  }
  if (calls.length) return calls
  for (const value of jsonIn(held)) {
    for (const call of Array.isArray(value) ? value : [value]) {
      if (!isObject(call)) continue
      const inner = isObject(call.function) ? call.function : call
      if (typeof inner.name === 'string' && tools.includes(inner.name)) calls.push({ name: inner.name, input: toolInput(inner.arguments ?? inner.parameters) })
      else {
        // name{"key": …}, with the name outside.
        const name = tools.find(tool => held.includes(tool))
        if (name && inner.name === undefined) calls.push({ name, input: call })
      }
    }
  }
  return calls
}

/** A tool's input, which providers send as JSON text or as the object itself. {} when it is neither. */
export function toolInput(value: unknown): Record<string, unknown> {
  if (isObject(value)) return value
  if (typeof value !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Each outermost JSON object or list in the text. */
function jsonIn(text: string): unknown[] {
  const found: unknown[] = []
  let depth = 0
  let from = 0
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '\\') i++
      else if (c === '"') quoted = false
    } else if (c === '"' && depth) quoted = true
    // A list on its own only when it holds objects: "[TOOL_REQUEST]" is none.
    else if (c === '{' || (c === '[' && (depth || /^\[\s*[{]/.test(text.slice(i, i + 20))))) {
      if (!depth++) from = i
    } else if ((c === '}' || c === ']') && depth && !--depth) {
      try {
        found.push(JSON.parse(text.slice(from, i + 1)))
      } catch {
        // Not JSON after all.
      }
    }
  }
  return found
}
