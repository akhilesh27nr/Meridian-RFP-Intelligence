import React, { useMemo } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  Clock,
  Database,
  FileSearch,
  FileText,
  MessageSquare,
  Plus,
  Upload,
} from 'lucide-react';
import type {
  AuditLog,
  BuyerClarificationItem,
  KbChunk,
  KbDocument,
  OrgAnalyticsSummary,
  Organization,
  ResponseDraft,
  RfpDocument,
  RfpRequirement,
} from '../types/domain';
import type { WorkspaceTab } from './ui/CommandPalette';
import {
  Button,
  EmptyState,
  PageHeader,
  ProgressBar,
  StatusIndicator,
} from './ui/primitives';

interface OverviewViewProps {
  organization: Organization;
  rfps: RfpDocument[];
  allRequirements: RfpRequirement[];
  allDrafts: ResponseDraft[];
  allClarifications: BuyerClarificationItem[];
  kbDocuments: KbDocument[];
  kbChunks: KbChunk[];
  auditLogs: AuditLog[];
  orgAnalytics: OrgAnalyticsSummary | null;
  onOpenRfp: (rfpId: string) => void;
  onNavigate: (tab: WorkspaceTab) => void;
  onOpenUploadRfp: () => void;
  onSeedSynthetic: () => Promise<void>;
  seeding: boolean;
}

function formatRelativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diffMs)) return iso;
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export const OverviewView: React.FC<OverviewViewProps> = ({
  organization,
  rfps,
  allRequirements,
  allDrafts,
  allClarifications,
  kbDocuments,
  kbChunks,
  auditLogs,
  orgAnalytics,
  onOpenRfp,
  onNavigate,
  onOpenUploadRfp,
  onSeedSynthetic,
  seeding,
}) => {
  const totalReqs = orgAnalytics?.totalRequirements ?? allRequirements.length;
  const verifiedReqs = allRequirements.filter((r) => r.verificationStatus === 'verified').length;
  const unverifiedMandatory = allRequirements.filter(
    (r) => r.isMandatory && r.verificationStatus !== 'verified',
  ).length;
  const flaggedReqs = allRequirements.filter((r) => r.qualityFlags.length > 0).length;

  const pendingApprovals = allDrafts.filter((d) => d.status === 'in_review').length;
  const changesRequested = allDrafts.filter((d) => d.status === 'changes_requested').length;
  const openClarifications = allClarifications.filter((c) => c.status !== 'answered').length;

  const activeKbDocs = kbDocuments.filter((d) => d.status === 'active').length;
  const indexedChunks = orgAnalytics?.totalIndexedChunks ?? kbChunks.length;

  const expiringSoonKb = useMemo(() => {
    const now = Date.now();
    const thirtyDays = 30 * 24 * 60 * 60 * 1000;
    return kbDocuments.filter((d) => {
      if (d.status !== 'active' || !d.expiryDate) return false;
      const t = new Date(d.expiryDate).getTime();
      return !Number.isNaN(t) && t - now <= thirtyDays;
    }).length;
  }, [kbDocuments]);

  const verificationPct =
    allRequirements.length > 0 ? Math.round((verifiedReqs / allRequirements.length) * 100) : 0;

  const departmentBreakdown = useMemo(() => {
    const map = new Map<string, { total: number; verified: number }>();
    for (const req of allRequirements) {
      const dept = req.assignedDepartment || 'Unassigned';
      const entry = map.get(dept) ?? { total: 0, verified: 0 };
      entry.total += 1;
      if (req.verificationStatus === 'verified') entry.verified += 1;
      map.set(dept, entry);
    }
    return Array.from(map.entries())
      .sort((a, b) => b[1].total - a[1].total)
      .slice(0, 6);
  }, [allRequirements]);

  const priorityActions = [
    {
      id: 'unverified-mandatory',
      label: 'Mandatory requirements awaiting verification',
      count: unverifiedMandatory,
      tone: unverifiedMandatory > 0 ? ('danger' as const) : ('success' as const),
      target: 'rfps' as WorkspaceTab,
      icon: FileSearch,
    },
    {
      id: 'pending-approvals',
      label: 'Drafts pending governance sign-off',
      count: pendingApprovals,
      tone: pendingApprovals > 0 ? ('warning' as const) : ('neutral' as const),
      target: 'approvals' as WorkspaceTab,
      icon: CheckCircle2,
    },
    {
      id: 'changes-requested',
      label: 'Drafts with requested revisions',
      count: changesRequested,
      tone: changesRequested > 0 ? ('warning' as const) : ('neutral' as const),
      target: 'drafting' as WorkspaceTab,
      icon: AlertTriangle,
    },
    {
      id: 'open-clarifications',
      label: 'Open buyer clarification questions',
      count: openClarifications,
      tone: openClarifications > 0 ? ('info' as const) : ('neutral' as const),
      target: 'clarifications' as WorkspaceTab,
      icon: MessageSquare,
    },
    {
      id: 'expiring-kb',
      label: 'Knowledge artifacts expiring within 30d',
      count: expiringSoonKb,
      tone: expiringSoonKb > 0 ? ('warning' as const) : ('neutral' as const),
      target: 'kb' as WorkspaceTab,
      icon: BookOpen,
    },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        title="Overview"
        meta={[
          organization.name,
          `PHI Policy: ${(organization.phiPolicy ?? 'redact').toUpperCase()}`,
          `Model: ${organization.preferredModel}`,
        ]}
        actions={
          <>
            {rfps.length === 0 && (
              <Button
                variant="secondary"
                size="sm"
                loading={seeding}
                iconLeft={<Database className="w-3.5 h-3.5" />}
                onClick={() => void onSeedSynthetic()}
              >
                Sample Policy Check
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              iconLeft={<Plus className="w-3.5 h-3.5" />}
              onClick={onOpenUploadRfp}
            >
              Upload RFP
            </Button>
          </>
        }
      />

      {/* Unified Horizontal KPI Strip */}
      <section
        aria-label="Workspace metrics"
        className="bg-white border border-slate-200/90 rounded-lg grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 divide-x divide-slate-200/80"
      >
        <div className="px-5 py-4">
          <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
            Active RFPs
          </p>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-display font-semibold tabular-nums text-slate-900">
              {rfps.length}
            </span>
            <span className="text-xs text-slate-500 tabular-nums">
              {totalReqs} requirements
            </span>
          </div>
        </div>

        <div className="px-5 py-4">
          <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
            Verification Rate
          </p>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-display font-semibold tabular-nums text-slate-900">
              {verificationPct}%
            </span>
            <span className="text-xs text-slate-500 tabular-nums">
              {verifiedReqs} / {allRequirements.length} verified
            </span>
          </div>
        </div>

        <div className="px-5 py-4">
          <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
            Pending Review
          </p>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-display font-semibold tabular-nums text-slate-900">
              {pendingApprovals}
            </span>
            <span className="text-xs text-slate-500 tabular-nums">
              {flaggedReqs} flagged reqs
            </span>
          </div>
        </div>

        <div className="px-5 py-4">
          <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
            Knowledge Base
          </p>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-display font-semibold tabular-nums text-slate-900">
              {activeKbDocs}
            </span>
            <span className="text-xs text-slate-500 tabular-nums">
              {indexedChunks} indexed chunks
            </span>
          </div>
        </div>
      </section>

      {/* Main 2-Column Operational Workspace */}
      <div className="grid grid-cols-1 xl:grid-cols-[1fr_340px] gap-5 items-start">
        <div className="space-y-5 min-w-0">
          <section className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/80 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-slate-900">Active RFP Pipeline</h2>
                <span className="text-xs font-mono tabular-nums text-slate-400">
                  {rfps.length}
                </span>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('rfps')}
                className="text-xs font-medium text-[#0f766e] hover:text-[#115e59] inline-flex items-center gap-1 cursor-pointer"
              >
                Open Workbench
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {rfps.length === 0 ? (
              <div className="p-5">
                <EmptyState
                  compact
                  icon={<FileText className="w-5 h-5" />}
                  title="No RFPs ingested yet"
                  description="Upload a solicitation PDF, DOCX, XLSX, or pasted text to decompose requirements, run PHI screening, and link knowledge evidence."
                  action={
                    <Button
                      variant="primary"
                      size="sm"
                      iconLeft={<Upload className="w-3.5 h-3.5" />}
                      onClick={onOpenUploadRfp}
                    >
                      Upload First RFP
                    </Button>
                  }
                  secondaryAction={
                    <Button variant="secondary" size="sm" onClick={() => onNavigate('kb')}>
                      Manage Knowledge Base
                    </Button>
                  }
                />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      <th className="py-2.5 px-4">Solicitation</th>
                      <th className="py-2.5 px-3">Deadline</th>
                      <th className="py-2.5 px-3">Verification</th>
                      <th className="py-2.5 px-3">PHI Screening</th>
                      <th className="py-2.5 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {rfps.map((rfp) => {
                      const pct =
                        rfp.requirementCount > 0
                          ? Math.round((rfp.verifiedCount / rfp.requirementCount) * 100)
                          : 0;
                      return (
                        <tr
                          key={rfp.id}
                          className="hover:bg-slate-50/80 transition-colors cursor-pointer"
                          onClick={() => onOpenRfp(rfp.id)}
                        >
                          <td className="py-3 px-4 min-w-[220px]">
                            <p className="font-medium text-slate-900 truncate max-w-xs">
                              {rfp.title}
                            </p>
                            <p className="text-[11px] text-slate-500 truncate mt-0.5">
                              {rfp.issuerName} · {rfp.requirementCount} requirements
                            </p>
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap font-mono text-[11px] tabular-nums text-slate-600">
                            {rfp.submissionDeadline || '—'}
                          </td>
                          <td className="py-3 px-3 min-w-[140px]">
                            <ProgressBar
                              value={rfp.verifiedCount}
                              max={Math.max(1, rfp.requirementCount)}
                              tone={pct === 100 ? 'success' : 'accent'}
                              showLabel
                            />
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap">
                            <StatusIndicator
                              label={
                                rfp.phiFlagCount === 0
                                  ? 'Clean'
                                  : `${rfp.phiFlagCount} PHI flag${rfp.phiFlagCount === 1 ? '' : 's'}`
                              }
                              tone={rfp.phiFlagCount === 0 ? 'success' : 'warning'}
                            />
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenRfp(rfp.id);
                              }}
                            >
                              Open
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {departmentBreakdown.length > 0 && (
            <section className="bg-white border border-slate-200/90 rounded-lg p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900">Departmental Readiness</h2>
                <button
                  type="button"
                  onClick={() => onNavigate('analytics')}
                  className="text-xs font-medium text-[#0f766e] hover:underline cursor-pointer"
                >
                  Full Analytics
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3">
                {departmentBreakdown.map(([dept, stats]) => (
                  <div key={dept} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-slate-700 truncate">{dept}</span>
                      <span className="font-mono text-[11px] tabular-nums text-slate-500">
                        {stats.verified}/{stats.total} verified
                      </span>
                    </div>
                    <ProgressBar
                      value={stats.verified}
                      max={Math.max(1, stats.total)}
                      tone={stats.verified === stats.total ? 'success' : 'accent'}
                    />
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>

        {/* Right Rail: Priority Queue & Recent Activity */}
        <div className="space-y-5">
          <section className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/80">
              <h2 className="text-sm font-semibold text-slate-900">Priority Queue</h2>
            </div>
            <div className="divide-y divide-slate-100">
              {priorityActions.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onNavigate(item.target)}
                    className="w-full px-4 py-2.5 flex items-center justify-between gap-3 text-left hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <Icon className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <span className="text-xs text-slate-700 truncate">{item.label}</span>
                    </span>
                    <span
                      className={`text-xs font-mono font-semibold tabular-nums shrink-0 ${
                        item.count === 0
                          ? 'text-slate-400'
                          : item.tone === 'danger'
                            ? 'text-red-700'
                            : item.tone === 'warning'
                              ? 'text-amber-700'
                              : item.tone === 'info'
                                ? 'text-blue-700'
                                : 'text-emerald-700'
                      }`}
                    >
                      {item.count}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          <section className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/80 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">Recent Activity</h2>
              <button
                type="button"
                onClick={() => onNavigate('audit')}
                className="text-xs font-medium text-[#0f766e] hover:underline cursor-pointer"
              >
                Audit Log
              </button>
            </div>
            {auditLogs.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-slate-500">
                <Clock className="w-4 h-4 text-slate-400 mx-auto mb-1.5" />
                No recorded events in this workspace yet.
              </div>
            ) : (
              <ul className="divide-y divide-slate-100">
                {auditLogs.slice(0, 6).map((log) => (
                  <li key={log.id} className="px-4 py-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-800 truncate">
                        {log.actorEmail || 'System'}
                      </span>
                      <span className="text-[11px] font-mono tabular-nums text-slate-400 shrink-0">
                        {formatRelativeTime(log.createdAt)}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 mt-0.5 line-clamp-1">{log.summary}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};
