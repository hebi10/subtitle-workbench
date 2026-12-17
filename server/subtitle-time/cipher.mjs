import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { check } from './policy.mjs';

export class LedgerCipher {
  constructor(key) {
    check(Buffer.isBuffer(key) && key.length === 32, 'UNAVAILABLE', 503);
    this.key = key;
  }

  seal(context, text) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(context));
    return Buffer.concat([iv, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
  }

  open(context, encoded) {
    const bytes = Buffer.from(encoded, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8');
  }
}
