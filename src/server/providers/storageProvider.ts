import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getServerConfig } from '../config.ts';
import { ProviderError, type StorageProvider, type StoredObjectMeta } from './types.ts';

const SAFE_ORG_ID_PATTERN = /^[a-zA-Z0-9_-]{2,128}$/;

function assertSafeTenantKey(orgId: string, objectKey: string, providerName: string): void {
  if (!orgId || !SAFE_ORG_ID_PATTERN.test(orgId) || /[\\/]|\.\./.test(orgId)) {
    throw new ProviderError({
      code: 'PROVIDER_FORBIDDEN_TENANT_ACCESS',
      provider: providerName,
      publicMessage: 'Invalid tenant identifier for object storage.',
      httpStatus: 403,
    });
  }
  if (!objectKey || objectKey.includes('..') || objectKey.includes('\\') || objectKey.includes('\0')) {
    throw new ProviderError({
      code: 'PROVIDER_FORBIDDEN_TENANT_ACCESS',
      provider: providerName,
      publicMessage: 'Invalid storage object key.',
      httpStatus: 403,
    });
  }
  const expectedPrefix = `tenants/${orgId}/`;
  if (!objectKey.startsWith(expectedPrefix)) {
    throw new ProviderError({
      code: 'PROVIDER_FORBIDDEN_TENANT_ACCESS',
      provider: providerName,
      publicMessage: 'FORBIDDEN_CROSS_TENANT_STORAGE_ACCESS',
      httpStatus: 403,
    });
  }
}

function sanitizeFileSegment(fileName: string): string {
  const base = fileName.replace(/^.*[\\/]/, '');
  return base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'document.bin';
}

