import crypto from 'node:crypto';
import type { CookieOptions, NextFunction, Request, Response } from 'express';
import { getServerConfig } from './config.ts';
import { DatabaseUnavailableError } from './db/pool.ts';
import { generateCorrelationId, logStructured } from './observability.ts';
import { getIdentityProvider } from './providers/identityProvider.ts';
import { ProviderError, type OrgMembershipRecord, type VerifiedIdentity } from './providers/types.ts';

const MAX_TOKEN_BYTES = 16_384;
export const SESSION_COOKIE_NAME = 'meridian_session';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export type AuthenticatedUser = VerifiedIdentity;

export interface AuthenticatedRequest extends Request {
  requestId?: string;
  authUser?: AuthenticatedUser;
  orgMember?: OrgMembershipRecord;
}

/**
 * Lightweight, strict RFC 6265 cookie parser with zero external dependencies.
 */
export function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  if (!header || typeof header !== 'string') return {};
  const result: Record<string, string> = {};
  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

export function buildSessionCookieOptions(req: Request, maxAgeSeconds: number): CookieOptions {
  const cfg = getServerConfig();
  const isHttpsRequest =
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    cfg.appUrl.startsWith('https://');

  const secure =
    cfg.localAuth.cookieSecure === 'true'
      ? true
      : cfg.localAuth.cookieSecure === 'false'
        ? false
        : isHttpsRequest;

  const sameSite = cfg.localAuth.cookieSameSite === 'none' && !secure ? 'lax' : cfg.localAuth.cookieSameSite;

  return {
    httpOnly: true,
    secure,
    sameSite,
    path: '/',
    maxAge: maxAgeSeconds * 1000,
  };
}

export function setSessionCookie(res: Response, req: Request, token: string, maxAgeSeconds: number): void {
  res.cookie(SESSION_COOKIE_NAME, token, buildSessionCookieOptions(req, maxAgeSeconds));
}

export function clearSessionCookie(res: Response, req: Request): void {
  res.clearCookie(SESSION_COOKIE_NAME, {
    ...buildSessionCookieOptions(req, 0),
    maxAge: undefined,
  });
}

function extractAuthCredential(req: Request): {
  token?: string;
  authMethod?: 'cookie' | 'bearer';
  error?: string;
} {
  const rawHeader = req.headers.authorization;
  if (Array.isArray(rawHeader)) {
    return { error: 'Multiple Authorization headers are not permitted.' };
  }
  if (rawHeader && typeof rawHeader === 'string') {
    const match = rawHeader.match(/^Bearer\s+([^\s]+)$/);
    if (!match) {
      return { error: 'Malformed Authorization header. Expected a single Bearer token.' };
    }
    const token = match[1];
    if (token.length === 0 || token.length > MAX_TOKEN_BYTES || /[\r\n\0]/.test(token)) {
      return { error: 'Invalid bearer token format.' };
    }
    return { token, authMethod: 'bearer' };
  }

  const cookies = parseCookies(req);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken && cookieToken.length <= MAX_TOKEN_BYTES && !/[\r\n\0]/.test(cookieToken)) {
    return { token: cookieToken, authMethod: 'cookie' };
  }

  return { error: 'Authentication required. Sign in to run protected workspace operations.' };
}

function timingSafeStringMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isOriginAllowedForRequest(req: Request, originHeader: string): boolean {
  const cfg = getServerConfig();
  if (cfg.allowedOrigins.includes(originHeader)) {
    return true;
  }
  const host = req.headers.host;
  if (host) {
    if (originHeader === `http://${host}` || originHeader === `https://${host}`) {
      return true;
    }
  }
  return false;
}

/**
 * Provider-neutral authentication middleware supporting:
 * - Self-hosted HttpOnly session cookies (`meridian_session`) with CSRF double-verification
 *   (`X-CSRF-Token` matching DB session `csrf_token` + `Origin` check on mutating requests)
 * - Explicit `Authorization: Bearer <token>` (for API clients, load tests, or optional Entra ID)
 */
export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const requestId = req.requestId || generateCorrelationId();
  req.requestId = requestId;

  const { token, authMethod, error } = extractAuthCredential(req);
  if (!token || !authMethod) {
    res.status(401).json({
      error: error || 'Authentication required.',
      code: 'AUTH_REQUIRED',
      requestId,
    });
    return;
  }

  try {
    const provider = getIdentityProvider();
    const identity = await provider.verifyBearerToken(token);

    if (!identity.uid || !identity.emailVerified) {
      res.status(403).json({
        error: 'Verified account identity is required for protected operations.',
        code: 'UNVERIFIED_IDENTITY',
        requestId,
      });
      return;
    }

    // Enforce CSRF token + Origin validation on cookie-authenticated state-changing requests
    if (authMethod === 'cookie' && MUTATING_METHODS.has(req.method.toUpperCase())) {
      const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (originHeader && !isOriginAllowedForRequest(req, originHeader)) {
        res.status(403).json({
          error: 'Request origin is not permitted for cookie-authenticated mutations.',
          code: 'CSRF_ORIGIN_MISMATCH',
          requestId,
        });
        return;
      }

      const providedCsrf = String(req.headers['x-csrf-token'] || '').trim();
      if (!identity.csrfToken || !providedCsrf || !timingSafeStringMatch(providedCsrf, identity.csrfToken)) {
        res.status(403).json({
          error: 'Missing or invalid CSRF token. Refresh the page and try again.',
          code: 'CSRF_INVALID',
          requestId,
        });
        return;
      }
    }

    req.authUser = { ...identity, authMethod };
    next();
  } catch (err) {
    if (err instanceof DatabaseUnavailableError) {
      logStructured('warn', {
        requestId,
        route: req.path,
        operation: 'auth.verify_session',
        statusCode: 503,
        errorCode: err.code,
      });
      res.status(503).json({
        error: err.message,
        code: err.code,
        runtimeProfile: err.runtimeProfile,
        unavailableServices: err.unavailableServices,
        localSetupCommand: err.localSetupCommand,
        requestId,
      });
      return;
    }

    const code = err instanceof ProviderError ? err.code : 'AUTH_VERIFICATION_FAILED';
    const status = err instanceof ProviderError && err.httpStatus === 500 ? 500 : 401;
    logStructured('warn', {
      requestId,
      route: req.path,
      operation: 'auth.verify_session',
      statusCode: status,
      errorCode: code,
    });
    res.status(status).json({
      error:
        status === 500
          ? 'Identity provider is not properly configured on the server.'
          : 'Invalid or expired authentication session. Please sign in again.',
      code,
      requestId,
    });
  }
}

/**
 * Backward-compatible alias for existing route imports and tests.
 */
export const requireFirebaseAuth = requireAuth;
