import crypto from 'node:crypto';
import { and, asc, count, desc, eq, ilike, or, sql } from 'drizzle-orm';
import { runHybridSearch } from '../../lib/chunkingAndSearch.ts';
import type {
  BuyerClarificationItem,
  ClaimVerificationItem,
  CoordinateConfidence,
  DraftApprovalRecord,
  DraftCitation,
  DraftComment,
  DraftVersionSnapshot,
  ExportGateReport,
  ExtractionCoverageReport,
  HybridSearchHit,
  HybridSearchResponse,
  KbChunk,
  KbDocType,
  KbDocument,
  KbVersion,
  OrgAnalyticsSummary,
  PaginatedResult,
  QualityFlag,
  RequirementCategory,
  ResponseDraft,
  RfpDocument,
  RfpRequirement,
  RfpSection,
  VerificationStatus,
} from '../../types/domain.ts';
import { getServerConfig } from '../config.ts';
import {
  assertDatabaseConfiguredOrTest,
  isPostgresConfigured,
  withTenantTransaction,
} from '../db/pool.ts';
import {
  buyerClarifications,
  draftApprovals,
  draftComments,
  draftVersions,
  exportArtifacts,
  kbChunks,
  kbDocuments,
  kbVersions,
  responseDrafts,
  rfpDocuments,
  rfpRequirements,
  rfpSections,
} from '../db/schema.ts';

export interface ExportArtifactRecord {
  id: string;
  orgId: string;
  rfpId: string;
  format: 'xlsx' | 'markdown';
  fileName: string;
  sha256Hash: string;
  exportedByUid: string;
  exportedByEmail: string;
  exportedRowCount: number;
  approvedSnapshot: Record<string, unknown>;
  gateReport: ExportGateReport;
  createdAt: string;
}