function computeSha256(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Self-hosted Local Filesystem Object Store (DEFAULT).
 * - Stores uploaded documents outside the public web root (`MERIDIAN_STORAGE_DIR`).
 * - Isolates each organization into its own directory using UUID filenames (never user paths).
 * - Enforces `path.resolve` + trailing `path.sep` confinement AND `fs.lstat` / `fs.realpath`
 *   symlink traversal rejection on every read, write, head, and delete operation.
 * - Verifies SHA-256 checksums on both write and read.
 */
export class LocalFilesystemStorageAdapter implements StorageProvider {
  public readonly name = 'local_fs';
  public readonly isDevelopmentAdapter = false;
  public readonly authMode = 'local_fs' as const;
  private readonly baseDir: string;

  constructor(baseDir: string) {
    const resolved = path.resolve(baseDir);
    const publicDir = path.resolve(process.cwd(), 'public');
    if (resolved === publicDir || resolved.startsWith(`${publicDir}${path.sep}`)) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: 'local_fs',
        publicMessage: 'MERIDIAN_STORAGE_DIR must be outside the public web root.',
        httpStatus: 500,
      });
    }
    this.baseDir = resolved;
  }

  private resolveConfinedPath(orgId: string, objectKey: string): {
    binPath: string;
    metaPath: string;
    orgRoot: string;
  } {
    assertSafeTenantKey(orgId, objectKey, this.name);

    const relFromBase = objectKey.replace(/^\/+/, '');
    const orgRoot = path.resolve(this.baseDir, 'tenants', orgId);
    const binPath = path.resolve(this.baseDir, relFromBase);
    const metaPath = `${binPath}.meta.json`;

    const basePrefix = `${this.baseDir}${path.sep}`;
    const orgPrefix = `${orgRoot}${path.sep}`;
    if (!binPath.startsWith(basePrefix) || !binPath.startsWith(orgPrefix)) {
      throw new ProviderError({
        code: 'PROVIDER_FORBIDDEN_TENANT_ACCESS',
        provider: this.name,
        publicMessage: 'FORBIDDEN_CROSS_TENANT_STORAGE_ACCESS',
        httpStatus: 403,
      });
    }

    return { binPath, metaPath, orgRoot };
  }

  private async assertNoSymlinkEscape(targetPath: string, expectedParentDir: string): Promise<void> {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      throw new ProviderError({
        code: 'PROVIDER_FORBIDDEN_TENANT_ACCESS',
        provider: this.name,
        publicMessage: 'Symlink access is not permitted in private document storage.',
        httpStatus: 403,
      });
    }
    const [realTarget, realBase, realOrg] = await Promise.all([
      fs.realpath(targetPath),
      fs.realpath(this.baseDir),
      fs.realpath(expectedParentDir),
    ]);
    if (
      !realTarget.startsWith(`${realBase}${path.sep}`) ||
      !realTarget.startsWith(`${realOrg}${path.sep}`)
    ) {
      throw new ProviderError({
        code: 'PROVIDER_FORBIDDEN_TENANT_ACCESS',
        provider: this.name,
        publicMessage: 'Resolved storage path escaped organization boundary.',
        httpStatus: 403,
      });
    }
  }

  async putPrivateObject(params: {
    orgId: string;
    fileName: string;
    contentType: string;
    buffer: Buffer;
    expectedSha256?: string;
    retentionClass?: string;
  }): Promise<StoredObjectMeta> {
    const sha256Hash = computeSha256(params.buffer);
    if (params.expectedSha256 && params.expectedSha256 !== sha256Hash) {
      throw new ProviderError({
        code: 'PROVIDER_INTEGRITY_MISMATCH',
        provider: this.name,
        publicMessage: 'Uploaded object SHA-256 checksum does not match expected hash.',
        httpStatus: 400,
      });
    }

    // Use purely random UUID filenames on disk so untrusted filenames never touch the filesystem path
    const uuidName = `${crypto.randomUUID()}.bin`;
    const objectKey = `tenants/${params.orgId}/objects/${uuidName}`;
    const { binPath, metaPath, orgRoot } = this.resolveConfinedPath(params.orgId, objectKey);

    await fs.mkdir(path.dirname(binPath), { recursive: true, mode: 0o700 });

    const meta: StoredObjectMeta = {
      objectKey,
      orgId: params.orgId,
      fileName: sanitizeFileSegment(params.fileName),
      sha256Hash,
      sizeBytes: params.buffer.length,
      contentType: params.contentType,
      createdAt: new Date().toISOString(),
      storageProvider: this.name,
      retentionClass: params.retentionClass || 'standard',
    };

    // Atomic write via sibling temp file + rename
    const tmpBin = `${binPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const tmpMeta = `${metaPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(tmpBin, params.buffer, { mode: 0o600 });
      await fs.rename(tmpBin, binPath);
      await fs.writeFile(tmpMeta, JSON.stringify(meta, null, 2), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmpMeta, metaPath);
      await this.assertNoSymlinkEscape(binPath, orgRoot);
      return meta;
    } catch (err) {
      await fs.rm(tmpBin, { force: true }).catch(() => undefined);
      await fs.rm(tmpMeta, { force: true }).catch(() => undefined);
      if (err instanceof ProviderError) throw err;
      throw new ProviderError({
        code: 'PROVIDER_UPSTREAM_ERROR',
        provider: this.name,
        publicMessage: 'Failed to persist document to local filesystem storage.',
        httpStatus: 500,
        cause: err,
      });
    }
  }

  async getPrivateObject(
    orgId: string,
    objectKey: string,
    options?: { expectedSha256?: string },
  ): Promise<Buffer> {
    const { binPath, metaPath, orgRoot } = this.resolveConfinedPath(orgId, objectKey);
    try {
      await this.assertNoSymlinkEscape(binPath, orgRoot);
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        throw new ProviderError({
          code: 'PROVIDER_OBJECT_NOT_FOUND',
          provider: this.name,
          publicMessage: 'Requested object was not found in private storage.',
          httpStatus: 404,
        });
      }
      throw new ProviderError({
        code: 'PROVIDER_UPSTREAM_ERROR',
        provider: this.name,
        publicMessage: 'Unable to access private storage object.',
        httpStatus: 500,
        cause: err,
      });
    }

    const buffer = await fs.readFile(binPath);
    let storedHash: string | undefined;
    try {
      await this.assertNoSymlinkEscape(metaPath, orgRoot);
      const rawMeta = await fs.readFile(metaPath, 'utf8');
      const parsed = JSON.parse(rawMeta) as StoredObjectMeta;
      if (parsed.orgId !== orgId) {
        throw new ProviderError({
          code: 'PROVIDER_FORBIDDEN_TENANT_ACCESS',
          provider: this.name,
          publicMessage: 'FORBIDDEN_CROSS_TENANT_STORAGE_ACCESS',
          httpStatus: 403,
        });
      }
      storedHash = parsed.sha256Hash;
    } catch (err) {
      if (err instanceof ProviderError) throw err;
    }

    const expected = options?.expectedSha256 || storedHash;
    if (expected && computeSha256(buffer) !== expected) {
      throw new ProviderError({
        code: 'PROVIDER_INTEGRITY_MISMATCH',
        provider: this.name,
        publicMessage: 'Stored object failed SHA-256 integrity verification.',
        httpStatus: 500,
      });
    }

    return buffer;
  }

  async deletePrivateObject(orgId: string, objectKey: string): Promise<void> {
    const { binPath, metaPath, orgRoot } = this.resolveConfinedPath(orgId, objectKey);
    try {
      await this.assertNoSymlinkEscape(binPath, orgRoot);
      await fs.unlink(binPath);
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw new ProviderError({
          code: 'PROVIDER_UPSTREAM_ERROR',
          provider: this.name,
          publicMessage: 'Unable to delete document from local storage.',
          httpStatus: 500,
          cause: err,
        });
      }
    }
    await fs.rm(metaPath, { force: true }).catch(() => undefined);
  }

  async headPrivateObject(orgId: string, objectKey: string): Promise<StoredObjectMeta | null> {
    const { metaPath, orgRoot } = this.resolveConfinedPath(orgId, objectKey);
    try {
      await this.assertNoSymlinkEscape(metaPath, orgRoot);
      const raw = await fs.readFile(metaPath, 'utf8');
      const parsed = JSON.parse(raw) as StoredObjectMeta;
      if (parsed.orgId !== orgId) return null;
      return parsed;
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      return null;
    }
  }
}

