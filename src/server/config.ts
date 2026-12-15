import { z } from 'zod';
import { ProviderError } from './providers/types.ts';

const AiProviderSchema = z.enum(['ollama', 'azure_openai']);
const AuthProviderSchema = z.enum(['local', 'entra_id']);
const ParserProviderSchema = z.enum(['local', 'azure_doc_intelligence']);
const StorageProviderSchema = z.enum(['local_fs', 'memory', 'azure_blob']);
const StorageAuthModeSchema = z.enum(['managed_identity', 'bearer_token']);
const DatabaseSslModeSchema = z.enum(['auto', 'require', 'disable']);
const CookieSameSiteSchema = z.enum(['lax', 'strict', 'none']);
const CookieSecureSchema = z.enum(['auto', 'true', 'false']);
const NodeEnvSchema = z.enum(['development', 'test', 'production']);
const RuntimeProfileSchema = z.enum([
  'aistudio_preview',
  'self_hosted_docker',
  'self_hosted_production',
  'test',
]);

export type RuntimeProfile = z.infer<typeof RuntimeProfileSchema>;
export type PersistenceProvider = 'postgres' | 'unavailable' | 'test_memory';

const OptionalUrlSchema = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v && v.length > 0 ? v : undefined))
  .refine(
    (v) => {
      if (!v) return true;
      try {
        const parsed = new URL(v);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
      } catch {
        return false;
      }
    },
    { message: 'Must be a valid http(s) URL.' },
  );

const OptionalNonEmpty = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v && v.length > 0 ? v : undefined));

const RawEnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  NODE_ENV: NodeEnvSchema.default('development'),
  MERIDIAN_RUNTIME_PROFILE: RuntimeProfileSchema.optional(),
  APP_URL: OptionalUrlSchema,
  ALLOWED_ORIGINS: OptionalNonEmpty,
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(1),
  MERIDIAN_STRICT_ENTERPRISE: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  MERIDIAN_REQUIRE_DATABASE: z
    .string()
    .optional()
    .transform((v) => v === 'true'),

  // Self-hosted zero-cost defaults (no paid SaaS or API keys required)
  MERIDIAN_AI_PROVIDER: AiProviderSchema.default('ollama'),
  MERIDIAN_AUTH_PROVIDER: AuthProviderSchema.default('local'),
  MERIDIAN_PARSER_PROVIDER: ParserProviderSchema.default('local'),
  MERIDIAN_STORAGE_PROVIDER: StorageProviderSchema.default('local_fs'),

  // Canonical embedding dimension aligned with Ollama nomic-embed-text and migration 003 vector(768)
  MERIDIAN_EMBEDDING_DIMENSIONS: z.coerce.number().int().min(64).max(3072).default(768),

  // Local Ollama configuration (default zero-cost AI runtime)
  OLLAMA_BASE_URL: OptionalUrlSchema.default('http://localhost:11434'),
  OLLAMA_CHAT_MODEL: z.string().trim().min(1).max(128).default('qwen2.5:7b-instruct'),
  OLLAMA_EMBED_MODEL: z.string().trim().min(1).max(128).default('nomic-embed-text'),
  MERIDIAN_AI_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),

  // Local filesystem storage (outside public web root)
  MERIDIAN_STORAGE_DIR: z.string().trim().min(1).max(512).default('./data/documents'),

  // Fail-closed PHI scanner max characters per document (scans full text up to this hard ceiling)
  MERIDIAN_MAX_SCAN_CHARS: z.coerce.number().int().min(10_000).max(25_000_000).default(5_000_000),

  // Local authentication & session security
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  COOKIE_SAMESITE: CookieSameSiteSchema.default('lax'),
  COOKIE_SECURE: CookieSecureSchema.default('auto'),
  MERIDIAN_ALLOW_WEB_BOOTSTRAP: z
    .string()
    .optional()
    .transform((v) => v === 'true'),

  // Durable PostgreSQL background worker settings
  MERIDIAN_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
  MERIDIAN_WORKER_POLL_MS: z.coerce.number().int().min(250).max(60_000).default(1500),
  MERIDIAN_WORKER_LEASE_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),

  // PostgreSQL 16+ (primary self-hosted persistence)
  DATABASE_URL: OptionalNonEmpty,
  DATABASE_SSL_MODE: DatabaseSslModeSchema.default('auto'),
  DATABASE_SSL_REJECT_UNAUTHORIZED: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(20),
  DATABASE_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),
  DATABASE_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),

  // Optional isolated enterprise integrations (disabled by default; never required)
  AZURE_OPENAI_ENDPOINT: OptionalUrlSchema,
  AZURE_OPENAI_API_KEY: OptionalNonEmpty,
  AZURE_OPENAI_DEPLOYMENT: z.string().trim().min(1).max(128).default('gpt-4o'),
  AZURE_OPENAI_EMBEDDING_DEPLOYMENT: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .default('text-embedding-3-large'),
  AZURE_OPENAI_API_VERSION: z.string().trim().min(4).max(40).default('2024-10-21'),

  AZURE_TENANT_ID: OptionalNonEmpty,
  AZURE_CLIENT_ID: OptionalNonEmpty,
  AZURE_ALLOWED_AUDIENCE: OptionalNonEmpty,

  AZURE_DOC_INTEL_ENDPOINT: OptionalUrlSchema,
  AZURE_DOC_INTEL_API_KEY: OptionalNonEmpty,

  AZURE_STORAGE_ACCOUNT: OptionalNonEmpty,
  AZURE_STORAGE_CONTAINER: OptionalNonEmpty,
  AZURE_STORAGE_AUTH_MODE: StorageAuthModeSchema.default('managed_identity'),
  AZURE_STORAGE_BEARER_TOKEN: OptionalNonEmpty,
  AZURE_CLIENT_ID_MI: OptionalNonEmpty,

  SHAREPOINT_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  SHAREPOINT_TENANT_ID: OptionalNonEmpty,
  SHAREPOINT_CLIENT_ID: OptionalNonEmpty,
  SHAREPOINT_CLIENT_SECRET: OptionalNonEmpty,
  SHAREPOINT_ALLOWED_LIBRARIES: OptionalNonEmpty,

  // HTTP / Provider timeouts (local Ollama inference needs generous timeouts on CPU)
  MERIDIAN_PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(2000).max(300_000).default(90_000),
  MERIDIAN_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(5000).max(300_000).default(120_000),
});

