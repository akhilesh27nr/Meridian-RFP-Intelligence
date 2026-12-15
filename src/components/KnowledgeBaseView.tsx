import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  BookOpen,
  FileCode,
  FileSpreadsheet,
  FileText,
  History,
  Plus,
  Shield,
  Upload,
} from 'lucide-react';
import type {
  KbChunk,
  KbDocStatus,
  KbDocType,
  KbDocument,
  KbExpiryAlert,
  KbVersion,
} from '../types/domain';
import { ConfirmDialog, Dialog, Drawer, useToast } from './ui/Overlays';
import {
  Button,
  EmptyState,
  PageHeader,
  PaginationBar,
  SearchInput,
  SegmentedControl,
  SelectField,
  StatusIndicator,
} from './ui/primitives';

interface KnowledgeBaseViewProps {
  documents: KbDocument[];
  chunks: KbChunk[];
  versionsByDoc: Record<string, KbVersion[]>;
  expiryAlerts: KbExpiryAlert[];
  onLoadVersions: (docId: string) => Promise<void>;
  onUploadKbDocument: (payload: {
    existingDoc?: KbDocument;
    title: string;
    docType: KbDocType;
    department: string;
    tags: string[];
    effectiveDate: string;
    expiryDate: string;
    changeSummary: string;
    file?: File;
    fileName?: string;
    textContent?: string;
  }) => Promise<{ reusedCount: number; newCount: number; totalChunks: number; indexingStatus?: string }>;
  onUpdateKbStatus: (docId: string, status: KbDocStatus) => Promise<void>;
  uploadingKb: boolean;
  kbError: string | null;
  onClearKbError: () => void;
}

const DEPARTMENTS = [
  'Security & Compliance',
  'Engineering',
  'Legal & Privacy',
  'Operations & Delivery',
  'Finance & Commercial',
  'Sales & Solutions',
  'General',
];

const DOC_TYPES: { value: KbDocType; label: string }[] = [
  { value: 'policy', label: 'Policy' },
  { value: 'sop', label: 'SOP' },
  { value: 'certification', label: 'Certification / Audit' },
  { value: 'technical_doc', label: 'Technical Doc' },
  { value: 'service_spec', label: 'Service Spec' },
  { value: 'approved_answer', label: 'Approved Answer' },
  { value: 'past_proposal', label: 'Past Proposal' },
];

const PAGE_SIZE = 12;

function getDocTypeIcon(docType: KbDocType) {
  switch (docType) {
    case 'certification':
    case 'policy':
      return <Shield className="w-4 h-4 text-[#0f766e]" />;
    case 'technical_doc':
      return <FileCode className="w-4 h-4 text-blue-600" />;
    case 'service_spec':
      return <FileSpreadsheet className="w-4 h-4 text-emerald-600" />;
    default:
      return <FileText className="w-4 h-4 text-slate-500" />;
  }
}