/**
 * Private in-memory object store enforcing strict tenant-prefix isolation and SHA-256 verification.
 * TEST ADAPTER ONLY — default self-hosted deployments use MERIDIAN_STORAGE_PROVIDER=local_fs.
 */
export class PrivateMemoryObjectStore implements StorageProvider {
  public readonly name = 'private_memory';
  public readonly isDevelopmentAdapter = true;
  public readonly authMode = 'memory' as const;
  private readonly objects = new Map<string, { orgId: string; buffer: Buffer; meta: StoredObjectMeta }>();

  async putPrivateObject(params: {
    orgId: string;
    fileName: string;
    contentType: string;
    buffer: Buffer;
    expectedSha256?: string;
    retentionClass?: string;
  }): Promise<StoredObjectMeta> {
    const sha256Hash = computeSha256(params.buffer);
    if (params.expectedSha256 && params.expectedSha256 !== sha256Hash) {
      throw new ProviderError({
        code: 'PROVIDER_INTEGRITY_MISMATCH',
        provider: this.name,
        publicMessage: 'Uploaded object SHA-256 checksum does not match expected hash.',
        httpStatus: 400,
      });
    }

    const safeFile = sanitizeFileSegment(params.fileName);
    const objectKey = `tenants/${params.orgId}/objects/${sha256Hash.slice(0, 16)}_${crypto.randomUUID().slice(0, 8)}_${safeFile}`;
    assertSafeTenantKey(params.orgId, objectKey, this.name);

    const meta: StoredObjectMeta = {
      objectKey,
      orgId: params.orgId,
      fileName: params.fileName,
      sha256Hash,
      sizeBytes: params.buffer.length,
      contentType: params.contentType,
      createdAt: new Date().toISOString(),
      storageProvider: this.name,
      retentionClass: params.retentionClass || 'standard',
    };

    this.objects.set(objectKey, { orgId: params.orgId, buffer: Buffer.from(params.buffer), meta });
    return meta;
  }

  async getPrivateObject(
    orgId: string,
    objectKey: string,
    options?: { expectedSha256?: string },
  ): Promise<Buffer> {
    assertSafeTenantKey(orgId, objectKey, this.name);
    const entry = this.objects.get(objectKey);
    if (!entry) {
      throw new ProviderError({
        code: 'PROVIDER_OBJECT_NOT_FOUND',
        provider: this.name,
        publicMessage: 'Requested object was not found in private storage.',
        httpStatus: 404,
      });
    }
    if (entry.orgId !== orgId) {
      throw new ProviderError({
        code: 'PROVIDER_FORBIDDEN_TENANT_ACCESS',
        provider: this.name,
        publicMessage: 'FORBIDDEN_CROSS_TENANT_STORAGE_ACCESS',
        httpStatus: 403,
      });
    }
    const actualHash = computeSha256(entry.buffer);
    const expected = options?.expectedSha256 || entry.meta.sha256Hash;
    if (expected && actualHash !== expected) {
      throw new ProviderError({
        code: 'PROVIDER_INTEGRITY_MISMATCH',
        provider: this.name,
        publicMessage: 'Stored object failed SHA-256 integrity verification.',
        httpStatus: 500,
      });
    }
    return Buffer.from(entry.buffer);
  }