export interface ServerConfig {
  port: number;
  nodeEnv: 'development' | 'test' | 'production';
  runtimeProfile: RuntimeProfile;
  appUrl: string;
  allowedOrigins: string[];
  strictEnterprise: boolean;
  requireDatabase: boolean;
  aiProvider: 'ollama' | 'azure_openai';
  authProvider: 'local' | 'entra_id';
  parserProvider: 'local' | 'azure_doc_intelligence';
  storageProvider: 'local_fs' | 'memory' | 'azure_blob';
  persistenceProvider: PersistenceProvider;
  embeddingDimensions: number;
  maxScanChars: number;
  ollama: {
    baseUrl: string;
    chatModel: string;
    embedModel: string;
    maxConcurrency: number;
  };
  localStorage: {
    baseDir: string;
  };
  localAuth: {
    sessionTtlHours: number;
    cookieSameSite: 'lax' | 'strict' | 'none';
    cookieSecure: 'auto' | 'true' | 'false';
    allowWebBootstrap: boolean;
  };
  worker: {
    concurrency: number;
    pollMs: number;
    leaseSeconds: number;
  };
  azureOpenAi: {
    endpoint?: string;
    apiKey?: string;
    deployment: string;
    embeddingDeployment: string;
    apiVersion: string;
  };
  azureAuth: {
    tenantId?: string;
    clientId?: string;
    allowedAudience?: string;
  };
  azureDocIntel: {
    endpoint?: string;
    apiKey?: string;
  };
  azureStorage: {
    account?: string;
    container?: string;
    authMode: 'managed_identity' | 'bearer_token';
    bearerToken?: string;
    managedIdentityClientId?: string;
  };
  database: {
    url?: string;
    sslMode: 'auto' | 'require' | 'disable';
    sslRejectUnauthorized: boolean;
    maxConnections: number;
    idleTimeoutMs: number;
    connectionTimeoutMs: number;
  };
  sharepoint: {
    enabled: boolean;
    tenantId?: string;
    clientId?: string;
    clientSecret?: string;
    allowedLibraries: string[];
  };
  http: {
    trustProxy: number;
    providerTimeoutMs: number;
    requestTimeoutMs: number;
  };
}

