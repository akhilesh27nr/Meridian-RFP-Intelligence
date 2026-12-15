import crypto from 'node:crypto';
import { buildChunksFromSections, diffChunksForVersion } from '../lib/chunkingAndSearch.ts';
import type {
  AuditLog,
  JobRecord,
  KbChunk,
  KbDocType,
  KbDocument,
  KbVersion,
  PhiPolicyMode,
  RfpDocument,
  RfpRequirement,
  RfpSection,
} from '../types/domain.ts';
import { embedTextsWithMetadata, extractRfpWithGemini } from './geminiService.ts';
import { metrics } from './observability.ts';
import { serverAuditLedger } from './providers/auditChain.ts';
import { getDocumentParserProvider } from './providers/documentParserProvider.ts';
import { buildStableIdempotencyKey, durableJobQueue } from './providers/jobQueue.ts';
import { getStorageProvider } from './providers/storageProvider.ts';
import { tenantRbacService } from './rbacService.ts';
import { enterpriseRepo } from './repositories/enterpriseRepo.ts';
import { enforceSecurityPolicyOnSections, PhiPolicyBlockedError, PhiScanIncompleteError } from './securityScanner.ts';

function makeSafeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
}

export interface ExecuteRfpIngestionParams {
  orgId: string;
  actorUid: string;
  actorEmail: string;
  fileName: string;
  contentType?: string;
  buffer: Buffer;
  overrideTitle?: string;
  requestedPhiPolicy?: PhiPolicyMode;
  requestedModel?: string;
  existingJobId?: string;
}

export interface ExecuteRfpIngestionResult {
  job: JobRecord | null;
  storageObjectKey: string | null;
  auditEntry: AuditLog;
  rfp: RfpDocument;
  requirements: RfpRequirement[];
  sections: RfpSection[];
  parsed: {
    fileName: string;
    fileType: 'pdf' | 'docx' | 'xlsx' | 'txt';
    fileSizeBytes: number;
    sha256Hash: string;
    pageCount: number;
    tableCount: number;
    sections: Array<{
      pageNumber: number;
      sectionLabel: string;
      contentType: 'narrative' | 'table';
      rawContent: string;
      orderIndex: number;
      coordinateConfidence: 'exact' | 'approximate' | 'inferred';
    }>;
    securityScan: ReturnType<typeof Object>;
    parserProvider?: string;
    unreadablePages?: number[];
  };
  extraction: Awaited<ReturnType<typeof extractRfpWithGemini>> & {
    sanitizedSections: RfpSection[];
  };
}

/**
 * Shared fail-closed RFP ingestion pipeline used by both the synchronous API route
 * and the durable background worker (`worker.ts`).
 *
 * Security order of operations (non-negotiable):
 * 1. Parse uploaded bytes in memory.
 * 2. Run fail-closed PHI & prompt-injection screening across the ENTIRE document.
 *    If incomplete (`PhiScanIncompleteError`) or blocked (`PhiPolicyBlockedError`),
 *    throw immediately BEFORE writing to persistent storage or calling any AI model.
 * 3. Persist file to private local_fs (or configured) storage ONLY when policy permits.
 * 4. Run local Ollama (or configured AI) requirement extraction strictly on sanitized text.
 * 5. Persist RFP, sanitized sections, requirements, and append-only audit log in PostgreSQL.
 */
