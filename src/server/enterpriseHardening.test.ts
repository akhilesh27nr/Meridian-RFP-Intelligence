import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import ExcelJS from 'exceljs';
import { createMeridianApp } from './appFactory.ts';
import {
  parseServerConfig,
  validateSelectedProviders,
  ConfigValidationError,
  resetConfigCacheForTesting,
} from './config.ts';
import { setIdentityProviderForTesting } from './providers/identityProvider.ts';
import { setModelProviderForTesting } from './providers/modelProvider.ts';
import { setStorageProviderForTesting, PrivateMemoryObjectStore } from './providers/storageProvider.ts';
import type { StructuredModelRequest } from './providers/types.ts';
import { tenantRbacService } from './rbacService.ts';
import { enterpriseRepo } from './repositories/enterpriseRepo.ts';
import { DurableJobQueue } from './providers/jobQueue.ts';
import { SharePointGraphSyncAdapter } from './providers/sharepointSync.ts';
import { escapeSpreadsheetCell, generateComplianceMatrixXlsx } from './exportGenerator.ts';
import { parseDocumentBuffer } from './documentParser.ts';
import {
  applyDraftEditWithInvalidation,
  applyApprovalDecision,
  buildGroundedDraftFromSearch,
  getActiveApprovalsForCurrentVersion,
  verifyDraftClaimsDeterministically,
} from '../lib/workflowEngine.ts';
import { runHybridSearch, sha256Hex } from '../lib/chunkingAndSearch.ts';
import { buildSyntheticHealthcareBundle } from '../testFixtures/healthcareFixtures.ts';
import type { KbChunk, RfpRequirement } from '../types/domain.ts';

