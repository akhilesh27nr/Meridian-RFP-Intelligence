import React, { useMemo, useState } from 'react';
import {
  AlertOctagon,
  CheckCircle2,
  CheckSquare,
  Download,
  FileSpreadsheet,
  FileText,
  Lock,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import {
  evaluateExportGate,
  getActiveApprovalsForCurrentVersion,
} from '../lib/workflowEngine';
import type {
  DraftStatus,
  ResponseDraft,
  RfpDocument,
  RfpRequirement,
  UserRole,
} from '../types/domain';
import { Dialog, useToast } from './ui/Overlays';
import {
  Button,
  EmptyState,
  PageHeader,
  SegmentedControl,
  SelectField,
  StatusIndicator,
  type StatusTone,
} from './ui/primitives';

interface ApprovalsViewProps {
  rfps: RfpDocument[];
  selectedRfpId: string | null;
  onSelectRfp: (rfpId: string) => void;
  requirementsByRfp: Record<string, RfpRequirement[]>;
  draftsByRfp: Record<string, ResponseDraft[]>;
  activeActor: { uid: string; name: string; role: UserRole };
  isPreviewMode: boolean;
  lastExportSha256: string | null;
  onTransitionDraft: (
    draft: ResponseDraft,
    decision: 'submit_for_review' | 'approved' | 'changes_requested' | 'rejected',
    comment: string,
    overrideActor?: { uid: string; name: string; role: UserRole },
  ) => Promise<string | null>;
  onExportPackage: (rfp: RfpDocument, format: 'xlsx' | 'markdown') => Promise<void>;
  onGoToDrafting: () => void;
  exporting: boolean;
  exportError: string | null;
}

type StatusTab = 'in_review' | 'all' | 'approved' | 'changes_requested' | 'rejected';

function statusMeta(status: DraftStatus): { label: string; tone: StatusTone } {
  switch (status) {
    case 'approved':
      return { label: 'Approved', tone: 'success' };
    case 'in_review':
      return { label: 'In Review', tone: 'info' };
    case 'changes_requested':
      return { label: 'Changes Requested', tone: 'warning' };
    case 'rejected':
      return { label: 'Rejected', tone: 'danger' };
    default:
      return { label: 'Draft', tone: 'neutral' };
  }
}

export const ApprovalsView: React.FC<ApprovalsViewProps> = ({
  rfps,
  selectedRfpId,
  onSelectRfp,
  requirementsByRfp,
  draftsByRfp,
  activeActor,
  isPreviewMode,
  lastExportSha256,
  onTransitionDraft,
  onExportPackage,
  onGoToDrafting,
  exporting,
  exportError,
}) => {
  const { notify } = useToast();
  const activeRfp = useMemo(
    () => rfps.find((r) => r.id === selectedRfpId) ?? rfps[0] ?? null,
    [rfps, selectedRfpId],
  );
  const requirements = activeRfp ? requirementsByRfp[activeRfp.id] ?? [] : [];
  const drafts = activeRfp ? draftsByRfp[activeRfp.id] ?? [] : [];

  const [statusTab, setStatusTab] = useState<StatusTab>('in_review');
  const [decisionTarget, setDecisionTarget] = useState<{
    draft: ResponseDraft;
    decision: 'approved' | 'changes_requested' | 'rejected';
  } | null>(null);
  const [decisionComment, setDecisionComment] = useState('');
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const exportGate = useMemo(
    () => evaluateExportGate(requirements, drafts),
    [requirements, drafts],
  );

  const reqById = useMemo(() => {
    const map = new Map<string, RfpRequirement>();
    for (const r of requirements) map.set(r.id, r);
    return map;
  }, [requirements]);

  const counts = useMemo(
    () => ({
      all: drafts.length,
      in_review: drafts.filter((d) => d.status === 'in_review').length,
      approved: drafts.filter((d) => d.status === 'approved').length,
      changes_requested: drafts.filter((d) => d.status === 'changes_requested').length,
      rejected: drafts.filter((d) => d.status === 'rejected').length,
    }),
    [drafts],
  );

  const filteredDrafts = useMemo(() => {
    if (statusTab === 'all') return drafts;
    return drafts.filter((d) => d.status === statusTab);
  }, [drafts, statusTab]);

  const handleConfirmDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!decisionTarget) return;
    setDecisionError(null);
    setSubmitting(true);
    try {
      const err = await onTransitionDraft(
        decisionTarget.draft,
        decisionTarget.decision,
        decisionComment.trim(),
        isPreviewMode ? activeActor : undefined,
      );
      if (err) {
        setDecisionError(err);
      } else {
        notify('Approval decision recorded', {
          description: `${decisionTarget.draft.requirementCode} · ${decisionTarget.decision.replace('_', ' ')}`,
        });
        setDecisionTarget(null);
        setDecisionComment('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Approvals & Export Gate"
        meta={[
          `${counts.in_review} pending sign-off`,
          `${exportGate.mandatoryApproved} / ${exportGate.mandatoryTotal} mandatory approved`,
        ]}
        actions={
          rfps.length > 0 && activeRfp ? (
            <SelectField
              ariaLabel="Select active RFP"
              value={activeRfp.id}
              onChange={onSelectRfp}
              options={rfps.map((r) => ({ value: r.id, label: r.title }))}
              size="sm"
              className="max-w-xs"
            />
          ) : undefined
        }
      />

      {!activeRfp ? (
        <EmptyState
          icon={<CheckSquare className="w-5 h-5" />}
          title="No active RFP selected"
          description="Ingest an RFP and submit response drafts for review to manage dual sign-offs and verify compliance export readiness."
        />
      ) : (
        <>
          {/* Mechanical Export Gate Summary Panel */}
          <section className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
            <div className="px-5 py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="flex items-start gap-3">
                <div
                  className={`w-9 h-9 rounded-md flex items-center justify-center shrink-0 ${
                    exportGate.canExport
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      : 'bg-amber-50 text-amber-700 border border-amber-200'
                  }`}
                >
                  {exportGate.canExport ? (
                    <ShieldCheck className="w-4 h-4" />
                  ) : (
                    <Lock className="w-4 h-4" />
                  )}
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold text-slate-900">
                      Compliance Export Gate
                    </h2>
                    <StatusIndicator
                      label={exportGate.canExport ? 'Ready to Export' : 'Blocked'}
                      tone={exportGate.canExport ? 'success' : 'warning'}
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1 text-xs text-slate-500 tabular-nums">
                    <span>
                      Mandatory Approved: <strong className="text-slate-800">{exportGate.mandatoryApproved}/{exportGate.mandatoryTotal}</strong>
                    </span>
                    <span>·</span>
                    <span>
                      Unresolved Claims: <strong className="text-slate-800">{exportGate.unresolvedClaimsCount}</strong>
                    </span>
                    <span>·</span>
                    <span>
                      Stale Evidence: <strong className="text-slate-800">{exportGate.staleEvidenceCount}</strong>
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap shrink-0">
                <Button
                  variant="secondary"
                  size="sm"
                  loading={exporting}
                  disabled={!exportGate.canExport}
                  iconLeft={<FileText className="w-3.5 h-3.5" />}
                  onClick={() => void onExportPackage(activeRfp, 'markdown')}
                >
                  Export Markdown
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  loading={exporting}
                  disabled={!exportGate.canExport}
                  iconLeft={<FileSpreadsheet className="w-3.5 h-3.5" />}
                  onClick={() => void onExportPackage(activeRfp, 'xlsx')}
                >
                  Export Compliance Matrix (.xlsx)
                </Button>
              </div>
            </div>

            {exportError && (
              <div
                role="alert"
                className="px-5 py-2.5 bg-red-50 border-t border-red-200 text-xs text-red-800"
              >
                {exportError}
              </div>
            )}

            {lastExportSha256 && (
              <div className="px-5 py-2 bg-emerald-50/70 border-t border-emerald-200/70 text-[11px] font-mono text-emerald-900 flex items-center gap-2">
                <Download className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">Last package SHA-256: {lastExportSha256}</span>
              </div>
            )}

            {exportGate.blockingItems.length > 0 && (
              <div className="border-t border-slate-200/80">
                <div className="px-5 py-2 bg-slate-50/80 flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-700 inline-flex items-center gap-1.5">
                    <AlertOctagon className="w-3.5 h-3.5 text-amber-600" />
                    Export Blockers ({exportGate.blockingItems.length})
                  </span>
                  <button
                    type="button"
                    onClick={onGoToDrafting}
                    className="text-[#0f766e] font-medium hover:underline cursor-pointer"
                  >
                    Resolve in Drafting Studio
                  </button>
                </div>
                <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 text-xs">
                  {exportGate.blockingItems.slice(0, 10).map((item) => (
                    <div
                      key={item.requirementId}
                      className="px-5 py-2 flex flex-wrap items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <span className="font-mono font-semibold text-slate-800 mr-2">
                          {item.requirementCode}
                        </span>
                        <span className="text-slate-700">{item.title}</span>
                      </div>
                      <span className="text-[11px] text-amber-800">{item.reason}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          {/* Governance Approval Queue */}
          <section className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/80 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-slate-900">Sign-Off Queue</h2>
              <SegmentedControl
                ariaLabel="Filter approval queue"
                value={statusTab}
                onChange={setStatusTab}
                options={[
                  { value: 'in_review', label: 'In Review', count: counts.in_review },
                  { value: 'changes_requested', label: 'Changes', count: counts.changes_requested },
                  { value: 'approved', label: 'Approved', count: counts.approved },
                  { value: 'rejected', label: 'Rejected', count: counts.rejected },
                  { value: 'all', label: 'All', count: counts.all },
                ]}
              />
            </div>

            {filteredDrafts.length === 0 ? (
              <div className="p-6">
                <EmptyState
                  compact
                  icon={<CheckCircle2 className="w-5 h-5" />}
                  title={
                    statusTab === 'in_review'
                      ? 'No drafts awaiting sign-off'
                      : 'No drafts in this status'
                  }
                  description="Submit completed drafts from Response Drafts to route them through single or dual-reviewer approval."
                  action={
                    <Button variant="secondary" size="sm" onClick={onGoToDrafting}>
                      Open Response Drafts
                    </Button>
                  }
                />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      <th className="py-2.5 px-4">Requirement</th>
                      <th className="py-2.5 px-3">Department</th>
                      <th className="py-2.5 px-3">Sign-Offs</th>
                      <th className="py-2.5 px-3">Claims</th>
                      <th className="py-2.5 px-3">Status</th>
                      <th className="py-2.5 px-4 text-right">Decision</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredDrafts.map((draft) => {
                      const req = reqById.get(draft.requirementId);
                      const activeSignOffs = getActiveApprovalsForCurrentVersion(draft).length;
                      const requiredSignOffs = draft.requiresDualSignOff ? 2 : 1;
                      const st = statusMeta(draft.status);
                      return (
                        <tr key={draft.id} className="hover:bg-slate-50/70">
                          <td className="py-3 px-4 min-w-[220px]">
                            <p className="font-medium text-slate-900">
                              <span className="font-mono text-[#0f766e] mr-2">
                                {draft.requirementCode}
                              </span>
                              {req?.title ?? 'Requirement Response'}
                            </p>
                            <p className="text-[11px] text-slate-500 line-clamp-1 mt-0.5">
                              v{draft.currentVersion} · {draft.citations.length} citation
                              {draft.citations.length === 1 ? '' : 's'}
                            </p>
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap text-slate-700">
                            {draft.assignedDepartment}
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap font-mono tabular-nums text-slate-800">
                            {activeSignOffs}/{requiredSignOffs}
                            {draft.requiresDualSignOff && (
                              <span className="text-[10px] font-sans text-slate-500 ml-1.5">
                                dual
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap">
                            <StatusIndicator
                              label={
                                draft.claimCheckPassed
                                  ? 'Verified'
                                  : `${draft.unsupportedClaimCount} unverified`
                              }
                              tone={draft.claimCheckPassed ? 'success' : 'warning'}
                            />
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap">
                            <StatusIndicator label={st.label} tone={st.tone} />
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            {draft.status === 'in_review' ? (
                              <div className="inline-flex items-center gap-1">
                                <Button
                                  variant="primary"
                                  size="xs"
                                  onClick={() => {
                                    setDecisionError(null);
                                    setDecisionComment('');
                                    setDecisionTarget({ draft, decision: 'approved' });
                                  }}
                                >
                                  Approve
                                </Button>
                                <Button
                                  variant="secondary"
                                  size="xs"
                                  onClick={() => {
                                    setDecisionError(null);
                                    setDecisionComment('');
                                    setDecisionTarget({ draft, decision: 'changes_requested' });
                                  }}
                                >
                                  Changes
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  className="text-red-700 hover:bg-red-50"
                                  onClick={() => {
                                    setDecisionError(null);
                                    setDecisionComment('');
                                    setDecisionTarget({ draft, decision: 'rejected' });
                                  }}
                                >
                                  <XCircle className="w-3.5 h-3.5" />
                                </Button>
                              </div>
                            ) : (
                              <Button variant="ghost" size="xs" onClick={onGoToDrafting}>
                                Open Draft
                              </Button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {/* Decision Confirmation Modal */}
      <Dialog
        open={Boolean(decisionTarget)}
        onClose={() => setDecisionTarget(null)}
        title={
          decisionTarget
            ? `${
                decisionTarget.decision === 'approved'
                  ? 'Approve Response'
                  : decisionTarget.decision === 'rejected'
                    ? 'Reject Response'
                    : 'Request Changes'
              } · ${decisionTarget.draft.requirementCode}`
            : ''
        }
        maxWidthClass="max-w-md"
      >
        <form onSubmit={(e) => void handleConfirmDecision(e)} className="space-y-3.5">
          {decisionError && (
            <p
              role="alert"
              className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-md p-2.5"
            >
              {decisionError}
            </p>
          )}
          <div>
            <label htmlFor="approval-modal-comment" className="block text-xs font-medium text-slate-700 mb-1">
              Reviewer Comment {decisionTarget?.decision === 'approved' ? '(optional)' : '(recommended)'}
            </label>
            <textarea
              id="approval-modal-comment"
              rows={3}
              value={decisionComment}
              onChange={(e) => setDecisionComment(e.target.value)}
              placeholder="Document sign-off verification or requested editorial updates..."
              className="w-full p-2.5 text-xs border border-slate-300 rounded-md"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
            <Button variant="secondary" onClick={() => setDecisionTarget(null)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={decisionTarget?.decision === 'rejected' ? 'danger' : 'primary'}
              loading={submitting}
            >
              Confirm Decision
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
};
