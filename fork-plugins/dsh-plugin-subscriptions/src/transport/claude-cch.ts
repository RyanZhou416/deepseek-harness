/**
 * Native Claude Code 2.1.358 `cch` checksum computation.
 *
 * Reproduces the custom Bun v1.5.0 native HTTP serializer routine
 * (`RVA 0x64a7fe0..0x64a9182` + exclusion scanner `0x64ada60..0x64addb8`):
 * when an uncompressed `/v1/messages` request carries `anthropic-version`,
 * contains `"system":[`, and contains `cch=00000` within 300 bytes of
 * `"system":[`, the five zeroes are overwritten in-place with the lowest
 * 20 bits of a streaming XXH64 digest (`seed = 0x4d659218e32a3268`) over the
 * raw JSON body excluding `"model":"..."`, `"fallbacks":[...]`,
 * `"fallback_credit_token":"..."`, and `"max_tokens":<digits>`.
 */

const PRIME64_1 = 0x9e3779b185ebca87n
const PRIME64_2 = 0xc2b2ae3d27d4eb4fn
const PRIME64_3 = 0x165667b19e3779f9n
const PRIME64_4 = 0x85ebca77c2b2ae63n
const PRIME64_5 = 0x27d4eb2f165667c5n
const MASK64 = 0xffffffffffffffffn

/** Fixed XXH64 seed from the Claude Code 2.1.358 native HTTP serializer. */
export const CLAUDE_CCH_SEED = 0x4d659218e32a3268n

const SYSTEM_NEEDLE = Buffer.from('"system":[', "utf8")
const CCH_NEEDLE = Buffer.from("cch=00000", "utf8")
const MODEL_NEEDLE = Buffer.from('"model":"', "utf8")
const FALLBACKS_NEEDLE = Buffer.from('"fallbacks":[', "utf8")
const CREDIT_TOKEN_NEEDLE = Buffer.from('"fallback_credit_token":"', "utf8")
const MAX_TOKENS_NEEDLE = Buffer.from('"max_tokens":', "utf8")

/** Maximum byte window after `"system":[` scanned for `cch=00000` (`0x12c`). */
const CCH_SCAN_WINDOW_BYTES = 300

function u64(v: bigint): bigint {
  return v & MASK64
}

function rotl64(v: bigint, shift: bigint): bigint {
  return u64((v << shift) | (v >> (64n - shift)))
}

function xxh64Round(acc: bigint, input: bigint): bigint {
  return u64(rotl64(u64(acc + u64(input * PRIME64_2)), 31n) * PRIME64_1)
}

function xxh64MergeRound(acc: bigint, val: bigint): bigint {
  const merged = xxh64Round(0n, val)
  return u64(u64((acc ^ merged) * PRIME64_1) + PRIME64_4)
}

function readU64LE(buf: Uint8Array, offset: number): bigint {
  return BigInt(buf[offset]!)
    | (BigInt(buf[offset + 1]!) << 8n)
    | (BigInt(buf[offset + 2]!) << 16n)
    | (BigInt(buf[offset + 3]!) << 24n)
    | (BigInt(buf[offset + 4]!) << 32n)
    | (BigInt(buf[offset + 5]!) << 40n)
    | (BigInt(buf[offset + 6]!) << 48n)
    | (BigInt(buf[offset + 7]!) << 56n)
}

function readU32LE(buf: Uint8Array, offset: number): bigint {
  return BigInt(buf[offset]!)
    | (BigInt(buf[offset + 1]!) << 8n)
    | (BigInt(buf[offset + 2]!) << 16n)
    | (BigInt(buf[offset + 3]!) << 24n)
}

/**
 * Pure BigInt streaming XXH64 hasher matching standard XXH64 (and the native
 * Bun routine at RVA `0x64bb3c0..0x64bb82d`).
 */
export class Xxh64Hasher {
  private readonly seed: bigint
  private v1: bigint
  private v2: bigint
  private v3: bigint
  private v4: bigint
  private totalLen = 0n
  private readonly buf = new Uint8Array(32)
  private bufLen = 0

  constructor(seed: bigint = CLAUDE_CCH_SEED) {
    this.seed = u64(seed)
    this.v1 = u64(this.seed + PRIME64_1 + PRIME64_2)
    this.v2 = u64(this.seed + PRIME64_2)
    this.v3 = this.seed
    this.v4 = u64(this.seed - PRIME64_1)
  }

  /** Feed a byte slice into the running XXH64 state. */
  update(chunk: Uint8Array): void {
    const len = chunk.byteLength
    if (len === 0) return
    this.totalLen += BigInt(len)
    let pos = 0

    if (this.bufLen > 0) {
      const need = 32 - this.bufLen
      if (len < need) {
        this.buf.set(chunk, this.bufLen)
        this.bufLen += len
        return
      }
      this.buf.set(chunk.subarray(0, need), this.bufLen)
      this.processStripe(this.buf, 0)
      this.bufLen = 0
      pos = need
    }

    while (pos + 32 <= len) {
      this.processStripe(chunk, pos)
      pos += 32
    }

    if (pos < len) {
      this.buf.set(chunk.subarray(pos), 0)
      this.bufLen = len - pos
    }
  }