export interface RequirementQueryFilter {
  rfpId?: string;
  category?: RequirementCategory | 'all';
  verificationStatus?: VerificationStatus | 'all';
  flaggedOnly?: boolean;
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface KbQueryFilter {
  status?: string;
  department?: string;
  docType?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}

function toIso(value: Date | string | null | undefined): string {
  if (!value) return new Date().toISOString();
  return value instanceof Date ? value.toISOString() : String(value);
}

function mapRfpRow(row: typeof rfpDocuments.$inferSelect): RfpDocument {
  return {
    id: row.id,
    orgId: row.organizationId,
    ownerId: row.ownerId,
    title: row.title,
    issuerName: row.issuerName,
    fileName: row.fileName,
    fileType: row.fileType as RfpDocument['fileType'],
    fileSizeBytes: row.fileSizeBytes,
    storageObjectKey: row.storageObjectKey,
    sha256Hash: row.sha256Hash,
    status: row.status as RfpDocument['status'],
    submissionDeadline: row.submissionDeadline,
    responseFormatRules: row.responseFormatRules,
    mandatoryConditions: (row.mandatoryConditions as string[]) ?? [],
    pageCount: row.pageCount,
    tableCount: row.tableCount,
    requirementCount: row.requirementCount,
    flaggedCount: row.flaggedCount,
    verifiedCount: row.verifiedCount,
    phiFlagCount: row.phiFlagCount,
    injectionFlagCount: row.injectionFlagCount,
    securitySummary: row.securitySummary,
    coverageReport: (row.coverageReport as ExtractionCoverageReport | null) ?? undefined,
    errorMessage: row.errorMessage || '',
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function mapSectionRow(row: typeof rfpSections.$inferSelect): RfpSection {
  return {
    id: row.id,
    orgId: row.organizationId,
    rfpId: row.rfpId,
    ownerId: 'server',
    pageNumber: row.pageNumber,
    sectionLabel: row.sectionLabel,
    contentType: row.contentType as RfpSection['contentType'],
    rawContent: row.rawContent,
    orderIndex: row.orderIndex,
    coordinateConfidence: (row.coordinateConfidence as CoordinateConfidence) ?? 'exact',
    createdAt: toIso(row.createdAt),
  };
}

function mapRequirementRow(row: typeof rfpRequirements.$inferSelect): RfpRequirement {
  return {
    id: row.id,
    orgId: row.organizationId,
    rfpId: row.rfpId,
    ownerId: row.lastEditedByUid ?? 'server',
    requirementCode: row.requirementCode,
    title: row.title,
    requirementText: row.requirementText,
    category: row.category as RequirementCategory,
    isMandatory: row.isMandatory,
    responseFormat: row.responseFormat,
    deadlineNote: row.deadlineNote,
    sourceCitation: row.sourceCitation,
    sourceExcerpt: row.sourceExcerpt,
    coordinateConfidence: (row.coordinateConfidence as CoordinateConfidence) ?? 'exact',
    qualityFlags: (row.qualityFlags as QualityFlag[]) ?? [],
    conflictNotes: row.conflictNotes,
    relatedRequirementIds: (row.relatedRequirementIds as string[]) ?? [],
    verificationStatus: row.verificationStatus as VerificationStatus,
    origin: (row.origin as 'ai_extracted' | 'human_edited') ?? 'ai_extracted',
    assignedDepartment: row.assignedDepartment,
    lastEditedByUid: row.lastEditedByUid ?? undefined,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function mapKbDocRow(row: typeof kbDocuments.$inferSelect): KbDocument {
  return {
    id: row.id,
    orgId: row.organizationId,
    ownerId: row.ownerId,
    title: row.title,
    docType: row.docType as KbDocType,
    department: row.department,
    tags: (row.tags as string[]) ?? [],
    currentVersion: row.currentVersion,
    status: row.status as KbDocument['status'],
    indexingStatus: (row.indexingStatus as KbDocument['indexingStatus']) ?? 'indexed',
    indexingError: row.indexingError ?? undefined,
    effectiveDate: row.effectiveDate ?? '',
    expiryDate: row.expiryDate ?? '',
    storageObjectKey: row.storageObjectKey ?? undefined,
    sha256Hash: row.sha256Hash ?? undefined,
    chunkCount: row.chunkCount,
    reusedChunkCount: row.reusedChunkCount,
    newChunkCount: row.newChunkCount,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function mapKbVersionRow(row: typeof kbVersions.$inferSelect): KbVersion {
  return {
    id: row.id,
    orgId: row.organizationId,
    kbDocId: row.kbDocId,
    ownerId: 'server',
    versionNumber: row.versionNumber,
    fileName: row.fileName,
    sha256Hash: row.sha256Hash,
    changeSummary: row.changeSummary,
    chunkCount: row.chunkCount,
    reusedChunkCount: row.reusedChunkCount,
    newChunkCount: row.newChunkCount,
    createdAt: toIso(row.createdAt),
  };
}

function mapKbChunkRow(row: typeof kbChunks.$inferSelect): KbChunk {
  return {
    id: row.id,
    orgId: row.organizationId,
    kbDocId: row.kbDocId,
    kbDocTitle: row.kbDocTitle,
    docType: row.docType as KbDocType,
    department: row.department,
    versionNumber: row.versionNumber,
    ownerId: 'server',
    chunkIndex: row.chunkIndex,
    sectionHeading: row.sectionHeading,
    pageNumber: row.pageNumber,
    coordinateConfidence: (row.coordinateConfidence as CoordinateConfidence) ?? 'exact',
    content: row.content,
    contentHash: row.contentHash,
    docStatus: row.docStatus as KbDocument['status'],
    expiryDate: row.expiryDate ?? '',
    isActive: row.isActive,
    embedding: Array.isArray(row.embedding) ? row.embedding : [],
    embeddingModel: row.embeddingModel ?? undefined,
    embeddingVersion: row.embeddingVersion ?? undefined,
    embeddingDimensions: row.embeddingDimensions ?? undefined,
    createdAt: toIso(row.createdAt),
  };
}

function mapClarificationRow(row: typeof buyerClarifications.$inferSelect): BuyerClarificationItem {
  return {
    id: row.id,
    orgId: row.organizationId,
    rfpId: row.rfpId,
    requirementId: row.requirementId,
    requirementCode: row.requirementCode,
    question: row.question,
    rationale: row.rationale,
    sourceCitation: row.sourceCitation,
    status: row.status as BuyerClarificationItem['status'],
    buyerAnswer: row.buyerAnswer,
    createdByUid: row.createdByUid ?? undefined,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

/**
 * Authoritative server-side Enterprise Repository.
 * - When PostgreSQL is configured (DATABASE_URL set), 100% of reads and writes execute
 *   against PostgreSQL inside `withTenantTransaction` (FORCE ROW LEVEL SECURITY) with
 *   zero reliance on in-memory Maps and zero swallowed DB errors.
 * - When DATABASE_URL is unset (unit tests or zero-DB local preview), uses an explicit
 *   tenant-partitioned in-memory fallback.
 */
export class EnterpriseRepository {
  private readonly rfpsByOrg = new Map<string, Map<string, RfpDocument>>();
  private readonly sectionsByOrg = new Map<string, Map<string, RfpSection[]>>();
  private readonly requirementsByOrg = new Map<string, Map<string, RfpRequirement>>();
  private readonly kbDocsByOrg = new Map<string, Map<string, KbDocument>>();
  private readonly kbVersionsByOrg = new Map<string, Map<string, KbVersion[]>>();
  private readonly kbChunksByOrg = new Map<string, Map<string, KbChunk>>();
  private readonly draftsByOrg = new Map<string, Map<string, ResponseDraft>>();
  private readonly clarificationsByOrg = new Map<string, Map<string, BuyerClarificationItem>>();
  private readonly exportsByOrg = new Map<string, ExportArtifactRecord[]>();

  private orgMap<T>(root: Map<string, Map<string, T>>, orgId: string): Map<string, T> {
    assertDatabaseConfiguredOrTest('enterpriseRepo');
    let m = root.get(orgId);
    if (!m) {
      m = new Map();
      root.set(orgId, m);
    }
    return m;
  }

  // ---- RFPs ----

  async saveRfpBundle(params: {
    orgId: string;
    rfp: RfpDocument;
    sections: RfpSection[];
    requirements: RfpRequirement[];
  }): Promise<void> {
    const { orgId, rfp, sections, requirements } = params;
    if (rfp.orgId !== orgId) throw new Error('CROSS_TENANT_WRITE_REJECTED');

    if (isPostgresConfigured()) {
      await withTenantTransaction(orgId, async ({ db }) => {
        await db
          .insert(rfpDocuments)
          .values({
            id: rfp.id,
            organizationId: orgId,
            ownerId: rfp.ownerId,
            title: rfp.title,
            issuerName: rfp.issuerName,
            fileName: rfp.fileName,
            fileType: rfp.fileType,
            fileSizeBytes: rfp.fileSizeBytes,
            storageObjectKey: rfp.storageObjectKey || `${orgId}/${rfp.id}`,
            sha256Hash: rfp.sha256Hash,
            status: rfp.status,
            submissionDeadline: rfp.submissionDeadline,
            responseFormatRules: rfp.responseFormatRules,
            mandatoryConditions: rfp.mandatoryConditions,
            pageCount: rfp.pageCount,
            tableCount: rfp.tableCount,
            requirementCount: rfp.requirementCount,
            flaggedCount: rfp.flaggedCount,
            verifiedCount: rfp.verifiedCount,
            phiFlagCount: rfp.phiFlagCount,
            injectionFlagCount: rfp.injectionFlagCount,
            securitySummary: rfp.securitySummary,
            coverageReport: rfp.coverageReport ?? null,
            errorMessage: rfp.errorMessage ?? '',
          })
          .onConflictDoUpdate({
            target: rfpDocuments.id,
            set: {
              status: rfp.status,
              requirementCount: rfp.requirementCount,
              flaggedCount: rfp.flaggedCount,
              verifiedCount: rfp.verifiedCount,
              securitySummary: rfp.securitySummary,
              coverageReport: rfp.coverageReport ?? null,
              errorMessage: rfp.errorMessage ?? '',
              updatedAt: new Date(),
            },
          });

        for (const s of sections) {
          await db
            .insert(rfpSections)
            .values({
              id: s.id,
              organizationId: orgId,
              rfpId: rfp.id,
              pageNumber: s.pageNumber,
              sectionLabel: s.sectionLabel,
              contentType: s.contentType,
              rawContent: s.rawContent,
              orderIndex: s.orderIndex,
              coordinateConfidence: s.coordinateConfidence ?? 'exact',
            })
            .onConflictDoNothing();
        }

        for (const r of requirements) {
          await db
            .insert(rfpRequirements)
            .values({
              id: r.id,
              organizationId: orgId,
              rfpId: rfp.id,
              requirementCode: r.requirementCode,
              title: r.title,
              requirementText: r.requirementText,
              category: r.category,
              isMandatory: r.isMandatory,
              responseFormat: r.responseFormat,
              deadlineNote: r.deadlineNote,
              sourceCitation: r.sourceCitation,
              sourceExcerpt: r.sourceExcerpt,
              coordinateConfidence: r.coordinateConfidence ?? 'exact',
              qualityFlags: r.qualityFlags,
              conflictNotes: r.conflictNotes,
              relatedRequirementIds: r.relatedRequirementIds ?? [],
              verificationStatus: r.verificationStatus,
              origin: r.origin ?? 'ai_extracted',
              assignedDepartment: r.assignedDepartment,
              lastEditedByUid: r.lastEditedByUid ?? null,
            })
            .onConflictDoNothing();
        }
      });
      return;
    }

    this.orgMap(this.rfpsByOrg, orgId).set(rfp.id, { ...rfp });
    this.orgMap(this.sectionsByOrg, orgId).set(rfp.id, sections.map((s) => ({ ...s })));
    const reqMap = this.orgMap(this.requirementsByOrg, orgId);
    for (const r of requirements) {
      reqMap.set(r.id, { ...r });
    }
  }

  async listRfps(orgId: string, page = 1, pageSize = 50): Promise<PaginatedResult<RfpDocument>> {
    const safePage = Math.max(1, page);
    const safeSize = Math.min(200, Math.max(1, pageSize));
    const offset = (safePage - 1) * safeSize;

    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const [{ total }] = await db
          .select({ total: count() })
          .from(rfpDocuments)
          .where(eq(rfpDocuments.organizationId, orgId));
        const rows = await db
          .select()
          .from(rfpDocuments)
          .where(eq(rfpDocuments.organizationId, orgId))
          .orderBy(desc(rfpDocuments.createdAt))
          .limit(safeSize)
          .offset(offset);
        return {
          items: rows.map(mapRfpRow),
          total: Number(total),
          page: safePage,
          pageSize: safeSize,
          hasMore: offset + rows.length < Number(total),
        };
      });
    }

    const all = Array.from(this.orgMap(this.rfpsByOrg, orgId).values()).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    return {
      items: all.slice(offset, offset + safeSize),
      total: all.length,
      page: safePage,
      pageSize: safeSize,
      hasMore: offset + safeSize < all.length,
    };
  }

  async getRfp(orgId: string, rfpId: string): Promise<RfpDocument | null> {
    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const rows = await db
          .select()
          .from(rfpDocuments)
          .where(and(eq(rfpDocuments.organizationId, orgId), eq(rfpDocuments.id, rfpId)))
          .limit(1);
        return rows[0] ? mapRfpRow(rows[0]) : null;
      });
    }
    return this.orgMap(this.rfpsByOrg, orgId).get(rfpId) ?? null;
  }

  async getRfpSections(orgId: string, rfpId: string): Promise<RfpSection[]> {
    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const rows = await db
          .select()
          .from(rfpSections)
          .where(and(eq(rfpSections.organizationId, orgId), eq(rfpSections.rfpId, rfpId)))
          .orderBy(asc(rfpSections.orderIndex));
        return rows.map(mapSectionRow);
      });
    }
    return [...(this.orgMap(this.sectionsByOrg, orgId).get(rfpId) ?? [])].sort(
      (a, b) => a.orderIndex - b.orderIndex,
    );
  }

  // ---- Requirements ----

