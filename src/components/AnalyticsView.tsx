import React, { useMemo } from 'react';
import { BarChart3 } from 'lucide-react';
import type {
  BuyerClarificationItem,
  KbDocument,
  OrgAnalyticsSummary,
  ResponseDraft,
  RfpDocument,
  RfpRequirement,
} from '../types/domain';
import { EmptyState, PageHeader, ProgressBar } from './ui/primitives';

interface AnalyticsViewProps {
  rfps: RfpDocument[];
  requirementsByRfp: Record<string, RfpRequirement[]>;
  draftsByRfp: Record<string, ResponseDraft[]>;
  clarificationsByRfp: Record<string, BuyerClarificationItem[]>;
  kbDocuments: KbDocument[];
  orgAnalytics: OrgAnalyticsSummary | null;
}

const CATEGORY_COLORS: Record<string, string> = {
  technical: '#0f766e',
  security: '#1d4ed8',
  compliance: '#047857',
  legal: '#7c3aed',
  pricing: '#b45309',
  operational: '#475569',
  business: '#0284c7',
};

export const AnalyticsView: React.FC<AnalyticsViewProps> = ({
  rfps,
  requirementsByRfp,
  draftsByRfp,
  clarificationsByRfp,
  kbDocuments,
  orgAnalytics,
}) => {
  const allReqs = useMemo(() => Object.values(requirementsByRfp).flat(), [requirementsByRfp]);
  const allDrafts = useMemo(() => Object.values(draftsByRfp).flat(), [draftsByRfp]);
  const allClarifications = useMemo(
    () => Object.values(clarificationsByRfp).flat(),
    [clarificationsByRfp],
  );

  const categoryStats = useMemo(() => {
    const counts = new Map<string, number>();
    for (const req of allReqs) {
      counts.set(req.category, (counts.get(req.category) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  }, [allReqs]);

  const funnelStats = useMemo(() => {
    const total = allReqs.length;
    const verified = allReqs.filter((r) => r.verificationStatus === 'verified').length;
    const drafted = allDrafts.length;
    const inReview = allDrafts.filter((d) => d.status === 'in_review').length;
    const approved = allDrafts.filter((d) => d.status === 'approved').length;
    return [
      { label: 'Extracted Requirements', value: total, color: '#64748b' },
      { label: 'Human Verified', value: verified, color: '#0284c7' },
      { label: 'Drafts Generated', value: drafted, color: '#0f766e' },
      { label: 'In Governance Review', value: inReview, color: '#b45309' },
      { label: 'Approved for Export', value: approved, color: '#15803d' },
    ];
  }, [allReqs, allDrafts]);

  const deptStats = useMemo(() => {
    const map = new Map<
      string,
      { total: number; verified: number; approved: number; mandatory: number }
    >();
    const draftMap = new Map<string, ResponseDraft>();
    for (const d of allDrafts) draftMap.set(d.requirementId, d);

    for (const r of allReqs) {
      const dept = r.assignedDepartment || 'Unassigned';
      const entry = map.get(dept) ?? { total: 0, verified: 0, approved: 0, mandatory: 0 };
      entry.total += 1;
      if (r.isMandatory) entry.mandatory += 1;
      if (r.verificationStatus === 'verified') entry.verified += 1;
      if (draftMap.get(r.id)?.status === 'approved') entry.approved += 1;
      map.set(dept, entry);
    }
    return Array.from(map.entries()).sort((a, b) => b[1].total - a[1].total);
  }, [allReqs, allDrafts]);

  const evidenceBreakdown = useMemo(() => {
    const counts = { strong: 0, partial: 0, outdated: 0, missing: 0 };
    for (const d of allDrafts) {
      counts[d.evidenceStrength] = (counts[d.evidenceStrength] ?? 0) + 1;
    }
    return counts;
  }, [allDrafts]);

  const mandatoryTotal =
    orgAnalytics?.mandatoryRequirements ?? allReqs.filter((r) => r.isMandatory).length;
  const mandatoryApproved =
    orgAnalytics?.mandatoryApproved ??
    allReqs.filter(
      (r) =>
        r.isMandatory &&
        allDrafts.some((d) => d.requirementId === r.id && d.status === 'approved'),
    ).length;

  const evidenceCoveragePct =
    orgAnalytics?.evidenceCoveragePct ??
    (allDrafts.length > 0
      ? Math.round(
          ((evidenceBreakdown.strong + evidenceBreakdown.partial) / allDrafts.length) * 100,
        )
      : 0);

  const openClarifications =
    orgAnalytics?.openClarifications ??
    allClarifications.filter((c) => c.status !== 'answered').length;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Analytics"
        meta={[
          `${rfps.length} RFPs`,
          `${allReqs.length} requirements`,
          `${kbDocuments.filter((d) => d.status === 'active').length} active KB artifacts`,
        ]}
      />

      {rfps.length === 0 && allReqs.length === 0 ? (
        <EmptyState
          icon={<BarChart3 className="w-5 h-5" />}
          title="No analytics data available yet"
          description="Ingest an RFP and generate cited drafts to view category distribution, evidence coverage, departmental bottlenecks, and bid readiness metrics."
        />
      ) : (
        <>
          {/* Top KPI Strip */}
          <section className="bg-white border border-slate-200/90 rounded-lg grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 divide-x divide-slate-200/80">
            <div className="px-5 py-4">
              <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
                Mandatory Sign-Off
              </p>
              <p className="mt-1.5 text-2xl font-display font-semibold tabular-nums text-slate-900">
                {mandatoryTotal > 0 ? Math.round((mandatoryApproved / mandatoryTotal) * 100) : 0}%
              </p>
              <p className="text-xs text-slate-500 tabular-nums mt-0.5">
                {mandatoryApproved} of {mandatoryTotal} approved
              </p>
            </div>
            <div className="px-5 py-4">
              <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
                Evidence Coverage
              </p>
              <p className="mt-1.5 text-2xl font-display font-semibold tabular-nums text-slate-900">
                {evidenceCoveragePct}%
              </p>
              <p className="text-xs text-slate-500 tabular-nums mt-0.5">
                {evidenceBreakdown.strong} strong · {evidenceBreakdown.missing} gaps
              </p>
            </div>
            <div className="px-5 py-4">
              <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
                Open Clarifications
              </p>
              <p className="mt-1.5 text-2xl font-display font-semibold tabular-nums text-slate-900">
                {openClarifications}
              </p>
              <p className="text-xs text-slate-500 tabular-nums mt-0.5">
                {allClarifications.length} total tracked
              </p>
            </div>
            <div className="px-5 py-4">
              <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
                Active KB Coverage
              </p>
              <p className="mt-1.5 text-2xl font-display font-semibold tabular-nums text-slate-900">
                {orgAnalytics?.activeKbDocs ??
                  kbDocuments.filter((d) => d.status === 'active').length}
              </p>
              <p className="text-xs text-slate-500 tabular-nums mt-0.5">
                {orgAnalytics?.expiringKbDocs ?? 0} expiring · {orgAnalytics?.expiredKbDocs ?? 0}{' '}
                expired
              </p>
            </div>
          </section>

          {/* Charts Row */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Requirement Category Distribution */}
            <section className="bg-white border border-slate-200/90 rounded-lg p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900">
                  Requirement Category Distribution
                </h2>
                <span className="text-xs font-mono tabular-nums text-slate-500">
                  n = {allReqs.length}
                </span>
              </div>

              {categoryStats.length === 0 ? (
                <p className="text-xs text-slate-500 py-6 text-center">No requirements loaded.</p>
              ) : (
                <div className="space-y-3">
                  {categoryStats.map(([category, count]) => {
                    const pct = allReqs.length > 0 ? Math.round((count / allReqs.length) * 100) : 0;
                    const color = CATEGORY_COLORS[category] ?? '#0f766e';
                    return (
                      <div key={category} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="capitalize font-medium text-slate-700">{category}</span>
                          <span className="font-mono text-[11px] tabular-nums text-slate-600">
                            {count} ({pct}%)
                          </span>
                        </div>
                        <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                          <div
                            className="h-full rounded-full transition-all duration-300"
                            style={{ width: `${pct}%`, backgroundColor: color }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Workflow Progression Funnel */}
            <section className="bg-white border border-slate-200/90 rounded-lg p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900">
                  Compliance &amp; Approval Pipeline
                </h2>
                <span className="text-xs font-mono tabular-nums text-slate-500">
                  {allDrafts.length} drafts
                </span>
              </div>

              <div className="space-y-3">
                {funnelStats.map((stage) => {
                  const denom = Math.max(1, allReqs.length);
                  const pct = Math.min(100, Math.round((stage.value / denom) * 100));
                  return (
                    <div key={stage.label} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-slate-700">{stage.label}</span>
                        <span className="font-mono text-[11px] tabular-nums text-slate-600">
                          {stage.value} ({pct}%)
                        </span>
                      </div>
                      <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className="h-full rounded-full transition-all duration-300"
                          style={{ width: `${pct}%`, backgroundColor: stage.color }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          </div>

          {/* Departmental Workload & Bottlenecks Table */}
          <section className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200/80 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">
                Departmental Workload &amp; Readiness
              </h2>
              <span className="text-xs text-slate-500 tabular-nums">
                {deptStats.length} active department{deptStats.length === 1 ? '' : 's'}
              </span>
            </div>

            {deptStats.length === 0 ? (
              <p className="p-6 text-center text-xs text-slate-500">
                Assign requirements to departments to monitor workload distribution.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      <th className="py-2.5 px-5">Department</th>
                      <th className="py-2.5 px-3">Assigned</th>
                      <th className="py-2.5 px-3">Mandatory</th>
                      <th className="py-2.5 px-3 min-w-[160px]">Verification</th>
                      <th className="py-2.5 px-5 min-w-[160px]">Approved Drafts</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {deptStats.map(([dept, stats]) => (
                      <tr key={dept} className="hover:bg-slate-50/60">
                        <td className="py-3 px-5 font-medium text-slate-900">{dept}</td>
                        <td className="py-3 px-3 font-mono tabular-nums text-slate-700">
                          {stats.total}
                        </td>
                        <td className="py-3 px-3 font-mono tabular-nums text-slate-700">
                          {stats.mandatory}
                        </td>
                        <td className="py-3 px-3">
                          <ProgressBar
                            value={stats.verified}
                            max={Math.max(1, stats.total)}
                            tone={stats.verified === stats.total ? 'success' : 'accent'}
                            showLabel
                          />
                        </td>
                        <td className="py-3 px-5">
                          <ProgressBar
                            value={stats.approved}
                            max={Math.max(1, stats.total)}
                            tone={stats.approved === stats.total ? 'success' : 'warning'}
                            showLabel
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
};