function startTestServer() {
  const app = createMeridianApp({ disableRateLimit: true });
  return new Promise<{ server: http.Server; baseUrl: string }>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function setupIdentities() {
  tenantRbacService.resetForTesting();
  enterpriseRepo.resetForTesting();
  tenantRbacService.registerMember({
    orgId: 'org_tenant_a',
    uid: 'u_admin',
    email: 'admin@example.com',
    displayName: 'Tenant Admin',
    role: 'org_admin',
    department: 'Governance',
  });
  tenantRbacService.registerMember({
    orgId: 'org_tenant_a',
    uid: 'u_reviewer',
    email: 'reviewer@example.com',
    displayName: 'Security Reviewer',
    role: 'reviewer',
    department: 'Security',
  });
  tenantRbacService.registerMember({
    orgId: 'org_tenant_a',
    uid: 'u_sme',
    email: 'sme@example.com',
    displayName: 'RCM SME',
    role: 'sme_contributor',
    department: 'RCM Operations',
  });
  tenantRbacService.registerMember({
    orgId: 'org_other',
    uid: 'u_other',
    email: 'admin@other.example',
    displayName: 'Other Org Admin',
    role: 'org_admin',
    department: 'Ops',
  });

  setIdentityProviderForTesting({
    name: 'mock_enterprise_idp',
    isDevelopmentAdapter: true,
    async verifyBearerToken(token: string) {
      const map: Record<string, { uid: string; email: string; name: string }> = {
        tok_admin: { uid: 'u_admin', email: 'admin@example.com', name: 'Tenant Admin' },
        tok_reviewer: { uid: 'u_reviewer', email: 'reviewer@example.com', name: 'Security Reviewer' },
        tok_sme: { uid: 'u_sme', email: 'sme@example.com', name: 'RCM SME' },
        tok_invitee: { uid: 'u_invitee', email: 'newuser@example.com', name: 'New Invitee' },
        tok_other: { uid: 'u_other', email: 'admin@other.example', name: 'Other Org Admin' },
      };
      const entry = map[token];
      if (!entry) throw new Error('Invalid test token');
      return { ...entry, emailVerified: true, provider: 'test' };
    },
  });
}

test('Prompt 02: Config fails closed when enterprise providers lack credentials or strict enterprise uses dev adapters', () => {
  resetConfigCacheForTesting();

  assert.throws(
    () => parseServerConfig({ PORT: '99999' }),
    (err: unknown) => err instanceof ConfigValidationError,
  );

  assert.throws(
    () => parseServerConfig({ MERIDIAN_AI_PROVIDER: 'unknown_llm' }),
    (err: unknown) => err instanceof ConfigValidationError,
  );

  const cfgAzureAi = parseServerConfig({
    MERIDIAN_AI_PROVIDER: 'azure_openai',
    AZURE_OPENAI_ENDPOINT: '',
    AZURE_OPENAI_API_KEY: '',
  });
  assert.throws(
    () => validateSelectedProviders(cfgAzureAi),
    /MERIDIAN_AI_PROVIDER=azure_openai requires/,
  );

  const cfgEntra = parseServerConfig({
    MERIDIAN_AUTH_PROVIDER: 'entra_id',
    AZURE_TENANT_ID: '',
    AZURE_CLIENT_ID: '',
  });
  assert.throws(
    () => validateSelectedProviders(cfgEntra),
    /MERIDIAN_AUTH_PROVIDER=entra_id requires/,
  );

  const cfgBlob = parseServerConfig({
    MERIDIAN_STORAGE_PROVIDER: 'azure_blob',
    AZURE_STORAGE_ACCOUNT: '',
  });
  assert.throws(
    () => validateSelectedProviders(cfgBlob),
    /MERIDIAN_STORAGE_PROVIDER=azure_blob requires/,
  );

  const cfgStrict = parseServerConfig({
    MERIDIAN_STRICT_ENTERPRISE: 'true',
    MERIDIAN_STORAGE_PROVIDER: 'memory',
  });
  assert.throws(
    () => validateSelectedProviders(cfgStrict),
    /MERIDIAN_STRICT_ENTERPRISE=true/,
  );
});

test('Prompt 04: Pre-storage PHI guard prevents storage writes & AI calls under block/route_to_compliance and redacts before AI under redact', async () => {
  setupIdentities();
  const memStore = new PrivateMemoryObjectStore();
  let storageWrites = 0;
  let aiCalls = 0;
  let lastAiPrompt = '';

  setStorageProviderForTesting({
    name: 'spy_store',
    isDevelopmentAdapter: true,
    authMode: 'memory',
    async putPrivateObject(params) {
      storageWrites += 1;
      return memStore.putPrivateObject(params);
    },
    getPrivateObject: (o, k) => memStore.getPrivateObject(o, k),
    deletePrivateObject: (o, k) => memStore.deletePrivateObject(o, k),
  });

  setModelProviderForTesting({
    name: 'spy_model',
    isDevelopmentAdapter: true,
    embeddingModelName: 'spy-embed',
    embeddingModelVersion: '1',
    embeddingDimensions: 256,
    async generateJson<T>(req: StructuredModelRequest) {
      aiCalls += 1;
      lastAiPrompt = req.userPrompt;
      return {
        modelUsed: 'spy:model',
        data: {
          title: 'Sanitized RFP',
          issuerName: 'Test Health',
          submissionDeadline: '2027-01-01',
          responseFormatRules: 'Matrix',
          mandatoryConditions: [],
          requirements: [
            {
              requirementCode: 'REQ-1',
              title: 'Coding SLA',
              requirementText: 'Maintain 98% coding accuracy.',
              category: 'operational',
              isMandatory: true,
              responseFormat: 'Narrative',
              deadlineNote: '',
              sourceCitation: 'Page 1',
              sourceExcerpt: 'Maintain 98% coding accuracy.',
              qualityFlags: [],
              conflictNotes: '',
              assignedDepartment: 'RCM Operations',
            },
          ],
        } as unknown as T,
      };
    },
    async embedTexts(texts: string[]) {
      return texts.map(() => new Array<number>(256).fill(0.05));
    },
  });

  const { server, baseUrl } = await startTestServer();
  try {
    const phiDoc = 'Section 1. Clinical Data\nPatient SSN 123-45-6789 and MRN: 88776655 must be handled safely.';

    // 1. Policy = block -> 422, ZERO storage writes, ZERO AI calls
    tenantRbacService.updatePolicy('org_tenant_a', { phiPolicy: 'block' });
    const blockRes = await fetch(`${baseUrl}/api/rfps/ingest`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: 'org_tenant_a', fileName: 'phi_block.txt', textContent: phiDoc }),
    });
    assert.equal(blockRes.status, 422);
    assert.equal(storageWrites, 0, 'block policy must write ZERO raw files to object storage');
    assert.equal(aiCalls, 0, 'block policy must make ZERO AI calls');

    // 2. Policy = route_to_compliance -> 200 routed, ZERO raw storage writes, ZERO AI calls
    tenantRbacService.updatePolicy('org_tenant_a', { phiPolicy: 'route_to_compliance' });
    const routeRes = await fetch(`${baseUrl}/api/rfps/ingest`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: 'org_tenant_a', fileName: 'phi_route.txt', textContent: phiDoc }),
    });
    assert.equal(routeRes.status, 200);
    const routeBody = (await routeRes.json()) as { extraction?: { routedToComplianceQueue?: boolean } };
    assert.equal(routeBody.extraction?.routedToComplianceQueue, true);
    assert.equal(storageWrites, 0, 'route_to_compliance must write ZERO raw PHI to object storage');
    assert.equal(aiCalls, 0, 'route_to_compliance must make ZERO AI calls');
    assert.doesNotMatch(JSON.stringify(routeBody), /123-45-6789|88776655/, 'Response must not echo raw PHI');

    // 3. Policy = redact -> AI prompt & HTTP response contain ONLY redacted placeholders
    tenantRbacService.updatePolicy('org_tenant_a', { phiPolicy: 'redact' });
    const redactRes = await fetch(`${baseUrl}/api/rfps/ingest`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: 'org_tenant_a', fileName: 'phi_redact.txt', textContent: phiDoc }),
    });
    assert.equal(redactRes.status, 200);
    assert.equal(aiCalls, 1);
    assert.doesNotMatch(lastAiPrompt, /123-45-6789|88776655/, 'Raw PHI must never reach AI model under redact');
    assert.match(lastAiPrompt, /\[REDACTED_SSN\]/);
  } finally {
    server.close();
    setStorageProviderForTesting(null);
    setModelProviderForTesting(null);
    setIdentityProviderForTesting(null);
  }
});

