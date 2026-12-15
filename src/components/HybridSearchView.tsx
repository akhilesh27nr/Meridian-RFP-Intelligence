import React, { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Check,
  Copy,
  FileText,
  Search,
  Sparkles,
} from 'lucide-react';
import type { HybridSearchHit, HybridSearchResponse, KbDocType } from '../types/domain';
import { useToast } from './ui/Overlays';
import {
  Button,
  EmptyState,
  PageHeader,
  SelectField,
  StatusIndicator,
  type StatusTone,
} from './ui/primitives';

interface HybridSearchViewProps {
  initialQuery?: string;
  onRunSearch: (
    queryText: string,
    filters: {
      department: string;
      docType: KbDocType | 'all';
      includeOutdated: boolean;
      page?: number;
    },
  ) => Promise<HybridSearchResponse>;
  searching: boolean;
  totalActiveChunks: number;
  isCloudMode: boolean;
}

const DEPARTMENTS = [
  'all',
  'Security & Compliance',
  'Engineering',
  'Legal & Privacy',
  'Operations & Delivery',
  'Finance & Commercial',
  'Sales & Solutions',
  'General',
];

const DOC_TYPES: { value: KbDocType | 'all'; label: string }[] = [
  { value: 'all', label: 'All Types' },
  { value: 'policy', label: 'Policy' },
  { value: 'sop', label: 'SOP' },
  { value: 'certification', label: 'Certification' },
  { value: 'technical_doc', label: 'Technical Doc' },
  { value: 'service_spec', label: 'Service Spec' },
  { value: 'approved_answer', label: 'Approved Answer' },
  { value: 'past_proposal', label: 'Past Proposal' },
];

function highlightText(text: string, query: string): React.ReactNode {
  const terms = query
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 3)
    .slice(0, 6);
  if (terms.length === 0) return text;
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const regex = new RegExp(`(${escaped.join('|')})`, 'gi');
  const parts = text.split(regex);
  return parts.map((part, idx) =>
    terms.some((t) => t.toLowerCase() === part.toLowerCase()) ? (
      <mark key={idx} className="meridian-mark">
        {part}
      </mark>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    ),
  );
}

function evidenceTone(strength: HybridSearchResponse['evidenceStrength']): StatusTone {
  switch (strength) {
    case 'strong':
      return 'success';
    case 'partial':
      return 'info';
    case 'outdated':
      return 'warning';
    case 'missing':
    default:
      return 'danger';
  }
}

