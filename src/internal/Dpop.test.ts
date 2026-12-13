/**
 * Tests `Dpop.proof`: the proofs that Tempo ID accepts, also from a device whose clock runs ahead of
 * its clock, and the proofs that another API accepts.
 * @module
 */
import { EmbeddedJWK, jwtVerify } from 'jose'
import { Base64 } from 'ox'
import { describe, expect, test } from 'vite-plus/test'
import * as Dpop from './Dpop.js'

describe('Dpop.proof', () => {
  test('keeps the case of an extension method and normalizes a standard POST', async () => {
    const dpop = await Dpop.create()
    const url = 'https://api.example.com/me'

    const methods = await Promise.all(
      ['Lookup', 'post'].map(async (method) => {
        const proof = await Dpop.proof(dpop, { method, url })
        const { payload } = await jwtVerify(proof, EmbeddedJWK)
        return payload.htm
      }),
    )

    expect(methods).toMatchInlineSnapshot(`
      [
        "Lookup",
        "POST",
      ]
    `)
  })

  test("signs a proof for Tempo ID that it accepts when the device's clock runs up to 60 seconds ahead of the issuer's", async () => {
    const dpop = await Dpop.create()
    const url = 'https://id.example.com/oauth2/token'

    const proof = await Dpop.proof(dpop, { issuer: true, method: 'POST', url })
    // Tempo ID accepts a proof for 300 seconds after its `iat`, and an `iat` at most 5 seconds
    // ahead of its own clock, which here runs 60 seconds behind the device's.
    const verified = await jwtVerify(proof, EmbeddedJWK, {
      clockTolerance: 5,
      currentDate: new Date(Date.now() - 60_000),
      maxTokenAge: 300,
      requiredClaims: ['htm', 'htu', 'iat', 'jti'],
      typ: 'dpop+jwt',
    }).then(
      (result) => ({ htm: result.payload.htm, htu: result.payload.htu }),
      (error: Error) => `${error.name}: ${error.message}`,
    )

    expect(verified).toMatchInlineSnapshot(`
      {
        "htm": "POST",
        "htu": "https://id.example.com/oauth2/token",
      }
    `)
  })
  test("signs a proof for another API that a verifier with a 30-second window accepts at the device's own clock", async () => {
    const dpop = await Dpop.create()
    const url = 'https://api.example.com/me'

    const proof = await Dpop.proof(dpop, { method: 'GET', url })
    const verified = await jwtVerify(proof, EmbeddedJWK, {
      maxTokenAge: 30,
      requiredClaims: ['htm', 'htu', 'iat', 'jti'],
      typ: 'dpop+jwt',
    }).then(
      (result) => ({ htm: result.payload.htm, htu: result.payload.htu }),
      (error: Error) => `${error.name}: ${error.message}`,
    )

    expect(verified).toMatchInlineSnapshot(`
      {
        "htm": "GET",
        "htu": "https://api.example.com/me",
      }
    `)
  })

  test('sends only the public members of a JWK that also holds the private key, such as one that the app exported', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    )
    // An app that keeps its own DPoP key may pass the private key's export as `jwk`.
    const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey)
    const dpop = Dpop.from({
      jwk: jwk as Dpop.Dpop.Jwk,
      privateKey: pair.privateKey,
    })

    const proof = await Dpop.proof(dpop, {
      method: 'GET',
      url: 'https://api.example.com/me',
    })
    const header = JSON.parse(
      new TextDecoder().decode(Base64.toBytes(proof.split('.')[0]!)),
    ) as { jwk: Record<string, unknown> }

    expect(Object.keys(header.jwk).sort()).toMatchInlineSnapshot(`
      [
        "crv",
        "kty",
        "x",
        "y",
      ]
    `)
  })
})

describe('Dpop.fromJwk', () => {
  test('imports a stored private JWK in one call, as a non-extractable DPoP key whose proofs verify', async () => {
    const created = await Dpop.create({ extractable: true })
    const jwk = await crypto.subtle.exportKey('jwk', created.privateKey)

    const dpop = await Dpop.fromJwk(JSON.parse(JSON.stringify(jwk)))
    const proof = await Dpop.proof(dpop, {
      method: 'GET',
      url: 'https://api.example.com/me',
    })
    const verified = await jwtVerify(proof, EmbeddedJWK, {
      typ: 'dpop+jwt',
    }).then(
      () => true,
      () => false,
    )

    expect({
      extractable: dpop.privateKey.extractable,
      jwk: Object.keys(dpop.jwk),
      thumbprint: Dpop.thumbprint(dpop) === Dpop.thumbprint(created),
      verified,
    }).toMatchInlineSnapshot(`
      {
        "extractable": false,
        "jwk": [
          "crv",
          "kty",
          "x",
          "y",
        ],
        "thumbprint": true,
        "verified": true,
      }
    `)
  })

  test('throws a TypeError for a JWK that is no P-256 private key, without naming its members', async () => {
    const created = await Dpop.create()

    const error = await Dpop.fromJwk(created.jwk).catch(
      (error: Error) => `${error.name}: ${error.message}`,
    )

    expect(error).toMatchInlineSnapshot(
      `"TypeError: Invalid DPoP key: the JWK is no P-256 private key. Pass the private JWK of an ECDSA P-256 key pair."`,
    )
  })

  test('throws the same TypeError for a JWK whose coordinates are no point of the curve', async () => {
    const created = await Dpop.create({ extractable: true })
    const jwk = await crypto.subtle.exportKey('jwk', created.privateKey)

    const error = await Dpop.fromJwk({ ...jwk, x: 'AAAA', y: 'AAAA' }).catch(
      (error: Error) => `${error.name}: ${error.message}`,
    )

    expect(error).toMatchInlineSnapshot(
      `"TypeError: Invalid DPoP key: the JWK is no P-256 private key. Pass the private JWK of an ECDSA P-256 key pair."`,
    )
  })

  test('throws the same TypeError for a JWK whose public members belong to another key pair', async () => {
    const [created, other] = await Promise.all([
      Dpop.create({ extractable: true }),
      Dpop.create(),
    ])
    const jwk = await crypto.subtle.exportKey('jwk', created.privateKey)

    const error = await Dpop.fromJwk({
      ...jwk,
      x: other.jwk.x,
      y: other.jwk.y,
    }).catch((error: Error) => `${error.name}: ${error.message}`)

    expect(error).toMatchInlineSnapshot(
      `"TypeError: Invalid DPoP key: the JWK is no P-256 private key. Pass the private JWK of an ECDSA P-256 key pair."`,
    )
  })
})
