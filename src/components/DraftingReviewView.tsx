import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookmarkPlus,
  CheckCircle2,
  GitCompare,
  MessageSquare,
  PenTool,
  Save,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { computeTextDiff, getActiveApprovalsForCurrentVersion } from '../lib/workflowEngine';
import type {
  DraftLength,
  DraftStatus,
  DraftTone,
  ResponseDraft,
  RfpDocument,
  RfpRequirement,
  UserRole,
} from '../types/domain';
import { useToast } from './ui/Overlays';
import {
  Button,
  EmptyState,
  PageHeader,
  SearchInput,
  SegmentedControl,
  SelectField,
  StatusIndicator,
  type StatusTone,
} from './ui/primitives';

interface DraftingReviewViewProps {
  rfps: RfpDocument[];
  selectedRfpId: string | null;
  onSelectRfp: (rfpId: string) => void;
  requirements: RfpRequirement[];
  drafts: ResponseDraft[];
  activeActor: { uid: string; name: string; role: UserRole };
  isPreviewMode: boolean;
  onGenerateDraft: (
    req: RfpRequirement,
    options: { tone: DraftTone; length: DraftLength },
  ) => Promise<void>;
  onSaveDraftEdit: (draft: ResponseDraft, nextContent: string, changeNote: string) => Promise<void>;
  onTransitionDraft: (
    draft: ResponseDraft,
    decision: 'submit_for_review' | 'approved' | 'changes_requested' | 'rejected',
    comment: string,
    overrideActor?: { uid: string; name: string; role: UserRole },
  ) => Promise<string | null>;
  onAddComment: (draft: ResponseDraft, body: string) => Promise<void>;
  onPromoteDraftToKb: (draft: ResponseDraft, req: RfpRequirement) => Promise<void>;
  onGoToKb: () => void;
  generatingReqId: string | null;
}

type InspectorTab = 'evidence' | 'approvals' | 'comments';
type QueueFilter = 'all' | 'undrafted' | 'in_review' | 'approved';

function draftStatusTone(status?: DraftStatus): { label: string; tone: StatusTone } {
  switch (status) {
    case 'approved':
      return { label: 'Approved', tone: 'success' };
    case 'in_review':
      return { label: 'In Review', tone: 'info' };
    case 'changes_requested':
      return { label: 'Changes Requested', tone: 'warning' };
    case 'rejected':
      return { label: 'Rejected', tone: 'danger' };
    case 'draft':
      return { label: 'Draft', tone: 'accent' };
    default:
      return { label: 'Not Drafted', tone: 'neutral' };
  }
}