export class ConfigValidationError extends Error {
  public readonly code = 'CONFIG_VALIDATION_ERROR';
  public readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid server configuration: ${issues.join('; ')}`);
    this.name = 'ConfigValidationError';
    this.issues = issues;
  }
}

let cachedConfig: ServerConfig | null = null;
let cachedEnvSignature = '';

function computeEnvSignature(env: NodeJS.ProcessEnv): string {
  const keys = [
    'PORT',
    'NODE_ENV',
    'MERIDIAN_RUNTIME_PROFILE',
    'APP_URL',
    'ALLOWED_ORIGINS',
    'TRUST_PROXY',
    'MERIDIAN_STRICT_ENTERPRISE',
    'MERIDIAN_REQUIRE_DATABASE',
    'MERIDIAN_AI_PROVIDER',
    'MERIDIAN_AUTH_PROVIDER',
    'MERIDIAN_PARSER_PROVIDER',
    'MERIDIAN_STORAGE_PROVIDER',
    'MERIDIAN_EMBEDDING_DIMENSIONS',
    'OLLAMA_BASE_URL',
    'OLLAMA_CHAT_MODEL',
    'OLLAMA_EMBED_MODEL',
    'MERIDIAN_AI_MAX_CONCURRENCY',
    'MERIDIAN_STORAGE_DIR',
    'MERIDIAN_MAX_SCAN_CHARS',
    'SESSION_TTL_HOURS',
    'COOKIE_SAMESITE',
    'COOKIE_SECURE',
    'MERIDIAN_ALLOW_WEB_BOOTSTRAP',
    'MERIDIAN_WORKER_CONCURRENCY',
    'MERIDIAN_WORKER_POLL_MS',
    'MERIDIAN_WORKER_LEASE_SECONDS',
    'DATABASE_URL',
    'DATABASE_SSL_MODE',
    'DATABASE_SSL_REJECT_UNAUTHORIZED',
    'DATABASE_POOL_MAX',
    'AZURE_OPENAI_ENDPOINT',
    'AZURE_OPENAI_API_KEY',
    'AZURE_OPENAI_DEPLOYMENT',
    'AZURE_OPENAI_EMBEDDING_DEPLOYMENT',
    'AZURE_OPENAI_API_VERSION',
    'AZURE_TENANT_ID',
    'AZURE_CLIENT_ID',
    'AZURE_ALLOWED_AUDIENCE',
    'AZURE_DOC_INTEL_ENDPOINT',
    'AZURE_DOC_INTEL_API_KEY',
    'AZURE_STORAGE_ACCOUNT',
    'AZURE_STORAGE_CONTAINER',
    'AZURE_STORAGE_AUTH_MODE',
    'AZURE_STORAGE_BEARER_TOKEN',
    'AZURE_CLIENT_ID_MI',
    'SHAREPOINT_ENABLED',
    'SHAREPOINT_TENANT_ID',
    'SHAREPOINT_CLIENT_ID',
    'SHAREPOINT_CLIENT_SECRET',
    'SHAREPOINT_ALLOWED_LIBRARIES',
    'MERIDIAN_PROVIDER_TIMEOUT_MS',
    'MERIDIAN_REQUEST_TIMEOUT_MS',
  ];
  return keys.map((k) => `${k}=${env[k] ?? ''}`).join('|');
}

function isPlaceholderValue(value?: string): boolean {
  if (!value) return true;
  const v = value.trim();
  return (
    v.length === 0 ||
    v === 'CHANGE_ME' ||
    v.startsWith('MY_') ||
    v === '00000000-0000-0000-0000-000000000000' ||
    v.includes('your-resource.openai.azure.com') ||
    v.includes('your-doc-intel.cognitiveservices.azure.com') ||
    v === 'yourstorageaccount'
  );
}

export function isDisallowedCloudOllamaModel(modelName: string): boolean {
  const lower = modelName.trim().toLowerCase();
  return lower.endsWith(':cloud') || lower.includes(':cloud-') || lower.endsWith('-cloud');
}

export function isDisallowedCloudOllamaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === 'ollama.com' || host.endsWith('.ollama.com') || host === 'ollama.ai' || host.endsWith('.ollama.ai');
  } catch {
    return true;
  }
}

/**
 * Parses and validates canonical environment variables using Zod.
 * Defaults strictly to free, self-hosted local providers (local auth, local Ollama AI,
 * local filesystem storage, local document parser, and PostgreSQL 16 + pgvector).
 */
export function parseServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsed = RawEnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`);
    throw new ConfigValidationError(issues);
  }

  const raw = parsed.data;
  const appUrl = raw.APP_URL || `http://localhost:${raw.PORT}`;
  const allowedOrigins = raw.ALLOWED_ORIGINS
    ? raw.ALLOWED_ORIGINS.split(',')
        .map((o) => o.trim())
        .filter((o) => o.length > 0 && o !== '*')
    : [new URL(appUrl).origin];

  if (raw.DATABASE_URL && !/^postgres(?:ql)?:\/\//i.test(raw.DATABASE_URL)) {
    throw new ConfigValidationError(['DATABASE_URL must start with postgres:// or postgresql://']);
  }

  const allowedLibraries = raw.SHAREPOINT_ALLOWED_LIBRARIES
    ? raw.SHAREPOINT_ALLOWED_LIBRARIES.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const runtimeProfile: RuntimeProfile =
    raw.MERIDIAN_RUNTIME_PROFILE ??
    (raw.NODE_ENV === 'test'
      ? 'test'
      : raw.DATABASE_URL
        ? raw.NODE_ENV === 'production'
          ? 'self_hosted_production'
          : 'self_hosted_docker'
        : raw.NODE_ENV === 'production'
          ? 'self_hosted_production'
          : 'aistudio_preview');

  const persistenceProvider: PersistenceProvider = raw.DATABASE_URL
    ? 'postgres'
    : runtimeProfile === 'test'
      ? 'test_memory'
      : 'unavailable';

  const requireDatabase =
    raw.MERIDIAN_REQUIRE_DATABASE ||
    raw.MERIDIAN_STRICT_ENTERPRISE ||
    runtimeProfile === 'self_hosted_production';

  return {
    port: raw.PORT,
    nodeEnv: raw.NODE_ENV,
    runtimeProfile,
    appUrl,
    allowedOrigins,
    strictEnterprise: raw.MERIDIAN_STRICT_ENTERPRISE,
    requireDatabase,
    aiProvider: raw.MERIDIAN_AI_PROVIDER,
    authProvider: raw.MERIDIAN_AUTH_PROVIDER,
    parserProvider: raw.MERIDIAN_PARSER_PROVIDER,
    storageProvider: raw.MERIDIAN_STORAGE_PROVIDER,
    persistenceProvider,
    embeddingDimensions: raw.MERIDIAN_EMBEDDING_DIMENSIONS,
    maxScanChars: raw.MERIDIAN_MAX_SCAN_CHARS,
    ollama: {
      baseUrl: (raw.OLLAMA_BASE_URL || 'http://localhost:11434').replace(/\/+$/, ''),
      chatModel: raw.OLLAMA_CHAT_MODEL,
      embedModel: raw.OLLAMA_EMBED_MODEL,
      maxConcurrency: raw.MERIDIAN_AI_MAX_CONCURRENCY,
    },
    localStorage: {
      baseDir: raw.MERIDIAN_STORAGE_DIR,
    },
    localAuth: {
      sessionTtlHours: raw.SESSION_TTL_HOURS,
      cookieSameSite: raw.COOKIE_SAMESITE,
      cookieSecure: raw.COOKIE_SECURE,
      allowWebBootstrap: raw.MERIDIAN_ALLOW_WEB_BOOTSTRAP,
    },
    worker: {
      concurrency: raw.MERIDIAN_WORKER_CONCURRENCY,
      pollMs: raw.MERIDIAN_WORKER_POLL_MS,
      leaseSeconds: raw.MERIDIAN_WORKER_LEASE_SECONDS,
    },
    azureOpenAi: {
      endpoint: raw.AZURE_OPENAI_ENDPOINT,
      apiKey: raw.AZURE_OPENAI_API_KEY,
      deployment: raw.AZURE_OPENAI_DEPLOYMENT,
      embeddingDeployment: raw.AZURE_OPENAI_EMBEDDING_DEPLOYMENT,
      apiVersion: raw.AZURE_OPENAI_API_VERSION,
    },
    azureAuth: {
      tenantId: raw.AZURE_TENANT_ID,
      clientId: raw.AZURE_CLIENT_ID,
      allowedAudience: raw.AZURE_ALLOWED_AUDIENCE || raw.AZURE_CLIENT_ID,
    },
    azureDocIntel: {
      endpoint: raw.AZURE_DOC_INTEL_ENDPOINT,
      apiKey: raw.AZURE_DOC_INTEL_API_KEY,
    },
    azureStorage: {
      account: raw.AZURE_STORAGE_ACCOUNT,
      container: raw.AZURE_STORAGE_CONTAINER,
      authMode: raw.AZURE_STORAGE_AUTH_MODE,
      bearerToken: raw.AZURE_STORAGE_BEARER_TOKEN,
      managedIdentityClientId: raw.AZURE_CLIENT_ID_MI,
    },
    database: {
      url: raw.DATABASE_URL,
      sslMode: raw.DATABASE_SSL_MODE,
      sslRejectUnauthorized: raw.DATABASE_SSL_REJECT_UNAUTHORIZED,
      maxConnections: raw.DATABASE_POOL_MAX,
      idleTimeoutMs: raw.DATABASE_IDLE_TIMEOUT_MS,
      connectionTimeoutMs: raw.DATABASE_CONNECT_TIMEOUT_MS,
    },
    sharepoint: {
      enabled: raw.SHAREPOINT_ENABLED,
      tenantId: raw.SHAREPOINT_TENANT_ID,
      clientId: raw.SHAREPOINT_CLIENT_ID,
      clientSecret: raw.SHAREPOINT_CLIENT_SECRET,
      allowedLibraries,
    },
    http: {
      trustProxy: raw.TRUST_PROXY,
      providerTimeoutMs: raw.MERIDIAN_PROVIDER_TIMEOUT_MS,
      requestTimeoutMs: raw.MERIDIAN_REQUEST_TIMEOUT_MS,
    },
  };
}

