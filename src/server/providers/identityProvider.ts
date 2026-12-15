import { createRemoteJWKSet, jwtVerify } from 'jose';
import { getServerConfig } from '../config.ts';
import { localAuthService } from '../localAuthService.ts';
import { ProviderError, type IdentityProvider, type VerifiedIdentity } from './types.ts';

/**
 * Self-hosted local session identity provider (DEFAULT).
 * Verifies opaque database-backed session tokens issued via `/api/auth/login`
 * (sent either in HttpOnly `meridian_session` cookie or `Authorization: Bearer <token>`).
 * Requires zero paid SaaS or external identity subscriptions.
 */
export class LocalSessionIdentityProvider implements IdentityProvider {
  public readonly name = 'local';
  public readonly isDevelopmentAdapter = false;

  async verifyBearerToken(token: string): Promise<VerifiedIdentity> {
    return localAuthService.verifySessionToken(token);
  }
}

/**
 * Optional Microsoft Entra ID (Azure AD) OIDC JWT verification adapter.
 * Completely isolated and disabled by default; activated only when
 * MERIDIAN_AUTH_PROVIDER=entra_id with valid AZURE_TENANT_ID and AZURE_CLIENT_ID.
 */
export class EntraIdIdentityProvider implements IdentityProvider {
  public readonly name = 'entra_id';
  public readonly isDevelopmentAdapter = false;
  private readonly tenantId: string;
  private readonly expectedAudiences: string[];
  private readonly allowedTenantIds: Set<string>;
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(
    tenantId: string,
    clientId: string,
    allowedAudience?: string,
    allowedTenantIds: string[] = [tenantId],
  ) {
    if (!tenantId || !clientId) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: 'entra_id',
        publicMessage: 'Microsoft Entra ID authentication is not properly configured.',
        httpStatus: 500,
      });
    }
    this.tenantId = tenantId;
    const audSet = new Set<string>([clientId, `api://${clientId}`]);
    if (allowedAudience) {
      for (const a of allowedAudience.split(',').map((s) => s.trim()).filter(Boolean)) {
        audSet.add(a);
      }
    }
    this.expectedAudiences = Array.from(audSet);
    this.allowedTenantIds = new Set(allowedTenantIds.filter(Boolean));
    this.jwks = createRemoteJWKSet(
      new URL(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/discovery/v2.0/keys`),
      {
        cooldownDuration: 30_000,
        cacheMaxAge: 600_000,
        timeoutDuration: 8_000,
      },
    );
  }

  async verifyBearerToken(token: string): Promise<VerifiedIdentity> {
    try {
      const expectedIssuer = `https://login.microsoftonline.com/${this.tenantId}/v2.0`;
      const { payload } = await jwtVerify(token, this.jwks, {
        issuer: expectedIssuer,
        audience: this.expectedAudiences,
        clockTolerance: 5,
      });

      const tid = typeof payload.tid === 'string' ? payload.tid : '';
      if (this.allowedTenantIds.size > 0 && (!tid || !this.allowedTenantIds.has(tid))) {
        throw new ProviderError({
          code: 'PROVIDER_AUTH_FAILED',
          provider: this.name,
          publicMessage: 'Token tenant claim is not authorized for this workspace.',
          httpStatus: 401,
        });
      }

      const uid = String(payload.oid || payload.sub || '').trim();
      const email = String(payload.preferred_username || payload.email || payload.upn || '').trim();
      const name = String(payload.name || email || 'Enterprise User').trim();
      if (!uid || !email) {
        throw new ProviderError({
          code: 'PROVIDER_AUTH_FAILED',
          provider: this.name,
          publicMessage: 'Identity token is missing required subject or email claims.',
          httpStatus: 401,
        });
      }

      return {
        uid,
        email,
        emailVerified: true,
        name,
        provider: 'entra_id',
        tenantClaim: tid || this.tenantId,
        issuer: expectedIssuer,
      };
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError({
        code: 'PROVIDER_AUTH_FAILED',
        provider: this.name,
        publicMessage: 'Authentication token is invalid or expired.',
        httpStatus: 401,
        cause: err,
      });
    }
  }
}

let activeIdentityProvider: IdentityProvider | null = null;
let activeProviderKey = '';

/**
 * Resolves the configured identity provider.
 * Defaults to LocalSessionIdentityProvider (`MERIDIAN_AUTH_PROVIDER=local`).
 * Fails closed if optional `entra_id` is selected without valid credentials.
 */
export function getIdentityProvider(): IdentityProvider {
  const cfg = getServerConfig();
  const key = `${cfg.authProvider}|${cfg.azureAuth.tenantId ?? ''}|${cfg.azureAuth.clientId ?? ''}|${cfg.azureAuth.allowedAudience ?? ''}`;

  if (activeIdentityProvider && activeProviderKey === '__TEST__') {
    return activeIdentityProvider;
  }
  if (activeIdentityProvider && activeProviderKey === key) {
    return activeIdentityProvider;
  }

  if (cfg.authProvider === 'entra_id') {
    if (!cfg.azureAuth.tenantId || !cfg.azureAuth.clientId) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: 'entra_id',
        publicMessage: 'Microsoft Entra ID is selected but AZURE_TENANT_ID or AZURE_CLIENT_ID is missing.',
        httpStatus: 500,
      });
    }
    activeIdentityProvider = new EntraIdIdentityProvider(
      cfg.azureAuth.tenantId,
      cfg.azureAuth.clientId,
      cfg.azureAuth.allowedAudience,
      [cfg.azureAuth.tenantId],
    );
    activeProviderKey = key;
    return activeIdentityProvider;
  }

  activeIdentityProvider = new LocalSessionIdentityProvider();
  activeProviderKey = key;
  return activeIdentityProvider;
}

/**
 * Test-only hook for injecting a deterministic identity verifier in automated tests.
 */
export function setIdentityProviderForTesting(provider: IdentityProvider | null): void {
  activeIdentityProvider = provider;
  activeProviderKey = provider ? '__TEST__' : '';
}