  async listRequirements(
    orgId: string,
    filter: RequirementQueryFilter = {},
  ): Promise<PaginatedResult<RfpRequirement>> {
    const page = Math.max(1, filter.page ?? 1);
    const pageSize = Math.min(500, Math.max(1, filter.pageSize ?? 50));
    const offset = (page - 1) * pageSize;

    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const conditions = [eq(rfpRequirements.organizationId, orgId)];
        if (filter.rfpId) conditions.push(eq(rfpRequirements.rfpId, filter.rfpId));
        if (filter.category && filter.category !== 'all') {
          conditions.push(eq(rfpRequirements.category, filter.category));
        }
        if (filter.verificationStatus && filter.verificationStatus !== 'all') {
          conditions.push(eq(rfpRequirements.verificationStatus, filter.verificationStatus));
        }
        if (filter.flaggedOnly) {
          conditions.push(sql`jsonb_array_length(${rfpRequirements.qualityFlags}) > 0`);
        }
        if (filter.search?.trim()) {
          const pattern = `%${filter.search.trim()}%`;
          conditions.push(
            or(
              ilike(rfpRequirements.requirementCode, pattern),
              ilike(rfpRequirements.title, pattern),
              ilike(rfpRequirements.requirementText, pattern),
              ilike(rfpRequirements.assignedDepartment, pattern),
            )!,
          );
        }

        const whereClause = and(...conditions);
        const [{ total }] = await db
          .select({ total: count() })
          .from(rfpRequirements)
          .where(whereClause);
        const rows = await db
          .select()
          .from(rfpRequirements)
          .where(whereClause)
          .orderBy(asc(rfpRequirements.requirementCode))
          .limit(pageSize)
          .offset(offset);

        return {
          items: rows.map(mapRequirementRow),
          total: Number(total),
          page,
          pageSize,
          hasMore: offset + rows.length < Number(total),
        };
      });
    }

    let items = Array.from(this.orgMap(this.requirementsByOrg, orgId).values());
    if (filter.rfpId) items = items.filter((r) => r.rfpId === filter.rfpId);
    if (filter.category && filter.category !== 'all') {
      items = items.filter((r) => r.category === filter.category);
    }
    if (filter.verificationStatus && filter.verificationStatus !== 'all') {
      items = items.filter((r) => r.verificationStatus === filter.verificationStatus);
    }
    if (filter.flaggedOnly) {
      items = items.filter((r) => r.qualityFlags.length > 0);
    }
    if (filter.search?.trim()) {
      const q = filter.search.trim().toLowerCase();
      items = items.filter(
        (r) =>
          r.requirementCode.toLowerCase().includes(q) ||
          r.title.toLowerCase().includes(q) ||
          r.requirementText.toLowerCase().includes(q) ||
          r.assignedDepartment.toLowerCase().includes(q),
      );
    }

    items.sort((a, b) => a.requirementCode.localeCompare(b.requirementCode));
    return {
      items: items.slice(offset, offset + pageSize),
      total: items.length,
      page,
      pageSize,
      hasMore: offset + pageSize < items.length,
    };
  }

  async getRequirement(orgId: string, requirementId: string): Promise<RfpRequirement | null> {
    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const rows = await db
          .select()
          .from(rfpRequirements)
          .where(and(eq(rfpRequirements.organizationId, orgId), eq(rfpRequirements.id, requirementId)))
          .limit(1);
        return rows[0] ? mapRequirementRow(rows[0]) : null;
      });
    }
    return this.orgMap(this.requirementsByOrg, orgId).get(requirementId) ?? null;
  }

  async addManualRequirement(
    orgId: string,
    requirement: RfpRequirement,
  ): Promise<RfpRequirement> {
    if (requirement.orgId !== orgId) throw new Error('CROSS_TENANT_WRITE_REJECTED');
    const now = new Date().toISOString();
    const persisted: RfpRequirement = {
      ...requirement,
      origin: 'human_edited',
      updatedAt: now,
    };

    if (isPostgresConfigured()) {
      await withTenantTransaction(orgId, async ({ db }) => {
        await db.insert(rfpRequirements).values({
          id: persisted.id,
          organizationId: orgId,
          rfpId: persisted.rfpId,
          requirementCode: persisted.requirementCode,
          title: persisted.title,
          requirementText: persisted.requirementText,
          category: persisted.category,
          isMandatory: persisted.isMandatory,
          responseFormat: persisted.responseFormat,
          deadlineNote: persisted.deadlineNote,
          sourceCitation: persisted.sourceCitation,
          sourceExcerpt: persisted.sourceExcerpt,
          coordinateConfidence: persisted.coordinateConfidence ?? 'exact',
          qualityFlags: persisted.qualityFlags,
          conflictNotes: persisted.conflictNotes,
          relatedRequirementIds: persisted.relatedRequirementIds ?? [],
          verificationStatus: persisted.verificationStatus,
          origin: 'human_edited',
          assignedDepartment: persisted.assignedDepartment,
          lastEditedByUid: persisted.lastEditedByUid ?? persisted.ownerId,
        });

        await db.execute(sql`
          UPDATE rfp_documents d
          SET
            requirement_count = (SELECT COUNT(*) FROM rfp_requirements r WHERE r.organization_id = ${orgId} AND r.rfp_id = ${persisted.rfpId}),
            verified_count = (SELECT COUNT(*) FROM rfp_requirements r WHERE r.organization_id = ${orgId} AND r.rfp_id = ${persisted.rfpId} AND r.verification_status = 'verified'),
            flagged_count = (SELECT COUNT(*) FROM rfp_requirements r WHERE r.organization_id = ${orgId} AND r.rfp_id = ${persisted.rfpId} AND jsonb_array_length(r.quality_flags) > 0),
            updated_at = NOW()
          WHERE d.organization_id = ${orgId} AND d.id = ${persisted.rfpId}
        `);
      });
      return persisted;
    }

    const reqMap = this.orgMap(this.requirementsByOrg, orgId);
    reqMap.set(persisted.id, persisted);

    const rfp = this.orgMap(this.rfpsByOrg, orgId).get(persisted.rfpId);
    if (rfp) {
      const siblings = Array.from(reqMap.values()).filter((r) => r.rfpId === persisted.rfpId);
      rfp.requirementCount = siblings.length;
      rfp.verifiedCount = siblings.filter((r) => r.verificationStatus === 'verified').length;
      rfp.flaggedCount = siblings.filter((r) => r.qualityFlags.length > 0).length;
      rfp.updatedAt = persisted.updatedAt;
    }

    return persisted;
  }

  async updateRequirement(
    orgId: string,
    requirementId: string,
    updates: Partial<
      Pick<
        RfpRequirement,
        | 'title'
        | 'requirementText'
        | 'category'
        | 'isMandatory'
        | 'verificationStatus'
        | 'assignedDepartment'
        | 'conflictNotes'
        | 'deadlineNote'
        | 'responseFormat'
        | 'qualityFlags'
      >
    >,
    actorUid: string,
  ): Promise<RfpRequirement | null> {
    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const rows = await db
          .select()
          .from(rfpRequirements)
          .where(and(eq(rfpRequirements.organizationId, orgId), eq(rfpRequirements.id, requirementId)))
          .limit(1);
        if (!rows[0]) return null;
        const existing = mapRequirementRow(rows[0]);
        const now = new Date();
        const updated: RfpRequirement = {
          ...existing,
          ...updates,
          origin: 'human_edited',
          lastEditedByUid: actorUid,
          lastEditedAt: now.toISOString(),
          updatedAt: now.toISOString(),
        };

        await db
          .update(rfpRequirements)
          .set({
            title: updated.title,
            requirementText: updated.requirementText,
            category: updated.category,
            isMandatory: updated.isMandatory,
            verificationStatus: updated.verificationStatus,
            assignedDepartment: updated.assignedDepartment,
            conflictNotes: updated.conflictNotes,
            deadlineNote: updated.deadlineNote,
            responseFormat: updated.responseFormat,
            qualityFlags: updated.qualityFlags,
            origin: 'human_edited',
            lastEditedByUid: actorUid,
            updatedAt: now,
          })
          .where(and(eq(rfpRequirements.organizationId, orgId), eq(rfpRequirements.id, requirementId)));

        await db.execute(sql`
          UPDATE rfp_documents d
          SET
            verified_count = (SELECT COUNT(*) FROM rfp_requirements r WHERE r.organization_id = ${orgId} AND r.rfp_id = ${existing.rfpId} AND r.verification_status = 'verified'),
            flagged_count = (SELECT COUNT(*) FROM rfp_requirements r WHERE r.organization_id = ${orgId} AND r.rfp_id = ${existing.rfpId} AND jsonb_array_length(r.quality_flags) > 0),
            updated_at = NOW()
          WHERE d.organization_id = ${orgId} AND d.id = ${existing.rfpId}
        `);

        return updated;
      });
    }

    const reqMap = this.orgMap(this.requirementsByOrg, orgId);
    const existing = reqMap.get(requirementId);
    if (!existing) return null;

    const now = new Date().toISOString();
    const updated: RfpRequirement = {
      ...existing,
      ...updates,
      origin: 'human_edited',
      lastEditedByUid: actorUid,
      lastEditedAt: now,
      updatedAt: now,
    };
    reqMap.set(requirementId, updated);

    const rfp = this.orgMap(this.rfpsByOrg, orgId).get(existing.rfpId);
    if (rfp) {
      const siblingReqs = Array.from(reqMap.values()).filter((r) => r.rfpId === existing.rfpId);
      rfp.verifiedCount = siblingReqs.filter((r) => r.verificationStatus === 'verified').length;
      rfp.flaggedCount = siblingReqs.filter((r) => r.qualityFlags.length > 0).length;
      rfp.updatedAt = now;
    }

    return updated;
  }

  // ---- Knowledge Base ----

  async upsertKbDocumentAndChunks(params: {
    orgId: string;
    doc: KbDocument;
    version: KbVersion;
    chunks: KbChunk[];
    deactivatePreviousVersions?: boolean;
  }): Promise<void> {
    const { orgId, doc, version, chunks, deactivatePreviousVersions = true } = params;
    if (doc.orgId !== orgId) throw new Error('CROSS_TENANT_WRITE_REJECTED');

    if (isPostgresConfigured()) {
      const expectedDims = getServerConfig().embeddingDimensions;
      await withTenantTransaction(orgId, async ({ db }) => {
        await db
          .insert(kbDocuments)
          .values({
            id: doc.id,
            organizationId: orgId,
            ownerId: doc.ownerId,
            title: doc.title,
            docType: doc.docType,
            department: doc.department,
            tags: doc.tags,
            currentVersion: doc.currentVersion,
            status: doc.status,
            indexingStatus: doc.indexingStatus ?? 'indexed',
            indexingError: doc.indexingError ?? null,
            effectiveDate: doc.effectiveDate || null,
            expiryDate: doc.expiryDate || null,
            storageObjectKey: doc.storageObjectKey ?? null,
            sha256Hash: doc.sha256Hash ?? null,
            chunkCount: doc.chunkCount,
            reusedChunkCount: doc.reusedChunkCount,
            newChunkCount: doc.newChunkCount,
          })
          .onConflictDoUpdate({
            target: kbDocuments.id,
            set: {
              currentVersion: doc.currentVersion,
              status: doc.status,
              indexingStatus: doc.indexingStatus ?? 'indexed',
              indexingError: doc.indexingError ?? null,
              expiryDate: doc.expiryDate || null,
              storageObjectKey: doc.storageObjectKey ?? null,
              sha256Hash: doc.sha256Hash ?? null,
              chunkCount: doc.chunkCount,
              reusedChunkCount: doc.reusedChunkCount,
              newChunkCount: doc.newChunkCount,
              updatedAt: new Date(),
            },
          });

        await db
          .insert(kbVersions)
          .values({
            id: version.id,
            organizationId: orgId,
            kbDocId: doc.id,
            versionNumber: version.versionNumber,
            fileName: version.fileName,
            storageObjectKey: doc.storageObjectKey || `${orgId}/kb/${doc.id}/v${version.versionNumber}`,
            sha256Hash: version.sha256Hash,
            changeSummary: version.changeSummary,
            chunkCount: version.chunkCount,
            reusedChunkCount: version.reusedChunkCount,
            newChunkCount: version.newChunkCount,
          })
          .onConflictDoNothing();

        if (deactivatePreviousVersions) {
          await db
            .update(kbChunks)
            .set({ isActive: false, docStatus: 'superseded' })
            .where(and(eq(kbChunks.organizationId, orgId), eq(kbChunks.kbDocId, doc.id)));
        }

        for (const chunk of chunks) {
          await db
            .insert(kbChunks)
            .values({
              id: chunk.id,
              organizationId: orgId,
              kbDocId: chunk.kbDocId,
              kbDocTitle: chunk.kbDocTitle,
              docType: chunk.docType,
              department: chunk.department,
              versionNumber: chunk.versionNumber,
              chunkIndex: chunk.chunkIndex,
              sectionHeading: chunk.sectionHeading,
              pageNumber: chunk.pageNumber,
              coordinateConfidence: chunk.coordinateConfidence ?? 'exact',
              content: chunk.content,
              contentHash: chunk.contentHash,
              docStatus: chunk.docStatus,
              expiryDate: chunk.expiryDate || null,
              isActive: chunk.isActive,
              embedding: chunk.embedding.length === expectedDims ? chunk.embedding : null,
              embeddingModel: chunk.embeddingModel ?? null,
              embeddingVersion: chunk.embeddingVersion ?? null,
              embeddingDimensions: chunk.embeddingDimensions ?? (chunk.embedding.length || null),
            })
            .onConflictDoNothing();
        }
      });
      return;
    }

    this.orgMap(this.kbDocsByOrg, orgId).set(doc.id, { ...doc });

    const verMap = this.orgMap(this.kbVersionsByOrg, orgId);
    const existingVers = verMap.get(doc.id) ?? [];
    verMap.set(doc.id, [version, ...existingVers]);

    const chunkMap = this.orgMap(this.kbChunksByOrg, orgId);
    if (deactivatePreviousVersions) {
      for (const [cid, existingChunk] of chunkMap.entries()) {
        if (existingChunk.kbDocId === doc.id) {
          chunkMap.set(cid, { ...existingChunk, isActive: false, docStatus: 'superseded' });
        }
      }
    }
    for (const chunk of chunks) {
      chunkMap.set(chunk.id, { ...chunk });
    }
  }

  async listKbDocuments(orgId: string, filter: KbQueryFilter = {}): Promise<PaginatedResult<KbDocument>> {
    const page = Math.max(1, filter.page ?? 1);
    const pageSize = Math.min(200, Math.max(1, filter.pageSize ?? 50));
    const offset = (page - 1) * pageSize;

    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const conditions = [eq(kbDocuments.organizationId, orgId)];
        if (filter.status && filter.status !== 'all') {
          conditions.push(eq(kbDocuments.status, filter.status));
        }
        if (filter.department && filter.department !== 'all') {
          conditions.push(eq(kbDocuments.department, filter.department));
        }
        if (filter.docType && filter.docType !== 'all') {
          conditions.push(eq(kbDocuments.docType, filter.docType));
        }
        if (filter.search?.trim()) {
          const pattern = `%${filter.search.trim()}%`;
          conditions.push(
            or(
              ilike(kbDocuments.title, pattern),
              ilike(kbDocuments.department, pattern),
              sql`${kbDocuments.tags}::text ILIKE ${pattern}`,
            )!,
          );
        }

        const whereClause = and(...conditions);
        const [{ total }] = await db
          .select({ total: count() })
          .from(kbDocuments)
          .where(whereClause);
        const rows = await db
          .select()
          .from(kbDocuments)
          .where(whereClause)
          .orderBy(desc(kbDocuments.updatedAt))
          .limit(pageSize)
          .offset(offset);

        return {
          items: rows.map(mapKbDocRow),
          total: Number(total),
          page,
          pageSize,
          hasMore: offset + rows.length < Number(total),
        };
      });
    }

    let items = Array.from(this.orgMap(this.kbDocsByOrg, orgId).values());
    if (filter.status && filter.status !== 'all') {
      items = items.filter((d) => d.status === filter.status);
    }
    if (filter.department && filter.department !== 'all') {
      items = items.filter((d) => d.department === filter.department);
    }
    if (filter.docType && filter.docType !== 'all') {
      items = items.filter((d) => d.docType === filter.docType);
    }
    if (filter.search?.trim()) {
      const q = filter.search.trim().toLowerCase();
      items = items.filter(
        (d) =>
          d.title.toLowerCase().includes(q) ||
          d.department.toLowerCase().includes(q) ||
          d.tags.some((t) => t.toLowerCase().includes(q)),
      );
    }

    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      items: items.slice(offset, offset + pageSize),
      total: items.length,
      page,
      pageSize,
      hasMore: offset + pageSize < items.length,
    };
  }

  async getKbDocument(orgId: string, kbDocId: string): Promise<KbDocument | null> {
    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const rows = await db
          .select()
          .from(kbDocuments)
          .where(and(eq(kbDocuments.organizationId, orgId), eq(kbDocuments.id, kbDocId)))
          .limit(1);
        return rows[0] ? mapKbDocRow(rows[0]) : null;
      });
    }
    return this.orgMap(this.kbDocsByOrg, orgId).get(kbDocId) ?? null;
  }

  async listKbVersions(orgId: string, kbDocId: string): Promise<KbVersion[]> {
    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const rows = await db
          .select()
          .from(kbVersions)
          .where(and(eq(kbVersions.organizationId, orgId), eq(kbVersions.kbDocId, kbDocId)))
          .orderBy(desc(kbVersions.versionNumber));
        return rows.map(mapKbVersionRow);
      });
    }
    return [...(this.orgMap(this.kbVersionsByOrg, orgId).get(kbDocId) ?? [])].sort(
      (a, b) => b.versionNumber - a.versionNumber,
    );
  }

  async updateKbDocumentStatus(
    orgId: string,
    kbDocId: string,
    status: KbDocument['status'],
  ): Promise<KbDocument | null> {
    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const rows = await db
          .select()
          .from(kbDocuments)
          .where(and(eq(kbDocuments.organizationId, orgId), eq(kbDocuments.id, kbDocId)))
          .limit(1);
        if (!rows[0]) return null;
        const currentVer = rows[0].currentVersion;
        const now = new Date();
        await db
          .update(kbDocuments)
          .set({ status, updatedAt: now })
          .where(and(eq(kbDocuments.organizationId, orgId), eq(kbDocuments.id, kbDocId)));
        await db
          .update(kbChunks)
          .set({
            docStatus: status,
            isActive: status === 'active',
          })
          .where(
            and(
              eq(kbChunks.organizationId, orgId),
              eq(kbChunks.kbDocId, kbDocId),
              eq(kbChunks.versionNumber, currentVer),
            ),
          );
        const updated = await db
          .select()
          .from(kbDocuments)
          .where(and(eq(kbDocuments.organizationId, orgId), eq(kbDocuments.id, kbDocId)))
          .limit(1);
        return updated[0] ? mapKbDocRow(updated[0]) : null;
      });
    }

    const doc = this.orgMap(this.kbDocsByOrg, orgId).get(kbDocId);
    if (!doc) return null;
    doc.status = status;
    doc.updatedAt = new Date().toISOString();

    const chunkMap = this.orgMap(this.kbChunksByOrg, orgId);
    for (const [cid, chunk] of chunkMap.entries()) {
      if (chunk.kbDocId === kbDocId) {
        chunkMap.set(cid, {
          ...chunk,
          docStatus: status,
          isActive: status === 'active' && chunk.versionNumber === doc.currentVersion,
        });
      }
    }
    return doc;
  }

  async listKbChunks(orgId: string, options?: { kbDocId?: string; activeOnly?: boolean }): Promise<KbChunk[]> {
    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const conditions = [eq(kbChunks.organizationId, orgId)];
        if (options?.kbDocId) conditions.push(eq(kbChunks.kbDocId, options.kbDocId));
        if (options?.activeOnly) {
          conditions.push(eq(kbChunks.isActive, true));
          conditions.push(eq(kbChunks.docStatus, 'active'));
        }
        const rows = await db
          .select()
          .from(kbChunks)
          .where(and(...conditions))
          .orderBy(asc(kbChunks.chunkIndex));
        return rows.map(mapKbChunkRow);
      });
    }

    let chunks = Array.from(this.orgMap(this.kbChunksByOrg, orgId).values());
    if (options?.kbDocId) {
      chunks = chunks.filter((c) => c.kbDocId === options.kbDocId);
    }
    if (options?.activeOnly) {
      chunks = chunks.filter((c) => c.isActive && c.docStatus === 'active');
    }
    return chunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
  }

  /**
   * Authoritative server-side hybrid search.
   * Uses PostgreSQL `hybrid_search_kb_chunks` (FTS + pgvector(768) RRF k=60) inside
   * a tenant-scoped RLS transaction when PostgreSQL is configured, or tenant-partitioned
   * `runHybridSearch` when running in zero-DB dev/test fallback.
   */
  async hybridSearchKb(params: {
    orgId: string;
    query: string;
    queryEmbedding: number[] | null;
    department?: string;
    docType?: KbDocType | 'all';
    includeOutdated?: boolean;
    topK?: number;
    page?: number;
    pageSize?: number;
  }): Promise<HybridSearchResponse> {
    const {
      orgId,
      query,
      queryEmbedding,
      department = 'all',
      docType = 'all',
      includeOutdated = false,
      topK = 8,
      page = 1,
      pageSize = topK,
    } = params;

    if (isPostgresConfigured()) {
      const expectedDims = getServerConfig().embeddingDimensions;
      const rows = await withTenantTransaction(orgId, async ({ client }) => {
        const vecLiteral =
          queryEmbedding && queryEmbedding.length === expectedDims
            ? `[${queryEmbedding.join(',')}]`
            : null;
        const result = await client.query<{
          chunk_id: string;
          kb_doc_id: string;
          kb_doc_title: string;
          version_number: number;
          page_number: number;
          section_heading: string;
          content: string;
          doc_status: KbDocument['status'];
          expiry_date: string | null;
          lexical_score: number;
          semantic_score: number;
          rrf_score: number;
        }>(
          `SELECT * FROM hybrid_search_kb_chunks($1, $2, $3::vector, $4, $5, $6, $7)`,
          [
            orgId,
            query,
            vecLiteral,
            department === 'all' ? null : department,
            docType === 'all' ? null : docType,
            includeOutdated,
            Math.min(50, Math.max(1, topK)),
          ],
        );
        return result.rows;
      });

      const nowMs = Date.now();
      const hits: HybridSearchHit[] = rows.map((row) => {
        const isExpired = Boolean(row.expiry_date && Date.parse(row.expiry_date) < nowMs);
        const isOutdated = row.doc_status !== 'active' || isExpired;
        const chunk: KbChunk = {
          id: row.chunk_id,
          orgId,
          kbDocId: row.kb_doc_id,
          kbDocTitle: row.kb_doc_title,
          docType: (docType === 'all' ? 'policy' : docType) as KbDocType,
          department: department === 'all' ? 'General' : department,
          versionNumber: row.version_number,
          ownerId: 'server',
          chunkIndex: 0,
          sectionHeading: row.section_heading,
          pageNumber: row.page_number,
          content: row.content,
          contentHash: '',
          docStatus: row.doc_status,
          expiryDate: row.expiry_date ?? '',
          isActive: !isOutdated,
          embedding: [],
          createdAt: new Date().toISOString(),
        };
        return {
          chunk,
          lexicalScore: Number(Number(row.lexical_score).toFixed(4)),
          semanticScore: Number(Number(row.semantic_score).toFixed(4)),
          rrfScore: Number(Number(row.rrf_score).toFixed(5)),
          isOutdated,
          excludedReason: isExpired
            ? `Expired on ${row.expiry_date}`
            : row.doc_status !== 'active'
              ? `Document status is ${row.doc_status}`
              : undefined,
          citationLabel: `${row.kb_doc_title} (v${row.version_number}) · Page ${row.page_number} · ${row.section_heading}`,
        };
      });

      const top = hits[0];
      const evidenceStrength =
        hits.length === 0
          ? 'missing'
          : top.isOutdated
            ? 'outdated'
            : top.rrfScore >= 0.025
              ? 'strong'
              : 'partial';

      return {
        query,
        evidenceStrength,
        evidenceRationale:
          hits.length === 0
            ? 'No matching approved Knowledge Base chunks found.'
            : `Matched ${hits.length} Knowledge Base chunk(s) via PostgreSQL hybrid RRF.`,
        usedSemanticVectors: Boolean(queryEmbedding && queryEmbedding.length === expectedDims),
        hits,
        totalCount: hits.length,
        filteredOutdatedCount: 0,
        page,
        pageSize,
        hasMore: false,
      };
    }

    const serverChunks = Array.from(this.orgMap(this.kbChunksByOrg, orgId).values());
    return runHybridSearch(query, serverChunks, queryEmbedding, {
      department,
      docType,
      includeOutdated,
      topK,
      page,
      pageSize,
    });
  }

  // ---- Drafts (with Optimistic Concurrency Lock) ----

  private async hydrateDraftRow(
    orgId: string,
    row: typeof responseDrafts.$inferSelect,
    db: Parameters<Parameters<typeof withTenantTransaction>[1]>[0]['db'],
  ): Promise<ResponseDraft> {
    const [verRows, commentRows, approvalRows] = await Promise.all([
      db
        .select()
        .from(draftVersions)
        .where(and(eq(draftVersions.organizationId, orgId), eq(draftVersions.draftId, row.id)))
        .orderBy(asc(draftVersions.versionNumber)),
      db
        .select()
        .from(draftComments)
        .where(and(eq(draftComments.organizationId, orgId), eq(draftComments.draftId, row.id)))
        .orderBy(asc(draftComments.createdAt)),
      db
        .select()
        .from(draftApprovals)
        .where(and(eq(draftApprovals.organizationId, orgId), eq(draftApprovals.draftId, row.id)))
        .orderBy(asc(draftApprovals.decidedAt)),
    ]);

    const versions: DraftVersionSnapshot[] = verRows.map((v) => ({
      versionNumber: v.versionNumber,
      content: v.content,
      citations: (v.citations as DraftCitation[]) ?? [],
      claimCheckPassed: v.claimCheckPassed,
      unsupportedClaimCount: v.unsupportedClaimCount,
      createdAt: toIso(v.createdAt),
      createdBy: v.createdBy,
      changeNote: v.changeNote,
      evidenceSnapshotHash: v.evidenceSnapshotHash ?? undefined,
    }));

    const comments: DraftComment[] = commentRows.map((c) => ({
      id: c.id,
      authorUid: c.authorUid,
      authorName: c.authorName,
      authorRole: c.authorRole as DraftComment['authorRole'],
      body: c.body,
      resolved: c.resolved,
      createdAt: toIso(c.createdAt),
    }));

    const approvals: DraftApprovalRecord[] = approvalRows.map((a) => ({
      approverUid: a.approverUid,
      approverName: a.approverName,
      approverRole: a.approverRole as DraftApprovalRecord['approverRole'],
      decision: a.decision as DraftApprovalRecord['decision'],
      comment: a.comment,
      decidedAt: toIso(a.decidedAt),
      draftVersionNumber: a.draftVersionNumber,
      invalidatedAt: a.invalidatedAt ? toIso(a.invalidatedAt) : undefined,
      invalidationReason: a.invalidationReason ?? undefined,
    }));

    return {
      id: row.id,
      orgId: row.organizationId,
      rfpId: row.rfpId,
      requirementId: row.requirementId,
      requirementCode: row.requirementCode,
      authorUid: row.authorUid ?? undefined,
      authorName: row.authorName ?? undefined,
      status: row.status as ResponseDraft['status'],
      tone: row.tone as ResponseDraft['tone'],
      length: row.length as ResponseDraft['length'],
      evidenceStrength: row.evidenceStrength as ResponseDraft['evidenceStrength'],
      isGapNotice: row.isGapNotice,
      gapNoticeReason: row.gapNoticeReason || '',
      assignedDepartment: row.assignedDepartment,
      content: row.content,
      citations: (row.citations as DraftCitation[]) ?? [],
      claims: (row.claims as ClaimVerificationItem[]) ?? [],
      unsupportedClaimCount: row.unsupportedClaimCount,
      claimCheckPassed: row.claimCheckPassed,
      requiresDualSignOff: row.requiresDualSignoff,
      approvals,
      comments,
      versions,
      currentVersion: row.currentVersion,
      lockVersion: row.lockVersion,
      evidenceSnapshotHash: row.evidenceSnapshotHash ?? undefined,
      staleSourceDocIds: (row.staleSourceDocIds as string[]) ?? [],
      promotedToKbDocId: row.promotedToKbDocId ?? undefined,
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
    };
  }

  async getDraft(orgId: string, draftId: string): Promise<ResponseDraft | null> {
    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const rows = await db
          .select()
          .from(responseDrafts)
          .where(and(eq(responseDrafts.organizationId, orgId), eq(responseDrafts.id, draftId)))
          .limit(1);
        if (!rows[0]) return null;
        return this.hydrateDraftRow(orgId, rows[0], db);
      });
    }
    return this.orgMap(this.draftsByOrg, orgId).get(draftId) ?? null;
  }

  async getDraftByRequirement(
    orgId: string,
    rfpId: string,
    requirementId: string,
  ): Promise<ResponseDraft | null> {
    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const rows = await db
          .select()
          .from(responseDrafts)
          .where(
            and(
              eq(responseDrafts.organizationId, orgId),
              eq(responseDrafts.rfpId, rfpId),
              eq(responseDrafts.requirementId, requirementId),
            ),
          )
          .limit(1);
        if (!rows[0]) return null;
        return this.hydrateDraftRow(orgId, rows[0], db);
      });
    }
    for (const draft of this.orgMap(this.draftsByOrg, orgId).values()) {
      if (draft.rfpId === rfpId && draft.requirementId === requirementId) {
        return draft;
      }
    }
    return null;
  }

  async listDraftsByRfp(orgId: string, rfpId: string): Promise<ResponseDraft[]> {
    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const rows = await db
          .select()
          .from(responseDrafts)
          .where(and(eq(responseDrafts.organizationId, orgId), eq(responseDrafts.rfpId, rfpId)))
          .orderBy(asc(responseDrafts.requirementCode));
        const results: ResponseDraft[] = [];
        for (const row of rows) {
          results.push(await this.hydrateDraftRow(orgId, row, db));
        }
        return results;
      });
    }
    return Array.from(this.orgMap(this.draftsByOrg, orgId).values())
      .filter((d) => d.rfpId === rfpId)
      .sort((a, b) => a.requirementCode.localeCompare(b.requirementCode));
  }

  async saveDraft(
    orgId: string,
    draft: ResponseDraft,
    expectedLockVersion?: number,
  ): Promise<ResponseDraft> {
    if (draft.orgId !== orgId) throw new Error('CROSS_TENANT_WRITE_REJECTED');

    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const existingRows = await db
          .select({ lockVersion: responseDrafts.lockVersion })
          .from(responseDrafts)
          .where(and(eq(responseDrafts.organizationId, orgId), eq(responseDrafts.id, draft.id)))
          .limit(1);
        const existingLock = existingRows[0]?.lockVersion;

        if (
          existingLock !== undefined &&
          expectedLockVersion !== undefined &&
          existingLock !== expectedLockVersion
        ) {
          const err = new Error('DRAFT_CONCURRENCY_CONFLICT');
          (err as Error & { code: string; currentLockVersion: number }).code = 'DRAFT_CONCURRENCY_CONFLICT';
          (err as Error & { currentLockVersion: number }).currentLockVersion = existingLock;
          throw err;
        }

        const nextLockVersion = existingLock !== undefined ? existingLock + 1 : draft.lockVersion ?? 1;
        const now = new Date();
        const persisted: ResponseDraft = {
          ...draft,
          lockVersion: nextLockVersion,
          updatedAt: now.toISOString(),
        };

        await db
          .insert(responseDrafts)
          .values({
            id: persisted.id,
            organizationId: orgId,
            rfpId: persisted.rfpId,
            requirementId: persisted.requirementId,
            requirementCode: persisted.requirementCode,
            status: persisted.status,
            tone: persisted.tone,
            length: persisted.length,
            evidenceStrength: persisted.evidenceStrength,
            isGapNotice: persisted.isGapNotice,
            gapNoticeReason: persisted.gapNoticeReason ?? '',
            assignedDepartment: persisted.assignedDepartment,
            authorUid: persisted.authorUid ?? null,
            authorName: persisted.authorName ?? null,
            content: persisted.content,
            citations: persisted.citations,
            claims: persisted.claims,
            unsupportedClaimCount: persisted.unsupportedClaimCount,
            claimCheckPassed: persisted.claimCheckPassed,
            requiresDualSignoff: persisted.requiresDualSignOff,
            staleSourceDocIds: persisted.staleSourceDocIds,
            currentVersion: persisted.currentVersion,
            lockVersion: nextLockVersion,
            evidenceSnapshotHash: persisted.evidenceSnapshotHash ?? null,
            promotedToKbDocId: persisted.promotedToKbDocId ?? null,
          })
          .onConflictDoUpdate({
            target: responseDrafts.id,
            set: {
              status: persisted.status,
              tone: persisted.tone,
              length: persisted.length,
              evidenceStrength: persisted.evidenceStrength,
              isGapNotice: persisted.isGapNotice,
              gapNoticeReason: persisted.gapNoticeReason ?? '',
              content: persisted.content,
              citations: persisted.citations,
              claims: persisted.claims,
              unsupportedClaimCount: persisted.unsupportedClaimCount,
              claimCheckPassed: persisted.claimCheckPassed,
              staleSourceDocIds: persisted.staleSourceDocIds,
              currentVersion: persisted.currentVersion,
              lockVersion: nextLockVersion,
              evidenceSnapshotHash: persisted.evidenceSnapshotHash ?? null,
              promotedToKbDocId: persisted.promotedToKbDocId ?? null,
              updatedAt: now,
            },
          });

        for (const ver of persisted.versions) {
          await db
            .insert(draftVersions)
            .values({
              id: `dver_${persisted.id}_v${ver.versionNumber}`,
              organizationId: orgId,
              draftId: persisted.id,
              versionNumber: ver.versionNumber,
              content: ver.content,
              citations: ver.citations,
              claimCheckPassed: ver.claimCheckPassed,
              unsupportedClaimCount: ver.unsupportedClaimCount,
              createdBy: ver.createdBy,
              changeNote: ver.changeNote,
              evidenceSnapshotHash: ver.evidenceSnapshotHash ?? null,
            })
            .onConflictDoNothing();
        }

        for (const c of persisted.comments) {
          await db
            .insert(draftComments)
            .values({
              id: c.id,
              organizationId: orgId,
              draftId: persisted.id,
              authorUid: c.authorUid,
              authorName: c.authorName,
              authorRole: c.authorRole,
              body: c.body,
              resolved: c.resolved,
            })
            .onConflictDoUpdate({
              target: draftComments.id,
              set: { resolved: c.resolved },
            });
        }

        for (let idx = 0; idx < persisted.approvals.length; idx += 1) {
          const a = persisted.approvals[idx];
          const aprId = `apr_${persisted.id}_${a.draftVersionNumber ?? persisted.currentVersion}_${a.approverUid}_${idx}`;
          await db
            .insert(draftApprovals)
            .values({
              id: aprId,
              organizationId: orgId,
              draftId: persisted.id,
              approverUid: a.approverUid,
              approverName: a.approverName,
              approverRole: a.approverRole,
              decision: a.decision,
              comment: a.comment,
              draftVersionNumber: a.draftVersionNumber ?? persisted.currentVersion,
              invalidatedAt: a.invalidatedAt ? new Date(a.invalidatedAt) : null,
              invalidationReason: a.invalidationReason ?? null,
            })
            .onConflictDoUpdate({
              target: draftApprovals.id,
              set: {
                invalidatedAt: a.invalidatedAt ? new Date(a.invalidatedAt) : null,
                invalidationReason: a.invalidationReason ?? null,
              },
            });
        }

        return persisted;
      });
    }

    const draftMap = this.orgMap(this.draftsByOrg, orgId);
    const existing = draftMap.get(draft.id);

    if (
      existing &&
      expectedLockVersion !== undefined &&
      (existing.lockVersion ?? 1) !== expectedLockVersion
    ) {
      const err = new Error('DRAFT_CONCURRENCY_CONFLICT');
      (err as Error & { code: string; currentLockVersion: number }).code = 'DRAFT_CONCURRENCY_CONFLICT';
      (err as Error & { currentLockVersion: number }).currentLockVersion = existing.lockVersion ?? 1;
      throw err;
    }

    const nextLockVersion = existing ? (existing.lockVersion ?? 1) + 1 : draft.lockVersion ?? 1;
    const persisted: ResponseDraft = {
      ...draft,
      lockVersion: nextLockVersion,
      updatedAt: new Date().toISOString(),
    };
    draftMap.set(persisted.id, persisted);
    return persisted;
  }

  // ---- Clarifications ----

  async listClarifications(orgId: string, rfpId?: string): Promise<BuyerClarificationItem[]> {
    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const conditions = [eq(buyerClarifications.organizationId, orgId)];
        if (rfpId) conditions.push(eq(buyerClarifications.rfpId, rfpId));
        const rows = await db
          .select()
          .from(buyerClarifications)
          .where(and(...conditions))
          .orderBy(desc(buyerClarifications.createdAt));
        return rows.map(mapClarificationRow);
      });
    }
    let list = Array.from(this.orgMap(this.clarificationsByOrg, orgId).values());
    if (rfpId) list = list.filter((c) => c.rfpId === rfpId);
    return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async saveClarification(
    orgId: string,
    item: BuyerClarificationItem,
  ): Promise<BuyerClarificationItem> {
    const persisted: BuyerClarificationItem = {
      ...item,
      orgId,
      updatedAt: new Date().toISOString(),
    };

    if (isPostgresConfigured()) {
      await withTenantTransaction(orgId, async ({ db }) => {
        await db
          .insert(buyerClarifications)
          .values({
            id: persisted.id,
            organizationId: orgId,
            rfpId: persisted.rfpId,
            requirementId: persisted.requirementId,
            requirementCode: persisted.requirementCode,
            question: persisted.question,
            rationale: persisted.rationale,
            sourceCitation: persisted.sourceCitation,
            status: persisted.status,
            buyerAnswer: persisted.buyerAnswer,
            createdByUid: persisted.createdByUid ?? 'system',
          })
          .onConflictDoUpdate({
            target: buyerClarifications.id,
            set: {
              status: persisted.status,
              buyerAnswer: persisted.buyerAnswer,
              updatedAt: new Date(),
            },
          });
      });
      return persisted;
    }

    this.orgMap(this.clarificationsByOrg, orgId).set(persisted.id, persisted);
    return persisted;
  }

  // ---- Export Artifacts ----

  async recordExportArtifact(
    record: Omit<ExportArtifactRecord, 'id' | 'createdAt'>,
  ): Promise<ExportArtifactRecord> {
    const persisted: ExportArtifactRecord = {
      ...record,
      id: `exp_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      createdAt: new Date().toISOString(),
    };

    if (isPostgresConfigured()) {
      await withTenantTransaction(record.orgId, async ({ db }) => {
        await db.insert(exportArtifacts).values({
          id: persisted.id,
          organizationId: persisted.orgId,
          rfpId: persisted.rfpId,
          format: persisted.format,
          actorUid: persisted.exportedByUid,
          sha256Hash: persisted.sha256Hash,
          approvedSnapshot: {
            ...persisted.approvedSnapshot,
            fileName: persisted.fileName,
            exportedByEmail: persisted.exportedByEmail,
            gateReport: persisted.gateReport,
          },
          exportedRowCount: persisted.exportedRowCount,
        });
      });
      return persisted;
    }

    assertDatabaseConfiguredOrTest('enterpriseRepo.recordExportArtifact');
    const list = this.exportsByOrg.get(record.orgId) ?? [];
    list.unshift(persisted);
    this.exportsByOrg.set(record.orgId, list);
    return persisted;
  }

  async listExportArtifacts(orgId: string, rfpId?: string): Promise<ExportArtifactRecord[]> {
    if (isPostgresConfigured()) {
      return withTenantTransaction(orgId, async ({ db }) => {
        const conditions = [eq(exportArtifacts.organizationId, orgId)];
        if (rfpId) conditions.push(eq(exportArtifacts.rfpId, rfpId));
        const rows = await db
          .select()
          .from(exportArtifacts)
          .where(and(...conditions))
          .orderBy(desc(exportArtifacts.createdAt));
        return rows.map((row) => {
          const snap = (row.approvedSnapshot as Record<string, unknown>) ?? {};
          return {
            id: row.id,
            orgId: row.organizationId,
            rfpId: row.rfpId,
            format: row.format as 'xlsx' | 'markdown',
            fileName: String(snap.fileName || `export_${row.id}.${row.format}`),
            sha256Hash: row.sha256Hash,
            exportedByUid: row.actorUid,
            exportedByEmail: String(snap.exportedByEmail || row.actorUid),
            exportedRowCount: row.exportedRowCount,
            approvedSnapshot: snap,
            gateReport: (snap.gateReport as ExportGateReport) ?? {
              canExport: true,
              totalRequirements: 0,
              mandatoryTotal: 0,
              mandatoryApproved: 0,
              unresolvedClaimsCount: 0,
              staleEvidenceCount: 0,
              blockingItems: [],
              checkedAt: toIso(row.createdAt),
            },
            createdAt: toIso(row.createdAt),
          };
        });
      });
    }

    assertDatabaseConfiguredOrTest('enterpriseRepo.listExportArtifacts');
    const list = this.exportsByOrg.get(orgId) ?? [];
    return rfpId ? list.filter((e) => e.rfpId === rfpId) : [...list];
  }

  // ---- Authoritative Org Analytics Aggregates ----

  async computeOrgAnalytics(orgId: string): Promise<OrgAnalyticsSummary> {
    const now = Date.now();
    let rfps: RfpDocument[];
    let requirements: RfpRequirement[];
    let drafts: Array<{
      requirementId: string;
      status: string;
      isGapNotice: boolean;
      claimCheckPassed: boolean;
      citations: DraftCitation[];
      staleSourceDocIds: string[];
    }>;
    let kbDocs: KbDocument[];
    let totalIndexedChunks: number;
    let clarifications: BuyerClarificationItem[];

    if (isPostgresConfigured()) {
      const bundle = await withTenantTransaction(orgId, async ({ db }) => {
        const [rfpRows, reqRows, draftRows, kbRows, chunkCountRows, clarRows] = await Promise.all([
          db.select().from(rfpDocuments).where(eq(rfpDocuments.organizationId, orgId)),
          db.select().from(rfpRequirements).where(eq(rfpRequirements.organizationId, orgId)),
          db
            .select({
              requirementId: responseDrafts.requirementId,
              status: responseDrafts.status,
              isGapNotice: responseDrafts.isGapNotice,
              claimCheckPassed: responseDrafts.claimCheckPassed,
              citations: responseDrafts.citations,
              staleSourceDocIds: responseDrafts.staleSourceDocIds,
            })
            .from(responseDrafts)
            .where(eq(responseDrafts.organizationId, orgId)),
          db.select().from(kbDocuments).where(eq(kbDocuments.organizationId, orgId)),
          db
            .select({ total: count() })
            .from(kbChunks)
            .where(and(eq(kbChunks.organizationId, orgId), eq(kbChunks.isActive, true))),
          db.select().from(buyerClarifications).where(eq(buyerClarifications.organizationId, orgId)),
        ]);
        return {
          rfps: rfpRows.map(mapRfpRow),
          requirements: reqRows.map(mapRequirementRow),
          drafts: draftRows.map((d) => ({
            requirementId: d.requirementId,
            status: d.status,
            isGapNotice: d.isGapNotice,
            claimCheckPassed: d.claimCheckPassed,
            citations: (d.citations as DraftCitation[]) ?? [],
            staleSourceDocIds: (d.staleSourceDocIds as string[]) ?? [],
          })),
          kbDocs: kbRows.map(mapKbDocRow),
          totalIndexedChunks: Number(chunkCountRows[0]?.total ?? 0),
          clarifications: clarRows.map(mapClarificationRow),
        };
      });
      rfps = bundle.rfps;
      requirements = bundle.requirements;
      drafts = bundle.drafts;
      kbDocs = bundle.kbDocs;
      totalIndexedChunks = bundle.totalIndexedChunks;
      clarifications = bundle.clarifications;
    } else {
      rfps = Array.from(this.orgMap(this.rfpsByOrg, orgId).values());
      requirements = Array.from(this.orgMap(this.requirementsByOrg, orgId).values());
      drafts = Array.from(this.orgMap(this.draftsByOrg, orgId).values());
      kbDocs = Array.from(this.orgMap(this.kbDocsByOrg, orgId).values());
      totalIndexedChunks = Array.from(this.orgMap(this.kbChunksByOrg, orgId).values()).filter(
        (c) => c.isActive,
      ).length;
      clarifications = Array.from(this.orgMap(this.clarificationsByOrg, orgId).values());
    }

    const draftByReqId = new Map(drafts.map((d) => [d.requirementId, d]));
    const mandatoryReqs = requirements.filter((r) => r.isMandatory && r.verificationStatus !== 'excluded');
    let mandatoryApproved = 0;
    let mandatoryBlockers = 0;
    let coveredReqs = 0;

    for (const r of requirements) {
      const d = draftByReqId.get(r.id);
      if (d && d.citations.length > 0 && !d.isGapNotice) {
        coveredReqs += 1;
      }
      if (r.isMandatory && r.verificationStatus !== 'excluded') {
        if (d && d.status === 'approved' && d.claimCheckPassed && d.staleSourceDocIds.length === 0) {
          mandatoryApproved += 1;
        } else {
          mandatoryBlockers += 1;
        }
      }
    }

    let expiringKbDocs = 0;
    let expiredKbDocs = 0;
    for (const doc of kbDocs) {
      if (doc.status !== 'active' || !doc.expiryDate) continue;
      const days = Math.ceil((new Date(doc.expiryDate).getTime() - now) / (1000 * 60 * 60 * 24));
      if (days < 0) expiredKbDocs += 1;
      else if (days <= 90) expiringKbDocs += 1;
    }

    const overdueRfps = rfps.filter((r) => {
      const parsed = Date.parse(r.submissionDeadline);
      return Number.isFinite(parsed) && parsed < now;
    }).length;

    return {
      orgId,
      refreshedAt: new Date().toISOString(),
      activeRfps: rfps.filter((r) => r.status !== 'failed').length,
      totalRequirements: requirements.length,
      mandatoryRequirements: mandatoryReqs.length,
      mandatoryApproved,
      mandatoryBlockers,
      verifiedRequirements: requirements.filter((r) => r.verificationStatus === 'verified').length,
      flaggedRequirements: requirements.filter((r) => r.qualityFlags.length > 0).length,
      evidenceCoveragePct:
        requirements.length > 0 ? Math.round((coveredReqs / requirements.length) * 100) : 0,
      approvalProgressPct:
        mandatoryReqs.length > 0 ? Math.round((mandatoryApproved / mandatoryReqs.length) * 100) : 0,
      overdueRfps,
      activeKbDocs: kbDocs.filter((d) => d.status === 'active').length,
      expiringKbDocs,
      expiredKbDocs,
      totalIndexedChunks,
      openClarifications: clarifications.filter((c) => c.status !== 'answered').length,
    };
  }

  exportSnapshotForTesting(): string {
    const mapToEntries = <T>(m: Map<string, Map<string, T>>) =>
      Array.from(m.entries()).map(([orgId, inner]) => [orgId, Array.from(inner.entries())]);
    return JSON.stringify({
      rfps: mapToEntries(this.rfpsByOrg),
      sections: mapToEntries(this.sectionsByOrg),
      requirements: mapToEntries(this.requirementsByOrg),
      kbDocs: mapToEntries(this.kbDocsByOrg),
      kbVersions: mapToEntries(this.kbVersionsByOrg),
      kbChunks: mapToEntries(this.kbChunksByOrg),
      drafts: mapToEntries(this.draftsByOrg),
      clarifications: mapToEntries(this.clarificationsByOrg),
      exports: Array.from(this.exportsByOrg.entries()),
    });
  }

  importSnapshotForTesting(raw: string): void {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const restoreNested = <T>(target: Map<string, Map<string, T>>, entries: unknown) => {
      target.clear();
      if (!Array.isArray(entries)) return;
      for (const [orgId, inner] of entries as Array<[string, Array<[string, T]>]>) {
        target.set(orgId, new Map(inner));
      }
    };
    restoreNested(this.rfpsByOrg, parsed.rfps);
    restoreNested(this.sectionsByOrg, parsed.sections);
    restoreNested(this.requirementsByOrg, parsed.requirements);
    restoreNested(this.kbDocsByOrg, parsed.kbDocs);
    restoreNested(this.kbVersionsByOrg, parsed.kbVersions);
    restoreNested(this.kbChunksByOrg, parsed.kbChunks);
    restoreNested(this.draftsByOrg, parsed.drafts);
    restoreNested(this.clarificationsByOrg, parsed.clarifications);
    this.exportsByOrg.clear();
    if (Array.isArray(parsed.exports)) {
      for (const [orgId, list] of parsed.exports as Array<[string, ExportArtifactRecord[]]>) {
        this.exportsByOrg.set(orgId, list);
      }
    }
  }

  resetForTesting(): void {
    this.rfpsByOrg.clear();
    this.sectionsByOrg.clear();
    this.requirementsByOrg.clear();
    this.kbDocsByOrg.clear();
    this.kbVersionsByOrg.clear();
    this.kbChunksByOrg.clear();
    this.draftsByOrg.clear();
    this.clarificationsByOrg.clear();
    this.exportsByOrg.clear();
  }
}

export const enterpriseRepo = new EnterpriseRepository();
