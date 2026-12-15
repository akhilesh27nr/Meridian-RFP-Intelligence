import {
  buildChunksFromSections,
  computeDeterministicFallbackVector,
} from '../lib/chunkingAndSearch.ts';
import type {
  AuditLog,
  KbChunk,
  KbDocument,
  KbVersion,
  Organization,
  OrgMember,
  ParsedSectionInput,
  RfpDocument,
  RfpRequirement,
  RfpSection,
} from '../types/domain.ts';

function materializeKbChunks(params: {
  orgId: string;
  ownerId: string;
  doc: KbDocument;
  sections: ParsedSectionInput[];
  createdAt: string;
}): KbChunk[] {
  const candidates = buildChunksFromSections(params.sections);
  return candidates.map((c) => ({
    id: `chk_${params.doc.id}_v${params.doc.currentVersion}_${c.chunkIndex}`,
    orgId: params.orgId,
    kbDocId: params.doc.id,
    kbDocTitle: params.doc.title,
    docType: params.doc.docType,
    department: params.doc.department,
    versionNumber: params.doc.currentVersion,
    ownerId: params.ownerId,
    chunkIndex: c.chunkIndex,
    sectionHeading: c.sectionHeading,
    pageNumber: c.pageNumber,
    coordinateConfidence: c.coordinateConfidence ?? 'exact',
    content: c.content,
    contentHash: c.contentHash,
    docStatus: params.doc.status,
    effectiveDate: params.doc.effectiveDate,
    expiryDate: params.doc.expiryDate,
    isActive: true,
    embedding: computeDeterministicFallbackVector(c.content),
    createdAt: params.createdAt,
  }));
}

/**
 * Dedicated automated-test fixture bundle (NEVER imported by production runtime code).
 * Provides deterministic multi-document KB chunks (active + outdated) and RFP requirements
 * to verify hybrid search, claim verification, dual sign-off, and export gate logic.
 */