/**
 * Validates that every selected provider has valid configuration and fails closed
 * on missing credentials, prohibited Ollama cloud models/endpoints, or missing DATABASE_URL
 * when database persistence is required.
 */
export function validateSelectedProviders(cfg: ServerConfig): void {
  const issues: string[] = [];

  if (cfg.aiProvider === 'ollama') {
    if (isDisallowedCloudOllamaUrl(cfg.ollama.baseUrl)) {
      issues.push(
        'OLLAMA_BASE_URL must point to a local or private self-hosted Ollama instance (cloud Ollama endpoints are not permitted).',
      );
    }
    if (isDisallowedCloudOllamaModel(cfg.ollama.chatModel)) {
      issues.push(
        `OLLAMA_CHAT_MODEL ("${cfg.ollama.chatModel}") uses a cloud model tag. Use a local model such as qwen2.5:7b-instruct.`,
      );
    }
    if (isDisallowedCloudOllamaModel(cfg.ollama.embedModel)) {
      issues.push(
        `OLLAMA_EMBED_MODEL ("${cfg.ollama.embedModel}") uses a cloud model tag. Use a local embedding model such as nomic-embed-text.`,
      );
    }
  }

  if (cfg.aiProvider === 'azure_openai') {
    if (isPlaceholderValue(cfg.azureOpenAi.endpoint)) {
      issues.push('MERIDIAN_AI_PROVIDER=azure_openai requires a valid AZURE_OPENAI_ENDPOINT.');
    }
    if (isPlaceholderValue(cfg.azureOpenAi.apiKey)) {
      issues.push('MERIDIAN_AI_PROVIDER=azure_openai requires AZURE_OPENAI_API_KEY.');
    }
    if (!cfg.azureOpenAi.deployment) {
      issues.push('MERIDIAN_AI_PROVIDER=azure_openai requires AZURE_OPENAI_DEPLOYMENT.');
    }
    if (!cfg.azureOpenAi.embeddingDeployment) {
      issues.push('MERIDIAN_AI_PROVIDER=azure_openai requires AZURE_OPENAI_EMBEDDING_DEPLOYMENT.');
    }
  }

  if (cfg.authProvider === 'entra_id') {
    if (isPlaceholderValue(cfg.azureAuth.tenantId)) {
      issues.push('MERIDIAN_AUTH_PROVIDER=entra_id requires AZURE_TENANT_ID.');
    }
    if (isPlaceholderValue(cfg.azureAuth.clientId)) {
      issues.push('MERIDIAN_AUTH_PROVIDER=entra_id requires AZURE_CLIENT_ID.');
    }
  }

  if (cfg.parserProvider === 'azure_doc_intelligence') {
    if (isPlaceholderValue(cfg.azureDocIntel.endpoint)) {
      issues.push('MERIDIAN_PARSER_PROVIDER=azure_doc_intelligence requires AZURE_DOC_INTEL_ENDPOINT.');
    }
    if (isPlaceholderValue(cfg.azureDocIntel.apiKey)) {
      issues.push('MERIDIAN_PARSER_PROVIDER=azure_doc_intelligence requires AZURE_DOC_INTEL_API_KEY.');
    }
  }

  if (cfg.storageProvider === 'azure_blob') {
    if (isPlaceholderValue(cfg.azureStorage.account)) {
      issues.push('MERIDIAN_STORAGE_PROVIDER=azure_blob requires AZURE_STORAGE_ACCOUNT.');
    }
    if (!cfg.azureStorage.container) {
      issues.push('MERIDIAN_STORAGE_PROVIDER=azure_blob requires AZURE_STORAGE_CONTAINER.');
    }
    if (
      cfg.azureStorage.authMode === 'bearer_token' &&
      isPlaceholderValue(cfg.azureStorage.bearerToken)
    ) {
      issues.push('AZURE_STORAGE_AUTH_MODE=bearer_token requires AZURE_STORAGE_BEARER_TOKEN.');
    }
  }

  if (cfg.sharepoint.enabled) {
    if (
      isPlaceholderValue(cfg.sharepoint.tenantId) ||
      isPlaceholderValue(cfg.sharepoint.clientId) ||
      isPlaceholderValue(cfg.sharepoint.clientSecret)
    ) {
      issues.push(
        'SHAREPOINT_ENABLED=true requires SHAREPOINT_TENANT_ID, SHAREPOINT_CLIENT_ID, and SHAREPOINT_CLIENT_SECRET.',
      );
    }
  }

  if (cfg.requireDatabase && !cfg.database.url) {
    issues.push(
      `${cfg.runtimeProfile === 'self_hosted_production' ? 'MERIDIAN_RUNTIME_PROFILE=self_hosted_production' : 'MERIDIAN_REQUIRE_DATABASE=true'} requires DATABASE_URL pointing to PostgreSQL 16+ with pgvector.`,
    );
  }

  if (cfg.strictEnterprise || cfg.runtimeProfile === 'self_hosted_production') {
    const modeLabel = cfg.strictEnterprise
      ? 'MERIDIAN_STRICT_ENTERPRISE=true'
      : 'Production self-hosted mode';
    if (cfg.storageProvider === 'memory') {
      issues.push(
        `${modeLabel} does not allow ephemeral in-memory storage (use MERIDIAN_STORAGE_PROVIDER=local_fs or azure_blob).`,
      );
    }
    if (!cfg.database.url) {
      issues.push(`${modeLabel} requires DATABASE_URL pointing to PostgreSQL 16+.`);
    }
  }

  if (issues.length > 0) {
    throw new ProviderError({
      code: 'PROVIDER_NOT_CONFIGURED',
      provider: 'config',
      publicMessage: issues.join(' '),
      httpStatus: 500,
    });
  }
}

