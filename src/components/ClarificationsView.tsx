import React, { useMemo, useState } from 'react';
import { MessageSquare, Save } from 'lucide-react';
import type { BuyerClarificationItem, RfpDocument } from '../types/domain';
import { useToast } from './ui/Overlays';
import {
  Button,
  EmptyState,
  PageHeader,
  SearchInput,
  SegmentedControl,
  SelectField,
  StatusIndicator,
} from './ui/primitives';

interface ClarificationsViewProps {
  rfps: RfpDocument[];
  selectedRfpId: string | null;
  onSelectRfp: (rfpId: string) => void;
  clarificationsByRfp: Record<string, BuyerClarificationItem[]>;
  onUpdateClarification: (rfpId: string, updatedItem: BuyerClarificationItem) => void;
}

type FilterStatus = 'all' | 'open' | 'submitted' | 'answered';

export const ClarificationsView: React.FC<ClarificationsViewProps> = ({
  rfps,
  selectedRfpId,
  onSelectRfp,
  clarificationsByRfp,
  onUpdateClarification,
}) => {
  const { notify } = useToast();
  const activeRfp = useMemo(
    () => rfps.find((r) => r.id === selectedRfpId) ?? rfps[0] ?? null,
    [rfps, selectedRfpId],
  );
  const items = activeRfp ? clarificationsByRfp[activeRfp.id] ?? [] : [];

  const [statusFilter, setStatusFilter] = useState<FilterStatus>('all');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draftAnswer, setDraftAnswer] = useState('');
  const [draftStatus, setDraftStatus] = useState<BuyerClarificationItem['status']>('open');

  const counts = useMemo(
    () => ({
      all: items.length,
      open: items.filter((i) => i.status === 'open').length,
      submitted: items.filter((i) => i.status === 'submitted').length,
      answered: items.filter((i) => i.status === 'answered').length,
    }),
    [items],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (
        q &&
        !item.requirementCode.toLowerCase().includes(q) &&
        !item.question.toLowerCase().includes(q) &&
        !item.buyerAnswer.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [items, statusFilter, search]);

  const selectedItem = useMemo(() => {
    const match = filtered.find((i) => i.id === selectedId) ?? filtered[0] ?? null;
    return match;
  }, [filtered, selectedId]);

  const handleSelectItem = (item: BuyerClarificationItem) => {
    setSelectedId(item.id);
    setDraftAnswer(item.buyerAnswer);
    setDraftStatus(item.status);
  };

  // Keep editor synced when active selection changes
  React.useEffect(() => {
    if (selectedItem) {
      setDraftAnswer(selectedItem.buyerAnswer);
      setDraftStatus(selectedItem.status);
    }
  }, [selectedItem?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRfp || !selectedItem) return;
    onUpdateClarification(activeRfp.id, {
      ...selectedItem,
      status: draftStatus,
      buyerAnswer: draftAnswer,
      updatedAt: new Date().toISOString(),
    });
    notify('Clarification updated', { description: selectedItem.requirementCode });
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Clarifications"
        meta={[
          `${counts.open} open`,
          `${counts.submitted} submitted`,
          `${counts.answered} answered`,
        ]}
        actions={
          rfps.length > 0 && activeRfp ? (
            <SelectField
              ariaLabel="Select RFP for clarifications"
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
          icon={<MessageSquare className="w-5 h-5" />}
          title="No active RFP selected"
          description="Ingest an RFP and flag ambiguous or conflicting requirements to track issuer clarification questions and official responses."
        />
      ) : items.length === 0 ? (
        <EmptyState
          icon={<MessageSquare className="w-5 h-5" />}
          title="No clarification items for this RFP"
          description="Ambiguous, conflicting, or clarification-tagged requirements in the RFP Workbench automatically populate this buyer Q&A register."
        />
      ) : (
        <>
          <div className="bg-white border border-slate-200/90 rounded-lg p-3 flex flex-wrap items-center justify-between gap-2.5">
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder="Search requirement code, question, or issuer answer..."
              ariaLabel="Search clarifications"
              className="flex-1 min-w-[220px] max-w-md"
            />
            <SegmentedControl
              ariaLabel="Filter clarification status"
              value={statusFilter}
              onChange={setStatusFilter}
              options={[
                { value: 'all', label: 'All', count: counts.all },
                { value: 'open', label: 'Open', count: counts.open },
                { value: 'submitted', label: 'Submitted', count: counts.submitted },
                { value: 'answered', label: 'Answered', count: counts.answered },
              ]}
            />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-[360px_1fr] gap-4 items-start">
            {/* Left List */}
            <div className="bg-white border border-slate-200/90 rounded-lg divide-y divide-slate-100 overflow-hidden">
              {filtered.length === 0 ? (
                <p className="p-6 text-center text-xs text-slate-500">
                  No clarification items match this filter.
                </p>
              ) : (
                filtered.map((item) => {
                  const active = selectedItem?.id === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleSelectItem(item)}
                      className={`w-full text-left px-4 py-3 transition-colors cursor-pointer ${
                        active ? 'bg-[#f0fdfa]/80' : 'hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[11px] font-semibold text-[#0f766e]">
                          {item.requirementCode}
                        </span>
                        <StatusIndicator
                          label={item.status}
                          tone={
                            item.status === 'answered'
                              ? 'success'
                              : item.status === 'submitted'
                                ? 'info'
                                : 'warning'
                          }
                        />
                      </div>
                      <p className="text-xs font-medium text-slate-900 line-clamp-2 mt-1">
                        {item.question}
                      </p>
                      <p className="text-[11px] font-mono text-slate-400 mt-1 truncate">
                        {item.sourceCitation}
                      </p>
                    </button>
                  );
                })
              )}
            </div>

            {/* Right Detail & Buyer Answer Editor */}
            {selectedItem && (
              <form
                onSubmit={handleSave}
                className="bg-white border border-slate-200/90 rounded-lg p-5 space-y-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-100">
                  <div>
                    <span className="font-mono text-xs font-semibold text-[#0f766e]">
                      {selectedItem.requirementCode}
                    </span>
                    <h2 className="text-sm font-semibold text-slate-900 mt-0.5">
                      {selectedItem.question}
                    </h2>
                    <p className="text-[11px] font-mono text-slate-500 mt-1">
                      Citation: {selectedItem.sourceCitation}
                    </p>
                  </div>
                  <SelectField
                    ariaLabel="Clarification status"
                    value={draftStatus}
                    onChange={(v) => setDraftStatus(v as BuyerClarificationItem['status'])}
                    options={[
                      { value: 'open', label: 'Status: Open' },
                      { value: 'submitted', label: 'Status: Submitted to Issuer' },
                      { value: 'answered', label: 'Status: Answered' },
                    ]}
                  />
                </div>

                {selectedItem.rationale && (
                  <div className="bg-slate-50 border border-slate-200/80 rounded-md p-3">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      Internal Rationale
                    </p>
                    <p className="text-xs text-slate-700 mt-1 leading-relaxed">
                      {selectedItem.rationale}
                    </p>
                  </div>
                )}

                <div>
                  <label
                    htmlFor="clarification-buyer-answer"
                    className="block text-xs font-medium text-slate-700 mb-1.5"
                  >
                    Official Issuer / Buyer Response
                  </label>
                  <textarea
                    id="clarification-buyer-answer"
                    rows={6}
                    value={draftAnswer}
                    onChange={(e) => setDraftAnswer(e.target.value)}
                    placeholder="Record official addendum text or issuer Q&A response..."
                    className="w-full p-3 text-xs leading-relaxed border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e]"
                  />
                </div>

                <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                  <span className="text-[11px] text-slate-500 font-mono">
                    Logged {selectedItem.createdAt.slice(0, 10)}
                  </span>
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    iconLeft={<Save className="w-3.5 h-3.5" />}
                  >
                    Save Clarification
                  </Button>
                </div>
              </form>
            )}
          </div>
        </>
      )}
    </div>
  );
};
