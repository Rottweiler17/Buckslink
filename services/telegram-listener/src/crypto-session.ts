import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export class TelegramSessionCrypto {
  private readonly keyBuffer: Buffer;

  constructor(encryptionKeyHex?: string) {
    const key = encryptionKeyHex ?? process.env.TELEGRAM_SESSION_ENCRYPTION_KEY;
    if (!key) {
      throw new Error('TELEGRAM_SESSION_ENCRYPTION_KEY environment variable is required for Telegram session encryption.');
    }
    const buf = Buffer.from(key, 'hex');
    if (buf.length !== 32) {
      throw new Error(`TELEGRAM_SESSION_ENCRYPTION_KEY must be a 64-character hex string (32 bytes). Found length: ${buf.length} bytes.`);
    }
    this.keyBuffer = buf;
  }

  /**
   * Encrypts plaintext data with AES-256-GCM, binding it to the workspaceId as AAD.
   * Format: v1:<iv_hex>:<tag_hex>:<ciphertext_hex>
   */
  encrypt(plaintext: string, workspaceId: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keyBuffer, iv);
    cipher.setAAD(Buffer.from(workspaceId, 'utf8'));

    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
  }

  /**
   * Decrypts ciphertext with AES-256-GCM, verifying the workspaceId AAD.
   * Fails closed if format is invalid, tag is invalid, or workspaceId doesn't match.
   */
  decrypt(payload: string, workspaceId: string): string {
    const parts = payload.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') {
      throw new Error('Invalid encrypted session format: expected v1:<iv>:<tag>:<ciphertext>');
    }

    const [, ivHex, tagHex, cipherHex] = parts;
    const iv = Buffer.from(ivHex, 'hex');
    const tag = Buffer.from(tagHex, 'hex');
    const ciphertext = Buffer.from(cipherHex, 'hex');

    if (iv.length !== 12 || tag.length !== 16) {
      throw new Error('Malformed encryption metadata in stored session payload.');
    }

    const decipher = createDecipheriv('aes-256-gcm', this.keyBuffer, iv);
    decipher.setAAD(Buffer.from(workspaceId, 'utf8'));
    decipher.setAuthTag(tag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  }
}
