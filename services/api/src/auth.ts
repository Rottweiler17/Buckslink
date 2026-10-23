import crypto from 'node:crypto';
import type { AuthSessionPayload, WorkspaceRole } from '../../../packages/contracts/src/auth.js';

const ROLE_HIERARCHY: Record<WorkspaceRole, number> = {
  VIEWER: 1,
  OPERATOR: 2,
  ADMIN: 3,
};

export const DEFAULT_AUTH_SECRET = 'buckslink-dev-auth-secret-do-not-use-in-production-without-env';

export const KNOWN_DEV_PASSWORDS = new Set([
  'Password123!',
  'password',
  'admin123',
  '12345678',
]);

export function hashPassword(password: string, saltOverride?: string): string {
  const salt = saltOverride ?? crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt}$${derivedKey.toString('hex')}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  try {
    const parts = storedHash.split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = parts[1];
    const originalHash = Buffer.from(parts[2], 'hex');
    const candidateHash = crypto.scryptSync(password, salt, 64);
    if (originalHash.length !== candidateHash.length) return false;
    return crypto.timingSafeEqual(originalHash, candidateHash);
  } catch {
    return false;
  }
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function base64UrlEncode(data: string | Buffer): string {
  return Buffer.from(data)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(data: string): string {
  let str = data.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) {
    str += '=';
  }
  return Buffer.from(str, 'base64').toString('utf8');
}

export function signToken(payload: AuthSessionPayload, secret: string): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(`${header}.${body}`);
  const signature = base64UrlEncode(hmac.digest());
  return `${header}.${body}.${signature}`;
}

export function verifyToken(token: string, secret: string): { valid: boolean; payload?: AuthSessionPayload; error?: string } {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) {
      return { valid: false, error: 'INVALID_TOKEN_FORMAT' };
    }
    const [header, body, signature] = parts;
    const hmac = crypto.createHmac('sha256', secret);
    hmac.update(`${header}.${body}`);
    const expectedSig = hmac.digest();
    const actualSig = Buffer.from(signature.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

    if (expectedSig.length !== actualSig.length || !crypto.timingSafeEqual(expectedSig, actualSig)) {
      return { valid: false, error: 'INVALID_SIGNATURE' };
    }

    const payload = JSON.parse(base64UrlDecode(body)) as AuthSessionPayload;

    if (!payload.sessionId || !payload.userId || !payload.workspaceId || !payload.role || !payload.expiresAt) {
      return { valid: false, error: 'MALFORMED_TOKEN_PAYLOAD' };
    }

    if (Date.now() > payload.expiresAt) {
      return { valid: false, error: 'SESSION_EXPIRED', payload };
    }

    return { valid: true, payload };
  } catch {
    return { valid: false, error: 'TOKEN_VERIFICATION_FAILED' };
  }
}

export function hasMinimumRole(userRole: WorkspaceRole, requiredRole: WorkspaceRole): boolean {
  return (ROLE_HIERARCHY[userRole] ?? 0) >= (ROLE_HIERARCHY[requiredRole] ?? 0);
}

export function isDevelopmentUser(email: string, userId?: string): boolean {
  const normalized = email.trim().toLowerCase();
  if (normalized.endsWith('@buckslink.local')) return true;
  if (userId && userId.startsWith('00000000-0000-0000-0000-00000000001')) return true;
  return false;
}

export function isWeakOrDevPassword(password: string): boolean {
  return KNOWN_DEV_PASSWORDS.has(password.trim());
}

export function validatePasswordStrength(password: string): { valid: boolean; reason?: string } {
  if (typeof password !== 'string' || !password) {
    return { valid: false, reason: 'Password must not be empty.' };
  }
  if (password.length < 8) {
    return { valid: false, reason: 'Password must be at least 8 characters in length.' };
  }
  if (password.length > 128) {
    return { valid: false, reason: 'Password exceeds maximum length of 128 characters.' };
  }
  return { valid: true };
}

interface RateLimitRecord {
  failures: number;
  firstFailureAt: number;
  lastFailureAt: number;
}

export class InMemoryRateLimiter {
  private readonly records = new Map<string, RateLimitRecord>();

  check(key: string, maxAttempts: number, windowMs: number): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
    const record = this.records.get(key);
    const now = Date.now();
    if (!record) {
      return { allowed: true, remaining: maxAttempts, retryAfterSeconds: 0 };
    }
    if (now - record.firstFailureAt > windowMs) {
      this.records.delete(key);
      return { allowed: true, remaining: maxAttempts, retryAfterSeconds: 0 };
    }
    if (record.failures >= maxAttempts) {
      const retryAfterSeconds = Math.max(1, Math.ceil((record.firstFailureAt + windowMs - now) / 1000));
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }
    return {
      allowed: true,
      remaining: maxAttempts - record.failures,
      retryAfterSeconds: 0,
    };
  }

  recordFailure(key: string, windowMs: number): void {
    const now = Date.now();
    const record = this.records.get(key);
    if (!record || now - record.firstFailureAt > windowMs) {
      this.records.set(key, { failures: 1, firstFailureAt: now, lastFailureAt: now });
    } else {
      record.failures += 1;
      record.lastFailureAt = now;
    }
  }

  reset(key: string): void {
    this.records.delete(key);
  }
}
