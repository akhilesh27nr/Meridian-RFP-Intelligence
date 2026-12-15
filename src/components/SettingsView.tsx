import React, { useEffect, useState } from 'react';
import {
  Activity,
  Building2,
  Cpu,
  RefreshCw,
  Save,
  Shield,
} from 'lucide-react';
import type { AiHealthStatus, PublicClientConfig } from '../lib/authClient';
import type { JobRecord, Organization, PhiPolicyMode } from '../types/domain';
import { useToast } from './ui/Overlays';
import {
  Button,
  EmptyState,
  PageHeader,
  SelectField,
  StatusIndicator,
} from './ui/primitives';

interface SettingsViewProps {
  organization: Organization;
  publicConfig: PublicClientConfig;
  aiStatus?: AiHealthStatus | null;
  jobs?: JobRecord[];
  onSaveOrgSettings: (
    updates: Pick<
      Organization,
      'name' | 'industry' | 'hipaaStrictMode' | 'retentionDays' | 'preferredModel' | 'phiPolicy'
    >,
  ) => Promise<void>;
  onRetryJob?: (jobId: string) => Promise<void>;
  onRefreshAiStatus?: () => Promise<void>;
  savingOrg: boolean;
}

type SettingsSection = 'organization' | 'compliance' | 'runtime' | 'jobs';

const LOCAL_OLLAMA_MODEL_OPTIONS = [
  'qwen2.5:7b-instruct',
  'llama3.1:8b',
  'mistral:7b-instruct',
  'phi4-mini',
];