export async function executeRfpIngestion(
  params: ExecuteRfpIngestionParams,
): Promise<ExecuteRfpIngestionResult> {
  const { orgId, actorUid, actorEmail, fileName, buffer } = params;
  metrics.inc('uploadBytesTotal', buffer.length);

  const policy = await tenantRbacService.getPolicyDurable(orgId);
  const effectivePhiPolicy: PhiPolicyMode =
    params.requestedPhiPolicy &&
    ['block', 'redact', 'route_to_compliance'].includes(params.requestedPhiPolicy)
      ? params.requestedPhiPolicy
      : policy.phiPolicy;
  const effectiveModel =
    params.requestedModel && params.requestedModel.trim()
      ? params.requestedModel.trim().slice(0, 64)
      : policy.preferredModel;

  const contentHash = crypto.createHash('sha256').update(buffer).digest('hex');
  let jobId = params.existingJobId ?? null;

  if (!jobId) {
    const idempotencyKey = buildStableIdempotencyKey({
      orgId,
      resourceHash: contentHash,
      operation: 'rfp_ingest',
      version: effectivePhiPolicy,
    });
    const { job } = await durableJobQueue.enqueueDurable({
      orgId,
      type: 'rfp_ingest',
      idempotencyKey,
      stageMessage: 'Parsing document in isolated buffer and screening PHI',
    });
    jobId = job.id;
    metrics.inc('jobsEnqueuedTotal');
  }

  try {
    // STEP 1: Parse document in memory FIRST — never store raw bytes before PHI check
    await durableJobQueue.transitionDurable({
      orgId,
      jobId,
      status: 'parsing',
      progressPct: 25,
      stageMessage: 'Extracting pages, tables, and running fail-closed PHI security scan',
    });
    metrics.inc('parserCallsTotal');
    const parsed = await getDocumentParserProvider().parse(buffer, fileName);

    // STEP 2: Fail-closed PHI enforcement BEFORE storage or model invocation
    const enforcement = enforceSecurityPolicyOnSections(
      parsed.sections,
      parsed.securityScan,
      effectivePhiPolicy,
    );

    if (enforcement.redactedCount > 0) {
      metrics.inc('phiRedactedTotal', enforcement.redactedCount);
    }

    // STEP 3: Conditional private storage ONLY when policy permits retention
    let storageObjectKey: string | null = null;
    if (enforcement.allowedToPersistRawUpload) {
      const stored = await getStorageProvider().putPrivateObject({
        orgId,
        fileName: `${contentHash.slice(0, 16)}.${parsed.fileType}`,
        contentType: params.contentType || 'application/octet-stream',
        buffer,
      });
      storageObjectKey = stored.objectKey;
    } else if (effectivePhiPolicy === 'redact') {
      const redactedPayload = Buffer.from(
        enforcement.sanitizedSections
          .map((s) => `[Page ${s.pageNumber} · ${s.sectionLabel}]\n${s.rawContent}`)
          .join('\n\n'),
        'utf8',
      );
      const stored = await getStorageProvider().putPrivateObject({
        orgId,
        fileName: `${contentHash.slice(0, 16)}_redacted.txt`,
        contentType: 'text/plain; charset=utf-8',
        buffer: redactedPayload,
      });
      storageObjectKey = stored.objectKey;
    }
    // Under route_to_compliance with PHI found: NO raw upload stored, NO AI model called.

    // STEP 4: Run AI extraction strictly on sanitized sections (or pause for compliance review)
    await durableJobQueue.transitionDurable({
      orgId,
      jobId,
      status: 'extracting',
      progressPct: 65,
      stageMessage: 'Running chunked multi-window requirement extraction',
    });
    const extraction = await extractRfpWithGemini(parsed, {
      overrideTitle: params.overrideTitle,
      preferredModel: effectiveModel,
      phiPolicy: effectivePhiPolicy,
      preEnforcedPolicy: enforcement,
    });

    // STEP 5: Persist authoritative RFP, sanitized sections, and requirements
    const now = new Date().toISOString();
    const rfpId = makeSafeId('rfp');
    const safeSections: RfpSection[] = extraction.sanitizedSections.map((s) => ({
      id: makeSafeId('sec'),
      orgId,
      rfpId,
      ownerId: actorUid,
      pageNumber: s.pageNumber,
      sectionLabel: s.sectionLabel,
      contentType: s.contentType,
      rawContent: extraction.routedToComplianceQueue
        ? '[Content withheld pending compliance review due to detected sensitive identifiers.]'
        : s.rawContent,
      orderIndex: s.orderIndex,
      coordinateConfidence: s.coordinateConfidence ?? 'exact',
      createdAt: now,
    }));

    const persistedRequirements: RfpRequirement[] = extraction.requirements.map((r) => ({
      id: makeSafeId('req'),
      orgId,
      rfpId,
      ownerId: actorUid,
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
      verificationStatus: r.qualityFlags.length > 0 ? 'needs_clarification' : 'extracted',
      origin: 'ai_extracted',
      assignedDepartment: r.assignedDepartment,
      createdAt: now,
      updatedAt: now,
    }));

    const rfpRecord: RfpDocument = {
      id: rfpId,
      orgId,
      ownerId: actorUid,
      title: extraction.title,
      issuerName: extraction.issuerName,
      fileName: parsed.fileName,
      fileType: parsed.fileType,
      fileSizeBytes: parsed.fileSizeBytes,
      sha256Hash: parsed.sha256Hash,
      storageObjectKey: storageObjectKey ?? undefined,
      status: 'ready',
      submissionDeadline: extraction.submissionDeadline,
      responseFormatRules: extraction.responseFormatRules,
      mandatoryConditions: extraction.mandatoryConditions,
      pageCount: parsed.pageCount,
      tableCount: parsed.tableCount,
      requirementCount: persistedRequirements.length,
      flaggedCount: persistedRequirements.filter((r) => r.qualityFlags.length > 0).length,
      verifiedCount: 0,
      phiFlagCount: parsed.securityScan.totalPhiMatches ?? parsed.securityScan.phiFindings.length,
      injectionFlagCount:
        parsed.securityScan.totalInjectionMatches ?? parsed.securityScan.injectionFindings.length,
      securitySummary: parsed.securityScan.summary,
      errorMessage: '',
      coverageReport: extraction.coverageReport,
      createdAt: now,
      updatedAt: now,
    };

    await enterpriseRepo.saveRfpBundle({
      orgId,
      rfp: rfpRecord,
      sections: safeSections,
      requirements: persistedRequirements,
    });

    await durableJobQueue.transitionDurable({
      orgId,
      jobId,
      status: 'ready',
      progressPct: 100,
      resourceId: rfpId,
      stageMessage: extraction.routedToComplianceQueue
        ? 'Paused and routed to compliance review queue (AI extraction withheld)'
        : `Processed ${extraction.coverageReport.processedPages}/${extraction.coverageReport.totalPages} pages`,
      resultJson: {
        rfpId,
        requirementCount: persistedRequirements.length,
        routedToComplianceQueue: extraction.routedToComplianceQueue,
      },
    });

    const auditEntry = await serverAuditLedger.appendDurable({
      orgId,
      actorUid,
      actorEmail,
      action: extraction.routedToComplianceQueue ? 'RFP_ROUTED_TO_COMPLIANCE' : 'RFP_INGESTED',
      resourceType: 'rfp',
      resourceId: rfpId,
      summary: `Ingested RFP (${extraction.coverageReport.processedPages}/${extraction.coverageReport.totalPages}p, ${persistedRequirements.length} reqs, model=${extraction.modelUsed}, phiPolicy=${effectivePhiPolicy}, redacted=${extraction.coverageReport.redactedCount}).`,
    });

    const finalJob = await durableJobQueue.getDurable(orgId, jobId);

    return {
      job: finalJob,
      storageObjectKey,
      auditEntry,
      rfp: rfpRecord,
      requirements: persistedRequirements,
      sections: safeSections,
      parsed: {
        fileName: parsed.fileName,
        fileType: parsed.fileType,
        fileSizeBytes: parsed.fileSizeBytes,
        sha256Hash: parsed.sha256Hash,
        pageCount: parsed.pageCount,
        tableCount: parsed.tableCount,
        sections: safeSections.map((s) => ({
          pageNumber: s.pageNumber,
          sectionLabel: s.sectionLabel,
          contentType: s.contentType === 'table' ? ('table' as const) : ('narrative' as const),
          rawContent: s.rawContent,
          orderIndex: s.orderIndex,
          coordinateConfidence:
            s.coordinateConfidence === 'exact' ? ('exact' as const) : ('approximate' as const),
        })),
        securityScan: parsed.securityScan,
        parserProvider: parsed.parserProvider,
        unreadablePages: parsed.unreadablePages,
      },
      extraction: {
        ...extraction,
        sanitizedSections: safeSections,
      },
    };
  } catch (err) {
    // Only mark failed directly here when running synchronously (no external worker retry loop)
    if (jobId && !params.existingJobId) {
      const code =
        err instanceof PhiPolicyBlockedError || err instanceof PhiScanIncompleteError
          ? err.code
          : 'INGEST_FAILED';
      await durableJobQueue.transitionDurable({
        orgId,
        jobId,
        status: 'failed',
        progressPct: 100,
        stageMessage: 'Ingestion failed',
        errorMessage: err instanceof Error ? err.message : 'Ingestion error',
        errorCode: code,
      });
      metrics.inc('jobsFailedTotal');
    }
    throw err;
  }
}

