// fetch for what a meeting waits on: Claude's answers and ElevenLabs' voice. Node's own fetch closes a connection after
// about 4 seconds with nothing on it, so nearly every question would begin by connecting again (DNS, TCP and TLS). This
// one keeps connections open between questions. Node has no setting for that, so it is undici, the library Node's fetch is
// made from.
import { Agent, fetch as undiciFetch } from 'undici'

/** How long a connection is kept with nothing on it (ms), unless the service says it closes it sooner. */
export const KEEP_OPEN_MS = 5 * 60_000

/**
 * A fetch that keeps its connections open. A connection can die unseen meanwhile (a sleeping laptop, another network), so
 * whoever calls this must give up on a request that gets no reply, and try again. That is why it stays on HTTP/1.1: giving
 * up on a request then closes its connection, and the next try gets a new one. With HTTP/2 it would get the dead one again.
 */
export function keepingOpen(keepOpenMs = KEEP_OPEN_MS): typeof fetch {
  const dispatcher = new Agent({ keepAliveTimeout: keepOpenMs, keepAliveMaxTimeout: keepOpenMs, allowH2: false })
  return ((input: string | URL, init?: object) => undiciFetch(input, { ...init, dispatcher })) as unknown as typeof fetch
}

/** The service's own. Node's fetch when Node was told to use the proxy in the environment, which this one doesn't read. */
export const liveFetch: typeof fetch = process.env.NODE_USE_ENV_PROXY === '1' ? fetch : keepingOpen()