export const SettingsView: React.FC<SettingsViewProps> = ({
  organization,
  publicConfig,
  aiStatus,
  jobs = [],
  onSaveOrgSettings,
  onRetryJob,
  onRefreshAiStatus,
  savingOrg,
}) => {
  const { notify } = useToast();
  const [section, setSection] = useState<SettingsSection>('organization');

  // Form state
  const [name, setName] = useState(organization.name);
  const [industry, setIndustry] = useState(organization.industry);
  const [phiPolicy, setPhiPolicy] = useState<PhiPolicyMode>(organization.phiPolicy ?? 'redact');
  const [hipaaStrictMode, setHipaaStrictMode] = useState(organization.hipaaStrictMode);
  const [retentionDays, setRetentionDays] = useState(organization.retentionDays);
  const [preferredModel, setPreferredModel] = useState(
    organization.preferredModel || publicConfig.ollamaChatModel || LOCAL_OLLAMA_MODEL_OPTIONS[0],
  );
  const [refreshingAi, setRefreshingAi] = useState(false);

  useEffect(() => {
    setName(organization.name);
    setIndustry(organization.industry);
    setPhiPolicy(organization.phiPolicy ?? 'redact');
    setHipaaStrictMode(organization.hipaaStrictMode);
    setRetentionDays(organization.retentionDays);
    setPreferredModel(
      organization.preferredModel || publicConfig.ollamaChatModel || LOCAL_OLLAMA_MODEL_OPTIONS[0],
    );
  }, [organization, publicConfig.ollamaChatModel]);

  const modelOptions = Array.from(
    new Set([
      ...LOCAL_OLLAMA_MODEL_OPTIONS,
      ...(aiStatus?.availableModels ?? []),
      preferredModel,
    ]),
  ).filter(Boolean);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSaveOrgSettings({
      name: name.trim() || organization.name,
      industry: industry.trim() || organization.industry,
      phiPolicy,
      hipaaStrictMode,
      retentionDays,
      preferredModel,
    });
    notify('Workspace settings saved');
  };

  const handleRefreshAi = async () => {
    if (!onRefreshAiStatus) return;
    setRefreshingAi(true);
    try {
      await onRefreshAiStatus();
      notify('AI health status refreshed', { tone: 'info' });
    } finally {
      setRefreshingAi(false);
    }
  };

  const navItems: { id: SettingsSection; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
    { id: 'organization', label: 'Organization', icon: Building2 },
    { id: 'compliance', label: 'PHI & Compliance', icon: Shield },
    { id: 'runtime', label: 'AI & Runtime', icon: Cpu },
    { id: 'jobs', label: 'Background Jobs', icon: Activity },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        title="Settings"
        meta={[organization.name, `Runtime: ${publicConfig.runtimeProfile}`]}
      />

      <div className="grid grid-cols-1 lg:grid-cols-[220px_1fr] gap-5 items-start">
        {/* Left Vertical Section Navigation */}
        <nav
          aria-label="Settings sections"
          className="bg-white border border-slate-200/90 rounded-lg p-2 flex lg:flex-col gap-1 overflow-x-auto"
        >
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={`flex items-center gap-2.5 px-3 py-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  active
                    ? 'bg-[#f0fdfa] text-[#0f766e] font-semibold'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Right Section Content */}
        <div className="min-w-0">
          {section === 'organization' && (
            <form
              onSubmit={(e) => void handleSave(e)}
              className="bg-white border border-slate-200/90 rounded-lg divide-y divide-slate-200/80"
            >
              <div className="px-5 py-4">
                <h2 className="text-sm font-semibold text-slate-900">Organization Profile</h2>
              </div>
              <div className="p-5 space-y-4 max-w-xl">
                <div>
                  <label htmlFor="settings-org-name" className="block text-xs font-medium text-slate-700 mb-1">
                    Organization Name
                  </label>
                  <input
                    id="settings-org-name"
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full h-9 px-3 text-sm border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e]"
                  />
                </div>
                <div>
                  <label htmlFor="settings-org-industry" className="block text-xs font-medium text-slate-700 mb-1">
                    Industry / Regulated Sector
                  </label>
                  <input
                    id="settings-org-industry"
                    type="text"
                    value={industry}
                    onChange={(e) => setIndustry(e.target.value)}
                    className="w-full h-9 px-3 text-sm border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e]"
                  />
                </div>
                <div>
                  <label htmlFor="settings-org-id" className="block text-xs font-medium text-slate-700 mb-1">
                    Tenant ID
                  </label>
                  <input
                    id="settings-org-id"
                    type="text"
                    readOnly
                    value={organization.id}
                    className="w-full h-9 px-3 text-xs font-mono text-slate-500 bg-slate-50 border border-slate-200 rounded-md"
                  />
                </div>
              </div>
              <div className="px-5 py-3.5 bg-slate-50/60 flex justify-end">
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={savingOrg}
                  iconLeft={<Save className="w-3.5 h-3.5" />}
                >
                  Save Profile
                </Button>
              </div>
            </form>
          )}

          {section === 'compliance' && (
            <form
              onSubmit={(e) => void handleSave(e)}
              className="bg-white border border-slate-200/90 rounded-lg divide-y divide-slate-200/80"
            >
              <div className="px-5 py-4">
                <h2 className="text-sm font-semibold text-slate-900">PHI &amp; Retention Policy</h2>
              </div>
              <div className="p-5 space-y-4 max-w-xl">
                <div>
                  <label htmlFor="settings-phi-policy" className="block text-xs font-medium text-slate-700 mb-1">
                    Pre-Storage PHI Enforcement Mode
                  </label>
                  <SelectField
                    id="settings-phi-policy"
                    ariaLabel="PHI enforcement mode"
                    size="md"
                    className="w-full"
                    value={phiPolicy}
                    onChange={(v) => setPhiPolicy(v as PhiPolicyMode)}
                    options={[
                      { value: 'redact', label: 'Redact PHI before indexing & AI processing' },
                      { value: 'block', label: 'Block upload when PHI is detected' },
                      { value: 'route_to_compliance', label: 'Route flagged files to Compliance review' },
                    ]}
                  />
                </div>

                <div>
                  <label htmlFor="settings-retention" className="block text-xs font-medium text-slate-700 mb-1">
                    Document &amp; Audit Retention (days)
                  </label>
                  <input
                    id="settings-retention"
                    type="number"
                    min={30}
                    max={3650}
                    value={retentionDays}
                    onChange={(e) => setRetentionDays(Number(e.target.value) || 365)}
                    className="w-40 h-9 px-3 text-sm font-mono tabular-nums border border-slate-300 rounded-md"
                  />
                </div>

                <label className="flex items-start gap-2.5 text-xs text-slate-700 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={hipaaStrictMode}
                    onChange={(e) => setHipaaStrictMode(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 accent-[#0f766e]"
                  />
                  <span>
                    <strong className="block text-slate-900">HIPAA Strict Mode</strong>
                    <span className="text-slate-500">
                      Requires dual reviewer sign-off on security, compliance, and legal responses.
                    </span>
                  </span>
                </label>
              </div>
              <div className="px-5 py-3.5 bg-slate-50/60 flex justify-end">
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={savingOrg}
                  iconLeft={<Save className="w-3.5 h-3.5" />}
                >
                  Save Compliance Policy
                </Button>
              </div>
            </form>
          )}

          {section === 'runtime' && (
            <form
              onSubmit={(e) => void handleSave(e)}
              className="bg-white border border-slate-200/90 rounded-lg divide-y divide-slate-200/80"
            >
              <div className="px-5 py-4 flex items-center justify-between gap-3">
                <h2 className="text-sm font-semibold text-slate-900">Local AI &amp; Infrastructure</h2>
                {onRefreshAiStatus && (
                  <Button
                    variant="secondary"
                    size="xs"
                    loading={refreshingAi}
                    iconLeft={<RefreshCw className="w-3.5 h-3.5" />}
                    onClick={() => void handleRefreshAi()}
                  >
                    Check Ollama
                  </Button>
                )}
              </div>

              <div className="p-5 space-y-5">
                {/* Real Runtime Config Table */}
                <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 bg-slate-50 border border-slate-200/80 rounded-md p-4 text-xs">
                  <div>
                    <dt className="text-[11px] text-slate-500">Database</dt>
                    <dd className="mt-1">
                      <StatusIndicator
                        label={publicConfig.databaseConfigured ? 'PostgreSQL + pgvector' : 'Disconnected'}
                        tone={publicConfig.databaseConfigured ? 'success' : 'danger'}
                      />
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-slate-500">AI Inference</dt>
                    <dd className="mt-1">
                      <StatusIndicator
                        label={
                          aiStatus?.status === 'online'
                            ? `Ollama Ready (${aiStatus.chatModel})`
                            : aiStatus?.detail || 'Unavailable'
                        }
                        tone={aiStatus?.status === 'online' ? 'success' : 'warning'}
                      />
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-slate-500">Storage &amp; Auth</dt>
                    <dd className="font-mono text-slate-700 mt-1">
                      {publicConfig.storageProvider} · {publicConfig.authProvider}
                    </dd>
                  </div>
                </dl>

                <div className="max-w-md">
                  <label htmlFor="settings-ai-model" className="block text-xs font-medium text-slate-700 mb-1">
                    Preferred Local Ollama Chat Model
                  </label>
                  <SelectField
                    id="settings-ai-model"
                    ariaLabel="Preferred Ollama model"
                    size="md"
                    className="w-full"
                    value={preferredModel}
                    onChange={setPreferredModel}
                    options={modelOptions.map((m) => ({ value: m, label: m }))}
                  />
                  <p className="text-[11px] text-slate-500 mt-1 font-mono">
                    Embeddings model: {publicConfig.ollamaEmbedModel || 'nomic-embed-text'}
                  </p>
                </div>
              </div>

              <div className="px-5 py-3.5 bg-slate-50/60 flex justify-end">
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={savingOrg}
                  iconLeft={<Save className="w-3.5 h-3.5" />}
                >
                  Save AI Settings
                </Button>
              </div>
            </form>
          )}

          {section === 'jobs' && (
            <section className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-200/80 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900">Background Worker Queue</h2>
                <span className="text-xs font-mono tabular-nums text-slate-500">
                  {jobs.length} jobs
                </span>
              </div>

              {jobs.length === 0 ? (
                <div className="p-6">
                  <EmptyState
                    compact
                    icon={<Activity className="w-5 h-5" />}
                    title="No background jobs queued"
                    description="PostgreSQL-backed ingestion, embedding, and export jobs appear here with live stage progress and retry controls."
                  />
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        <th className="py-2.5 px-4">Type</th>
                        <th className="py-2.5 px-3">Stage</th>
                        <th className="py-2.5 px-3">Progress</th>
                        <th className="py-2.5 px-3">Status</th>
                        <th className="py-2.5 px-4 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {jobs.map((job) => (
                        <tr key={job.id} className="hover:bg-slate-50/70">
                          <td className="py-2.5 px-4 font-mono text-slate-800">{job.type}</td>
                          <td className="py-2.5 px-3 text-slate-600 max-w-xs truncate">
                            {job.errorMessage || job.stageMessage}
                          </td>
                          <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700">
                            {job.progressPct}%
                          </td>
                          <td className="py-2.5 px-3">
                            <StatusIndicator
                              label={job.status}
                              tone={
                                job.status === 'ready'
                                  ? 'success'
                                  : job.status === 'failed'
                                    ? 'danger'
                                    : 'info'
                              }
                            />
                          </td>
                          <td className="py-2.5 px-4 text-right">
                            {job.status === 'failed' && onRetryJob ? (
                              <Button
                                variant="secondary"
                                size="xs"
                                onClick={() => void onRetryJob(job.id)}
                              >
                                Retry
                              </Button>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
};