export const DraftingReviewView: React.FC<DraftingReviewViewProps> = ({
  rfps,
  selectedRfpId,
  onSelectRfp,
  requirements,
  drafts,
  activeActor,
  isPreviewMode,
  onGenerateDraft,
  onSaveDraftEdit,
  onTransitionDraft,
  onAddComment,
  onPromoteDraftToKb,
  onGoToKb,
  generatingReqId,
}) => {
  const { notify } = useToast();
  const activeRfp = useMemo(
    () => rfps.find((r) => r.id === selectedRfpId) ?? rfps[0] ?? null,
    [rfps, selectedRfpId],
  );

  const [queueFilter, setQueueFilter] = useState<QueueFilter>('all');
  const [queueSearch, setQueueSearch] = useState('');
  const [selectedReqId, setSelectedReqId] = useState<string | null>(requirements[0]?.id ?? null);

  // Generation parameters
  const [tone, setTone] = useState<DraftTone>('formal_clinical');
  const [length, setLength] = useState<DraftLength>('standard');

  // Editor state
  const [editorText, setEditorText] = useState('');
  const [changeNote, setChangeNote] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  const [showClaims, setShowClaims] = useState(true);

  // Right inspector panel
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('evidence');
  const [decisionComment, setDecisionComment] = useState('');
  const [workflowError, setWorkflowError] = useState<string | null>(null);
  const [transitioning, setTransitioning] = useState(false);
  const [commentBody, setCommentBody] = useState('');
  const [postingComment, setPostingComment] = useState(false);
  const [promoting, setPromoting] = useState(false);

  const draftByReqId = useMemo(() => {
    const map = new Map<string, ResponseDraft>();
    for (const d of drafts) map.set(d.requirementId, d);
    return map;
  }, [drafts]);

  const filteredQueue = useMemo(() => {
    const q = queueSearch.trim().toLowerCase();
    return requirements.filter((req) => {
      const d = draftByReqId.get(req.id);
      if (queueFilter === 'undrafted' && d) return false;
      if (queueFilter === 'in_review' && d?.status !== 'in_review') return false;
      if (queueFilter === 'approved' && d?.status !== 'approved') return false;
      if (
        q &&
        !req.requirementCode.toLowerCase().includes(q) &&
        !req.title.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [requirements, draftByReqId, queueFilter, queueSearch]);

  const selectedReq = useMemo(
    () =>
      requirements.find((r) => r.id === selectedReqId) ??
      filteredQueue[0] ??
      requirements[0] ??
      null,
    [requirements, selectedReqId, filteredQueue],
  );

  const activeDraft = selectedReq ? draftByReqId.get(selectedReq.id) ?? null : null;

  useEffect(() => {
    setEditorText(activeDraft?.content ?? '');
    setChangeNote('');
    setWorkflowError(null);
    setShowDiff(false);
  }, [activeDraft?.id, activeDraft?.currentVersion, selectedReq?.id]);

  const activeApprovals = useMemo(
    () => (activeDraft ? getActiveApprovalsForCurrentVersion(activeDraft) : []),
    [activeDraft],
  );

  const diffLines = useMemo(() => {
    if (!activeDraft || activeDraft.versions.length < 2) return [];
    const prev = activeDraft.versions[activeDraft.versions.length - 2];
    const curr = activeDraft.versions[activeDraft.versions.length - 1];
    return computeTextDiff(prev.content, curr.content);
  }, [activeDraft]);

  const isDirty = Boolean(activeDraft && editorText !== activeDraft.content);
  const isGenerating = Boolean(selectedReq && generatingReqId === selectedReq.id);

  const handleSave = async () => {
    if (!activeDraft || !isDirty) return;
    setSavingEdit(true);
    try {
      await onSaveDraftEdit(
        activeDraft,
        editorText,
        changeNote.trim() || 'SME editorial refinement',
      );
      setChangeNote('');
      notify('Revision saved', { description: `${activeDraft.requirementCode} · v${activeDraft.currentVersion + 1}` });
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDecision = async (
    decision: 'submit_for_review' | 'approved' | 'changes_requested' | 'rejected',
  ) => {
    if (!activeDraft) return;
    setWorkflowError(null);
    setTransitioning(true);
    try {
      const err = await onTransitionDraft(
        activeDraft,
        decision,
        decisionComment.trim(),
        isPreviewMode ? activeActor : undefined,
      );
      if (err) {
        setWorkflowError(err);
      } else {
        setDecisionComment('');
        notify('Workflow updated', {
          description: `${activeDraft.requirementCode} → ${decision.replace('_', ' ')}`,
        });
      }
    } finally {
      setTransitioning(false);
    }
  };

  const handleCommentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeDraft || !commentBody.trim()) return;
    setPostingComment(true);
    try {
      await onAddComment(activeDraft, commentBody.trim());
      setCommentBody('');
      notify('Review comment posted');
    } finally {
      setPostingComment(false);
    }
  };

  const handlePromote = async () => {
    if (!activeDraft || !selectedReq) return;
    setPromoting(true);
    try {
      await onPromoteDraftToKb(activeDraft, selectedReq);
      notify('Approved response promoted to Knowledge Base');
    } finally {
      setPromoting(false);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Response Drafts"
        meta={[
          `${drafts.length} / ${requirements.length} drafted`,
          `${drafts.filter((d) => d.status === 'approved').length} approved`,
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

      {!activeRfp || requirements.length === 0 ? (
        <EmptyState
          icon={<PenTool className="w-5 h-5" />}
          title="No requirements ready for drafting"
          description="Ingest an RFP in the Workbench first to draft cited responses backed by your verified Knowledge Base."
        />
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-[260px_1fr_320px] gap-4 items-start">
          {/* LEFT ZONE: COMPACT REQUIREMENT QUEUE */}
          <aside className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
            <div className="p-2.5 border-b border-slate-200/80 space-y-2">
              <SearchInput
                value={queueSearch}
                onChange={setQueueSearch}
                placeholder="Filter queue..."
                ariaLabel="Filter requirement drafting queue"
              />
              <div className="flex items-center gap-1 overflow-x-auto">
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'undrafted', label: 'Open' },
                    { id: 'in_review', label: 'Review' },
                    { id: 'approved', label: 'Approved' },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setQueueFilter(f.id)}
                    className={`px-2 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
                      queueFilter === f.id
                        ? 'bg-[#f0fdfa] text-[#0f766e]'
                        : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="max-h-[620px] overflow-y-auto divide-y divide-slate-100">
              {filteredQueue.length === 0 ? (
                <p className="p-5 text-center text-xs text-slate-500">No items in this filter.</p>
              ) : (
                filteredQueue.map((req) => {
                  const d = draftByReqId.get(req.id);
                  const active = selectedReq?.id === req.id;
                  const st = draftStatusTone(d?.status);
                  return (
                    <button
                      key={req.id}
                      type="button"
                      onClick={() => setSelectedReqId(req.id)}
                      className={`w-full text-left px-3 py-2.5 transition-colors cursor-pointer ${
                        active ? 'bg-[#f0fdfa]/85' : 'hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[11px] font-semibold text-slate-800">
                          {req.requirementCode}
                        </span>
                        <StatusIndicator label={st.label} tone={st.tone} />
                      </div>
                      <p className="text-xs text-slate-700 font-medium line-clamp-1 mt-0.5">
                        {req.title}
                      </p>
                      <div className="flex items-center gap-2 text-[10px] text-slate-400 mt-0.5">
                        <span>{req.assignedDepartment}</span>
                        {req.isMandatory && <span className="text-red-600 font-semibold">· Mandatory</span>}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          {/* CENTER ZONE: DISTRACTION-FREE WRITING STUDIO */}
          {selectedReq && (
            <section className="bg-white border border-slate-200/90 rounded-lg overflow-hidden min-w-0">
              {/* Requirement Context Header */}
              <div className="px-5 py-3.5 border-b border-slate-200/80 bg-slate-50/60 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono text-xs font-semibold text-[#0f766e] whitespace-nowrap shrink-0">
                      {selectedReq.requirementCode}
                    </span>
                    <h2 className="text-sm font-semibold text-slate-900 truncate">
                      {selectedReq.title}
                    </h2>
                  </div>
                  <div className="flex items-center gap-2 text-[11px] text-slate-500">
                    {selectedReq.isMandatory && (
                      <span className="font-semibold text-red-700">Mandatory</span>
                    )}
                    <span className="font-mono">{selectedReq.sourceCitation}</span>
                  </div>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {selectedReq.requirementText}
                </p>
              </div>

              {/* Generation & Editor Controls Toolbar */}
              <div className="px-5 py-2.5 border-b border-slate-200/80 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <SelectField
                    ariaLabel="Draft tone"
                    size="xs"
                    value={tone}
                    onChange={(v) => setTone(v as DraftTone)}
                    options={[
                      { value: 'formal_clinical', label: 'Tone: Formal Compliance' },
                      { value: 'executive_concise', label: 'Tone: Executive Concise' },
                      { value: 'technical_detailed', label: 'Tone: Technical Detailed' },
                    ]}
                  />
                  <SelectField
                    ariaLabel="Draft length"
                    size="xs"
                    value={length}
                    onChange={(v) => setLength(v as DraftLength)}
                    options={[
                      { value: 'short', label: 'Length: Concise' },
                      { value: 'standard', label: 'Length: Standard' },
                      { value: 'comprehensive', label: 'Length: Comprehensive' },
                    ]}
                  />
                  <Button
                    variant="primary"
                    size="xs"
                    loading={isGenerating}
                    iconLeft={<Sparkles className="w-3.5 h-3.5" />}
                    onClick={() => void onGenerateDraft(selectedReq, { tone, length })}
                  >
                    {activeDraft ? 'Regenerate Draft' : 'Generate Cited Draft'}
                  </Button>
                </div>

                {activeDraft && (
                  <div className="flex items-center gap-2">
                    {activeDraft.versions.length > 1 && (
                      <Button
                        variant={showDiff ? 'subtle' : 'ghost'}
                        size="xs"
                        iconLeft={<GitCompare className="w-3.5 h-3.5" />}
                        onClick={() => setShowDiff((v) => !v)}
                      >
                        {showDiff ? 'Hide Diff' : `Diff v${activeDraft.currentVersion}`}
                      </Button>
                    )}
                    <span className="text-[11px] font-mono text-slate-400">
                      v{activeDraft.currentVersion}
                    </span>
                  </div>
                )}
              </div>

              {!activeDraft ? (
                <div className="p-8">
                  <EmptyState
                    compact
                    icon={<Sparkles className="w-5 h-5" />}
                    title="No response drafted yet"
                    description="Generate a grounded draft strictly citing active Knowledge Base documents. Missing evidence triggers an explicit gap notice."
                    action={
                      <Button
                        variant="primary"
                        size="sm"
                        loading={isGenerating}
                        iconLeft={<Sparkles className="w-3.5 h-3.5" />}
                        onClick={() => void onGenerateDraft(selectedReq, { tone, length })}
                      >
                        Generate Cited Draft
                      </Button>
                    }
                  />
                </div>
              ) : (
                <div className="p-5 space-y-4">
                  {/* Provenance & State Differentiation Strip (AI vs Human Edited vs Gap Notice) */}
                  {activeDraft.isGapNotice ? (
                    <div className="bg-amber-50 border border-amber-200 rounded-md px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-amber-950">
                      <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                      <div>
                        <p className="font-semibold">Evidence Gap Notice</p>
                        <p className="text-amber-800 mt-0.5">
                          {activeDraft.gapNoticeReason ||
                            'Insufficient verified Knowledge Base sources. Upload authoritative evidence before approving.'}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs px-3 py-2 rounded-md bg-slate-50 border border-slate-200/80">
                      <div className="flex items-center gap-2">
                        <StatusIndicator
                          label={draftStatusTone(activeDraft.status).label}
                          tone={draftStatusTone(activeDraft.status).tone}
                        />
                        <span className="text-slate-300" aria-hidden="true">·</span>
                        <span className="text-slate-600">
                          {activeDraft.currentVersion === 1
                            ? 'AI-generated initial draft (citations grounded)'
                            : `Human-edited revision v${activeDraft.currentVersion}`}
                        </span>
                      </div>
                      <span className="text-[11px] font-mono text-slate-500">
                        {activeDraft.citations.length} source{activeDraft.citations.length === 1 ? '' : 's'} cited
                      </span>
                    </div>
                  )}

                  {activeDraft.approvalInvalidatedReason && (
                    <div className="bg-amber-50 border border-amber-200 rounded-md px-3 py-2 text-xs text-amber-900">
                      Previous approval invalidated: {activeDraft.approvalInvalidatedReason}
                    </div>
                  )}

                  {/* Optional Inline Diff View */}
                  {showDiff && diffLines.length > 0 && (
                    <div className="border border-slate-200 rounded-md overflow-hidden text-xs font-mono">
                      <div className="px-3 py-1.5 bg-slate-50 border-b border-slate-200 text-[11px] text-slate-600">
                        Comparing v{activeDraft.currentVersion - 1} → v{activeDraft.currentVersion}
                      </div>
                      <div className="p-2.5 space-y-0.5 max-h-44 overflow-y-auto bg-white">
                        {diffLines.map((line, i) => (
                          <div
                            key={i}
                            className={`px-2 py-0.5 rounded ${
                              line.type === 'added'
                                ? 'bg-emerald-50 text-emerald-900'
                                : line.type === 'removed'
                                  ? 'bg-red-50 text-red-900 line-through'
                                  : 'text-slate-600'
                            }`}
                          >
                            <span className="mr-2 select-none opacity-60">
                              {line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '}
                            </span>
                            {line.text}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Distraction-Free Document Editor */}
                  <div className="space-y-2">
                    <textarea
                      aria-label="Response draft editor"
                      rows={13}
                      value={editorText}
                      onChange={(e) => setEditorText(e.target.value)}
                      className="w-full p-4 text-[13px] leading-relaxed text-slate-900 bg-white border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e] resize-y"
                    />

                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <input
                        type="text"
                        value={changeNote}
                        onChange={(e) => setChangeNote(e.target.value)}
                        placeholder="Optional revision note (e.g., Clarified HIPAA BAA turnaround SLA)..."
                        aria-label="Revision note"
                        className="flex-1 h-8 px-3 text-xs bg-white border border-slate-300 rounded-md focus:border-[#0f766e]"
                      />
                      <div className="flex items-center gap-2 shrink-0">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={!isDirty}
                          loading={savingEdit}
                          iconLeft={<Save className="w-3.5 h-3.5" />}
                          onClick={() => void handleSave()}
                        >
                          Save Revision
                        </Button>
                        {(activeDraft.status === 'draft' ||
                          activeDraft.status === 'changes_requested') && (
                          <Button
                            variant="primary"
                            size="sm"
                            loading={transitioning}
                            iconLeft={<Send className="w-3.5 h-3.5" />}
                            onClick={() => void handleDecision('submit_for_review')}
                          >
                            Submit for Review
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Second-Pass Claim Checker Inline Strip */}
                  <div className="border border-slate-200/90 rounded-md overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setShowClaims((v) => !v)}
                      className="w-full px-3.5 py-2.5 bg-slate-50/70 flex items-center justify-between text-xs cursor-pointer hover:bg-slate-50"
                    >
                      <span className="inline-flex items-center gap-2 font-semibold text-slate-800">
                        {activeDraft.claimCheckPassed ? (
                          <ShieldCheck className="w-4 h-4 text-emerald-600" />
                        ) : (
                          <ShieldAlert className="w-4 h-4 text-amber-600" />
                        )}
                        Second-Pass Claim Verification
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-slate-600">
                        {activeDraft.claimCheckPassed
                          ? `All ${activeDraft.claims.length} claims supported`
                          : `${activeDraft.unsupportedClaimCount} unverified claim${activeDraft.unsupportedClaimCount === 1 ? '' : 's'}`}
                      </span>
                    </button>

                    {showClaims && activeDraft.claims.length > 0 && (
                      <ul className="divide-y divide-slate-100 max-h-48 overflow-y-auto text-xs bg-white">
                        {activeDraft.claims.map((claim) => (
                          <li
                            key={claim.sentenceIndex}
                            className="px-3.5 py-2 flex items-start justify-between gap-3"
                          >
                            <div className="min-w-0">
                              <p className="text-slate-700 leading-snug">{claim.claimText}</p>
                              {!claim.supported && claim.issueNote && (
                                <p className="text-[11px] text-amber-700 mt-0.5">{claim.issueNote}</p>
                              )}
                            </div>
                            <StatusIndicator
                              label={claim.supported ? 'Cited' : 'Verify'}
                              tone={claim.supported ? 'success' : 'warning'}
                              icon={claim.supported ? 'check' : 'warn'}
                            />
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}
            </section>
          )}

          {/* RIGHT ZONE: CONTEXTUAL INSPECTOR (Evidence · Approvals · Comments) */}
          <aside className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
            <div className="p-2.5 border-b border-slate-200/80">
              <SegmentedControl
                ariaLabel="Draft inspector panel"
                value={inspectorTab}
                onChange={setInspectorTab}
                className="w-full grid grid-cols-3"
                options={[
                  { value: 'evidence', label: 'Evidence', count: activeDraft?.citations.length ?? 0 },
                  { value: 'approvals', label: 'Sign-Off', count: activeApprovals.length },
                  { value: 'comments', label: 'Notes', count: activeDraft?.comments.length ?? 0 },
                ]}
              />
            </div>

            <div className="p-4 max-h-[600px] overflow-y-auto">
              {!activeDraft ? (
                <p className="text-xs text-slate-500 text-center py-6">
                  Generate a draft to inspect cited sources, sign-off status, and review comments.
                </p>
              ) : inspectorTab === 'evidence' ? (
                <div className="space-y-3">
                  {activeDraft.status === 'approved' && !activeDraft.promotedToKbDocId && (
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={promoting}
                      iconLeft={<BookmarkPlus className="w-3.5 h-3.5" />}
                      onClick={() => void handlePromote()}
                      className="w-full"
                    >
                      Promote Answer to Knowledge Base
                    </Button>
                  )}

                  {activeDraft.promotedToKbDocId && (
                    <div className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md px-3 py-2 flex items-center justify-between">
                      <span>Promoted to Knowledge Base</span>
                      <button
                        type="button"
                        onClick={onGoToKb}
                        className="font-semibold underline cursor-pointer"
                      >
                        View
                      </button>
                    </div>
                  )}

                  {activeDraft.citations.length === 0 ? (
                    <div className="text-xs text-slate-500 text-center py-6 space-y-2">
                      <p>No Knowledge Base citations attached to this draft.</p>
                      <Button variant="secondary" size="xs" onClick={onGoToKb}>
                        Open Knowledge Base
                      </Button>
                    </div>
                  ) : (
                    activeDraft.citations.map((cit, i) => (
                      <div
                        key={`${cit.chunkId}-${i}`}
                        className="border border-slate-200/80 rounded-md p-3 space-y-1.5 text-xs bg-slate-50/40"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <p className="font-semibold text-slate-900 leading-snug">
                            {cit.kbDocTitle}
                          </p>
                          <span className="font-mono text-[10px] text-slate-500 shrink-0">
                            v{cit.versionNumber} · p.{cit.pageNumber}
                          </span>
                        </div>
                        {cit.sectionHeading && (
                          <p className="text-[11px] font-mono text-[#0f766e] truncate">
                            {cit.sectionHeading}
                          </p>
                        )}
                        <p className="text-[11px] text-slate-600 leading-relaxed line-clamp-4">
                          {cit.excerpt}
                        </p>
                      </div>
                    ))
                  )}
                </div>
              ) : inspectorTab === 'approvals' ? (
                <div className="space-y-4 text-xs">
                  <div className="bg-slate-50 border border-slate-200/80 rounded-md p-3 flex items-center justify-between">
                    <span className="text-slate-600 font-medium">
                      {activeDraft.requiresDualSignOff ? 'Dual Sign-Off Required' : 'Single Sign-Off'}
                    </span>
                    <span className="font-mono font-semibold text-slate-900 tabular-nums">
                      {activeApprovals.length} / {activeDraft.requiresDualSignOff ? 2 : 1}
                    </span>
                  </div>

                  {workflowError && (
                    <p
                      role="alert"
                      className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-md p-2.5"
                    >
                      {workflowError}
                    </p>
                  )}

                  {activeDraft.status === 'in_review' && (
                    <div className="space-y-2.5">
                      <textarea
                        rows={2}
                        value={decisionComment}
                        onChange={(e) => setDecisionComment(e.target.value)}
                        placeholder="Approval note or required revision rationale..."
                        aria-label="Approval decision note"
                        className="w-full p-2.5 text-xs border border-slate-300 rounded-md"
                      />
                      <div className="grid grid-cols-1 gap-1.5">
                        <Button
                          variant="primary"
                          size="sm"
                          loading={transitioning}
                          iconLeft={<CheckCircle2 className="w-3.5 h-3.5" />}
                          onClick={() => void handleDecision('approved')}
                          className="w-full"
                        >
                          Approve Draft
                        </Button>
                        <div className="grid grid-cols-2 gap-1.5">
                          <Button
                            variant="secondary"
                            size="xs"
                            loading={transitioning}
                            onClick={() => void handleDecision('changes_requested')}
                          >
                            Request Changes
                          </Button>
                          <Button
                            variant="ghost"
                            size="xs"
                            loading={transitioning}
                            iconLeft={<XCircle className="w-3.5 h-3.5" />}
                            onClick={() => void handleDecision('rejected')}
                            className="text-red-700 hover:bg-red-50"
                          >
                            Reject
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Approval Audit Trail */}
                  <div className="space-y-2 pt-2 border-t border-slate-100">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                      Decision History
                    </p>
                    {activeDraft.approvals.length === 0 ? (
                      <p className="text-slate-500">No sign-off decisions recorded yet.</p>
                    ) : (
                      <ul className="space-y-2">
                        {activeDraft.approvals.map((ap, i) => (
                          <li
                            key={`${ap.approverUid}-${i}`}
                            className="border border-slate-200/80 rounded-md p-2.5 space-y-1"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-slate-900 truncate">
                                {ap.approverName}
                              </span>
                              <StatusIndicator
                                label={ap.decision.replace('_', ' ')}
                                tone={
                                  ap.decision === 'approved'
                                    ? 'success'
                                    : ap.decision === 'rejected'
                                      ? 'danger'
                                      : 'warning'
                                }
                              />
                            </div>
                            {ap.comment && <p className="text-[11px] text-slate-600">{ap.comment}</p>}
                            <p className="text-[10px] font-mono text-slate-400">
                              {ap.decidedAt.slice(0, 16).replace('T', ' ')}
                              {ap.invalidatedAt ? ' · invalidated' : ''}
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ) : (
                <div className="space-y-3 text-xs">
                  <form onSubmit={(e) => void handleCommentSubmit(e)} className="space-y-2">
                    <textarea
                      rows={2}
                      value={commentBody}
                      onChange={(e) => setCommentBody(e.target.value)}
                      placeholder="Add an internal SME review note..."
                      aria-label="Review comment"
                      className="w-full p-2.5 text-xs border border-slate-300 rounded-md"
                    />
                    <Button
                      type="submit"
                      variant="secondary"
                      size="xs"
                      loading={postingComment}
                      disabled={!commentBody.trim()}
                      iconLeft={<MessageSquare className="w-3.5 h-3.5" />}
                      className="w-full"
                    >
                      Post Comment
                    </Button>
                  </form>

                  <div className="space-y-2 pt-2 border-t border-slate-100">
                    {activeDraft.comments.length === 0 ? (
                      <p className="text-slate-500 text-center py-4">No review notes yet.</p>
                    ) : (
                      activeDraft.comments.map((c) => (
                        <div
                          key={c.id}
                          className="border border-slate-200/80 rounded-md p-2.5 space-y-1"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-slate-900">{c.authorName}</span>
                            <span className="text-[10px] font-mono text-slate-400">
                              {c.createdAt.slice(0, 10)}
                            </span>
                          </div>
                          <p className="text-slate-700 leading-relaxed">{c.body}</p>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
};
