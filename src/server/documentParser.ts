import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import mammoth from 'mammoth';
import { extractText } from 'unpdf';
import type {
  CoordinateConfidence,
  ParsedDocumentResult,
  ParsedSectionInput,
  RfpFileType,
} from '../types/domain.ts';
import { scanSectionsForSecurity } from './securityScanner.ts';

const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_SECTION_CHARS = 11_000;
const MAX_DOCX_HTML_CHARS = 12_000_000;
const MAX_SPREADSHEET_ROWS_PER_SHEET = 5_000;
const MAX_SPREADSHEET_COLS = 100;
const MAX_SPREADSHEET_CELLS_TOTAL = 150_000;
const MAX_ZIP_ENTRIES = 2_000;

export class DocumentParseError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code = 'PARSE_ERROR', statusCode = 400) {
    super(message);
    this.name = 'DocumentParseError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function detectFileType(fileName: string): RfpFileType {
  const lower = fileName.toLowerCase().trim();
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.docx')) return 'docx';
  if (lower.endsWith('.xlsx') || lower.endsWith('.csv')) return 'xlsx';
  if (lower.endsWith('.xls')) {
    throw new DocumentParseError(
      `Legacy binary .xls file "${fileName}" is not supported. Save the workbook as .xlsx or .csv and re-upload.`,
      'LEGACY_XLS_UNSUPPORTED',
      400,
    );
  }
  if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'txt';
  throw new DocumentParseError(
    `Unsupported file format "${fileName}". Upload a PDF (.pdf), Word (.docx), Excel (.xlsx/.csv), or plain text (.txt/.md) document.`,
    'UNSUPPORTED_FORMAT',
    400,
  );
}

/**
 * Inspects ZIP local/central directory entry count & declared uncompressed sizes
 * to defend against OOXML zip bombs before invoking mammoth or exceljs.
 */
function guardZipArchiveLimits(buffer: Buffer, fileName: string): void {
  // Find End of Central Directory (EOCD) signature 0x06054b50 from end of buffer
  const maxSearch = Math.min(buffer.length, 65_557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= buffer.length - maxSearch; i--) {
    if (
      i >= 0 &&
      buffer[i] === 0x50 &&
      buffer[i + 1] === 0x4b &&
      buffer[i + 2] === 0x05 &&
      buffer[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return;

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new DocumentParseError(
      `Archive "${fileName}" contains ${entryCount} entries, exceeding the safety limit (${MAX_ZIP_ENTRIES}).`,
      'ARCHIVE_ENTRY_LIMIT_EXCEEDED',
      422,
    );
  }

  // Sum declared uncompressed sizes across Central Directory headers (0x02014b50)
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;
  let totalUncompressed = 0;
  for (let n = 0; n < entryCount && cursor + 46 <= buffer.length; n++) {
    if (
      buffer[cursor] !== 0x50 ||
      buffer[cursor + 1] !== 0x4b ||
      buffer[cursor + 2] !== 0x01 ||
      buffer[cursor + 3] !== 0x02
    ) {
      break;
    }
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > 150 * 1024 * 1024) {
      throw new DocumentParseError(
        `Archive "${fileName}" exceeds the maximum safe uncompressed size (150 MB).`,
        'ARCHIVE_DECOMPRESSION_BOMB_GUARD',
        422,
      );
    }
    cursor += 46 + nameLen + extraLen + commentLen;
  }
}

function validateMagicBytes(buffer: Buffer, fileType: RfpFileType, fileName: string): void {
  if (!buffer || buffer.length === 0) {
    throw new DocumentParseError(`File "${fileName}" is empty (0 bytes).`, 'EMPTY_FILE', 400);
  }
  if (buffer.length > MAX_FILE_BYTES) {
    throw new DocumentParseError(
      `File "${fileName}" exceeds the 25 MB ingestion limit.`,
      'FILE_TOO_LARGE',
      413,
    );
  }

  if (fileType === 'pdf') {
    const header = buffer.subarray(0, 5).toString('ascii');
    if (!header.startsWith('%PDF-')) {
      throw new DocumentParseError(
        `File "${fileName}" does not contain a valid PDF header (%PDF-). Verify the file is not corrupted or renamed.`,
        'INVALID_PDF_HEADER',
        400,
      );
    }
  } else if (fileType === 'docx') {
    if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
      throw new DocumentParseError(
        `File "${fileName}" is not a valid OpenXML DOCX archive. Legacy .doc binary files must be saved as .docx first.`,
        'INVALID_DOCX_HEADER',
        400,
      );
    }
    guardZipArchiveLimits(buffer, fileName);
  } else if (fileType === 'xlsx' && fileName.toLowerCase().endsWith('.xlsx')) {
    if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
      throw new DocumentParseError(
        `File "${fileName}" is not a valid XLSX spreadsheet archive.`,
        'INVALID_XLSX_HEADER',
        400,
      );
    }
    guardZipArchiveLimits(buffer, fileName);
  }
}

