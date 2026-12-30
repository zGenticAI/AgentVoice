// Whether the public address answers from the internet, as the meeting bot will find it: <address>/health is asked
// through Cloudflare, never straight from this computer to itself. The address's name is new, so it is looked up at
// Cloudflare's own public DNS server first (1.1.1.1, over https): this computer's DNS would remember for a long while
// that a name asked for too early isn't there, and some networks' DNS refuses these names, which says nothing about the
// meeting bot. Where 1.1.1.1 can't be reached, this computer's DNS is asked after all.
import https from 'node:https'
import { type LookupFunction, isIPv4 } from 'node:net'

const DNS_MS = 3_000
const ANSWER_MS = 5_000
const MAX_BODY = 4_096

/** A GET over https: its status and the start of its body. */
function get(url: string, timeoutMs: number, options: https.RequestOptions = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    // The agent is this request's own: a kept connection would say that an old one still works.
    const req = https.get(url, { ...options, agent: false }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        body += chunk
        if (body.length > MAX_BODY) req.destroy(new Error('its answer is too long'))
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      res.on('error', reject)
    })
    // The whole of it, not only a silence.
    const timer = setTimeout(() => req.destroy(new Error('no answer in time')), timeoutMs)
    req.on('close', () => clearTimeout(timer))
    req.on('error', reject)
  })
}

/** The name's IPv4 address at 1.1.1.1; '' when it says there is none; null when it can't be asked. */
export async function lookUp(hostname: string, ask: typeof get = get): Promise<string | null> {
  try {
    const { status, body } = await ask(`https://1.1.1.1/dns-query?name=${encodeURIComponent(hostname)}&type=A`, DNS_MS, {
      headers: { accept: 'application/dns-json' },
    })
    if (status !== 200) return null
    const { Answer } = JSON.parse(body) as { Answer?: { type?: number; data?: string }[] }
    return (Answer ?? []).find(a => a.type === 1 && typeof a.data === 'string' && isIPv4(a.data))?.data ?? ''
  } catch {
    return null
  }
}

/** '' when the address answers as this service does, else why not (never the address). */
export async function answersFromOutside(url: string, ask: typeof get = get): Promise<string> {
  const ip = await lookUp(new URL(url).hostname, ask)
  if (ip === '') return 'its name is not known on the internet yet'
  const lookup: LookupFunction | undefined =
    ip === null ? undefined : (_host, options, done) => (options.all ? done(null, [{ address: ip, family: 4 }]) : done(null, ip, 4))
  try {
    const { status, body } = await ask(`${url}/health`, ANSWER_MS, lookup ? { lookup } : {})
    if (status === 200 && body === '{"ok":true}') return ''
    return `it answers ${status}, not as this service does`
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException
    return `it can't be reached (${code ?? message})`
  }
}
