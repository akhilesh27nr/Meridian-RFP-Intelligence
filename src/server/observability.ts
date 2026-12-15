import crypto from 'node:crypto';

export type LogLevel = 'info' | 'warn' | 'error';

export interface StructuredLogFields {
  requestId?: string;
  orgId?: string;
  actorUid?: string;
  route?: string;
  method?: string;
  operation: string;
  statusCode?: number;
  durationMs?: number;
  errorCode?: string;
  provider?: string;
  modelUsed?: string;
  bytes?: number;
  count?: number;
  detail?: string;
}

const SENSITIVE_KEY_PATTERN =
  /(?:authorization|token|secret|password|api[_-]?key|cookie|credential|database_url|sas|rawContent|fullText|prompt)/i;

/**
 * Redacts accidental PHI patterns, bearer tokens, connection strings, or API keys
 * so structured operational logs NEVER record confidential document text or secrets.
 */
export function sanitizeLogText(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
    .replace(/\b(?!000|666|9\d\d)\d{3}[-\s](?!00)\d{2}[-\s](?!0000)\d{4}\b/g, '[REDACTED_SSN]')
    .replace(/\b(?:MRN|Medical\s+Record\s*(?:No|Number|#))[:\s#-]{1,4}[A-Z0-9-]{5,16}\b/gi, '[REDACTED_MRN]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_KEY]')
    .replace(/\bsk-[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_KEY]')
    .slice(0, 320);
}

export function generateCorrelationId(): string {
  return `req_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

export function logStructured(level: LogLevel, fields: StructuredLogFields): void {
  const safePayload: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    service: 'meridian-rfp-intelligence',
    version: process.env.npm_package_version || '1.0.0',
  };

  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    if (SENSITIVE_KEY_PATTERN.test(k)) continue;
    safePayload[k] = typeof v === 'string' ? sanitizeLogText(v) : v;
  }

  const line = JSON.stringify(safePayload);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else if (process.env.NODE_ENV !== 'test') {
    console.log(line);
  }
}

export type MetricCounterName =
  | 'httpRequestsTotal'
  | 'httpErrorsTotal'
  | 'uploadBytesTotal'
  | 'parserCallsTotal'
  | 'parserFailuresTotal'
  | 'aiCallsTotal'
  | 'aiQuotaErrorsTotal'
  | 'aiFailuresTotal'
  | 'searchQueriesTotal'
  | 'exportSuccessTotal'
  | 'exportBlockedTotal'
  | 'dbQueriesTotal'
  | 'dbErrorsTotal'
  | 'jobsEnqueuedTotal'
  | 'jobsFailedTotal'
  | 'phiBlockedTotal'
  | 'phiRedactedTotal';

class MetricsRegistry {
  private readonly counters: Record<MetricCounterName, number> = {
    httpRequestsTotal: 0,
    httpErrorsTotal: 0,
    uploadBytesTotal: 0,
    parserCallsTotal: 0,
    parserFailuresTotal: 0,
    aiCallsTotal: 0,
    aiQuotaErrorsTotal: 0,
    aiFailuresTotal: 0,
    searchQueriesTotal: 0,
    exportSuccessTotal: 0,
    exportBlockedTotal: 0,
    dbQueriesTotal: 0,
    dbErrorsTotal: 0,
    jobsEnqueuedTotal: 0,
    jobsFailedTotal: 0,
    phiBlockedTotal: 0,
    phiRedactedTotal: 0,
  };

  private readonly durationSums = new Map<string, { count: number; totalMs: number; maxMs: number }>();

  inc(name: MetricCounterName, delta = 1): void {
    this.counters[name] = (this.counters[name] ?? 0) + delta;
  }

  observeDuration(operation: string, durationMs: number): void {
    const safeMs = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    const current = this.durationSums.get(operation) ?? { count: 0, totalMs: 0, maxMs: 0 };
    current.count += 1;
    current.totalMs += safeMs;
    if (safeMs > current.maxMs) current.maxMs = safeMs;
    this.durationSums.set(operation, current);
  }

  snapshot(): {
    counters: Record<MetricCounterName, number>;
    latencies: Record<string, { count: number; avgMs: number; maxMs: number }>;
    collectedAt: string;
  } {
    const latencies: Record<string, { count: number; avgMs: number; maxMs: number }> = {};
    for (const [op, stat] of this.durationSums.entries()) {
      latencies[op] = {
        count: stat.count,
        avgMs: stat.count > 0 ? Math.round(stat.totalMs / stat.count) : 0,
        maxMs: Math.round(stat.maxMs),
      };
    }
    return {
      counters: { ...this.counters },
      latencies,
      collectedAt: new Date().toISOString(),
    };
  }

  resetForTesting(): void {
    for (const key of Object.keys(this.counters) as MetricCounterName[]) {
      this.counters[key] = 0;
    }
    this.durationSums.clear();
  }
}

export const metrics = new MetricsRegistry();