  async deletePrivateObject(orgId: string, objectKey: string): Promise<void> {
    assertSafeTenantKey(orgId, objectKey, this.name);
    const entry = this.objects.get(objectKey);
    if (entry && entry.orgId !== orgId) {
      throw new ProviderError({
        code: 'PROVIDER_FORBIDDEN_TENANT_ACCESS',
        provider: this.name,
        publicMessage: 'FORBIDDEN_CROSS_TENANT_STORAGE_ACCESS',
        httpStatus: 403,
      });
    }
    this.objects.delete(objectKey);
  }

  async headPrivateObject(orgId: string, objectKey: string): Promise<StoredObjectMeta | null> {
    assertSafeTenantKey(orgId, objectKey, this.name);
    const entry = this.objects.get(objectKey);
    if (!entry || entry.orgId !== orgId) return null;
    return { ...entry.meta };
  }
}

interface ManagedIdentityTokenCache {
  accessToken: string;
  expiresAtMs: number;
}

/**
 * Optional Azure Blob Storage adapter (disabled by default; never required).
 */
export class AzureBlobStorageAdapter implements StorageProvider {
  public readonly name = 'azure_blob';
  public readonly isDevelopmentAdapter = false;
  public readonly authMode: 'managed_identity' | 'bearer_token';
  private readonly accountName: string;
  private readonly containerName: string;
  private readonly staticBearerToken?: string;
  private readonly managedIdentityClientId?: string;
  private readonly timeoutMs: number;
  private tokenCache: ManagedIdentityTokenCache | null = null;