/**
 * Returns true ONLY during automated unit/integration tests (`NODE_ENV=test` / `runtimeProfile=test`).
 * Live servers (`aistudio_preview`, `self_hosted_docker`, `self_hosted_production`) NEVER silently
 * fall back to in-memory Maps.
 */
export function isInMemoryTestStoreAllowed(cfg?: ServerConfig): boolean {
  const effective = cfg ?? getServerConfig();
  return effective.runtimeProfile === 'test' && effective.nodeEnv === 'test';
}

/**
 * In Google AI Studio preview, no local Ollama daemon exists unless explicitly configured
 * via OLLAMA_BASE_URL. Skip outbound localhost:11434 health probes so preview makes zero
 * network attempts to nonexistent local infrastructure.
 */
export function shouldSkipOllamaProbeInPreview(cfg?: ServerConfig): boolean {
  const effective = cfg ?? getServerConfig();
  return (
    effective.runtimeProfile === 'aistudio_preview' &&
    effective.aiProvider === 'ollama' &&
    !process.env.OLLAMA_BASE_URL?.trim()
  );
}

export function getServerConfig(): ServerConfig {
  const sig = computeEnvSignature(process.env);
  if (cachedConfig && cachedEnvSignature === sig) {
    return cachedConfig;
  }
  const cfg = parseServerConfig(process.env);
  cachedConfig = cfg;
  cachedEnvSignature = sig;
  return cfg;
}

