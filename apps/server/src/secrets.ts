/**
 * Secrets at rest (integration tokens): AES-256-GCM under VGATE_SECRET_KEY, with the project id as additional
 * authenticated data, so a ciphertext copied to another project's row does not decrypt. The stored form is
 * `v1:<key id>:<iv>:<ciphertext>:<tag>` (base64url); the key id (8 hex of the key's SHA-256) picks the key, so a rotated
 * key (VGATE_SECRET_KEY_PREVIOUS) still decrypts what it encrypted until the integration is saved again.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export class SecretKeyError extends Error {}

/** Parses a 32-byte key given as 64 hex digits or base64 (standard or url-safe). */
export function parseSecretKey(raw: string, name = 'VGATE_SECRET_KEY'): Buffer {
  const text = raw.trim();
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(text)) key = Buffer.from(text, 'hex');
  else key = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (key.length !== 32) throw new SecretKeyError(`${name} must be 32 bytes, as 64 hex digits or base64`);
  return key;
}

const keyId = (key: Buffer): string => createHash('sha256').update(key).digest('hex').slice(0, 8);

export interface SecretBox {
  encrypt(plaintext: string, context: string): string;
  decrypt(stored: string, context: string): string;
}

export function createSecretBox(current: Buffer, previous: Buffer[] = []): SecretBox {
  const keys = new Map([current, ...previous].map((k) => [keyId(k), k] as const));
  const currentId = keyId(current);
  return {
    encrypt(plaintext, context) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', current, iv, { authTagLength: 16 });
      cipher.setAAD(Buffer.from(context, 'utf8'));
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [
        'v1',
        currentId,
        iv.toString('base64url'),
        ciphertext.toString('base64url'),
        tag.toString('base64url'),
      ].join(':');
    },
    decrypt(stored, context) {
      const parts = stored.split(':');
      if (parts.length !== 5 || parts[0] !== 'v1') throw new SecretKeyError('not a v1 secret');
      const key = keys.get(parts[1]);
      if (!key) throw new SecretKeyError('encrypted with a key this server does not have (VGATE_SECRET_KEY changed?)');
      const tag = Buffer.from(parts[4], 'base64url');
      if (tag.length !== 16) throw new SecretKeyError('the secret does not decrypt (tampered, or for another project)');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parts[2], 'base64url'), { authTagLength: 16 });
      decipher.setAAD(Buffer.from(context, 'utf8'));
      decipher.setAuthTag(tag);
      try {
        return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64url')), decipher.final()]).toString('utf8');
      } catch {
        throw new SecretKeyError('the secret does not decrypt (tampered, or for another project)');
      }
    },
  };
}
