import crypto from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import type { NextFunction, Response } from 'express';
import type {
  CanonicalRole,
  OrgInvite,
  PhiPolicyMode,
  RequirementCategory,
  UserRole,
} from '../types/domain.ts';
import type { AuthenticatedRequest } from './authMiddleware.ts';
import { getServerConfig } from './config.ts';
import {
  assertDatabaseConfiguredOrTest,
  isPostgresConfigured,
  withSystemTransaction,
  withTenantTransaction,
} from './db/pool.ts';
import { orgInvites, orgMembers, organizations } from './db/schema.ts';
import { serverAuditLedger } from './providers/auditChain.ts';
import type { OrgMembershipRecord, TenantPolicyConfig } from './providers/types.ts';

const DEFAULT_DUAL_SIGNOFF: RequirementCategory[] = ['pricing', 'legal', 'security', 'compliance'];

/**
 * Maps legacy UI role names and canonical enterprise roles cleanly onto a unified
 * least-privilege role hierarchy without breaking backward compatibility.
 */
export function normalizeRole(role: UserRole): CanonicalRole {
  switch (role) {
    case 'admin':
    case 'org_admin':
      return 'org_admin';
    case 'proposal_manager':
      return 'proposal_manager';
    case 'sme_contributor':
      return 'sme_contributor';
    case 'sme_reviewer':
    case 'reviewer':
      return 'reviewer';
    case 'auditor':
    case 'viewer':
    default:
      return 'auditor';
  }
}

export function roleMatchesAllowed(actualRole: UserRole, allowedRoles: UserRole[]): boolean {
  if (allowedRoles.includes(actualRole)) return true;
  const normalizedActual = normalizeRole(actualRole);
  return allowedRoles.some((allowed) => normalizeRole(allowed) === normalizedActual);
}

interface StoredInvite extends OrgInvite {
  tokenHash: string;
}

export interface RbacPersistenceHooks {
  onMemberUpsert?: (record: OrgMembershipRecord) => void;
  onPolicyUpsert?: (policy: TenantPolicyConfig & { dualSignOffCategories: RequirementCategory[] }) => void;
  onInviteUpsert?: (invite: StoredInvite) => void;
}

export interface InviteLookupResult {
  id: string;
  orgId: string;
  email: string;
  role: UserRole;
  department: string;
  status: OrgInvite['status'];
  expiresAt: string;
}

function defaultPolicy(orgId: string): TenantPolicyConfig & { dualSignOffCategories: RequirementCategory[] } {
  const cfg = getServerConfig();
  return {
    orgId,
    preferredModel: cfg.aiProvider === 'ollama' ? cfg.ollama.chatModel : cfg.azureOpenAi.deployment,
    hipaaStrictMode: true,
    phiPolicy: 'redact',
    retentionDays: 365,
    dualSignOffCategories: [...DEFAULT_DUAL_SIGNOFF],
  };
}

function toIso(d: Date | string | null | undefined): string {
  if (!d) return new Date().toISOString();
  return d instanceof Date ? d.toISOString() : String(d);
}

/**
 * Server-owned tenant RBAC, hashed one-time invite lifecycle, and organization policy registry.
 * - When PostgreSQL is configured, persists all organizations, members, invites, and policies
 *   durably inside RLS-scoped transactions (`withTenantTransaction`).
 * - Protects against revoking or demoting the final active `org_admin` in an organization.
 * - Falls back cleanly to in-memory Maps only when DATABASE_URL is unset (unit tests / sandbox).
 */
export class TenantRbacService {
  private readonly orgNames = new Map<string, string>();
  private readonly membersByOrg = new Map<string, Map<string, OrgMembershipRecord>>();
  private readonly invitesByOrg = new Map<string, StoredInvite[]>();
  private readonly policyByOrg = new Map<
    string,
    TenantPolicyConfig & { dualSignOffCategories: RequirementCategory[] }
  >();
  private persistenceHooks: RbacPersistenceHooks | null = null;

  setPersistenceHooks(hooks: RbacPersistenceHooks | null): void {
    this.persistenceHooks = hooks;
  }

