// The model that answers, as src/brain/brain.ts, src/minutes.ts and npm run check ask it. The request and the reply have
// the shape of Anthropic's Messages API, or the small part of it they use: Claude gets the request as it is written, and
// any other provider through one translation (src/models/compatible.ts). So a new kind of provider is one file with a
// ModelClient, and one line in modelClient below.
import Anthropic from '@anthropic-ai/sdk'
import { isThisComputer } from '../addresses.ts'
import { config, keyBroken, required } from '../config.ts'
import { keepingOpen } from '../live-fetch.ts'
import { CompatibleClient, ModelError } from './compatible.ts'

export type Request = Pick<Anthropic.MessageCreateParamsNonStreaming, 'model' | 'max_tokens' | 'system' | 'messages' | 'tools' | 'tool_choice' | 'thinking' | 'output_config'>

export type Reply = Pick<Anthropic.Message, 'content' | 'stop_reason'> & Partial<Pick<Anthropic.Message, 'stop_details'>> & {
  /** cache_read_input_tokens: only where the provider says how much of the request it had cached. */
  usage?: { cache_read_input_tokens?: number | null }
}

export interface RequestOptions {
  signal?: AbortSignal
  /** How long the reply may take to begin (ms), each time it is asked for. */
  timeout?: number
  /** How often a request that failed for a passing reason is made again: twice unless given. */
  maxRetries?: number
}

export interface ReplyStream {
  /** Called with each piece of the reply's text as it comes. */
  on(event: 'text', listener: (delta: string) => void): unknown
  /** The whole reply, or why there is none: a stream reports no error in any other way. */
  finalMessage(): Promise<Reply>
}

export interface ModelClient {
  messages: {
    create(body: Request, options?: RequestOptions): PromiseLike<Reply>
    stream(body: Request, options?: RequestOptions): ReplyStream
  }
}

/** The client for the provider .env names (MODEL_PROVIDER): Claude's own SDK unless it names another. fetch: Node's unless given. */
export function modelClient(opts: { fetch?: typeof fetch } = {}): ModelClient {
  const { provider, label, baseUrl, local, needsKey } = config.models
  if (provider === 'anthropic') return new Anthropic(opts)
  // Never through a proxy to this computer (NODE_USE_ENV_PROXY): the words would leave it, or reach another one's localhost.
  const direct = URL.canParse(baseUrl) && isThisComputer(new URL(baseUrl).hostname)
  return new CompatibleClient({ label, baseUrl, local, fetch: direct ? keepingOpen() : opts.fetch, key: () => modelKey(needsKey), newer: provider === 'openai' || provider === 'azure' })
}

/** MODEL_API_KEY, or '' where none is needed and none is set. Read when first used, as every key is. */
function modelKey(needed: boolean): string {
  const set = process.env.MODEL_API_KEY?.trim() ?? ''
  if (!needed && !keyBroken(set)) return set
  try {
    return required('MODEL_API_KEY')
  } catch (err) {
    // It says what is wrong with the key, never the key: the log may have it.
    throw new ModelError((err as Error).message)
  }
}