export function buildSyntheticHealthcareBundle(
  orgId: string,
  ownerUid: string,
  ownerEmail: string,
  ownerName: string,
): {
  organization: Organization;
  members: OrgMember[];
  rfps: RfpDocument[];
  sectionsByRfp: Record<string, RfpSection[]>;
  requirementsByRfp: Record<string, RfpRequirement[]>;
  kbDocuments: KbDocument[];
  kbVersionsByDoc: Record<string, KbVersion[]>;
  kbChunks: KbChunk[];
  auditLogs: AuditLog[];
} {
  const nowIso = '2026-12-01T12:00:00Z';
  const rfpId = 'rfp_fixture_healthcare_001';

  const organization: Organization = {
    id: orgId,
    name: 'Test Healthcare Proposal Ops',
    industry: 'Healthcare RCM',
    ownerId: ownerUid,
    preferredModel: 'qwen2.5:7b-instruct',
    hipaaStrictMode: true,
    phiPolicy: 'redact',
    retentionDays: 365,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const members: OrgMember[] = [
    {
      uid: ownerUid,
      email: ownerEmail,
      displayName: ownerName,
      role: 'admin',
      department: 'Proposal Management',
      status: 'active',
      joinedAt: nowIso,
    },
  ];

  const kbDocSecurity: KbDocument = {
    id: 'kb_fixture_hipaa_security',
    orgId,
    ownerId: ownerUid,
    title: 'HIPAA & ePHI Encryption Control Standard',
    docType: 'policy',
    department: 'Security & Compliance',
    tags: ['HIPAA', 'ePHI', 'AES-256', 'HITRUST', 'SOC 2'],
    currentVersion: 2,
    status: 'active',
    indexingStatus: 'indexed',
    effectiveDate: '2026-01-01',
    expiryDate: '2027-06-30',
    chunkCount: 1,
    reusedChunkCount: 0,
    newChunkCount: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const kbDocAttestation: KbDocument = {
    id: 'kb_fixture_hitrust_soc2',
    orgId,
    ownerId: ownerUid,
    title: 'HITRUST i1 & SOC 2 Type II Annual Attestation',
    docType: 'certification',
    department: 'Security & Compliance',
    tags: ['HITRUST i1', 'SOC 2 Type II', 'AES-256', 'TLS 1.3'],
    currentVersion: 1,
    status: 'active',
    indexingStatus: 'indexed',
    effectiveDate: '2026-03-01',
    expiryDate: '2027-09-30',
    chunkCount: 1,
    reusedChunkCount: 0,
    newChunkCount: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const kbDocLegacyOutdated: KbDocument = {
    id: 'kb_fixture_legacy_sftp',
    orgId,
    ownerId: ownerUid,
    title: 'Legacy SFTP Batch Transport Specification (Superseded)',
    docType: 'technical_doc',
    department: 'IT & Engineering',
    tags: ['SFTP', 'EDI 837', 'PGP'],
    currentVersion: 1,
    status: 'outdated',
    indexingStatus: 'indexed',
    effectiveDate: '2022-01-01',
    expiryDate: '2025-01-15',
    chunkCount: 1,
    reusedChunkCount: 0,
    newChunkCount: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const securityChunks = materializeKbChunks({
    orgId,
    ownerId: ownerUid,
    doc: kbDocSecurity,
    createdAt: nowIso,
    sections: [
      {
        pageNumber: 3,
        sectionLabel: 'Section 3.1 — ePHI Encryption & HIPAA Controls',
        contentType: 'text',
        rawContent:
          'All electronic Protected Health Information (ePHI) is protected using AES-256 encryption at rest and TLS 1.3 in transit. Our HIPAA Security Program maintains continuous audit logging, role-based access control, and annual HITRUST i1 and SOC 2 Type II third-party verification.',
        orderIndex: 0,
      },
    ],
  });

  const attestationChunks = materializeKbChunks({
    orgId,
    ownerId: ownerUid,
    doc: kbDocAttestation,
    createdAt: nowIso,
    sections: [
      {
        pageNumber: 2,
        sectionLabel: 'Section 2.0 — Independent Compliance Certifications',
        contentType: 'text',
        rawContent:
          'The organization maintains active HITRUST i1 certification and an unqualified SOC 2 Type II report covering Security, Availability, and Confidentiality trust principles. All databases enforce AES-256 encryption for ePHI and quarterly access reviews.',
        orderIndex: 0,
      },
    ],
  });

  const legacyChunks = materializeKbChunks({
    orgId,
    ownerId: ownerUid,
    doc: kbDocLegacyOutdated,
    createdAt: nowIso,
    sections: [
      {
        pageNumber: 4,
        sectionLabel: 'Section 4.2 — Legacy Overnight SFTP Transport',
        contentType: 'text',
        rawContent:
          'Legacy overnight SFTP batch transport specification for ANSI X12 EDI 837 claim files encrypted with PGP keys. This specification has been superseded and retired.',
        orderIndex: 0,
      },
    ],
  });

  const kbDocuments = [kbDocSecurity, kbDocAttestation, kbDocLegacyOutdated];
  const kbChunks = [...securityChunks, ...attestationChunks, ...legacyChunks];

  const kbVersionsByDoc: Record<string, KbVersion[]> = {
    [kbDocSecurity.id]: [
      {
        id: 'kbv_fixture_sec_2',
        orgId,
        kbDocId: kbDocSecurity.id,
        ownerId: ownerUid,
        versionNumber: 2,
        fileName: 'HIPAA_Encryption_Standard_v2.txt',
        sha256Hash: 'fixture_hash_sec_2',
        changeSummary: 'Annual control review update.',
        chunkCount: securityChunks.length,
        reusedChunkCount: 0,
        newChunkCount: securityChunks.length,
        createdAt: nowIso,
      },
    ],
    [kbDocAttestation.id]: [
      {
        id: 'kbv_fixture_att_1',
        orgId,
        kbDocId: kbDocAttestation.id,
        ownerId: ownerUid,
        versionNumber: 1,
        fileName: 'HITRUST_SOC2_Attestation_v1.txt',
        sha256Hash: 'fixture_hash_att_1',
        changeSummary: 'Initial attestation upload.',
        chunkCount: attestationChunks.length,
        reusedChunkCount: 0,
        newChunkCount: attestationChunks.length,
        createdAt: nowIso,
      },
    ],
    [kbDocLegacyOutdated.id]: [
      {
        id: 'kbv_fixture_sftp_1',
        orgId,
        kbDocId: kbDocLegacyOutdated.id,
        ownerId: ownerUid,
        versionNumber: 1,
        fileName: 'Legacy_SFTP_Spec_v1.txt',
        sha256Hash: 'fixture_hash_sftp_1',
        changeSummary: 'Legacy specification.',
        chunkCount: legacyChunks.length,
        reusedChunkCount: 0,
        newChunkCount: legacyChunks.length,
        createdAt: nowIso,
      },
    ],
  };

  const rfp: RfpDocument = {
    id: rfpId,
    orgId,
    ownerId: ownerUid,
    title: 'Fixture Healthcare Security & RCM RFP',
    issuerName: 'Regional Health Network',
    fileName: 'Fixture_Healthcare_RFP.txt',
    fileType: 'txt',
    fileSizeBytes: 2048,
    sha256Hash: 'fixture_rfp_sha256',
    status: 'ready',
    submissionDeadline: '2027-01-15',
    responseFormatRules: 'Structured compliance matrix with citations',
    mandatoryConditions: ['HITRUST i1 and SOC 2 Type II required', 'AES-256 encryption for ePHI'],
    pageCount: 2,
    tableCount: 0,
    requirementCount: 2,
    flaggedCount: 0,
    verifiedCount: 2,
    phiFlagCount: 0,
    injectionFlagCount: 0,
    securitySummary: 'No PHI or injection detected.',
    errorMessage: '',
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const sections: RfpSection[] = [
    {
      id: 'sec_fixture_1',
      orgId,
      rfpId,
      ownerId: ownerUid,
      pageNumber: 1,
      sectionLabel: 'Section 1 — Security & Encryption',
      contentType: 'text',
      rawContent:
        '1.1 The vendor must maintain HITRUST i1, SOC 2 Type II, and AES-256 encryption for ePHI at rest and TLS 1.3 in transit.',
      orderIndex: 0,
      createdAt: nowIso,
    },
    {
      id: 'sec_fixture_2',
      orgId,
      rfpId,
      ownerId: ownerUid,
      pageNumber: 2,
      sectionLabel: 'Section 2 — Audit & Access Governance',
      contentType: 'text',
      rawContent:
        '2.1 The vendor must enforce role-based access control, continuous audit logging, and quarterly access reviews.',
      orderIndex: 1,
      createdAt: nowIso,
    },
  ];

  const requirements: RfpRequirement[] = [
    {
      id: 'req_fixture_sec_01',
      orgId,
      rfpId,
      ownerId: ownerUid,
      requirementCode: 'SEC-01',
      title: 'HITRUST i1, SOC 2 Type II & AES-256 ePHI Encryption',
      requirementText:
        'Confirm whether the vendor maintains HITRUST i1 certification, SOC 2 Type II attestation, and AES-256 encryption for ePHI at rest and TLS 1.3 in transit.',
      category: 'security',
      isMandatory: true,
      responseFormat: 'Narrative + Citation',
      deadlineNote: '2027-01-15',
      sourceCitation: 'Page 1 · Section 1',
      sourceExcerpt: 'maintain HITRUST i1, SOC 2 Type II, and AES-256 encryption for ePHI',
      qualityFlags: [],
      conflictNotes: '',
      verificationStatus: 'verified',
      assignedDepartment: 'Security & Compliance',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'req_fixture_sec_02',
      orgId,
      rfpId,
      ownerId: ownerUid,
      requirementCode: 'SEC-02',
      title: 'Role-Based Access Control & Continuous Audit Logging',
      requirementText:
        'Describe how HIPAA Security Program role-based access control, continuous audit logging, and quarterly access reviews are enforced across ePHI databases.',
      category: 'compliance',
      isMandatory: true,
      responseFormat: 'Narrative + Citation',
      deadlineNote: '2027-01-15',
      sourceCitation: 'Page 2 · Section 2',
      sourceExcerpt: 'role-based access control, continuous audit logging, and quarterly access reviews',
      qualityFlags: [],
      conflictNotes: '',
      verificationStatus: 'verified',
      assignedDepartment: 'Security & Compliance',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];

  const auditLogs: AuditLog[] = [];

  return {
    organization,
    members,
    rfps: [rfp],
    sectionsByRfp: { [rfpId]: sections },
    requirementsByRfp: { [rfpId]: requirements },
    kbDocuments,
    kbVersionsByDoc,
    kbChunks,
    auditLogs,
  };
}