  async ensureOrganization(params: { orgId: string; name: string; ownerId?: string }): Promise<void> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('rbac.ensureOrganization');
      this.orgNames.set(params.orgId, params.name);
      return;
    }
    this.orgNames.set(params.orgId, params.name);

    const pol = defaultPolicy(params.orgId);
    await withSystemTransaction(async ({ db }) => {
      await db
        .insert(organizations)
        .values({
          id: params.orgId,
          name: params.name,
          ownerId: params.ownerId || 'system',
          preferredModel: pol.preferredModel,
          hipaaStrictMode: pol.hipaaStrictMode,
          phiPolicy: pol.phiPolicy,
          retentionDays: pol.retentionDays,
          dualSignoffCategories: pol.dualSignOffCategories,
        })
        .onConflictDoNothing();
    });
  }

  registerMember(record: OrgMembershipRecord): void {
    let orgMap = this.membersByOrg.get(record.orgId);
    if (!orgMap) {
      orgMap = new Map();
      this.membersByOrg.set(record.orgId, orgMap);
    }
    const enriched: OrgMembershipRecord = {
      ...record,
      email: record.email.toLowerCase().trim(),
      status: record.status ?? 'active',
      joinedAt: record.joinedAt ?? new Date().toISOString(),
    };
    orgMap.set(record.uid, enriched);
    this.persistenceHooks?.onMemberUpsert?.(enriched);
  }

  async registerMemberDurable(record: OrgMembershipRecord, orgName?: string): Promise<OrgMembershipRecord> {
    const enriched: OrgMembershipRecord = {
      ...record,
      email: record.email.toLowerCase().trim(),
      status: record.status ?? 'active',
      joinedAt: record.joinedAt ?? new Date().toISOString(),
    };

    if (isPostgresConfigured()) {
      await this.ensureOrganization({
        orgId: enriched.orgId,
        name: orgName || enriched.orgId,
        ownerId: enriched.uid,
      });
      await withTenantTransaction(enriched.orgId, async ({ db }) => {
        await db
          .insert(orgMembers)
          .values({
            organizationId: enriched.orgId,
            userId: enriched.uid,
            email: enriched.email,
            displayName: enriched.displayName,
            role: enriched.role,
            department: enriched.department,
            status: enriched.status ?? 'active',
          })
          .onConflictDoUpdate({
            target: [orgMembers.organizationId, orgMembers.userId],
            set: {
              email: enriched.email,
              displayName: enriched.displayName,
              role: enriched.role,
              department: enriched.department,
              status: enriched.status ?? 'active',
            },
          });
      });
    } else {
      assertDatabaseConfiguredOrTest('rbac.registerMember');
    }

    this.registerMember(enriched);
    return enriched;
  }

  private assertNotRemovingFinalAdmin(members: OrgMembershipRecord[], targetUid: string, nextRole?: UserRole): void {
    const target = members.find((m) => m.uid === targetUid && m.status !== 'revoked');
    if (!target) return;
    const isCurrentlyAdmin = normalizeRole(target.role) === 'org_admin';
    const remainsAdmin = nextRole ? normalizeRole(nextRole) === 'org_admin' : false;
    if (isCurrentlyAdmin && !remainsAdmin) {
      const otherActiveAdmins = members.filter(
        (m) => m.uid !== targetUid && m.status !== 'revoked' && normalizeRole(m.role) === 'org_admin',
      );
      if (otherActiveAdmins.length === 0) {
        throw new Error('CANNOT_REMOVE_LAST_ADMIN');
      }
    }
  }

  updateMemberRole(params: {
    orgId: string;
    targetUid: string;
    newRole: UserRole;
    department?: string;
    actorUid: string;
    actorEmail: string;
  }): OrgMembershipRecord {
    const existing = this.getMember(params.orgId, params.targetUid);
    if (!existing) {
      throw new Error('MEMBER_NOT_FOUND');
    }
    this.assertNotRemovingFinalAdmin(this.listMembers(params.orgId), params.targetUid, params.newRole);
    const updated: OrgMembershipRecord = {
      ...existing,
      role: params.newRole,
      department: params.department ?? existing.department,
    };
    this.registerMember(updated);
    serverAuditLedger.append({
      orgId: params.orgId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: 'ORG_MEMBER_ROLE_UPDATED',
      resourceType: 'org_member',
      resourceId: params.targetUid,
      summary: `Updated member role from ${existing.role} to ${params.newRole}.`,
    });
    return updated;
  }

  async updateMemberRoleDurable(params: {
    orgId: string;
    targetUid: string;
    newRole: UserRole;
    department?: string;
    actorUid: string;
    actorEmail: string;
  }): Promise<OrgMembershipRecord> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('rbac.updateMemberRole');
      return this.updateMemberRole(params);
    }

    const members = await this.listMembersDurable(params.orgId);
    const existing = members.find((m) => m.uid === params.targetUid);
    if (!existing) {
      throw new Error('MEMBER_NOT_FOUND');
    }
    this.assertNotRemovingFinalAdmin(members, params.targetUid, params.newRole);

    const updated: OrgMembershipRecord = {
      ...existing,
      role: params.newRole,
      department: params.department ?? existing.department,
    };

    await withTenantTransaction(params.orgId, async ({ db }) => {
      await db
        .update(orgMembers)
        .set({
          role: updated.role,
          department: updated.department,
        })
        .where(and(eq(orgMembers.organizationId, params.orgId), eq(orgMembers.userId, params.targetUid)));
    });

    this.registerMember(updated);
    await serverAuditLedger.appendDurable({
      orgId: params.orgId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: 'ORG_MEMBER_ROLE_UPDATED',
      resourceType: 'org_member',
      resourceId: params.targetUid,
      summary: `Updated member role from ${existing.role} to ${params.newRole}.`,
    });
    return updated;
  }

  revokeMember(params: {
    orgId: string;
    targetUid: string;
    actorUid: string;
    actorEmail: string;
  }): void {
    const existing = this.getMember(params.orgId, params.targetUid);
    if (!existing) throw new Error('MEMBER_NOT_FOUND');
    if (params.targetUid === params.actorUid) {
      throw new Error('CANNOT_REVOKE_SELF');
    }
    this.assertNotRemovingFinalAdmin(this.listMembers(params.orgId), params.targetUid);
    const revoked: OrgMembershipRecord = { ...existing, status: 'revoked' };
    this.registerMember(revoked);
    serverAuditLedger.append({
      orgId: params.orgId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: 'ORG_MEMBER_REVOKED',
      resourceType: 'org_member',
      resourceId: params.targetUid,
      summary: `Revoked organization membership for ${params.targetUid}.`,
    });
  }

  async revokeMemberDurable(params: {
    orgId: string;
    targetUid: string;
    actorUid: string;
    actorEmail: string;
  }): Promise<void> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('rbac.revokeMember');
      this.revokeMember(params);
      return;
    }

    const members = await this.listMembersDurable(params.orgId);
    const existing = members.find((m) => m.uid === params.targetUid);
    if (!existing) throw new Error('MEMBER_NOT_FOUND');
    if (params.targetUid === params.actorUid) {
      throw new Error('CANNOT_REVOKE_SELF');
    }
    this.assertNotRemovingFinalAdmin(members, params.targetUid);

    await withTenantTransaction(params.orgId, async ({ db }) => {
      await db
        .update(orgMembers)
        .set({ status: 'revoked' })
        .where(and(eq(orgMembers.organizationId, params.orgId), eq(orgMembers.userId, params.targetUid)));
    });

    this.registerMember({ ...existing, status: 'revoked' });
    await serverAuditLedger.appendDurable({
      orgId: params.orgId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: 'ORG_MEMBER_REVOKED',
      resourceType: 'org_member',
      resourceId: params.targetUid,
      summary: `Revoked organization membership for ${params.targetUid}.`,
    });
  }

  ensureDefaultPersonalOrg(orgId: string, uid: string, email: string, name: string): OrgMembershipRecord | null {
    const existing = this.getMember(orgId, uid);
    if (existing) {
      return existing.status === 'revoked' ? null : existing;
    }

    if (process.env.MERIDIAN_STRICT_ENTERPRISE === 'true' || isPostgresConfigured()) {
      return null;
    }

    const expectedPrefix = `org_${uid.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 18)}`;
    const orgAlreadyExists = this.membersByOrg.has(orgId);
    if (!orgAlreadyExists && orgId === expectedPrefix) {
      const rec: OrgMembershipRecord = {
        orgId,
        uid,
        email,
        displayName: name,
        role: 'org_admin',
        department: 'Proposal Management',
        status: 'active',
        joinedAt: new Date().toISOString(),
      };
      this.registerMember(rec);
      return rec;
    }
    return null;
  }

  getMember(orgId: string, uid: string): OrgMembershipRecord | null {
    const member = this.membersByOrg.get(orgId)?.get(uid) ?? null;
    if (member && member.status === 'revoked') return null;
    return member;
  }

  async getMemberDurable(orgId: string, uid: string): Promise<OrgMembershipRecord | null> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('rbac.getMember');
      return this.getMember(orgId, uid);
    }

    return withTenantTransaction(orgId, async ({ db }) => {
      const rows = await db
        .select()
        .from(orgMembers)
        .where(and(eq(orgMembers.organizationId, orgId), eq(orgMembers.userId, uid)))
        .limit(1);
      const row = rows[0];
      if (!row || row.status === 'revoked') return null;
      return {
        orgId: row.organizationId,
        uid: row.userId,
        email: row.email,
        displayName: row.displayName,
        role: row.role as UserRole,
        department: row.department,
        status: row.status as 'active' | 'revoked',
        joinedAt: toIso(row.joinedAt),
      };
    });
  }

  listMembers(orgId: string): OrgMembershipRecord[] {
    return Array.from(this.membersByOrg.get(orgId)?.values() ?? []).filter(
      (m) => m.status !== 'revoked',
    );
  }

  async listMembersDurable(orgId: string): Promise<OrgMembershipRecord[]> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('rbac.listMembers');
      return this.listMembers(orgId);
    }

    return withTenantTransaction(orgId, async ({ db }) => {
      const rows = await db
        .select()
        .from(orgMembers)
        .where(and(eq(orgMembers.organizationId, orgId), eq(orgMembers.status, 'active')));
      return rows.map((row) => ({
        orgId: row.organizationId,
        uid: row.userId,
        email: row.email,
        displayName: row.displayName,
        role: row.role as UserRole,
        department: row.department,
        status: row.status as 'active' | 'revoked',
        joinedAt: toIso(row.joinedAt),
      }));
    });
  }

  async listUserMemberships(uid: string): Promise<Array<OrgMembershipRecord & { orgName: string }>> {
    if (isPostgresConfigured()) {
      return withSystemTransaction(async ({ client }) => {
        const res = await client.query<{
          organization_id: string;
          organization_name: string;
          user_id: string;
          email: string;
          display_name: string;
          role: UserRole;
          department: string;
          status: 'active' | 'revoked';
          joined_at: Date;
        }>(`SELECT * FROM meridian_lookup_user_memberships($1)`, [uid]);
        return res.rows.map((r) => ({
          orgId: r.organization_id,
          orgName: r.organization_name,
          uid: r.user_id,
          email: r.email,
          displayName: r.display_name,
          role: r.role,
          department: r.department,
          status: r.status,
          joinedAt: toIso(r.joined_at),
        }));
      });
    }

    assertDatabaseConfiguredOrTest('rbac.listUserMemberships');
    const results: Array<OrgMembershipRecord & { orgName: string }> = [];
    for (const [orgId, map] of this.membersByOrg.entries()) {
      const m = map.get(uid);
      if (m && m.status !== 'revoked') {
        results.push({ ...m, orgName: this.orgNames.get(orgId) || orgId });
      }
    }
    return results;
  }

  getPolicy(orgId: string): TenantPolicyConfig & { dualSignOffCategories: RequirementCategory[] } {
    return this.policyByOrg.get(orgId) ?? defaultPolicy(orgId);
  }

  async getPolicyDurable(
    orgId: string,
  ): Promise<TenantPolicyConfig & { dualSignOffCategories: RequirementCategory[] }> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('rbac.getPolicy');
      return this.getPolicy(orgId);
    }

    return withTenantTransaction(orgId, async ({ db }) => {
      const rows = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1);
      const row = rows[0];
      if (!row) return defaultPolicy(orgId);
      return {
        orgId: row.id,
        preferredModel: row.preferredModel,
        hipaaStrictMode: row.hipaaStrictMode,
        phiPolicy: row.phiPolicy as PhiPolicyMode,
        retentionDays: row.retentionDays,
        dualSignOffCategories: (row.dualSignoffCategories as RequirementCategory[]) ?? [...DEFAULT_DUAL_SIGNOFF],
        updatedAt: toIso(row.updatedAt),
      };
    });
  }

  updatePolicy(
    orgId: string,
    updates: Partial<{
      preferredModel: string;
      hipaaStrictMode: boolean;
      phiPolicy: PhiPolicyMode;
      retentionDays: number;
      dualSignOffCategories: RequirementCategory[];
      updatedByUid: string;
    }>,
  ): TenantPolicyConfig & { dualSignOffCategories: RequirementCategory[] } {
    const current = this.getPolicy(orgId);
    const next = {
      ...current,
      ...updates,
      orgId,
      updatedAt: new Date().toISOString(),
    };
    this.policyByOrg.set(orgId, next);
    this.persistenceHooks?.onPolicyUpsert?.(next);
    return next;
  }

  async updatePolicyDurable(
    orgId: string,
    updates: Partial<{
      preferredModel: string;
      hipaaStrictMode: boolean;
      phiPolicy: PhiPolicyMode;
      retentionDays: number;
      dualSignOffCategories: RequirementCategory[];
      updatedByUid: string;
    }>,
  ): Promise<TenantPolicyConfig & { dualSignOffCategories: RequirementCategory[] }> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('rbac.updatePolicy');
      return this.updatePolicy(orgId, updates);
    }

    const current = await this.getPolicyDurable(orgId);
    const next = {
      ...current,
      ...updates,
      orgId,
      updatedAt: new Date().toISOString(),
    };

    await withTenantTransaction(orgId, async ({ db }) => {
      await db
        .update(organizations)
        .set({
          preferredModel: next.preferredModel,
          hipaaStrictMode: next.hipaaStrictMode,
          phiPolicy: next.phiPolicy,
          retentionDays: next.retentionDays,
          dualSignoffCategories: next.dualSignOffCategories,
          updatedAt: new Date(),
        })
        .where(eq(organizations.id, orgId));
    });

    this.policyByOrg.set(orgId, next);
    return next;
  }

  /**
   * Creates an invitation with a cryptographically random one-time token.
   * Only the SHA-256 hash of the token is stored server-side.
   */
  createInvite(params: {
    orgId: string;
    email: string;
    role: UserRole;
    department: string;
    invitedByUid: string;
    invitedByEmail: string;
    ttlHours?: number;
  }): OrgInvite & { oneTimeToken: string } {
    const rawToken = crypto.randomBytes(24).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const ttlMs = Math.min(30 * 24, Math.max(1, params.ttlHours ?? 168)) * 60 * 60 * 1000;

    const stored: StoredInvite = {
      id: `inv_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      orgId: params.orgId,
      email: params.email.toLowerCase().trim(),
      role: params.role,
      department: params.department.trim() || 'Proposal Management',
      invitedByUid: params.invitedByUid,
      status: 'pending',
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
      createdAt: new Date().toISOString(),
      tokenHash,
    };

    const list = this.invitesByOrg.get(params.orgId) ?? [];
    list.unshift(stored);
    this.invitesByOrg.set(params.orgId, list);
    this.persistenceHooks?.onInviteUpsert?.(stored);

    serverAuditLedger.append({
      orgId: params.orgId,
      actorUid: params.invitedByUid,
      actorEmail: params.invitedByEmail,
      action: 'ORG_INVITE_CREATED',
      resourceType: 'org_invite',
      resourceId: stored.id,
      summary: `Created invitation for role=${stored.role} (${stored.department}), expires ${stored.expiresAt}.`,
    });

    const { tokenHash: _omit, ...publicInvite } = stored;
    return { ...publicInvite, oneTimeToken: rawToken };
  }

  async createInviteDurable(params: {
    orgId: string;
    email: string;
    role: UserRole;
    department: string;
    invitedByUid: string;
    invitedByEmail: string;
    ttlHours?: number;
  }): Promise<OrgInvite & { oneTimeToken: string }> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('rbac.createInvite');
      return this.createInvite(params);
    }

    const rawToken = crypto.randomBytes(24).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const ttlMs = Math.min(30 * 24, Math.max(1, params.ttlHours ?? 168)) * 60 * 60 * 1000;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);
    const id = `inv_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const email = params.email.toLowerCase().trim();
    const department = params.department.trim() || 'Proposal Management';

    await withTenantTransaction(params.orgId, async ({ db }) => {
      await db.insert(orgInvites).values({
        id,
        organizationId: params.orgId,
        email,
        role: params.role,
        department,
        tokenHash,
        invitedByUid: params.invitedByUid,
        status: 'pending',
        expiresAt,
        createdAt: now,
      });
    });

    await serverAuditLedger.appendDurable({
      orgId: params.orgId,
      actorUid: params.invitedByUid,
      actorEmail: params.invitedByEmail,
      action: 'ORG_INVITE_CREATED',
      resourceType: 'org_invite',
      resourceId: id,
      summary: `Created invitation for role=${params.role} (${department}), expires ${expiresAt.toISOString()}.`,
    });

    return {
      id,
      orgId: params.orgId,
      email,
      role: params.role,
      department,
      invitedByUid: params.invitedByUid,
      status: 'pending',
      expiresAt: expiresAt.toISOString(),
      createdAt: now.toISOString(),
      oneTimeToken: rawToken,
    };
  }

  async lookupInviteByToken(oneTimeToken: string): Promise<InviteLookupResult | null> {
    const tokenHash = crypto.createHash('sha256').update(oneTimeToken).digest('hex');

    if (isPostgresConfigured()) {
      return withSystemTransaction(async ({ client }) => {
        const res = await client.query<{
          id: string;
          organization_id: string;
          email: string;
          role: UserRole;
          department: string;
          status: OrgInvite['status'];
          expires_at: Date;
        }>(`SELECT * FROM meridian_lookup_invite_by_token_hash($1)`, [tokenHash]);
        const row = res.rows[0];
        if (!row) return null;
        return {
          id: row.id,
          orgId: row.organization_id,
          email: row.email,
          role: row.role,
          department: row.department,
          status: row.status,
          expiresAt: toIso(row.expires_at),
        };
      });
    }

    assertDatabaseConfiguredOrTest('rbac.lookupInviteByToken');
    for (const list of this.invitesByOrg.values()) {
      for (const inv of list) {
        try {
          if (crypto.timingSafeEqual(Buffer.from(inv.tokenHash, 'hex'), Buffer.from(tokenHash, 'hex'))) {
            return {
              id: inv.id,
              orgId: inv.orgId,
              email: inv.email,
              role: inv.role,
              department: inv.department,
              status: inv.status,
              expiresAt: inv.expiresAt,
            };
          }
        } catch {
          // continue
        }
      }
    }
    return null;
  }

  acceptInvite(params: {
    orgId: string;
    oneTimeToken: string;
    uid: string;
    email: string;
    displayName: string;
  }): OrgMembershipRecord {
    const tokenHash = crypto.createHash('sha256').update(params.oneTimeToken).digest('hex');
    const list = this.invitesByOrg.get(params.orgId) ?? [];
    const invite = list.find((inv) => {
      try {
        return crypto.timingSafeEqual(Buffer.from(inv.tokenHash, 'hex'), Buffer.from(tokenHash, 'hex'));
      } catch {
        return false;
      }
    });

    if (!invite) {
      throw new Error('INVITE_INVALID');
    }
    if (invite.status !== 'pending') {
      throw new Error('INVITE_NOT_PENDING');
    }
    if (new Date(invite.expiresAt).getTime() < Date.now()) {
      invite.status = 'expired';
      throw new Error('INVITE_EXPIRED');
    }
    if (invite.email.toLowerCase() !== params.email.toLowerCase().trim()) {
      throw new Error('INVITE_EMAIL_MISMATCH');
    }

    invite.status = 'accepted';
    invite.acceptedAt = new Date().toISOString();
    this.persistenceHooks?.onInviteUpsert?.(invite);

    const member: OrgMembershipRecord = {
      orgId: params.orgId,
      uid: params.uid,
      email: params.email.toLowerCase().trim(),
      displayName: params.displayName,
      role: invite.role,
      department: invite.department,
      status: 'active',
      joinedAt: new Date().toISOString(),
    };
    this.registerMember(member);

    serverAuditLedger.append({
      orgId: params.orgId,
      actorUid: params.uid,
      actorEmail: params.email,
      action: 'ORG_INVITE_ACCEPTED',
      resourceType: 'org_invite',
      resourceId: invite.id,
      summary: `Accepted invitation and joined organization as ${member.role}.`,
    });

    return member;
  }

  async acceptInviteDurable(params: {
    orgId: string;
    oneTimeToken: string;
    uid: string;
    email: string;
    displayName: string;
  }): Promise<OrgMembershipRecord> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('rbac.acceptInvite');
      return this.acceptInvite(params);
    }

    const tokenHash = crypto.createHash('sha256').update(params.oneTimeToken).digest('hex');
    const now = new Date();

    const member = await withTenantTransaction(params.orgId, async ({ db }) => {
      const rows = await db
        .select()
        .from(orgInvites)
        .where(and(eq(orgInvites.organizationId, params.orgId), eq(orgInvites.tokenHash, tokenHash)))
        .limit(1);
      const invite = rows[0];
      if (!invite) throw new Error('INVITE_INVALID');
      if (invite.status !== 'pending') throw new Error('INVITE_NOT_PENDING');
      if (invite.expiresAt.getTime() < now.getTime()) {
        await db
          .update(orgInvites)
          .set({ status: 'expired' })
          .where(and(eq(orgInvites.organizationId, params.orgId), eq(orgInvites.id, invite.id)));
        throw new Error('INVITE_EXPIRED');
      }
      if (invite.email.toLowerCase() !== params.email.toLowerCase().trim()) {
        throw new Error('INVITE_EMAIL_MISMATCH');
      }

      await db
        .update(orgInvites)
        .set({ status: 'accepted', acceptedAt: now })
        .where(and(eq(orgInvites.organizationId, params.orgId), eq(orgInvites.id, invite.id)));

      const emailLower = params.email.toLowerCase().trim();
      await db
        .insert(orgMembers)
        .values({
          organizationId: params.orgId,
          userId: params.uid,
          email: emailLower,
          displayName: params.displayName,
          role: invite.role,
          department: invite.department,
          status: 'active',
        })
        .onConflictDoUpdate({
          target: [orgMembers.organizationId, orgMembers.userId],
          set: {
            email: emailLower,
            displayName: params.displayName,
            role: invite.role,
            department: invite.department,
            status: 'active',
          },
        });

      return {
        orgId: params.orgId,
        uid: params.uid,
        email: emailLower,
        displayName: params.displayName,
        role: invite.role as UserRole,
        department: invite.department,
        status: 'active' as const,
        joinedAt: now.toISOString(),
        inviteId: invite.id,
      };
    });

    await serverAuditLedger.appendDurable({
      orgId: params.orgId,
      actorUid: params.uid,
      actorEmail: params.email,
      action: 'ORG_INVITE_ACCEPTED',
      resourceType: 'org_invite',
      resourceId: member.inviteId,
      summary: `Accepted invitation and joined organization as ${member.role}.`,
    });

    const { inviteId: _omit, ...publicMember } = member;
    return publicMember;
  }

  revokeInvite(params: {
    orgId: string;
    inviteId: string;
    actorUid: string;
    actorEmail: string;
  }): OrgInvite {
    const list = this.invitesByOrg.get(params.orgId) ?? [];
    const invite = list.find((i) => i.id === params.inviteId);
    if (!invite) {
      throw new Error('INVITE_NOT_FOUND');
    }
    invite.status = 'revoked';
    invite.revokedAt = new Date().toISOString();
    this.persistenceHooks?.onInviteUpsert?.(invite);

    serverAuditLedger.append({
      orgId: params.orgId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: 'ORG_INVITE_REVOKED',
      resourceType: 'org_invite',
      resourceId: invite.id,
      summary: `Revoked pending invitation ${invite.id}.`,
    });

    const { tokenHash: _omit, ...publicInvite } = invite;
    return publicInvite;
  }

  async revokeInviteDurable(params: {
    orgId: string;
    inviteId: string;
    actorUid: string;
    actorEmail: string;
  }): Promise<OrgInvite> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('rbac.revokeInvite');
      return this.revokeInvite(params);
    }

    const now = new Date();
    const updated = await withTenantTransaction(params.orgId, async ({ db }) => {
      const rows = await db
        .select()
        .from(orgInvites)
        .where(and(eq(orgInvites.organizationId, params.orgId), eq(orgInvites.id, params.inviteId)))
        .limit(1);
      const inv = rows[0];
      if (!inv) throw new Error('INVITE_NOT_FOUND');

      await db
        .update(orgInvites)
        .set({ status: 'revoked', revokedAt: now })
        .where(and(eq(orgInvites.organizationId, params.orgId), eq(orgInvites.id, params.inviteId)));

      return {
        id: inv.id,
        orgId: inv.organizationId,
        email: inv.email,
        role: inv.role as UserRole,
        department: inv.department,
        invitedByUid: inv.invitedByUid,
        status: 'revoked' as const,
        expiresAt: toIso(inv.expiresAt),
        revokedAt: now.toISOString(),
        createdAt: toIso(inv.createdAt),
      };
    });

    await serverAuditLedger.appendDurable({
      orgId: params.orgId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: 'ORG_INVITE_REVOKED',
      resourceType: 'org_invite',
      resourceId: updated.id,
      summary: `Revoked pending invitation ${updated.id}.`,
    });

    return updated;
  }

  listInvites(orgId: string): OrgInvite[] {
    const now = Date.now();
    return (this.invitesByOrg.get(orgId) ?? []).map(({ tokenHash: _omit, ...inv }) => ({
      ...inv,
      status:
        inv.status === 'pending' && new Date(inv.expiresAt).getTime() < now
          ? 'expired'
          : inv.status,
    }));
  }

  async listInvitesDurable(orgId: string): Promise<OrgInvite[]> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('rbac.listInvites');
      return this.listInvites(orgId);
    }

    const now = Date.now();
    return withTenantTransaction(orgId, async ({ db }) => {
      const rows = await db
        .select()
        .from(orgInvites)
        .where(eq(orgInvites.organizationId, orgId))
        .orderBy(desc(orgInvites.createdAt));
      return rows.map((row) => ({
        id: row.id,
        orgId: row.organizationId,
        email: row.email,
        role: row.role as UserRole,
        department: row.department,
        invitedByUid: row.invitedByUid,
        status: (row.status === 'pending' && row.expiresAt.getTime() < now
          ? 'expired'
          : row.status) as OrgInvite['status'],
        expiresAt: toIso(row.expiresAt),
        acceptedAt: row.acceptedAt ? toIso(row.acceptedAt) : undefined,
        revokedAt: row.revokedAt ? toIso(row.revokedAt) : undefined,
        createdAt: toIso(row.createdAt),
      }));
    });
  }

  resetForTesting(): void {
    this.orgNames.clear();
    this.membersByOrg.clear();
    this.invitesByOrg.clear();
    this.policyByOrg.clear();
  }
}

