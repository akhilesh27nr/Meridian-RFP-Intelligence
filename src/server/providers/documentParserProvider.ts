import crypto from 'node:crypto';
import { getServerConfig } from '../config.ts';
import { metrics } from '../observability.ts';
import type { ParsedDocumentResult, ParsedSectionInput } from '../../types/domain.ts';
import { parseDocumentBuffer } from '../documentParser.ts';
import { scanSectionsForSecurity } from '../securityScanner.ts';
import {
  ProviderError,
  type DocumentParserCapabilities,
  type DocumentParserProvider,
} from './types.ts';

const MAX_SECTION_CHUNK_CHARS = 11_000;

function splitLargeSection(
  base: Omit<ParsedSectionInput, 'rawContent' | 'orderIndex' | 'wasSplit'>,
  fullContent: string,
  orderCounter: { next: number },
): ParsedSectionInput[] {
  if (fullContent.length <= MAX_SECTION_CHUNK_CHARS) {
    return [
      {
        ...base,
        rawContent: fullContent,
        orderIndex: orderCounter.next++,
        wasSplit: false,
      },
    ];
  }
  const parts: ParsedSectionInput[] = [];
  let offset = 0;
  let partIdx = 1;
  while (offset < fullContent.length) {
    const slice = fullContent.slice(offset, offset + MAX_SECTION_CHUNK_CHARS);
    parts.push({
      ...base,
      sectionLabel: `${base.sectionLabel} (Part ${partIdx++})`,
      rawContent: slice,
      orderIndex: orderCounter.next++,
      wasSplit: true,
    });
    offset += MAX_SECTION_CHUNK_CHARS;
  }
  return parts;
}

/**
 * Local standard parser using unpdf, mammoth, and exceljs.
 * DEVELOPMENT / NON-OCR ADAPTER — does not perform OCR on scanned image-only PDFs.
 */
export class LocalDocumentParserProvider implements DocumentParserProvider {
  public readonly name = 'local_standard_parser';
  public readonly isDevelopmentAdapter = true;
  public readonly capabilities: DocumentParserCapabilities = {
    ocrSupported: false,
    layoutTablesSupported: true,
    supportedExtensions: ['.pdf', '.docx', '.xlsx', '.txt', '.md', '.csv'],
    maxBytes: 25 * 1024 * 1024,
  };

  async parse(buffer: Buffer, fileName: string): Promise<ParsedDocumentResult> {
    metrics.inc('parserCallsTotal');
    try {
      const parsed = await parseDocumentBuffer(buffer, fileName);
      return {
        ...parsed,
        parserProvider: this.name,
        unreadablePages: parsed.unreadablePages ?? [],
      };
    } catch (err) {
      metrics.inc('parserFailuresTotal');
      if (err instanceof ProviderError) throw err;
      throw new ProviderError({
        code: 'PROVIDER_UNSUPPORTED_FORMAT',
        provider: this.name,
        publicMessage: err instanceof Error ? err.message : 'Unable to parse uploaded document.',
        httpStatus: 400,
        cause: err,
      });
    }
  }
}

/**
 * Azure AI Document Intelligence (prebuilt-layout) enterprise adapter for scanned PDFs,
 * multi-column layouts, and merged tables. Uses canonical AZURE_DOC_INTEL_API_KEY and
 * fails closed when configured without credentials.
 */
export class AzureDocIntelligenceParserProvider implements DocumentParserProvider {
  public readonly name = 'azure_document_intelligence';
  public readonly isDevelopmentAdapter = false;
  public readonly capabilities: DocumentParserCapabilities = {
    ocrSupported: true,
    layoutTablesSupported: true,
    supportedExtensions: ['.pdf', '.docx', '.xlsx', '.txt', '.md', '.csv'],
    maxBytes: 50 * 1024 * 1024,
  };

  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly defaultTimeoutMs: number;

