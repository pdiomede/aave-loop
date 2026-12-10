/**
 * A software passkey for the checks: what a browser and an authenticator hand
 * the server, made in Node - a P-256 key, attestation "none", user presence
 * and verification set. No browser, no device, so `npm run check` can drive
 * passkeys/.js end to end. Imports nothing but node:crypto.
 *
 *   const key = softPasskey({ origin, rpId });
 *   const reg = key.register(options);       // from /api/me/passkeys/options
 *   const sig = key.assert(options);         // from /api/auth/passkey/options
 *
 * `assert` takes `{ origin, counter }` overrides, to play a wrong origin or a
 * replayed counter.
 */

import crypto from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();

/* A minimal CBOR encoder: unsigned and negative integers, byte and text
   strings, maps. All a COSE key and an attestation object need. */
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
  if (n < 0x10000) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
}

export function cbor(value) {
  if (Number.isInteger(value)) return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.concat([head(2, value.length), Buffer.from(value)]);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (value instanceof Map) {
    const parts = [head(5, value.size)];
    for (const [k, v] of value) parts.push(cbor(k), cbor(v));
    return Buffer.concat(parts);
  }
  throw new Error(`cbor: cannot encode ${typeof value}`);
}

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

export function softPasskey({ origin, rpId }) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credentialId = crypto.randomBytes(32);
  let counter = 0;

  const cose = cbor(
    new Map([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, Buffer.from(jwk.x, 'base64url')],
      [-3, Buffer.from(jwk.y, 'base64url')],
    ]),
  );

  const authData = (flags, count, attested = null) => {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(count >>> 0);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), c, ...(attested ? [attested] : [])]);
  };

  const clientData = (type, challenge, o = origin) => Buffer.from(JSON.stringify({ type, challenge, origin: o, crossOrigin: false }));

  return {
    id: b64u(credentialId),

    /** A RegistrationResponseJSON for `options` (the server's creation options). */
    register(options, { origin: o = origin } = {}) {
      const idLen = Buffer.alloc(2);
      idLen.writeUInt16BE(credentialId.length);
      const attested = Buffer.concat([Buffer.alloc(16) /* aaguid */, idLen, credentialId, cose]);
      const attestationObject = cbor(
        new Map([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', authData(FLAG_UP | FLAG_UV | FLAG_AT, counter, attested)],
        ]),
      );
      return {
        id: b64u(credentialId),
        rawId: b64u(credentialId),
        type: 'public-key',
        response: {
          clientDataJSON: b64u(clientData('webauthn.create', options.challenge, o)),
          attestationObject: b64u(attestationObject),
          transports: ['internal'],
        },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      };
    },

    /** An AuthenticationResponseJSON for `options` (the server's request options). */
    assert(options, { origin: o = origin, counter: fixed = null, flags = FLAG_UP | FLAG_UV } = {}) {
      counter = fixed ?? counter + 1;
      const data = authData(flags, counter);
      const cd = clientData('webauthn.get', options.challenge, o);
      const signature = crypto.sign('sha256', Buffer.concat([data, sha256(cd)]), privateKey);
      return {
        id: b64u(credentialId),
        rawId: b64u(credentialId),
        type: 'public-key',
        response: {
          clientDataJSON: b64u(cd),
          authenticatorData: b64u(data),
          signature: b64u(signature),
        },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      };
    },
  };
}
