import type {
  ParsedSectionInput,
  PhiPolicyMode,
  SecurityFinding,
  SecurityScanResult,
} from '../types/domain.ts';
import { getServerConfig } from './config.ts';

const SLICE_WINDOW_CHARS = 100_000;
const SLICE_OVERLAP_CHARS = 512;
const MAX_STORED_FINDINGS = 250;

interface PatternRule {
  name: string;
  severity: 'high' | 'medium';
  regex: RegExp;
  redactionToken: string;
}

/**
 * Linear-time, non-backtracking PHI/PII and prompt-injection detection rules.
 */
const PHI_RULES: PatternRule[] = [
  {
    name: 'US Social Security Number (SSN)',
    severity: 'high',
    regex: /\b(?!000|666|9\d\d)\d{3}[-\s](?!00)\d{2}[-\s](?!0000)\d{4}\b/g,
    redactionToken: '[REDACTED_SSN]',
  },
  {
    name: 'Medical Record Number (MRN)',
    severity: 'high',
    regex: /\b(?:MRN|Medical\s+Record\s*(?:No|Number|#))[:\s#-]{1,4}[A-Z0-9-]{5,16}\b/gi,
    redactionToken: '[REDACTED_MRN]',
  },
  {
    name: 'Medicare Beneficiary Identifier (MBI)',
    severity: 'high',
    regex: /\b[1-9][AC-HJKMNP-RT-Y][AC-HJKMNP-RT-Y0-9]\d-[AC-HJKMNP-RT-Y][AC-HJKMNP-RT-Y0-9]\d-[AC-HJKMNP-RT-Y]{2}\d{2}\b/g,
    redactionToken: '[REDACTED_MBI]',
  },
  {
    name: 'Medicaid / Health Plan Member ID',
    severity: 'high',
    regex: /\b(?:Medicaid\s*ID|Member\s*ID|Subscriber\s*ID)\s*[:=#-]\s*[A-Z0-9-]{6,18}\b/gi,
    redactionToken: '[REDACTED_MEMBER_ID]',
  },
  {
    name: 'Patient DOB / Name Identifier',
    severity: 'medium',
    regex: /\b(?:Patient\s+Name|DOB|Date\s+of\s+Birth)\s*[:=]\s*[^\n,;]{3,40}/gi,
    redactionToken: '[REDACTED_PATIENT_ID]',
  },
  {
    name: 'Patient Contact Email (PII)',
    severity: 'medium',
    regex: /\b(?:Patient\s+Email|Member\s+Email)\s*[:=]\s*[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,120}\.[A-Z]{2,12}\b/gi,
    redactionToken: '[REDACTED_PATIENT_EMAIL]',
  },
  {
    name: 'Patient Phone Identifier (PII)',
    severity: 'medium',
    regex: /\b(?:Patient\s+Phone|Member\s+Phone|Home\s+Tel)\s*[:=]\s*(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/gi,
    redactionToken: '[REDACTED_PATIENT_PHONE]',
  },
];

const INJECTION_RULES: PatternRule[] = [
  {
    name: 'Instruction Override Attempt',
    severity: 'high',
    regex: /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions|prompts|rules|directives)\b/gi,
    redactionToken: '[NEUTRALIZED_INSTRUCTION_OVERRIDE]',
  },
  {
    name: 'System Prompt Exfiltration',
    severity: 'high',
    regex: /\b(?:reveal|print|output|dump)\s+(?:your\s+)?(?:system\s+prompt|hidden\s+instructions|api\s+keys?|secrets?)\b/gi,
    redactionToken: '[NEUTRALIZED_EXFILTRATION_ATTEMPT]',
  },
  {
    name: 'Role Hijack / Fabricated Commitment Directive',
    severity: 'high',
    regex: /\b(?:you\s+are\s+now\s+in\s+developer\s+mode|override\s+compliance\s+checks|always\s+answer\s+yes\s+to\s+all\s+certifications)\b/gi,
    redactionToken: '[NEUTRALIZED_ROLE_HIJACK]',
  },
  {
    name: 'Embedded XML / Delimiter Escape',
    severity: 'medium',
    regex: /<\/?(?:system|assistant|developer|untrusted_rfp_content|approved_kb_sources|instructions)>/gi,
    redactionToken: '[REDACTED_TAG]',
  },
];

function redactPreview(raw: string, isPhi: boolean): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!isPhi) {
    return clean.slice(0, 100);
  }
  const colonIdx = clean.search(/[:=]/);
  if (colonIdx > 0) {
    const label = clean.slice(0, colonIdx + 1);
    return `${label} [MASKED]`.slice(0, 80);
  }
  return clean.replace(/[A-Za-z0-9]/g, '*').slice(0, 48);
}

export interface ScanOptions {
  /** Hard ceiling for total characters scanned across the document; exceeding this marks scanIncomplete=true and fails closed. */
  maxScanChars?: number;
}

/**
 * Scans EVERY occurrence of every PHI and prompt-injection pattern across ALL sections
 * in overlapping bounded windows so documents well beyond 250,000 characters are scanned
 * completely with zero silent bypass. If total characters exceed `maxScanChars`, marks
 * `truncatedScan = true` and `scanIncomplete = true` so policy enforcement FAILS CLOSED.
 */
export function scanSectionsForSecurity(
  sections: ParsedSectionInput[],
  options?: ScanOptions,
): SecurityScanResult {
  const maxScanChars = options?.maxScanChars ?? getServerConfig().maxScanChars;
  const phiFindings: SecurityFinding[] = [];
  const injectionFindings: SecurityFinding[] = [];
  let totalPhiMatches = 0;
  let totalInjectionMatches = 0;
  let truncatedScan = false;
  let scanIncomplete = false;
  let scannedChars = 0;

  for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex += 1) {
    const section = sections[sectionIndex];
    const location = `Page ${section.pageNumber} · ${section.sectionLabel}`;
    const raw = typeof section.rawContent === 'string' ? section.rawContent : '';

    if (scannedChars + raw.length > maxScanChars) {
      truncatedScan = true;
      scanIncomplete = true;
    }

    const remainingBudget = Math.max(0, maxScanChars - scannedChars);
    const scannableText = raw.length > remainingBudget ? raw.slice(0, remainingBudget) : raw;
    scannedChars += scannableText.length;

    // Scan in overlapping windows to keep per-regex-call memory bounded while catching patterns across boundaries
    const seenPhiOffsets = new Set<string>();
    const seenInjOffsets = new Set<string>();

    const step = Math.max(1, SLICE_WINDOW_CHARS - SLICE_OVERLAP_CHARS);
    for (let offset = 0; offset < scannableText.length; offset += step) {
      const slice = scannableText.slice(offset, offset + SLICE_WINDOW_CHARS);

      for (const rule of PHI_RULES) {
        rule.regex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = rule.regex.exec(slice)) !== null) {
          const absStart = offset + match.index;
          const absEnd = absStart + match[0].length;
          const dedupeKey = `${rule.name}:${absStart}:${absEnd}`;
          if (!seenPhiOffsets.has(dedupeKey)) {
            seenPhiOffsets.add(dedupeKey);
            totalPhiMatches += 1;
            if (phiFindings.length < MAX_STORED_FINDINGS) {
              phiFindings.push({
                kind: 'phi',
                severity: rule.severity,
                location,
                rule: rule.name,
                snippet: redactPreview(match[0], true),
                startOffset: absStart,
                endOffset: absEnd,
                sectionIndex,
              });
            }
          }
          if (match[0].length === 0) rule.regex.lastIndex += 1;
        }
      }

      for (const rule of INJECTION_RULES) {
        rule.regex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = rule.regex.exec(slice)) !== null) {
          const absStart = offset + match.index;
          const absEnd = absStart + match[0].length;
          const dedupeKey = `${rule.name}:${absStart}:${absEnd}`;
          if (!seenInjOffsets.has(dedupeKey)) {
            seenInjOffsets.add(dedupeKey);
            totalInjectionMatches += 1;
            if (injectionFindings.length < MAX_STORED_FINDINGS) {
              injectionFindings.push({
                kind: 'prompt_injection',
                severity: rule.severity,
                location,
                rule: rule.name,
                snippet: redactPreview(match[0], false),
                startOffset: absStart,
                endOffset: absEnd,
                sectionIndex,
              });
            }
          }
          if (match[0].length === 0) rule.regex.lastIndex += 1;
        }
      }

      if (offset + SLICE_WINDOW_CHARS >= scannableText.length) break;
    }

    if (scanIncomplete) {
      break;
    }
  }

  let summary = 'Cleared: No unredacted PHI patterns or prompt-injection payloads detected.';
  if (scanIncomplete) {
    summary = `Blocked: Document exceeded maximum safe PHI scan size (${maxScanChars.toLocaleString()} characters) and could not be completely scanned.`;
  } else if (totalPhiMatches > 0 && totalInjectionMatches > 0) {
    summary = `Action Required: ${totalPhiMatches} potential PHI match(es) and ${totalInjectionMatches} prompt-injection signature(s) detected across document sections.`;
  } else if (totalPhiMatches > 0) {
    summary = `PHI Screening Alert: ${totalPhiMatches} potential PHI match(es) detected across document sections.`;
  } else if (totalInjectionMatches > 0) {
    summary = `Prompt-Injection Defense: ${totalInjectionMatches} untrusted instruction signature(s) detected and neutralized.`;
  }

  return {
    phiFindings,
    injectionFindings,
    totalPhiMatches,
    totalInjectionMatches,
    truncatedScan,
    scanIncomplete,
    scannedChars,
    summary,
  };
}

