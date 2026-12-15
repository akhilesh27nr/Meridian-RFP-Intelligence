import React, { useEffect, useState } from 'react';
import {
  BarChart3,
  BookOpen,
  Building2,
  CheckSquare,
  ChevronDown,
  FileSearch,
  History,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PenTool,
  Plus,
  Search,
  Settings,
  Users,
  X,
} from 'lucide-react';
import type { PublicClientConfig } from '../lib/authClient';
import type { Organization } from '../types/domain';
import type { WorkspaceTab } from './ui/CommandPalette';
import { MeridianLogo } from './ui/MeridianLogo';
import { DropdownMenu } from './ui/Overlays';
import { Button, IconButton } from './ui/primitives';

export interface MembershipOption {
  orgId: string;
  orgName: string;
  role: string;
  department: string;
}

export interface NavCounts {
  rfps: number;
  kbDocs: number;
  openClarifications: number;
  pendingApprovals: number;
}

interface AppShellProps {
  activeTab: WorkspaceTab;
  onSelectTab: (tab: WorkspaceTab) => void;
  organization: Organization;
  activeRfpTitle?: string | null;
  memberships: MembershipOption[];
  activeOrgId: string;
  onSwitchOrg: (orgId: string) => void;
  userDisplayName: string;
  userEmail: string;
  userRole: string;
  isCloudMode: boolean;
  publicConfig: PublicClientConfig;
  navCounts: NavCounts;
  onOpenCommandPalette: () => void;
  onOpenUploadRfp: () => void;
  onSignOut: () => void;
  onExitPreview: () => void;
  children: React.ReactNode;
}

interface NavGroup {
  label: string;
  items: {
    id: WorkspaceTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: number;
  }[];
}

