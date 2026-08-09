import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'

// SSRF-safe fetch for http(s) URLs.
//
// Runs in the Node.js serverless runtime, so we can use node:dns / node:net.
// Used by the one-click unsubscribe path, where both the target URL and the
// request body come straight from an attacker-controlled email header. Without
// validation that is a blind SSRF (AWS metadata, localhost APIs, internal
// services). This module resolves the host, rejects private/reserved address
// ranges, enforces a timeout, and never follows redirects.
//
// The request is issued through node:http / node:https rather than global
// fetch() specifically so we can pass a per-request `lookup` (see
// validatingLookup below) — that is what makes the address check binding.

const FETCH_TIMEOUT_MS = 5000
const MAX_RESPONSE_BYTES = 4096

// Blocked IPv4 ranges (first two octets are enough to decide each one):
//   0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8, 169.254.0.0/16 (incl. 169.254.169.254),
//   172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10
function isBlockedIPv4(octets: number[]): boolean {
  if (octets.length !== 4 || octets.some(o => Number.isNaN(o) || o < 0 || o > 255)) {
    return true // unparseable -> block to be safe
  }
  const [a, b] = octets
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local, incl. metadata)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  return false
}

// Pull the IPv4 address embedded in a pair of hextets (e.g. 7f00:0001 -> 127.0.0.1).
function embeddedIPv4(hi: number, lo: number): number[] {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]
}

// Expand an IPv6 literal (already validated by net.isIP) into 8 numeric hextets.
// Handles the '::' compression and an embedded IPv4 suffix (e.g. ::ffff:1.2.3.4).
function expandIPv6(ip: string): number[] | null {
  let str = ip

  // Fold a trailing dotted-quad into two hextets.
  const v4Match = str.match(/^(.*:)((?:\d{1,3}\.){3}\d{1,3})$/)
  if (v4Match) {
    const octets = v4Match[2].split('.').map(Number)
    if (octets.length !== 4 || octets.some(o => Number.isNaN(o) || o < 0 || o > 255)) return null
    const hi = (octets[0] << 8) | octets[1]
    const lo = (octets[2] << 8) | octets[3]
    str = `${v4Match[1]}${hi.toString(16)}:${lo.toString(16)}`
  }

  const parts = str.split('::')
  if (parts.length > 2) return null
  const head = parts[0] ? parts[0].split(':') : []
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : []

  let hextets: string[]
  if (parts.length === 2) {
    const missing = 8 - head.length - tail.length
    if (missing < 0) return null
    hextets = [...head, ...Array(missing).fill('0'), ...tail]
  } else {
    hextets = head
  }
  if (hextets.length !== 8) return null

  const nums = hextets.map(h => parseInt(h || '0', 16))
  if (nums.some(n => Number.isNaN(n) || n < 0 || n > 0xffff)) return null
  return nums
}

// Returns true when the given literal IP is in a private / loopback /
// link-local / reserved range that must never be reached via SSRF.
export function isBlockedAddress(ip: string): boolean {
  const family = net.isIP(ip)

  if (family === 4) {
    return isBlockedIPv4(ip.split('.').map(Number))
  }

  if (family === 6) {
    const h = expandIPv6(ip.toLowerCase())
    if (!h) return true // unparseable -> block to be safe

    // Several IPv6 forms wrap an IPv4 address. Each one is a way to spell
    // 127.0.0.1 / 169.254.169.254 / 10.x that would otherwise sail past the
    // IPv6-only rules below, so extract the embedded IPv4 and re-run the IPv4
    // rules on it.
    const zeroPrefix64 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0

    // IPv4-mapped IPv6 (::ffff:a.b.c.d) -> re-check the embedded IPv4.
    if (zeroPrefix64 && h[4] === 0 && h[5] === 0xffff) {
      return isBlockedIPv4(embeddedIPv4(h[6], h[7]))
    }

    // IPv4-translated IPv6 (::ffff:0:a.b.c.d) -> re-check the embedded IPv4.
    if (zeroPrefix64 && h[4] === 0xffff && h[5] === 0) {
      return isBlockedIPv4(embeddedIPv4(h[6], h[7]))
    }

    if (h.every(x => x === 0)) return true // :: (unspecified)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 &&
        h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
      return true // ::1 (loopback)
    }

    // IPv4-compatible IPv6 (::a.b.c.d, equivalently ::7f00:1) -> re-check the
    // embedded IPv4. Deprecated, but still routed by the stack.
    if (zeroPrefix64 && h[4] === 0 && h[5] === 0) {
      return isBlockedIPv4(embeddedIPv4(h[6], h[7]))
    }

    // 6to4 (2002::/16) carries the IPv4 in the following 32 bits: 2002:aabb:ccdd::
    if (h[0] === 0x2002) {
      return isBlockedIPv4(embeddedIPv4(h[1], h[2]))
    }

    // NAT64 well-known prefix (64:ff9b::/96) carries the IPv4 in the low 32 bits.
    if (h[0] === 0x0064 && h[1] === 0xff9b &&
        h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      return isBlockedIPv4(embeddedIPv4(h[6], h[7]))
    }

    const firstByte = h[0] >> 8
    if (firstByte === 0xfc || firstByte === 0xfd) return true // fc00::/7 (unique-local)
    if ((h[0] & 0xffc0) === 0xfe80) return true // fe80::/10 (link-local)

    return false
  }

  // Not a valid IP literal -> block to be safe.
  return true
}

