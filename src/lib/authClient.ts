import type { UserRole } from '../types/domain';

export type RuntimeProfile =
  | 'aistudio_preview'
  | 'self_hosted_docker'
  | 'self_hosted_production'
  | 'test';

export type PersistenceProvider = 'postgres' | 'unavailable' | 'test_memory';

export interface PublicClientConfig {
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
}

export interface UserOrgMembership {
  orgId: string;
  orgName: string;
  uid: string;
  email: string;
  displayName: string;
  role: UserRole;
  department: string;
  status: 'active' | 'revoked';
}

export interface AppAuthUser {
  uid: string;
  email: string;
  displayName: string;
  provider: 'local' | 'entra_id';
  sessionId?: string | null;
}

export interface SessionSnapshot {
  user: AppAuthUser;
  memberships: UserOrgMembership[];
  activeOrgId: string | null;
  csrfToken: string | null;
}

export interface BootstrapStatus {
  initialized: boolean;
  databaseAvailable: boolean;
  allowWebBootstrap: boolean;
  authProvider: 'local' | 'entra_id';
  runtimeProfile?: RuntimeProfile;
  message?: string;
}

export interface RuntimeServiceItem {
  id: string;
  name: string;
  status: 'available' | 'configured' | 'model_missing' | 'ephemeral' | 'unavailable';
  requiredFor: string;
  detail: string;
}

export interface RuntimeStatusSnapshot {
  runtimeProfile: RuntimeProfile;
  environmentLabel: string;
  databaseAvailable: boolean;
  ollamaProbeSkipped?: boolean;
  silentInMemoryFallbackEnabled: boolean;
  secretsRequiredInAiStudio: string[];
  localDockerRequiredEnvVars: string[];
  envTemplates: {
    localDocker: string;
    aiStudioPreview: string;
    productionSelfHosted: string;
  };
  localSetupCommands: string[];
  unavailableServices: string[];
  services: RuntimeServiceItem[];
  timestamp: string;
}

export interface AiHealthStatus {
  provider: 'ollama' | 'azure_openai';
  status: 'online' | 'model_missing' | 'offline';
  reachable: boolean;
  skippedInPreview?: boolean;
  baseUrl?: string;
  chatModel: string;
  embedModel: string;
  chatModelInstalled: boolean;
  embedModelInstalled: boolean;
  availableModels?: string[];
  detail: string;
  installHint?: string;
}

const DEFAULT_PUBLIC_CONFIG: PublicClientConfig = {
  runtimeProfile: 'aistudio_preview',
  authProvider: 'local',
  aiProvider: 'ollama',
  ollamaChatModel: 'qwen2.5:7b-instruct',
  ollamaEmbedModel: 'nomic-embed-text',
  parserProvider: 'local',
  storageProvider: 'local_fs',
  persistenceProvider: 'unavailable',
  databaseConfigured: false,
  secretsRequiredInPreview: false,
  embeddingDimensions: 768,
  allowWebBootstrap: false,
  strictEnterprise: false,
  sharepointEnabled: false,
};

let cachedPublicConfig: PublicClientConfig | null = null;
// Strictly in-memory CSRF token — NEVER persisted to localStorage or sessionStorage
let inMemoryCsrfToken: string | null = null;

export function getInMemoryCsrfToken(): string | null {
  return inMemoryCsrfToken;
}

export function setInMemoryCsrfToken(token: string | null): void {
  inMemoryCsrfToken = token;
}

/**
 * Fetches server-declared non-secret runtime configuration.
 */
export async function fetchPublicClientConfig(forceRefresh = false): Promise<PublicClientConfig> {
  if (cachedPublicConfig && !forceRefresh) {
    return cachedPublicConfig;
  }
  try {
    const res = await fetch('/api/config/public', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'include',
    });
    if (!res.ok) {
      return cachedPublicConfig ?? DEFAULT_PUBLIC_CONFIG;
    }
    const data = (await res.json()) as Partial<PublicClientConfig>;
    cachedPublicConfig = {
      runtimeProfile:
        data.runtimeProfile === 'self_hosted_production' ||
        data.runtimeProfile === 'self_hosted_docker' ||
        data.runtimeProfile === 'test'
          ? data.runtimeProfile
          : 'aistudio_preview',
      authProvider: data.authProvider === 'entra_id' ? 'entra_id' : 'local',
      aiProvider: data.aiProvider === 'azure_openai' ? 'azure_openai' : 'ollama',
      ollamaChatModel: data.ollamaChatModel || 'qwen2.5:7b-instruct',
      ollamaEmbedModel: data.ollamaEmbedModel || 'nomic-embed-text',
      parserProvider:
        data.parserProvider === 'azure_doc_intelligence' ? 'azure_doc_intelligence' : 'local',
      storageProvider:
        data.storageProvider === 'azure_blob'
          ? 'azure_blob'
          : data.storageProvider === 'memory'
            ? 'memory'
            : 'local_fs',
      persistenceProvider:
        data.persistenceProvider === 'postgres'
          ? 'postgres'
          : data.persistenceProvider === 'test_memory'
            ? 'test_memory'
            : 'unavailable',
      databaseConfigured: Boolean(data.databaseConfigured),
      secretsRequiredInPreview: false,
      embeddingDimensions:
        typeof data.embeddingDimensions === 'number' ? data.embeddingDimensions : 768,
      allowWebBootstrap: Boolean(data.allowWebBootstrap),
      strictEnterprise: Boolean(data.strictEnterprise),
      sharepointEnabled: Boolean(data.sharepointEnabled),
    };
    return cachedPublicConfig;
  } catch {
    return cachedPublicConfig ?? DEFAULT_PUBLIC_CONFIG;
  }
}

