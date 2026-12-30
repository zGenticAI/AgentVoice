// Whose model answers in a meeting and writes the minutes: Claude, unless MODEL_PROVIDER names another. The settings only:
// nothing here goes to the network (src/models/client.ts makes the client). Any service with an OpenAI-compatible Chat
// Completions endpoint will do; the names below only save looking up an address.
import { isPrivateNetwork, isThisComputer } from '../addresses.ts'
import { WORDS } from '../commands.ts'

interface Provider {
  /** What it is called in the log, npm run check and the minutes' errors. */
  label: string
  /** Its address, or '' when MODEL_BASE_URL has to give it. */
  baseUrl: string
  /** It wants a key (MODEL_API_KEY). Without: one is sent if it is set. */
  key: boolean
}

/** The values of MODEL_PROVIDER. */
export const PROVIDERS = {
  anthropic: { label: 'Anthropic', baseUrl: '', key: true },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', key: true },
  azure: { label: 'Azure OpenAI', baseUrl: '', key: true },
  gemini: { label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', key: true },
  groq: { label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', key: true },
  mistral: { label: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', key: true },
  deepseek: { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', key: true },
  xai: { label: 'xAI', baseUrl: 'https://api.x.ai/v1', key: true },
  together: { label: 'Together AI', baseUrl: 'https://api.together.ai/v1', key: true },
  openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', key: true },
  ollama: { label: 'Ollama', baseUrl: 'http://localhost:11434/v1', key: false },
  lmstudio: { label: 'LM Studio', baseUrl: 'http://localhost:1234/v1', key: false },
  compatible: { label: 'The model service', baseUrl: '', key: false },
} as const satisfies Record<string, Provider>
export type ProviderName = keyof typeof PROVIDERS

export const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5-5'

export interface ModelSettings {
  provider: ProviderName
  label: string
  /** Where the requests go, with no slash at its end; '' for Anthropic, whose SDK knows. */
  baseUrl: string
  needsKey: boolean
  /** The model runs on this computer or its private network: it may take a while to load, and nothing leaves. */
  local: boolean
  /** For spoken answers and the checks around them. */
  model: string
  /** For the minutes. */
  minutesModel: string
  /** What the one who answers is called where a line names it: "Claude", or "the model". */
  called: string
  /** Why these settings can't be used, or ''. The service then doesn't start: meeting words never go to a provider the owner didn't choose. */
  problem: string
}

/** The settings as .env has them: MODEL_PROVIDER, MODEL_BASE_URL, AGENT_MODEL (or ALEX_MODEL, its first name) and MINUTES_MODEL. */
export function modelSettings(env: NodeJS.ProcessEnv): ModelSettings {
  const read = (name: string) => env[name]?.trim() ?? ''
  const named = read('MODEL_PROVIDER')
  const known = Object.hasOwn(PROVIDERS, named.toLowerCase())
  const provider = (known ? named.toLowerCase() : 'anthropic') as ProviderName
  const { label, key, baseUrl: usual }: Provider = PROVIDERS[provider]
  const claude = provider === 'anthropic'
  // Pasted with the endpoint's path, it is the same address.
  const baseUrl = claude ? '' : (read('MODEL_BASE_URL') || usual).replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
  const model = read('AGENT_MODEL') || read('ALEX_MODEL') || (claude ? DEFAULT_CLAUDE_MODEL : '')

  const names = Object.keys(PROVIDERS)
  const list = `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`
  const stray = ['MODEL_BASE_URL', 'MODEL_API_KEY'].filter(name => read(name))
  let problem = ''
  if (named && !known) problem = `MODEL_PROVIDER is "${named}", which is not a provider ${WORDS.envFile} can name: use ${list}.`
  else if (!named && stray.length) problem = `${stray.join(' and ')} ${stray.length > 1 ? 'are' : 'is'} set but MODEL_PROVIDER is not, so meetings would go to Anthropic. Set MODEL_PROVIDER in ${WORDS.envFile} to ${list}, or remove ${stray.join(' and ')}.`
  else if (claude && read('MODEL_BASE_URL')) problem = `MODEL_BASE_URL does nothing with MODEL_PROVIDER=anthropic, so meetings would go to Anthropic itself. For a gateway with Anthropic's own API, set ANTHROPIC_BASE_URL in ${WORDS.envFile} instead. If not, remove MODEL_BASE_URL.`
  else if (!named && !read('ANTHROPIC_BASE_URL') && [model, read('MINUTES_MODEL')].some(m => m && !/claude/i.test(m))) {
    problem = `${/claude/i.test(model) ? 'MINUTES_MODEL' : 'AGENT_MODEL'} is not a Claude model, and MODEL_PROVIDER is not set, so meetings would go to Anthropic. Set MODEL_PROVIDER in ${WORDS.envFile} to ${list}, or name a Claude model.`
  } else if (!claude) problem = baseUrlProblem(baseUrl, provider) || anothersAddress(baseUrl, provider) || (model ? '' : `AGENT_MODEL is not set. With MODEL_PROVIDER=${provider}, set it in ${WORDS.envFile} to the name ${label === PROVIDERS.compatible.label ? 'the service' : label} has for the model (${WORDS.doc('models')}).`)

  return { provider, label, baseUrl, needsKey: key, local: !claude && isLocal(baseUrl), model, minutesModel: read('MINUTES_MODEL') || model, called: claude ? 'Claude' : 'the model', problem }
}

const hostOf = (url: string): string => (URL.canParse(url) ? new URL(url).hostname : '')
/** On this computer or a private network. A name with no dot ("ollama", in a container network) is one only those know. */
function isLocal(url: string): boolean {
  const host = hostOf(url)
  return isThisComputer(host) || isPrivateNetwork(host) || /^[a-z0-9_-]+$/i.test(host)
}

/** A named provider with another one's address, left over from before: its key and the meeting would go there. */
function anothersAddress(url: string, provider: ProviderName): string {
  const other = (Object.keys(PROVIDERS) as ProviderName[]).find(name => name !== provider && (name === 'azure' ? /\.azure\.com$/i.test(hostOf(url)) : PROVIDERS[name].baseUrl && hostOf(PROVIDERS[name].baseUrl) === hostOf(url)))
  if (provider === 'compatible' || !other || isLocal(url)) return ''
  return `MODEL_BASE_URL is ${PROVIDERS[other].label}'s address, but MODEL_PROVIDER is ${provider}. Remove MODEL_BASE_URL from ${WORDS.envFile}, or set MODEL_PROVIDER=${other}.`
}

/** Why MODEL_BASE_URL can't be used, or ''. */
function baseUrlProblem(url: string, provider: ProviderName): string {
  const example = provider === 'azure' ? 'such as https://example.openai.azure.com/openai/v1' : 'such as https://models.example.com/v1'
  const set = `Set it in ${WORDS.envFile} to the address its Chat Completions endpoint is under (${example}).`
  if (!url) return `MODEL_BASE_URL is not set, and MODEL_PROVIDER=${provider} needs it. ${set}`
  if (!URL.canParse(url)) return `MODEL_BASE_URL is not an address. ${set}`
  const parsed = new URL(url)
  // Not quoted: it may hold a key, which goes into MODEL_API_KEY instead.
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return `MODEL_BASE_URL has a user name, a password, a ?query or a #part in it. ${set} A key goes into MODEL_API_KEY.`
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return `MODEL_BASE_URL is "${url}", which is not a web address. ${set}`
  if (parsed.protocol === 'http:' && !isLocal(url)) return `MODEL_BASE_URL is "${url}": meeting words and your key would cross the internet unencrypted. Use its https address. Only a model on this computer or your own network may be http.`
  return ''
}
