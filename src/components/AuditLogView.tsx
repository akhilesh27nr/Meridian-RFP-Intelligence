import React, { useMemo, useState } from 'react';
import { History, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { AuditLog } from '../types/domain';
import { Drawer } from './ui/Overlays';
import {
  Button,
  EmptyState,
  PageHeader,
  PaginationBar,
  SearchInput,
  SelectField,
  StatusIndicator,
} from './ui/primitives';

export interface AuditChainVerification {
  valid: boolean;
  totalEntries: number;
  brokenAtId?: string;
  reason?: string;
}

interface AuditLogViewProps {
  auditLogs: AuditLog[];
  auditChain?: AuditChainVerification | null;
}

const PAGE_SIZE = 15;

export const AuditLogView: React.FC<AuditLogViewProps> = ({ auditLogs, auditChain }) => {
  const [search, setSearch] = useState('');
  const [actionFilter, setActionFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [selectedLog, setSelectedLog] = useState<AuditLog | null>(null);

  const uniqueActions = useMemo(() => {
    const set = new Set<string>();
    for (const log of auditLogs) set.add(log.action);
    return Array.from(set).sort();
  }, [auditLogs]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return auditLogs.filter((log) => {
      if (actionFilter !== 'all' && log.action !== actionFilter) return false;
      if (
        q &&
        !log.summary.toLowerCase().includes(q) &&
        !log.actorEmail.toLowerCase().includes(q) &&
        !log.action.toLowerCase().includes(q) &&
        !log.resourceType.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [auditLogs, search, actionFilter]);

  const paginated = useMemo(() => {
    const start = (page - 1) * PAGE_SIZE;
    return filtered.slice(start, start + PAGE_SIZE);
  }, [filtered, page]);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Audit Log"
        meta={[
          `${auditLogs.length} recorded events`,
          auditChain
            ? auditChain.valid
              ? `Hash chain verified (${auditChain.totalEntries})`
              : 'Hash chain verification failed'
            : 'Append-only ledger',
        ]}
      />

      {/* Hash-Chain Integrity Banner */}
      {auditChain && (
        <div
          className={`rounded-lg border px-4 py-2.5 flex items-center justify-between gap-3 text-xs ${
            auditChain.valid
              ? 'bg-emerald-50/70 border-emerald-200/80 text-emerald-950'
              : 'bg-red-50 border-red-200 text-red-950'
          }`}
        >
          <div className="flex items-center gap-2">
            {auditChain.valid ? (
              <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <ShieldAlert className="w-4 h-4 text-red-600 shrink-0" />
            )}
            <span>
              {auditChain.valid
                ? `SHA-256 tamper-evident hash chain intact across ${auditChain.totalEntries} entries.`
                : `Integrity warning at ${auditChain.brokenAtId ?? 'unknown entry'}: ${auditChain.reason ?? 'Hash mismatch detected.'}`}
            </span>
          </div>
          <StatusIndicator
            label={auditChain.valid ? 'Verified' : 'Compromised'}
            tone={auditChain.valid ? 'success' : 'danger'}
          />
        </div>
      )}

      {/* Filter Bar */}
      <div className="bg-white border border-slate-200/90 rounded-lg p-3 flex flex-wrap items-center justify-between gap-2.5">
        <SearchInput
          value={search}
          onChange={(val) => {
            setSearch(val);
            setPage(1);
          }}
          placeholder="Search actor email, action, resource, or summary..."
          ariaLabel="Search audit logs"
          className="flex-1 min-w-[220px] max-w-md"
        />
        <SelectField
          ariaLabel="Filter by event action"
          value={actionFilter}
          onChange={(val) => {
            setActionFilter(val);
            setPage(1);
          }}
          options={[
            { value: 'all', label: 'All Actions' },
            ...uniqueActions.map((a) => ({ value: a, label: a })),
          ]}
        />
      </div>

      {/* Audit Table */}
      {filtered.length === 0 ? (
        <EmptyState
          icon={<History className="w-5 h-5" />}
          title={auditLogs.length === 0 ? 'No audit events recorded' : 'No matching audit entries'}
          description={
            auditLogs.length === 0
              ? 'Ingesting RFPs, updating requirements, approving drafts, and changing workspace policies automatically record immutable audit events.'
              : 'Reset active search or action filters to view recorded entries.'
          }
          action={
            auditLogs.length > 0 ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSearch('');
                  setActionFilter('all');
                }}
              >
                Reset Filters
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="py-2.5 px-4 whitespace-nowrap">Timestamp</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Actor</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Action</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Resource</th>
                  <th className="py-2.5 px-4">Summary</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {paginated.map((log) => (
                  <tr
                    key={log.id}
                    onClick={() => setSelectedLog(log)}
                    className="hover:bg-slate-50/80 transition-colors cursor-pointer"
                  >
                    <td className="py-2.5 px-4 font-mono text-[11px] tabular-nums text-slate-500 whitespace-nowrap">
                      {log.createdAt.slice(0, 19).replace('T', ' ')}
                    </td>
                    <td className="py-2.5 px-3 text-slate-700 whitespace-nowrap truncate max-w-[180px]">
                      {log.actorEmail || log.actorUid}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-[11px] font-medium text-[#0f766e] whitespace-nowrap">
                      {log.action}
                    </td>
                    <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap font-mono text-[11px]">
                      {log.resourceType}
                    </td>
                    <td className="py-2.5 px-4 text-slate-700 max-w-md truncate">{log.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={page}
            pageSize={PAGE_SIZE}
            totalItems={filtered.length}
            onPageChange={setPage}
            itemLabel="events"
          />
        </div>
      )}

      {/* Event Detail Drawer */}
      <Drawer
        open={Boolean(selectedLog)}
        onClose={() => setSelectedLog(null)}
        title={selectedLog?.action ?? 'Audit Event'}
        subtitle={selectedLog ? selectedLog.createdAt : undefined}
      >
        {selectedLog && (
          <div className="space-y-4 text-xs">
            <div className="bg-slate-50 border border-slate-200/80 rounded-md p-3.5 space-y-1">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Summary
              </p>
              <p className="text-slate-800 leading-relaxed">{selectedLog.summary}</p>
            </div>

            <dl className="grid grid-cols-1 gap-3 border border-slate-200/80 rounded-md p-3.5">
              <div>
                <dt className="text-[11px] text-slate-500">Actor Email</dt>
                <dd className="font-mono text-slate-800 mt-0.5">{selectedLog.actorEmail || '—'}</dd>
              </div>
              <div>
                <dt className="text-[11px] text-slate-500">Actor UID</dt>
                <dd className="font-mono text-slate-700 mt-0.5">{selectedLog.actorUid}</dd>
              </div>
              <div>
                <dt className="text-[11px] text-slate-500">Resource</dt>
                <dd className="font-mono text-slate-800 mt-0.5">
                  {selectedLog.resourceType} / {selectedLog.resourceId}
                </dd>
              </div>
              {selectedLog.entryHash && (
                <div>
                  <dt className="text-[11px] text-slate-500">Entry SHA-256 Hash</dt>
                  <dd className="font-mono text-[11px] text-slate-600 break-all mt-0.5">
                    {selectedLog.entryHash}
                  </dd>
                </div>
              )}
              {selectedLog.prevHash && (
                <div>
                  <dt className="text-[11px] text-slate-500">Previous Entry Hash</dt>
                  <dd className="font-mono text-[11px] text-slate-500 break-all mt-0.5">
                    {selectedLog.prevHash}
                  </dd>
                </div>
              )}
            </dl>
          </div>
        )}
      </Drawer>
    </div>
  );
};