  /** Finalize and return the 64-bit unsigned XXH64 digest. */
  digest(): bigint {
    let h: bigint
    if (this.totalLen >= 32n) {
      h = u64(
        rotl64(this.v1, 1n)
        + rotl64(this.v2, 7n)
        + rotl64(this.v3, 12n)
        + rotl64(this.v4, 18n),
      )
      h = xxh64MergeRound(h, this.v1)
      h = xxh64MergeRound(h, this.v2)
      h = xxh64MergeRound(h, this.v3)
      h = xxh64MergeRound(h, this.v4)
    } else {
      h = u64(this.seed + PRIME64_5)
    }

    h = u64(h + this.totalLen)

    let pos = 0
    while (pos + 8 <= this.bufLen) {
      const k1 = xxh64Round(0n, readU64LE(this.buf, pos))
      h = u64(u64(rotl64(h ^ k1, 27n) * PRIME64_1) + PRIME64_4)
      pos += 8
    }
    if (pos + 4 <= this.bufLen) {
      h = u64(u64(rotl64(h ^ u64(readU32LE(this.buf, pos) * PRIME64_1), 23n) * PRIME64_2) + PRIME64_3)
      pos += 4
    }
    while (pos < this.bufLen) {
      h = u64(rotl64(h ^ u64(BigInt(this.buf[pos]!) * PRIME64_5), 11n) * PRIME64_1)
      pos += 1
    }

    h ^= h >> 33n
    h = u64(h * PRIME64_2)
    h ^= h >> 29n
    h = u64(h * PRIME64_3)
    h ^= h >> 32n
    return h
  }

  private processStripe(data: Uint8Array, offset: number): void {
    this.v1 = xxh64Round(this.v1, readU64LE(data, offset))
    this.v2 = xxh64Round(this.v2, readU64LE(data, offset + 8))
    this.v3 = xxh64Round(this.v3, readU64LE(data, offset + 16))
    this.v4 = xxh64Round(this.v4, readU64LE(data, offset + 24))
  }
}

interface ExcludedSpan {
  readonly start: number
  readonly end: number
}

/** Expand a whole-property exclusion span to absorb a trailing comma (preferred) or leading comma. */
function absorbComma(body: Buffer, cursor: number, start: number, end: number): ExcludedSpan {
  if (end < body.length && body[end] === 0x2c) {
    return { start, end: end + 1 }
  }
  if (start > cursor && body[start - 1] === 0x2c) {
    return { start: start - 1, end }
  }
  return { start, end }
}

/** Scan to closing unescaped quote `"` starting at `from`; returns quote index or -1. */
function findClosingQuote(body: Buffer, from: number): number {
  for (let i = from; i < body.length; i += 1) {
    const b = body[i]!
    if (b === 0x5c) {
      i += 1
      continue
    }
    if (b === 0x22) return i
  }
  return -1
}

