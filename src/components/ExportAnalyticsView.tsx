import React, { useMemo, useState } from 'react';
import {
  AlertOctagon,
  BarChart3,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  FileText,
  HelpCircle,
  Lock,
} from 'lucide-react';
import {
  buildBuyerClarificationsFromRequirements,
  computeBidAnalytics,
  evaluateExportGate,
} from '../lib/workflowEngine';
import type {
  BuyerClarificationItem,
  OrgAnalyticsSummary,
  Organization,
  ResponseDraft,
  RfpDocument,
  RfpRequirement,
} from '../types/domain';

interface ExportAnalyticsViewProps {
  organization: Organization;
  rfps: RfpDocument[];
  selectedRfpId: string | null;
  onSelectRfp: (rfpId: string) => void;
  requirementsByRfp: Record<string, RfpRequirement[]>;
  draftsByRfp: Record<string, ResponseDraft[]>;
  clarificationsByRfp: Record<string, BuyerClarificationItem[]>;
  orgAnalytics?: OrgAnalyticsSummary | null;
  lastExportSha256?: string | null;
  onUpdateClarification: (rfpId: string, item: BuyerClarificationItem) => void;
  onExportPackage: (rfp: RfpDocument, format: 'xlsx' | 'markdown') => Promise<void>;
  onGoToDrafting: () => void;
  exporting: boolean;
  exportError: string | null;
}

