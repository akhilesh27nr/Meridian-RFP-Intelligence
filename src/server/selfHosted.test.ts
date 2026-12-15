import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMeridianApp } from './appFactory.ts';
import {
  localAuthService,
  hashPassword,
  verifyPassword,
  validatePasswordStrength,
} from './localAuthService.ts';
import { tenantRbacService } from './rbacService.ts';
import { enterpriseRepo } from './repositories/enterpriseRepo.ts';
import { LocalFilesystemStorageAdapter, setStorageProviderForTesting } from './providers/storageProvider.ts';
import {
  OllamaModelProvider,
  setModelProviderForTesting,
} from './providers/modelProvider.ts';
import { setIdentityProviderForTesting } from './providers/identityProvider.ts';
import {
  scanSectionsForSecurity,
  enforceSecurityPolicyOnSections,
  PhiScanIncompleteError,
} from './securityScanner.ts';
import {
  parseServerConfig,
  validateSelectedProviders,
  resetConfigCacheForTesting,
} from './config.ts';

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

function extractSessionCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  const match = raw.match(/meridian_session=([^;]+)/);
  return match ? `meridian_session=${match[1]}` : '';
}

test('Self-Hosted Auth: scrypt password hashing, HttpOnly cookie login, CSRF enforcement, lockout, invite onboarding, session revocation & final-admin protection', async () => {
  localAuthService.resetForTesting();
  tenantRbacService.resetForTesting();
  enterpriseRepo.resetForTesting();
  setIdentityProviderForTesting(null);

  // 1. Password strength & scrypt verification
  assert.ok(validatePasswordStrength('short1!'), 'Short password must fail strength check');
  assert.equal(validatePasswordStrength('MeridianStrong!2026'), null);

  const hash = await hashPassword('MeridianStrong!2026');
  assert.ok(hash.startsWith('scrypt$16384$8$1$'));
  assert.equal(await verifyPassword('MeridianStrong!2026', hash), true);
  assert.equal(await verifyPassword('WrongPassword!2026', hash), false);

  // 2. Bootstrap initial org & org_admin
  const boot = await localAuthService.bootstrapInitialAdmin({
    orgName: 'Example Self-Hosted',
    orgId: 'org_selfhosted',
    email: 'admin@selfhosted.local',
    password: 'AdminStrongPass!2026',
    displayName: 'Self-Hosted Admin',
  });
  assert.equal(boot.orgId, 'org_selfhosted');
  assert.equal(boot.membership.role, 'org_admin');

  const { server, baseUrl } = await startTestServer();
  try {
    // 3. Login issues HttpOnly cookie + CSRF token
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({
        email: 'admin@selfhosted.local',
        password: 'AdminStrongPass!2026',
      }),
    });
    assert.equal(loginRes.status, 200);
    const setCookieHeader = loginRes.headers.get('set-cookie') || '';
    assert.match(setCookieHeader, /meridian_session=/);
    assert.match(setCookieHeader, /HttpOnly/i);
    assert.match(setCookieHeader, /SameSite=Lax/i);

    const cookie = extractSessionCookie(loginRes);
    const loginBody = (await loginRes.json()) as {
      csrfToken: string;
      user: { id: string; email: string };
      memberships: Array<{ orgId: string; role: string }>;
    };
    assert.ok(loginBody.csrfToken.length >= 24);
    assert.equal(loginBody.memberships[0].orgId, 'org_selfhosted');

    // 4. CSRF protection blocks cookie-authenticated POST without X-CSRF-Token or with wrong token
    const noCsrfRes = await fetch(`${baseUrl}/api/orgs/org_selfhosted/invites`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: baseUrl,
      },
      body: JSON.stringify({
        email: 'reviewer@selfhosted.local',
        role: 'reviewer',
        department: 'Security',
      }),
    });
    assert.equal(noCsrfRes.status, 403, 'Cookie-authenticated mutation without X-CSRF-Token must fail with 403');

    const badCsrfRes = await fetch(`${baseUrl}/api/orgs/org_selfhosted/invites`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: baseUrl,
        'X-CSRF-Token': 'forged_csrf_token_value',
      },
      body: JSON.stringify({
        email: 'reviewer@selfhosted.local',
        role: 'reviewer',
        department: 'Security',
      }),
    });
    assert.equal(badCsrfRes.status, 403, 'Wrong X-CSRF-Token must fail with 403');

    // 5. Valid CSRF token succeeds and creates one-time invite
    const okInviteRes = await fetch(`${baseUrl}/api/orgs/org_selfhosted/invites`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: baseUrl,
        'X-CSRF-Token': loginBody.csrfToken,
      },
      body: JSON.stringify({
        email: 'reviewer@selfhosted.local',
        role: 'reviewer',
        department: 'Security',
      }),
    });
    assert.equal(okInviteRes.status, 201);
    const inviteJson = (await okInviteRes.json()) as { invite: { oneTimeToken: string } };
    assert.ok(inviteJson.invite.oneTimeToken.length >= 20);

    // 6. Invited colleague registers via one-time token and receives a live session
    const regRes = await fetch(`${baseUrl}/api/auth/register-invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({
        oneTimeToken: inviteJson.invite.oneTimeToken,
        displayName: 'Invited Reviewer',
        password: 'ReviewerPass!2026',
      }),
    });
    assert.equal(regRes.status, 201);
    const reviewerCookie = extractSessionCookie(regRes);
    assert.ok(reviewerCookie.length > 20);

    // 7. Final org_admin protection prevents demoting the sole org_admin
    const demoteLastAdmin = await fetch(
      `${baseUrl}/api/orgs/org_selfhosted/members/${boot.user.id}`,
      {
        method: 'PATCH',
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/json',
          Origin: baseUrl,
          'X-CSRF-Token': loginBody.csrfToken,
        },
        body: JSON.stringify({ role: 'reviewer' }),
      },
    );
    assert.equal(demoteLastAdmin.status, 409, 'Demoting the final org_admin must return 409');
    const demoteBody = (await demoteLastAdmin.json()) as { code?: string };
    assert.equal(demoteBody.code, 'CANNOT_REMOVE_LAST_ADMIN');

    // 8. Account lockout after 5 failed password attempts
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const failRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({
          email: 'reviewer@selfhosted.local',
          password: 'WrongPassword!999',
        }),
      });
      assert.equal(failRes.status, 401);
    }
    const lockedRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({
        email: 'reviewer@selfhosted.local',
        password: 'ReviewerPass!2026',
      }),
    });
    assert.equal(lockedRes.status, 429, '6th login attempt after 5 failures must be locked out with 429');

    // 9. Logout revokes session so subsequent /api/auth/me returns 401
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: baseUrl,
        'X-CSRF-Token': loginBody.csrfToken,
      },
    });
    assert.equal(logoutRes.status, 200);
    const afterLogoutMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: cookie },
    });
    assert.equal(afterLogoutMe.status, 401, 'Revoked session must fail /api/auth/me');
  } finally {
    server.close();
    localAuthService.resetForTesting();
  }
});

test('Local Filesystem Storage: rejects public/ root, confines paths, verifies SHA-256, and blocks traversal & symlinks', async () => {
  const publicDir = path.resolve(process.cwd(), 'public', 'uploads');
  assert.throws(
    () => new LocalFilesystemStorageAdapter(publicDir),
    /outside the public web root/i,
  );

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'meridian-fs-test-'));
  try {
    const store = new LocalFilesystemStorageAdapter(tmpRoot);
    const payload = Buffer.from('Self-hosted RFP document content with integrity hash.', 'utf8');

    const meta = await store.putPrivateObject({
      orgId: 'org_fs_1',
      fileName: '../../evil/../../rfp.pdf',
      contentType: 'application/pdf',
      buffer: payload,
    });

    assert.ok(meta.objectKey.startsWith('tenants/org_fs_1/objects/'));
    assert.ok(!meta.objectKey.includes('..'), 'Object key must use UUID and never contain traversal');

    const readBack = await store.getPrivateObject('org_fs_1', meta.objectKey);
    assert.deepEqual(readBack, payload);

    // Cross-tenant read must fail
    await assert.rejects(
      () => store.getPrivateObject('org_fs_2', meta.objectKey),
      /FORBIDDEN_CROSS_TENANT_STORAGE_ACCESS/,
    );

    // Path traversal key must fail
    await assert.rejects(
      () => store.getPrivateObject('org_fs_1', 'tenants/org_fs_1/objects/../../../etc/passwd'),
      /Invalid storage object key/i,
    );

    // Symlink escape must fail
    const outsideFile = path.join(os.tmpdir(), `meridian-outside-${Date.now()}.txt`);
    await fs.writeFile(outsideFile, 'outside secret', 'utf8');
    const symlinkKey = 'tenants/org_fs_1/objects/evil_link.bin';
    const symlinkDiskPath = path.join(tmpRoot, symlinkKey);
    await fs.symlink(outsideFile, symlinkDiskPath);
    try {
      await assert.rejects(
        () => store.getPrivateObject('org_fs_1', symlinkKey),
        /Symlink access is not permitted/i,
      );
    } finally {
      await fs.rm(symlinkDiskPath, { force: true });
      await fs.rm(outsideFile, { force: true });
    }

    // Tampered file on disk must fail SHA-256 verification
    const realDiskPath = path.join(tmpRoot, meta.objectKey);
    await fs.writeFile(realDiskPath, Buffer.from('tampered bytes'), 'utf8');
    await assert.rejects(
      () => store.getPrivateObject('org_fs_1', meta.objectKey),
      /SHA-256 integrity verification/i,
    );

    // Delete cleans up both binary and sidecar meta file
    await store.deletePrivateObject('org_fs_1', meta.objectKey);
    assert.equal(await store.headPrivateObject('org_fs_1', meta.objectKey), null);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('Fail-Closed PHI Scanner: scans beyond 250,000 chars with zero silent bypass and fails closed (422) when maxScanChars is exceeded', () => {
  const filler = 'Standard hospital revenue cycle specification text. '.repeat(6000); // > 312,000 chars
  assert.ok(filler.length > 300_000);
  const longTextWithTailPhi = `${filler}\nAppendix Z: Patient SSN 123-45-6789 appears past 300,000 characters.`;

  const sections = [
    {
      pageNumber: 99,
      sectionLabel: 'Appendix Z',
      contentType: 'text' as const,
      rawContent: longTextWithTailPhi,
      orderIndex: 0,
    },
  ];

  // Full scan catches PHI past 300,000 characters (no silent 250k cutoff)
  const fullScan = scanSectionsForSecurity(sections, { maxScanChars: 5_000_000 });
  assert.equal(fullScan.scanIncomplete, false);
  assert.equal(fullScan.truncatedScan, false);
  assert.equal(fullScan.totalPhiMatches, 1, 'PHI placed past 300k chars MUST be detected');

  // Exceeding configured maxScanChars MUST mark scanIncomplete and FAIL CLOSED regardless of policy
  const incompleteScan = scanSectionsForSecurity(sections, { maxScanChars: 50_000 });
  assert.equal(incompleteScan.scanIncomplete, true);
  assert.equal(incompleteScan.truncatedScan, true);

  for (const policy of ['redact', 'block', 'route_to_compliance'] as const) {
    assert.throws(
      () => enforceSecurityPolicyOnSections(sections, incompleteScan, policy),
      (err: unknown) => err instanceof PhiScanIncompleteError && err.statusCode === 422,
      `Incomplete PHI scan must fail closed with 422 even under policy="${policy}"`,
    );
  }
});

test('Local Ollama Provider: blocks :cloud tags & cloud URLs, extracts JSON, generates 768-dim L2 vectors, reports live health & bounds concurrency', async () => {
  resetConfigCacheForTesting();

  // 1. Config & constructor reject :cloud models and ollama.com URLs
  const badTagCfg = parseServerConfig({
    MERIDIAN_AI_PROVIDER: 'ollama',
    OLLAMA_CHAT_MODEL: 'qwen2.5:7b-instruct:cloud',
  });
  assert.throws(() => validateSelectedProviders(badTagCfg), /cloud model tag/i);

  const badUrlCfg = parseServerConfig({
    MERIDIAN_AI_PROVIDER: 'ollama',
    OLLAMA_BASE_URL: 'https://api.ollama.com',
  });
  assert.throws(() => validateSelectedProviders(badUrlCfg), /cloud Ollama endpoints are not permitted/i);

  // 2. Spin up local mock Ollama server
  let activeChatCalls = 0;
  let peakConcurrency = 0;
  let installedModels = ['qwen2.5:7b-instruct', 'nomic-embed-text:latest'];

  const mockOllama = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bodyStr = Buffer.concat(chunks).toString('utf8');

    if (req.url === '/api/tags' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: installedModels.map((name) => ({ name })) }));
      return;
    }

    if (req.url === '/api/chat' && req.method === 'POST') {
      activeChatCalls += 1;
      peakConcurrency = Math.max(peakConcurrency, activeChatCalls);
      await new Promise((r) => setTimeout(r, 40));
      activeChatCalls -= 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          message: {
            content: JSON.stringify({ title: 'Extracted Locally', ok: true }),
          },
        }),
      );
      return;
    }

    if (req.url === '/api/embed' && req.method === 'POST') {
      const parsed = JSON.parse(bodyStr) as { input: string[] };
      const embeddings = parsed.input.map((_, rowIdx) =>
        Array.from({ length: 768 }, (__, dim) => (dim === rowIdx % 768 ? 3.0 : 0.1)),
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ embeddings }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockOllama.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockOllama.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const ollamaUrl = `http://127.0.0.1:${port}`;

  try {
    const provider = new OllamaModelProvider({
      baseUrl: ollamaUrl,
      chatModel: 'qwen2.5:7b-instruct',
      embedModel: 'nomic-embed-text',
      embeddingDimensions: 768,
      maxConcurrency: 2,
      timeoutMs: 10_000,
    });

    // Live health check: available
    const healthOk = await provider.checkHealth();
    assert.equal(healthOk.status, 'available');

    // Live health check: model_missing when embed model is absent
    installedModels = ['qwen2.5:7b-instruct'];
    const healthMissing = await provider.checkHealth();
    assert.equal(healthMissing.status, 'model_missing');
    assert.match(healthMissing.message, /ollama pull nomic-embed-text/);
    installedModels = ['qwen2.5:7b-instruct', 'nomic-embed-text:latest'];

    // Structured JSON generation & concurrency cap (6 parallel calls must peak at <= 2)
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        provider.generateJson<{ title: string; ok: boolean }>({
          systemInstruction: 'Return JSON',
          userPrompt: 'Test prompt',
        }),
      ),
    );
    assert.equal(results.length, 6);
    assert.equal(results[0].modelUsed, 'ollama:qwen2.5:7b-instruct');
    assert.equal(results[0].data.title, 'Extracted Locally');
    assert.ok(peakConcurrency <= 2, `Expected concurrency cap <= 2, saw ${peakConcurrency}`);

    // 768-dim normalized embeddings
    const embedResult = await provider.embedTextsWithMetadata(['Coding SLA 98.5%', 'HIPAA encryption']);
    assert.equal(embedResult.dimensions, 768);
    assert.equal(embedResult.vectors.length, 2);
    assert.equal(embedResult.vectors[0].length, 768);
    const norm = Math.sqrt(embedResult.vectors[0].reduce((s, v) => s + v * v, 0));
    assert.ok(Math.abs(norm - 1) < 0.01, `Expected unit L2 norm (~1.0), got ${norm}`);
  } finally {
    mockOllama.close();
    setModelProviderForTesting(null);
    setStorageProviderForTesting(null);
  }
});

