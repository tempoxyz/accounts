/**
 * Tests of the classification of the user's denial, which the wagmi connector throws as
 * `UserRejectedRequestError`.
 * @module
 */
import * as Esbuild from 'esbuild'
import * as Vm from 'node:vm'
import { describe, expect, test } from 'vite-plus/test'
import * as Accounts from '../Accounts.js'
import { RequestError } from '../Accounts.js'
import * as RedirectActions from '../actions/redirect.js'
import * as Callback from './Callback.js'

describe('Callback.samePage', () => {
  test('compares a single-slash HTTPS redirect URI without a base URL', () => {
    const options = { redirectUri: 'https:/app.example/callback' }

    expect(
      Callback.samePage('https://app.example/callback', options),
    ).toMatchInlineSnapshot(`true`)
    expect(
      Callback.samePage('https://other.example/app.example/callback', options),
    ).toMatchInlineSnapshot(`false`)
  })
})

describe('Callback.stated', () => {
  test('returns true for the state of each redirect of the package', async () => {
    const accounts = Accounts.create({
      clientId: 'example-web',
      redirectUri: 'https://app.example/?state=CA',
    })
    const { pending } = await RedirectActions.createUrl(accounts.config)

    expect(
      Callback.stated(
        new URL(
          `${pending.redirectUri}&error=access_denied&state=${pending.state}`,
        ),
      ),
    ).toMatchInlineSnapshot('true')
  })

  test.for([
    '',
    'state=',
    'state=CA',
    'state=6BLVzJ-tgtNba1pu54h-J',
    'state=6BLVzJ-tgtNba1pu54h-Jgg',
    'state=6BLVzJ.tgtNba1pu54h-Jg',
  ])('returns false for %s', (query) => {
    expect(
      Callback.stated(new URL(`https://app.example/?${query}`)),
    ).toMatchInlineSnapshot('false')
  })
})

