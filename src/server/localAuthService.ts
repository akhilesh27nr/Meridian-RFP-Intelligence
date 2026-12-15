import crypto from 'node:crypto';
import { and, count, eq, isNull } from 'drizzle-orm';
import { getServerConfig } from './config.ts';
import {
  assertDatabaseConfiguredOrTest,
  isPostgresConfigured,
  withSystemTransaction,
} from './db/pool.ts';
import { authSessions, users } from './db/schema.ts';
import { serverAuditLedger } from './providers/auditChain.ts';
import { ProviderError, type OrgMembershipRecord, type VerifiedIdentity } from './providers/types.ts';
import { tenantRbacService } from './rbacService.ts';

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;

export interface LocalUserRecord {
  id: string;
  email: string;
  displayName: string;
  isActive: boolean;
  createdAt: string;
}

export interface LocalSessionRecord {
  id: string;
  userId: string;
  orgId: string | null;
  tokenHash: string;
  csrfToken: string;
  ipAddress: string | null;
  userAgent: string | null;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
}

export interface IssuedSession {
  sessionId: string;
  sessionToken: string;
  csrfToken: string;
  expiresAt: string;
  maxAgeSeconds: number;
}

export function validatePasswordStrength(password: string): string | null {
  if (typeof password !== 'string' || password.length < 12) {
    return 'Password must be at least 12 characters long.';
  }
  if (password.length > 128) {
    return 'Password must not exceed 128 characters.';
  }
  if (!/[a-z]/.test(password)) {
    return 'Password must include at least one lowercase letter.';
  }
  if (!/[A-Z]/.test(password)) {
    return 'Password must include at least one uppercase letter.';
  }
  if (!/[0-9]/.test(password)) {
    return 'Password must include at least one digit.';
  }
  if (!/[^A-Za-z0-9]/.test(password)) {
    return 'Password must include at least one symbol.';
  }
  return null;
}

/**
 * Hashes passwords using Node.js built-in scrypt with a 16-byte random salt.
 * Stored format: scrypt$<N>$<r>$<p>$<saltHex>$<derivedKeyHex>
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Verifies a password against a stored scrypt hash using constant-time comparison.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4];
  const expectedHex = parts[5];
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || !saltHex || !expectedHex) {
    return false;
  }
  try {
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(expectedHex, 'hex');
    const derived = await scryptAsync(password, salt, expected.length, {
      N,
      r,
      p,
    });
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function slugifyOrgId(orgName: string): string {
  const slug = orgName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return `org_${slug || 'workspace'}_${crypto.randomBytes(3).toString('hex')}`;
}

interface StoredUserInternal extends LocalUserRecord {
  passwordHash: string;
}

interface LoginAttemptTracker {
  failures: number;
  lockedUntilMs: number;
}

/**
 * Self-hosted local authentication & session management service.
 * - Uses Node.js `crypto.scrypt` password hashing with unique random salts.
 * - Stores ONLY SHA-256 hashes of session tokens in PostgreSQL `auth_sessions`.
 * - Enforces per-account brute-force lockout protection.
 * - Supports CLI admin bootstrap and one-time invite token onboarding.
 */
export class LocalAuthService {
  private readonly memUsersById = new Map<string, StoredUserInternal>();
  private readonly memUsersByEmail = new Map<string, string>();
  private readonly memSessionsByHash = new Map<string, LocalSessionRecord>();
  private readonly failedLogins = new Map<string, LoginAttemptTracker>();

  private checkLockout(emailLower: string): void {
    const tracker = this.failedLogins.get(emailLower);
    if (!tracker) return;
    if (tracker.lockedUntilMs > Date.now()) {
      const retrySec = Math.max(1, Math.ceil((tracker.lockedUntilMs - Date.now()) / 1000));
      throw new ProviderError({
        code: 'PROVIDER_AUTH_FAILED',
        provider: 'local',
        publicMessage: `Too many failed sign-in attempts. Try again in ${Math.ceil(retrySec / 60)} minute(s).`,
        httpStatus: 429,
      });
    }
    if (tracker.lockedUntilMs > 0 && tracker.lockedUntilMs <= Date.now()) {
      this.failedLogins.delete(emailLower);
    }
  }

