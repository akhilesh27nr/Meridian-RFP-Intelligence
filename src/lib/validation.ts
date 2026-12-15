/**
 * Validation limits synchronized with PostgreSQL schema constraints and server Zod validators.
 * Ensures every outgoing mutation adheres strictly to schema boundaries.
 */
export const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export const LIMITS = {
  id: 128,
  email: 254,
  displayName: 120,
  orgName: 120,
  industry: 80,
  department: 80,
  preferredModel: 64,
  title: 240,
  issuerName: 160,
  fileName: 240,
  sha256Hash: 128,
  submissionDeadline: 80,
  responseFormatRules: 1200,
  mandatoryConditionItem: 300,
  mandatoryConditionsMax: 25,
  securitySummary: 600,
  errorMessage: 600,
  sectionLabel: 200,
  sectionRawContent: 12000,
  requirementCode: 40,
  requirementText: 4000,
  responseFormat: 200,
  deadlineNote: 200,
  sourceCitation: 200,
  sourceExcerpt: 2000,
  conflictNotes: 1000,
  qualityFlagsMax: 6,
  tagsMax: 12,
  tagItem: 60,
  dateStr: 40,
  changeSummary: 500,
  chunkContent: 4000,
  contentHash: 128,
  embeddingMax: 512,
  auditAction: 80,
  auditResourceType: 60,
  auditSummary: 500,
} as const;

export function clampStr(value: unknown, maxLen: number, fallback = ''): string {
  const s = typeof value === 'string' ? value.trim() : fallback;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

export function clampNonEmpty(value: unknown, maxLen: number, fallback: string): string {
  const cleaned = clampStr(value, maxLen, fallback);
  return cleaned.length > 0 ? cleaned : fallback.slice(0, maxLen);
}

export function sanitizeId(raw: string, prefix = 'id'): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
  if (cleaned.length > 0 && ID_PATTERN.test(cleaned)) {
    return cleaned;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function generateSafeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  const ts = Date.now().toString(36);
  return sanitizeId(`${prefix}_${ts}_${rand}`, prefix);
}

export function clampList(items: unknown, maxItems: number, maxItemLen: number): string[] {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => clampStr(item, maxItemLen))
    .filter((item) => item.length > 0)
    .slice(0, maxItems);
}

export function clampNumber(value: unknown, min: number, max: number, fallback = 0): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}