describe('Callback.checkRedirectUri', () => {
  // Each callback is text, as `open` resolves with it, so no runtime's `URL` parses it.
  test.for([
    {
      callback: 'com.example.app:/callback?code=c',
      expected: true,
      redirectUri: 'com.example.app:/callback',
    },
    {
      callback: 'COM.Example.App:/callback?code=c',
      expected: true,
      redirectUri: 'com.example.app:/callback',
    },
    {
      callback: 'com.example.app:/callback-other?code=c',
      expected: false,
      redirectUri: 'com.example.app:/callback',
    },
    {
      callback: 'com.example.app:/Callback?code=c',
      expected: false,
      redirectUri: 'com.example.app:/callback',
    },
    {
      callback: 'com.other.app:/callback?code=c',
      expected: false,
      redirectUri: 'com.example.app:/callback',
    },
    {
      callback: 'com.example.app://callback?code=c',
      expected: false,
      redirectUri: 'com.example.app:/callback',
    },
    {
      callback: 'https://app.example/callback?code=c#f',
      expected: true,
      redirectUri: 'https://app.example/callback?x=1',
    },
    {
      callback: 'HTTPS://App.Example:443/callback?code=c',
      expected: true,
      redirectUri: 'https://app.example/callback',
    },
    {
      callback: 'https://app.example?code=c',
      expected: true,
      redirectUri: 'https://app.example/',
    },
    {
      callback: 'https://other.example/callback?code=c',
      expected: false,
      redirectUri: 'https://app.example/callback',
    },
    {
      callback: 'https://app.example:8443/callback?code=c',
      expected: false,
      redirectUri: 'https://app.example/callback',
    },
    {
      callback: 'https://app.example.evil/callback?code=c',
      expected: false,
      redirectUri: 'https://app.example/callback',
    },
    {
      callback: 'http://app.example:80/callback?code=c',
      expected: true,
      redirectUri: 'http://app.example/callback',
    },
    {
      callback: 'https://app.example/a%20b/callback?code=c',
      expected: true,
      redirectUri: 'https://app.example/a b/callback',
    },
    {
      callback: 'https://app.example/caf%C3%A9?code=c',
      expected: true,
      redirectUri: 'https://app.example/café',
    },
    {
      callback: 'https://app.example/%7Euser/cb?code=c',
      expected: false,
      redirectUri: 'https://app.example/~user/cb',
    },
    {
      callback: 'https://app.example/callback?code=c',
      expected: true,
      redirectUri: 'https://app.example/a/../callback',
    },
    {
      callback: 'https://app.example/callback?code=c',
      expected: true,
      redirectUri: 'https://app.example/./callback',
    },
    {
      callback: 'https://xn--caf-dma.example/cb?code=c',
      expected: true,
      redirectUri: 'https://café.example/cb',
    },
    {
      callback: 'https://app.example/callback?code=c',
      expected: true,
      redirectUri: 'https://app.example/a/%2e%2e/callback',
    },
    {
      callback: 'com.example.app:/a%20b?code=c',
      expected: true,
      redirectUri: 'com.example.app:/a b',
    },
    {
      callback: 'https://app.example/a%2Fb?code=c',
      expected: false,
      redirectUri: 'https://app.example/a/b',
    },
    {
      callback: 'https://app.example/other/../evil?code=c',
      expected: false,
      redirectUri: 'https://app.example/callback',
    },
    {
      callback: 'https://app.example/callback/../evil?code=c',
      expected: false,
      redirectUri: 'https://app.example/callback',
    },
    {
      callback: 'https://ü@app.example:80/callback?code=c',
      expected: false,
      redirectUri: 'https://app.example/callback',
    },
    {
      callback: 'https://%C3%BC@app.example:80/callback?code=c',
      expected: false,
      redirectUri: 'https://app.example/callback',
    },
    {
      callback: 'https://evil.example%2F@app.example/callback?code=c',
      expected: false,
      redirectUri: 'https://app.example/callback',
    },
    {
      callback: 'https://evil.example%2Fapp.example/callback?code=c',
      expected: false,
      redirectUri: 'https://evil.example/app.example/callback',
    },
    {
      callback: 'https:/evil.example/..//app.example/callback?code=c',
      expected: false,
      redirectUri: 'https://app.example/callback',
    },
    {
      callback: 'com.example.app:/x/..//host/callback?code=c',
      expected: false,
      redirectUri: 'com.example.app://host/callback',
    },
    {
      callback: 'https:app.example/callback?code=c',
      expected: true,
      redirectUri: 'https://app.example/callback',
    },
    {
      callback: 'https:\\\\app.example\\callback?code=c',
      expected: true,
      redirectUri: 'https://app.example/callback',
    },
    {
      callback: 'com.example.app://Host:/callback?code=c',
      expected: false,
      redirectUri: 'com.example.app://host/callback',
    },
    {
      callback: 'com.example.app:callback/.?code=c',
      expected: false,
      redirectUri: 'com.example.app:callback/',
    },
    {
      callback: 'com.example.app:callback/?code=c',
      expected: true,
      redirectUri: 'com.example.app:callback/',
    },
    {
      callback: 'https://[2001:db8::1]/callback?code=c',
      expected: true,
      redirectUri: 'https://[2001:0db8:0:0:0:0:0:1]/callback',
    },
    {
      callback: 'https://[2001:db8::2]/callback?code=c',
      expected: false,
      redirectUri: 'https://[2001:db8::1]/callback',
    },
    {
      callback: 'com.example.app:/%25FF?code=c',
      expected: false,
      redirectUri: 'com.example.app:/%FF',
    },
    {
      callback: 'com.example.app:/%ff?code=c',
      expected: false,
      redirectUri: 'com.example.app:/%FF',
    },
    {
      callback: 'com.example.app:/%25?code=c',
      expected: false,
      redirectUri: 'com.example.app:/%',
    },
    {
      callback: 'https://app.example/callback?code=c',
      expected: true,
      redirectUri: 'https://app.example:0443/callback',
    },
    {
      callback: 'https://app.example:8443/callback?code=c',
      expected: true,
      redirectUri: 'https://app.example:08443/callback',
    },
    {
      callback: 'https://app.example:8444/callback?code=c',
      expected: false,
      redirectUri: 'https://app.example:08443/callback',
    },
    {
      callback: 'com.example.app://host:/callback?code=c',
      expected: true,
      redirectUri: 'com.example.app://host/callback',
    },
    {
      callback: 'com.example.app:caf%C3%A9?code=c',
      expected: true,
      redirectUri: 'com.example.app:café',
    },
    {
      callback: 'com.example.app:a%2Fb?code=c',
      expected: false,
      redirectUri: 'com.example.app:a/b',
    },
    {
      callback: 'com.example.app:callback/..?code=c',
      expected: false,
      redirectUri: 'com.example.app:callback/',
    },
    {
      callback: 'com.example.app://caf%C3%A9.example/cb?code=c',
      expected: true,
      redirectUri: 'com.example.app://café.example/cb',
    },
    {
      callback: 'com.example.app://xn--caf-dma.example/cb?code=c',
      expected: false,
      redirectUri: 'com.example.app://café.example/cb',
    },
    {
      callback: 'HTTPS://User@App.Example/callback?code=c',
      expected: true,
      redirectUri: 'https://User@app.example/callback',
    },
    {
      callback: 'https://192.0.2.1/callback?code=c',
      expected: true,
      redirectUri: 'https://0xc0000201/callback',
    },
    {
      callback: 'https://192.0.2.2/callback?code=c',
      expected: false,
      redirectUri: 'https://0xc0000201/callback',
    },
    {
      callback: 'com.example.app:/call\tback?code=c',
      expected: false,
      redirectUri: 'com.example.app:/call%09back',
    },
    {
      callback: 'com.example.app:/call\nback?code=c',
      expected: true,
      redirectUri: 'com.example.app:/callback',
    },
    {
      callback: ' com.example.app:/callback?code=c ',
      expected: true,
      redirectUri: 'com.example.app:/callback',
    },
    {
      callback: 'com.example.app:/caf%C%33%A9?code=c',
      expected: false,
      redirectUri: 'com.example.app:/caf%C3%A9',
    },
    {
      callback: 'com.example.app:/%F%46?code=c',
      expected: false,
      redirectUri: 'com.example.app:/%FF',
    },
    {
      callback: 'com.example.app:/\t/evil/../../cb?code=c',
      expected: false,
      redirectUri: 'com.example.app:/cb',
    },
    {
      callback: 'com.example.app:/callback?code=c&x=%',
      expected: true,
      redirectUri: 'com.example.app:/callback',
    },
    {
      callback: 'com.example.app:/a[b?code=c',
      expected: false,
      redirectUri: 'com.example.app:/a%5Bb',
    },
    {
      callback: 'com.example.app:/a\\b?code=c',
      expected: false,
      redirectUri: 'com.example.app:/a%5Cb',
    },
    {
      callback: 'com.example.app:/%41?code=c',
      expected: false,
      redirectUri: 'com.example.app:/A',
    },
    {
      callback: 'com.example.app:/a%5Bb?code=c',
      expected: true,
      redirectUri: 'com.example.app:/a%5Bb',
    },
    {
      callback: 'https://app.example/a%5Eb?code=c',
      expected: true,
      redirectUri: 'https://app.example/a^b',
    },
    {
      callback: 'constructor://HOST/callback?code=c',
      expected: false,
      redirectUri: 'constructor://host/callback',
    },
    {
      callback: 'constructor:\\\\host\\callback?code=c',
      expected: false,
      redirectUri: 'constructor://host/callback',
    },
    {
      callback: 'constructor:callback/.?code=c',
      expected: false,
      redirectUri: 'constructor:callback/',
    },
  ])('returns $expected for $callback at $redirectUri', (row) => {
    const accepted = (() => {
      try {
        Callback.checkRedirectUri(row.callback, {
          redirectUri: row.redirectUri,
        })
        return true
      } catch (error) {
        if (error instanceof RequestError && error.field === 'url') return false
        throw error
      }
    })()

    expect(accepted).toBe(row.expected)
  })

  test("refuses another IPv6 host under a `URL` that cuts the host at its first colon, as React Native's does", async () => {
    const output = await Esbuild.build({
      bundle: true,
      format: 'iife',
      logLevel: 'silent',
      platform: 'browser',
      stdin: {
        contents: [
          "import * as Callback from './Callback.ts'",
          'const accepted = (callback) => {',
          '  try {',
          "    Callback.checkRedirectUri(callback, { redirectUri: 'https://[2001:db8::1]/callback' })",
          '    return true',
          '  } catch (error) {',
          "    return error.name + ': ' + error.message",
          '  }',
          '}',
          'globalThis.outcome = {',
          "  other: accepted('https://[2001:db8::2]/callback?code=c'),",
          "  same: accepted('https://[2001:DB8::1]/callback?code=c'),",
          '}',
        ].join('\n'),
        loader: 'ts',
        resolveDir: import.meta.dirname,
      },
      write: false,
    })
    // A new context holds only the language's globals and the `URL` of React Native 0.88, whose
    // `hostname` is the text after the scheme up to the first colon, slash, `?`, or `#`.
    const context = Vm.createContext({
      URL: class {
        readonly hostname: string
        constructor(url: string) {
          this.hostname =
            /^https?:\/\/(?:[^@]+@)?([^:/?#]+)/.exec(url)?.[1] ?? ''
        }
      },
    })

    Vm.runInContext(output.outputFiles[0]!.text, context)

    expect(context.outcome).toMatchInlineSnapshot(`
      {
        "other": "Accounts.RequestError: Invalid callback URL: it returns outside the redirect URI \`https://[2001:db8::1]/callback\`. Resolve the callback at the redirect URI that \`open\` receives.",
        "same": true,
      }
    `)
  })
})

describe('Callback.native', () => {
  test.for([
    ['myapp://callback', true],
    ['com.example.app:/callback', true],
    ['HTTPS://app.example.com/callback', false],
    ['http://localhost/callback', false],
    ['constructor://callback', true],
    ['not a url', false],
  ] as const)('returns %s as %s', ([redirectUri, expected]) => {
    expect(Callback.native(redirectUri)).toBe(expected)
  })
})

describe('Callback.error', () => {
  test('returns `guest_selected` for a return with `guest=1` and no code', () => {
    const error = Callback.error(
      new URL('https://app.example/callback?guest=1&state=s'),
      { redirectUri: 'https://app.example/callback' },
    )

    expect([error?.code, error?.reason, Callback.denied(error)])
      .toMatchInlineSnapshot(`
      [
        "access_denied",
        "guest_selected",
        false,
      ]
    `)
  })

  test("returns nothing for the registered redirect URI's own `guest`", () => {
    const error = Callback.error(
      new URL('https://app.example/callback?guest=1&code=c&state=s'),
      { redirectUri: 'https://app.example/callback?guest=1' },
    )

    expect(error).toMatchInlineSnapshot(`undefined`)
  })

  test("returns the `reason` of Tempo ID's refusals for an organization, which a callback carries as `access_denied`, and none for the user's denial", () => {
    const descriptions = [
      'Organization app access required: org_7Hq2LmN9pR4sT6vW8xY0zA1b holds no access to app_1. Ask a Tempo ID admin to grant the organization access.',
      'Organization app access required: app_1 signs in only for an organization that holds access to it, and the sign-in has none. Name the organization in `organization`.',
      'Organization membership required: the signed-in user is not a member of org_7Hq2LmN9pR4sT6vW8xY0zA1b. Sign in with a member account, or ask an organization admin for an invitation.',
      'SSO required: org_7Hq2LmN9pR4sT6vW8xY0zA1b requires sign-in through its SSO provider. Sign in through the organization SSO provider.',
      undefined,
    ]

    const errors = descriptions.map((description) => {
      const url = new URL('https://app.example/callback')
      url.searchParams.set('error', 'access_denied')
      if (description) url.searchParams.set('error_description', description)
      url.searchParams.set('state', 's')
      return Callback.error(url, {
        redirectUri: 'https://app.example/callback',
      })
    })

    expect(
      errors.map((error) => [
        error?.reason,
        error?.field,
        error?.meta?.organization,
        Callback.denied(error),
      ]),
    ).toMatchInlineSnapshot(`
      [
        [
          "organization_app_access_required",
          "organization",
          "org_7Hq2LmN9pR4sT6vW8xY0zA1b",
          false,
        ],
        [
          "organization_app_access_required",
          "organization",
          undefined,
          false,
        ],
        [
          "organization_membership_required",
          "organization",
          "org_7Hq2LmN9pR4sT6vW8xY0zA1b",
          false,
        ],
        [
          "sso_required",
          "organization",
          "org_7Hq2LmN9pR4sT6vW8xY0zA1b",
          false,
        ],
        [
          undefined,
          undefined,
          undefined,
          true,
        ],
      ]
    `)
  })

  test("returns `rate_limited` for a redemption of Tempo ID's page that exceeded a rate limit, and no `reason` for another unavailable service", () => {
    const descriptions = [
      'Too many token requests: the rate limit is reached. Retry the sign-in later.',
      'The service is unavailable. Try again later.',
      undefined,
    ]

    const errors = descriptions.map((description) => {
      const url = new URL('https://app.example/callback')
      url.searchParams.set('error', 'temporarily_unavailable')
      if (description) url.searchParams.set('error_description', description)
      url.searchParams.set('state', 's')
      return Callback.error(url, {
        redirectUri: 'https://app.example/callback',
      })
    })

    expect(errors.map((error) => [error?.code, error?.reason, error?.status]))
      .toMatchInlineSnapshot(`
      [
        [
          "temporarily_unavailable",
          "rate_limited",
          0,
        ],
        [
          "temporarily_unavailable",
          undefined,
          0,
        ],
        [
          "temporarily_unavailable",
          undefined,
          0,
        ],
      ]
    `)
  })

  test('returns the `reason` and the `field` of a refused resource and of a refused request field, and none for another invalid request', () => {
    const refusals = [
      [
        'invalid_target',
        'Invalid resource: the issuer serves no tokens for it, or it is disabled. Name a registered resource that the grant authorized, or leave out resource.',
      ],
      ['invalid_target', undefined],
      [
        'invalid_request',
        'Invalid request. `challenge`: Too big: expected string to have <=1024 characters.',
      ],
      [
        'invalid_request',
        'Invalid request. `organization`: Use `org_` and 24 base-62 characters. `prompt`: Unsupported value.',
      ],
      ['invalid_request', 'Invalid request. `state`: Too big.'],
      ['invalid_request', 'The request is missing a required parameter.'],
      ['invalid_request', undefined],
    ] as const

    const errors = refusals.map(([code, description]) => {
      const url = new URL('https://app.example/callback')
      url.searchParams.set('error', code)
      if (description) url.searchParams.set('error_description', description)
      url.searchParams.set('state', 's')
      return Callback.error(url, {
        redirectUri: 'https://app.example/callback',
      })
    })

    expect(errors.map((error) => [error?.code, error?.reason, error?.field]))
      .toMatchInlineSnapshot(`
      [
        [
          "invalid_target",
          "invalid_target",
          "resource",
        ],
        [
          "invalid_target",
          "invalid_target",
          "resource",
        ],
        [
          "invalid_request",
          "invalid_field",
          "challenge",
        ],
        [
          "invalid_request",
          "invalid_field",
          "organization",
        ],
        [
          "invalid_request",
          undefined,
          undefined,
        ],
        [
          "invalid_request",
          undefined,
          undefined,
        ],
        [
          "invalid_request",
          undefined,
          undefined,
        ],
      ]
    `)
  })

  test('returns the `reason` of a refused scope, of an access key outside a pushed request, and of a request above the size limit', () => {
    const refusals = [
      [
        'invalid_scope',
        "Invalid scope: data:read is a resource's own, and the request names no resource. Name the one resource whose scopes the request names. Request only scopes that the app may request of the resource.",
      ],
      ['invalid_scope', 'the openid scope is required'],
      ['invalid_scope', undefined],
      [
        'invalid_request',
        'Pushed authorization request required: the app sends `key_authorization` only through `/oauth2/par`. Push the request, and send its `request_uri` to `/oauth2/authorize`.',
      ],
      [
        'invalid_request',
        'Invalid authorization request: the page query exceeds the 8192-character maximum. Shorten `state` and `nonce`, or name fewer scopes and recipients in `key_authorization`.',
      ],
    ] as const

    const errors = refusals.map(([code, description]) => {
      const url = new URL('https://app.example/callback')
      url.searchParams.set('error', code)
      if (description) url.searchParams.set('error_description', description)
      url.searchParams.set('state', 's')
      return Callback.error(url, {
        redirectUri: 'https://app.example/callback',
      })
    })

    expect(errors.map((error) => [error?.reason, error?.field, error?.meta]))
      .toMatchInlineSnapshot(`
      [
        [
          "invalid_scope",
          "scope",
          undefined,
        ],
        [
          "invalid_scope",
          "scope",
          undefined,
        ],
        [
          "invalid_scope",
          "scope",
          undefined,
        ],
        [
          "pushed_authorization_required",
          "key_authorization",
          undefined,
        ],
        [
          "body_too_large",
          undefined,
          {
            "maximum": 8192,
          },
        ],
      ]
    `)
  })

  test('returns the `reason` and the `field` of an access key that Tempo ID refuses, and none for another description', () => {
    const descriptions = [
      'Invalid `expiry`: Tue, 29 Dec 2026 17:06:07 GMT has passed. Use a future Unix time.',
      'Unsupported token on chain 42431: 0x20c00000000000000000000000000000000000ff. Use a supported token, such as OUSD.',
      'Unsupported call on the zero address: the chain registers no access key with this scope. Name the contract that the access key calls, or remove the scope.',
      'Invalid `recipients` for 0x42966c68 on OUSD. Remove `recipients`, since only `transfer`, `transferWithMemo`, and `approve` on a TIP-20 token take them.',
      'Scope on OUSD has no limit. Add a limit for it, or remove the scope.',
      'The authorization details are invalid.',
      undefined,
    ]

    const errors = descriptions.map((description) => {
      const url = new URL('com.example.app:/callback')
      url.searchParams.set('error', 'invalid_authorization_details')
      if (description) url.searchParams.set('error_description', description)
      url.searchParams.set('state', 's')
      return Callback.error(url, { redirectUri: 'com.example.app:/callback' })
    })

    expect(errors.map((error) => [error?.reason, error?.field]))
      .toMatchInlineSnapshot(`
      [
        [
          "expiry_passed",
          "key_authorization.expiry",
        ],
        [
          "unsupported_token",
          "key_authorization.limits",
        ],
        [
          "unsupported_call",
          "key_authorization.scopes",
        ],
        [
          "invalid_recipients",
          "key_authorization.scopes",
        ],
        [
          "scope_without_limit",
          "key_authorization.scopes",
        ],
        [
          undefined,
          undefined,
        ],
        [
          undefined,
          undefined,
        ],
      ]
    `)
  })
})

describe('Callback.received', () => {
  test("returns the guest's choice of a result in the web message mode", () => {
    const received = Callback.received(
      { guest: true, state: 's', type: 'tempo-id:popup.result' },
      { prefix: 'tempo-id:popup' },
    )

    expect(received).toMatchInlineSnapshot(`
      {
        "guest": true,
        "state": "s",
      }
    `)
  })
})

describe('Callback.denied', () => {
  const redirectUri = 'https://app.example.com/'

  test.for([
    {
      error: Callback.error(
        new URL('https://app.example.com/?error=access_denied&state=s'),
        { redirectUri },
      ),
      expected: true,
      name: "a callback's denial",
    },
    {
      error: new RequestError({
        code: 'access_denied',
        message: 'The user denied the request.',
        status: 400,
      }),
      expected: true,
      name: "a device grant's denial",
    },
    {
      error: new RequestError({
        code: 'access_denied',
        message: "The request names a Tempo Account that is not the user's.",
        reason: 'foreign_account',
        status: 403,
      }),
      expected: false,
      name: 'a refusal of Tempo ID with a reason',
    },
    {
      error: Callback.error(
        new URL('https://app.example.com/?error=login_required&state=s'),
        { redirectUri },
      ),
      expected: false,
      name: "a callback's other error",
    },
    {
      error: new DOMException('The user closed the sign-in.', 'AbortError'),
      expected: false,
      name: 'an AbortError',
    },
  ])('returns $expected for $name', (row) => {
    expect(Callback.denied(row.error)).toBe(row.expected)
  })
})