  private recordLoginFailure(emailLower: string): void {
    const current = this.failedLogins.get(emailLower) ?? { failures: 0, lockedUntilMs: 0 };
    const nextFailures = current.failures + 1;
    const lockedUntilMs =
      nextFailures >= MAX_FAILED_LOGIN_ATTEMPTS ? Date.now() + LOCKOUT_WINDOW_MS : 0;
    this.failedLogins.set(emailLower, { failures: nextFailures, lockedUntilMs });
  }

  private clearLoginFailures(emailLower: string): void {
    this.failedLogins.delete(emailLower);
  }

  async hasAnyUsers(): Promise<boolean> {
    if (isPostgresConfigured()) {
      return withSystemTransaction(async ({ db }) => {
        const [{ total }] = await db.select({ total: count() }).from(users);
        return Number(total) > 0;
      });
    }
    assertDatabaseConfiguredOrTest('auth.hasAnyUsers');
    return this.memUsersById.size > 0;
  }

  async findUserByEmail(email: string): Promise<StoredUserInternal | null> {
    const emailLower = normalizeEmail(email);
    if (isPostgresConfigured()) {
      return withSystemTransaction(async ({ db }) => {
        const rows = await db
          .select()
          .from(users)
          .where(eq(users.email, emailLower))
          .limit(1);
        const row = rows[0];
        if (!row) return null;
        return {
          id: row.id,
          email: row.email,
          displayName: row.displayName,
          passwordHash: row.passwordHash,
          isActive: row.isActive,
          createdAt: row.createdAt.toISOString(),
        };
      });
    }
    assertDatabaseConfiguredOrTest('auth.findUserByEmail');
    const id = this.memUsersByEmail.get(emailLower);
    if (!id) return null;
    return this.memUsersById.get(id) ?? null;
  }

  async findUserById(userId: string): Promise<StoredUserInternal | null> {
    if (isPostgresConfigured()) {
      return withSystemTransaction(async ({ db }) => {
        const rows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
        const row = rows[0];
        if (!row) return null;
        return {
          id: row.id,
          email: row.email,
          displayName: row.displayName,
          passwordHash: row.passwordHash,
          isActive: row.isActive,
          createdAt: row.createdAt.toISOString(),
        };
      });
    }
    assertDatabaseConfiguredOrTest('auth.findUserById');
    return this.memUsersById.get(userId) ?? null;
  }

  async createUser(params: {
    email: string;
    password: string;
    displayName: string;
  }): Promise<LocalUserRecord> {
    const emailLower = normalizeEmail(params.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailLower)) {
      throw new Error('INVALID_EMAIL');
    }
    const pwErr = validatePasswordStrength(params.password);
    if (pwErr) {
      const err = new Error(pwErr);
      (err as Error & { code: string }).code = 'WEAK_PASSWORD';
      throw err;
    }

    const existing = await this.findUserByEmail(emailLower);
    if (existing) {
      throw new Error('USER_ALREADY_EXISTS');
    }

