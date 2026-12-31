import { isoCBOR } from '@simplewebauthn/server/helpers';
import crypto from 'node:crypto';

const sha256 = (data: crypto.BinaryLike): Buffer => crypto.createHash('sha256').update(data).digest();
const base64url = (data: Uint8Array | string): string => Buffer.from(data as string).toString('base64url');

/** A passkey as a phone or security key would keep one, for tests that have no browser. */
export function createPasskey(origin = 'http://localhost', verified = true) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const id = crypto.randomBytes(16);
  const rpIdHash = sha256(new URL(origin).hostname);
  let counter = 0;

  function clientData(type: string, challenge: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  /** User present, user verified, and whether a new key follows. */
  function authenticatorData(attested: Buffer = Buffer.alloc(0)): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    return Buffer.concat([rpIdHash, Buffer.of(0x01 | (verified ? 0x04 : 0) | (attested.length ? 0x40 : 0)), count, attested]);
  }

  const envelope = { id: base64url(id), rawId: base64url(id), type: 'public-key', clientExtensionResults: {} };
  return {
    id: base64url(id),
    register(challenge: string) {
      const key = isoCBOR.encode(
        new Map<number, number | Uint8Array>([
          [1, 2], [3, -7], [-1, 1],
          [-2, Uint8Array.from(Buffer.from(jwk.x as string, 'base64url'))],
          [-3, Uint8Array.from(Buffer.from(jwk.y as string, 'base64url'))],
        ]),
      );
      const attested = Buffer.concat([Buffer.alloc(16), Buffer.of(0, id.length), id, key]);
      const attestation = isoCBOR.encode(
        new Map<string, string | Map<never, never> | Uint8Array>([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', Uint8Array.from(authenticatorData(attested))],
        ]),
      );
      return {
        ...envelope,
        response: {
          clientDataJSON: base64url(clientData('webauthn.create', challenge)),
          attestationObject: base64url(attestation),
        },
      };
    },
    sign(challenge: string, counterOverride?: number) {
      counter = counterOverride ?? counter + 1;
      const client = clientData('webauthn.get', challenge);
      const data = authenticatorData();
      const signature = crypto.sign('sha256', Buffer.concat([data, sha256(client)]), privateKey);
      return {
        ...envelope,
        response: {
          clientDataJSON: base64url(client),
          authenticatorData: base64url(data),
          signature: base64url(signature),
        },
      };
    },
  };
}
