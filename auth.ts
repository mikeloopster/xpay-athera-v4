import crypto from 'node:crypto';
import { loadConfig } from './config.js';
import {
  claimAdminPasswordHash,
  createAdminSessionRecord,
  deleteAdminSessionRecord,
  getAdminSessionExpiry,
  getStoredAdminHash,
} from './db.js';
import type { ApiRequest, ApiResponse } from './http.js';

const SESSION_TTL_MS = 1000 * 60 * 60 * 8; // 8 hours
const MAX_ACTIVE_SESSIONS = 250;
const SCRYPT_KEYLEN = 64;

// Opaque Bearer tokens are handed to the client once; only their SHA-256 hash is stored (in the
// database, not in memory) so ANY serverless instance can validate or revoke them.
function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // Compare against dummy of equal length to reduce timing variance.
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPasswordHash(password: string, encoded: string): boolean {
  const parts = encoded.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, storedHex] = parts;
  if (!salt || !storedHex) {
    return false;
  }
  const storedBuf = Buffer.from(storedHex, 'hex');
  const derivedBuf = crypto.scryptSync(password, salt, storedBuf.length);
  if (storedBuf.length !== derivedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(storedBuf, derivedBuf);
}

export interface AdminAuthModeInfo {
  configured: boolean;
  source: 'env' | 'claimed' | 'unclaimed';
}

export async function getAdminAuthMode(): Promise<AdminAuthModeInfo> {
  const config = loadConfig();
  if (config.adminPasscode.length > 0) {
    return { configured: true, source: 'env' };
  }
  const stored = await getStoredAdminHash();
  if (stored) {
    return { configured: true, source: 'claimed' };
  }
  return { configured: false, source: 'unclaimed' };
}

export async function verifyAdminCredential(candidate: string): Promise<boolean> {
  if (!candidate) {
    return false;
  }
  const config = loadConfig();
  // Configured ADMIN_PASSCODE environment variable always overrides any claimed fallback hash.
  if (config.adminPasscode.length > 0) {
    return constantTimeEqual(candidate, config.adminPasscode);
  }
  const storedHash = await getStoredAdminHash();
  if (!storedHash) {
    return false;
  }
  return verifyPasswordHash(candidate, storedHash);
}

export async function claimInitialAdminPassword(
  password: string,
): Promise<{ ok: true } | { ok: false; reason: string; status: number }> {
  const config = loadConfig();
  if (config.adminPasscode.length > 0) {
    return {
      ok: false,
      status: 409,
      reason: 'Admin passcode is managed by the ADMIN_PASSCODE environment variable.',
    };
  }
  if (password.length < 10 || password.length > 128) {
    return {
      ok: false,
      status: 400,
      reason: 'Password must be between 10 and 128 characters.',
    };
  }
  const encoded = hashPassword(password);
  const claimed = await claimAdminPasswordHash(encoded);
  if (!claimed) {
    return {
      ok: false,
      status: 409,
      reason: 'An admin password has already been claimed. Sign in instead.',
    };
  }
  return { ok: true };
}

export async function issueAdminSession(): Promise<{ token: string; expiresAt: string }> {
  const now = Date.now();
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = now + SESSION_TTL_MS;
  await createAdminSessionRecord(hashToken(token), now, expiresAt, MAX_ACTIVE_SESSIONS);
  return { token, expiresAt: new Date(expiresAt).toISOString() };
}

export function extractBearerToken(req: Pick<ApiRequest, 'headers'>): string {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string') {
    return '';
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : '';
}

export async function revokeAdminSession(req: Pick<ApiRequest, 'headers'>): Promise<void> {
  const token = extractBearerToken(req);
  if (token) {
    await deleteAdminSessionRecord(hashToken(token));
  }
}

export async function isAdminAuthenticated(req: Pick<ApiRequest, 'headers'>): Promise<boolean> {
  const bearer = extractBearerToken(req);
  if (bearer) {
    const hashed = hashToken(bearer);
    const expiresAt = await getAdminSessionExpiry(hashed);
    if (expiresAt !== null) {
      if (expiresAt > Date.now()) {
        return true;
      }
      await deleteAdminSessionRecord(hashed);
    }
  }

  const config = loadConfig();
  const apiKeyHeader = req.headers['x-admin-key'];
  if (config.adminPasscode.length > 0 && typeof apiKeyHeader === 'string' && apiKeyHeader.trim()) {
    return constantTimeEqual(apiKeyHeader.trim(), config.adminPasscode);
  }

  return false;
}

/** Sends the 401 itself and returns false when the caller is not an admin. */
export async function requireAdmin(req: ApiRequest, res: ApiResponse): Promise<boolean> {
  if (await isAdminAuthenticated(req)) {
    return true;
  }
  res.status(401).json({
    error: 'Admin authentication required.',
    authMode: await getAdminAuthMode(),
  });
  return false;
}

export async function hasValidPaymentClientAccess(req: ApiRequest): Promise<boolean> {
  const config = loadConfig();
  if (!config.paymentApiKey) {
    return true;
  }
  if (await isAdminAuthenticated(req)) {
    return true;
  }
  const apiKeyHeader = req.headers['x-api-key'];
  if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim()) {
    return constantTimeEqual(apiKeyHeader.trim(), config.paymentApiKey);
  }
  const bearer = extractBearerToken(req);
  if (bearer) {
    return constantTimeEqual(bearer, config.paymentApiKey);
  }
  return false;
}

export function hasValidCallbackToken(req: ApiRequest): boolean {
  const config = loadConfig();
  if (!config.callbackToken) {
    return true;
  }
  const tokenParam = req.query.token;
  if (typeof tokenParam !== 'string' || !tokenParam.trim()) {
    return false;
  }
  return constantTimeEqual(tokenParam.trim(), config.callbackToken);
}