/**
 * Splits oversized section content into sequential non-truncating parts rather than
 * silently slicing characters at 11,500.
 */
function pushWithoutTruncation(
  target: ParsedSectionInput[],
  base: Omit<ParsedSectionInput, 'rawContent' | 'orderIndex' | 'wasSplit'>,
  content: string,
  orderCounter: { next: number },
): void {
  const trimmed = content.trim();
  if (!trimmed) return;
  if (trimmed.length <= MAX_SECTION_CHARS) {
    target.push({
      ...base,
      rawContent: trimmed,
      orderIndex: orderCounter.next++,
      wasSplit: false,
    });
    return;
  }

  let offset = 0;
  let partNum = 1;
  while (offset < trimmed.length) {
    let end = Math.min(trimmed.length, offset + MAX_SECTION_CHARS);
    if (end < trimmed.length) {
      const nl = trimmed.lastIndexOf('\n', end);
      if (nl > offset + Math.floor(MAX_SECTION_CHARS * 0.6)) {
        end = nl;
      }
    }
    const piece = trimmed.slice(offset, end).trim();
    if (piece) {
      target.push({
        ...base,
        sectionLabel: `${base.sectionLabel} (Part ${partNum++})`.slice(0, 180),
        rawContent: piece,
        orderIndex: orderCounter.next++,
        wasSplit: true,
      });
    }
    offset = end;
  }
}

