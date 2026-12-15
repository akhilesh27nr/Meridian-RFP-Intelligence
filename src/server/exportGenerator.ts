import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import {
  buildBuyerClarificationsFromRequirements,
  evaluateExportGate,
  getActiveApprovalsForCurrentVersion,
} from '../lib/workflowEngine.ts';
import type {
  BuyerClarificationItem,
  ExportGateReport,
  ResponseDraft,
  RfpDocument,
  RfpRequirement,
} from '../types/domain.ts';

export class ExportGateBlockedError extends Error {
  public readonly code = 'EXPORT_GATE_BLOCKED';
  public readonly statusCode = 409;
  public readonly gateReport: ExportGateReport;

  constructor(gateReport: ExportGateReport) {
    super(
      `Export blocked by mechanical Export Gate: ${gateReport.blockingItems.length} mandatory requirement(s) are not yet approved (${gateReport.mandatoryApproved}/${gateReport.mandatoryTotal} mandatory approved).`,
    );
    this.name = 'ExportGateBlockedError';
    this.gateReport = gateReport;
  }
}

/**
 * Neutralizes spreadsheet formula injection (CSV/XLSX DDE/formula cells beginning with
 * '=', '+', '-', '@', tab, or CR — even after leading whitespace).
 */
export function escapeSpreadsheetCell(value: unknown): string {
  const str = String(value ?? '');
  if (!str) return '';
  if (/^[\t\r\n ]*[=+\-@]/.test(str) || /^[\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Generates an immutable multi-sheet Excel Compliance Matrix (.xlsx) using ExcelJS.
 * Strictly enforces the mechanical Export Gate and escapes every user/document-supplied
 * string against spreadsheet formula injection.
 */
export async function generateComplianceMatrixXlsx(params: {
  orgName: string;
  rfp: RfpDocument;
  requirements: RfpRequirement[];
  drafts: ResponseDraft[];
  clarifications?: BuyerClarificationItem[];
  includeUnapprovedOptional?: boolean;
}): Promise<{
  buffer: Buffer;
  sha256Hash: string;
  gateReport: ExportGateReport;
  exportedRowCount: number;
  approvedSnapshot: Record<string, { draftId: string; version: number; status: string }>;
}> {
  const gateReport = evaluateExportGate(params.requirements, params.drafts);
  if (!gateReport.canExport) {
    throw new ExportGateBlockedError(gateReport);
  }

  const activeReqs = params.requirements.filter((r) => r.verificationStatus !== 'excluded');
  const draftMap = new Map(params.drafts.map((d) => [d.requirementId, d]));
  const clarifications =
    params.clarifications ?? buildBuyerClarificationsFromRequirements(params.rfp.id, activeReqs);
  const approvedSnapshot: Record<string, { draftId: string; version: number; status: string }> = {};

  const wb = new ExcelJS.Workbook();
  wb.creator = escapeSpreadsheetCell(params.orgName);
  wb.created = new Date();

  // Sheet 1: Executive Summary & Gate Attestation
  const summary = wb.addWorksheet('Executive Summary');
  summary.columns = [
    { header: 'Field', key: 'field', width: 34 },
    { header: 'Value', key: 'value', width: 72 },
  ];
  summary.addRows([
    { field: 'Responding Organization', value: escapeSpreadsheetCell(params.orgName) },
    { field: 'RFP Title', value: escapeSpreadsheetCell(params.rfp.title) },
    { field: 'Issuing Organization', value: escapeSpreadsheetCell(params.rfp.issuerName) },
    { field: 'Submission Deadline', value: escapeSpreadsheetCell(params.rfp.submissionDeadline) },
    { field: 'Total Active Requirements', value: String(activeReqs.length) },
    {
      field: 'Mandatory Requirements Approved',
      value: `${gateReport.mandatoryApproved} / ${gateReport.mandatoryTotal}`,
    },
    { field: 'Unresolved Unsupported Claims', value: String(gateReport.unresolvedClaimsCount) },
    { field: 'Export Gate Verified At (UTC)', value: gateReport.checkedAt },
  ]);
  summary.getRow(1).font = { bold: true };

  // Sheet 2: Compliance Matrix — honest Response & Approval Status separation
  const matrix = wb.addWorksheet('Compliance Matrix');
  matrix.columns = [
    { header: 'Req Code', key: 'code', width: 14 },
    { header: 'Mandatory', key: 'mandatory', width: 12 },
    { header: 'Category', key: 'category', width: 15 },
    { header: 'Department', key: 'department', width: 22 },
    { header: 'Requirement', key: 'requirement', width: 44 },
    { header: 'Approval Status', key: 'approvalStatus', width: 22 },
    { header: 'Response Text', key: 'response', width: 64 },
    { header: 'Source Citations', key: 'citations', width: 38 },
    { header: 'Approval Sign-Offs', key: 'approvals', width: 34 },
    { header: 'RFP Source Reference', key: 'rfpSource', width: 28 },
  ];

  for (const req of activeReqs) {
    const draft = draftMap.get(req.id);
    const isApproved = draft?.status === 'approved';
    const validApprovals = draft ? getActiveApprovalsForCurrentVersion(draft) : [];

    let approvalStatusLabel = 'Not Included (Optional)';
    let responseCell = '[Optional — No Approved Response Included]';

    if (draft && isApproved) {
      approvalStatusLabel = `Approved (v${draft.currentVersion})`;
      responseCell = draft.content;
      approvedSnapshot[req.id] = {
        draftId: draft.id,
        version: draft.currentVersion,
        status: draft.status,
      };
    } else if (draft && params.includeUnapprovedOptional && !req.isMandatory) {
      approvalStatusLabel = `UNAPPROVED OPTIONAL (${draft.status})`;
      responseCell = `[UNAPPROVED DRAFT] ${draft.content}`;
    }

    const citationText = (draft?.citations ?? [])
      .map((c) => `${c.kbDocTitle} (v${c.versionNumber}, p.${c.pageNumber})`)
      .join('; ');
    const approvalText = validApprovals
      .map((a) => `${a.approverName} (${a.approverRole}) @ ${a.decidedAt.slice(0, 10)}`)
      .join('; ');

    matrix.addRow({
      code: escapeSpreadsheetCell(req.requirementCode),
      mandatory: req.isMandatory ? 'Yes' : 'No',
      category: escapeSpreadsheetCell(req.category),
      department: escapeSpreadsheetCell(req.assignedDepartment),
      requirement: escapeSpreadsheetCell(req.requirementText),
      approvalStatus: escapeSpreadsheetCell(approvalStatusLabel),
      response: escapeSpreadsheetCell(responseCell),
      citations: escapeSpreadsheetCell(citationText || 'N/A'),
      approvals: escapeSpreadsheetCell(approvalText || (isApproved ? 'Approved' : 'Not Approved')),
      rfpSource: escapeSpreadsheetCell(req.sourceCitation),
    });
  }
  matrix.getRow(1).font = { bold: true };

  // Sheet 3: Buyer Clarification Q&A
  const qaSheet = wb.addWorksheet('Buyer Q&A Clarifications');
  qaSheet.columns = [
    { header: 'Req Code', key: 'code', width: 14 },
    { header: 'RFP Source', key: 'source', width: 26 },
    { header: 'Clarification Question', key: 'question', width: 58 },
    { header: 'Rationale', key: 'rationale', width: 44 },
    { header: 'Status', key: 'status', width: 14 },
    { header: 'Buyer Answer', key: 'answer', width: 44 },
  ];
  for (const qa of clarifications) {
    qaSheet.addRow({
      code: escapeSpreadsheetCell(qa.requirementCode),
      source: escapeSpreadsheetCell(qa.sourceCitation),
      question: escapeSpreadsheetCell(qa.question),
      rationale: escapeSpreadsheetCell(qa.rationale),
      status: escapeSpreadsheetCell(qa.status),
      answer: escapeSpreadsheetCell(qa.buyerAnswer || ''),
    });
  }
  qaSheet.getRow(1).font = { bold: true };

  const arrayBuffer = await wb.xlsx.writeBuffer();
  const buffer = Buffer.from(arrayBuffer);
  const sha256Hash = crypto.createHash('sha256').update(buffer).digest('hex');

  return {
    buffer,
    sha256Hash,
    gateReport,
    exportedRowCount: activeReqs.length,
    approvedSnapshot,
  };
}

/**
 * Generates a structured Proposal Response Package in Markdown gated by the exact same
 * mechanical Export Gate, labeling unapproved optional drafts explicitly.
 */
export function generateProposalMarkdownPackage(params: {
  orgName: string;
  rfp: RfpDocument;
  requirements: RfpRequirement[];
  drafts: ResponseDraft[];
  clarifications?: BuyerClarificationItem[];
  includeUnapprovedOptional?: boolean;
}): {
  markdown: string;
  sha256Hash: string;
  gateReport: ExportGateReport;
  exportedCount: number;
  approvedSnapshot: Record<string, { draftId: string; version: number; status: string }>;
} {
  const gateReport = evaluateExportGate(params.requirements, params.drafts);
  if (!gateReport.canExport) {
    throw new ExportGateBlockedError(gateReport);
  }

  const activeReqs = params.requirements.filter((r) => r.verificationStatus !== 'excluded');
  const draftMap = new Map(params.drafts.map((d) => [d.requirementId, d]));
  const clarifications =
    params.clarifications ?? buildBuyerClarificationsFromRequirements(params.rfp.id, activeReqs);
  const approvedSnapshot: Record<string, { draftId: string; version: number; status: string }> = {};

  const lines: string[] = [
    `# Proposal Response: ${params.rfp.title}`,
    '',
    `- **Responding Organization**: ${params.orgName}`,
    `- **Issuing Organization**: ${params.rfp.issuerName}`,
    `- **Submission Deadline**: ${params.rfp.submissionDeadline}`,
    `- **Mandatory Coverage Verified**: ${gateReport.mandatoryApproved}/${gateReport.mandatoryTotal} Approved (Export Gate Passed ${gateReport.checkedAt})`,
    '',
    '---',
    '',
    '## Requirement-by-Requirement Responses',
    '',
  ];

  for (const req of activeReqs) {
    const draft = draftMap.get(req.id);
    const isApproved = draft?.status === 'approved';
    lines.push(`### ${req.requirementCode}: ${req.title}`);
    lines.push(
      `- **Category**: ${req.category} | **Mandatory**: ${req.isMandatory ? 'Yes' : 'No'} | **Approval Status**: ${isApproved ? `Approved (v${draft.currentVersion})` : 'Not Approved (Optional)'} | **RFP Reference**: ${req.sourceCitation}`,
    );
    lines.push(`- **Requirement**: ${req.requirementText}`);
    lines.push('');
    if (draft && isApproved) {
      lines.push(draft.content);
      approvedSnapshot[req.id] = {
        draftId: draft.id,
        version: draft.currentVersion,
        status: draft.status,
      };
    } else if (draft && params.includeUnapprovedOptional && !req.isMandatory) {
      lines.push(`> **UNAPPROVED OPTIONAL DRAFT (${draft.status})**\n>\n> ${draft.content}`);
    } else {
      lines.push('_Optional item — no approved response included._');
    }
    lines.push('');
    if (draft && (isApproved || params.includeUnapprovedOptional) && draft.citations.length > 0) {
      lines.push(
        `**Citations**: ${draft.citations.map((c) => `${c.kbDocTitle} (v${c.versionNumber}, p.${c.pageNumber})`).join(' · ')}`,
      );
      lines.push('');
    }
  }

  if (clarifications.length > 0) {
    lines.push('---', '', '## Buyer Clarification Questions', '');
    for (const qa of clarifications) {
      lines.push(`- **${qa.requirementCode}** (${qa.sourceCitation}): ${qa.question}`);
    }
  }

  const markdown = lines.join('\n');
  const sha256Hash = crypto.createHash('sha256').update(markdown, 'utf8').digest('hex');

  return {
    markdown,
    sha256Hash,
    gateReport,
    exportedCount: activeReqs.length,
    approvedSnapshot,
  };
}