// dns.lookup's overloads split on `options.all`, but net hands us whichever
// shape it asked for. One signature covering both keeps the callback honest.
type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number
) => void

const rawLookup = dns.lookup as (
  hostname: string,
  options: dns.LookupOptions,
  callback: LookupCallback
) => void

// This is what closes the DNS-rebinding (TOCTOU) hole.
//
// node:net calls this immediately before it dials, and connects to exactly the
// address we hand back, so the address we validate IS the address on the wire.
// There is no window in between for a TTL=0 rebind to swap a public answer for
// 127.0.0.1 / 169.254.169.254. The previous implementation validated the host's
// addresses and then passed the *hostname* to fetch(), which re-resolved at
// connect time — an attacker controlling the URL's DNS zone just answered
// twice, and the second answer was the one that got connected to.
//
// Node enables autoSelectFamily (Happy Eyeballs) by default, so `options.all`
// is normally true and we receive the whole candidate list. A single blocked
// entry fails the entire lookup, because the stack is free to dial any of them.
const validatingLookup: net.LookupFunction = (hostname, options, callback) => {
  rawLookup(hostname, options, (err, address, family) => {
    if (err) {
      callback(err, '', 0)
      return
    }
    const candidates = Array.isArray(address) ? address.map(a => a.address) : [String(address)]
    if (candidates.length === 0) {
      callback(new Error(`safeFetch: no addresses resolved for host: ${hostname}`), '', 0)
      return
    }
    for (const candidate of candidates) {
      if (isBlockedAddress(candidate)) {
        callback(
          new Error(`safeFetch: host ${hostname} resolves to blocked address: ${candidate}`),
          '',
          0
        )
        return
      }
    }
    callback(null, address, family)
  })
}

// Flatten the RequestInit header forms (Headers / entry pairs / plain object)
// into what node:http wants.
function toOutgoingHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out

  if (Array.isArray(headers)) {
    for (const [name, value] of headers) out[name] = value
  } else if (typeof (headers as Headers).forEach === 'function') {
    ;(headers as Headers).forEach((value, name) => {
      out[name] = value
    })
  } else {
    for (const [name, value] of Object.entries(headers as Record<string, string>)) {
      out[name] = value
    }
  }
  return out
}

// Callers only ever send a small urlencoded string; the byte forms are here so
// the RequestInit type isn't a lie. Streams/FormData/Blob are not supported.
function toRequestBody(body: BodyInit | null | undefined): string | Buffer | undefined {
  if (body === null || body === undefined) return undefined
  if (typeof body === 'string') return body
  if (body instanceof URLSearchParams) return body.toString()
  if (Buffer.isBuffer(body)) return body
  if (body instanceof Uint8Array) return Buffer.from(body)
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body))
  throw new Error('safeFetch: unsupported body type (use a string, URLSearchParams, or a byte buffer)')
}