function splitPlainTextIntoSections(
  rawText: string,
  coordinateConfidence: CoordinateConfidence = 'exact',
): {
  sections: ParsedSectionInput[];
  pageCount: number;
  tableCount: number;
} {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    throw new DocumentParseError(
      'No readable text could be extracted from this document. If this is an image-only scan, convert with OCR first.',
      'NO_TEXT_EXTRACTED',
      422,
    );
  }

  const hasExplicitPageMarkers = /(?:\f|---\s*PAGE\s+\d+\s*---)/i.test(normalized);
  const pageSplits = normalized
    .split(/(?:\f|---\s*PAGE\s+\d+\s*---)/i)
    .filter((p) => p.trim().length > 0);
  const pages = pageSplits.length > 0 ? pageSplits : [normalized];
  const resolvedConfidence: CoordinateConfidence =
    coordinateConfidence === 'exact' && !hasExplicitPageMarkers && pages.length === 1
      ? 'estimated'
      : coordinateConfidence;

  const sections: ParsedSectionInput[] = [];
  const orderCounter = { next: 0 };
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
      const currentTableIndex = isTableBlock ? ++tableCount : undefined;
      pushWithoutTruncation(
        sections,
        {
          pageNumber,
          sectionLabel: currentLabel.slice(0, 180),
          contentType: isTableBlock ? 'table' : 'text',
          coordinateConfidence: resolvedConfidence,
          ...(currentTableIndex ? { tableIndex: currentTableIndex } : {}),
        },
        content,
        orderCounter,
      );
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

  return {
    sections,
    pageCount: Math.max(1, pages.length),
    tableCount,
  };
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function parseDocxHtmlToSections(html: string): {
  sections: ParsedSectionInput[];
  pageCount: number;
  tableCount: number;
  parseWarnings: string[];
} {
  if (html.length > MAX_DOCX_HTML_CHARS) {
    throw new DocumentParseError(
      'DOCX expanded content exceeds the safe local parsing threshold.',
      'DOCX_SIZE_LIMIT_EXCEEDED',
      422,
    );
  }

  const tokenRegex =
    /(<h[1-4][^>]*>[\s\S]*?<\/h[1-4]>|<table[^>]*>[\s\S]*?<\/table>|<p[^>]*>[\s\S]*?<\/p>|<li[^>]*>[\s\S]*?<\/li>)/gi;
  const tokens = html.match(tokenRegex) ?? [];
  const parseWarnings = [
    'DOCX files do not store fixed rendered pagination in OpenXML. Section headings and table indices are exact; page numbers are marked as estimated.',
  ];

  if (tokens.length === 0) {
    const plain = splitPlainTextIntoSections(stripHtmlTags(html), 'estimated');
    return { ...plain, parseWarnings };
  }

  const sections: ParsedSectionInput[] = [];
  let currentLabel = 'Document Introduction';
  let buffer: string[] = [];
  let sectionOrdinal = 0;
  const orderCounter = { next: 0 };
  let tableCount = 0;

  // Honest estimated page ordinal (never presented as exact rendered Word pagination)
  const estimatedPage = () => Math.max(1, Math.floor(sectionOrdinal / 3) + 1);

  const flushText = () => {
    const joined = buffer.join('\n').trim();
    if (!joined) return;
    sectionOrdinal += 1;
    pushWithoutTruncation(
      sections,
      {
        pageNumber: estimatedPage(),
        sectionLabel: `${currentLabel} (Est. Page ${estimatedPage()})`.slice(0, 180),
        contentType: 'text',
        coordinateConfidence: 'estimated',
      },
      joined,
      orderCounter,
    );
    buffer = [];
  };

  for (const token of tokens) {
    if (/^<h[1-4]/i.test(token)) {
      flushText();
      const heading = stripHtmlTags(token);
      if (heading) currentLabel = heading;
    } else if (/^<table/i.test(token)) {
      flushText();
      tableCount += 1;
      sectionOrdinal += 1;
      const rows = token.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) ?? [];
      const mdRows = rows
        .map((row) => {
          const cells = row.match(/<t[hd][^>]*>[\s\S]*?<\/t[hd]>/gi) ?? [];
          return `| ${cells.map((c) => stripHtmlTags(c).replace(/\|/g, '/')).join(' | ')} |`;
        })
        .filter((r) => r.length > 4);
      if (mdRows.length > 0) {
        const tableText = mdRows.join('\n');
        pushWithoutTruncation(
          sections,
          {
            pageNumber: estimatedPage(),
            sectionLabel: `${currentLabel} — Table ${tableCount} (Est. Page ${estimatedPage()})`.slice(0, 180),
            contentType: 'table',
            tableIndex: tableCount,
            coordinateConfidence: 'estimated',
          },
          tableText,
          orderCounter,
        );
      }
    } else {
      const text = stripHtmlTags(token);
      if (text) {
        buffer.push(/^<li/i.test(token) ? `- ${text}` : text);
      }
    }
  }
  flushText();

  return {
    sections,
    pageCount: Math.max(1, estimatedPage()),
    tableCount,
    parseWarnings,
  };
}

function formatExcelCellValue(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value).replace(/\s+/g, ' ').trim();
  }
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === 'object') {
    if ('richText' in value && Array.isArray(value.richText)) {
      return value.richText.map((r) => r.text).join('').replace(/\s+/g, ' ').trim();
    }
    if ('text' in value && typeof value.text === 'string') {
      return value.text.replace(/\s+/g, ' ').trim();
    }
    if ('result' in value && value.result !== undefined && value.result !== null) {
      return String(value.result).replace(/\s+/g, ' ').trim();
    }
  }
  return String(value).replace(/\s+/g, ' ').trim();
}

function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"' && csvText[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.replace(/\s+/g, ' ').trim());
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && csvText[i + 1] === '\n') i += 1;
      row.push(cell.replace(/\s+/g, ' ').trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = '';
      if (rows.length > MAX_SPREADSHEET_ROWS_PER_SHEET) {
        throw new DocumentParseError(
          `CSV exceeds the ${MAX_SPREADSHEET_ROWS_PER_SHEET}-row safety limit.`,
          'SPREADSHEET_ROW_LIMIT_EXCEEDED',
          422,
        );
      }
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell.replace(/\s+/g, ' ').trim());
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  return rows;
}