/** Scan balanced `[...]` starting immediately after opening `[`; returns closing `]` index or -1. */
function findBalancedArrayEnd(body: Buffer, from: number): number {
  let depth = 1
  let inString = false
  for (let i = from; i < body.length; i += 1) {
    const b = body[i]!
    if (inString) {
      if (b === 0x5c) {
        i += 1
        continue
      }
      if (b === 0x22) inString = false
      continue
    }
    if (b === 0x22) {
      inString = true
    } else if (b === 0x5b) {
      depth += 1
    } else if (b === 0x5d) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/** Find the earliest excluded span at or after `cursor`, matching `0x64a8950` + `0x64ada60`. */
function nextExcludedSpan(body: Buffer, cursor: number): ExcludedSpan | undefined {
  let best: ExcludedSpan | undefined
  const consider = (candidate: ExcludedSpan | undefined): void => {
    if (candidate === undefined) return
    if (candidate.start < cursor || candidate.end <= candidate.start) return
    if (best === undefined || candidate.start < best.start) best = candidate
  }

  // 1. "model":"<value>" — hash up to and including opening quote, skip value, resume at closing quote.
  const modelPos = body.indexOf(MODEL_NEEDLE, cursor)
  if (modelPos >= 0) {
    const valueStart = modelPos + MODEL_NEEDLE.length
    const closeQuote = findClosingQuote(body, valueStart)
    if (closeQuote > valueStart) {
      consider({ start: valueStart, end: closeQuote })
    }
  }

  // 2. "fallbacks":[...] — skip entire property + trailing/leading comma.
  const fallbacksPos = body.indexOf(FALLBACKS_NEEDLE, cursor)
  if (fallbacksPos >= 0) {
    const closeBracket = findBalancedArrayEnd(body, fallbacksPos + FALLBACKS_NEEDLE.length)
    if (closeBracket >= 0) {
      consider(absorbComma(body, cursor, fallbacksPos, closeBracket + 1))
    }
  }

  // 3. "fallback_credit_token":"..." — skip entire property + trailing/leading comma.
  const creditPos = body.indexOf(CREDIT_TOKEN_NEEDLE, cursor)
  if (creditPos >= 0) {
    const closeQuote = findClosingQuote(body, creditPos + CREDIT_TOKEN_NEEDLE.length)
    if (closeQuote >= 0) {
      consider(absorbComma(body, cursor, creditPos, closeQuote + 1))
    }
  }

  // 4. "max_tokens":<digits> — skip entire property + trailing/leading comma.
  const maxTokensPos = body.indexOf(MAX_TOKENS_NEEDLE, cursor)
  if (maxTokensPos >= 0) {
    let digitsEnd = maxTokensPos + MAX_TOKENS_NEEDLE.length
    while (digitsEnd < body.length && body[digitsEnd]! >= 0x30 && body[digitsEnd]! <= 0x39) {
      digitsEnd += 1
    }
    if (digitsEnd > maxTokensPos + MAX_TOKENS_NEEDLE.length) {
      consider(absorbComma(body, cursor, maxTokensPos, digitsEnd))
    }
  }

  return best
}

/**
 * Compute the 5-hex-char `cch` checksum for a raw UTF-8 JSON Messages request
 * body (still holding literal `cch=00000`).
 * @param body - raw UTF-8 JSON body bytes.
 * @returns 5 lowercase hexadecimal ASCII characters.
 */
export function computeClaudeCch(body: Uint8Array): string {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  const hasher = new Xxh64Hasher(CLAUDE_CCH_SEED)
  let cursor = 0
  while (cursor < buf.length) {
    const span = nextExcludedSpan(buf, cursor)
    if (span === undefined) {
      hasher.update(buf.subarray(cursor))
      break
    }
    if (span.start > cursor) {
      hasher.update(buf.subarray(cursor, span.start))
    }
    cursor = span.end
  }
  return (hasher.digest() & 0xfffffn).toString(16).padStart(5, "0")
}

function headerValue(headers: HeadersInit | undefined, lowerName: string): string | undefined {
  if (headers === undefined) return undefined
  if (headers instanceof Headers) {
    return headers.get(lowerName) ?? undefined
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (pair[0]?.toLowerCase() === lowerName) return pair[1]
    }
    return undefined
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lowerName) return v
  }
  return undefined
}

function hasMessagesPath(url: string): boolean {
  try {
    return new URL(url).pathname.includes("/v1/messages")
  } catch {
    return url.includes("/v1/messages")
  }
}

/**
 * Stamp `cch=00000` in a raw UTF-8 JSON body buffer if all four native
 * serializer triggers match. Returns a new Buffer with the 5 hex bytes written
 * in-place, or the original bytes unchanged when triggers do not match.
 * @param url - request URL.
 * @param headers - request headers.
 * @param body - raw UTF-8 request body bytes.
 * @returns stamped bytes (same length) or original bytes if unchanged.
 */
export function stampClaudeCchBytes(
  url: string,
  headers: HeadersInit | undefined,
  body: Uint8Array,
): Uint8Array {
  if (!hasMessagesPath(url)) return body
  if (headerValue(headers, "anthropic-version") === undefined) return body
  const encoding = headerValue(headers, "content-encoding")
  if (encoding !== undefined && encoding.toLowerCase().includes("gzip")) return body

  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  const sysIdx = buf.indexOf(SYSTEM_NEEDLE)
  if (sysIdx < 0) return body
  const windowEnd = Math.min(buf.length, sysIdx + CCH_SCAN_WINDOW_BYTES)
  const cchRel = buf.subarray(sysIdx, windowEnd).indexOf(CCH_NEEDLE)
  if (cchRel < 0) return body

  const cchHex = computeClaudeCch(buf)
  const out = Buffer.from(buf)
  out.write(cchHex, sysIdx + cchRel + 4, 5, "ascii")
  return out
}

/**
 * Stamp `cch=00000` on a `RequestInit.body` (string, Uint8Array, or
 * ArrayBuffer) before transport dispatch. Preserves the caller's body type
 * (string -> string, bytes -> Uint8Array) and returns the input untouched when
 * the request does not match the serializer triggers.
 * @param url - request URL.
 * @param headers - request headers.
 * @param body - `RequestInit.body` value.
 * @returns stamped body or original body.
 */
export function stampClaudeCchBody(
  url: string,
  headers: HeadersInit | undefined,
  body: RequestInit["body"],
): RequestInit["body"] {
  if (body === undefined || body === null) return body
  if (typeof body === "string") {
    const raw = Buffer.from(body, "utf8")
    const stamped = stampClaudeCchBytes(url, headers, raw)
    return stamped === raw ? body : Buffer.from(stamped).toString("utf8")
  }
  if (body instanceof Uint8Array) {
    const stamped = stampClaudeCchBytes(url, headers, body)
    return stamped === body ? body : new Uint8Array(stamped)
  }
  if (body instanceof ArrayBuffer) {
    const raw = new Uint8Array(body)
    const stamped = stampClaudeCchBytes(url, headers, raw)
    return stamped === raw ? body : new Uint8Array(stamped)
  }
  return body
}
