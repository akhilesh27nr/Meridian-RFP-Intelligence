import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Copy,
  KeyRound,
  Lock,
  Terminal,
  UserPlus,
} from 'lucide-react';
import type {
  AiHealthStatus,
  BootstrapStatus,
  PublicClientConfig,
  RuntimeServiceItem,
  RuntimeStatusSnapshot,
} from '../lib/authClient';
import { Button, SegmentedControl, StatusIndicator, type StatusTone } from './ui/primitives';

type AuthModeTab = 'login' | 'invite' | 'bootstrap';

interface SignInGateProps {
  publicConfig: PublicClientConfig;
  bootstrapStatus: BootstrapStatus | null;
  runtimeStatus: RuntimeStatusSnapshot | null;
  aiStatus: AiHealthStatus | null;
  onLogin: (params: { email: string; password: string }) => Promise<void>;
  onRegisterInvite: (params: {
    oneTimeToken: string;
    displayName: string;
    password: string;
  }) => Promise<void>;
  onBootstrapAdmin: (params: {
    orgName: string;
    email: string;
    displayName: string;
    password: string;
  }) => Promise<void>;
  onEnterPreview: () => void;
  signingIn: boolean;
  authError: string | null;
  onClearAuthError: () => void;
}

function mapServiceStatus(status: RuntimeServiceItem['status']): {
  label: string;
  tone: StatusTone;
} {
  switch (status) {
    case 'available':
      return { label: 'Available', tone: 'success' };
    case 'configured':
      return { label: 'Configured', tone: 'success' };
    case 'model_missing':
      return { label: 'Models Needed', tone: 'warning' };
    case 'ephemeral':
      return { label: 'Ephemeral', tone: 'warning' };
    case 'unavailable':
    default:
      return { label: 'Unavailable', tone: 'danger' };
  }
}

