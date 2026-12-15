import crypto from 'node:crypto';
import { getServerConfig } from '../config.ts';
import { ProviderError, type KnowledgeSyncProvider, type SyncedExternalDocument } from './types.ts';

const SUPPORTED_SHAREPOINT_EXT = /\.(pdf|docx|xlsx|csv|txt|md)$/i;

interface TokenCache {
  accessToken: string;
  expiresAtMs: number;
}

/**
 * Optional read-only Microsoft Graph / SharePoint Online incremental delta sync adapter.
 * - Uses OAuth 2.0 client credentials (never logs tokens; does not depend on static bearer tokens).
 * - Handles pagination (@odata.nextLink), 429 Retry-After throttling, 410 expired delta reset,
 *   deleted items, approved library allow-list, and explicit dry-run mode.
 * - Disabled by default until enabled by an administrator via SHAREPOINT_ENABLED=true.
 */
export class SharePointGraphSyncAdapter implements KnowledgeSyncProvider {
  public readonly name = 'sharepoint_online';
  public readonly readOnly = true as const;
  private tokenCache: TokenCache | null = null;
  private readonly checkpoints = new Map<string, string>();

  private checkpointKey(orgId: string, siteId: string, driveId: string): string {
    return `${orgId}::${siteId}::${driveId}`;
  }

  getPersistedDeltaToken(orgId: string, siteId: string, driveId: string): string | undefined {
    return this.checkpoints.get(this.checkpointKey(orgId, siteId, driveId));
  }

