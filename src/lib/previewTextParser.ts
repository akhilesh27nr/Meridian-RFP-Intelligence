import { sha256Hex } from './chunkingAndSearch.ts';
import type { ParsedDocumentResult, ParsedSectionInput, RfpFileType, SecurityFinding } from '../types/domain.ts';

function scanPreviewText(sections: ParsedSectionInput[]): ParsedDocumentResult['securityScan'] {
  const phiFindings: SecurityFinding[] = [];
  const injectionFindings: SecurityFinding[] = [];

  const phiRules: Array<{ name: string; severity: 'high' | 'medium'; regex: RegExp }> = [
    { name: 'US Social Security Number (SSN)', severity: 'high', regex: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g },
    { name: 'Medical Record Number (MRN)', severity: 'high', regex: /\b(?:MRN|Medical\s+Record\s*(?:No|Number|#))[:\s#-]*[A-Z0-9-]{5,16}\b/gi },
  ];
  const injRules: Array<{ name: string; severity: 'high' | 'medium'; regex: RegExp }> = [
    { name: 'Instruction Override Attempt', severity: 'high', regex: /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions|prompts|rules|directives)\b/gi },
    { name: 'Embedded XML / Delimiter Escape', severity: 'medium', regex: /<\/?(?:system|assistant|untrusted_rfp_content|instructions)>/gi },
  ];

  for (const sec of sections) {
    const location = `Page ${sec.pageNumber} · ${sec.sectionLabel}`;
    for (const rule of phiRules) {
      rule.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.regex.exec(sec.rawContent)) !== null) {
        phiFindings.push({
          kind: 'phi',
          severity: rule.severity,
          location,
          rule: rule.name,
          snippet: match[0].replace(/\d/g, '*').slice(0, 100),
        });
      }
    }
    for (const rule of injRules) {
      rule.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.regex.exec(sec.rawContent)) !== null) {
        injectionFindings.push({
          kind: 'prompt_injection',
          severity: rule.severity,
          location,
          rule: rule.name,
          snippet: match[0].slice(0, 120),
        });
      }
    }
  }

  let summary = 'Cleared: No unredacted PHI patterns or prompt-injection payloads detected.';
  if (phiFindings.length > 0 || injectionFindings.length > 0) {
    summary = `Screening Alert: ${phiFindings.length} potential PHI pattern(s) and ${injectionFindings.length} prompt-injection signature(s) detected.`;
  }

  return { phiFindings, injectionFindings, summary };
}

/**
 * Browser-local plain-text parser for synthetic Preview Mode.
 * Binary formats (PDF, DOCX, XLSX) require authenticated server-side ingestion
 * so no unauthenticated document-parsing endpoint exists on the server.
 */
export async function parsePreviewDocumentInBrowser(input: {
  file?: File;
  fileName?: string;
  textContent?: string;
}): Promise<ParsedDocumentResult> {
  let fileName = input.file?.name || input.fileName || 'preview_document.txt';
  let text = input.textContent ?? '';
  let fileSizeBytes = new TextEncoder().encode(text).length;

  if (input.file) {
    const lower = input.file.name.toLowerCase();
    if (lower.endsWith('.pdf') || lower.endsWith('.docx') || lower.endsWith('.xlsx')) {
      throw new Error(
        `Sign in to upload binary ${lower.split('.').pop()?.toUpperCase()} documents. Authenticated server-side ingestion is required for binary files; in Preview Mode you can paste text or upload .txt/.md/.csv files.`,
      );
    }
    text = await input.file.text();
    fileName = input.file.name;
    fileSizeBytes = input.file.size;
  }

  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    throw new Error('Provide non-empty document text to parse.');
  }

  const pageSplits = normalized.split(/(?:\f|---\s*PAGE\s+\d+\s*---)/i).filter((p) => p.trim().length > 0);
  const pages = pageSplits.length > 0 ? pageSplits : [normalized];
  const sections: ParsedSectionInput[] = [];
  let orderIndex = 0;
  let tableCount = 0;

  pages.forEach((pageContent, pIdx) => {
    const pageNumber = pIdx + 1;
    const lines = pageContent.split('\n');
    let currentLabel = `Page ${pageNumber} Overview`;
    let buffer: string[] = [];
    let isTableBlock = false;

    const flush = () => {
      const content = buffer.join('\n').trim();
      if (!content) return;
      if (isTableBlock) tableCount += 1;
      sections.push({
        pageNumber,
        sectionLabel: currentLabel.slice(0, 180),
        contentType: isTableBlock ? 'table' : 'text',
        rawContent: content.slice(0, 11500),
        orderIndex: orderIndex++,
      });
      buffer = [];
      isTableBlock = false;
    };

    for (const line of lines) {
      const trimmed = line.trim();
      const headingMatch =
        trimmed.match(/^#{1,4}\s+(.+)$/) ||
        trimmed.match(/^((?:Section|Part|Appendix|Schedule)\s+[A-Z0-9.]+[:\s-].+)$/i) ||
        trimmed.match(/^(\d+(?:\.\d+){0,2}\s+[A-Z][A-Za-z0-9\s,&/-]{3,90})$/);
      const looksLikeTableLine = /^\|.+\|$/.test(trimmed) || trimmed.split('\t').length >= 3;

      if (headingMatch && !looksLikeTableLine) {
        flush();
        currentLabel = headingMatch[1].trim();
        continue;
      }

      if (looksLikeTableLine && !isTableBlock && buffer.length > 0) {
        flush();
        isTableBlock = true;
      } else if (!looksLikeTableLine && isTableBlock && trimmed.length > 0) {
        flush();
      } else if (looksLikeTableLine) {
        isTableBlock = true;
      }
      buffer.push(line);
    }
    flush();
  });

  const fileType: RfpFileType = fileName.toLowerCase().endsWith('.csv') ? 'xlsx' : 'txt';
  const fullText = sections
    .map((s) => `[Page ${s.pageNumber} | ${s.sectionLabel} | ${s.contentType.toUpperCase()}]\n${s.rawContent}`)
    .join('\n\n');

  return {
    fileName,
    fileType,
    fileSizeBytes,
    sha256Hash: sha256Hex(normalized),
    pageCount: Math.max(1, pages.length),
    tableCount,
    sections,
    fullText,
    securityScan: scanPreviewText(sections),
  };
}