export interface ExecuteKbIngestionParams {
  orgId: string;
  actorUid: string;
  actorEmail: string;
  fileName: string;
  contentType?: string;
  buffer: Buffer;
  existingDocId?: string;
  existingHashes?: string[];
  title?: string;
  docType?: KbDocType;
  department?: string;
  effectiveDate?: string;
  expiryDate?: string;
  tags?: string[];
  changeSummary?: string;
  existingJobId?: string;
}

export interface ExecuteKbIngestionResult {
  routedToCompliance?: boolean;
  aiStatus: 'embedded' | 'degraded_keyword_only';
  aiWarning: string | null;
  document?: KbDocument;
  version?: KbVersion;
  parsed: {
    fileName: string;
    fileType: 'pdf' | 'docx' | 'xlsx' | 'txt';
    fileSizeBytes: number;
    sha256Hash: string;
    pageCount: number;
    tableCount: number;
    securityScan: ReturnType<typeof Object>;
  };
  chunks: Array<
    ReturnType<typeof buildChunksFromSections>[number] & {
      reused: boolean;
      embedding: number[] | null;
    }
  >;
  reusedCount: number;
  newCount: number;
}

/**
 * Shared fail-closed Knowledge Base ingestion & 768-dim embedding pipeline used by
 * both `/api/kb/process` and the durable background worker (`worker.ts`).
 */
