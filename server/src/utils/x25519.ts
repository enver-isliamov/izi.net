import crypto from 'crypto';

/**
 * X25519 public key derivation without shelling out to `xray x25519 -i`.
 *
 * Reality stores the private key as raw 32 bytes in base64url (43 chars).
 * Node can wrap those bytes into a PKCS#8 structure and derive the public key.
 * This keeps relay provisioning stable even when the installed Xray version
 * changes the output format of `xray x25519 -i`.
 */
const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

export function normalizeBase64Url(value: string): string {
  return String(value || '').trim().replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function deriveX25519PublicKey(privateKey: string): string {
  const normalized = normalizeBase64Url(privateKey);
  // 3x-ui normally stores base64url, but some panel versions expose hex.
  const raw = /^[0-9a-f]{64}$/i.test(normalized)
    ? Buffer.from(normalized, 'hex')
    : Buffer.from(normalized, 'base64url');
  if (raw.length !== 32) {
    throw new Error(`X25519 private key must be 32 bytes, got ${raw.length}`);
  }

  const keyObject = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_X25519_PREFIX, raw]),
    format: 'der',
    type: 'pkcs8',
  });

  const spki = crypto.createPublicKey(keyObject).export({ format: 'der', type: 'spki' });
  // SPKI for X25519 is 12 bytes of ASN.1 header + 32 bytes of public key.
  const publicKey = spki.subarray(spki.length - 32);
  return publicKey.toString('base64url');
}