  constructor(endpoint: string, apiKey: string, timeoutMs = 45_000) {
    if (!endpoint || !apiKey) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: 'azure_document_intelligence',
        publicMessage: 'Azure Document Intelligence endpoint or API key is missing.',
        httpStatus: 500,
      });
    }
    this.endpoint = endpoint.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.defaultTimeoutMs = timeoutMs;
  }

  async parse(
    buffer: Buffer,
    fileName: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<ParsedDocumentResult> {
    metrics.inc('parserCallsTotal');
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    const deadline = Date.now() + timeoutMs;

    const analyzeUrl = `${this.endpoint}/documentintelligence/documentModels/prebuilt-layout:analyze?api-version=2024-11-30&outputContentFormat=markdown`;
    try {
      const submit = await fetch(analyzeUrl, {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': this.apiKey,
          'Content-Type': 'application/octet-stream',
        },
        body: new Uint8Array(buffer),
        signal: options?.signal,
      });

      if (!submit.ok) {
        metrics.inc('parserFailuresTotal');
        throw new ProviderError({
          code: submit.status === 429 ? 'PROVIDER_QUOTA_EXCEEDED' : 'PROVIDER_UPSTREAM_ERROR',
          provider: this.name,
          publicMessage: `Azure Document Intelligence submission failed (${submit.status}).`,
          retryable: submit.status >= 500 || submit.status === 429,
          httpStatus: submit.status === 429 ? 429 : 502,
        });
      }

      const opLocation = submit.headers.get('operation-location');
      if (!opLocation) {
        metrics.inc('parserFailuresTotal');
        throw new ProviderError({
          code: 'PROVIDER_INVALID_RESPONSE',
          provider: this.name,
          publicMessage: 'Azure Document Intelligence did not return an operation location.',
          httpStatus: 502,
        });
      }

      while (Date.now() < deadline) {
        if (options?.signal?.aborted) {
          throw new ProviderError({
            code: 'PROVIDER_TIMEOUT',
            provider: this.name,
            publicMessage: 'Document analysis was cancelled.',
            retryable: true,
            httpStatus: 504,
          });
        }
        await new Promise((r) => setTimeout(r, 1000));
        const poll = await fetch(opLocation, {
          headers: { 'Ocp-Apim-Subscription-Key': this.apiKey },
          signal: options?.signal,
        });
        if (!poll.ok) continue;

        const body = (await poll.json()) as {
          status?: string;
          analyzeResult?: {
            pages?: Array<{ pageNumber: number; lines?: Array<{ content: string }> }>;
            tables?: Array<{
              rowCount: number;
              columnCount: number;
              cells?: Array<{ rowIndex: number; columnIndex: number; content: string }>;
              boundingRegions?: Array<{ pageNumber: number }>;
            }>;
          };
        };

        if (body.status === 'succeeded' && body.analyzeResult) {
          const sections: ParsedSectionInput[] = [];
          const orderCounter = { next: 0 };
          const unreadablePages: number[] = [];

          for (const page of body.analyzeResult.pages ?? []) {
            const text = (page.lines ?? []).map((l) => l.content).join('\n').trim();
            if (!text) {
              unreadablePages.push(page.pageNumber);
              continue;
            }
            sections.push(
              ...splitLargeSection(
                {
                  pageNumber: page.pageNumber,
                  sectionLabel: `Page ${page.pageNumber} Layout Text`,
                  contentType: 'text',
                  coordinateConfidence: 'exact',
                },
                text,
                orderCounter,
              ),
            );
          }

          const tables = body.analyzeResult.tables ?? [];
          tables.forEach((tbl, tIdx) => {
            const safeRows = Math.min(tbl.rowCount, 500);
            const safeCols = Math.min(tbl.columnCount, 50);
            const grid: string[][] = Array.from({ length: safeRows }, () =>
              Array.from({ length: safeCols }, () => ''),
            );
            for (const cell of tbl.cells ?? []) {
              if (grid[cell.rowIndex] && cell.columnIndex < safeCols) {
                grid[cell.rowIndex][cell.columnIndex] = cell.content.replace(/\|/g, '/').trim();
              }
            }
            const md = grid.map((r) => `| ${r.join(' | ')} |`).join('\n');
            const pNum = tbl.boundingRegions?.[0]?.pageNumber ?? 1;
            sections.push(
              ...splitLargeSection(
                {
                  pageNumber: pNum,
                  sectionLabel: `Page ${pNum} · Table ${tIdx + 1}`,
                  contentType: 'table',
                  tableIndex: tIdx + 1,
                  coordinateConfidence: 'exact',
                },
                md,
                orderCounter,
              ),
            );
          });

          const fullText = sections
            .map((s) => `[Page ${s.pageNumber} | ${s.sectionLabel} | ${s.contentType.toUpperCase()}]\n${s.rawContent}`)
            .join('\n\n');

          const totalCharacters = sections.reduce((sum, s) => sum + s.rawContent.length, 0);

          return {
            fileName,
            fileType: fileName.toLowerCase().endsWith('.pdf') ? 'pdf' : 'docx',
            fileSizeBytes: buffer.length,
            sha256Hash: crypto.createHash('sha256').update(buffer).digest('hex'),
            pageCount: Math.max(1, body.analyzeResult.pages?.length ?? 1),
            tableCount: tables.length,
            sections,
            fullText,
            securityScan: scanSectionsForSecurity(sections),
            parserProvider: this.name,
            unreadablePages,
            coordinateConfidence: 'exact',
            totalCharacters,
            truncatedCharacters: 0,
          };
        }

        if (body.status === 'failed') {
          metrics.inc('parserFailuresTotal');
          throw new ProviderError({
            code: 'PROVIDER_UPSTREAM_ERROR',
            provider: this.name,
            publicMessage: 'Azure Document Intelligence layout analysis failed.',
            httpStatus: 502,
          });
        }
      }

      metrics.inc('parserFailuresTotal');
      throw new ProviderError({
        code: 'PROVIDER_TIMEOUT',
        provider: this.name,
        publicMessage: 'Azure Document Intelligence analysis timed out.',
        retryable: true,
        httpStatus: 504,
      });
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      metrics.inc('parserFailuresTotal');
      throw new ProviderError({
        code: 'PROVIDER_UPSTREAM_ERROR',
        provider: this.name,
        publicMessage: 'Azure Document Intelligence request failed.',
        retryable: true,
        httpStatus: 502,
        cause: err,
      });
    }
  }
}

