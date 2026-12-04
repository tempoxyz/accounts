/**
 * Re-exports WebAuthn authentication helpers from `ox/webauthn` so callers load them on demand
 * without pulling passkey registration into the chunk.
 * @module
 */
export { Authentication } from 'ox/webauthn'
