// Which addresses are this computer's own, and which only a private network reaches. For PUBLIC_URL, which the meeting bot
// on the internet has to reach, and MODEL_BASE_URL, which may be http only where the words sent there stay inside.

// Private, shared (CGNAT) and link-local IPv4 ranges, IPv6 unique-local and link-local ranges, and names only a local
// network resolves.
const PRIVATE_IPV4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/
const PRIVATE_IPV6 = /^\[(f[cd]|fe[89ab])[0-9a-f]*:/i
const LOCAL_NAMES = /\.(local|internal|lan|home\.arpa)$/i
const IPV4 = /^\d+\.\d+\.\d+\.\d+$/

/** Whether a URL's host (URL.hostname) is this computer. */
export function isThisComputer(hostname: string): boolean {
  const host = hostname.replace(/\.$/, '')
  return /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\]|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\])$/i.test(host) || host.endsWith('.localhost')
}

/** Whether a URL's host is on a private network. A name that resolves to a private address can't be told from here. */
export function isPrivateNetwork(hostname: string): boolean {
  const host = hostname.replace(/\.$/, '')
  return (IPV4.test(host) && PRIVATE_IPV4.test(host)) || PRIVATE_IPV6.test(host) || LOCAL_NAMES.test(host)
}