let activeParserProvider: DocumentParserProvider | null = null;
const localParser = new LocalDocumentParserProvider();

/**
 * Resolves configured DocumentParserProvider.
 * FAILS CLOSED when MERIDIAN_PARSER_PROVIDER=azure_doc_intelligence is selected without required settings.
 */
export function getDocumentParserProvider(): DocumentParserProvider {
  if (activeParserProvider) return activeParserProvider;

  const cfg = getServerConfig();
  if (cfg.parserProvider === 'azure_doc_intelligence') {
    if (!cfg.azureDocIntel.endpoint || !cfg.azureDocIntel.apiKey) {
      throw new ProviderError({
        code: 'PROVIDER_NOT_CONFIGURED',
        provider: 'azure_document_intelligence',
        publicMessage:
          'Azure Document Intelligence is selected but AZURE_DOC_INTEL_ENDPOINT or AZURE_DOC_INTEL_API_KEY is missing.',
        httpStatus: 500,
      });
    }
    activeParserProvider = new AzureDocIntelligenceParserProvider(
      cfg.azureDocIntel.endpoint,
      cfg.azureDocIntel.apiKey,
      cfg.http.providerTimeoutMs,
    );
    return activeParserProvider;
  }

  return localParser;
}

export function setDocumentParserProviderForTesting(provider: DocumentParserProvider | null): void {
  activeParserProvider = provider;
}
