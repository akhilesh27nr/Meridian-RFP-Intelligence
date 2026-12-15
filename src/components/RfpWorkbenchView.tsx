import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckSquare,
  FileSearch,
  FileText,
  Layers,
  MessageSquare,
  PenTool,
  Plus,
  Search,
  Sparkles,
  Upload,
} from 'lucide-react';
import type {
  BuyerClarificationItem,
  QualityFlag,
  RequirementCategory,
  ResponseDraft,
  RfpDocument,
  RfpRequirement,
  RfpSection,
  VerificationStatus,
} from '../types/domain';
import { Dialog, Drawer, useToast } from './ui/Overlays';
import {
  Button,
  EmptyState,
  PaginationBar,
  ProgressBar,
  SearchInput,
  SelectField,
  StatusIndicator,
  TableSkeleton,
  type StatusTone,
} from './ui/primitives';

interface RfpWorkbenchViewProps {
  rfps: RfpDocument[];
  selectedRfpId: string | null;
  onSelectRfp: (rfpId: string) => void;
  sections: RfpSection[];
  requirements: RfpRequirement[];
  drafts: ResponseDraft[];
  clarifications: BuyerClarificationItem[];
  loadingDetails: boolean;
  isUploadOpen: boolean;
  onSetUploadOpen: (open: boolean) => void;
  onIngestRfp: (payload: {
    file?: File;
    fileName?: string;
    textContent?: string;
    title?: string;
  }) => Promise<void>;
  ingesting: boolean;
  ingestStage: string;
  ingestError: string | null;
  onClearIngestError: () => void;
  onSaveRequirement: (updated: RfpRequirement) => Promise<void>;
  onAddManualRequirement: (
    rfpId: string,
    draft: Pick<
      RfpRequirement,
      | 'requirementCode'
      | 'title'
      | 'requirementText'
      | 'category'
      | 'isMandatory'
      | 'responseFormat'
      | 'deadlineNote'
      | 'sourceCitation'
      | 'assignedDepartment'
    >,
  ) => Promise<void>;
  onTestKbEvidence: (query: string) => void;
  onOpenDrafting: () => void;
  onOpenClarifications: () => void;
  isCloudMode: boolean;
}

type SubTab = 'requirements' | 'structure' | 'drafts' | 'clarifications';
type StatusBucket = 'all' | 'extracted' | 'verified' | 'needs_clarification' | 'flagged' | 'mandatory';
type SortKey = 'code' | 'category' | 'status' | 'mandatory';

const CATEGORIES: { value: RequirementCategory | 'all'; label: string }[] = [
  { value: 'all', label: 'All Categories' },
  { value: 'technical', label: 'Technical' },
  { value: 'security', label: 'Security' },
  { value: 'compliance', label: 'Compliance' },
  { value: 'business', label: 'Business' },
  { value: 'operational', label: 'Operational' },
  { value: 'pricing', label: 'Pricing' },
  { value: 'legal', label: 'Legal' },
];

const DEPARTMENTS = [
  'Security & Compliance',
  'Engineering',
  'Legal & Privacy',
  'Operations & Delivery',
  'Finance & Commercial',
  'Sales & Solutions',
  'Bid Management',
];

const ALL_QUALITY_FLAGS: QualityFlag[] = ['duplicate', 'overlapping', 'conflicting', 'ambiguous'];
const PAGE_SIZE = 15;

function statusDisplay(status: VerificationStatus): { label: string; tone: StatusTone } {
  switch (status) {
    case 'verified':
      return { label: 'Verified', tone: 'success' };
    case 'needs_clarification':
      return { label: 'Clarification', tone: 'warning' };
    case 'excluded':
      return { label: 'Excluded', tone: 'neutral' };
    case 'extracted':
    default:
      return { label: 'Needs Review', tone: 'info' };
  }
}

