/** Lossless parsed-JSON verification and one-shot root marking for storage readers. */

import { describe, expect, it } from 'vitest'
import {
  consumeLosslessJsonTree,
  isParsedJsonLossless,
  markLosslessJsonTree,
} from '@deepseek-ai/dsh-util-values'

describe('isParsedJsonLossless', () => {
  it('accepts lossless primitives, nested arrays, and nested objects', () => {
    for (const value of [
      null,
      true,
      false,
      'hello',
      0,
      42,
      -3.5,
      [],
      [1, 'two', null, true, [3, { nested: 4 }]],
      { a: 1, b: [2, { c: 'ok', d: null }] },
    ]) {
      expect(isParsedJsonLossless(value)).toBe(true)
    }
  })

  it('rejects non-JSON primitives, non-finite numbers, and negative zero at any depth', () => {
    for (const value of [
      undefined,
      Symbol('x'),
      () => undefined,
      NaN,
      Infinity,
      -Infinity,
      -0,
      [1, -0],
      [1, Infinity],
      { a: -0 },
      { a: NaN },
      { nested: [{ deep: -0 }] },
      [{ nested: { bad: -Infinity } }],
    ]) {
      expect(isParsedJsonLossless(value)).toBe(false)
    }
  })
})

describe('markLosslessJsonTree / consumeLosslessJsonTree', () => {
  it('consumes a marked root object once and rejects primitives or unmarked objects', () => {
    const root = { ok: true }
    expect(consumeLosslessJsonTree(null)).toBe(false)
    expect(consumeLosslessJsonTree('str')).toBe(false)
    expect(consumeLosslessJsonTree(root)).toBe(false)

    markLosslessJsonTree(root)
    expect(consumeLosslessJsonTree(root)).toBe(true)
    // Second consumption must return false so later mutations cannot skip validation.
    expect(consumeLosslessJsonTree(root)).toBe(false)
  })
})