    const passwordHash = await hashPassword(params.password);
    const id = `usr_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
    const displayName = params.displayName.trim() || emailLower.split('@')[0];
    const now = new Date();

    if (isPostgresConfigured()) {
      await withSystemTransaction(async ({ db }) => {
        await db.insert(users).values({
          id,
          email: emailLower,
          passwordHash,
          displayName,
          isActive: true,
          createdAt: now,
          updatedAt: now,
        });
      });
    } else {
      assertDatabaseConfiguredOrTest('auth.createUser');
      const stored: StoredUserInternal = {
        id,
        email: emailLower,
        displayName,
        passwordHash,
        isActive: true,
        createdAt: now.toISOString(),
      };
      this.memUsersById.set(id, stored);
      this.memUsersByEmail.set(emailLower, id);
    }

    return {
      id,
      email: emailLower,
      displayName,
      isActive: true,
      createdAt: now.toISOString(),
    };
  }

  /**
   * Bootstraps the initial organization and administrator account.
   * Used by `scripts/bootstrapAdmin.ts` and optional one-time web bootstrap.
   */
  async bootstrapInitialAdmin(params: {
    orgName: string;
    orgId?: string;
    email: string;
    password: string;
    displayName: string;
  }): Promise<{
    user: LocalUserRecord;
    orgId: string;
    orgName: string;
    membership: OrgMembershipRecord;
  }> {
    const orgName = params.orgName.trim() || 'Meridian Organization';
    const orgId =
      params.orgId && /^[a-zA-Z0-9_-]{3,128}$/.test(params.orgId.trim())
        ? params.orgId.trim()
        : slugifyOrgId(orgName);

    const user = await this.createUser({
      email: params.email,
      password: params.password,
      displayName: params.displayName,
    });

    await tenantRbacService.ensureOrganization({ orgId, name: orgName });
    const membership = await tenantRbacService.registerMemberDurable(
      {
        orgId,
        uid: user.id,
        email: user.email,
        displayName: user.displayName,
        role: 'org_admin',
        department: 'Proposal Management',
        status: 'active',
      },
      orgName,
    );

    await serverAuditLedger.appendDurable({
      orgId,
      actorUid: user.id,
      actorEmail: user.email,
      action: 'ORG_ADMIN_BOOTSTRAPPED',
      resourceType: 'organization',
      resourceId: orgId,
      summary: `Bootstrapped self-hosted organization "${orgName}" with initial org_admin account.`,
    });

    return { user, orgId, orgName, membership };
  }

  /**
   * Onboards an invited colleague by verifying a hashed one-time invite token,
   * creating their local account with scrypt password hashing, and joining the organization.
   */
  async registerViaInvite(params: {
    oneTimeToken: string;
    password: string;
    displayName: string;
  }): Promise<{
    user: LocalUserRecord;
    membership: OrgMembershipRecord;
  }> {
    const invite = await tenantRbacService.lookupInviteByToken(params.oneTimeToken);
    if (!invite) {
      throw new Error('INVITE_INVALID');
    }
    if (invite.status !== 'pending') {
      throw new Error('INVITE_NOT_PENDING');
    }
    if (Date.parse(invite.expiresAt) < Date.now()) {
      throw new Error('INVITE_EXPIRED');
    }

    const user = await this.createUser({
      email: invite.email,
      password: params.password,
      displayName: params.displayName,
    });

    const membership = await tenantRbacService.acceptInviteDurable({
      orgId: invite.orgId,
      oneTimeToken: params.oneTimeToken,
      uid: user.id,
      email: user.email,
      displayName: user.displayName,
    });

    return { user, membership };
  }

  /**
   * Authenticates email + password and issues a database-backed session token + CSRF token.
   */
  async loginWithPassword(params: {
    email: string;
    password: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<{
    user: LocalUserRecord;
    memberships: Array<OrgMembershipRecord & { orgName: string }>;
    activeOrgId: string | null;
    session: IssuedSession;
  }> {
    const emailLower = normalizeEmail(params.email);
    this.checkLockout(emailLower);

    const user = await this.findUserByEmail(emailLower);
    // Perform a dummy scrypt check when user does not exist to mitigate timing enumeration
    if (!user || !user.isActive) {
      await verifyPassword(
        params.password || 'dummy',
        `scrypt$16384$8$1$${'00'.repeat(16)}$${'00'.repeat(64)}`,
      );
      this.recordLoginFailure(emailLower);
      throw new ProviderError({
        code: 'PROVIDER_AUTH_FAILED',
        provider: 'local',
        publicMessage: 'Invalid email or password.',
        httpStatus: 401,
      });
    }

    const ok = await verifyPassword(params.password, user.passwordHash);
    if (!ok) {
      this.recordLoginFailure(emailLower);
      throw new ProviderError({
        code: 'PROVIDER_AUTH_FAILED',
        provider: 'local',
        publicMessage: 'Invalid email or password.',
        httpStatus: 401,
      });
    }

    this.clearLoginFailures(emailLower);
    const memberships = await tenantRbacService.listUserMemberships(user.id);
    const activeOrgId = memberships[0]?.orgId ?? null;
    const session = await this.createSession({
      userId: user.id,
      orgId: activeOrgId,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });

    if (activeOrgId) {
      await serverAuditLedger.appendDurable({
        orgId: activeOrgId,
        actorUid: user.id,
        actorEmail: user.email,
        action: 'AUTH_LOGIN_SUCCESS',
        resourceType: 'auth_session',
        resourceId: session.sessionId,
        summary: 'Signed in with local credentials.',
      });
    }

    return {
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        isActive: user.isActive,
        createdAt: user.createdAt,
      },
      memberships,
      activeOrgId,
      session,
    };
  }

  async createSession(params: {
    userId: string;
    orgId: string | null;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<IssuedSession> {
    const cfg = getServerConfig();
    const ttlSeconds = cfg.localAuth.sessionTtlHours * 3600;
    const sessionToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashSessionToken(sessionToken);
    const csrfToken = crypto.randomBytes(32).toString('base64url');
    const sessionId = `ses_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