  constructor(config: {
    accountName: string;
    containerName: string;
    authMode: 'managed_identity' | 'bearer_token';
    bearerToken?: string;
    managedIdentityClientId?: string;
    timeoutMs?: number;
  }) {
    if (!config.accountName || !config.containerName) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: 'azure_blob',
        publicMessage: 'Azure Blob Storage account or container is not configured.',
        httpStatus: 500,
      });
    }
    if (config.authMode === 'bearer_token' && !config.bearerToken) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: 'azure_blob',
        publicMessage: 'AZURE_STORAGE_BEARER_TOKEN is required when AZURE_STORAGE_AUTH_MODE=bearer_token.',
        httpStatus: 500,
      });
    }
    this.accountName = config.accountName;
    this.containerName = config.containerName;
    this.authMode = config.authMode;
    this.staticBearerToken = config.bearerToken;
    this.managedIdentityClientId = config.managedIdentityClientId;
    this.timeoutMs = config.timeoutMs ?? 20_000;
  }

  private blobUrl(objectKey: string): string {
    const encodedKey = objectKey
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `https://${encodeURIComponent(this.accountName)}.blob.core.windows.net/${encodeURIComponent(this.containerName)}/${encodedKey}`;
  }

  private async getBearerToken(signal?: AbortSignal): Promise<string> {
    if (this.authMode === 'bearer_token') {
      if (!this.staticBearerToken) {
        throw new ProviderError({
          code: 'PROVIDER_NOT_CONFIGURED',
          provider: this.name,
          publicMessage: 'Azure Blob Storage bearer token is unavailable.',
          httpStatus: 500,
        });
      }
      return this.staticBearerToken;
    }

    if (this.tokenCache && Date.now() < this.tokenCache.expiresAtMs - 60_000) {
      return this.tokenCache.accessToken;
    }

    const resource = 'https://storage.azure.com/';
    const identityEndpoint = process.env.IDENTITY_ENDPOINT;
    const identityHeader = process.env.IDENTITY_HEADER;

    let tokenUrl: string;
    const headers: Record<string, string> = {};

    if (identityEndpoint && identityHeader) {
      const params = new URLSearchParams({
        'api-version': '2019-08-01',
        resource,
      });
      if (this.managedIdentityClientId) {
        params.set('client_id', this.managedIdentityClientId);
      }
      tokenUrl = `${identityEndpoint}?${params.toString()}`;
      headers['X-IDENTITY-HEADER'] = identityHeader;
    } else {
      const params = new URLSearchParams({
        'api-version': '2018-02-01',
        resource,
      });
      if (this.managedIdentityClientId) {
        params.set('client_id', this.managedIdentityClientId);
      }
      tokenUrl = `http://169.254.169.254/metadata/identity/oauth2/token?${params.toString()}`;
      headers.Metadata = 'true';
    }

    try {
      const res = await fetch(tokenUrl, { headers, signal });
      if (!res.ok) {
        throw new ProviderError({
          code: 'PROVIDER_AUTH_FAILED',
          provider: this.name,
          publicMessage: 'Unable to acquire Azure Managed Identity token for Blob Storage.',
          retryable: res.status >= 500,
          httpStatus: 502,
        });
      }
      const data = (await res.json()) as { access_token?: string; expires_on?: string; expires_in?: string };
      if (!data.access_token) {
        throw new ProviderError({
          code: 'PROVIDER_AUTH_FAILED',
          provider: this.name,
          publicMessage: 'Managed Identity token response was missing an access token.',
          httpStatus: 502,
        });
      }
      const expiresAtMs = data.expires_on
        ? Number(data.expires_on) * 1000
        : Date.now() + Number(data.expires_in || 300) * 1000;
      this.tokenCache = { accessToken: data.access_token, expiresAtMs };
      return data.access_token;
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError({
        code: 'PROVIDER_AUTH_FAILED',
        provider: this.name,
        publicMessage: 'Managed Identity token endpoint is unreachable.',
        retryable: true,
        httpStatus: 502,
        cause: err,
      });
    }
  }

  async putPrivateObject(params: {
    orgId: string;
    fileName: string;
    contentType: string;
    buffer: Buffer;
    expectedSha256?: string;
    retentionClass?: string;
    signal?: AbortSignal;
  }): Promise<StoredObjectMeta> {
    const sha256Hash = computeSha256(params.buffer);
    if (params.expectedSha256 && params.expectedSha256 !== sha256Hash) {
      throw new ProviderError({
        code: 'PROVIDER_INTEGRITY_MISMATCH',
        provider: this.name,
        publicMessage: 'Uploaded object SHA-256 checksum mismatch.',
        httpStatus: 400,
      });
    }

    const safeFile = sanitizeFileSegment(params.fileName);
    const objectKey = `tenants/${params.orgId}/objects/${sha256Hash.slice(0, 16)}_${crypto.randomUUID().slice(0, 8)}_${safeFile}`;
    assertSafeTenantKey(params.orgId, objectKey, this.name);

    const token = await this.getBearerToken(params.signal);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    params.signal?.addEventListener('abort', () => controller.abort(), { once: true });

    try {
      const res = await fetch(this.blobUrl(objectKey), {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'x-ms-version': '2023-11-03',
          'x-ms-blob-type': 'BlockBlob',
          'x-ms-meta-orgid': params.orgId,
          'x-ms-meta-sha256': sha256Hash,
          'x-ms-meta-retention': params.retentionClass || 'standard',
          'Content-Type': params.contentType,
          'Content-Length': String(params.buffer.length),
        },
        body: new Uint8Array(params.buffer),
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new ProviderError({
          code: 'PROVIDER_UPSTREAM_ERROR',
          provider: this.name,
          publicMessage: `Azure Blob Storage upload failed (${res.status}).`,
          retryable: res.status >= 500 || res.status === 429,
          httpStatus: 502,
        });
      }

      return {
        objectKey,
        orgId: params.orgId,
        fileName: params.fileName,
        sha256Hash,
        sizeBytes: params.buffer.length,
        contentType: params.contentType,
        createdAt: new Date().toISOString(),
        storageProvider: this.name,
        retentionClass: params.retentionClass || 'standard',
      };
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError({
        code: controller.signal.aborted ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UPSTREAM_ERROR',
        provider: this.name,
        publicMessage: 'Azure Blob Storage upload could not be completed.',
        retryable: true,
        httpStatus: controller.signal.aborted ? 504 : 502,
        cause: err,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async getPrivateObject(
    orgId: string,
    objectKey: string,
    options?: { expectedSha256?: string; signal?: AbortSignal },
  ): Promise<Buffer> {
    assertSafeTenantKey(orgId, objectKey, this.name);
    const token = await this.getBearerToken(options?.signal);
    const res = await fetch(this.blobUrl(objectKey), {
      headers: {
        Authorization: `Bearer ${token}`,
        'x-ms-version': '2023-11-03',
      },
      signal: options?.signal,
    });
    if (res.status === 404) {
      throw new ProviderError({
        code: 'PROVIDER_OBJECT_NOT_FOUND',
        provider: this.name,
        publicMessage: 'Requested object was not found in Azure Blob Storage.',
        httpStatus: 404,
      });
    }
    if (!res.ok) {
      throw new ProviderError({
        code: 'PROVIDER_UPSTREAM_ERROR',
        provider: this.name,
        publicMessage: `Azure Blob Storage download failed (${res.status}).`,
        retryable: res.status >= 500,
        httpStatus: 502,
      });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const storedHash = res.headers.get('x-ms-meta-sha256') || options?.expectedSha256;
    if (storedHash && computeSha256(buf) !== storedHash) {
      throw new ProviderError({
        code: 'PROVIDER_INTEGRITY_MISMATCH',
        provider: this.name,
        publicMessage: 'Downloaded blob failed SHA-256 integrity verification.',
        httpStatus: 500,
      });
    }
    return buf;
  }

  async deletePrivateObject(
    orgId: string,
    objectKey: string,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    assertSafeTenantKey(orgId, objectKey, this.name);
    const token = await this.getBearerToken(options?.signal);
    const res = await fetch(this.blobUrl(objectKey), {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
        'x-ms-version': '2023-11-03',
      },
      signal: options?.signal,
    });
    if (!res.ok && res.status !== 404) {
      throw new ProviderError({
        code: 'PROVIDER_UPSTREAM_ERROR',
        provider: this.name,
        publicMessage: `Azure Blob Storage delete failed (${res.status}).`,
        retryable: res.status >= 500,
        httpStatus: 502,
      });
    }
  }
}

let activeStorageProvider: StorageProvider | null = null;
let activeStorageKey = '';
const defaultMemoryStore = new PrivateMemoryObjectStore();

/**
 * Resolves configured StorageProvider.
 * Defaults to LocalFilesystemStorageAdapter (`MERIDIAN_STORAGE_PROVIDER=local_fs`).
 * FAILS CLOSED when optional `azure_blob` is selected without required config.
 */
export function getStorageProvider(): StorageProvider {
  if (activeStorageProvider && activeStorageKey === '__TEST__') {
    return activeStorageProvider;
  }

  const cfg = getServerConfig();
  const key = `${cfg.storageProvider}|${cfg.localStorage.baseDir}|${cfg.azureStorage.account ?? ''}|${cfg.azureStorage.container ?? ''}`;
  if (activeStorageProvider && activeStorageKey === key) {
    return activeStorageProvider;
  }

  if (cfg.storageProvider === 'azure_blob') {
    if (!cfg.azureStorage.account || !cfg.azureStorage.container) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: 'azure_blob',
        publicMessage: 'Azure Blob Storage is selected but AZURE_STORAGE_ACCOUNT or AZURE_STORAGE_CONTAINER is missing.',
        httpStatus: 500,
      });
    }
    activeStorageProvider = new AzureBlobStorageAdapter({
      accountName: cfg.azureStorage.account,
      containerName: cfg.azureStorage.container,
      authMode: cfg.azureStorage.authMode,
      bearerToken: cfg.azureStorage.bearerToken,
      managedIdentityClientId: cfg.azureStorage.managedIdentityClientId,
      timeoutMs: cfg.http.providerTimeoutMs,
    });
    activeStorageKey = key;
    return activeStorageProvider;
  }

  if (cfg.storageProvider === 'memory') {
    return defaultMemoryStore;
  }

  activeStorageProvider = new LocalFilesystemStorageAdapter(cfg.localStorage.baseDir);
  activeStorageKey = key;
  return activeStorageProvider;
}

export function setStorageProviderForTesting(provider: StorageProvider | null): void {
  activeStorageProvider = provider;
  activeStorageKey = provider ? '__TEST__' : '';
}
