import React, { useMemo, useState } from 'react';
import {
  Check,
  Copy,
  KeyRound,
  Mail,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import type { OrgInvite, OrgMember, UserRole } from '../types/domain';
import { ConfirmDialog, Dialog, useToast } from './ui/Overlays';
import {
  Button,
  EmptyState,
  PageHeader,
  SearchInput,
  SelectField,
  StatusIndicator,
} from './ui/primitives';

interface TeamAccessViewProps {
  members: OrgMember[];
  invites: OrgInvite[];
  onCreateInvite: (payload: {
    email: string;
    role: UserRole;
    department: string;
  }) => Promise<(OrgInvite & { oneTimeToken?: string }) | void>;
  onRevokeInvite?: (inviteId: string) => Promise<void>;
}

const ROLE_LABELS: Record<UserRole, string> = {
  admin: 'Org Admin',
  org_admin: 'Org Admin',
  proposal_manager: 'Proposal Manager',
  sme_reviewer: 'SME Reviewer',
  sme_contributor: 'SME Contributor',
  reviewer: 'Reviewer',
  auditor: 'Auditor',
  viewer: 'Auditor / Viewer',
};

const INVITABLE_ROLES: { value: UserRole; label: string }[] = [
  { value: 'proposal_manager', label: 'Proposal Manager' },
  { value: 'sme_contributor', label: 'SME Contributor' },
  { value: 'reviewer', label: 'Reviewer' },
  { value: 'auditor', label: 'Auditor' },
  { value: 'org_admin', label: 'Org Admin' },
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

export const TeamAccessView: React.FC<TeamAccessViewProps> = ({
  members,
  invites,
  onCreateInvite,
  onRevokeInvite,
}) => {
  const { notify } = useToast();
  const [search, setSearch] = useState('');
  const [inviteOpen, setInviteOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<UserRole>('sme_contributor');
  const [department, setDepartment] = useState(DEPARTMENTS[0]);
  const [creating, setCreating] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [issuedToken, setIssuedToken] = useState<{ email: string; token: string } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);

  const [revokeTarget, setRevokeTarget] = useState<OrgInvite | null>(null);
  const [revoking, setRevoking] = useState(false);

  const filteredMembers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return members;
    return members.filter(
      (m) =>
        m.displayName.toLowerCase().includes(q) ||
        (m.email ?? '').toLowerCase().includes(q) ||
        m.department.toLowerCase().includes(q) ||
        (ROLE_LABELS[m.role] ?? m.role).toLowerCase().includes(q),
    );
  }, [members, search]);

  const pendingInvites = invites.filter((i) => i.status === 'pending');

  const handleInviteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setInviteError(null);
    if (!email.trim() || !email.includes('@')) {
      setInviteError('Enter a valid work email address.');
      return;
    }
    setCreating(true);
    try {
      const created = await onCreateInvite({
        email: email.trim(),
        role,
        department,
      });
      if (created && created.oneTimeToken) {
        setIssuedToken({ email: created.email, token: created.oneTimeToken });
      } else {
        setInviteOpen(false);
      }
      setEmail('');
      notify('Invitation created', { description: email.trim() });
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : 'Failed to create invitation.');
    } finally {
      setCreating(false);
    }
  };

  const handleCopyToken = async () => {
    if (!issuedToken) return;
    try {
      await navigator.clipboard.writeText(issuedToken.token);
      setCopiedToken(true);
      notify('One-time invite token copied');
      window.setTimeout(() => setCopiedToken(false), 2000);
    } catch {
      notify('Unable to copy token', { tone: 'error' });
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTarget || !onRevokeInvite) return;
    setRevoking(true);
    try {
      await onRevokeInvite(revokeTarget.id);
      notify('Invitation revoked', { description: revokeTarget.email });
      setRevokeTarget(null);
    } finally {
      setRevoking(false);
    }
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Team & Access"
        meta={[
          `${members.length} member${members.length === 1 ? '' : 's'}`,
          `${pendingInvites.length} pending invitation${pendingInvites.length === 1 ? '' : 's'}`,
        ]}
        actions={
          <Button
            variant="primary"
            size="sm"
            iconLeft={<UserPlus className="w-3.5 h-3.5" />}
            onClick={() => {
              setInviteError(null);
              setIssuedToken(null);
              setInviteOpen(true);
            }}
          >
            Invite Member
          </Button>
        }
      />

      {/* Members Directory */}
      <section className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200/80 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-slate-900">Workspace Members</h2>
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder="Filter by name, role, or department..."
            ariaLabel="Filter workspace members"
            className="w-full sm:w-64"
          />
        </div>

        {filteredMembers.length === 0 ? (
          <div className="p-6">
            <EmptyState
              compact
              icon={<Users className="w-5 h-5" />}
              title={members.length === 0 ? 'No organization members loaded' : 'No matching members'}
              description={
                members.length === 0
                  ? 'Connect to PostgreSQL and sign in as an organization member to view RBAC directory assignments.'
                  : 'Adjust your search query to find a specific team member.'
              }
            />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="py-2.5 px-4">Member</th>
                  <th className="py-2.5 px-3">Role</th>
                  <th className="py-2.5 px-3">Department</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-4 text-right">Joined</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredMembers.map((member) => (
                  <tr key={member.uid} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4">
                      <p className="font-medium text-slate-900">{member.displayName}</p>
                      {member.email && (
                        <p className="text-[11px] text-slate-500 font-mono">{member.email}</p>
                      )}
                    </td>
                    <td className="py-3 px-3 text-slate-700 font-medium whitespace-nowrap">
                      {ROLE_LABELS[member.role] ?? member.role}
                    </td>
                    <td className="py-3 px-3 text-slate-600 whitespace-nowrap">
                      {member.department}
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      <StatusIndicator
                        label={member.status === 'revoked' ? 'Revoked' : 'Active'}
                        tone={member.status === 'revoked' ? 'danger' : 'success'}
                      />
                    </td>
                    <td className="py-3 px-4 text-right font-mono text-[11px] tabular-nums text-slate-500 whitespace-nowrap">
                      {member.joinedAt?.slice(0, 10) || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Invitations Registry */}
      <section className="bg-white border border-slate-200/90 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200/80 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-900">Invitations</h2>
          <span className="text-xs font-mono tabular-nums text-slate-500">
            {invites.length} total
          </span>
        </div>

        {invites.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-slate-500">
            <Mail className="w-4 h-4 text-slate-400 mx-auto mb-1.5" />
            No pending or historical invitations.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="py-2.5 px-4">Email</th>
                  <th className="py-2.5 px-3">Role</th>
                  <th className="py-2.5 px-3">Department</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3">Expires</th>
                  <th className="py-2.5 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {invites.map((inv) => (
                  <tr key={inv.id} className="hover:bg-slate-50/70">
                    <td className="py-2.5 px-4 font-mono text-slate-800">{inv.email}</td>
                    <td className="py-2.5 px-3 text-slate-700">
                      {ROLE_LABELS[inv.role] ?? inv.role}
                    </td>
                    <td className="py-2.5 px-3 text-slate-600">{inv.department}</td>
                    <td className="py-2.5 px-3">
                      <StatusIndicator
                        label={inv.status}
                        tone={
                          inv.status === 'accepted'
                            ? 'success'
                            : inv.status === 'pending'
                              ? 'info'
                              : 'neutral'
                        }
                      />
                    </td>
                    <td className="py-2.5 px-3 font-mono text-[11px] tabular-nums text-slate-500">
                      {inv.expiresAt?.slice(0, 10) || '—'}
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      {inv.status === 'pending' && onRevokeInvite ? (
                        <Button
                          variant="ghost"
                          size="xs"
                          className="text-red-700 hover:bg-red-50"
                          iconLeft={<Trash2 className="w-3.5 h-3.5" />}
                          onClick={() => setRevokeTarget(inv)}
                        >
                          Revoke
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

      {/* Invite Member Modal */}
      <Dialog
        open={inviteOpen}
        onClose={() => {
          setInviteOpen(false);
          setIssuedToken(null);
        }}
        title="Invite Team Member"
        subtitle="Generates a one-time hashed registration token scoped to this organization."
        maxWidthClass="max-w-md"
      >
        {issuedToken ? (
          <div className="space-y-4">
            <div className="bg-emerald-50 border border-emerald-200 rounded-md p-3.5 space-y-2 text-xs">
              <div className="flex items-center gap-2 font-semibold text-emerald-900">
                <KeyRound className="w-4 h-4 text-emerald-700" />
                One-Time Activation Token Issued
              </div>
              <p className="text-emerald-800">
                Share this token securely with <strong>{issuedToken.email}</strong>. It is shown
                only once and stored hashed in PostgreSQL.
              </p>
              <div className="flex items-center gap-2 pt-1">
                <code className="flex-1 bg-white border border-emerald-200 rounded px-2.5 py-1.5 font-mono text-[11px] text-slate-900 break-all">
                  {issuedToken.token}
                </code>
                <Button
                  variant="secondary"
                  size="xs"
                  iconLeft={
                    copiedToken ? (
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )
                  }
                  onClick={() => void handleCopyToken()}
                >
                  {copiedToken ? 'Copied' : 'Copy'}
                </Button>
              </div>
            </div>
            <div className="flex justify-end">
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  setIssuedToken(null);
                  setInviteOpen(false);
                }}
              >
                Done
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleInviteSubmit(e)} className="space-y-3.5">
            {inviteError && (
              <p
                role="alert"
                className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-md p-2.5"
              >
                {inviteError}
              </p>
            )}
            <div>
              <label htmlFor="invite-member-email" className="block text-xs font-medium text-slate-700 mb-1">
                Work Email
              </label>
              <input
                id="invite-member-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="colleague@company.com"
                className="w-full h-9 px-3 text-sm border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e]"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="invite-member-role" className="block text-xs font-medium text-slate-700 mb-1">
                  RBAC Role
                </label>
                <SelectField
                  id="invite-member-role"
                  ariaLabel="Member role"
                  size="md"
                  className="w-full"
                  value={role}
                  onChange={(v) => setRole(v as UserRole)}
                  options={INVITABLE_ROLES}
                />
              </div>
              <div>
                <label htmlFor="invite-member-dept" className="block text-xs font-medium text-slate-700 mb-1">
                  Department
                </label>
                <SelectField
                  id="invite-member-dept"
                  ariaLabel="Member department"
                  size="md"
                  className="w-full"
                  value={department}
                  onChange={setDepartment}
                  options={DEPARTMENTS.map((d) => ({ value: d, label: d }))}
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
              <Button variant="secondary" onClick={() => setInviteOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={creating}>
                Create Invitation
              </Button>
            </div>
          </form>
        )}
      </Dialog>

      {/* Confirm Revoke Invitation */}
      <ConfirmDialog
        open={Boolean(revokeTarget)}
        onClose={() => setRevokeTarget(null)}
        onConfirm={handleConfirmRevoke}
        loading={revoking}
        destructive
        title="Revoke invitation?"
        description={`The invitation token for ${revokeTarget?.email ?? ''} will be immediately invalidated and cannot be used to register.`}
        confirmLabel="Revoke Invitation"
      />
    </div>
  );
};
