import { describe, expect, test } from 'vite-plus/test'
import * as SessionManager from './SessionManager.js'

describe('signalOf', () => {
  const own = new AbortController().signal
  const other = new AbortController().signal
  const url = 'https://merchant.example/paid'
  const request = new Request(url, { signal: other })
  // A `Request` of another realm or Fetch implementation has its shape, but not its prototype.
  const foreign = { signal: other, url } as Request
  const cases: [
    name: string,
    args: Parameters<typeof SessionManager.signalOf>,
    expected: AbortSignal | undefined,
  ][] = [
    ['no signal of a URL string', [url], undefined],
    ['no signal of a `URL`', [new URL(url)], undefined],
    [
      'no signal of a `URL` that holds another one',
      [Object.assign(new URL(url), { signal: other })],
      undefined,
    ],
    ['no signal without an input', [undefined], undefined],
    ['the signal of `init`', [url, { signal: own }], own],
    ['the signal of a `Request`', [request], request.signal],
    [
      'the signal of a `Request` for an `init` without one',
      [request, {}],
      request.signal,
    ],
    ['the signal of `init` over a `Request`', [request, { signal: own }], own],
    [
      'no signal for a `null` one of `init`',
      [request, { signal: null }],
      undefined,
    ],
    ['the signal of a `Request` of another realm', [foreign], other],
  ]

  for (const [name, args, expected] of cases)
    test(`returns ${name}`, () => {
      const result = SessionManager.signalOf(...args)

      expect(result).toBe(expected)
    })
})