const TAB_BREADCRUMB_GROUP: Record<WorkspaceTab, { group: string; label: string }> = {
  overview: { group: 'Workspace', label: 'Overview' },
  rfps: { group: 'Workspace', label: 'RFP Workbench' },
  kb: { group: 'Workspace', label: 'Knowledge Base' },
  search: { group: 'Workspace', label: 'Hybrid Search' },
  drafting: { group: 'Management', label: 'Response Drafts' },
  clarifications: { group: 'Management', label: 'Clarifications' },
  approvals: { group: 'Management', label: 'Approvals' },
  analytics: { group: 'Management', label: 'Analytics' },
  team: { group: 'Administration', label: 'Team & Access' },
  audit: { group: 'Administration', label: 'Audit Log' },
  settings: { group: 'Administration', label: 'Settings' },
};

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'M';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export const AppShell: React.FC<AppShellProps> = ({
  activeTab,
  onSelectTab,
  organization,
  activeRfpTitle,
  memberships,
  activeOrgId,
  onSwitchOrg,
  userDisplayName,
  userEmail,
  userRole,
  isCloudMode,
  publicConfig,
  navCounts,
  onOpenCommandPalette,
  onOpenUploadRfp,
  onSignOut,
  onExitPreview,
  children,
}) => {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        onOpenCommandPalette();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onOpenCommandPalette]);

  const navGroups: NavGroup[] = [
    {
      label: 'Workspace',
      items: [
        { id: 'overview', label: 'Overview', icon: LayoutDashboard },
        { id: 'rfps', label: 'RFP Workbench', icon: FileSearch, badge: navCounts.rfps || undefined },
        { id: 'kb', label: 'Knowledge Base', icon: BookOpen, badge: navCounts.kbDocs || undefined },
        { id: 'search', label: 'Search', icon: Search },
      ],
    },
    {
      label: 'Management',
      items: [
        { id: 'drafting', label: 'Response Drafts', icon: PenTool },
        {
          id: 'clarifications',
          label: 'Clarifications',
          icon: MessageSquare,
          badge: navCounts.openClarifications || undefined,
        },
        {
          id: 'approvals',
          label: 'Approvals',
          icon: CheckSquare,
          badge: navCounts.pendingApprovals || undefined,
        },
        { id: 'analytics', label: 'Analytics', icon: BarChart3 },
      ],
    },
    {
      label: 'Administration',
      items: [
        { id: 'team', label: 'Team & Access', icon: Users },
        { id: 'audit', label: 'Audit Log', icon: History },
        { id: 'settings', label: 'Settings', icon: Settings },
      ],
    },
  ];

  const breadcrumb = TAB_BREADCRUMB_GROUP[activeTab];
  const showRfpInBreadcrumb =
    Boolean(activeRfpTitle) &&
    (activeTab === 'rfps' ||
      activeTab === 'drafting' ||
      activeTab === 'clarifications' ||
      activeTab === 'approvals');

  const renderSidebarBody = (collapsed: boolean, isMobile = false) => (
    <div className="flex flex-col h-full bg-[#fbfcfd] border-r border-slate-200/90 select-none">
      {/* Brand Header */}
      <div
        className={`h-14 flex items-center border-b border-slate-200/80 shrink-0 ${
          collapsed ? 'justify-center px-2' : 'justify-between px-4'
        }`}
      >
        <MeridianLogo compact={collapsed} />
        {isMobile ? (
          <IconButton label="Close navigation" onClick={() => setMobileNavOpen(false)} size="xs">
            <X className="w-4 h-4" />
          </IconButton>
        ) : !collapsed ? (
          <IconButton
            label="Collapse sidebar"
            onClick={() => setSidebarCollapsed(true)}
            size="xs"
            className="text-slate-400"
          >
            <PanelLeftClose className="w-4 h-4" />
          </IconButton>
        ) : null}
      </div>

      {/* Organization / Workspace Switcher */}
      {!collapsed && (
        <div className="px-3 py-2.5 border-b border-slate-200/70 shrink-0">
          {memberships.length > 1 ? (
            <div className="relative">
              <Building2
                className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <select
                aria-label="Switch organization workspace"
                value={activeOrgId}
                onChange={(e) => onSwitchOrg(e.target.value)}
                className="w-full h-8 pl-8 pr-7 text-xs font-medium text-slate-800 bg-white border border-slate-200 rounded-md hover:border-slate-300 appearance-none cursor-pointer truncate"
              >
                {memberships.map((m) => (
                  <option key={m.orgId} value={m.orgId}>
                    {m.orgName} ({m.role})
                  </option>
                ))}
              </select>
              <ChevronDown
                className="w-3.5 h-3.5 text-slate-400 absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
            </div>
          ) : (
            <div className="flex items-center gap-2 px-2 py-1 rounded-md bg-white border border-slate-200/80">
              <Building2 className="w-3.5 h-3.5 text-[#0f766e] shrink-0" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-slate-800 truncate">{organization.name}</p>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Navigation Sections */}
      <nav aria-label="Primary navigation" className="flex-1 overflow-y-auto px-2.5 py-3 space-y-5">
        {navGroups.map((group) => (
          <div key={group.label}>
            {!collapsed && (
              <p className="px-2.5 mb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-slate-400">
                {group.label}
              </p>
            )}
            <ul className="space-y-0.5">
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      title={collapsed ? item.label : undefined}
                      aria-current={active ? 'page' : undefined}
                      onClick={() => {
                        onSelectTab(item.id);
                        setMobileNavOpen(false);
                      }}
                      className={`w-full flex items-center rounded-md text-[13px] transition-colors duration-150 cursor-pointer whitespace-nowrap ${
                        collapsed
                          ? 'justify-center h-9 px-0'
                          : 'justify-between gap-2.5 px-2.5 h-8'
                      } ${
                        active
                          ? 'bg-[#f0fdfa] text-[#0f766e] font-semibold shadow-[inset_0_0_0_1px_rgba(15,118,110,0.16)]'
                          : 'text-slate-600 font-medium hover:bg-slate-100/90 hover:text-slate-900'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <Icon
                          className={`w-4 h-4 shrink-0 ${
                            active ? 'text-[#0f766e]' : 'text-slate-400'
                          }`}
                        />
                        {!collapsed && <span className="truncate">{item.label}</span>}
                      </span>
                      {!collapsed && typeof item.badge === 'number' && item.badge > 0 && (
                        <span
                          className={`text-[11px] font-mono tabular-nums ${
                            active ? 'text-[#0f766e]' : 'text-slate-400'
                          }`}
                        >
                          {item.badge}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      {/* Bottom Profile & Collapse */}
      <div className="p-2.5 border-t border-slate-200/80 shrink-0">
        {collapsed ? (
          <div className="flex flex-col items-center gap-2">
            <IconButton
              label="Expand sidebar"
              onClick={() => setSidebarCollapsed(false)}
              size="xs"
            >
              <PanelLeftOpen className="w-4 h-4" />
            </IconButton>
            <IconButton
              label={isCloudMode ? 'Sign out' : 'Exit preview'}
              onClick={isCloudMode ? onSignOut : onExitPreview}
              size="xs"
            >
              <LogOut className="w-4 h-4" />
            </IconButton>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-md hover:bg-slate-100/80 transition-colors">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-7 h-7 rounded-md bg-slate-900 text-white text-[11px] font-semibold flex items-center justify-center shrink-0">
                {getInitials(userDisplayName)}
              </div>
              <div className="min-w-0">
                <p className="text-xs font-medium text-slate-900 truncate">{userDisplayName}</p>
                <p className="text-[11px] text-slate-500 truncate capitalize">
                  {isCloudMode ? userRole : 'Preview Mode'}
                </p>
              </div>
            </div>
            <IconButton
              label={isCloudMode ? 'Sign out' : 'View service status'}
              onClick={isCloudMode ? onSignOut : onExitPreview}
              size="xs"
            >
              <LogOut className="w-3.5 h-3.5" />
            </IconButton>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-[#f7f8f9] text-slate-900">
      {/* Desktop Sidebar */}
      <aside
        className={`hidden lg:block shrink-0 sticky top-0 h-screen transition-[width] duration-200 ${
          sidebarCollapsed ? 'w-[60px]' : 'w-[240px]'
        }`}
      >
        {renderSidebarBody(sidebarCollapsed)}
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-50 lg:hidden flex bg-slate-950/35 backdrop-blur-[1px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setMobileNavOpen(false);
          }}
        >
          <aside className="w-[264px] max-w-[85vw] h-full shadow-2xl">
            {renderSidebarBody(false, true)}
          </aside>
        </div>
      )}

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Context Bar */}
        <header className="h-14 bg-white border-b border-slate-200/90 px-4 lg:px-6 flex items-center justify-between gap-3 sticky top-0 z-30">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden inline-flex items-center justify-center w-8 h-8 rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 shrink-0"
            >
              <Menu className="w-4 h-4" />
            </button>

            <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-xs min-w-0">
              <span className="text-slate-400 hidden sm:inline whitespace-nowrap">
                {breadcrumb.group}
              </span>
              <span className="text-slate-300 hidden sm:inline" aria-hidden="true">
                /
              </span>
              <span className="font-semibold text-slate-900 whitespace-nowrap">
                {breadcrumb.label}
              </span>
              {showRfpInBreadcrumb && activeRfpTitle && (
                <>
                  <span className="text-slate-300 hidden md:inline" aria-hidden="true">
                    /
                  </span>
                  <span className="text-slate-500 truncate max-w-[220px] xl:max-w-[340px] hidden md:inline">
                    {activeRfpTitle}
                  </span>
                </>
              )}
            </nav>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {/* Global Command Search Trigger */}
            <button
              type="button"
              onClick={onOpenCommandPalette}
              className="inline-flex items-center gap-2 h-8 px-2.5 sm:w-56 md:w-64 justify-between rounded-md bg-slate-50 border border-slate-200/90 text-xs text-slate-500 hover:bg-white hover:border-slate-300 hover:text-slate-700 transition-colors cursor-pointer"
            >
              <span className="inline-flex items-center gap-2 truncate">
                <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline truncate">Search workspace...</span>
              </span>
              <kbd className="hidden sm:inline-block text-[10px] font-mono text-slate-400 bg-white border border-slate-200 rounded px-1.5 py-0.5 leading-none">
                ⌘K
              </kbd>
            </button>

            <Button
              variant="primary"
              size="sm"
              iconLeft={<Plus className="w-3.5 h-3.5" />}
              onClick={onOpenUploadRfp}
            >
              <span className="hidden sm:inline">Upload RFP</span>
              <span className="sm:hidden">Upload</span>
            </Button>

            <DropdownMenu
              trigger={
                <button
                  type="button"
                  aria-label="Account menu"
                  className="hidden sm:inline-flex items-center justify-center w-8 h-8 rounded-md bg-slate-100 text-slate-700 text-xs font-semibold hover:bg-slate-200/80 transition-colors cursor-pointer"
                >
                  {getInitials(userDisplayName)}
                </button>
              }
              items={[
                {
                  label: `${userDisplayName} (${userEmail || userRole})`,
                  onClick: () => onSelectTab('settings'),
                },
                {
                  label: 'Workspace Settings',
                  icon: <Settings className="w-3.5 h-3.5" />,
                  onClick: () => onSelectTab('settings'),
                },
                {
                  label: isCloudMode ? 'Sign Out' : 'Service Status & Sign In',
                  icon: <LogOut className="w-3.5 h-3.5" />,
                  onClick: isCloudMode ? onSignOut : onExitPreview,
                  danger: isCloudMode,
                },
              ]}
            />
          </div>
        </header>

        {/* Honest Preview Runtime Bar (compact single-line, zero bloat) */}
        {!isCloudMode && !publicConfig.databaseConfigured && (
          <div className="bg-amber-50/90 border-b border-amber-200/80 px-4 lg:px-6 py-2 text-xs text-amber-950 flex items-center justify-between gap-3">
            <p className="truncate">
              <span className="font-semibold">Preview Shell</span>
              <span className="text-amber-800 ml-1.5">
                PostgreSQL, Local Auth &amp; Ollama are unavailable in AI Studio preview — data is not persisted here.
              </span>
            </p>
            <button
              type="button"
              onClick={onExitPreview}
              className="text-xs font-medium text-[#0f766e] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              Self-Host Setup
            </button>
          </div>
        )}

        {/* Workspace Viewport */}
        <main className="flex-1 w-full max-w-[1440px] mx-auto px-4 lg:px-6 py-5">
          {children}
        </main>
      </div>
    </div>
  );
};