export const KnowledgeBaseView: React.FC<KnowledgeBaseViewProps> = ({
  documents,
  chunks,
  versionsByDoc,
  expiryAlerts,
  onLoadVersions,
  onUploadKbDocument,
  onUpdateKbStatus,
  uploadingKb,
  kbError,
  onClearKbError,
}) => {
  const { notify } = useToast();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'active' | 'all' | 'archived'>('active');
  const [deptFilter, setDeptFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');
  const [page, setPage] = useState(1);

  const [selectedDoc, setSelectedDoc] = useState<KbDocument | null>(null);
  const [retireTarget, setRetireTarget] = useState<KbDocument | null>(null);
  const [retiring, setRetiring] = useState(false);

  // Upload / New Version modal state
  const [uploadOpen, setUploadOpen] = useState(false);
  const [versionTargetDoc, setVersionTargetDoc] = useState<KbDocument | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [pastedContent, setPastedContent] = useState('');
  const [title, setTitle] = useState('');
  const [department, setDepartment] = useState(DEPARTMENTS[0]);
  const [docType, setDocType] = useState<KbDocType>('policy');
  const [tagsInput, setTagsInput] = useState('');
  const [effectiveDate, setEffectiveDate] = useState(new Date().toISOString().slice(0, 10));
  const [expiryDate, setExpiryDate] = useState(
    new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
  );
  const [changeSummary, setChangeSummary] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const activeCount = documents.filter((d) => d.status === 'active').length;
  const archivedCount = documents.filter((d) => d.status !== 'active').length;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return documents.filter((doc) => {
      if (statusFilter === 'active' && doc.status !== 'active') return false;
      if (statusFilter === 'archived' && doc.status === 'active') return false;
      if (deptFilter !== 'all' && doc.department !== deptFilter) return false;
      if (typeFilter !== 'all' && doc.docType !== typeFilter) return false;
      if (
        q &&
        !doc.title.toLowerCase().includes(q) &&
        !doc.department.toLowerCase().includes(q) &&
        !doc.docType.toLowerCase().includes(q) &&
        !(doc.sourceFileName ?? '').toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [documents, search, statusFilter, deptFilter, typeFilter]);

  const paginated = useMemo(() => {
    const start = (page - 1) * PAGE_SIZE;
    return filtered.slice(start, start + PAGE_SIZE);
  }, [filtered, page]);

  const selectedDocChunks = useMemo(() => {
    if (!selectedDoc) return [];
    return chunks.filter((c) => c.kbDocId === selectedDoc.id && c.isActive).slice(0, 10);
  }, [chunks, selectedDoc]);

  const openInspector = (doc: KbDocument) => {
    setSelectedDoc(doc);
    void onLoadVersions(doc.id);
  };

  const openUploadModal = (existing?: KbDocument) => {
    onClearKbError();
    setFormError(null);
    setFile(null);
    setPastedContent('');
    setChangeSummary('');
    if (existing) {
      setVersionTargetDoc(existing);
      setTitle(existing.title);
      setDepartment(existing.department);
      setDocType(existing.docType);
      setTagsInput((existing.tags ?? []).join(', '));
      setEffectiveDate(new Date().toISOString().slice(0, 10));
      setExpiryDate(existing.expiryDate?.slice(0, 10) || '');
    } else {
      setVersionTargetDoc(null);
      setTitle('');
      setDepartment(DEPARTMENTS[0]);
      setDocType('policy');
      setTagsInput('');
      setEffectiveDate(new Date().toISOString().slice(0, 10));
      setExpiryDate(new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10));
    }
    setUploadOpen(true);
  };

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    onClearKbError();
    if (!title.trim()) {
      setFormError('Document title is required.');
      return;
    }
    if (!file && !pastedContent.trim()) {
      setFormError('Attach a file or paste policy content to index.');
      return;
    }
    const tags = tagsInput
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const res = await onUploadKbDocument({
      existingDoc: versionTargetDoc ?? undefined,
      title: title.trim(),
      docType,
      department,
      tags,
      effectiveDate,
      expiryDate,
      changeSummary: changeSummary.trim() || (versionTargetDoc ? 'Updated revision' : 'Initial upload'),
      file: file ?? undefined,
      fileName: file?.name || `${title.trim().toLowerCase().replace(/\s+/g, '_')}.txt`,
      textContent: pastedContent.trim() || undefined,
    });
    setUploadOpen(false);
    notify(versionTargetDoc ? 'New version indexed' : 'Document added to Knowledge Base', {
      description: `${title.trim()} (${res.totalChunks} chunks)`,
    });
  };

  const handleConfirmRetire = async () => {
    if (!retireTarget) return;
    setRetiring(true);
    try {
      await onUpdateKbStatus(retireTarget.id, 'retired');
      notify('Document retired', { description: retireTarget.title });
      if (selectedDoc?.id === retireTarget.id) {
        setSelectedDoc(null);
      }
      setRetireTarget(null);
    } finally {
      setRetiring(false);
    }
  };

  const expiryMap = useMemo(() => {
    const map = new Map<string, KbExpiryAlert>();
    for (const alert of expiryAlerts) {
      map.set(alert.kbDocId, alert);
    }
    return map;
  }, [expiryAlerts]);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Knowledge Base"
        meta={[
          `${activeCount} active documents`,
          `${chunks.length} indexed chunks`,
          `${expiryAlerts.length} freshness alerts`,
        ]}
        actions={
          <Button
            variant="primary"
            size="sm"
            iconLeft={<Plus className="w-3.5 h-3.5" />}
            onClick={() => openUploadModal()}
          >
            Upload Document
          </Button>
        }
      />

      {expiryAlerts.length > 0 && (
        <div className="bg-amber-50 border border-amber-200/90 rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-950">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span className="truncate">
              <strong>{expiryAlerts.length}</strong> artifact{expiryAlerts.length === 1 ? '' : 's'}{' '}
              requiring review:{' '}
              {expiryAlerts
                .slice(0, 3)
                .map((a) => `${a.title} (${a.daysRemaining <= 0 ? 'expired' : `${a.daysRemaining}d`})`)
                .join(' · ')}
            </span>
          </div>
        </div>
      )}

      {kbError && (
        <div
          role="alert"
          className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-md px-3.5 py-2.5 flex items-center justify-between gap-3"
        >
          <span>{kbError}</span>
          <button
            type="button"
            onClick={onClearKbError}
            className="text-red-700 font-medium hover:underline cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Search & Filter Toolbar */}
      <div className="bg-white border border-slate-200/90 rounded-lg p-3 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
          <SearchInput
            value={search}
            onChange={(val) => {
              setSearch(val);
              setPage(1);
            }}
            placeholder="Search policies, certifications, approved responses..."
            ariaLabel="Search knowledge base documents"
            className="flex-1 min-w-[220px] max-w-md"
          />
          <SelectField
            ariaLabel="Filter by department"
            value={deptFilter}
            onChange={(val) => {
              setDeptFilter(val);
              setPage(1);
            }}
            options={[
              { value: 'all', label: 'All Departments' },
              ...DEPARTMENTS.map((d) => ({ value: d, label: d })),
            ]}
          />
          <SelectField
            ariaLabel="Filter by document type"
            value={typeFilter}
            onChange={(val) => {
              setTypeFilter(val);
              setPage(1);
            }}
            options={[{ value: 'all', label: 'All Types' }, ...DOC_TYPES]}
          />
        </div>

        <SegmentedControl
          ariaLabel="Filter by document status"
          value={statusFilter}
          onChange={(val) => {
            setStatusFilter(val);
            setPage(1);
          }}
          options={[
            { value: 'active', label: 'Active', count: activeCount },
            { value: 'archived', label: 'Archived', count: archivedCount },
            { value: 'all', label: 'All', count: documents.length },
          ]}
        />
      </div>

      {/* Document Repository Table */}
      {filtered.length === 0 ? (
        <EmptyState
          icon={<BookOpen className="w-5 h-5" />}
          title={documents.length === 0 ? 'Knowledge base is empty' : 'No matching documents'}
          description={
            documents.length === 0
              ? 'Upload SOC 2 reports, security policies, architecture specs, and previously approved RFP answers to ground response drafting.'
              : 'Adjust your search query or department filters to view indexed artifacts.'
          }
          action={
            documents.length === 0 ? (
              <Button
                variant="primary"
                size="sm"
                iconLeft={<Upload className="w-3.5 h-3.5" />}
                onClick={() => openUploadModal()}
              >
                Upload First Document
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSearch('');
                  setDeptFilter('all');
                  setTypeFilter('all');
                  setStatusFilter('all');
                }}
              >
                Reset Filters
              </Button>
            )
          }
        />
      ) : (
        <div className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="py-2.5 px-4">Document</th>
                  <th className="py-2.5 px-3">Department</th>
                  <th className="py-2.5 px-3">Type</th>
                  <th className="py-2.5 px-3">Version</th>
                  <th className="py-2.5 px-3">Chunks</th>
                  <th className="py-2.5 px-3">Validity</th>
                  <th className="py-2.5 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {paginated.map((doc) => {
                  const alert = expiryMap.get(doc.id);
                  return (
                    <tr
                      key={doc.id}
                      onClick={() => openInspector(doc)}
                      className="hover:bg-slate-50/80 transition-colors cursor-pointer"
                    >
                      <td className="py-3 px-4 min-w-[240px]">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className="w-8 h-8 rounded-md bg-slate-100/90 border border-slate-200/80 flex items-center justify-center shrink-0">
                            {getDocTypeIcon(doc.docType)}
                          </div>
                          <div className="min-w-0">
                            <p className="font-medium text-slate-900 truncate max-w-xs">
                              {doc.title}
                            </p>
                            <p className="text-[11px] text-slate-500 font-mono truncate mt-0.5">
                              {doc.sourceFileName || `sha:${doc.sha256Hash?.slice(0, 10) || 'indexed'}`}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="py-3 px-3 text-slate-700 whitespace-nowrap">
                        {doc.department}
                      </td>
                      <td className="py-3 px-3 text-slate-600 capitalize whitespace-nowrap">
                        {doc.docType.replace('_', ' ')}
                      </td>
                      <td className="py-3 px-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                        v{doc.currentVersion}
                      </td>
                      <td className="py-3 px-3 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                        {doc.chunkCount}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        {doc.status !== 'active' ? (
                          <StatusIndicator label={doc.status} tone="neutral" />
                        ) : alert ? (
                          <StatusIndicator
                            label={
                              alert.daysRemaining <= 0
                                ? 'Expired'
                                : `Expires in ${alert.daysRemaining}d`
                            }
                            tone={alert.daysRemaining <= 0 ? 'danger' : 'warning'}
                            icon="warn"
                          />
                        ) : (
                          <StatusIndicator
                            label={doc.expiryDate ? `Valid to ${doc.expiryDate.slice(0, 10)}` : 'Active'}
                            tone="success"
                          />
                        )}
                      </td>
                      <td
                        className="py-3 px-4 text-right whitespace-nowrap"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="inline-flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="xs"
                            iconLeft={<History className="w-3.5 h-3.5" />}
                            onClick={() => openInspector(doc)}
                          >
                            Inspect
                          </Button>
                          {doc.status === 'active' && (
                            <>
                              <Button
                                variant="secondary"
                                size="xs"
                                onClick={() => openUploadModal(doc)}
                              >
                                New Version
                              </Button>
                              <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => setRetireTarget(doc)}
                                className="text-slate-500 hover:text-red-700"
                              >
                                <Archive className="w-3.5 h-3.5" />
                              </Button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={page}
            pageSize={PAGE_SIZE}
            totalItems={filtered.length}
            onPageChange={setPage}
            itemLabel="documents"
          />
        </div>
      )}

      {/* Document Inspector & Version History Drawer */}
      <Drawer
        open={Boolean(selectedDoc)}
        onClose={() => setSelectedDoc(null)}
        title={selectedDoc?.title ?? ''}
        subtitle={
          selectedDoc
            ? `${selectedDoc.department} · v${selectedDoc.currentVersion} · ${selectedDoc.chunkCount} chunks`
            : undefined
        }
        footer={
          selectedDoc && (
            <>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  const target = selectedDoc;
                  setSelectedDoc(null);
                  openUploadModal(target);
                }}
              >
                Upload New Version
              </Button>
              {selectedDoc.status === 'active' && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-red-700 hover:bg-red-50"
                  onClick={() => setRetireTarget(selectedDoc)}
                >
                  Retire Document
                </Button>
              )}
            </>
          )
        }
      >
        {selectedDoc && (
          <div className="space-y-5">
            <div className="grid grid-cols-2 gap-3 bg-slate-50 border border-slate-200/80 rounded-md p-3.5 text-xs">
              <div>
                <p className="text-[11px] text-slate-500">Status</p>
                <div className="mt-0.5">
                  <StatusIndicator
                    label={selectedDoc.status}
                    tone={selectedDoc.status === 'active' ? 'success' : 'neutral'}
                  />
                </div>
              </div>
              <div>
                <p className="text-[11px] text-slate-500">Document Type</p>
                <p className="font-medium text-slate-800 capitalize mt-0.5">
                  {selectedDoc.docType.replace('_', ' ')}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-slate-500">Effective Date</p>
                <p className="font-mono text-slate-700 mt-0.5">
                  {selectedDoc.effectiveDate?.slice(0, 10) || '—'}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-slate-500">Expiry Date</p>
                <p className="font-mono text-slate-700 mt-0.5">
                  {selectedDoc.expiryDate?.slice(0, 10) || '—'}
                </p>
              </div>
              <div className="col-span-2">
                <p className="text-[11px] text-slate-500">SHA-256 Digest</p>
                <p className="font-mono text-[11px] text-slate-600 break-all mt-0.5">
                  {selectedDoc.sha256Hash || 'Not recorded'}
                </p>
              </div>
            </div>

            <div className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                Version History
              </h3>
              {(versionsByDoc[selectedDoc.id] ?? []).length === 0 ? (
                <p className="text-xs text-slate-500 bg-slate-50 border border-slate-200/70 rounded-md px-3 py-2.5">
                  Version {selectedDoc.currentVersion} is the current indexed revision.
                </p>
              ) : (
                <div className="border border-slate-200 rounded-md divide-y divide-slate-100">
                  {(versionsByDoc[selectedDoc.id] ?? []).map((ver) => (
                    <div
                      key={ver.id}
                      className="px-3 py-2.5 text-xs flex items-start justify-between gap-3"
                    >
                      <div>
                        <p className="font-medium text-slate-800">
                          <span className="font-mono">v{ver.versionNumber}</span> ·{' '}
                          {ver.changeSummary || 'Updated revision'}
                        </p>
                        <p className="text-[11px] text-slate-500 mt-0.5 font-mono">
                          {ver.fileName} · {ver.chunkCount} chunks ({ver.reusedChunkCount} reused)
                        </p>
                      </div>
                      <span className="font-mono text-[11px] text-slate-400 shrink-0">
                        {ver.createdAt?.slice(0, 10)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                Indexed Excerpts ({selectedDocChunks.length})
              </h3>
              {selectedDocChunks.length === 0 ? (
                <p className="text-xs text-slate-500">
                  Run Hybrid Search to inspect matching vector and lexical segments from this artifact.
                </p>
              ) : (
                <div className="space-y-2">
                  {selectedDocChunks.map((chunk) => (
                    <div
                      key={chunk.id}
                      className="border border-slate-200/80 rounded-md p-3 bg-white text-xs space-y-1"
                    >
                      <div className="flex items-center justify-between text-[11px] text-slate-500 font-mono">
                        <span>{chunk.sectionHeading || `Chunk #${chunk.chunkIndex + 1}`}</span>
                        <span>p.{chunk.pageNumber}</span>
                      </div>
                      <p className="text-slate-700 leading-relaxed line-clamp-4">{chunk.content}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </Drawer>

      {/* Upload / New Version Dialog */}
      <Dialog
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        title={
          versionTargetDoc
            ? `Upload New Version · ${versionTargetDoc.title}`
            : 'Upload Knowledge Document'
        }
        subtitle="Files are scanned for PHI, chunked, and indexed into pgvector for cited response drafting."
        maxWidthClass="max-w-xl"
      >
        <form onSubmit={(e) => void handleUploadSubmit(e)} className="space-y-3.5">
          {formError && (
            <p
              role="alert"
              className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-md p-2.5"
            >
              {formError}
            </p>
          )}
          <div>
            <label htmlFor="kb-doc-title" className="block text-xs font-medium text-slate-700 mb-1">
              Document Title
            </label>
            <input
              id="kb-doc-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g., SOC 2 Type II Security Controls 2026"
              className="w-full h-9 px-3 text-sm border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e]"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="kb-doc-dept" className="block text-xs font-medium text-slate-700 mb-1">
                Department
              </label>
              <SelectField
                id="kb-doc-dept"
                ariaLabel="Document department"
                size="md"
                value={department}
                onChange={setDepartment}
                options={DEPARTMENTS.map((d) => ({ value: d, label: d }))}
                className="w-full"
              />
            </div>
            <div>
              <label htmlFor="kb-doc-type" className="block text-xs font-medium text-slate-700 mb-1">
                Category
              </label>
              <SelectField
                id="kb-doc-type"
                ariaLabel="Document type"
                size="md"
                value={docType}
                onChange={(v) => setDocType(v as KbDocType)}
                options={DOC_TYPES}
                className="w-full"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="kb-eff-date" className="block text-xs font-medium text-slate-700 mb-1">
                Effective Date
              </label>
              <input
                id="kb-eff-date"
                type="date"
                value={effectiveDate}
                onChange={(e) => setEffectiveDate(e.target.value)}
                className="w-full h-9 px-3 text-xs font-mono border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label htmlFor="kb-exp-date" className="block text-xs font-medium text-slate-700 mb-1">
                Expiry / Review Date
              </label>
              <input
                id="kb-exp-date"
                type="date"
                value={expiryDate}
                onChange={(e) => setExpiryDate(e.target.value)}
                className="w-full h-9 px-3 text-xs font-mono border border-slate-300 rounded-md"
              />
            </div>
          </div>

          <div>
            <label htmlFor="kb-tags" className="block text-xs font-medium text-slate-700 mb-1">
              Tags (comma-separated)
            </label>
            <input
              id="kb-tags"
              type="text"
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
              placeholder="hipaa, soc2, encryption, sla"
              className="w-full h-9 px-3 text-xs border border-slate-300 rounded-md"
            />
          </div>

          {versionTargetDoc && (
            <div>
              <label htmlFor="kb-change-summary" className="block text-xs font-medium text-slate-700 mb-1">
                Revision Summary
              </label>
              <input
                id="kb-change-summary"
                type="text"
                value={changeSummary}
                onChange={(e) => setChangeSummary(e.target.value)}
                placeholder="Summary of updated controls or policy language"
                className="w-full h-9 px-3 text-xs border border-slate-300 rounded-md"
              />
            </div>
          )}

          <div>
            <label htmlFor="kb-file-input" className="block text-xs font-medium text-slate-700 mb-1">
              Source File (PDF, DOCX, XLSX, TXT, MD)
            </label>
            <input
              id="kb-file-input"
              type="file"
              accept=".pdf,.docx,.xlsx,.xls,.csv,.txt,.md"
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null;
                setFile(f);
                if (f && !title) {
                  setTitle(f.name.replace(/\.[^.]+$/, ''));
                }
              }}
              className="block w-full text-xs text-slate-600 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border file:border-slate-300 file:text-xs file:font-medium file:bg-slate-50 file:text-slate-700 hover:file:bg-slate-100"
            />
          </div>

          <div>
            <label htmlFor="kb-paste-text" className="block text-xs font-medium text-slate-700 mb-1">
              Or Paste Policy / Approved Content
            </label>
            <textarea
              id="kb-paste-text"
              rows={4}
              value={pastedContent}
              onChange={(e) => setPastedContent(e.target.value)}
              placeholder="Paste structured markdown or plain text content..."
              className="w-full p-2.5 text-xs font-mono border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e]"
            />
          </div>

          <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
            <Button variant="secondary" onClick={() => setUploadOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={uploadingKb}>
              {versionTargetDoc ? 'Publish New Version' : 'Index Document'}
            </Button>
          </div>
        </form>
      </Dialog>

      {/* Confirm Retire Dialog */}
      <ConfirmDialog
        open={Boolean(retireTarget)}
        onClose={() => setRetireTarget(null)}
        onConfirm={handleConfirmRetire}
        loading={retiring}
        destructive
        title="Retire knowledge artifact?"
        description={`"${retireTarget?.title ?? ''}" will be excluded from active hybrid search and response drafting citations. Its audit trail and historical versions remain preserved.`}
        confirmLabel="Retire Document"
      />
    </div>
  );
};