export const RfpWorkbenchView: React.FC<RfpWorkbenchViewProps> = ({
  rfps,
  selectedRfpId,
  onSelectRfp,
  sections,
  requirements,
  drafts,
  clarifications,
  loadingDetails,
  isUploadOpen,
  onSetUploadOpen,
  onIngestRfp,
  ingesting,
  ingestStage,
  ingestError,
  onClearIngestError,
  onSaveRequirement,
  onAddManualRequirement,
  onTestKbEvidence,
  onOpenDrafting,
  onOpenClarifications,
  isCloudMode,
}) => {
  const { notify } = useToast();
  const selectedRfp = useMemo(
    () => rfps.find((r) => r.id === selectedRfpId) ?? rfps[0] ?? null,
    [rfps, selectedRfpId],
  );

  const [subTab, setSubTab] = useState<SubTab>('requirements');
  const [statusBucket, setStatusBucket] = useState<StatusBucket>('all');
  const [categoryFilter, setCategoryFilter] = useState<RequirementCategory | 'all'>('all');
  const [deptFilter, setDeptFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<SortKey>('code');
  const [page, setPage] = useState(1);

  // Bulk selection state
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);

  // Section search state
  const [sectionSearch, setSectionSearch] = useState('');

  // Requirement inspector / editor drawer
  const [editingReq, setEditingReq] = useState<RfpRequirement | null>(null);
  const [savingReq, setSavingReq] = useState(false);

  // Upload RFP dialog state
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadTitle, setUploadTitle] = useState('');
  const [pastedRfpText, setPastedRfpText] = useState('');
  const [uploadLocalError, setUploadLocalError] = useState<string | null>(null);

  // Manual Add Requirement modal state
  const [addReqOpen, setAddReqOpen] = useState(false);
  const [manualFormError, setManualFormError] = useState<string | null>(null);
  const [newReqForm, setNewReqForm] = useState({
    requirementCode: '',
    title: '',
    requirementText: '',
    category: 'technical' as RequirementCategory,
    isMandatory: true,
    responseFormat: 'Narrative + Evidence',
    deadlineNote: '',
    sourceCitation: 'Manual Entry',
    assignedDepartment: DEPARTMENTS[0],
  });

  useEffect(() => {
    setSelectedIds(new Set());
    setPage(1);
  }, [selectedRfp?.id]);

  // Live bucket counts
  const counts = useMemo(() => {
    const byCat: Record<string, number> = {};
    let extracted = 0;
    let verified = 0;
    let needsClarification = 0;
    let flagged = 0;
    let mandatory = 0;

    for (const r of requirements) {
      byCat[r.category] = (byCat[r.category] ?? 0) + 1;
      if (r.verificationStatus === 'extracted') extracted += 1;
      if (r.verificationStatus === 'verified') verified += 1;
      if (r.verificationStatus === 'needs_clarification') needsClarification += 1;
      if (r.qualityFlags.length > 0) flagged += 1;
      if (r.isMandatory) mandatory += 1;
    }

    return {
      all: requirements.length,
      extracted,
      verified,
      needsClarification,
      flagged,
      mandatory,
      byCat,
    };
  }, [requirements]);

  const filteredRequirements = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = requirements.filter((req) => {
      if (statusBucket === 'extracted' && req.verificationStatus !== 'extracted') return false;
      if (statusBucket === 'verified' && req.verificationStatus !== 'verified') return false;
      if (
        statusBucket === 'needs_clarification' &&
        req.verificationStatus !== 'needs_clarification'
      ) {
        return false;
      }
      if (statusBucket === 'flagged' && req.qualityFlags.length === 0) return false;
      if (statusBucket === 'mandatory' && !req.isMandatory) return false;
      if (categoryFilter !== 'all' && req.category !== categoryFilter) return false;
      if (deptFilter !== 'all' && req.assignedDepartment !== deptFilter) return false;
      if (
        q &&
        !req.requirementCode.toLowerCase().includes(q) &&
        !req.title.toLowerCase().includes(q) &&
        !req.requirementText.toLowerCase().includes(q) &&
        !req.sourceCitation.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (sortBy === 'category') return a.category.localeCompare(b.category);
      if (sortBy === 'status') return a.verificationStatus.localeCompare(b.verificationStatus);
      if (sortBy === 'mandatory') {
        if (a.isMandatory !== b.isMandatory) return a.isMandatory ? -1 : 1;
      }
      return a.requirementCode.localeCompare(b.requirementCode, undefined, { numeric: true });
    });
  }, [requirements, statusBucket, categoryFilter, deptFilter, searchQuery, sortBy]);

  const paginatedRequirements = useMemo(() => {
    const start = (page - 1) * PAGE_SIZE;
    return filteredRequirements.slice(start, start + PAGE_SIZE);
  }, [filteredRequirements, page]);

  const filteredSections = useMemo(() => {
    const q = sectionSearch.trim().toLowerCase();
    if (!q) return sections;
    return sections.filter(
      (s) =>
        s.sectionLabel.toLowerCase().includes(q) ||
        s.rawContent.toLowerCase().includes(q) ||
        `page ${s.pageNumber}`.includes(q),
    );
  }, [sections, sectionSearch]);

  const draftByReqId = useMemo(() => {
    const map = new Map<string, ResponseDraft>();
    for (const d of drafts) map.set(d.requirementId, d);
    return map;
  }, [drafts]);

  const allOnPageSelected =
    paginatedRequirements.length > 0 &&
    paginatedRequirements.every((r) => selectedIds.has(r.id));

  const toggleSelectAllOnPage = () => {
    const next = new Set(selectedIds);
    if (allOnPageSelected) {
      paginatedRequirements.forEach((r) => next.delete(r.id));
    } else {
      paginatedRequirements.forEach((r) => next.add(r.id));
    }
    setSelectedIds(next);
  };

  const toggleSelectRow = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedIds(next);
  };

  const handleBulkVerify = async () => {
    const targets = requirements.filter((r) => selectedIds.has(r.id));
    if (targets.length === 0) return;
    setBulkBusy(true);
    try {
      for (const req of targets) {
        if (req.verificationStatus !== 'verified') {
          await onSaveRequirement({ ...req, verificationStatus: 'verified' });
        }
      }
      setSelectedIds(new Set());
      notify(`Marked ${targets.length} requirement${targets.length === 1 ? '' : 's'} as verified`);
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkAssignDepartment = async (dept: string) => {
    if (!dept) return;
    const targets = requirements.filter((r) => selectedIds.has(r.id));
    if (targets.length === 0) return;
    setBulkBusy(true);
    try {
      for (const req of targets) {
        await onSaveRequirement({ ...req, assignedDepartment: dept });
      }
      setSelectedIds(new Set());
      notify(`Assigned ${targets.length} requirement${targets.length === 1 ? '' : 's'} to ${dept}`);
    } finally {
      setBulkBusy(false);
    }
  };

  const handleSaveDrawer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingReq) return;
    setSavingReq(true);
    try {
      await onSaveRequirement(editingReq);
      notify('Requirement updated', { description: editingReq.requirementCode });
      setEditingReq(null);
    } finally {
      setSavingReq(false);
    }
  };

  const toggleFlag = (flag: QualityFlag) => {
    if (!editingReq) return;
    const exists = editingReq.qualityFlags.includes(flag);
    setEditingReq({
      ...editingReq,
      qualityFlags: exists
        ? editingReq.qualityFlags.filter((f) => f !== flag)
        : [...editingReq.qualityFlags, flag],
    });
  };

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setUploadLocalError(null);
    onClearIngestError();
    if (!uploadFile && !pastedRfpText.trim()) {
      setUploadLocalError('Select an RFP file (PDF, DOCX, XLSX, TXT) or paste solicitation text.');
      return;
    }
    await onIngestRfp({
      file: uploadFile ?? undefined,
      fileName: uploadFile?.name || `${(uploadTitle || 'solicitation').toLowerCase().replace(/\s+/g, '_')}.txt`,
      textContent: pastedRfpText.trim() || undefined,
      title: uploadTitle.trim() || undefined,
    });
    setUploadFile(null);
    setUploadTitle('');
    setPastedRfpText('');
  };

  const handleManualAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRfp) return;
    setManualFormError(null);
    if (!newReqForm.requirementCode.trim() || !newReqForm.title.trim() || !newReqForm.requirementText.trim()) {
      setManualFormError('Code, title, and requirement statement are required.');
      return;
    }
    await onAddManualRequirement(selectedRfp.id, {
      ...newReqForm,
      requirementCode: newReqForm.requirementCode.trim(),
      title: newReqForm.title.trim(),
      requirementText: newReqForm.requirementText.trim(),
    });
    setAddReqOpen(false);
    setNewReqForm({
      requirementCode: '',
      title: '',
      requirementText: '',
      category: 'technical',
      isMandatory: true,
      responseFormat: 'Narrative + Evidence',
      deadlineNote: '',
      sourceCitation: 'Manual Entry',
      assignedDepartment: DEPARTMENTS[0],
    });
    notify('Manual requirement added');
  };

  return (
    <div className="space-y-4">
      {/* Compact Top RFP Context Strip */}
      {selectedRfp ? (
        <section className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
          <div className="px-4 py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-col sm:flex-row sm:items-center gap-3 min-w-0 flex-1">
              <SelectField
                ariaLabel="Select active RFP"
                value={selectedRfp.id}
                onChange={onSelectRfp}
                options={rfps.map((r) => ({
                  value: r.id,
                  label: `${r.title} (${r.requirementCount})`,
                }))}
                size="md"
                className="sm:max-w-sm w-full"
              />

              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500 min-w-0">
                <span className="truncate font-medium text-slate-700">{selectedRfp.issuerName}</span>
                <span className="text-slate-300" aria-hidden="true">·</span>
                <span className="font-mono text-[11px] tabular-nums whitespace-nowrap">
                  Due: {selectedRfp.submissionDeadline || 'Verify'}
                </span>
                <span className="text-slate-300" aria-hidden="true">·</span>
                <StatusIndicator
                  label={
                    selectedRfp.phiFlagCount === 0
                      ? 'PHI Clean'
                      : `${selectedRfp.phiFlagCount} PHI Flag${selectedRfp.phiFlagCount === 1 ? '' : 's'}`
                  }
                  tone={selectedRfp.phiFlagCount === 0 ? 'success' : 'warning'}
                />
              </div>
            </div>

            <div className="flex items-center gap-3 shrink-0 flex-wrap">
              <div className="w-36 hidden xl:block">
                <div className="flex justify-between text-[10px] text-slate-500 mb-0.5 tabular-nums">
                  <span>Verified</span>
                  <span className="font-mono">
                    {counts.verified}/{counts.all}
                  </span>
                </div>
                <ProgressBar
                  value={counts.verified}
                  max={Math.max(1, counts.all)}
                  tone={counts.all > 0 && counts.verified === counts.all ? 'success' : 'accent'}
                />
              </div>

              <Button
                variant="secondary"
                size="sm"
                iconLeft={<Plus className="w-3.5 h-3.5" />}
                onClick={() => {
                  setManualFormError(null);
                  setAddReqOpen(true);
                }}
              >
                Add Requirement
              </Button>
              <Button
                variant="primary"
                size="sm"
                iconLeft={<Upload className="w-3.5 h-3.5" />}
                onClick={() => {
                  onClearIngestError();
                  setUploadLocalError(null);
                  onSetUploadOpen(true);
                }}
              >
                Upload RFP
              </Button>
            </div>
          </div>

          {selectedRfp.coverageReport?.truncated && (
            <div className="px-4 py-2 bg-amber-50 border-t border-amber-200/80 text-xs text-amber-900 flex items-center gap-2">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
              <span>
                Extraction coverage note: {selectedRfp.coverageReport.processedSections}/
                {selectedRfp.coverageReport.totalSections} sections processed. Review skipped sections before submission.
              </span>
            </div>
          )}

          {/* Secondary Sub-Navigation Tabs */}
          <div className="px-4 border-t border-slate-200/80 flex items-center justify-between gap-4 overflow-x-auto bg-slate-50/50">
            <div role="tablist" aria-label="RFP views" className="flex items-center gap-1">
              {(
                [
                  { id: 'requirements', label: 'Requirements', count: requirements.length, icon: FileSearch },
                  { id: 'structure', label: 'Source Structure', count: sections.length, icon: Layers },
                  { id: 'drafts', label: 'Drafts', count: drafts.length, icon: PenTool },
                  { id: 'clarifications', label: 'Clarifications', count: clarifications.length, icon: MessageSquare },
                ] as const
              ).map((tab) => {
                const Icon = tab.icon;
                const active = subTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setSubTab(tab.id)}
                    className={`inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      active
                        ? 'border-[#0f766e] text-[#0f766e]'
                        : 'border-transparent text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    <span>{tab.label}</span>
                    <span className="font-mono text-[11px] tabular-nums opacity-75">
                      {tab.count}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="hidden md:flex items-center gap-2 text-[11px] text-slate-500 font-mono shrink-0">
              <span>{selectedRfp.pageCount}p</span>
              <span>·</span>
              <span>{selectedRfp.tableCount} tables</span>
            </div>
          </div>
        </section>
      ) : (
        <EmptyState
          icon={<FileText className="w-5 h-5" />}
          title="No active RFP selected"
          description="Upload a solicitation PDF, DOCX, XLSX, or pasted solicitation text to extract structured requirements, assign department owners, and inspect source citations."
          action={
            <Button
              variant="primary"
              size="sm"
              iconLeft={<Upload className="w-3.5 h-3.5" />}
              onClick={() => {
                onClearIngestError();
                setUploadLocalError(null);
                onSetUploadOpen(true);
              }}
            >
              Upload RFP Document
            </Button>
          }
        />
      )}

      {/* SUB-TAB 1: REQUIREMENTS WORKSPACE */}
      {selectedRfp && subTab === 'requirements' && (
        <div className="grid grid-cols-1 xl:grid-cols-[192px_1fr] gap-4 items-start">
          {/* Left Compact Filter Rail (Desktop xl+) */}
          <aside className="hidden xl:block bg-white border border-slate-200/90 rounded-lg p-3 space-y-4">
            <div>
              <p className="px-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                Verification Queue
              </p>
              <ul className="space-y-0.5 text-xs">
                {(
                  [
                    { id: 'all', label: 'All Requirements', count: counts.all },
                    { id: 'extracted', label: 'Needs Review', count: counts.extracted },
                    { id: 'verified', label: 'Verified', count: counts.verified },
                    { id: 'needs_clarification', label: 'Clarification', count: counts.needsClarification },
                    { id: 'flagged', label: 'Quality Flags', count: counts.flagged },
                    { id: 'mandatory', label: 'Mandatory Only', count: counts.mandatory },
                  ] as const
                ).map((bucket) => {
                  const active = statusBucket === bucket.id;
                  return (
                    <li key={bucket.id}>
                      <button
                        type="button"
                        onClick={() => {
                          setStatusBucket(bucket.id);
                          setPage(1);
                        }}
                        className={`w-full flex items-center justify-between px-2 py-1.5 rounded-md transition-colors cursor-pointer ${
                          active
                            ? 'bg-[#f0fdfa] text-[#0f766e] font-semibold'
                            : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                        }`}
                      >
                        <span className="truncate">{bucket.label}</span>
                        <span className="font-mono text-[11px] tabular-nums">{bucket.count}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="border-t border-slate-100 pt-3">
              <p className="px-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                Categories
              </p>
              <ul className="space-y-0.5 text-xs">
                {CATEGORIES.map((cat) => {
                  const active = categoryFilter === cat.value;
                  const catCount =
                    cat.value === 'all' ? counts.all : counts.byCat[cat.value] ?? 0;
                  return (
                    <li key={cat.value}>
                      <button
                        type="button"
                        onClick={() => {
                          setCategoryFilter(cat.value);
                          setPage(1);
                        }}
                        className={`w-full flex items-center justify-between px-2 py-1.5 rounded-md transition-colors cursor-pointer ${
                          active
                            ? 'bg-[#f0fdfa] text-[#0f766e] font-semibold'
                            : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                        }`}
                      >
                        <span className="truncate">{cat.label}</span>
                        <span className="font-mono text-[11px] tabular-nums">{catCount}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          </aside>

          {/* Center High-Density Requirements Data Grid */}
          <div className="min-w-0 space-y-3">
            {/* Search, Status/Category (<xl), Department & Sort Toolbar */}
            <div className="bg-white border border-slate-200/90 rounded-lg p-2.5 flex flex-wrap items-center justify-between gap-2">
              <SearchInput
                value={searchQuery}
                onChange={(val) => {
                  setSearchQuery(val);
                  setPage(1);
                }}
                placeholder="Filter by code, title, requirement text, or citation..."
                ariaLabel="Filter requirements"
                className="flex-1 min-w-[200px]"
              />
              <div className="flex items-center gap-2 flex-wrap">
                <SelectField
                  ariaLabel="Filter by verification status"
                  value={statusBucket}
                  onChange={(val) => {
                    setStatusBucket(val as StatusBucket);
                    setPage(1);
                  }}
                  options={[
                    { value: 'all', label: `Status: All (${counts.all})` },
                    { value: 'extracted', label: `Needs Review (${counts.extracted})` },
                    { value: 'verified', label: `Verified (${counts.verified})` },
                    { value: 'needs_clarification', label: `Clarification (${counts.needsClarification})` },
                    { value: 'flagged', label: `Flagged (${counts.flagged})` },
                    { value: 'mandatory', label: `Mandatory (${counts.mandatory})` },
                  ]}
                  className="xl:hidden"
                />
                <SelectField
                  ariaLabel="Filter by category"
                  value={categoryFilter}
                  onChange={(val) => {
                    setCategoryFilter(val as RequirementCategory | 'all');
                    setPage(1);
                  }}
                  options={CATEGORIES.map((c) => ({ value: c.value, label: c.label }))}
                  className="xl:hidden"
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
                  ariaLabel="Sort requirements"
                  value={sortBy}
                  onChange={(val) => setSortBy(val as SortKey)}
                  options={[
                    { value: 'code', label: 'Sort: Code' },
                    { value: 'mandatory', label: 'Sort: Mandatory First' },
                    { value: 'category', label: 'Sort: Category' },
                    { value: 'status', label: 'Sort: Status' },
                  ]}
                />
              </div>
            </div>

            {/* Bulk Selection Action Bar */}
            {selectedIds.size > 0 && (
              <div className="bg-[#0f172a] text-white rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2">
                  <CheckSquare className="w-4 h-4 text-teal-400" />
                  <span className="font-medium tabular-nums">
                    {selectedIds.size} requirement{selectedIds.size === 1 ? '' : 's'} selected
                  </span>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <Button
                    variant="primary"
                    size="xs"
                    loading={bulkBusy}
                    iconLeft={<Check className="w-3.5 h-3.5" />}
                    onClick={() => void handleBulkVerify()}
                  >
                    Mark Verified
                  </Button>
                  <select
                    aria-label="Bulk assign department"
                    disabled={bulkBusy}
                    defaultValue=""
                    onChange={(e) => {
                      if (e.target.value) {
                        void handleBulkAssignDepartment(e.target.value);
                        e.target.value = '';
                      }
                    }}
                    className="h-7 px-2 text-xs bg-slate-800 border border-slate-700 text-slate-100 rounded-md cursor-pointer"
                  >
                    <option value="">Assign Department...</option>
                    {DEPARTMENTS.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => setSelectedIds(new Set())}
                    className="text-slate-300 hover:text-white px-2 py-1 cursor-pointer"
                  >
                    Clear
                  </button>
                </div>
              </div>
            )}

            {/* Requirements Table */}
            {loadingDetails ? (
              <TableSkeleton rows={6} cols={6} />
            ) : filteredRequirements.length === 0 ? (
              <EmptyState
                compact
                icon={<FileSearch className="w-5 h-5" />}
                title="No requirements match current filters"
                description="Clear active filters or add a requirement manually to continue triage."
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setStatusBucket('all');
                      setCategoryFilter('all');
                      setDeptFilter('all');
                      setSearchQuery('');
                    }}
                  >
                    Reset Filters
                  </Button>
                }
              />
            ) : (
              <div className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        <th className="py-2.5 pl-3.5 pr-1.5 w-8">
                          <input
                            type="checkbox"
                            checked={allOnPageSelected}
                            onChange={toggleSelectAllOnPage}
                            aria-label="Select all requirements on page"
                            className="rounded border-slate-300 accent-[#0f766e] cursor-pointer"
                          />
                        </th>
                        <th className="py-2.5 px-2 whitespace-nowrap">Code</th>
                        <th className="py-2.5 px-2.5">Requirement</th>
                        <th className="py-2.5 px-2.5 whitespace-nowrap">Category</th>
                        <th className="py-2.5 px-2.5 whitespace-nowrap">Department</th>
                        <th className="py-2.5 px-2.5 whitespace-nowrap">Status</th>
                        <th className="py-2.5 px-3 text-right whitespace-nowrap">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {paginatedRequirements.map((req) => {
                        const checked = selectedIds.has(req.id);
                        const st = statusDisplay(req.verificationStatus);
                        const hasDraft = draftByReqId.has(req.id);
                        return (
                          <tr
                            key={req.id}
                            onClick={() => setEditingReq({ ...req })}
                            className={`transition-colors cursor-pointer ${
                              checked ? 'bg-[#f0fdfa]/60' : 'hover:bg-slate-50/90'
                            }`}
                          >
                            <td
                              className="py-3 pl-3.5 pr-1.5 align-top"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleSelectRow(req.id)}
                                aria-label={`Select ${req.requirementCode}`}
                                className="rounded border-slate-300 accent-[#0f766e] mt-0.5 cursor-pointer"
                              />
                            </td>
                            <td className="py-3 px-2 align-top whitespace-nowrap font-mono text-[11px] font-semibold text-slate-700">
                              {req.requirementCode}
                            </td>
                            <td className="py-3 px-2.5 align-top min-w-[200px] max-w-[340px]">
                              <div className="flex items-center gap-2">
                                <p className="font-medium text-slate-900 truncate">{req.title}</p>
                              </div>
                              <p className="text-[11px] text-slate-500 line-clamp-1 mt-0.5">
                                {req.requirementText}
                              </p>
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-1 text-[11px]">
                                {req.isMandatory && (
                                  <span className="font-semibold text-red-700">Mandatory</span>
                                )}
                                {req.qualityFlags.length > 0 && (
                                  <span className="font-medium text-amber-700 capitalize">
                                    Flag: {req.qualityFlags.join(', ')}
                                  </span>
                                )}
                                {req.origin === 'human_edited' ? (
                                  <span className="text-slate-500">Human verified</span>
                                ) : (
                                  <span className="text-slate-400 inline-flex items-center gap-1">
                                    <Sparkles className="w-3 h-3" />
                                    AI extracted
                                  </span>
                                )}
                                {hasDraft && (
                                  <span className="text-[#0f766e] font-medium">· Drafted</span>
                                )}
                              </div>
                            </td>
                            <td className="py-3 px-2.5 align-top whitespace-nowrap capitalize text-slate-700">
                              {req.category}
                            </td>
                            <td className="py-3 px-2.5 align-top whitespace-nowrap text-slate-600">
                              {req.assignedDepartment}
                            </td>
                            <td className="py-3 px-2.5 align-top whitespace-nowrap">
                              <StatusIndicator label={st.label} tone={st.tone} />
                            </td>
                            <td
                              className="py-3 px-3 align-top text-right whitespace-nowrap"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <div className="inline-flex items-center gap-0.5">
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  onClick={() => setEditingReq({ ...req })}
                                >
                                  Inspect
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  title="Search Knowledge Base evidence"
                                  onClick={() =>
                                    onTestKbEvidence(`${req.title} ${req.requirementText}`)
                                  }
                                >
                                  <Search className="w-3.5 h-3.5" />
                                </Button>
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
                  totalItems={filteredRequirements.length}
                  onPageChange={setPage}
                  itemLabel="requirements"
                />
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 2: SOURCE STRUCTURE */}
      {selectedRfp && subTab === 'structure' && (
        <div className="space-y-3">
          <div className="bg-white border border-slate-200/90 rounded-lg p-3 flex items-center justify-between gap-3">
            <SearchInput
              value={sectionSearch}
              onChange={setSectionSearch}
              placeholder="Search parsed RFP sections, pages, or table contents..."
              ariaLabel="Search parsed RFP sections"
              className="flex-1 max-w-md"
            />
            <span className="text-xs font-mono tabular-nums text-slate-500">
              {filteredSections.length} sections
            </span>
          </div>

          {filteredSections.length === 0 ? (
            <EmptyState
              compact
              icon={<Layers className="w-5 h-5" />}
              title="No source sections available"
              description="Parsed document structure and extracted tables appear here after ingestion."
            />
          ) : (
            <div className="bg-white border border-slate-200/90 rounded-lg divide-y divide-slate-200/80">
              {filteredSections.map((sec) => (
                <div key={sec.id} className="p-4 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-semibold text-slate-800">
                        p.{sec.pageNumber}
                      </span>
                      <span className="font-medium text-slate-900">{sec.sectionLabel}</span>
                    </div>
                    <div className="flex items-center gap-2 text-[11px] text-slate-500 font-mono">
                      <span className="uppercase">{sec.contentType}</span>
                      {sec.coordinateConfidence && (
                        <>
                          <span>·</span>
                          <span>coord: {sec.coordinateConfidence}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <p className="text-xs text-slate-600 whitespace-pre-wrap leading-relaxed bg-slate-50/70 border border-slate-200/60 rounded-md p-3 font-mono max-h-48 overflow-y-auto">
                    {sec.rawContent}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* SUB-TAB 3: EMBEDDED DRAFTS SUMMARY */}
      {selectedRfp && subTab === 'drafts' && (
        <div className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200/80 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900">Response Draft Coverage</h2>
            <Button
              variant="primary"
              size="xs"
              iconRight={<ArrowUpRight className="w-3.5 h-3.5" />}
              onClick={onOpenDrafting}
            >
              Open Drafting Studio
            </Button>
          </div>
          {drafts.length === 0 ? (
            <div className="p-6">
              <EmptyState
                compact
                icon={<PenTool className="w-5 h-5" />}
                title="No drafts generated for this RFP yet"
                description="Open Response Drafts to generate grounded answers with Knowledge Base citations and run claim verification."
                action={
                  <Button variant="primary" size="sm" onClick={onOpenDrafting}>
                    Go to Response Drafts
                  </Button>
                }
              />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    <th className="py-2.5 px-4">Code</th>
                    <th className="py-2.5 px-3">Department</th>
                    <th className="py-2.5 px-3">Evidence</th>
                    <th className="py-2.5 px-3">Claims</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {drafts.map((d) => (
                    <tr key={d.id} className="hover:bg-slate-50">
                      <td className="py-2.5 px-4 font-mono font-semibold text-slate-800">
                        {d.requirementCode}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600">{d.assignedDepartment}</td>
                      <td className="py-2.5 px-3 capitalize text-slate-700">
                        {d.evidenceStrength} ({d.citations.length} cited)
                      </td>
                      <td className="py-2.5 px-3">
                        <StatusIndicator
                          label={
                            d.claimCheckPassed
                              ? 'Verified'
                              : `${d.unsupportedClaimCount} unverified`
                          }
                          tone={d.claimCheckPassed ? 'success' : 'warning'}
                        />
                      </td>
                      <td className="py-2.5 px-3 capitalize">
                        <StatusIndicator
                          label={d.status.replace('_', ' ')}
                          tone={
                            d.status === 'approved'
                              ? 'success'
                              : d.status === 'in_review'
                                ? 'info'
                                : d.status === 'rejected'
                                  ? 'danger'
                                  : 'warning'
                          }
                        />
                      </td>
                      <td className="py-2.5 px-4 text-right">
                        <Button variant="ghost" size="xs" onClick={onOpenDrafting}>
                          Edit Draft
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* SUB-TAB 4: EMBEDDED CLARIFICATIONS SUMMARY */}
      {selectedRfp && subTab === 'clarifications' && (
        <div className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200/80 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900">Buyer Clarifications</h2>
            <Button
              variant="secondary"
              size="xs"
              iconRight={<ArrowUpRight className="w-3.5 h-3.5" />}
              onClick={onOpenClarifications}
            >
              Manage Clarifications
            </Button>
          </div>
          {clarifications.length === 0 ? (
            <div className="p-6">
              <EmptyState
                compact
                icon={<MessageSquare className="w-5 h-5" />}
                title="No clarification questions logged"
                description="Flag ambiguous or conflicting requirements to auto-populate buyer Q&A items."
              />
            </div>
          ) : (
            <ul className="divide-y divide-slate-100 text-xs">
              {clarifications.map((item) => (
                <li key={item.id} className="px-4 py-3 flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <p className="font-medium text-slate-900">
                      <span className="font-mono text-[#0f766e] mr-2">{item.requirementCode}</span>
                      {item.question}
                    </p>
                    <p className="text-[11px] text-slate-500 mt-0.5">{item.sourceCitation}</p>
                  </div>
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
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* REQUIREMENT INSPECTOR & EDITOR DRAWER */}
      <Drawer
        open={Boolean(editingReq)}
        onClose={() => setEditingReq(null)}
        title={editingReq ? `${editingReq.requirementCode} · ${editingReq.title}` : ''}
        subtitle={editingReq ? `Source: ${editingReq.sourceCitation}` : undefined}
        footer={
          editingReq && (
            <>
              <Button
                variant="ghost"
                size="sm"
                iconLeft={<Search className="w-3.5 h-3.5" />}
                onClick={() => {
                  const q = `${editingReq.title} ${editingReq.requirementText}`;
                  setEditingReq(null);
                  onTestKbEvidence(q);
                }}
              >
                Search KB Evidence
              </Button>
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="sm" onClick={() => setEditingReq(null)}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  loading={savingReq}
                  onClick={(e) => void handleSaveDrawer(e)}
                >
                  Save Changes
                </Button>
              </div>
            </>
          )
        }
      >
        {editingReq && (
          <form onSubmit={(e) => void handleSaveDrawer(e)} className="space-y-4">
            {/* Source Excerpt Box */}
            {editingReq.sourceExcerpt && (
              <div className="bg-slate-50 border border-slate-200/80 rounded-md p-3 space-y-1">
                <div className="flex items-center justify-between text-[11px] text-slate-500 font-mono">
                  <span>Source Excerpt ({editingReq.sourceCitation})</span>
                  {editingReq.coordinateConfidence && (
                    <span>coord: {editingReq.coordinateConfidence}</span>
                  )}
                </div>
                <p className="text-xs text-slate-700 leading-relaxed">{editingReq.sourceExcerpt}</p>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="edit-req-status" className="block text-xs font-medium text-slate-700 mb-1">
                  Verification Status
                </label>
                <SelectField
                  id="edit-req-status"
                  ariaLabel="Verification status"
                  size="md"
                  className="w-full"
                  value={editingReq.verificationStatus}
                  onChange={(val) =>
                    setEditingReq({
                      ...editingReq,
                      verificationStatus: val as VerificationStatus,
                    })
                  }
                  options={[
                    { value: 'extracted', label: 'Needs Review' },
                    { value: 'verified', label: 'Verified' },
                    { value: 'needs_clarification', label: 'Needs Clarification' },
                    { value: 'excluded', label: 'Excluded' },
                  ]}
                />
              </div>
              <div>
                <label htmlFor="edit-req-cat" className="block text-xs font-medium text-slate-700 mb-1">
                  Category
                </label>
                <SelectField
                  id="edit-req-cat"
                  ariaLabel="Requirement category"
                  size="md"
                  className="w-full"
                  value={editingReq.category}
                  onChange={(val) =>
                    setEditingReq({ ...editingReq, category: val as RequirementCategory })
                  }
                  options={CATEGORIES.filter((c) => c.value !== 'all').map((c) => ({
                    value: c.value,
                    label: c.label,
                  }))}
                />
              </div>
            </div>

            <div>
              <label htmlFor="edit-req-dept" className="block text-xs font-medium text-slate-700 mb-1">
                Assigned Department
              </label>
              <SelectField
                id="edit-req-dept"
                ariaLabel="Assigned department"
                size="md"
                className="w-full"
                value={editingReq.assignedDepartment}
                onChange={(val) => setEditingReq({ ...editingReq, assignedDepartment: val })}
                options={DEPARTMENTS.map((d) => ({ value: d, label: d }))}
              />
            </div>

            <div>
              <label htmlFor="edit-req-title" className="block text-xs font-medium text-slate-700 mb-1">
                Title
              </label>
              <input
                id="edit-req-title"
                type="text"
                value={editingReq.title}
                onChange={(e) => setEditingReq({ ...editingReq, title: e.target.value })}
                className="w-full h-9 px-3 text-sm border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e]"
              />
            </div>

            <div>
              <label htmlFor="edit-req-text" className="block text-xs font-medium text-slate-700 mb-1">
                Requirement Statement
              </label>
              <textarea
                id="edit-req-text"
                rows={4}
                value={editingReq.requirementText}
                onChange={(e) => setEditingReq({ ...editingReq, requirementText: e.target.value })}
                className="w-full p-2.5 text-xs leading-relaxed border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e]"
              />
            </div>

            <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={editingReq.isMandatory}
                onChange={(e) => setEditingReq({ ...editingReq, isMandatory: e.target.checked })}
                className="rounded border-slate-300 accent-[#0f766e]"
              />
              Mandatory pass/fail compliance requirement
            </label>

            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-slate-700">Quality &amp; Conflict Flags</span>
              <div className="flex flex-wrap gap-1.5">
                {ALL_QUALITY_FLAGS.map((flag) => {
                  const active = editingReq.qualityFlags.includes(flag);
                  return (
                    <button
                      key={flag}
                      type="button"
                      onClick={() => toggleFlag(flag)}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md border capitalize transition-colors cursor-pointer ${
                        active
                          ? 'bg-amber-50 border-amber-400 text-amber-900'
                          : 'bg-white border-slate-300 text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      {flag}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label htmlFor="edit-req-conflict" className="block text-xs font-medium text-slate-700 mb-1">
                Conflict / Clarification Notes
              </label>
              <textarea
                id="edit-req-conflict"
                rows={2}
                value={editingReq.conflictNotes ?? ''}
                onChange={(e) => setEditingReq({ ...editingReq, conflictNotes: e.target.value })}
                placeholder="Document conflicting clauses, duplicate IDs, or issuer Q&A items..."
                className="w-full p-2.5 text-xs border border-slate-300 rounded-md"
              />
            </div>
          </form>
        )}
      </Drawer>

      {/* UPLOAD / INGEST RFP DIALOG */}
      <Dialog
        open={isUploadOpen}
        onClose={() => onSetUploadOpen(false)}
        title="Upload & Ingest RFP Document"
        subtitle={
          isCloudMode
            ? 'Files undergo PHI screening, section parsing, and structured requirement extraction.'
            : 'Preview parser extracts sections and candidate requirements in-browser without saving to disk.'
        }
        maxWidthClass="max-w-xl"
      >
        <form onSubmit={(e) => void handleUploadSubmit(e)} className="space-y-4">
          {(uploadLocalError || ingestError) && (
            <div
              role="alert"
              className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-md p-3"
            >
              {uploadLocalError || ingestError}
            </div>
          )}

          <div>
            <label htmlFor="rfp-upload-title" className="block text-xs font-medium text-slate-700 mb-1">
              Solicitation Title (optional)
            </label>
            <input
              id="rfp-upload-title"
              type="text"
              value={uploadTitle}
              onChange={(e) => setUploadTitle(e.target.value)}
              placeholder="e.g., Enterprise Cloud Platform RFP 2026"
              className="w-full h-9 px-3 text-sm border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e]"
            />
          </div>

          <div>
            <label htmlFor="rfp-upload-file" className="block text-xs font-medium text-slate-700 mb-1">
              Solicitation File (PDF, DOCX, XLSX, TXT)
            </label>
            <input
              id="rfp-upload-file"
              type="file"
              accept=".pdf,.docx,.xlsx,.xls,.txt,.md"
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null;
                setUploadFile(f);
                if (f && !uploadTitle) {
                  setUploadTitle(f.name.replace(/\.[^.]+$/, ''));
                }
              }}
              className="block w-full text-xs text-slate-600 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border file:border-slate-300 file:text-xs file:font-medium file:bg-slate-50 file:text-slate-700 hover:file:bg-slate-100"
            />
          </div>

          <div>
            <label htmlFor="rfp-paste-text" className="block text-xs font-medium text-slate-700 mb-1">
              Or Paste Solicitation Text
            </label>
            <textarea
              id="rfp-paste-text"
              rows={6}
              value={pastedRfpText}
              onChange={(e) => setPastedRfpText(e.target.value)}
              placeholder="Section 1. Security Requirements&#10;1.1 Vendor shall maintain SOC 2 Type II certification and encrypt all PHI at rest using AES-256..."
              className="w-full p-2.5 text-xs font-mono border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e]"
            />
          </div>

          {ingesting && ingestStage && (
            <div className="bg-[#f0fdfa] border border-teal-200 rounded-md px-3 py-2 text-xs text-[#115e59]">
              {ingestStage}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
            <Button variant="secondary" onClick={() => onSetUploadOpen(false)} disabled={ingesting}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={ingesting}>
              {ingesting ? 'Extracting...' : 'Parse & Extract Requirements'}
            </Button>
          </div>
        </form>
      </Dialog>

      {/* ADD MANUAL REQUIREMENT DIALOG */}
      <Dialog
        open={addReqOpen}
        onClose={() => setAddReqOpen(false)}
        title="Add Manual Requirement"
        maxWidthClass="max-w-lg"
      >
        <form onSubmit={(e) => void handleManualAdd(e)} className="space-y-3.5">
          {manualFormError && (
            <p role="alert" className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-md p-2.5">
              {manualFormError}
            </p>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="new-req-code" className="block text-xs font-medium text-slate-700 mb-1">
                Code
              </label>
              <input
                id="new-req-code"
                type="text"
                value={newReqForm.requirementCode}
                onChange={(e) => setNewReqForm({ ...newReqForm, requirementCode: e.target.value })}
                placeholder="e.g., SEC-4.2"
                className="w-full h-9 px-3 text-xs font-mono border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label htmlFor="new-req-cat" className="block text-xs font-medium text-slate-700 mb-1">
                Category
              </label>
              <SelectField
                id="new-req-cat"
                ariaLabel="Category"
                size="md"
                className="w-full"
                value={newReqForm.category}
                onChange={(v) => setNewReqForm({ ...newReqForm, category: v as RequirementCategory })}
                options={CATEGORIES.filter((c) => c.value !== 'all').map((c) => ({
                  value: c.value,
                  label: c.label,
                }))}
              />
            </div>
          </div>

          <div>
            <label htmlFor="new-req-title" className="block text-xs font-medium text-slate-700 mb-1">
              Title
            </label>
            <input
              id="new-req-title"
              type="text"
              value={newReqForm.title}
              onChange={(e) => setNewReqForm({ ...newReqForm, title: e.target.value })}
              placeholder="Concise requirement summary"
              className="w-full h-9 px-3 text-sm border border-slate-300 rounded-md"
            />
          </div>

          <div>
            <label htmlFor="new-req-text" className="block text-xs font-medium text-slate-700 mb-1">
              Requirement Statement
            </label>
            <textarea
              id="new-req-text"
              rows={3}
              value={newReqForm.requirementText}
              onChange={(e) => setNewReqForm({ ...newReqForm, requirementText: e.target.value })}
              className="w-full p-2.5 text-xs border border-slate-300 rounded-md"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="new-req-citation" className="block text-xs font-medium text-slate-700 mb-1">
                Source Citation
              </label>
              <input
                id="new-req-citation"
                type="text"
                value={newReqForm.sourceCitation}
                onChange={(e) => setNewReqForm({ ...newReqForm, sourceCitation: e.target.value })}
                className="w-full h-9 px-3 text-xs font-mono border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label htmlFor="new-req-dept" className="block text-xs font-medium text-slate-700 mb-1">
                Department
              </label>
              <SelectField
                id="new-req-dept"
                ariaLabel="Department"
                size="md"
                className="w-full"
                value={newReqForm.assignedDepartment}
                onChange={(v) => setNewReqForm({ ...newReqForm, assignedDepartment: v })}
                options={DEPARTMENTS.map((d) => ({ value: d, label: d }))}
              />
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={newReqForm.isMandatory}
              onChange={(e) => setNewReqForm({ ...newReqForm, isMandatory: e.target.checked })}
              className="rounded border-slate-300 accent-[#0f766e]"
            />
            Mandatory pass/fail compliance requirement
          </label>

          <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
            <Button variant="secondary" onClick={() => setAddReqOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary">
              Add Requirement
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
};