export const tenantRbacService = new TenantRbacService();

/**
 * Express middleware enforcing tenant membership and allowed roles on organization-scoped routes.
 * Cross-tenant requests ALWAYS receive HTTP 403 Forbidden.
 */
export function requireOrgRole(allowedRoles: UserRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const user = req.authUser;
    const orgId = String(
      req.params.orgId || req.body?.orgId || req.headers['x-meridian-org-id'] || '',
    ).trim();

    if (!user) {
      res.status(401).json({
        error: 'Authentication required.',
        code: 'AUTH_REQUIRED',
        requestId: req.requestId,
      });
      return;
    }
    if (!orgId || !/^[a-zA-Z0-9_-]{2,128}$/.test(orgId)) {
      res.status(400).json({
        error: 'Valid organization identifier (orgId) is required.',
        code: 'INVALID_ORG_ID',
        requestId: req.requestId,
      });
      return;
    }

    void (async () => {
      try {
        const member =
          (await tenantRbacService.getMemberDurable(orgId, user.uid)) ??
          tenantRbacService.ensureDefaultPersonalOrg(orgId, user.uid, user.email, user.name);

        if (!member) {
          res.status(403).json({
            error: 'Forbidden: caller is not an authorized member of this organization.',
            code: 'CROSS_TENANT_FORBIDDEN',
            requestId: req.requestId,
          });
          return;
        }

        if (!roleMatchesAllowed(member.role, allowedRoles)) {
          res.status(403).json({
            error: `Forbidden: role "${member.role}" is not permitted to perform this action.`,
            code: 'INSUFFICIENT_ROLE',
            requestId: req.requestId,
          });
          return;
        }

        req.orgMember = member;
        next();
      } catch (err) {
        next(err);
      }
    })();
  };
}