async function parseSpreadsheetBuffer(
  buffer: Buffer,
  fileName: string,
): Promise<{
  sections: ParsedSectionInput[];
  pageCount: number;
  tableCount: number;
  parseWarnings: string[];
}> {
  const sections: ParsedSectionInput[] = [];
  const orderCounter = { next: 0 };
  const parseWarnings: string[] = [];

  if (fileName.toLowerCase().endsWith('.csv')) {
    const rows = parseCsvRows(buffer.toString('utf8'));
    if (rows.length === 0) {
      throw new DocumentParseError('CSV spreadsheet contains no readable rows.', 'EMPTY_WORKBOOK', 422);
    }
    const formattedRows = rows.map(
      (cells, rowIdx) => `Row ${rowIdx + 1}: | ${cells.slice(0, MAX_SPREADSHEET_COLS).join(' | ')} |`,
    );
    const blockSize = 40;
    for (let start = 0; start < formattedRows.length; start += blockSize) {
      const slice = formattedRows.slice(start, start + blockSize);
      const endRow = Math.min(formattedRows.length, start + blockSize);
      pushWithoutTruncation(
        sections,
        {
          pageNumber: 1,
          sectionLabel: `Sheet: CSV Data (Rows ${start + 1}-${endRow})`.slice(0, 180),
          contentType: 'table',
          sheetName: 'CSV Data',
          rowRange: `${start + 1}-${endRow}`,
          tableIndex: 1,
          coordinateConfidence: 'exact',
        },
        slice.join('\n'),
        orderCounter,
      );
    }
    return { sections, pageCount: 1, tableCount: 1, parseWarnings };
  }

  const workbook = new ExcelJS.Workbook();
  const arrayBuffer = buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength,
  ) as ArrayBuffer;
  await workbook.xlsx.load(arrayBuffer);

  const worksheets = workbook.worksheets;
  if (!worksheets || worksheets.length === 0) {
    throw new DocumentParseError('Spreadsheet contains no readable worksheets.', 'EMPTY_WORKBOOK', 422);
  }

  let totalCells = 0;
  worksheets.forEach((sheet, sheetIdx) => {
    const formattedRows: string[] = [];
    let rowCount = 0;
    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (rowCount >= MAX_SPREADSHEET_ROWS_PER_SHEET) return;
      rowCount += 1;
      const values = Array.isArray(row.values) ? row.values.slice(1, MAX_SPREADSHEET_COLS + 1) : [];
      const cells = values.map((val) => formatExcelCellValue(val));
      totalCells += cells.length;
      if (totalCells > MAX_SPREADSHEET_CELLS_TOTAL) {
        throw new DocumentParseError(
          `Spreadsheet exceeds maximum safe cell count (${MAX_SPREADSHEET_CELLS_TOTAL}).`,
          'SPREADSHEET_CELL_LIMIT_EXCEEDED',
          422,
        );
      }
      if (cells.some((c) => c.length > 0)) {
        formattedRows.push(`Row ${rowNumber}: | ${cells.join(' | ')} |`);
      }
    });

    if (rowCount >= MAX_SPREADSHEET_ROWS_PER_SHEET) {
      parseWarnings.push(
        `Worksheet "${sheet.name}" reached the ${MAX_SPREADSHEET_ROWS_PER_SHEET}-row per-sheet processing cap.`,
      );
    }

    if (formattedRows.length === 0) return;

    const blockSize = 40;
    for (let start = 0; start < formattedRows.length; start += blockSize) {
      const slice = formattedRows.slice(start, start + blockSize);
      const endRow = Math.min(formattedRows.length, start + blockSize);
      pushWithoutTruncation(
        sections,
        {
          pageNumber: sheetIdx + 1,
          sectionLabel: `Sheet: ${sheet.name} (Rows ${start + 1}-${endRow})`.slice(0, 180),
          contentType: 'table',
          sheetName: sheet.name,
          rowRange: `${start + 1}-${endRow}`,
          tableIndex: sheetIdx + 1,
          coordinateConfidence: 'exact',
        },
        slice.join('\n'),
        orderCounter,
      );
    }
  });

  if (sections.length === 0) {
    throw new DocumentParseError('Spreadsheet sheets are empty.', 'EMPTY_WORKBOOK', 422);
  }

  return {
    sections,
    pageCount: worksheets.length,
    tableCount: worksheets.length,
    parseWarnings,
  };
}