export const ExportAnalyticsView: React.FC<ExportAnalyticsViewProps> = ({
  organization,
  rfps,
  selectedRfpId,
  onSelectRfp,
  requirementsByRfp,
  draftsByRfp,
  clarificationsByRfp,
  orgAnalytics,
  lastExportSha256,
  onUpdateClarification,
  onExportPackage,
  onGoToDrafting,
  exporting,
  exportError,
}) => {
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const selectedRfp = rfps.find((r) => r.id === selectedRfpId) ?? rfps[0] ?? null;
  const activeReqs = selectedRfp ? requirementsByRfp[selectedRfp.id] ?? [] : [];
  const activeDrafts = selectedRfp ? draftsByRfp[selectedRfp.id] ?? [] : [];

  const gateReport = useMemo(
    () => evaluateExportGate(activeReqs, activeDrafts),
    [activeReqs, activeDrafts],
  );

  const clarifications = useMemo(() => {
    if (!selectedRfp) return [];
    const stored = clarificationsByRfp[selectedRfp.id];
    if (stored && stored.length > 0) return stored;
    return buildBuyerClarificationsFromRequirements(selectedRfp.id, activeReqs);
  }, [selectedRfp, clarificationsByRfp, activeReqs]);

  const analytics = useMemo(
    () => computeBidAnalytics(rfps, requirementsByRfp, draftsByRfp),
    [rfps, requirementsByRfp, draftsByRfp],
  );

  const handleExport = async (format: 'xlsx' | 'markdown') => {
    if (!selectedRfp) return;
    setExportNotice(null);
    await onExportPackage(selectedRfp, format);
    setExportNotice(
      format === 'xlsx'
        ? `Exported server-verified Excel Compliance Matrix (${gateReport.totalRequirements} requirements).`
        : `Exported server-verified Proposal Package (${gateReport.totalRequirements} requirements).`,
    );
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Export Gate, Buyer Q&A & Bid Analytics
          </h1>
          <p className="text-sm text-slate-600">
            Server-authoritative export readiness verification, formula-safe Excel/Proposal package
            generation, buyer clarification tracking, and departmental bottleneck visibility.
          </p>
        </div>

        {rfps.length > 0 && (
          <select
            aria-label="Select RFP for export gate"
            value={selectedRfp?.id ?? ''}
            onChange={(e) => onSelectRfp(e.target.value)}
            className="h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900 max-w-xs truncate"
          >
            {rfps.map((r) => (
              <option key={r.id} value={r.id}>
                {r.title}
              </option>
            ))}
          </select>
        )}
      </div>

      {/* Authoritative Organization Analytics Summary Strip */}
      {orgAnalytics && (
        <section className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-slate-200 text-xs">
            <span className="font-semibold text-slate-900">
              Authoritative Organization Bid KPIs
            </span>
            <span className="font-mono text-slate-500">
              Refreshed: {new Date(orgAnalytics.refreshedAt).toLocaleString()}
            </span>
          </div>
          <dl className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs">
            <div>
              <dt className="text-slate-500">Approval Progress</dt>
              <dd className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">
                {orgAnalytics.approvalProgressPct}% ({orgAnalytics.mandatoryApproved}/
                {orgAnalytics.mandatoryRequirements})
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Mandatory Blockers</dt>
              <dd
                className={`font-mono font-semibold tabular-nums mt-0.5 ${
                  orgAnalytics.mandatoryBlockers > 0 ? 'text-red-700' : 'text-emerald-700'
                }`}
              >
                {orgAnalytics.mandatoryBlockers}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Evidence Coverage</dt>
              <dd className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">
                {orgAnalytics.evidenceCoveragePct}%
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">KB Freshness Alerts</dt>
              <dd className="font-mono font-semibold text-amber-700 tabular-nums mt-0.5">
                {orgAnalytics.expiredKbDocs} expired · {orgAnalytics.expiringKbDocs} expiring
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Open Clarifications</dt>
              <dd className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">
                {orgAnalytics.openClarifications}
              </dd>
            </div>
          </dl>
        </section>
      )}

      {/* Mechanical Export Gate */}
      {selectedRfp && (
        <section className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-200 pb-4">
            <div className="flex items-start gap-3">
              {gateReport.canExport ? (
                <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" aria-hidden="true" />
              ) : (
                <Lock className="w-5 h-5 text-red-700 shrink-0 mt-0.5" aria-hidden="true" />
              )}
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-slate-900">
                  Mechanical Export Gate — {gateReport.canExport ? 'CLEARED FOR EXPORT' : 'EXPORT BLOCKED'}
                </h2>
                <p className="text-xs text-slate-600">
                  {gateReport.canExport
                    ? `All ${gateReport.mandatoryTotal} mandatory requirements have verified, approved responses with zero unsupported claims. Final approval verification is re-enforced on the server before generating the artifact.`
                    : `${gateReport.blockingItems.length} mandatory requirement(s) lack approved, verified responses. Unapproved items are never labeled "Approved" and export is blocked until resolved.`}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              <button
                type="button"
                disabled={!gateReport.canExport || exporting}
                onClick={() => void handleExport('xlsx')}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:bg-slate-300 disabled:text-slate-600 disabled:cursor-not-allowed"
              >
                <FileSpreadsheet className="w-4 h-4" aria-hidden="true" />
                {exporting ? 'Generating...' : 'Export Excel Compliance Matrix (.xlsx)'}
              </button>
              <button
                type="button"
                disabled={!gateReport.canExport || exporting}
                onClick={() => void handleExport('markdown')}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                Export Proposal Package (.md)
              </button>
            </div>
          </div>

          <dl className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
              <dt className="text-xs text-slate-500">Mandatory Approved</dt>
              <dd className="text-xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                {gateReport.mandatoryApproved} / {gateReport.mandatoryTotal}
              </dd>
            </div>
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
              <dt className="text-xs text-slate-500">Active Requirements</dt>
              <dd className="text-xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                {gateReport.totalRequirements}
              </dd>
            </div>
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
              <dt className="text-xs text-slate-500">Unsupported Claims</dt>
              <dd
                className={`text-xl font-bold font-mono tabular-nums mt-1 ${
                  gateReport.unresolvedClaimsCount > 0 ? 'text-red-700' : 'text-emerald-700'
                }`}
              >
                {gateReport.unresolvedClaimsCount}
              </dd>
            </div>
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md">
              <dt className="text-xs text-slate-500">Stale KB Citations</dt>
              <dd
                className={`text-xl font-bold font-mono tabular-nums mt-1 ${
                  gateReport.staleEvidenceCount > 0 ? 'text-amber-700' : 'text-emerald-700'
                }`}
              >
                {gateReport.staleEvidenceCount}
              </dd>
            </div>
          </dl>

          {exportError && (
            <div role="alert" className="p-3 bg-red-50 border border-red-200 rounded-md text-xs text-red-800">
              {exportError}
            </div>
          )}

          {exportNotice && (
            <div role="status" className="p-3 bg-emerald-50 border border-emerald-200 rounded-md text-xs text-emerald-900 space-y-1">
              <p>{exportNotice}</p>
              {lastExportSha256 && (
                <p className="font-mono text-[11px] text-emerald-800">
                  Artifact SHA-256: {lastExportSha256}
                </p>
              )}
            </div>
          )}

          {gateReport.blockingItems.length > 0 && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-red-800 flex items-center gap-1.5">
                  <AlertOctagon className="w-4 h-4" aria-hidden="true" />
                  Blocking Mandatory Requirements ({gateReport.blockingItems.length})
                </h3>
                <button
                  type="button"
                  onClick={onGoToDrafting}
                  className="text-xs font-medium text-blue-700 hover:underline"
                >
                  Resolve in Drafting & Review →
                </button>
              </div>

              <div className="overflow-x-auto border border-slate-200 rounded-md">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                      <th className="py-2 px-3">Code</th>
                      <th className="py-2 px-3">Requirement</th>
                      <th className="py-2 px-3">Department</th>
                      <th className="py-2 px-3">Blocking Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {gateReport.blockingItems.map((item) => (
                      <tr key={item.requirementId}>
                        <td className="py-2.5 px-3 font-mono font-semibold text-slate-900 whitespace-nowrap">
                          {item.requirementCode}
                        </td>
                        <td className="py-2.5 px-3 text-slate-800">{item.title}</td>
                        <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">
                          {item.assignedDepartment}
                        </td>
                        <td className="py-2.5 px-3 text-red-700">{item.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Buyer Clarification Q&A List */}
      {selectedRfp && (
        <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <HelpCircle className="w-4 h-4 text-blue-700" aria-hidden="true" />
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Buyer Clarification Q&A List ({clarifications.length})
                </h2>
                <p className="text-xs text-slate-500">
                  Auto-compiled from conflicting, ambiguous, or duplicate RFP clauses for issuer submission.
                </p>
              </div>
            </div>
            <span className="text-xs font-mono text-slate-500">{organization.name}</span>
          </div>

          {clarifications.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">
              No conflicting or ambiguous clauses require buyer clarification on this RFP.
            </div>
          ) : (
            <div className="divide-y divide-slate-200">
              {clarifications.map((qa) => (
                <div key={qa.id} className="p-4 space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-slate-900">
                      {qa.requirementCode} · {qa.sourceCitation}
                    </span>
                    <select
                      aria-label={`Clarification status for ${qa.requirementCode}`}
                      value={qa.status}
                      onChange={(e) =>
                        onUpdateClarification(selectedRfp.id, {
                          ...qa,
                          status: e.target.value as BuyerClarificationItem['status'],
                        })
                      }
                      className="h-7 px-2 text-xs border border-slate-300 rounded bg-white text-slate-800"
                    >
                      <option value="open">Open</option>
                      <option value="submitted">Submitted to Buyer</option>
                      <option value="answered">Answered</option>
                    </select>
                  </div>
                  <p className="text-slate-800 leading-relaxed">{qa.question}</p>
                  <input
                    type="text"
                    value={qa.buyerAnswer}
                    onChange={(e) =>
                      onUpdateClarification(selectedRfp.id, {
                        ...qa,
                        buyerAnswer: e.target.value,
                      })
                    }
                    placeholder="Record official buyer addendum / Q&A answer here..."
                    aria-label={`Buyer answer for ${qa.requirementCode}`}
                    className="w-full h-8 px-2.5 text-xs border border-slate-200 rounded bg-slate-50 focus:bg-white"
                  />
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Bid & Departmental Bottleneck Analytics */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <section className="xl:col-span-7 bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-slate-700" aria-hidden="true" />
            <h2 className="text-base font-semibold text-slate-900">
              Departmental Workload & Evidence Gaps
            </h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                  <th className="py-2.5 px-4">Department</th>
                  <th className="py-2.5 px-3 text-right">Assigned</th>
                  <th className="py-2.5 px-3 text-right">Approved</th>
                  <th className="py-2.5 px-3 text-right">In Review</th>
                  <th className="py-2.5 px-4 text-right">Gap Notices</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 font-mono tabular-nums">
                {analytics.departments.map((d) => (
                  <tr key={d.department}>
                    <td className="py-2.5 px-4 font-sans font-medium text-slate-900">
                      {d.department}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-700">{d.totalAssigned}</td>
                    <td className="py-2.5 px-3 text-right text-emerald-700">{d.approved}</td>
                    <td className="py-2.5 px-3 text-right text-blue-700">{d.inReview}</td>
                    <td
                      className={`py-2.5 px-4 text-right font-semibold ${
                        d.gapNotices > 0 ? 'text-red-700' : 'text-slate-500'
                      }`}
                    >
                      {d.gapNotices}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="xl:col-span-5 bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center gap-2">
            <FileText className="w-4 h-4 text-slate-700" aria-hidden="true" />
            <h2 className="text-base font-semibold text-slate-900">Active Bid Completion</h2>
          </div>
          <div className="divide-y divide-slate-200">
            {analytics.bidBreakdown.map((bid) => (
              <div key={bid.rfpId} className="p-4 space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-slate-900 truncate">{bid.title}</span>
                  <span className="font-mono tabular-nums text-slate-700 shrink-0">
                    {bid.mandatoryApproved}/{bid.mandatoryTotal} ({bid.completionPct}%)
                  </span>
                </div>
                <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                  <div
                    className={`h-full ${bid.exportReady ? 'bg-emerald-600' : 'bg-blue-600'}`}
                    style={{ width: `${bid.completionPct}%` }}
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] text-slate-500 font-mono">
                  <span>Deadline: {bid.deadline || 'Unspecified'}</span>
                  <span>{bid.exportReady ? 'Export Ready' : 'Gate Locked'}</span>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
};