export function validateStartupConfig(): ServerConfig {
  const cfg = getServerConfig();
  validateSelectedProviders(cfg);
  return cfg;
}

export function resetConfigCacheForTesting(): void {
  cachedConfig = null;
  cachedEnvSignature = '';
}

/**
 * Returns strictly non-secret public client configuration used by the browser
 * to match the server's configured authentication provider and display honest runtime modes.
 */
export function getPublicClientConfig(): {
  runtimeProfile: RuntimeProfile;
  authProvider: 'local' | 'entra_id';
  aiProvider: 'ollama' | 'azure_openai';
  ollamaChatModel: string;
  ollamaEmbedModel: string;
  parserProvider: 'local' | 'azure_doc_intelligence';
  storageProvider: 'local_fs' | 'memory' | 'azure_blob';
  persistenceProvider: PersistenceProvider;
  databaseConfigured: boolean;
  secretsRequiredInPreview: boolean;
  embeddingDimensions: number;
  allowWebBootstrap: boolean;
  strictEnterprise: boolean;
  sharepointEnabled: boolean;
} {
  const cfg = getServerConfig();
  return {
    runtimeProfile: cfg.runtimeProfile,
    authProvider: cfg.authProvider,
    aiProvider: cfg.aiProvider,
    ollamaChatModel: cfg.ollama.chatModel,
    ollamaEmbedModel: cfg.ollama.embedModel,
    parserProvider: cfg.parserProvider,
    storageProvider: cfg.storageProvider,
    persistenceProvider: cfg.persistenceProvider,
    databaseConfigured: Boolean(cfg.database.url),
    secretsRequiredInPreview: false,
    embeddingDimensions: cfg.embeddingDimensions,
    allowWebBootstrap: cfg.localAuth.allowWebBootstrap && Boolean(cfg.database.url),
    strictEnterprise: cfg.strictEnterprise,
    sharepointEnabled: cfg.sharepoint.enabled,
  };
}