    if (isPostgresConfigured()) {
      if (!params.orgId) {
        throw new ProviderError({
          code: 'PROVIDER_AUTH_FAILED',
          provider: 'local',
          publicMessage: 'Account does not belong to an active organization yet.',
          httpStatus: 403,
        });
      }
      await withSystemTransaction(async ({ db }) => {
        await db.insert(authSessions).values({
          id: sessionId,
          userId: params.userId,
          orgId: params.orgId!,
          tokenHash,
          csrfToken,
          ipAddress: params.ipAddress?.slice(0, 64) ?? '',
          userAgent: params.userAgent?.slice(0, 256) ?? '',
          expiresAt,
          createdAt: now,
        });
      });
    } else {
      assertDatabaseConfiguredOrTest('auth.createSession');
      this.memSessionsByHash.set(tokenHash, {
        id: sessionId,
        userId: params.userId,
        orgId: params.orgId,
        tokenHash,
        csrfToken,
        ipAddress: params.ipAddress?.slice(0, 64) ?? null,
        userAgent: params.userAgent?.slice(0, 256) ?? null,
        expiresAt: expiresAt.toISOString(),
        revokedAt: null,
        createdAt: now.toISOString(),
      });
    }

    return {
      sessionId,
      sessionToken,
      csrfToken,
      expiresAt: expiresAt.toISOString(),
      maxAgeSeconds: ttlSeconds,
    };
  }

  async verifySessionToken(rawToken: string): Promise<VerifiedIdentity> {
    if (!rawToken || rawToken.length < 16 || rawToken.length > 512) {
      throw new ProviderError({
        code: 'PROVIDER_AUTH_FAILED',
        provider: 'local',
        publicMessage: 'Invalid or expired session.',
        httpStatus: 401,
      });
    }
    const tokenHash = hashSessionToken(rawToken);
    const nowMs = Date.now();

    let session: LocalSessionRecord | null = null;
    if (isPostgresConfigured()) {
      session = await withSystemTransaction(async ({ db }) => {
        const rows = await db
          .select()
          .from(authSessions)
          .where(and(eq(authSessions.tokenHash, tokenHash), isNull(authSessions.revokedAt)))
          .limit(1);
        const row = rows[0];
        if (!row) return null;
        return {
          id: row.id,
          userId: row.userId,
          orgId: row.orgId,
          tokenHash: row.tokenHash,
          csrfToken: row.csrfToken,
          ipAddress: row.ipAddress,
          userAgent: row.userAgent,
          expiresAt: row.expiresAt.toISOString(),
          revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
          createdAt: row.createdAt.toISOString(),
        };
      });
    } else {
      assertDatabaseConfiguredOrTest('auth.verifySessionToken');
      session = this.memSessionsByHash.get(tokenHash) ?? null;
    }

    if (!session || session.revokedAt || Date.parse(session.expiresAt) <= nowMs) {
      throw new ProviderError({
        code: 'PROVIDER_AUTH_FAILED',
        provider: 'local',
        publicMessage: 'Session is invalid or expired. Please sign in again.',
        httpStatus: 401,
      });
    }

    const user = await this.findUserById(session.userId);
    if (!user || !user.isActive) {
      throw new ProviderError({
        code: 'PROVIDER_AUTH_FAILED',
        provider: 'local',
        publicMessage: 'Account is disabled or unavailable.',
        httpStatus: 401,
      });
    }

    return {
      uid: user.id,
      email: user.email,
      emailVerified: true,
      name: user.displayName,
      provider: 'local',
      sessionId: session.id,
      csrfToken: session.csrfToken,
      orgId: session.orgId ?? undefined,
    };
  }

  async revokeSessionByToken(rawToken: string): Promise<void> {
    if (!rawToken) return;
    const tokenHash = hashSessionToken(rawToken);
    const now = new Date();

    if (isPostgresConfigured()) {
      await withSystemTransaction(async ({ db }) => {
        await db
          .update(authSessions)
          .set({ revokedAt: now })
          .where(eq(authSessions.tokenHash, tokenHash));
      });
      return;
    }

    assertDatabaseConfiguredOrTest('auth.revokeSessionByToken');
    const session = this.memSessionsByHash.get(tokenHash);
    if (session) {
      session.revokedAt = now.toISOString();
    }
  }

  async revokeSessionById(sessionId: string, userId: string): Promise<boolean> {
    const now = new Date();
    if (isPostgresConfigured()) {
      return withSystemTransaction(async ({ db }) => {
        const res = await db
          .update(authSessions)
          .set({ revokedAt: now })
          .where(and(eq(authSessions.id, sessionId), eq(authSessions.userId, userId)))
          .returning({ id: authSessions.id });
        return res.length > 0;
      });
    }

    assertDatabaseConfiguredOrTest('auth.revokeSessionById');
    for (const session of this.memSessionsByHash.values()) {
      if (session.id === sessionId && session.userId === userId) {
        session.revokedAt = now.toISOString();
        return true;
      }
    }
    return false;
  }

  async listUserSessions(userId: string): Promise<Array<Omit<LocalSessionRecord, 'tokenHash' | 'csrfToken'>>> {
    const nowMs = Date.now();
    if (isPostgresConfigured()) {
      return withSystemTransaction(async ({ db }) => {
        const rows = await db
          .select()
          .from(authSessions)
          .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt)));
        return rows
          .filter((r) => r.expiresAt.getTime() > nowMs)
          .map((r) => ({
            id: r.id,
            userId: r.userId,
            orgId: r.orgId,
            ipAddress: r.ipAddress,
            userAgent: r.userAgent,
            expiresAt: r.expiresAt.toISOString(),
            revokedAt: null,
            createdAt: r.createdAt.toISOString(),
          }));
      });
    }

    assertDatabaseConfiguredOrTest('auth.listUserSessions');
    return Array.from(this.memSessionsByHash.values())
      .filter((s) => s.userId === userId && !s.revokedAt && Date.parse(s.expiresAt) > nowMs)
      .map(({ tokenHash: _t, csrfToken: _c, ...rest }) => rest);
  }

  resetForTesting(): void {
    this.memUsersById.clear();
    this.memUsersByEmail.clear();
    this.memSessionsByHash.clear();
    this.failedLogins.clear();
  }
}

export const localAuthService = new LocalAuthService();