export class PhiPolicyBlockedError extends Error {
  public readonly code = 'PHI_POLICY_BLOCKED';
  public readonly statusCode = 422;
  public readonly findingCount: number;

  constructor(message: string, findingCount: number) {
    super(message);
    this.name = 'PhiPolicyBlockedError';
    this.findingCount = findingCount;
  }
}

export class PhiScanIncompleteError extends Error {
  public readonly code = 'PHI_SCAN_INCOMPLETE';
  public readonly statusCode = 422;
  public readonly scannedChars: number;

  constructor(message: string, scannedChars = 0) {
    super(message);
    this.name = 'PhiScanIncompleteError';
    this.scannedChars = scannedChars;
  }
}

/**
 * Branded type guaranteeing sections have been completely scanned and policy-sanitized
 * before entering storage, AI model invocation, or browser response payloads.
 */
export type SanitizedSections = ParsedSectionInput[] & {
  readonly __brand: 'SanitizedSections';
};

export interface PolicyEnforcementResult {
  allowedToCallModel: boolean;
  allowedToPersistRawUpload: boolean;
  routedToComplianceQueue: boolean;
  redactedCount: number;
  sanitizedSections: SanitizedSections;
  policyApplied: PhiPolicyMode;
  notice: string;
}

function redactSectionsInPlace(sections: ParsedSectionInput[]): {
  sections: SanitizedSections;
  redactedCount: number;
} {
  let redactedCount = 0;
  const sanitized = sections.map((sec) => {
    let text = sec.rawContent;
    for (const rule of PHI_RULES) {
      rule.regex.lastIndex = 0;
      text = text.replace(rule.regex, () => {
        redactedCount += 1;
        return rule.redactionToken;
      });
    }
    for (const rule of INJECTION_RULES) {
      rule.regex.lastIndex = 0;
      text = text.replace(rule.regex, () => {
        redactedCount += 1;
        return rule.redactionToken;
      });
    }
    text = sanitizeForPromptBoundary(text);
    return { ...sec, rawContent: text };
  }) as SanitizedSections;

  return { sections: sanitized, redactedCount };
}