  private async acquireAppToken(signal?: AbortSignal): Promise<string | null> {
    const cfg = getServerConfig();
    if (!cfg.sharepoint.enabled) return null;

    if (this.tokenCache && Date.now() < this.tokenCache.expiresAtMs - 60_000) {
      return this.tokenCache.accessToken;
    }

    const { tenantId, clientId, clientSecret } = cfg.sharepoint;
    if (!tenantId || !clientId || !clientSecret) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: this.name,
        publicMessage: 'SharePoint sync is enabled but OAuth client credentials are incomplete.',
        httpStatus: 500,
      });
    }

    const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
      scope: 'https://graph.microsoft.com/.default',
    });

    const res = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal,
    });

    if (!res.ok) {
      throw new ProviderError({
        code: 'PROVIDER_AUTH_FAILED',
        provider: this.name,
        publicMessage: `Failed to acquire Microsoft Graph token (${res.status}).`,
        retryable: res.status >= 500,
        httpStatus: 502,
      });
    }

    const payload = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!payload.access_token) {
      throw new ProviderError({
        code: 'PROVIDER_AUTH_FAILED',
        provider: this.name,
        publicMessage: 'Microsoft Graph token response did not include an access token.',
        httpStatus: 502,
      });
    }

    this.tokenCache = {
      accessToken: payload.access_token,
      expiresAtMs: Date.now() + (payload.expires_in ?? 3600) * 1000,
    };
    return payload.access_token;
  }

  private async fetchWithThrottleRetry(
    url: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
    maxRetries = 3,
  ): Promise<Response> {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await fetch(url, { headers, signal });
      if (res.status !== 429 && res.status !== 503) {
        return res;
      }
      if (attempt === maxRetries) return res;
      const retryAfterSec = Number(res.headers.get('Retry-After') || '1');
      const delayMs = Math.min(10_000, Math.max(100, retryAfterSec * 1000));
      await new Promise((r) => setTimeout(r, delayMs));
    }
    throw new ProviderError({
      code: 'PROVIDER_UPSTREAM_ERROR',
      provider: this.name,
      publicMessage: 'Microsoft Graph request exhausted retries.',
      retryable: true,
      httpStatus: 502,
    });
  }

  async syncDelta(params: {
    orgId: string;
    siteId: string;
    driveId: string;
    deltaToken?: string;
    dryRun?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    documents: SyncedExternalDocument[];
    deletedExternalIds: string[];
    nextDeltaToken: string;
    mode: 'live_graph' | 'configured_dry_run';
    pagesFetched: number;
  }> {
    const cfg = getServerConfig();
    if (
      cfg.sharepoint.allowedLibraries.length > 0 &&
      !cfg.sharepoint.allowedLibraries.includes(params.driveId)
    ) {
      throw new ProviderError({
        code: 'PROVIDER_FORBIDDEN_TENANT_ACCESS',
        provider: this.name,
        publicMessage: 'Requested SharePoint drive/library is not in the organization allow-list.',
        httpStatus: 403,
      });
    }

    const token = params.dryRun ? null : await this.acquireAppToken(params.signal);
    const persistedToken = params.deltaToken || this.getPersistedDeltaToken(params.orgId, params.siteId, params.driveId);

    if (!token) {
      const nextToken = persistedToken || `delta_ready_${params.orgId}_${params.driveId}`;
      this.checkpoints.set(this.checkpointKey(params.orgId, params.siteId, params.driveId), nextToken);
      return {
        documents: [],
        deletedExternalIds: [],
        nextDeltaToken: nextToken,
        mode: 'configured_dry_run',
        pagesFetched: 0,
      };
    }

    const baseDeltaUrl = `https://graph.microsoft.com/v1.0/sites/${encodeURIComponent(params.siteId)}/drives/${encodeURIComponent(params.driveId)}/root/delta`;
    let nextUrl: string | null = persistedToken
      ? `${baseDeltaUrl}?token=${encodeURIComponent(persistedToken)}`
      : baseDeltaUrl;

    const docs: SyncedExternalDocument[] = [];
    const deletedExternalIds: string[] = [];
    let pagesFetched = 0;
    let finalDeltaToken = persistedToken || '';
    let resetAttempted = false;

    while (nextUrl && pagesFetched < 25) {
      pagesFetched += 1;
      const res = await this.fetchWithThrottleRetry(
        nextUrl,
        { Authorization: `Bearer ${token}` },
        params.signal,
      );

      // Handle expired delta token (HTTP 410 Gone) by resetting to full delta crawl once
      if (res.status === 410 && !resetAttempted) {
        resetAttempted = true;
        nextUrl = baseDeltaUrl;
        continue;
      }

      if (!res.ok) {
        throw new ProviderError({
          code: res.status === 429 ? 'PROVIDER_QUOTA_EXCEEDED' : 'PROVIDER_UPSTREAM_ERROR',
          provider: this.name,
          publicMessage: `SharePoint Graph delta query failed (${res.status}).`,
          retryable: res.status >= 500 || res.status === 429,
          httpStatus: res.status === 429 ? 429 : 502,
        });
      }

      const body = (await res.json()) as {
        value?: Array<{
          id: string;
          name?: string;
          deleted?: { state?: string };
          lastModifiedDateTime?: string;
          webUrl?: string;
          file?: { mimeType?: string };
          '@microsoft.graph.downloadUrl'?: string;
        }>;
        '@odata.nextLink'?: string;
        '@odata.deltaLink'?: string;
      };

      for (const item of body.value ?? []) {
        if (item.deleted) {
          deletedExternalIds.push(item.id);
          continue;
        }
        if (!item.file || !item.name || !item['@microsoft.graph.downloadUrl']) continue;
        if (!SUPPORTED_SHAREPOINT_EXT.test(item.name)) continue;

        const dl = await this.fetchWithThrottleRetry(item['@microsoft.graph.downloadUrl'], {}, params.signal);
        if (!dl.ok) continue;
        const buf = Buffer.from(await dl.arrayBuffer());
        const isPlainText = /\.(txt|md|csv)$/i.test(item.name);

        docs.push({
          externalId: item.id,
          title: item.name.replace(/\.[^.]+$/, ''),
          fileName: item.name,
          department: 'SharePoint Knowledge Sync',
          modifiedAt: item.lastModifiedDateTime || new Date().toISOString(),
          downloadUrl: item.webUrl || '',
          sha256Hash: crypto.createHash('sha256').update(buf).digest('hex'),
          buffer: buf,
          textContent: isPlainText ? buf.toString('utf8') : '',
          libraryName: params.driveId,
        });
      }

      if (body['@odata.deltaLink']) {
        finalDeltaToken = body['@odata.deltaLink'].split('token=').pop() || finalDeltaToken;
      }
      nextUrl = body['@odata.nextLink'] ?? null;
    }

    const nextDeltaToken = finalDeltaToken || `delta_${params.orgId}_${params.driveId}`;
    this.checkpoints.set(this.checkpointKey(params.orgId, params.siteId, params.driveId), nextDeltaToken);

    return {
      documents: docs,
      deletedExternalIds,
      nextDeltaToken,
      mode: 'live_graph',
      pagesFetched,
    };
  }

  resetForTesting(): void {
    this.tokenCache = null;
    this.checkpoints.clear();
  }
}

export const sharepointSyncAdapter = new SharePointGraphSyncAdapter();