export const HybridSearchView: React.FC<HybridSearchViewProps> = ({
  initialQuery = '',
  onRunSearch,
  searching,
  totalActiveChunks,
  isCloudMode,
}) => {
  const { notify } = useToast();
  const [query, setQuery] = useState(initialQuery);
  const [department, setDepartment] = useState('all');
  const [docType, setDocType] = useState<KbDocType | 'all'>('all');
  const [includeOutdated, setIncludeOutdated] = useState(false);

  const [result, setResult] = useState<HybridSearchResponse | null>(null);
  const [selectedHitId, setSelectedHitId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialQuery && initialQuery !== query) {
      setQuery(initialQuery);
      void executeSearch(initialQuery);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQuery]);

  const executeSearch = async (overrideQuery?: string) => {
    const q = (overrideQuery ?? query).trim();
    if (!q) return;
    setError(null);
    try {
      const res = await onRunSearch(q, { department, docType, includeOutdated, page: 1 });
      setResult(res);
      setSelectedHitId(res.hits[0]?.chunk.id ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Search request failed.');
    }
  };

  const selectedHit: HybridSearchHit | null = useMemo(() => {
    if (!result || result.hits.length === 0) return null;
    return result.hits.find((h) => h.chunk.id === selectedHitId) ?? result.hits[0];
  }, [result, selectedHitId]);

  const handleCopyCitation = async (hit: HybridSearchHit) => {
    try {
      await navigator.clipboard.writeText(`${hit.citationLabel}\n\n${hit.chunk.content}`);
      setCopiedId(hit.chunk.id);
      notify('Citation copied to clipboard', { description: hit.citationLabel });
      window.setTimeout(() => setCopiedId(null), 1800);
    } catch {
      notify('Unable to access clipboard', { tone: 'error' });
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Hybrid Search"
        meta={[
          `${totalActiveChunks} indexed chunks`,
          isCloudMode ? 'PostgreSQL pgvector + BM25 RRF' : 'Local Preview Lexical Index',
        ]}
      />

      {/* Prominent Research Search Bar */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void executeSearch();
        }}
        className="bg-white border border-slate-200/90 rounded-lg p-3.5 space-y-3"
      >
        <div className="flex flex-col sm:flex-row gap-2">
          <div className="relative flex-1">
            <Search
              className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search security controls, SLA commitments, HIPAA encryption, architecture specs..."
              aria-label="Hybrid search query"
              className="w-full h-9 pl-9 pr-3 text-sm bg-white border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e]"
            />
          </div>
          <Button type="submit" variant="primary" size="md" loading={searching}>
            Search Evidence
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1 border-t border-slate-100">
          <div className="flex flex-wrap items-center gap-2">
            <SelectField
              ariaLabel="Department filter"
              value={department}
              onChange={setDepartment}
              options={DEPARTMENTS.map((d) => ({
                value: d,
                label: d === 'all' ? 'All Departments' : d,
              }))}
            />
            <SelectField
              ariaLabel="Document type filter"
              value={docType}
              onChange={(v) => setDocType(v as KbDocType | 'all')}
              options={DOC_TYPES}
            />
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
            <input
              type="checkbox"
              checked={includeOutdated}
              onChange={(e) => setIncludeOutdated(e.target.checked)}
              className="rounded border-slate-300 accent-[#0f766e]"
            />
            Include expired / outdated sources
          </label>
        </div>
      </form>

      {error && (
        <div
          role="alert"
          className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-md px-3.5 py-2.5"
        >
          {error}
        </div>
      )}

      {/* Results Split Workspace */}
      {!result ? (
        <EmptyState
          icon={<Search className="w-5 h-5" />}
          title="Query your verified knowledge corpus"
          description="Enter a compliance control, technical capability, or RFP clause to retrieve ranked evidence chunks with full source citations."
        />
      ) : result.hits.length === 0 ? (
        <EmptyState
          icon={<BookOpen className="w-5 h-5" />}
          title="No matching evidence found"
          description={
            result.evidenceRationale ||
            'No active knowledge base chunks matched this query. Try broadening your filters or indexing new source documents.'
          }
        />
      ) : (
        <div className="space-y-3">
          {/* Evidence Readiness Summary Bar */}
          <div className="bg-white border border-slate-200/90 rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-3 min-w-0">
              <StatusIndicator
                label={`Evidence: ${result.evidenceStrength}`}
                tone={evidenceTone(result.evidenceStrength)}
              />
              <span className="text-slate-300" aria-hidden="true">·</span>
              <span className="text-slate-600 truncate">{result.evidenceRationale}</span>
            </div>
            <span className="font-mono text-[11px] tabular-nums text-slate-500 shrink-0">
              {result.hits.length} hit{result.hits.length === 1 ? '' : 's'} ·{' '}
              {result.usedSemanticVectors ? 'Vector + BM25' : 'BM25 Lexical'}
            </span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-[1fr_380px] gap-4 items-start">
            {/* Left: Ranked Evidence Results */}
            <div className="bg-white border border-slate-200/90 rounded-lg divide-y divide-slate-100 overflow-hidden">
              {result.hits.map((hit, idx) => {
                const active = selectedHit?.chunk.id === hit.chunk.id;
                return (
                  <button
                    key={hit.chunk.id}
                    type="button"
                    onClick={() => setSelectedHitId(hit.chunk.id)}
                    className={`w-full text-left p-4 transition-colors cursor-pointer ${
                      active ? 'bg-[#f0fdfa]/70' : 'hover:bg-slate-50/90'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[11px] text-slate-400">#{idx + 1}</span>
                          <p className="text-xs font-semibold text-slate-900 truncate">
                            {hit.chunk.kbDocTitle}
                          </p>
                        </div>
                        <p className="text-[11px] text-slate-500 mt-0.5 font-mono truncate">
                          {hit.citationLabel} · {hit.chunk.department}
                        </p>
                      </div>

                      <div className="flex items-center gap-2 shrink-0 text-[11px] font-mono tabular-nums">
                        {hit.isOutdated && (
                          <StatusIndicator label="Outdated" tone="warning" icon="warn" />
                        )}
                        <span className="text-[#0f766e] font-semibold">
                          RRF {hit.rrfScore.toFixed(3)}
                        </span>
                      </div>
                    </div>

                    <p className="text-xs text-slate-700 leading-relaxed mt-2 line-clamp-3">
                      {highlightText(hit.chunk.content, result.query)}
                    </p>
                  </button>
                );
              })}
            </div>

            {/* Right: Sticky Citation Inspector */}
            {selectedHit && (
              <aside className="bg-white border border-slate-200/90 rounded-lg overflow-hidden lg:sticky lg:top-20">
                <div className="px-4 py-3 border-b border-slate-200/80 flex items-center justify-between gap-2 bg-slate-50/70">
                  <div className="flex items-center gap-2 min-w-0">
                    <FileText className="w-4 h-4 text-[#0f766e] shrink-0" />
                    <h2 className="text-xs font-semibold text-slate-900 truncate">
                      Citation Inspector
                    </h2>
                  </div>
                  <Button
                    variant="secondary"
                    size="xs"
                    iconLeft={
                      copiedId === selectedHit.chunk.id ? (
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )
                    }
                    onClick={() => void handleCopyCitation(selectedHit)}
                  >
                    {copiedId === selectedHit.chunk.id ? 'Copied' : 'Copy Citation'}
                  </Button>
                </div>

                <div className="p-4 space-y-4 text-xs">
                  <div>
                    <p className="font-semibold text-slate-900 text-sm">
                      {selectedHit.chunk.kbDocTitle}
                    </p>
                    <p className="font-mono text-[11px] text-[#0f766e] mt-0.5">
                      {selectedHit.citationLabel}
                    </p>
                  </div>

                  {/* Retrieval Score Breakdown */}
                  <div className="grid grid-cols-3 gap-2 bg-slate-50 border border-slate-200/80 rounded-md p-2.5 text-center">
                    <div>
                      <p className="text-[10px] uppercase tracking-wider text-slate-500">RRF</p>
                      <p className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">
                        {selectedHit.rrfScore.toFixed(4)}
                      </p>
                    </div>
                    <div>
                      <p className="text-[10px] uppercase tracking-wider text-slate-500">Lexical</p>
                      <p className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">
                        {selectedHit.lexicalScore.toFixed(3)}
                      </p>
                    </div>
                    <div>
                      <p className="text-[10px] uppercase tracking-wider text-slate-500">Semantic</p>
                      <p className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">
                        {selectedHit.semanticScore.toFixed(3)}
                      </p>
                    </div>
                  </div>

                  {/* Full Grounded Excerpt */}
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      Full Excerpt
                    </p>
                    <div className="bg-slate-50/70 border border-slate-200/80 rounded-md p-3 text-xs text-slate-800 leading-relaxed whitespace-pre-wrap max-h-64 overflow-y-auto">
                      {highlightText(selectedHit.chunk.content, result.query)}
                    </div>
                  </div>

                  {/* Source Provenance Metadata */}
                  <dl className="grid grid-cols-2 gap-x-3 gap-y-2 pt-2 border-t border-slate-100 text-[11px]">
                    <div>
                      <dt className="text-slate-500">Department</dt>
                      <dd className="font-medium text-slate-800">{selectedHit.chunk.department}</dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Version / Page</dt>
                      <dd className="font-mono text-slate-800">
                        v{selectedHit.chunk.versionNumber} · p.{selectedHit.chunk.pageNumber}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Section</dt>
                      <dd className="text-slate-800 truncate">
                        {selectedHit.chunk.sectionHeading || 'General'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Expiry</dt>
                      <dd className="font-mono text-slate-800">
                        {selectedHit.chunk.expiryDate?.slice(0, 10) || '—'}
                      </dd>
                    </div>
                  </dl>
                </div>
              </aside>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