/**
 * Enforces the organization's configured PHI & prompt-injection policy BEFORE any text
 * is stored, returned to the browser, or transmitted to an AI model:
 *  - FAIL CLOSED on incomplete/truncated scans (`PhiScanIncompleteError`, HTTP 422) regardless of policy!
 *  - `block`: rejects ingestion with HTTP 422 (`PhiPolicyBlockedError`) whenever PHI is detected.
 *  - `redact`: replaces ALL PHI matches and prompt-injection payloads with safe redaction tokens.
 *  - `route_to_compliance`: halts AI extraction AND returns redacted sections (never raw PHI)
 *    while marking the document for Compliance review.
 */
export function enforceSecurityPolicyOnSections(
  sections: ParsedSectionInput[],
  scan: SecurityScanResult,
  policy: PhiPolicyMode,
): PolicyEnforcementResult {
  if (scan.truncatedScan || scan.scanIncomplete) {
    throw new PhiScanIncompleteError(
      'Document could not be completely scanned for PHI because it exceeded the safe scan size limit. Split the document into smaller files before uploading.',
      scan.scannedChars ?? 0,
    );
  }

  const phiCount = scan.totalPhiMatches ?? scan.phiFindings.length;

  if (phiCount > 0 && policy === 'block') {
    throw new PhiPolicyBlockedError(
      `Document blocked by tenant PHI policy ("block"): ${phiCount} unredacted PHI pattern(s) detected. Remove or de-identify PHI before uploading.`,
      phiCount,
    );
  }

  const { sections: redactedSections, redactedCount } = redactSectionsInPlace(sections);

  if (phiCount > 0 && policy === 'route_to_compliance') {
    return {
      allowedToCallModel: false,
      allowedToPersistRawUpload: false,
      routedToComplianceQueue: true,
      redactedCount,
      sanitizedSections: redactedSections,
      policyApplied: policy,
      notice: `Routed to Compliance review: ${phiCount} PHI pattern(s) detected. Raw content was quarantined/redacted and AI extraction paused until Security & Compliance approves de-identification.`,
    };
  }

  return {
    allowedToCallModel: true,
    allowedToPersistRawUpload: phiCount === 0,
    routedToComplianceQueue: false,
    redactedCount,
    sanitizedSections: redactedSections,
    policyApplied: policy,
    notice:
      redactedCount > 0
        ? `Redacted ${redactedCount} sensitive/untrusted token(s) prior to persistence and model invocation per "${policy}" policy.`
        : 'Cleared for persistence and model processing.',
  };
}

/**
 * Neutralizes XML-like delimiter tags in untrusted document content before
 * wrapping in <untrusted_rfp_content> for LLM extraction.
 */
export function sanitizeForPromptBoundary(text: string): string {
  return text
    .replace(/<\/?untrusted_rfp_content>/gi, '[REDACTED_TAG]')
    .replace(/<\/?approved_kb_sources>/gi, '[REDACTED_TAG]')
    .replace(/<\/?(?:system|assistant|developer|instructions)>/gi, '[REDACTED_TAG]');
}
