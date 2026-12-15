import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  BarChart3,
  BookOpen,
  CheckSquare,
  FileSearch,
  FileText,
  History,
  LayoutDashboard,
  MessageSquare,
  PenTool,
  Plus,
  Search,
  Settings,
  Users,
} from 'lucide-react';
import type { KbDocument, RfpDocument, RfpRequirement } from '../../types/domain';

export type WorkspaceTab =
  | 'overview'
  | 'rfps'
  | 'kb'
  | 'search'
  | 'drafting'
  | 'clarifications'
  | 'approvals'
  | 'analytics'
  | 'team'
  | 'audit'
  | 'settings';

interface CommandItem {
  id: string;
  group: 'Navigation' | 'Actions' | 'RFPs' | 'Requirements' | 'Knowledge Base';
  title: string;
  subtitle?: string;
  icon: React.ReactNode;
  onSelect: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (tab: WorkspaceTab) => void;
  onOpenUploadRfp: () => void;
  onSelectRfp: (rfpId: string) => void;
  onRunSearchQuery: (query: string) => void;
  rfps: RfpDocument[];
  requirements: RfpRequirement[];
  kbDocuments: KbDocument[];
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onClose,
  onNavigate,
  onOpenUploadRfp,
  onSelectRfp,
  onRunSearchQuery,
  rfps,
  requirements,
  kbDocuments,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const allItems = useMemo<CommandItem[]>(() => {
    const navItems: CommandItem[] = [
      {
        id: 'nav-overview',
        group: 'Navigation',
        title: 'Overview',
        subtitle: 'Operational summary & active bids',
        icon: <LayoutDashboard className="w-4 h-4" />,
        onSelect: () => onNavigate('overview'),
      },
      {
        id: 'nav-rfps',
        group: 'Navigation',
        title: 'RFP Workbench',
        subtitle: 'Requirements grid, source sections & ingestion',
        icon: <FileSearch className="w-4 h-4" />,
        onSelect: () => onNavigate('rfps'),
      },
      {
        id: 'nav-kb',
        group: 'Navigation',
        title: 'Knowledge Base',
        subtitle: 'Policies, SOC 2 artifacts & approved content',
        icon: <BookOpen className="w-4 h-4" />,
        onSelect: () => onNavigate('kb'),
      },
      {
        id: 'nav-search',
        group: 'Navigation',
        title: 'Hybrid Search',
        subtitle: 'Lexical & semantic citation research',
        icon: <Search className="w-4 h-4" />,
        onSelect: () => onNavigate('search'),
      },
      {
        id: 'nav-drafting',
        group: 'Navigation',
        title: 'Response Drafts',
        subtitle: 'Drafting studio, citations & claim checks',
        icon: <PenTool className="w-4 h-4" />,
        onSelect: () => onNavigate('drafting'),
      },
      {
        id: 'nav-clarifications',
        group: 'Navigation',
        title: 'Clarifications',
        subtitle: 'Buyer Q&A register & issuer answers',
        icon: <MessageSquare className="w-4 h-4" />,
        onSelect: () => onNavigate('clarifications'),
      },
      {
        id: 'nav-approvals',
        group: 'Navigation',
        title: 'Approvals & Export Gate',
        subtitle: 'Dual sign-off queue & compliance export',
        icon: <CheckSquare className="w-4 h-4" />,
        onSelect: () => onNavigate('approvals'),
      },
      {
        id: 'nav-analytics',
        group: 'Navigation',
        title: 'Analytics',
        subtitle: 'Coverage, bottlenecks & bid readiness',
        icon: <BarChart3 className="w-4 h-4" />,
        onSelect: () => onNavigate('analytics'),
      },
      {
        id: 'nav-team',
        group: 'Navigation',
        title: 'Team & Access',
        subtitle: 'Members, roles & invitations',
        icon: <Users className="w-4 h-4" />,
        onSelect: () => onNavigate('team'),
      },
      {
        id: 'nav-audit',
        group: 'Navigation',
        title: 'Audit Log',
        subtitle: 'Tamper-evident hash-chained activity',
        icon: <History className="w-4 h-4" />,
        onSelect: () => onNavigate('audit'),
      },
      {
        id: 'nav-settings',
        group: 'Navigation',
        title: 'Settings',
        subtitle: 'Organization, PHI policy, AI & jobs',
        icon: <Settings className="w-4 h-4" />,
        onSelect: () => onNavigate('settings'),
      },
    ];

    const actionItems: CommandItem[] = [
      {
        id: 'act-upload-rfp',
        group: 'Actions',
        title: 'Upload / Ingest New RFP',
        subtitle: 'Parse PDF, DOCX, XLSX, or pasted solicitation text',
        icon: <Plus className="w-4 h-4" />,
        onSelect: () => onOpenUploadRfp(),
      },
    ];

    const rfpItems: CommandItem[] = rfps.slice(0, 8).map((r) => ({
      id: `rfp-${r.id}`,
      group: 'RFPs',
      title: r.title,
      subtitle: `${r.issuerName} · ${r.requirementCount} requirements`,
      icon: <FileText className="w-4 h-4" />,
      onSelect: () => {
        onSelectRfp(r.id);
        onNavigate('rfps');
      },
    }));

    const reqItems: CommandItem[] = requirements.slice(0, 30).map((req) => ({
      id: `req-${req.id}`,
      group: 'Requirements',
      title: `${req.requirementCode} — ${req.title}`,
      subtitle: `${req.category} · ${req.assignedDepartment}`,
      icon: <FileSearch className="w-4 h-4" />,
      onSelect: () => onNavigate('rfps'),
    }));

    const kbItems: CommandItem[] = kbDocuments.slice(0, 12).map((doc) => ({
      id: `kb-${doc.id}`,
      group: 'Knowledge Base',
      title: doc.title,
      subtitle: `${doc.department} · v${doc.currentVersion} · ${doc.docType}`,
      icon: <BookOpen className="w-4 h-4" />,
      onSelect: () => onNavigate('kb'),
    }));

    return [...actionItems, ...navItems, ...rfpItems, ...reqItems, ...kbItems];
  }, [rfps, requirements, kbDocuments, onNavigate, onOpenUploadRfp, onSelectRfp]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems.slice(0, 14);
    const matches = allItems.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        (item.subtitle?.toLowerCase().includes(q) ?? false) ||
        item.group.toLowerCase().includes(q),
    );
    if (q.length >= 2) {
      matches.push({
        id: 'act-hybrid-search',
        group: 'Actions',
        title: `Search Knowledge Base for "${query.trim()}"`,
        subtitle: 'Open Hybrid Search with this query',
        icon: <Search className="w-4 h-4" />,
        onSelect: () => onRunSearchQuery(query.trim()),
      });
    }
    return matches.slice(0, 14);
  }, [allItems, query, onRunSearchQuery]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((prev) => (filtered.length > 0 ? (prev + 1) % filtered.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((prev) =>
          filtered.length > 0 ? (prev - 1 + filtered.length) % filtered.length : 0,
        );
      } else if (e.key === 'Enter' && filtered[activeIndex]) {
        e.preventDefault();
        filtered[activeIndex].onSelect();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, filtered, activeIndex, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[60] bg-slate-950/40 backdrop-blur-[1px] flex items-start justify-center pt-[12vh] px-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="w-full max-w-xl bg-white border border-slate-200 rounded-lg shadow-2xl overflow-hidden"
      >
        <div className="flex items-center gap-2.5 px-4 h-12 border-b border-slate-200">
          <Search className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to a module, RFP, requirement, or search knowledge base..."
            className="flex-1 text-sm text-slate-900 placeholder:text-slate-400 bg-transparent focus:outline-none"
          />
          <kbd className="text-[10px] font-mono text-slate-400 border border-slate-200 rounded px-1.5 py-0.5">
            ESC
          </kbd>
        </div>

        <div className="max-h-[360px] overflow-y-auto py-1.5">
          {filtered.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-slate-500">
              No matching commands, RFPs, or documents.
            </div>
          ) : (
            filtered.map((item, idx) => {
              const selected = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    item.onSelect();
                    onClose();
                  }}
                  className={`w-full flex items-center justify-between gap-3 px-4 py-2 text-left transition-colors cursor-pointer ${
                    selected ? 'bg-[#f0fdfa] text-slate-900' : 'text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span className={selected ? 'text-[#0f766e]' : 'text-slate-400'}>
                      {item.icon}
                    </span>
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-slate-900 truncate">{item.title}</p>
                      {item.subtitle && (
                        <p className="text-[11px] text-slate-500 truncate">{item.subtitle}</p>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[10px] uppercase tracking-wider text-slate-400 font-medium">
                      {item.group}
                    </span>
                    {selected && <ArrowRight className="w-3.5 h-3.5 text-[#0f766e]" />}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