test('Prompts 06, 09, 43: Strict single Bearer header, hashed one-time invite lifecycle, replay rejection, and health/config endpoints', async () => {
  setupIdentities();
  const { server, baseUrl } = await startTestServer();
  try {
    const live = await fetch(`${baseUrl}/api/health/live`);
    assert.equal(live.status, 200);
    const ready = await fetch(`${baseUrl}/api/health/ready`);
    assert.equal(ready.status, 200);
    const pubCfg = await fetch(`${baseUrl}/api/config/public`);
    assert.equal(pubCfg.status, 200);
    const pubJson = (await pubCfg.json()) as {
      authProvider: string;
      aiProvider: string;
      storageProvider: string;
      embeddingDimensions: number;
    };
    assert.equal(pubJson.authProvider, 'local');
    assert.equal(pubJson.aiProvider, 'ollama');
    assert.equal(pubJson.storageProvider, 'local_fs');
    assert.equal(pubJson.embeddingDimensions, 768);

    const unknownApi = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(unknownApi.status, 404);
    assert.match(unknownApi.headers.get('content-type') || '', /application\/json/);

    const badBearer = await fetch(`${baseUrl}/api/orgs/org_tenant_a/policy`, {
      headers: { Authorization: 'Bearer tok_admin Bearer tok_other' },
    });
    assert.equal(badBearer.status, 401);

    const createInvite = await fetch(`${baseUrl}/api/orgs/org_tenant_a/invites`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'newuser@example.com',
        role: 'reviewer',
        department: 'Compliance',
      }),
    });
    assert.equal(createInvite.status, 201);
    const invJson = (await createInvite.json()) as { invite: { id: string; oneTimeToken: string } };
    assert.ok(invJson.invite.oneTimeToken && invJson.invite.oneTimeToken.length >= 20);

    const acceptRes = await fetch(`${baseUrl}/api/orgs/org_tenant_a/invites/accept`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_invitee', 'Content-Type': 'application/json' },
      body: JSON.stringify({ oneTimeToken: invJson.invite.oneTimeToken }),
    });
    assert.equal(acceptRes.status, 200);

    const replayRes = await fetch(`${baseUrl}/api/orgs/org_tenant_a/invites/accept`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_invitee', 'Content-Type': 'application/json' },
      body: JSON.stringify({ oneTimeToken: invJson.invite.oneTimeToken }),
    });
    assert.ok(replayRes.status >= 400 && replayRes.status < 500, 'Replayed invite token must be rejected');

    const inv2 = await fetch(`${baseUrl}/api/orgs/org_tenant_a/invites`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'revoked@example.com', role: 'auditor', department: 'Audit' }),
    });
    const inv2Json = (await inv2.json()) as { invite: { id: string } };
    const revokeRes = await fetch(`${baseUrl}/api/orgs/org_tenant_a/invites/${inv2Json.invite.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer tok_admin' },
    });
    assert.equal(revokeRes.status, 200);
  } finally {
    server.close();
    setIdentityProviderForTesting(null);
  }
});

test('Prompts 19-20: Server-authoritative hybrid search rejects client chunks, handles >250 chunks, and isolates tenants', async () => {
  setupIdentities();
  const { server, baseUrl } = await startTestServer();
  try {
    const now = new Date().toISOString();
    const tenantAChunks: KbChunk[] = Array.from({ length: 280 }, (_, idx) => ({
      id: `chk_tenant_a_${idx}`,
      orgId: 'org_tenant_a',
      kbDocId: 'kb_tenant_a_1',
      kbDocTitle: 'Enterprise Operations SOP',
      docType: 'sop',
      department: 'RCM Operations',
      versionNumber: 1,
      ownerId: 'u_admin',
      chunkIndex: idx,
      sectionHeading: `Section ${idx}`,
      pageNumber: idx + 1,
      content:
        idx === 275
          ? 'Example Corp guarantees 98.7% ICD-10 medical coding accuracy with dual QA audits.'
          : `Standard operational procedure clause #${idx} covering routine hospital billing workflows.`,
      contentHash: `sha256_${sha256Hex(`tenant_a_${idx}`)}`,
      docStatus: 'active',
      expiryDate: '2028-12-31',
      isActive: true,
      embedding: [],
      createdAt: now,
    }));

    await enterpriseRepo.upsertKbDocumentAndChunks({
      orgId: 'org_tenant_a',
      doc: {
        id: 'kb_tenant_a_1',
        orgId: 'org_tenant_a',
        ownerId: 'u_admin',
        title: 'Enterprise Operations SOP',
        docType: 'sop',
        department: 'RCM Operations',
        tags: ['coding'],
        currentVersion: 1,
        status: 'active',
        indexingStatus: 'indexed',
        effectiveDate: '2026-01-01',
        expiryDate: '2028-12-31',
        chunkCount: 280,
        reusedChunkCount: 0,
        newChunkCount: 280,
        createdAt: now,
        updatedAt: now,
      },
      version: {
        id: 'ver_tenant_a_1',
        orgId: 'org_tenant_a',
        kbDocId: 'kb_tenant_a_1',
        ownerId: 'u_admin',
        versionNumber: 1,
        fileName: 'operations_sop.txt',
        sha256Hash: sha256Hex('tenant_a'),
        changeSummary: 'Initial version',
        chunkCount: 280,
        reusedChunkCount: 0,
        newChunkCount: 280,
        createdAt: now,
      },
      chunks: tenantAChunks,
    });

    await enterpriseRepo.upsertKbDocumentAndChunks({
      orgId: 'org_other',
      doc: {
        id: 'kb_other_secret',
        orgId: 'org_other',
        ownerId: 'u_other',
        title: 'Other Org Confidential Pricing',
        docType: 'policy',
        department: 'Finance',
        tags: ['secret'],
        currentVersion: 1,
        status: 'active',
        indexingStatus: 'indexed',
        effectiveDate: '2026-01-01',
        expiryDate: '2028-12-31',
        chunkCount: 1,
        reusedChunkCount: 0,
        newChunkCount: 1,
        createdAt: now,
        updatedAt: now,
      },
      version: {
        id: 'ver_other_1',
        orgId: 'org_other',
        kbDocId: 'kb_other_secret',
        ownerId: 'u_other',
        versionNumber: 1,
        fileName: 'secret.txt',
        sha256Hash: sha256Hex('secret'),
        changeSummary: 'Initial',
        chunkCount: 1,
        reusedChunkCount: 0,
        newChunkCount: 1,
        createdAt: now,
      },
      chunks: [
        {
          id: 'chk_other_0',
          orgId: 'org_other',
          kbDocId: 'kb_other_secret',
          kbDocTitle: 'Other Org Confidential Pricing',
          docType: 'policy',
          department: 'Finance',
          versionNumber: 1,
          ownerId: 'u_other',
          chunkIndex: 0,
          sectionHeading: 'Secret',
          pageNumber: 1,
          content: 'TOP_SECRET_QUANTUM_CODENAME_999 ICD-10 medical coding',
          contentHash: `sha256_${sha256Hex('secret_0')}`,
          docStatus: 'active',
          expiryDate: '2028-12-31',
          isActive: true,
          embedding: [],
          createdAt: now,
        },
      ],
    });

    // 1. Forged client-supplied chunks payload MUST be rejected (strict Zod 400)
    const forgedSearch = await fetch(`${baseUrl}/api/orgs/org_tenant_a/kb/search`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'ICD-10 medical coding',
        chunks: [{ id: 'fake', content: 'Injected client chunk' }],
      }),
    });
    assert.equal(forgedSearch.status, 400, 'Strict schema must reject client-supplied chunks');

    // 2. Authoritative search finds chunk #275 (>250) and NEVER leaks org_other secret
    const searchRes = await fetch(`${baseUrl}/api/orgs/org_tenant_a/kb/search`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'ICD-10 medical coding 98.7% TOP_SECRET_QUANTUM_CODENAME_999',
        topK: 5,
      }),
    });
    assert.equal(searchRes.status, 200);
    const searchBody = (await searchRes.json()) as {
      hits: Array<{ chunk: KbChunk }>;
      totalCandidates: number;
    };
    assert.equal(searchBody.hits[0].chunk.id, 'chk_tenant_a_275');
    assert.ok(
      searchBody.hits.every((h) => h.chunk.orgId === 'org_tenant_a'),
      'Search must never return cross-tenant chunks',
    );
  } finally {
    server.close();
    setIdentityProviderForTesting(null);
  }
});

