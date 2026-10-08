// Mutual HMAC challenge-response between MCP client and native host, used where the transport has no
// owner-only access control (Windows named pipes). The per-start secret lives in the profile's metadata file.
// Client: hello{nonce cn}. Host: auth{nonce sn, proof(host, cn, sn)}. Client: auth{proof(client, cn, sn)}.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const NONCE_RE = /^[0-9a-f]{32}$/;
export const newSecret = () => randomBytes(32).toString('hex');
export const newNonce = () => randomBytes(16).toString('hex');

// The role is part of the message, so a proof cannot be replayed in the other direction.
export const proof = (secret, role, cn, sn) => createHmac('sha256', Buffer.from(secret, 'hex')).update(`${role}|${cn}|${sn}`).digest('hex');

export function proofMatches(expected, given) {
  return typeof given === 'string' && given.length === expected.length && timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}