export async function parseDocumentBuffer(
  buffer: Buffer,
  fileName: string,
): Promise<ParsedDocumentResult> {
  const fileType = detectFileType(fileName);
  validateMagicBytes(buffer, fileType, fileName);

  const sha256Hash = crypto.createHash('sha256').update(buffer).digest('hex');
  let sections: ParsedSectionInput[] = [];
  let pageCount = 1;
  let tableCount = 0;
  const unreadablePages: number[] = [];
  const parseWarnings: string[] = [];
  let coordinateConfidence: CoordinateConfidence = 'exact';

  try {
    if (fileType === 'pdf') {
      const extracted = await extractText(new Uint8Array(buffer), { mergePages: false });
      const pages = Array.isArray(extracted.text) ? extracted.text : [String(extracted.text ?? '')];
      pageCount = Math.max(1, extracted.totalPages || pages.length);

      let orderIndex = 0;
      pages.forEach((pageText, idx) => {
        const trimmed = pageText.trim();
        if (!trimmed) {
          unreadablePages.push(idx + 1);
          return;
        }
        const pageResult = splitPlainTextIntoSections(trimmed, 'exact');
        tableCount += pageResult.tableCount;
        for (const s of pageResult.sections) {
          sections.push({
            ...s,
            pageNumber: idx + 1,
            coordinateConfidence: 'exact',
            sectionLabel: s.sectionLabel.startsWith('Page ')
              ? `Page ${idx + 1} Content`
              : s.sectionLabel,
            orderIndex: orderIndex++,
          });
        }
      });

      if (sections.length === 0) {
        throw new DocumentParseError(
          'PDF parsed successfully but yielded no selectable text layer (likely a scanned image PDF). Enable Azure Document Intelligence OCR for scanned files.',
          'SCANNED_PDF_NO_TEXT',
          422,
        );
      }
      if (unreadablePages.length > 0) {
        parseWarnings.push(
          `Pages ${unreadablePages.join(', ')} contain no selectable text layer and require OCR.`,
        );
      }
    } else if (fileType === 'docx') {
      const htmlResult = await mammoth.convertToHtml({ buffer });
      const parsed = parseDocxHtmlToSections(htmlResult.value || '');
      sections = parsed.sections;
      pageCount = parsed.pageCount;
      tableCount = parsed.tableCount;
      parseWarnings.push(...parsed.parseWarnings);
      coordinateConfidence = 'estimated';
    } else if (fileType === 'xlsx') {
      const parsed = await parseSpreadsheetBuffer(buffer, fileName);
      sections = parsed.sections;
      pageCount = parsed.pageCount;
      tableCount = parsed.tableCount;
      parseWarnings.push(...parsed.parseWarnings);
      coordinateConfidence = 'exact';
    } else {
      const text = buffer.toString('utf8');
      const parsed = splitPlainTextIntoSections(text, 'exact');
      sections = parsed.sections;
      pageCount = parsed.pageCount;
      tableCount = parsed.tableCount;
      coordinateConfidence = sections[0]?.coordinateConfidence ?? 'estimated';
    }
  } catch (err) {
    if (err instanceof DocumentParseError) throw err;
    throw new DocumentParseError(
      `Failed to parse ${fileType.toUpperCase()} document "${fileName}". Verify the file is valid and not password-protected or corrupted.`,
      'PARSER_RUNTIME_ERROR',
      422,
    );
  }

  const fullText = sections
    .map((s) => `[Page ${s.pageNumber} | ${s.sectionLabel} | ${s.contentType.toUpperCase()}]\n${s.rawContent}`)
    .join('\n\n');

  const totalCharacters = sections.reduce((sum, s) => sum + s.rawContent.length, 0);
  const securityScan = scanSectionsForSecurity(sections);

  return {
    fileName,
    fileType,
    fileSizeBytes: buffer.length,
    sha256Hash,
    pageCount,
    tableCount,
    sections,
    fullText,
    securityScan,
    unreadablePages,
    coordinateConfidence,
    parseWarnings,
    totalCharacters,
    truncatedCharacters: 0,
  };
}