// Fetch an http(s) URL with SSRF protections. Throws on an invalid/blocked URL
// so callers can catch it the same way they handle a failed fetch. The response
// body is discarded; only { ok, status } is returned.
export async function safeFetch(
  url: string,
  init?: RequestInit
): Promise<{ ok: boolean; status: number }> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`safeFetch: invalid URL: ${url}`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`safeFetch: blocked non-http(s) protocol: ${parsed.protocol}`)
  }

  // URL.hostname keeps the brackets around an IPv6 literal; strip them.
  const host = parsed.hostname
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host

  if (net.isIP(bareHost)) {
    if (isBlockedAddress(bareHost)) {
      throw new Error(`safeFetch: blocked address: ${bareHost}`)
    }
  } else {
    let resolved: Array<{ address: string }>
    try {
      resolved = await dns.promises.lookup(bareHost, { all: true })
    } catch {
      throw new Error(`safeFetch: DNS resolution failed for host: ${bareHost}`)
    }
    if (resolved.length === 0) {
      throw new Error(`safeFetch: no addresses resolved for host: ${bareHost}`)
    }
    for (const { address } of resolved) {
      if (isBlockedAddress(address)) {
        throw new Error(`safeFetch: host ${bareHost} resolves to blocked address: ${address}`)
      }
    }
  }

  // The check above is defense-in-depth: it rejects hosts that are *already*
  // pointed at something internal, and for a literal-IP host it is the whole
  // enforcement (net skips `lookup` entirely when the host is an IP, and a
  // literal can't be rebound). What actually pins the connection is the
  // `lookup: validatingLookup` below — it re-runs isBlockedAddress() on the
  // address node is about to dial, so a TTL=0 rebind between this check and
  // the connect has nothing to exploit.
  const isHttps = parsed.protocol === 'https:'
  const transport = isHttps ? https : http

  const headers = toOutgoingHeaders(init?.headers)
  const body = toRequestBody(init?.body)
  if (body !== undefined && !Object.keys(headers).some(n => n.toLowerCase() === 'content-length')) {
    headers['Content-Length'] = String(Buffer.byteLength(body))
  }

  const timeoutMessage = `safeFetch: request to ${bareHost} timed out after ${FETCH_TIMEOUT_MS}ms`

  return new Promise<{ ok: boolean; status: number }>((resolve, reject) => {
    let settled = false
    let status: number | null = null

    const finishOk = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const code = status ?? 0
      // Many real one-click unsubscribe endpoints answer 302 with a
      // "you've been unsubscribed" confirmation page. We deliberately do not
      // follow that redirect (it could point at an internal host), so callers
      // would otherwise report a genuine unsubscribe as a failure. Treat any
      // 3xx as a completed attempt while still returning the real numeric
      // status so callers can log/inspect it.
      const isRedirect = code >= 300 && code < 400
      resolve({ ok: (code >= 200 && code < 300) || isRedirect, status: code })
    }

    const finishErr = (err: Error) => {
      if (settled) return
      // Headers already arrived, so we have the only thing callers use; a
      // failure while draining the body is not worth failing the request over.
      if (status !== null) {
        finishOk()
        return
      }
      settled = true
      clearTimeout(timer)
      reject(err)
    }

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: bareHost,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: (init?.method || 'GET').toUpperCase(),
        headers,
        // Validated at connect time — see validatingLookup.
        lookup: validatingLookup,
        // No connection pooling: a reused keep-alive socket would skip `lookup`
        // altogether and could hand us a connection opened for another request.
        agent: false,
        timeout: FETCH_TIMEOUT_MS,
        signal: init?.signal ?? undefined,
      },
      res => {
        status = res.statusCode ?? 0

        // Redirects are NOT followed: a public URL could 302 to an internal
        // host, and the Location target would never pass through the checks
        // above. We just read the status and hang up.
        let received = 0
        res.on('data', (chunk: Buffer) => {
          // Count only — chunks are never accumulated, and we cut the response
          // off as soon as it crosses the cap.
          received += chunk.length
          if (received >= MAX_RESPONSE_BYTES) res.destroy()
        })
        res.on('end', () => {
          res.destroy()
          finishOk()
        })
        res.on('close', finishOk)
        res.on('error', finishOk)
      }
    )

    // Hard ceiling covering DNS + connect + TLS + response, destroying the
    // socket on expiry. `timeout` above only covers socket inactivity.
    const timer = setTimeout(() => {
      req.destroy(new Error(timeoutMessage))
    }, FETCH_TIMEOUT_MS)

    req.on('timeout', () => {
      req.destroy(new Error(timeoutMessage))
    })
    req.on('error', finishErr)

    if (body !== undefined) req.write(body)
    req.end()
  })
}
