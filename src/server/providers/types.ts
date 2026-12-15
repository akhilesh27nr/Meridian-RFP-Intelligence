import type {
  ParsedDocumentResult,
  PhiPolicyMode,
  UserRole,
} from '../../types/domain.ts';

export type ProviderErrorCode =
  | 'PROVIDER_NOT_CONFIGURED'
  | 'PROVIDER_AUTH_FAILED'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_QUOTA_EXCEEDED'
  | 'PROVIDER_UPSTREAM_ERROR'
  | 'PROVIDER_INVALID_RESPONSE'
  | 'PROVIDER_INTEGRITY_MISMATCH'
  | 'PROVIDER_FORBIDDEN_TENANT_ACCESS'
  | 'PROVIDER_OBJECT_NOT_FOUND'
  | 'PROVIDER_UNSUPPORTED_FORMAT';

/**
 * Typed provider failure ensuring vendor response bodies, credentials, and raw
 * exception internals never leak directly to browser clients.
 */
export class ProviderError extends Error {
  public readonly code: ProviderErrorCode;
  public readonly provider: string;
  public readonly retryable: boolean;
  public readonly httpStatus: number;
  public readonly publicMessage: string;

  constructor(params: {
    code: ProviderErrorCode;
    provider: string;
    publicMessage: string;
    retryable?: boolean;
    httpStatus?: number;
    cause?: unknown;
  }) {
    super(params.publicMessage, params.cause ? { cause: params.cause } : undefined);
    this.name = 'ProviderError';
    this.code = params.code;
    this.provider = params.provider;
    this.retryable = params.retryable ?? false;
    this.httpStatus = params.httpStatus ?? 502;
    this.publicMessage = params.publicMessage;
  }
}

export interface VerifiedIdentity {
  uid: string;
  email: string;
  emailVerified: boolean;
  name: string;
  provider: 'local' | 'entra_id' | 'test';
  sessionId?: string;
  csrfToken?: string;
  orgId?: string;
  authMethod?: 'cookie' | 'bearer';
  tenantClaim?: string;
  issuer?: string;
}

export interface IdentityProvider {
  readonly name: string;
  readonly isDevelopmentAdapter: boolean;
  verifyBearerToken(token: string, options?: { signal?: AbortSignal }): Promise<VerifiedIdentity>;
}

export interface StructuredModelRequest {
  systemInstruction: string;
  userPrompt: string;
  preferredModel?: string;
  jsonSchema?: Record<string, unknown>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface EmbeddingBatchResult {
  vectors: number[][];
  modelName: string;
  modelVersion: string;
  dimensions: number;
}

export interface AiProviderHealth {
  status: 'available' | 'unavailable' | 'model_missing';
  provider: string;
  chatModel: string;
  embedModel: string;
  availableModels: string[];
  activeRequests: number;
  maxConcurrency: number;
  queuedRequests: number;
  message: string;
  checkedAt: string;
}

export interface ModelProvider {
  readonly name: string;
  readonly isDevelopmentAdapter: boolean;
  readonly embeddingModelName: string;
  readonly embeddingModelVersion: string;
  readonly embeddingDimensions: number;
  generateJson<T>(request: StructuredModelRequest): Promise<{ data: T; modelUsed: string }>;
  embedTexts(texts: string[], options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<number[][]>;
  embedTextsWithMetadata?(
    texts: string[],
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<EmbeddingBatchResult>;
  checkHealth?(): Promise<AiProviderHealth>;
}

export interface StoredObjectMeta {
  objectKey: string;
  orgId: string;
  fileName: string;
  sha256Hash: string;
  sizeBytes: number;
  contentType: string;
  createdAt: string;
  storageProvider: string;
  encryptionScope?: string;
  retentionClass?: string;
}

export interface StorageProvider {
  readonly name: string;
  readonly isDevelopmentAdapter: boolean;
  readonly authMode: 'local_fs' | 'memory' | 'managed_identity' | 'bearer_token';
  putPrivateObject(params: {
    orgId: string;
    fileName: string;
    contentType: string;
    buffer: Buffer;
    expectedSha256?: string;
    retentionClass?: string;
    signal?: AbortSignal;
  }): Promise<StoredObjectMeta>;
  getPrivateObject(
    orgId: string,
    objectKey: string,
    options?: { expectedSha256?: string; signal?: AbortSignal },
  ): Promise<Buffer>;
  deletePrivateObject(orgId: string, objectKey: string, options?: { signal?: AbortSignal }): Promise<void>;
  headPrivateObject?(orgId: string, objectKey: string): Promise<StoredObjectMeta | null>;
}

export interface DocumentParserCapabilities {
  ocrSupported: boolean;
  layoutTablesSupported: boolean;
  supportedExtensions: string[];
  maxBytes: number;
}

export interface DocumentParserProvider {
  readonly name: string;
  readonly isDevelopmentAdapter: boolean;
  readonly capabilities: DocumentParserCapabilities;
  parse(
    buffer: Buffer,
    fileName: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<ParsedDocumentResult>;
}

export interface SyncedExternalDocument {
  externalId: string;
  title: string;
  fileName: string;
  department: string;
  modifiedAt: string;
  downloadUrl?: string;
  sha256Hash: string;
  buffer?: Buffer;
  textContent: string;
  deleted?: boolean;
  libraryName?: string;
}

export interface KnowledgeSyncProvider {
  readonly name: string;
  readonly readOnly: true;
  syncDelta(params: {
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
  }>;
}

export interface TenantPolicyConfig {
  orgId: string;
  preferredModel: string;
  hipaaStrictMode: boolean;
  phiPolicy: PhiPolicyMode;
  retentionDays: number;
  updatedAt?: string;
  updatedByUid?: string;
}

export interface OrgMembershipRecord {
  orgId: string;
  uid: string;
  email: string;
  displayName: string;
  role: UserRole;
  department: string;
  status?: 'active' | 'revoked';
  joinedAt?: string;
}