export const SignInGate: React.FC<SignInGateProps> = ({
  publicConfig,
  bootstrapStatus,
  runtimeStatus,
  aiStatus,
  onLogin,
  onRegisterInvite,
  onBootstrapAdmin,
  onEnterPreview,
  signingIn,
  authError,
  onClearAuthError,
}) => {
  const needsBootstrap = Boolean(bootstrapStatus && !bootstrapStatus.initialized);
  const dbReady = Boolean(publicConfig.databaseConfigured && runtimeStatus?.databaseAvailable !== false);
  const isAiStudioPreview =
    publicConfig.runtimeProfile === 'aistudio_preview' ||
    runtimeStatus?.runtimeProfile === 'aistudio_preview';

  const [tab, setTab] = useState<AuthModeTab>(needsBootstrap && dbReady ? 'bootstrap' : 'login');
  const [copiedCmd, setCopiedCmd] = useState(false);

  // Login fields
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');

  // Invite registration fields
  const [inviteToken, setInviteToken] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [invitePassword, setInvitePassword] = useState('');

  // Bootstrap admin fields
  const [orgName, setOrgName] = useState('');
  const [adminName, setAdminName] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  const [adminPassword, setAdminPassword] = useState('');

  const [localError, setLocalError] = useState<string | null>(null);

  const dockerCommand = 'cp deploy/docker.env.example .env\ndocker compose up -d --build';

  const handleCopyCommand = async () => {
    try {
      await navigator.clipboard.writeText(dockerCommand);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      // Clipboard blocked in sandbox
    }
  };

  const switchTab = (next: AuthModeTab) => {
    setTab(next);
    setLocalError(null);
    onClearAuthError();
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    onClearAuthError();
    if (!loginEmail.trim() || !loginPassword) {
      setLocalError('Enter your work email and password.');
      return;
    }
    await onLogin({ email: loginEmail.trim(), password: loginPassword });
  };

  const handleInviteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    onClearAuthError();
    if (!inviteToken.trim() || !inviteName.trim() || invitePassword.length < 10) {
      setLocalError('Provide a valid invitation token, full name, and a password of at least 10 characters.');
      return;
    }
    await onRegisterInvite({
      oneTimeToken: inviteToken.trim(),
      displayName: inviteName.trim(),
      password: invitePassword,
    });
  };

  const handleBootstrapSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    onClearAuthError();
    if (!orgName.trim() || !adminName.trim() || !adminEmail.trim() || adminPassword.length < 10) {
      setLocalError('Complete all workspace fields with a password of at least 10 characters.');
      return;
    }
    await onBootstrapAdmin({
      orgName: orgName.trim(),
      displayName: adminName.trim(),
      email: adminEmail.trim(),
      password: adminPassword,
    });
  };

  const activeError = localError || authError;

  const tabOptions: { value: AuthModeTab; label: string }[] = needsBootstrap
    ? [
        { value: 'bootstrap', label: 'Initialize' },
        { value: 'login', label: 'Sign In' },
        { value: 'invite', label: 'Invite' },
      ]
    : [
        { value: 'login', label: 'Sign In' },
        { value: 'invite', label: 'Accept Invite' },
      ];

  const services: RuntimeServiceItem[] = runtimeStatus?.services ?? [];

  return (
    <div className="min-h-screen bg-[#f7f8f9] text-slate-900 flex flex-col md:grid md:grid-cols-[340px_1fr] lg:grid-cols-[400px_1fr]">
      {/* Left Brand & Live Runtime Panel (below auth card on <768px mobile so CTA is always above the fold) */}
      <aside className="order-2 md:order-1 bg-[#0f172a] text-slate-100 px-5 py-5 lg:px-7 lg:py-8 flex flex-col justify-between gap-4 border-t md:border-t-0 md:border-r border-slate-800">
        <div className="space-y-4 lg:space-y-5">
          {/* Dark-surface Meridian Wordmark */}
          <div className="flex items-center gap-2.5">
            <svg
              width="28"
              height="28"
              viewBox="0 0 28 28"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              aria-hidden="true"
            >
              <rect width="28" height="28" rx="6" fill="#0F766E" />
              <path
                d="M6.5 19.5V8.5L14 15.25L21.5 8.5V19.5"
                stroke="#FFFFFF"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path d="M14 15.25V20.5" stroke="#99F6E4" strokeWidth="1.9" strokeLinecap="round" />
            </svg>
            <div className="leading-none">
              <span className="block font-display text-[15px] font-semibold tracking-tight text-white">
                Meridian
              </span>
              <span className="block text-[10px] font-medium uppercase tracking-[0.14em] text-slate-400 mt-0.5">
                RFP Intelligence
              </span>
            </div>
          </div>

          <div className="space-y-2.5">
            <h1 className="font-display text-xl lg:text-2xl font-semibold tracking-tight text-white leading-snug">
              Structured RFP compliance, citation drafting &amp; bid governance.
            </h1>
            <p className="text-xs text-slate-400 leading-relaxed">
              Self-hosted PostgreSQL + pgvector workspace with local Ollama inference, row-level
              tenant isolation, and tamper-evident audit logging.
            </p>
          </div>

          {/* Live Self-Hosted Service Matrix */}
          <div className="bg-slate-900/70 border border-slate-800 rounded-lg overflow-hidden">
            <div className="px-3 py-2 border-b border-slate-800 flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Runtime Services
              </span>
              <span className="text-[10px] font-mono text-slate-400 truncate">
                {isAiStudioPreview ? 'aistudio_preview' : publicConfig.runtimeProfile}
              </span>
            </div>
            <div className="divide-y divide-slate-800/80">
              {services.length > 0 ? (
                services.map((svc) => {
                  const meta = mapServiceStatus(svc.status);
                  return (
                    <div
                      key={svc.id}
                      className="px-3 py-1.5 flex items-center justify-between gap-2 text-xs"
                    >
                      <span className="text-slate-300 truncate">{svc.name}</span>
                      <span
                        className={`inline-flex items-center gap-1.5 text-[11px] font-medium whitespace-nowrap shrink-0 ${
                          meta.tone === 'success'
                            ? 'text-emerald-400'
                            : meta.tone === 'warning'
                              ? 'text-amber-400'
                              : 'text-red-400'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            meta.tone === 'success'
                              ? 'bg-emerald-400'
                              : meta.tone === 'warning'
                                ? 'bg-amber-400'
                                : 'bg-red-400'
                          }`}
                        />
                        {meta.label}
                      </span>
                    </div>
                  );
                })
              ) : (
                <div className="px-3 py-3 text-xs text-slate-400">
                  {dbReady ? 'Database connected' : 'PostgreSQL connection not configured'}
                  {aiStatus?.status === 'online' ? ` · AI ready (${aiStatus.chatModel})` : ''}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Self-Host Docker Command */}
        <div className="space-y-2 pt-3 border-t border-slate-800/80">
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span className="inline-flex items-center gap-1.5 font-medium text-slate-300">
              <Terminal className="w-3.5 h-3.5 text-teal-400" />
              Local Docker Deployment
            </span>
            <button
              type="button"
              onClick={() => void handleCopyCommand()}
              className="inline-flex items-center gap-1 text-teal-400 hover:text-teal-300 font-medium cursor-pointer"
            >
              {copiedCmd ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
              {copiedCmd ? 'Copied' : 'Copy'}
            </button>
          </div>
          <pre className="bg-slate-950 border border-slate-800 rounded-md px-3 py-2 text-[11px] font-mono text-slate-300 whitespace-pre-wrap break-words leading-relaxed">
            {dockerCommand}
          </pre>
        </div>
      </aside>

      {/* Right Authentication / Preview Workspace Panel (First on <768px mobile) */}
      <main className="order-1 md:order-2 flex-1 flex items-center justify-center px-4 py-6 sm:px-6 lg:px-8">
        <div className="w-full max-w-[420px] space-y-4">
          {/* Compact mobile brand header above primary card */}
          <div className="md:hidden flex items-center gap-2.5 pb-1">
            <svg
              width="24"
              height="24"
              viewBox="0 0 28 28"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              aria-hidden="true"
            >
              <rect width="28" height="28" rx="6" fill="#0F766E" />
              <path
                d="M6.5 19.5V8.5L14 15.25L21.5 8.5V19.5"
                stroke="#FFFFFF"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path d="M14 15.25V20.5" stroke="#99F6E4" strokeWidth="1.9" strokeLinecap="round" />
            </svg>
            <span className="font-display text-sm font-semibold text-slate-900">
              Meridian RFP Intelligence
            </span>
          </div>

          {/* Honest Preview State Card when Database is Unavailable */}
          {!dbReady && (
            <div className="bg-white border border-slate-200 rounded-lg p-6 shadow-[0_1px_3px_rgba(15,23,42,0.06)] space-y-4">
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-md bg-amber-50 border border-amber-200/80 flex items-center justify-center text-amber-700 shrink-0">
                  <AlertTriangle className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h2 className="text-[15px] font-semibold text-slate-900">
                    Self-Hosted Stack Not Connected
                  </h2>
                  <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                    {isAiStudioPreview
                      ? 'AI Studio preview runs the frontend and Express API without PostgreSQL, Local Auth, or Ollama. No data is silently mocked or stored in memory.'
                      : 'Connect PostgreSQL + pgvector via Docker Compose to authenticate users and persist organization records.'}
                  </p>
                </div>
              </div>

              <div className="pt-2 border-t border-slate-100 flex flex-col gap-2">
                <Button
                  variant="primary"
                  size="md"
                  className="w-full"
                  iconRight={<ArrowRight className="w-4 h-4" />}
                  onClick={onEnterPreview}
                >
                  Open Read-Only UI Preview
                </Button>
                <p className="text-[11px] text-slate-500 text-center">
                  Inspect workspace navigation, tables, drafting studio &amp; governance layouts.
                </p>
              </div>
            </div>
          )}

          {/* Live Authentication Card (active when DB is configured, or secondary disclosure in preview) */}
          <div
            className={`bg-white border border-slate-200 rounded-lg p-6 shadow-[0_1px_3px_rgba(15,23,42,0.06)] space-y-5 ${
              !dbReady ? 'opacity-75' : ''
            }`}
          >
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  {tab === 'bootstrap'
                    ? 'Initialize Organization'
                    : tab === 'invite'
                      ? 'Accept Invitation'
                      : 'Sign in to Meridian'}
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  {tab === 'bootstrap'
                    ? 'Create the first administrator account.'
                    : tab === 'invite'
                      ? 'Activate your account using an admin-issued token.'
                      : 'Use your organization email and password.'}
                </p>
              </div>
              <StatusIndicator
                label={dbReady ? 'Connected' : 'Offline'}
                tone={dbReady ? 'success' : 'neutral'}
              />
            </div>

            <SegmentedControl
              value={tab}
              onChange={switchTab}
              options={tabOptions}
              ariaLabel="Authentication mode"
            />

            {activeError && (
              <div
                role="alert"
                className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-md px-3 py-2.5"
              >
                {activeError}
              </div>
            )}

            {tab === 'login' && (
              <form onSubmit={(e) => void handleLoginSubmit(e)} className="space-y-3.5">
                <div>
                  <label htmlFor="signin-email" className="block text-xs font-medium text-slate-700 mb-1">
                    Work Email
                  </label>
                  <input
                    id="signin-email"
                    type="email"
                    autoComplete="email"
                    disabled={!dbReady || signingIn}
                    value={loginEmail}
                    onChange={(e) => setLoginEmail(e.target.value)}
                    placeholder="name@company.com"
                    className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e] disabled:bg-slate-50"
                  />
                </div>
                <div>
                  <label htmlFor="signin-password" className="block text-xs font-medium text-slate-700 mb-1">
                    Password
                  </label>
                  <input
                    id="signin-password"
                    type="password"
                    autoComplete="current-password"
                    disabled={!dbReady || signingIn}
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder="••••••••••••"
                    className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e] disabled:bg-slate-50"
                  />
                </div>
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  loading={signingIn}
                  disabled={!dbReady}
                  iconLeft={<Lock className="w-3.5 h-3.5" />}
                  className="w-full mt-1"
                >
                  Sign In
                </Button>
              </form>
            )}

            {tab === 'invite' && (
              <form onSubmit={(e) => void handleInviteSubmit(e)} className="space-y-3.5">
                <div>
                  <label htmlFor="invite-token" className="block text-xs font-medium text-slate-700 mb-1">
                    One-Time Invitation Token
                  </label>
                  <input
                    id="invite-token"
                    type="text"
                    disabled={!dbReady || signingIn}
                    value={inviteToken}
                    onChange={(e) => setInviteToken(e.target.value)}
                    placeholder="Paste admin-issued invite token"
                    className="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e] disabled:bg-slate-50"
                  />
                </div>
                <div>
                  <label htmlFor="invite-name" className="block text-xs font-medium text-slate-700 mb-1">
                    Full Name
                  </label>
                  <input
                    id="invite-name"
                    type="text"
                    disabled={!dbReady || signingIn}
                    value={inviteName}
                    onChange={(e) => setInviteName(e.target.value)}
                    placeholder="Jordan Ellis"
                    className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e] disabled:bg-slate-50"
                  />
                </div>
                <div>
                  <label htmlFor="invite-pass" className="block text-xs font-medium text-slate-700 mb-1">
                    Password (min. 10 characters)
                  </label>
                  <input
                    id="invite-pass"
                    type="password"
                    autoComplete="new-password"
                    disabled={!dbReady || signingIn}
                    value={invitePassword}
                    onChange={(e) => setInvitePassword(e.target.value)}
                    placeholder="Create a strong password"
                    className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e] disabled:bg-slate-50"
                  />
                </div>
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  loading={signingIn}
                  disabled={!dbReady}
                  iconLeft={<UserPlus className="w-3.5 h-3.5" />}
                  className="w-full mt-1"
                >
                  Activate Account
                </Button>
              </form>
            )}

            {tab === 'bootstrap' && (
              <form onSubmit={(e) => void handleBootstrapSubmit(e)} className="space-y-3">
                <div>
                  <label htmlFor="boot-org" className="block text-xs font-medium text-slate-700 mb-1">
                    Organization Name
                  </label>
                  <input
                    id="boot-org"
                    type="text"
                    disabled={!dbReady || signingIn}
                    value={orgName}
                    onChange={(e) => setOrgName(e.target.value)}
                    placeholder="Your Organization Name"
                    className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e] disabled:bg-slate-50"
                  />
                </div>
                <div>
                  <label htmlFor="boot-name" className="block text-xs font-medium text-slate-700 mb-1">
                    Admin Full Name
                  </label>
                  <input
                    id="boot-name"
                    type="text"
                    disabled={!dbReady || signingIn}
                    value={adminName}
                    onChange={(e) => setAdminName(e.target.value)}
                    placeholder="Alex Rivera"
                    className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e] disabled:bg-slate-50"
                  />
                </div>
                <div>
                  <label htmlFor="boot-email" className="block text-xs font-medium text-slate-700 mb-1">
                    Admin Email
                  </label>
                  <input
                    id="boot-email"
                    type="email"
                    disabled={!dbReady || signingIn}
                    value={adminEmail}
                    onChange={(e) => setAdminEmail(e.target.value)}
                    placeholder="admin@company.com"
                    className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e] disabled:bg-slate-50"
                  />
                </div>
                <div>
                  <label htmlFor="boot-pass" className="block text-xs font-medium text-slate-700 mb-1">
                    Admin Password (min. 10 characters)
                  </label>
                  <input
                    id="boot-pass"
                    type="password"
                    autoComplete="new-password"
                    disabled={!dbReady || signingIn}
                    value={adminPassword}
                    onChange={(e) => setAdminPassword(e.target.value)}
                    placeholder="Create a strong password"
                    className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e] disabled:bg-slate-50"
                  />
                </div>
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  loading={signingIn}
                  disabled={!dbReady}
                  iconLeft={<KeyRound className="w-3.5 h-3.5" />}
                  className="w-full mt-1"
                >
                  Create Workspace &amp; Admin
                </Button>
              </form>
            )}
          </div>
        </div>
      </main>
    </div>
  );
};