export async function fetchBootstrapStatus(): Promise<BootstrapStatus> {
  try {
    const res = await fetch('/api/auth/bootstrap-status', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'include',
    });
    if (!res.ok) {
      return {
        initialized: false,
        databaseAvailable: false,
        allowWebBootstrap: false,
        authProvider: 'local',
      };
    }
    return (await res.json()) as BootstrapStatus;
  } catch {
    return {
      initialized: false,
      databaseAvailable: false,
      allowWebBootstrap: false,
      authProvider: 'local',
    };
  }
}

export async function fetchRuntimeStatus(): Promise<RuntimeStatusSnapshot | null> {
  try {
    const res = await fetch('/api/runtime/status', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'include',
    });
    if (!res.ok) return null;
    return (await res.json()) as RuntimeStatusSnapshot;
  } catch {
    return null;
  }
}

export async function fetchAiStatus(): Promise<AiHealthStatus | null> {
  try {
    const res = await fetch('/api/ai/status', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'include',
    });
    const data = (await res.json()) as AiHealthStatus;
    return data;
  } catch {
    return null;
  }
}

interface RawAuthResponse {
  user: {
    id: string;
    email: string;
    displayName: string;
    provider?: 'local' | 'entra_id';
  };
  memberships: UserOrgMembership[];
  activeOrgId: string | null;
  csrfToken: string | null;
  sessionId?: string | null;
}

function mapAuthResponse(data: RawAuthResponse): SessionSnapshot {
  setInMemoryCsrfToken(data.csrfToken ?? null);
  return {
    user: {
      uid: data.user.id,
      email: data.user.email,
      displayName: data.user.displayName || data.user.email,
      provider: data.user.provider === 'entra_id' ? 'entra_id' : 'local',
      sessionId: data.sessionId ?? null,
    },
    memberships: Array.isArray(data.memberships) ? data.memberships : [],
    activeOrgId: data.activeOrgId ?? data.memberships?.[0]?.orgId ?? null,
    csrfToken: data.csrfToken ?? null,
  };
}

/**
 * Checks the current HttpOnly session cookie via `/api/auth/me`.
 * Returns null if unauthenticated.
 */
export async function fetchCurrentSession(): Promise<SessionSnapshot | null> {
  try {
    const res = await fetch('/api/auth/me', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'include',
    });
    if (!res.ok) {
      setInMemoryCsrfToken(null);
      return null;
    }
    const data = (await res.json()) as RawAuthResponse;
    return mapAuthResponse(data);
  } catch {
    setInMemoryCsrfToken(null);
    return null;
  }
}

export async function loginLocal(params: {
  email: string;
  password: string;
}): Promise<SessionSnapshot> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'include',
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<RawAuthResponse> & { error?: string };
  if (!res.ok || !data.user) {
    throw new Error(data.error || 'Invalid email or password.');
  }
  return mapAuthResponse(data as RawAuthResponse);
}

export async function registerWithInvite(params: {
  oneTimeToken: string;
  displayName: string;
  password: string;
}): Promise<SessionSnapshot> {
  const res = await fetch('/api/auth/register-invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'include',
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<RawAuthResponse> & { error?: string };
  if (!res.ok || !data.user) {
    throw new Error(data.error || 'Unable to complete invitation registration.');
  }
  return mapAuthResponse(data as RawAuthResponse);
}

export async function bootstrapInitialAdminWeb(params: {
  orgName: string;
  email: string;
  displayName: string;
  password: string;
}): Promise<SessionSnapshot> {
  const res = await fetch('/api/auth/bootstrap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'include',
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<RawAuthResponse> & { error?: string };
  if (!res.ok || !data.user) {
    throw new Error(data.error || 'Unable to bootstrap initial administrator.');
  }
  return mapAuthResponse(data as RawAuthResponse);
}

export async function logoutLocal(): Promise<void> {
  const csrf = getInMemoryCsrfToken();
  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
      },
      credentials: 'include',
    });
  } finally {
    setInMemoryCsrfToken(null);
  }
}