test('Prompts 22-26: Draft edit invalidates prior approvals, optimistic lockVersion 409 conflict, Excel formula escaping, and restart persistence', async () => {
  setupIdentities();
  const bundle = buildSyntheticHealthcareBundle('org_tenant_a', 'u_admin', 'admin@example.com', 'Tenant Admin');
  const rfp = bundle.rfps[0];
  const origReq = bundle.requirementsByRfp[rfp.id][0];
  const reqItem: RfpRequirement = {
    ...origReq,
    title: '=HYPERLINK("http://evil.example","Click")',
    requirementText: `=HYPERLINK("http://evil.example","Click") ${origReq.requirementText}`,
    isMandatory: true,
    category: 'security',
  };

  // Formula-injection neutralizer test
  assert.equal(escapeSpreadsheetCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(escapeSpreadsheetCell('+1234'), "'+1234");
  assert.equal(escapeSpreadsheetCell('-DROP'), "'-DROP");
  assert.equal(escapeSpreadsheetCell('@cmd'), "'@cmd");
  assert.equal(escapeSpreadsheetCell('Normal healthcare text'), 'Normal healthcare text');

  // Build grounded draft and verify edit invalidates prior approval & increments version
  const nowIso = '2026-12-14T00:00:00Z';
  const search = runHybridSearch(`${reqItem.requirementText}`, bundle.kbChunks, null, { nowIso });
  const initialDraft = buildGroundedDraftFromSearch({
    orgId: 'org_tenant_a',
    rfpId: rfp.id,
    requirement: reqItem,
    searchResult: search,
    tone: 'formal_clinical',
    length: 'standard',
    actorName: 'Tenant Admin',
    nowIso,
  });

  const submitted = applyApprovalDecision(
    initialDraft,
    { uid: 'u_sme', name: 'RCM SME', role: 'sme_contributor' },
    'submit_for_review',
    '',
    nowIso,
  ).draft;

  const firstApp = applyApprovalDecision(
    submitted,
    { uid: 'u_reviewer', name: 'Security Reviewer', role: 'reviewer' },
    'approved',
    'Verified v1',
    nowIso,
  );
  assert.equal(getActiveApprovalsForCurrentVersion(firstApp.draft).length, 1);

  const edited = applyDraftEditWithInvalidation(firstApp.draft, {
    content: `${firstApp.draft.content} Updated with TLS 1.3 detail.`,
    actorUid: 'u_sme',
    actorName: 'RCM SME',
    changeNote: 'Added TLS 1.3 clarification',
    nowIso,
  });
  assert.equal(edited.currentVersion, 2);
  assert.equal(edited.status, 'draft');
  assert.equal(getActiveApprovalsForCurrentVersion(edited).length, 0, 'Prior v1 approval must be invalidated on v2 edit');

  // Verify per-citation unsupported claim detection
  const verifyBad = verifyDraftClaimsDeterministically(
    `We hold ISO 99999 Galactic Certification [${initialDraft.citations[0].kbDocTitle} v${initialDraft.citations[0].versionNumber}, p.${initialDraft.citations[0].pageNumber}].`,
    initialDraft.citations,
  );
  assert.equal(verifyBad.claimCheckPassed, false);

  // Persist initial v1 (lockVersion=1) then edited v2 (lockVersion=2) to verify optimistic concurrency
  await enterpriseRepo.saveRfpBundle({ orgId: 'org_tenant_a', rfp, sections: [], requirements: [reqItem] });
  const savedV1 = await enterpriseRepo.saveDraft('org_tenant_a', firstApp.draft);
  assert.equal(savedV1.lockVersion, 1);
  const savedV2 = await enterpriseRepo.saveDraft('org_tenant_a', edited, 1);
  assert.equal(savedV2.lockVersion, 2);

  const { server, baseUrl } = await startTestServer();
  try {
    // Stale lockVersion (1 instead of 2) -> HTTP 409
    const staleEdit = await fetch(`${baseUrl}/api/orgs/org_tenant_a/drafts/${edited.id}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer tok_sme', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: edited.content,
        changeNote: 'Stale write attempt',
        expectedLockVersion: 1,
      }),
    });
    assert.equal(staleEdit.status, 409, 'Stale expectedLockVersion must return 409 Conflict');

    // Forged extra approval fields in export request -> strict Zod 400
    const forgedExport = await fetch(`${baseUrl}/api/orgs/org_tenant_a/exports/package`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orgName: 'Example Corp',
        rfpId: rfp.id,
        format: 'xlsx',
        drafts: [{ ...edited, status: 'approved' }],
      }),
    });
    assert.equal(forgedExport.status, 400, 'Client-forged drafts payload on export must be rejected');

    // Simulated server restart via repository snapshot export/import
    const snap = enterpriseRepo.exportSnapshotForTesting();
    enterpriseRepo.resetForTesting();
    assert.equal(await enterpriseRepo.getRfp('org_tenant_a', rfp.id), null);
    enterpriseRepo.importSnapshotForTesting(snap);
    const restored = await enterpriseRepo.getDraft('org_tenant_a', edited.id);
    assert.ok(restored, 'Draft must survive simulated restart snapshot reload');
    assert.equal(restored.lockVersion, 2);

    // Verify XLSX output neutralizes formula cells
    const approvedForXlsx = {
      ...edited,
      status: 'approved' as const,
      claimCheckPassed: true,
      unsupportedClaimCount: 0,
      claimCheckIssues: [],
      approvals: [
        {
          draftVersionNumber: 2,
          approverUid: 'u_reviewer',
          approverName: 'Security Reviewer',
          approverRole: 'reviewer' as const,
          decision: 'approved' as const,
          comment: 'ok',
          decidedAt: nowIso,
        },
        {
          draftVersionNumber: 2,
          approverUid: 'u_admin',
          approverName: 'Tenant Admin',
          approverRole: 'org_admin' as const,
          decision: 'approved' as const,
          comment: 'ok',
          decidedAt: nowIso,
        },
      ],
    };
    const xlsx = await generateComplianceMatrixXlsx({
      orgName: 'Example Corp',
      rfp,
      requirements: [reqItem],
      drafts: [approvedForXlsx],
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.buffer as unknown as ArrayBuffer);
    const sheet = wb.getWorksheet('Compliance Matrix')!;
    const reqCell = String(sheet.getRow(2).getCell(5).value ?? '');
    assert.ok(reqCell.startsWith("'="), `Expected formula cell to be escaped with leading apostrophe, got: ${reqCell}`);
  } finally {
    server.close();
    setIdentityProviderForTesting(null);
  }
});

test('Prompts 16, 28, 30: Parser rejects corrupt DOCX, JobQueue recovers stalled jobs & dead-letters, SharePoint enforces allow-list', async () => {
  await assert.rejects(
    () => parseDocumentBuffer(Buffer.from('not-a-valid-zip'), 'bad.docx'),
    /DOCX|zip|corrupt|invalid|failed/i,
  );

  const queue = new DurableJobQueue();
  const { job } = queue.enqueue({
    orgId: 'org_tenant_a',
    type: 'rfp_ingest',
    idempotencyKey: 'rfp:sha256:stable_key_1',
    maxAttempts: 2,
  });
  const claimed = queue.claimNextQueuedJob('worker_1');
  assert.equal(claimed?.id, job.id);
  assert.equal(queue.claimNextQueuedJob('worker_2'), null, 'Second worker cannot double-claim locked job');

  // Simulate worker crash & restart recovery (attempt 1 of 2 -> requeued)
  const recovered1 = queue.recoverInterruptedJobs(0);
  assert.equal(recovered1.length, 1);
  assert.equal(recovered1[0].status, 'queued');

  // Claim attempt 2 of 2, then simulate crash -> exhausted maxAttempts -> dead-lettered!
  const reClaimed = queue.claimNextQueuedJob('worker_2');
  assert.equal(reClaimed?.id, job.id);
  const recovered2 = queue.recoverInterruptedJobs(0);
  assert.equal(recovered2.length, 1);
  assert.equal(recovered2[0].status, 'failed');
  assert.equal(recovered2[0].deadLettered, true, 'Exhausting maxAttempts must dead-letter the job');

  // SharePoint allow-list enforcement (when enabled with explicit allowedLibraries)
  const prevEnabled = process.env.SHAREPOINT_ENABLED;
  const prevTenant = process.env.SHAREPOINT_TENANT_ID;
  const prevClient = process.env.SHAREPOINT_CLIENT_ID;
  const prevSecret = process.env.SHAREPOINT_CLIENT_SECRET;
  const prevAllowed = process.env.SHAREPOINT_ALLOWED_LIBRARIES;
  try {
    process.env.SHAREPOINT_ENABLED = 'true';
    process.env.SHAREPOINT_TENANT_ID = '00000000-0000-0000-0000-000000000001';
    process.env.SHAREPOINT_CLIENT_ID = '00000000-0000-0000-0000-000000000002';
    process.env.SHAREPOINT_CLIENT_SECRET = 'test-secret';
    process.env.SHAREPOINT_ALLOWED_LIBRARIES = 'site_approved:drive_approved';
    resetConfigCacheForTesting();

    const sp = new SharePointGraphSyncAdapter();
    await assert.rejects(
      () => sp.syncDelta({ orgId: 'org_tenant_a', siteId: 'site_evil', driveId: 'drive_evil', dryRun: true }),
      /allow-list|not in SHAREPOINT_ALLOWED_LIBRARIES|not permitted/i,
    );
  } finally {
    process.env.SHAREPOINT_ENABLED = prevEnabled;
    process.env.SHAREPOINT_TENANT_ID = prevTenant;
    process.env.SHAREPOINT_CLIENT_ID = prevClient;
    process.env.SHAREPOINT_CLIENT_SECRET = prevSecret;
    process.env.SHAREPOINT_ALLOWED_LIBRARIES = prevAllowed;
    resetConfigCacheForTesting();
  }
});