test('Environment Separation & No Silent Fallback: AI Studio preview requires 0 secrets, skips Ollama probes, production fails closed without DB, and non-test mode never silently uses in-memory Maps', async () => {
  const { checkDatabaseReadiness } = await import('./db/pool.ts');
  const { shouldSkipOllamaProbeInPreview } = await import('./config.ts');
  resetConfigCacheForTesting();

  // 0. Root .env.example must contain ZERO uncommented KEY=VALUE lines so Google AI Studio
  //    never prompts the developer for PostgreSQL/Ollama/worker infrastructure variables.
  const rootEnvExample = await fs.readFile(path.resolve(process.cwd(), '.env.example'), 'utf8');
  const activeRootKeys = rootEnvExample
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#') && /^[A-Z0-9_]+=/.test(line));
  assert.deepEqual(
    activeRootKeys,
    [],
    `Root .env.example must have 0 uncommented KEY=VALUE entries to avoid AI Studio variable prompts, found: ${activeRootKeys.join(', ')}`,
  );

  // Local Docker & Production templates live under deploy/
  const dockerTemplate = await fs.readFile(
    path.resolve(process.cwd(), 'deploy/docker.env.example'),
    'utf8',
  );
  assert.match(dockerTemplate, /^POSTGRES_APP_PASSWORD=/m);
  assert.match(dockerTemplate, /^OLLAMA_BASE_URL=/m);
  const prodTemplate = await fs.readFile(
    path.resolve(process.cwd(), 'deploy/production.env.example'),
    'utf8',
  );
  assert.match(prodTemplate, /^MERIDIAN_RUNTIME_PROFILE=self_hosted_production/m);
  assert.match(prodTemplate, /^COOKIE_SECURE=true/m);

  // 1. AI Studio preview profile requires ZERO environment variables / secrets and validates cleanly
  const previewCfg = parseServerConfig({ NODE_ENV: 'development' });
  assert.equal(previewCfg.runtimeProfile, 'aistudio_preview');
  assert.equal(previewCfg.persistenceProvider, 'unavailable');
  assert.equal(previewCfg.requireDatabase, false);
  assert.doesNotThrow(() => validateSelectedProviders(previewCfg));

  // 2. Local Docker profile recognizes DATABASE_URL
  const dockerCfg = parseServerConfig({
    NODE_ENV: 'development',
    MERIDIAN_RUNTIME_PROFILE: 'self_hosted_docker',
    DATABASE_URL: 'postgresql://meridian_app:secret@postgres:5432/meridian_rfp',
  });
  assert.equal(dockerCfg.runtimeProfile, 'self_hosted_docker');
  assert.equal(dockerCfg.persistenceProvider, 'postgres');
  assert.doesNotThrow(() => validateSelectedProviders(dockerCfg));

  // 3. Production self-hosted profile FAILS CLOSED if DATABASE_URL is missing or storage is ephemeral memory
  const prodMissingDb = parseServerConfig({
    NODE_ENV: 'production',
    MERIDIAN_RUNTIME_PROFILE: 'self_hosted_production',
  });
  assert.equal(prodMissingDb.requireDatabase, true);
  assert.throws(() => validateSelectedProviders(prodMissingDb), /requires DATABASE_URL/i);

  const prodMemoryStorage = parseServerConfig({
    NODE_ENV: 'production',
    MERIDIAN_RUNTIME_PROFILE: 'self_hosted_production',
    DATABASE_URL: 'postgresql://meridian_app:secret@postgres:5432/meridian_rfp',
    MERIDIAN_STORAGE_PROVIDER: 'memory',
  });
  assert.throws(() => validateSelectedProviders(prodMemoryStorage), /ephemeral in-memory storage/i);

  // 4. Simulate live AI Studio preview (NODE_ENV=development, no DATABASE_URL, no OLLAMA_BASE_URL) and verify:
  //    - /api/health/live -> 200 OK
  //    - /api/health/ready -> 503 with database='unavailable'
  //    - /api/runtime/status -> 200 with 0 mandatory AI Studio secrets, ollamaProbeSkipped=true, silentInMemoryFallbackEnabled=false
  //    - /api/ai/status -> 200 with skippedInPreview=true and ZERO outbound fetch attempts to Ollama port 11434
  //    - POST /api/auth/login -> 503 SERVICE_UNAVAILABLE (NO silent in-memory fallback!)
  //    - GET /api/orgs/org_test/rfps -> 401 AUTH_REQUIRED (auth is NEVER silently disabled!)
  const prevNodeEnv = process.env.NODE_ENV;
  const prevProfile = process.env.MERIDIAN_RUNTIME_PROFILE;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevOllamaUrl = process.env.OLLAMA_BASE_URL;
  process.env.NODE_ENV = 'development';
  delete process.env.MERIDIAN_RUNTIME_PROFILE;
  delete process.env.DATABASE_URL;
  delete process.env.OLLAMA_BASE_URL;
  resetConfigCacheForTesting();

  assert.equal(shouldSkipOllamaProbeInPreview(), true);

  const originalFetch = globalThis.fetch;
  let ollamaProbeAttempts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (targetUrl.includes(':11434')) {
      ollamaProbeAttempts += 1;
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const { server, baseUrl } = await startTestServer();
  try {
    const dbCheck = await checkDatabaseReadiness();
    assert.equal(dbCheck.ok, false);
    assert.equal(dbCheck.mode, 'unavailable');

    const liveRes = await fetch(`${baseUrl}/api/health/live`);
    assert.equal(liveRes.status, 200);

    const readyRes = await fetch(`${baseUrl}/api/health/ready`);
    assert.equal(readyRes.status, 503);
    const readyBody = (await readyRes.json()) as {
      database: string;
      persistenceMode: string;
      unavailableServices: string[];
    };
    assert.equal(readyBody.database, 'unavailable');
    assert.equal(readyBody.persistenceMode, 'unavailable');
    assert.ok(readyBody.unavailableServices.includes('postgresql'));

    const runtimeRes = await fetch(`${baseUrl}/api/runtime/status`);
    assert.equal(runtimeRes.status, 200);
    const runtimeBody = (await runtimeRes.json()) as {
      runtimeProfile: string;
      databaseAvailable: boolean;
      ollamaProbeSkipped: boolean;
      silentInMemoryFallbackEnabled: boolean;
      secretsRequiredInAiStudio: string[];
      envTemplates: { localDocker: string; aiStudioPreview: string; productionSelfHosted: string };
      unavailableServices: string[];
    };
    assert.equal(runtimeBody.runtimeProfile, 'aistudio_preview');
    assert.equal(runtimeBody.databaseAvailable, false);
    assert.equal(runtimeBody.ollamaProbeSkipped, true);
    assert.equal(runtimeBody.silentInMemoryFallbackEnabled, false);
    assert.deepEqual(runtimeBody.secretsRequiredInAiStudio, []);
    assert.equal(runtimeBody.envTemplates.localDocker, 'deploy/docker.env.example');
    assert.equal(runtimeBody.envTemplates.aiStudioPreview, '.env.example');
    assert.equal(runtimeBody.envTemplates.productionSelfHosted, 'deploy/production.env.example');
    assert.ok(runtimeBody.unavailableServices.includes('postgresql'));

    const aiStatusRes = await fetch(`${baseUrl}/api/ai/status`);
    assert.equal(aiStatusRes.status, 200);
    const aiStatusBody = (await aiStatusRes.json()) as {
      status: string;
      reachable: boolean;
      skippedInPreview: boolean;
    };
    assert.equal(aiStatusBody.status, 'offline');
    assert.equal(aiStatusBody.reachable, false);
    assert.equal(aiStatusBody.skippedInPreview, true);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 503);
    const healthBody = (await healthRes.json()) as { aiProbeSkipped: boolean };
    assert.equal(healthBody.aiProbeSkipped, true);

    assert.equal(
      ollamaProbeAttempts,
      0,
      'AI Studio preview must make ZERO outbound HTTP attempts to a nonexistent Ollama daemon on port 11434',
    );

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test.local', password: 'SomePassword123!' }),
    });
    assert.equal(loginRes.status, 503, 'Login must fail closed with HTTP 503 when PostgreSQL is unavailable');
    const loginBody = (await loginRes.json()) as { code: string };
    assert.equal(loginBody.code, 'SERVICE_UNAVAILABLE');

    const protectedRes = await fetch(`${baseUrl}/api/orgs/org_test/rfps`);
    assert.equal(protectedRes.status, 401, 'Protected org routes must never disable authentication');
  } finally {
    globalThis.fetch = originalFetch;
    server.close();
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevProfile === undefined) delete process.env.MERIDIAN_RUNTIME_PROFILE;
    else process.env.MERIDIAN_RUNTIME_PROFILE = prevProfile;
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevOllamaUrl === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = prevOllamaUrl;
    resetConfigCacheForTesting();
  }
});