export async function executeKbIngestion(
  params: ExecuteKbIngestionParams,
): Promise<ExecuteKbIngestionResult> {
  const { orgId, actorUid, actorEmail, fileName, buffer } = params;
  const policy = await tenantRbacService.getPolicyDurable(orgId);

  if (params.existingJobId) {
    await durableJobQueue.transitionDurable({
      orgId,
      jobId: params.existingJobId,
      status: 'parsing',
      progressPct: 25,
      stageMessage: 'Parsing KB document and running fail-closed PHI scan',
    });
  }

  const parsed = await getDocumentParserProvider().parse(buffer, fileName);

  // Enforce fail-closed PHI policy BEFORE storage or embeddings
  const enforcement = enforceSecurityPolicyOnSections(
    parsed.sections,
    parsed.securityScan,
    policy.phiPolicy,
  );

  if (!enforcement.allowedToCallModel && enforcement.routedToComplianceQueue) {
    if (params.existingJobId) {
      await durableJobQueue.transitionDurable({
        orgId,
        jobId: params.existingJobId,
        status: 'failed',
        progressPct: 100,
        stageMessage: 'Knowledge Base upload routed to compliance review',
        errorCode: 'KB_ROUTED_TO_COMPLIANCE',
        errorMessage: 'Sensitive identifiers detected; routed to compliance review.',
      });
    }
    return {
      routedToCompliance: true,
      aiStatus: 'degraded_keyword_only',
      aiWarning: 'Routed to compliance review due to detected sensitive identifiers.',
      parsed: {
        fileName: parsed.fileName,
        fileType: parsed.fileType,
        fileSizeBytes: parsed.fileSizeBytes,
        sha256Hash: parsed.sha256Hash,
        pageCount: parsed.pageCount,
        tableCount: parsed.tableCount,
        securityScan: parsed.securityScan,
      },
      chunks: [],
      reusedCount: 0,
      newCount: 0,
    };
  }

  const existingDoc = params.existingDocId
    ? await enterpriseRepo.getKbDocument(orgId, params.existingDocId)
    : null;
  const existingServerChunks = existingDoc
    ? await enterpriseRepo.listKbChunks(orgId, { kbDocId: existingDoc.id, activeOnly: true })
    : [];

  const candidateChunks = buildChunksFromSections(enforcement.sanitizedSections);
  const existingSet = new Set([
    ...(params.existingHashes ?? []),
    ...existingServerChunks.map((c) => c.contentHash),
  ]);

  const newChunks = candidateChunks.filter((c) => !existingSet.has(c.contentHash));
  const reusedChunks = candidateChunks.filter((c) => existingSet.has(c.contentHash));

  if (params.existingJobId) {
    await durableJobQueue.transitionDurable({
      orgId,
      jobId: params.existingJobId,
      status: 'extracting',
      progressPct: 60,
      stageMessage: `Generating embeddings for ${newChunks.length} new chunk(s) (${reusedChunks.length} reused)`,
    });
  }

  const embeddingByHash = new Map<string, number[]>();
  let embeddingModel: string | undefined;
  let embeddingVersion: string | undefined;
  let embeddingDimensions: number | undefined;
  let aiStatus: 'embedded' | 'degraded_keyword_only' = 'embedded';
  let aiWarning: string | null = null;

  if (newChunks.length > 0) {
    try {
      const embedRes = await embedTextsWithMetadata(
        newChunks.map((c) => `${c.sectionHeading}\n${c.content}`),
      );
      embeddingModel = embedRes.modelName;
      embeddingVersion = embedRes.modelVersion;
      embeddingDimensions = embedRes.dimensions;
      newChunks.forEach((c, idx) => {
        embeddingByHash.set(c.contentHash, embedRes.vectors[idx] ?? []);
      });
    } catch (embedErr) {
      aiStatus = 'degraded_keyword_only';
      const reason = embedErr instanceof Error ? embedErr.message : 'Local embedding service unavailable';
      aiWarning = `AI embeddings skipped (${reason.slice(0, 140)}). Chunks are indexed for deterministic keyword retrieval with zero fabricated vectors.`;
    }
  }

  let storageObjectKey: string | undefined;
  if (enforcement.allowedToPersistRawUpload) {
    const stored = await getStorageProvider().putPrivateObject({
      orgId,
      fileName: `kb_${parsed.sha256Hash.slice(0, 16)}.${parsed.fileType}`,
      contentType: params.contentType || 'text/plain',
      buffer,
    });
    storageObjectKey = stored.objectKey;
  } else if (policy.phiPolicy === 'redact') {
    const redactedPayload = Buffer.from(
      enforcement.sanitizedSections
        .map((s) => `[Page ${s.pageNumber} · ${s.sectionLabel}]\n${s.rawContent}`)
        .join('\n\n'),
      'utf8',
    );
    const stored = await getStorageProvider().putPrivateObject({
      orgId,
      fileName: `kb_${parsed.sha256Hash.slice(0, 16)}_redacted.txt`,
      contentType: 'text/plain; charset=utf-8',
      buffer: redactedPayload,
    });
    storageObjectKey = stored.objectKey;
  }

  const now = new Date().toISOString();
  const kbDocId = existingDoc?.id ?? makeSafeId('kb');
  const nextVersion = existingDoc ? existingDoc.currentVersion + 1 : 1;
  const docTitle =
    params.title && params.title.trim()
      ? params.title.trim().slice(0, 240)
      : existingDoc?.title ?? fileName.replace(/\.[^.]+$/, '');
  const docType: KbDocType = params.docType ?? existingDoc?.docType ?? 'policy';
  const department =
    params.department && params.department.trim()
      ? params.department.trim().slice(0, 80)
      : existingDoc?.department ?? 'Proposal Management';
  const effectiveDate = params.effectiveDate ? params.effectiveDate.slice(0, 40) : now.slice(0, 10);
  const expiryDate = params.expiryDate ? params.expiryDate.slice(0, 40) : '';
  const tags = params.tags ?? existingDoc?.tags ?? [];

  const existingChunkByHash = new Map(existingServerChunks.map((c) => [c.contentHash, c]));
  const serverDiff = diffChunksForVersion(
    existingServerChunks,
    candidateChunks,
    embeddingModel ? { modelName: embeddingModel, dimensions: embeddingDimensions } : undefined,
  );

  const persistedChunks: KbChunk[] = candidateChunks.map((c) => {
    const prev = existingChunkByHash.get(c.contentHash);
    const vec = embeddingByHash.get(c.contentHash) ?? prev?.embedding ?? [];
    return {
      id: makeSafeId('chk'),
      orgId,
      kbDocId,
      kbDocTitle: docTitle,
      docType,
      department,
      versionNumber: nextVersion,
      ownerId: actorUid,
      chunkIndex: c.chunkIndex,
      sectionHeading: c.sectionHeading,
      pageNumber: c.pageNumber,
      coordinateConfidence: c.coordinateConfidence ?? 'exact',
      content: c.content,
      contentHash: c.contentHash,
      docStatus: 'active',
      expiryDate,
      isActive: true,
      embedding: vec,
      embeddingModel: embeddingModel ?? prev?.embeddingModel,
      embeddingVersion: embeddingVersion ?? prev?.embeddingVersion,
      embeddingDimensions: vec.length > 0 ? vec.length : undefined,
      createdAt: now,
    };
  });

  const kbDoc: KbDocument = {
    id: kbDocId,
    orgId,
    ownerId: actorUid,
    title: docTitle,
    docType,
    department,
    tags,
    currentVersion: nextVersion,
    status: 'active',
    indexingStatus: aiStatus === 'embedded' ? 'indexed' : 'review_needed',
    indexingError: aiWarning ?? '',
    effectiveDate,
    expiryDate,
    sourceFileName: parsed.fileName,
    storageObjectKey,
    sha256Hash: parsed.sha256Hash,
    chunkCount: persistedChunks.length,
    reusedChunkCount: existingDoc ? serverDiff.reused.length : reusedChunks.length,
    newChunkCount: existingDoc ? serverDiff.added.length : newChunks.length,
    embeddingModel,
    embeddingVersion,
    embeddingDimensions,
    createdAt: existingDoc?.createdAt ?? now,
    updatedAt: now,
  };

  const versionRecord: KbVersion = {
    id: makeSafeId('ver'),
    orgId,
    kbDocId,
    ownerId: actorUid,
    versionNumber: nextVersion,
    fileName: parsed.fileName,
    sha256Hash: parsed.sha256Hash,
    changeSummary:
      params.changeSummary && params.changeSummary.trim()
        ? params.changeSummary.trim().slice(0, 500)
        : existingDoc
          ? `Uploaded version ${nextVersion}`
          : 'Initial upload',
    chunkCount: persistedChunks.length,
    reusedChunkCount: kbDoc.reusedChunkCount,
    newChunkCount: kbDoc.newChunkCount,
    createdAt: now,
  };

  await enterpriseRepo.upsertKbDocumentAndChunks({
    orgId,
    doc: kbDoc,
    version: versionRecord,
    chunks: persistedChunks,
    deactivatePreviousVersions: Boolean(existingDoc),
  });

  if (params.existingJobId) {
    await durableJobQueue.transitionDurable({
      orgId,
      jobId: params.existingJobId,
      status: 'ready',
      progressPct: 100,
      resourceId: kbDocId,
      stageMessage: `Indexed KB "${kbDoc.title}" v${nextVersion} (${kbDoc.chunkCount} chunks)`,
      resultJson: {
        kbDocId,
        versionNumber: nextVersion,
        chunkCount: kbDoc.chunkCount,
        aiStatus,
      },
    });
  }

  await serverAuditLedger.appendDurable({
    orgId,
    actorUid,
    actorEmail,
    action: existingDoc ? 'KB_VERSION_UPDATED' : 'KB_DOCUMENT_ADDED',
    resourceType: 'kb_document',
    resourceId: kbDocId,
    summary: `Indexed KB "${kbDoc.title}" v${nextVersion} (${kbDoc.reusedChunkCount} reused, ${kbDoc.newChunkCount} new, status=${kbDoc.indexingStatus}).`,
  });

  return {
    aiStatus,
    aiWarning,
    document: kbDoc,
    version: versionRecord,
    parsed: {
      fileName: parsed.fileName,
      fileType: parsed.fileType,
      fileSizeBytes: parsed.fileSizeBytes,
      sha256Hash: parsed.sha256Hash,
      pageCount: parsed.pageCount,
      tableCount: parsed.tableCount,
      securityScan: parsed.securityScan,
    },
    chunks: candidateChunks.map((c) => ({
      ...c,
      reused: existingSet.has(c.contentHash),
      embedding: embeddingByHash.get(c.contentHash) ?? null,
    })),
    reusedCount: reusedChunks.length,
    newCount: newChunks.length,
  };
}
