import { getInMemoryCsrfToken, type PublicClientConfig } from './authClient';

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly requestId?: string;
  public readonly details?: unknown;

  constructor(params: {
    status: number;
    code: string;
    message: string;
    requestId?: string;
    details?: unknown;
  }) {
    super(params.message);
    this.name = 'ApiClientError';
    this.status = params.status;
    this.code = params.code;
    this.requestId = params.requestId;
    this.details = params.details;
  }
}

function makeClientRequestId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `ui_${Date.now().toString(36)}_${rand}`;
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  formData?: FormData;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Authenticated self-hosted API client using HttpOnly session cookies (`credentials: 'include'`),
 * in-memory `X-CSRF-Token` verification on mutations, correlation `X-Request-Id` headers,
 * and normalized backend error handling (401, 403, 409 lockVersion conflicts, 422 PHI blocks).
 */
export async function apiRequest<T>(
  _config: PublicClientConfig,
  path: string,
  options: ApiRequestOptions = {},
): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const requestId = makeClientRequestId();
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Request-Id': requestId,
    ...(options.headers ?? {}),
  };

  if (MUTATING_METHODS.has(method)) {
    const csrf = getInMemoryCsrfToken();
    if (csrf) {
      headers['X-CSRF-Token'] = csrf;
    }
  }

  let fetchBody: BodyInit | undefined;
  if (options.formData) {
    fetchBody = options.formData;
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    fetchBody = JSON.stringify(options.body);
  }

  const res = await fetch(path, {
    method,
    headers,
    body: fetchBody,
    credentials: 'include',
    signal: options.signal,
  });

  const respRequestId = res.headers.get('X-Request-Id') ?? requestId;
  const contentType = res.headers.get('content-type') || '';

  if (!res.ok) {
    let parsedErr: { error?: string; code?: string; details?: unknown } = {};
    if (contentType.includes('application/json')) {
      parsedErr = (await res.json().catch(() => ({}))) as typeof parsedErr;
    } else {
      const txt = await res.text().catch(() => '');
      parsedErr = { error: txt.slice(0, 300) };
    }

    const fallbackMsg =
      res.status === 401
        ? 'Your authentication session expired or is invalid. Please sign in again.'
        : res.status === 403
          ? 'You do not have permission to perform this action in this organization.'
          : res.status === 409
            ? 'A concurrent edit or workflow conflict occurred. Refresh and try again.'
            : `Request failed with status ${res.status}.`;

    throw new ApiClientError({
      status: res.status,
      code: parsedErr.code || `HTTP_${res.status}`,
      message: parsedErr.error || fallbackMsg,
      requestId: respRequestId,
      details: parsedErr.details,
    });
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}

/**
 * Executes an authenticated POST request that returns a binary Blob (e.g., verified XLSX export).
 */
export async function apiPostBlob(
  _config: PublicClientConfig,
  path: string,
  body: unknown,
): Promise<{ blob: Blob; sha256?: string; contentDisposition?: string }> {
  const requestId = makeClientRequestId();
  const csrf = getInMemoryCsrfToken();

  const res = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Request-Id': requestId,
      ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
    },
    credentials: 'include',
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errJson = (await res.json().catch(() => ({}))) as {
      error?: string;
      code?: string;
      details?: unknown;
    };
    throw new ApiClientError({
      status: res.status,
      code: errJson.code || `HTTP_${res.status}`,
      message: errJson.error || `Export failed with status ${res.status}.`,
      requestId: res.headers.get('X-Request-Id') ?? requestId,
      details: errJson.details,
    });
  }

  return {
    blob: await res.blob(),
    sha256:
      res.headers.get('X-Export-Sha256') ??
      res.headers.get('X-Meridian-Export-SHA256') ??
      undefined,
    contentDisposition: res.headers.get('Content-Disposition') ?? undefined,
  };
}
