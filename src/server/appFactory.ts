import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import { z } from 'zod';
import {
  applyApprovalDecision,
  applyDraftEditWithInvalidation,
  buildBuyerClarificationsFromRequirements,
  buildGroundedDraftFromSearch,
  computeEvidenceSnapshotHash,
  detectStaleDraftSources,
  verifyDraftClaimsDeterministically,
} from '../lib/workflowEngine.ts';
import type {
  BuyerClarificationItem,
  DraftCitation,
  KbChunk,
  KbDocType,
  KbDocument,
  KbVersion,
  PhiPolicyMode,
  RequirementCategory,
  ResponseDraft,
  RfpDocument,
  RfpRequirement,
  UserRole,
} from '../types/domain.ts';
import {
  clearSessionCookie,
  parseCookies,
  requireAuth,
  SESSION_COOKIE_NAME,
  setSessionCookie,
  type AuthenticatedRequest,
} from './authMiddleware.ts';
import {
  getPublicClientConfig,
  getServerConfig,
  isInMemoryTestStoreAllowed,
  shouldSkipOllamaProbeInPreview,
} from './config.ts';
import {
  checkDatabaseReadiness,
  DatabaseUnavailableError,
  getPoolStats,
  isPostgresConfigured,
} from './db/pool.ts';
import { DocumentParseError } from './documentParser.ts';
import {
  ExportGateBlockedError,
  generateComplianceMatrixXlsx,
  generateProposalMarkdownPackage,
} from './exportGenerator.ts';
import {
  embedTextsWithMetadata,
  generateGroundedDraftWithModel,
  verifyClaimsWithModel,
} from './geminiService.ts';
import { executeKbIngestion, executeRfpIngestion } from './ingestionProcessor.ts';
import { localAuthService } from './localAuthService.ts';
import { generateCorrelationId, logStructured, metrics } from './observability.ts';
import { serverAuditLedger } from './providers/auditChain.ts';
import { buildStableIdempotencyKey, durableJobQueue } from './providers/jobQueue.ts';
import { getModelProvider } from './providers/modelProvider.ts';
import { sharepointSyncAdapter } from './providers/sharepointSync.ts';
import { ProviderError } from './providers/types.ts';
import { requireOrgRole, tenantRbacService } from './rbacService.ts';
import { enterpriseRepo } from './repositories/enterpriseRepo.ts';
import { PhiPolicyBlockedError, PhiScanIncompleteError } from './securityScanner.ts';

function ensureUploadTempDir(): string {
  const dir = path.resolve(getServerConfig().localStorage.baseDir, '.tmp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function ensureUploadStagingDir(): string {
  const dir = path.resolve(getServerConfig().localStorage.baseDir, '.staging');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      try {
        cb(null, ensureUploadTempDir());
      } catch (err) {
        cb(err as Error, '');
      }
    },
    filename: (_req, _file, cb) => {
      cb(null, `up_${Date.now().toString(36)}_${crypto.randomBytes(8).toString('hex')}.bin`);
    },
  }),
  limits: {
    fileSize: 15 * 1024 * 1024, // 15 MB
    files: 1,
  },
});

async function readAndCleanupUploadedFile(file?: Express.Multer.File): Promise<Buffer | null> {
  if (!file) return null;
  if (file.path) {
    try {
      return await fsp.readFile(file.path);
    } finally {
      await fsp.unlink(file.path).catch(() => undefined);
    }
  }
  return file.buffer ?? null;
}

async function stageUploadedBytes(buffer: Buffer, file?: Express.Multer.File): Promise<string> {
  const stagingDir = ensureUploadStagingDir();
  const stagedPath = path.join(
    stagingDir,
    `stg_${Date.now().toString(36)}_${crypto.randomBytes(8).toString('hex')}.bin`,
  );
  if (file?.path) {
    try {
      await fsp.rename(file.path, stagedPath);
      return stagedPath;
    } catch {
      await fsp.writeFile(stagedPath, buffer, { mode: 0o600 });
      await fsp.unlink(file.path).catch(() => undefined);
      return stagedPath;
    }
  }
  await fsp.writeFile(stagedPath, buffer, { mode: 0o600 });
  return stagedPath;
}

const LocalLoginSchema = z
  .object({
    email: z.string().trim().email().max(254),
    password: z.string().min(1).max(128),
  })
  .strict();

const LocalRegisterInviteSchema = z
  .object({
    oneTimeToken: z.string().trim().min(12).max(200),
    displayName: z.string().trim().min(1).max(120),
    password: z.string().min(12).max(128),
  })
  .strict();

const LocalBootstrapSchema = z
  .object({
    orgName: z.string().trim().min(2).max(120),
    orgId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{3,128}$/)
      .optional(),
    email: z.string().trim().email().max(254),
    displayName: z.string().trim().min(1).max(120),
    password: z.string().min(12).max(128),
  })
  .strict();

const SafeIdSchema = z
  .string()
  .min(2)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/, 'Identifier must contain only letters, digits, hyphens, or underscores.');

const RoleSchema = z.enum([
  'admin',
  'org_admin',
  'proposal_manager',
  'sme_reviewer',
  'sme_contributor',
  'reviewer',
  'auditor',
  'viewer',
]);

const RequirementCategorySchema = z.enum([
  'business',
  'technical',
  'operational',
  'security',
  'compliance',
  'pricing',
  'legal',
]);

const KbDocTypeSchema = z.enum([
  'policy',
  'sop',
  'certification',
  'past_proposal',
  'approved_answer',
  'service_spec',
  'technical_doc',
]);

const OrgPolicyPatchSchema = z
  .object({
    preferredModel: z.string().trim().min(1).max(64).optional(),
    hipaaStrictMode: z.boolean().optional(),
    phiPolicy: z.enum(['block', 'redact', 'route_to_compliance']).optional(),
    retentionDays: z.number().int().min(30).max(3650).optional(),
    dualSignOffCategories: z.array(RequirementCategorySchema).max(7).optional(),
  })
  .strict();

const CreateInviteSchema = z
  .object({
    email: z.string().trim().email().max(254),
    role: RoleSchema,
    department: z.string().trim().min(1).max(80),
    ttlHours: z.number().int().min(1).max(720).optional(),
  })
  .strict();

const AcceptInviteSchema = z
  .object({
    oneTimeToken: z.string().trim().min(12).max(200),
  })
  .strict();

const UpdateMemberRoleSchema = z
  .object({
    role: RoleSchema,
    department: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

const ManualRequirementCreateSchema = z
  .object({
    requirementCode: z.string().trim().min(1).max(40),
    title: z.string().trim().min(1).max(240),
    requirementText: z.string().trim().min(1).max(4000),
    category: RequirementCategorySchema,
    isMandatory: z.boolean(),
    responseFormat: z.string().trim().max(200).default('Narrative Response'),
    deadlineNote: z.string().trim().max(200).default(''),
    sourceCitation: z.string().trim().max(200).default('Manual Entry'),
    assignedDepartment: z.string().trim().min(1).max(80).default('Proposal Management'),
  })
  .strict();

const RequirementPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(240).optional(),
    requirementText: z.string().trim().min(1).max(4000).optional(),
    category: RequirementCategorySchema.optional(),
    isMandatory: z.boolean().optional(),
    responseFormat: z.string().trim().max(200).optional(),
    deadlineNote: z.string().trim().max(200).optional(),
    conflictNotes: z.string().trim().max(1000).optional(),
    qualityFlags: z.array(z.enum(['duplicate', 'overlapping', 'conflicting', 'ambiguous'])).max(4).optional(),
    verificationStatus: z.enum(['extracted', 'verified', 'needs_clarification', 'excluded']).optional(),
    assignedDepartment: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

const KbStatusPatchSchema = z
  .object({
    status: z.enum(['active', 'outdated', 'archived', 'superseded', 'retired']),
  })
  .strict();

const ServerSearchSchema = z
  .object({
    query: z.string().trim().min(1).max(2000),
    department: z.string().trim().max(80).optional(),
    docType: z.union([KbDocTypeSchema, z.literal('all')]).optional(),
    includeOutdated: z.boolean().optional(),
    topK: z.number().int().min(1).max(30).optional(),
    page: z.number().int().min(1).max(100).optional(),
    pageSize: z.number().int().min(1).max(50).optional(),
  })
  .strict();

const AuthoritativeDraftGenerateSchema = z
  .object({
    requirementId: SafeIdSchema,
    tone: z.enum(['formal_clinical', 'executive_concise', 'technical_detailed']).default('formal_clinical'),
    length: z.enum(['short', 'standard', 'comprehensive']).default('standard'),
  })
  .strict();

const DraftEditPatchSchema = z
  .object({
    content: z.string().min(1).max(12000),
    changeNote: z.string().trim().min(1).max(400),
    expectedLockVersion: z.number().int().min(1).optional(),
  })
  .strict();

const DraftCommentCreateSchema = z
  .object({
    body: z.string().trim().min(1).max(2000),
  })
  .strict();

const DraftDecisionSchema = z
  .object({
    decision: z.enum(['submit_for_review', 'approved', 'changes_requested', 'rejected']),
    comment: z.string().trim().max(1500).default(''),
    expectedLockVersion: z.number().int().min(1).optional(),
  })
  .strict();

const CitationSchema = z
  .object({
    kbDocId: SafeIdSchema,
    kbDocTitle: z.string().min(1).max(240),
    versionNumber: z.number().int().min(1).max(1000),
    pageNumber: z.number().int().min(1).max(5000),
    sectionHeading: z.string().max(240),
    chunkId: SafeIdSchema,
    excerpt: z.string().max(4000),
  })
  .strict();

const VerifyClaimsSchema = z
  .object({
    content: z.string().min(1).max(12000),
    citations: z.array(CitationSchema).max(20),
    useModelAudit: z.boolean().optional(),
  })
  .strict();

const ClarificationCreateSchema = z
  .object({
    requirementId: SafeIdSchema,
    requirementCode: z.string().trim().min(1).max(40),
    question: z.string().trim().min(5).max(1500),
    rationale: z.string().trim().max(1000).default(''),
    sourceCitation: z.string().trim().max(200).default(''),
  })
  .strict();

const ClarificationPatchSchema = z
  .object({
    status: z.enum(['open', 'submitted', 'answered']).optional(),
    buyerAnswer: z.string().trim().max(4000).optional(),
    question: z.string().trim().min(5).max(1500).optional(),
  })
  .strict();

const ExportPackageSchema = z
  .object({
    orgName: z.string().trim().min(1).max(120),
    rfpId: SafeIdSchema,
    format: z.enum(['xlsx', 'markdown']).default('xlsx'),
    includeUnapprovedOptional: z.boolean().optional(),
  })
  .strict();

const SharePointSyncSchema = z
  .object({
    siteId: z.string().trim().min(1).max(200),
    driveId: z.string().trim().min(1).max(200),
    deltaToken: z.string().max(500).optional(),
    dryRun: z.boolean().optional(),
  })
  .strict();

function makeSafeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
}

function handleApiError(req: AuthenticatedRequest, res: express.Response, err: unknown): void {
  const requestId = req.requestId;

  if (err instanceof DatabaseUnavailableError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      runtimeProfile: err.runtimeProfile,
      unavailableServices: err.unavailableServices,
      localSetupCommand: err.localSetupCommand,
      requestId,
    });
    return;
  }
  if (err instanceof DocumentParseError) {
    metrics.inc('parserFailuresTotal');
    res.status(err.statusCode).json({ error: err.message, code: err.code, requestId });
    return;
  }
  if (err instanceof PhiScanIncompleteError) {
    metrics.inc('phiBlockedTotal');
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      scannedChars: err.scannedChars,
      requestId,
    });
    return;
  }
  if (err instanceof PhiPolicyBlockedError) {
    metrics.inc('phiBlockedTotal');
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      findingCount: err.findingCount,
      requestId,
    });
    return;
  }
  if (err instanceof ExportGateBlockedError) {
    metrics.inc('exportBlockedTotal');
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      gateReport: err.gateReport,
      requestId,
    });
    return;
  }
  if (err instanceof ProviderError) {
    if (err.code === 'PROVIDER_QUOTA_EXCEEDED') {
      metrics.inc('aiQuotaErrorsTotal');
    } else {
      metrics.inc('aiFailuresTotal');
    }
    res.status(err.httpStatus).json({
      error: err.publicMessage,
      code: err.code,
      retryable: err.retryable,
      requestId,
    });
    return;
  }
  if (err instanceof multer.MulterError) {
    res.status(400).json({ error: `File upload error: ${err.message}`, code: err.code, requestId });
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({
      error: 'Validation failed on request payload.',
      code: 'VALIDATION_ERROR',
      issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      requestId,
    });
    return;
  }

  const errObj = err as Error & { code?: string; currentLockVersion?: number };
  if (errObj?.code === 'DRAFT_CONCURRENCY_CONFLICT') {
    res.status(409).json({
      error: 'Another reviewer updated this draft since it was loaded. Refresh before saving.',
      code: 'DRAFT_CONCURRENCY_CONFLICT',
      currentLockVersion: errObj.currentLockVersion,
      requestId,
    });
    return;
  }
  if (errObj?.code === 'WEAK_PASSWORD') {
    res.status(400).json({ error: errObj.message, code: 'WEAK_PASSWORD', requestId });
    return;
  }
  if (errObj?.code === 'CANNOT_REMOVE_LAST_ADMIN' || errObj?.message === 'CANNOT_REMOVE_LAST_ADMIN') {
    res.status(409).json({
      error: 'Cannot demote or remove the last active organization administrator.',
      code: 'CANNOT_REMOVE_LAST_ADMIN',
      requestId,
    });
    return;
  }

  const msg = err instanceof Error ? err.message : 'Unexpected server error';
  if (
    msg === 'INVITE_INVALID' ||
    msg === 'INVITE_NOT_PENDING' ||
    msg === 'INVITE_EXPIRED' ||
    msg === 'INVITE_EMAIL_MISMATCH' ||
    msg === 'INVITE_NOT_FOUND'
  ) {
    const status = msg === 'INVITE_NOT_FOUND' ? 404 : 400;
    res.status(status).json({ error: `Invitation error: ${msg}`, code: msg, requestId });
    return;
  }
  if (msg === 'USER_ALREADY_EXISTS') {
    res.status(409).json({
      error: 'An account with this email address already exists.',
      code: 'USER_ALREADY_EXISTS',
      requestId,
    });
    return;
  }
  if (msg === 'INVALID_EMAIL') {
    res.status(400).json({ error: 'Provide a valid email address.', code: 'INVALID_EMAIL', requestId });
    return;
  }

  metrics.inc('httpErrorsTotal');
  logStructured('error', {
    requestId,
    orgId: req.orgMember?.orgId,
    actorUid: req.authUser?.uid,
    route: req.path,
    method: req.method,
    operation: 'api.unhandled_error',
    errorCode: 'INTERNAL_SERVER_ERROR',
    detail: msg,
  });

  if (
    msg.includes('API_KEY_INVALID') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('not configured')
  ) {
    res.status(503).json({
      error: 'Configured provider is unavailable or credentials are missing on the server.',
      code: 'AI_PROVIDER_UNAVAILABLE',
      retryable: false,
      requestId,
    });
    return;
  }
  if (
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('429') ||
    msg.toLowerCase().includes('quota') ||
    msg.toLowerCase().includes('rate limit')
  ) {
    metrics.inc('aiQuotaErrorsTotal');
    res.status(429).json({
      error:
        'AI provider capacity is temporarily saturated. Document parsing, Knowledge Base keyword search, review workflows, and exports remain available; retry AI operations shortly.',
      code: 'AI_QUOTA_EXHAUSTED',
      retryable: true,
      requestId,
    });
    return;
  }

  res.status(500).json({
    error: 'An unexpected server error occurred. Provide the correlation ID when investigating.',
    code: 'INTERNAL_SERVER_ERROR',
    requestId,
  });
}

async function resolveAuthorizedOrgMember(req: AuthenticatedRequest, requestedOrgId: string) {
  const user = req.authUser;
  if (!user) return null;
  const durableMember = await tenantRbacService.getMemberDurable(requestedOrgId, user.uid);
  if (durableMember) return durableMember;
  if (!isPostgresConfigured() && user.provider === 'test') {
    return tenantRbacService.ensureDefaultPersonalOrg(requestedOrgId, user.uid, user.email, user.name);
  }
  return null;
}

export function createMeridianApp(options?: { disableRateLimit?: boolean }): express.Express {
  const app = express();
  const cfg = getServerConfig();
  app.set('trust proxy', cfg.http.trustProxy);

  // Correlation ID, explicit CORS allowlist, security headers, and redacted request logging
  app.use((req: AuthenticatedRequest, res, next) => {
    const startMs = Date.now();
    const incomingId = req.headers['x-request-id'];
    const requestId =
      typeof incomingId === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(incomingId)
        ? incomingId
        : generateCorrelationId();
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    // Self-hosted security headers + strict same-origin CSP (no third-party cloud auth scripts)
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (cfg.nodeEnv === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      res.setHeader(
        'Content-Security-Policy',
        [
          "default-src 'self'",
          "script-src 'self'",
          "style-src 'self' 'unsafe-inline'",
          "font-src 'self' data:",
          "img-src 'self' data:",
          "connect-src 'self'",
          "frame-ancestors 'self'",
          "base-uri 'self'",
          "form-action 'self'",
        ].join('; '),
      );
    }

    // Explicit CORS allowlist (never wildcard with credentials)
    const origin = req.headers.origin;
    if (origin) {
      const currentCfg = getServerConfig();
      const isAllowedOrigin = currentCfg.allowedOrigins.includes(origin);
      if (isAllowedOrigin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Authorization, Content-Type, X-Request-Id, X-Meridian-Org-Id, X-CSRF-Token',
        );
      } else if (req.method === 'OPTIONS') {
        res.status(403).json({ error: 'Origin not allowed by CORS policy.', code: 'CORS_ORIGIN_DENIED', requestId });
        return;
      }
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    metrics.inc('httpRequestsTotal');
    res.on('finish', () => {
      const durationMs = Date.now() - startMs;
      metrics.observeDuration(`${req.method} ${req.path}`, durationMs);
      if (req.path.startsWith('/api')) {
        logStructured(res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info', {
          requestId,
          orgId: req.orgMember?.orgId,
          actorUid: req.authUser?.uid,
          method: req.method,
          route: req.path,
          statusCode: res.statusCode,
          durationMs,
          operation: 'http.request',
        });
      }
    });

    next();
  });

  if (!options?.disableRateLimit) {
    const apiLimiter = rateLimit({
      windowMs: 60 * 1000,
      max: 600,
      standardHeaders: true,
      legacyHeaders: false,
      skip: (req) => req.path === '/health/live' || req.path === '/health/ready',
      message: { error: 'Rate limit exceeded. Please wait a moment before sending more requests.' },
    });
    app.use('/api', apiLimiter);
  }

  const authLimiter = options?.disableRateLimit
    ? (_req: express.Request, _res: express.Response, next: express.NextFunction) => next()
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 25,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many authentication attempts. Please wait and retry.' },
      });

  const aiLimiter = options?.disableRateLimit
    ? (_req: express.Request, _res: express.Response, next: express.NextFunction) => next()
    : rateLimit({
        windowMs: 60 * 1000,
        max: 30,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'AI processing rate limit reached. Please retry in 60 seconds.' },
      });

  app.use(express.json({ limit: '4mb' }));

  // ==================== PUBLIC HEALTH, READINESS, AI STATUS & CLIENT CONFIG ====================

  app.get('/api/health/live', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  app.get('/api/health/ready', async (_req, res) => {
    const dbStatus = await checkDatabaseReadiness();
    const publicCfg = getPublicClientConfig();
    const ready = dbStatus.ok;
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'unavailable',
      runtimeProfile: publicCfg.runtimeProfile,
      database: dbStatus.ok ? 'ok' : 'unavailable',
      persistenceMode: dbStatus.mode,
      reason: dbStatus.reason,
      unavailableServices: ready
        ? []
        : ['postgresql', 'local_auth', 'background_worker', 'persistent_storage'],
      authProvider: publicCfg.authProvider,
      aiProvider: publicCfg.aiProvider,
      parserProvider: publicCfg.parserProvider,
      storageProvider: publicCfg.storageProvider,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/runtime/status', async (_req, res) => {
    const currentCfg = getServerConfig();
    const dbStatus = await checkDatabaseReadiness();
    const skipOllamaProbe = shouldSkipOllamaProbeInPreview(currentCfg);
    const aiHealth = skipOllamaProbe
      ? null
      : await getModelProvider()
          .checkHealth?.()
          .catch(() => null);

    const isPreview = currentCfg.runtimeProfile === 'aistudio_preview';
    const pgAvailable = dbStatus.ok && dbStatus.mode === 'postgres';
    const ollamaAvailable = Boolean(aiHealth && aiHealth.status === 'available');
    const ollamaModelMissing = Boolean(aiHealth && aiHealth.status === 'model_missing');

    const storageStatus =
      currentCfg.storageProvider === 'memory'
        ? 'ephemeral'
        : isPreview && !pgAvailable
          ? 'ephemeral'
          : 'available';

    const services = [
      {
        id: 'postgresql',
        name: 'PostgreSQL 16 + pgvector(768)',
        status: pgAvailable ? 'available' : 'unavailable',
        requiredFor: 'Tenant-isolated data persistence, Row-Level Security, vector search, and audit chain',
        detail: pgAvailable
          ? `Connected (${dbStatus.latencyMs ?? 0}ms latency)`
          : dbStatus.reason ||
            'PostgreSQL is not configured in this environment. No silent in-memory fallback is active.',
      },
      {
        id: 'local_auth',
        name: 'Local Scrypt Authentication & Sessions',
        status: pgAvailable ? 'available' : 'unavailable',
        requiredFor: 'User sign-in, HttpOnly DB sessions, CSRF verification, and one-time org invites',
        detail: pgAvailable
          ? 'Active via PostgreSQL users & auth_sessions tables'
          : 'Unavailable without PostgreSQL. Authentication is NOT bypassed or mocked in memory.',
      },
      {
        id: 'ollama',
        name: `Local Ollama AI (${currentCfg.ollama.chatModel})`,
        status: ollamaAvailable ? 'available' : ollamaModelMissing ? 'model_missing' : 'unavailable',
        requiredFor: 'Local RFP extraction, embeddings (nomic-embed-text), and grounded proposal drafting',
        detail: skipOllamaProbe
          ? 'Not running in Google AI Studio preview (outbound probe skipped; no local Ollama daemon configured).'
          : ollamaAvailable
            ? `Connected to ${currentCfg.ollama.baseUrl} with chat & embedding models installed.`
            : ollamaModelMissing
              ? aiHealth?.message ||
                `Ollama is reachable, but required models (${currentCfg.ollama.chatModel}, ${currentCfg.ollama.embedModel}) are not pulled yet.`
              : aiHealth?.message ||
                `Local Ollama daemon is unreachable at ${currentCfg.ollama.baseUrl}.`,
      },
      {
        id: 'document_storage',
        name: 'Persistent Local Document Storage',
        status: storageStatus,
        requiredFor: 'Private on-disk storage for uploaded RFP and Knowledge Base files',
        detail:
          storageStatus === 'available'
            ? `Persistent private directory: ${currentCfg.localStorage.baseDir}`
            : 'Ephemeral cloud sandbox filesystem (not persistent across rebuilds). Docker Compose mounts a persistent named volume at /app/data/documents.',
      },
      {
        id: 'background_worker',
        name: 'PostgreSQL Background Job Worker',
        status: pgAvailable ? 'configured' : 'unavailable',
        requiredFor: 'Durable asynchronous RFP & KB ingestion queue (FOR UPDATE SKIP LOCKED)',
        detail: pgAvailable
          ? 'PostgreSQL job queue ready for `worker.ts` container / process.'
          : 'Unavailable without PostgreSQL. Docker Compose runs the dedicated `meridian-worker` container.',
      },
    ];

    const unavailableServices = services
      .filter((s) => s.status !== 'available' && s.status !== 'configured')
      .map((s) => s.id);

    res.json({
      runtimeProfile: currentCfg.runtimeProfile,
      environmentLabel:
        currentCfg.runtimeProfile === 'aistudio_preview'
          ? 'Google AI Studio Preview (Web UI & API Shell Only)'
          : currentCfg.runtimeProfile === 'self_hosted_production'
            ? 'Production Self-Hosted Deployment'
            : currentCfg.runtimeProfile === 'self_hosted_docker'
              ? 'Local Self-Hosted Docker Deployment'
              : 'Automated Test Runner',
      databaseAvailable: pgAvailable,
      ollamaProbeSkipped: skipOllamaProbe,
      silentInMemoryFallbackEnabled: false,
      secretsRequiredInAiStudio: [],
      localDockerRequiredEnvVars: [
        'POSTGRES_ADMIN_PASSWORD',
        'POSTGRES_APP_PASSWORD',
      ],
      envTemplates: {
        localDocker: 'deploy/docker.env.example',
        aiStudioPreview: '.env.example',
        productionSelfHosted: 'deploy/production.env.example',
      },
      localSetupCommands: [
        'cp deploy/docker.env.example .env',
        'ollama pull qwen2.5:7b-instruct && ollama pull nomic-embed-text',
        'docker compose up -d --build',
        'docker compose exec api npx tsx scripts/bootstrapAdmin.ts --org "My Organization" --email admin@company.local --name "Admin" --password "YourStrongPassword123!"',
      ],
      unavailableServices,
      services,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/ai/status', async (_req, res) => {
    const currentCfg = getServerConfig();
    if (shouldSkipOllamaProbeInPreview(currentCfg)) {
      res.json({
        provider: currentCfg.aiProvider,
        status: 'offline',
        reachable: false,
        skippedInPreview: true,
        baseUrl: currentCfg.ollama.baseUrl,
        chatModel: currentCfg.ollama.chatModel,
        embedModel: currentCfg.ollama.embedModel,
        chatModelInstalled: false,
        embedModelInstalled: false,
        availableModels: [],
        detail:
          'Local Ollama daemon is not connected in Google AI Studio preview (network probe skipped). Run Ollama locally with Docker Compose.',
        message:
          'Local Ollama daemon is not connected in Google AI Studio preview (network probe skipped).',
        installHint: `ollama pull ${currentCfg.ollama.chatModel} && ollama pull ${currentCfg.ollama.embedModel}`,
      });
      return;
    }

    try {
      const provider = getModelProvider();
      if (!provider.checkHealth) {
        res.json({
          provider: provider.name,
          status: 'online',
          reachable: true,
          chatModel: currentCfg.ollama.chatModel,
          embedModel: currentCfg.ollama.embedModel,
          chatModelInstalled: true,
          embedModelInstalled: true,
          detail: `AI provider ${provider.name} active.`,
          message: `AI provider ${provider.name} active.`,
        });
        return;
      }

      const raw = await provider.checkHealth();
      const mappedStatus =
        raw.status === 'available'
          ? 'online'
          : raw.status === 'model_missing'
            ? 'model_missing'
            : 'offline';
      const hasModel = (target: string) =>
        raw.availableModels.some(
          (m) => m === target || m === `${target}:latest` || m.startsWith(`${target}:`),
        );
      const chatInstalled = mappedStatus === 'online' || hasModel(raw.chatModel);
      const embedInstalled = mappedStatus === 'online' || hasModel(raw.embedModel);
      const installHint =
        mappedStatus === 'online'
          ? undefined
          : `ollama pull ${raw.chatModel} && ollama pull ${raw.embedModel}`;

      res.json({
        ...raw,
        status: mappedStatus,
        reachable: mappedStatus !== 'offline',
        chatModelInstalled: chatInstalled,
        embedModelInstalled: embedInstalled,
        detail: raw.message,
        installHint,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to reach AI provider.';
      res.status(503).json({
        provider: currentCfg.aiProvider,
        status: 'offline',
        reachable: false,
        chatModel: currentCfg.ollama.chatModel,
        embedModel: currentCfg.ollama.embedModel,
        chatModelInstalled: false,
        embedModelInstalled: false,
        detail: msg,
        message: msg,
        installHint: `ollama pull ${currentCfg.ollama.chatModel} && ollama pull ${currentCfg.ollama.embedModel}`,
      });
    }
  });

  app.get('/api/health', async (_req, res) => {
    const dbStatus = await checkDatabaseReadiness();
    const currentCfg = getServerConfig();
    const skipOllamaProbe = shouldSkipOllamaProbeInPreview(currentCfg);
    const aiHealth = skipOllamaProbe
      ? null
      : await getModelProvider()
          .checkHealth?.()
          .catch(() => null);
    res.status(dbStatus.ok ? 200 : 503).json({
      status: dbStatus.ok ? 'ok' : 'unavailable',
      runtimeProfile: currentCfg.runtimeProfile,
      aiProviderConfigured: Boolean(aiHealth ? aiHealth.status === 'available' : false),
      aiStatus: aiHealth?.status ?? 'unavailable',
      aiProbeSkipped: skipOllamaProbe,
      authProvider: currentCfg.authProvider,
      aiProvider: currentCfg.aiProvider,
      storageProvider: currentCfg.storageProvider,
      parserProvider: currentCfg.parserProvider,
      persistenceProvider: currentCfg.persistenceProvider,
      reason: dbStatus.reason,
      embeddingDimensions: currentCfg.embeddingDimensions,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/config/public', (_req, res) => {
    res.json(getPublicClientConfig());
  });

  // ==================== SELF-HOSTED LOCAL AUTHENTICATION & SESSIONS ====================

  app.get('/api/auth/bootstrap-status', async (req: AuthenticatedRequest, res) => {
    try {
      const currentCfg = getServerConfig();
      if (!isPostgresConfigured() && !isInMemoryTestStoreAllowed(currentCfg)) {
        res.json({
          initialized: false,
          databaseAvailable: false,
          allowWebBootstrap: false,
          authProvider: currentCfg.authProvider,
          runtimeProfile: currentCfg.runtimeProfile,
          message:
            'PostgreSQL 16 + pgvector is not configured in this preview environment. Local authentication and organization persistence require running Meridian locally with Docker Compose.',
        });
        return;
      }

      const initialized = await localAuthService.hasAnyUsers();
      res.json({
        initialized,
        databaseAvailable: true,
        allowWebBootstrap: currentCfg.localAuth.allowWebBootstrap && !initialized,
        authProvider: currentCfg.authProvider,
        runtimeProfile: currentCfg.runtimeProfile,
      });
    } catch (err) {
      handleApiError(req, res, err);
    }
  });

  app.post('/api/auth/bootstrap', authLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const currentCfg = getServerConfig();
      if (!currentCfg.localAuth.allowWebBootstrap) {
        res.status(403).json({
          error:
            'Web bootstrap is disabled. Run `npm run bootstrap:admin` on the server to create the initial administrator.',
          code: 'WEB_BOOTSTRAP_DISABLED',
          requestId: req.requestId,
        });
        return;
      }
      if (await localAuthService.hasAnyUsers()) {
        res.status(409).json({
          error: 'An administrator account has already been initialized. Sign in instead.',
          code: 'ALREADY_BOOTSTRAPPED',
          requestId: req.requestId,
        });
        return;
      }
      const parsed = LocalBootstrapSchema.parse(req.body);
      const created = await localAuthService.bootstrapInitialAdmin(parsed);
      const session = await localAuthService.createSession({
        userId: created.user.id,
        orgId: created.orgId,
        ipAddress: req.ip,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
      });
      setSessionCookie(res, req, session.sessionToken, session.maxAgeSeconds);
      const memberships = await tenantRbacService.listUserMemberships(created.user.id);
      res.status(201).json({
        user: created.user,
        memberships,
        activeOrgId: created.orgId,
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt,
      });
    } catch (err) {
      handleApiError(req, res, err);
    }
  });

  app.post('/api/auth/login', authLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const parsed = LocalLoginSchema.parse(req.body);
      const result = await localAuthService.loginWithPassword({
        email: parsed.email,
        password: parsed.password,
        ipAddress: req.ip,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
      });
      setSessionCookie(res, req, result.session.sessionToken, result.session.maxAgeSeconds);
      res.json({
        user: result.user,
        memberships: result.memberships,
        activeOrgId: result.activeOrgId,
        csrfToken: result.session.csrfToken,
        expiresAt: result.session.expiresAt,
      });
    } catch (err) {
      handleApiError(req, res, err);
    }
  });

  app.post('/api/auth/register-invite', authLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const parsed = LocalRegisterInviteSchema.parse(req.body);
      const created = await localAuthService.registerViaInvite({
        oneTimeToken: parsed.oneTimeToken,
        displayName: parsed.displayName,
        password: parsed.password,
      });
      const session = await localAuthService.createSession({
        userId: created.user.id,
        orgId: created.membership.orgId,
        ipAddress: req.ip,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
      });
      setSessionCookie(res, req, session.sessionToken, session.maxAgeSeconds);
      const memberships = await tenantRbacService.listUserMemberships(created.user.id);
      res.status(201).json({
        user: created.user,
        membership: created.membership,
        memberships,
        activeOrgId: created.membership.orgId,
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt,
      });
    } catch (err) {
      handleApiError(req, res, err);
    }
  });

  app.post('/api/auth/logout', async (req: AuthenticatedRequest, res) => {
    try {
      const cookies = parseCookies(req);
      const rawCookie = cookies[SESSION_COOKIE_NAME];
      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const bearerMatch = authHeader.match(/^Bearer\s+([^\s]+)$/);
      const token = bearerMatch?.[1] || rawCookie;
      if (token && (isPostgresConfigured() || isInMemoryTestStoreAllowed())) {
        await localAuthService.revokeSessionByToken(token);
      }
      clearSessionCookie(res, req);
      res.json({ loggedOut: true });
    } catch (err) {
      handleApiError(req, res, err);
    }
  });

  app.get('/api/auth/me', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const authUser = req.authUser!;
      const memberships = await tenantRbacService.listUserMemberships(authUser.uid);
      const activeOrgId =
        (authUser.orgId && memberships.some((m) => m.orgId === authUser.orgId)
          ? authUser.orgId
          : memberships[0]?.orgId) ?? null;
      res.json({
        user: {
          id: authUser.uid,
          email: authUser.email,
          displayName: authUser.name,
          provider: authUser.provider,
        },
        memberships,
        activeOrgId,
        csrfToken: authUser.csrfToken ?? null,
        sessionId: authUser.sessionId ?? null,
      });
    } catch (err) {
      handleApiError(req, res, err);
    }
  });

  app.get('/api/auth/sessions', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const sessions = await localAuthService.listUserSessions(req.authUser!.uid);
      res.json({
        sessions,
        currentSessionId: req.authUser!.sessionId ?? null,
      });
    } catch (err) {
      handleApiError(req, res, err);
    }
  });

  app.delete('/api/auth/sessions/:sessionId', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const sessionId = SafeIdSchema.parse(String(req.params.sessionId));
      const revoked = await localAuthService.revokeSessionById(sessionId, req.authUser!.uid);
      if (!revoked) {
        res.status(404).json({ error: 'Session not found.', requestId: req.requestId });
        return;
      }
      if (req.authUser!.sessionId === sessionId) {
        clearSessionCookie(res, req);
      }
      res.json({ revoked: true, sessionId });
    } catch (err) {
      handleApiError(req, res, err);
    }
  });

  // ==================== GOVERNANCE: POLICY, MEMBERS, INVITES, METRICS, JOBS & AUDIT ====================

  app.get(
    '/api/orgs/:orgId/metrics',
    requireAuth,
    requireOrgRole(['admin', 'auditor']),
    (_req: AuthenticatedRequest, res) => {
      res.json({
        metrics: metrics.snapshot(),
        databasePool: getPoolStats(),
      });
    },
  );

  app.get(
    '/api/orgs/:orgId/analytics',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const summary = await enterpriseRepo.computeOrgAnalytics(orgId);
        res.json({ analytics: summary });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.get(
    '/api/orgs/:orgId/policy',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const policy = await tenantRbacService.getPolicyDurable(String(req.params.orgId));
        res.json({ policy });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.patch(
    '/api/orgs/:orgId/policy',
    requireAuth,
    requireOrgRole(['admin']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const parsed = OrgPolicyPatchSchema.parse(req.body);
        const orgId = String(req.params.orgId);
        const updated = await tenantRbacService.updatePolicyDurable(orgId, {
          ...parsed,
          updatedByUid: req.authUser!.uid,
        });
        const audit = await serverAuditLedger.appendDurable({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          action: 'ORG_POLICY_UPDATED',
          resourceType: 'organization',
          resourceId: orgId,
          summary: `Updated org policy (model=${updated.preferredModel}, phiPolicy=${updated.phiPolicy}, retentionDays=${updated.retentionDays}).`,
        });
        res.json({ policy: updated, audit });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.get(
    '/api/orgs/:orgId/members',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const members = await tenantRbacService.listMembersDurable(String(req.params.orgId));
        res.json({ members });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.patch(
    '/api/orgs/:orgId/members/:memberUid',
    requireAuth,
    requireOrgRole(['admin']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const parsed = UpdateMemberRoleSchema.parse(req.body);
        const orgId = String(req.params.orgId);
        const memberUid = SafeIdSchema.parse(String(req.params.memberUid));
        const updated = await tenantRbacService.updateMemberRoleDurable({
          orgId,
          targetUid: memberUid,
          newRole: parsed.role as UserRole,
          department: parsed.department,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
        });
        if (!updated) {
          res.status(404).json({ error: 'Member not found in organization.', requestId: req.requestId });
          return;
        }
        res.json({ member: updated });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.delete(
    '/api/orgs/:orgId/members/:memberUid',
    requireAuth,
    requireOrgRole(['admin']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const memberUid = SafeIdSchema.parse(String(req.params.memberUid));
        if (memberUid === req.authUser!.uid) {
          res.status(400).json({ error: 'Administrators cannot revoke their own membership.', requestId: req.requestId });
          return;
        }
        await tenantRbacService.revokeMemberDurable({
          orgId,
          targetUid: memberUid,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
        });
        res.json({ revoked: true, memberUid });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.get(
    '/api/orgs/:orgId/invites',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const invites = await tenantRbacService.listInvitesDurable(String(req.params.orgId));
        res.json({ invites });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.post(
    '/api/orgs/:orgId/invites',
    requireAuth,
    requireOrgRole(['admin']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const parsed = CreateInviteSchema.parse(req.body);
        const invite = await tenantRbacService.createInviteDurable({
          orgId: String(req.params.orgId),
          email: parsed.email,
          role: parsed.role as UserRole,
          department: parsed.department,
          invitedByUid: req.authUser!.uid,
          invitedByEmail: req.authUser!.email,
          ttlHours: parsed.ttlHours,
        });
        res.status(201).json({ invite });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.post('/api/orgs/:orgId/invites/accept', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const orgId = SafeIdSchema.parse(String(req.params.orgId));
      const parsed = AcceptInviteSchema.parse(req.body);
      const member = await tenantRbacService.acceptInviteDurable({
        orgId,
        oneTimeToken: parsed.oneTimeToken,
        uid: req.authUser!.uid,
        email: req.authUser!.email,
        displayName: req.authUser!.name,
      });
      res.status(200).json({ member });
    } catch (err) {
      handleApiError(req, res, err);
    }
  });

  app.delete(
    '/api/orgs/:orgId/invites/:inviteId',
    requireAuth,
    requireOrgRole(['admin']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const inviteId = SafeIdSchema.parse(String(req.params.inviteId));
        const invite = await tenantRbacService.revokeInviteDurable({
          orgId,
          inviteId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
        });
        res.json({ invite });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.get(
    '/api/orgs/:orgId/audit-logs',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const limit = Number(req.query.limit) || 100;
        const [logs, chainVerification] = await Promise.all([
          serverAuditLedger.listNewestFirstDurable(orgId, limit),
          serverAuditLedger.verifyDurable(orgId),
        ]);
        res.json({ logs, chainVerification });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.get(
    '/api/orgs/:orgId/jobs',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const jobs = await durableJobQueue.listByOrgDurable(String(req.params.orgId));
        res.json({ jobs });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.get(
    '/api/orgs/:orgId/jobs/:jobId',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const job = await durableJobQueue.getDurable(String(req.params.orgId), String(req.params.jobId));
        if (!job) {
          res.status(404).json({ error: 'Job not found in organization.', requestId: req.requestId });
          return;
        }
        res.json({ job });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.post(
    '/api/orgs/:orgId/jobs/:jobId/retry',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const job = await durableJobQueue.retryJobDurable(orgId, String(req.params.jobId));
        if (!job) {
          res.status(404).json({ error: 'Job not found in organization.', requestId: req.requestId });
          return;
        }
        await serverAuditLedger.appendDurable({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          action: 'JOB_RETRIED',
          resourceType: 'job',
          resourceId: job.id,
          summary: `Operator re-queued job ${job.id} (${job.type}).`,
        });
        res.json({ job });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  // ==================== RFP INGESTION (PRE-STORAGE PHI ENFORCEMENT) & REQUIREMENTS ====================

  app.post(
    '/api/rfps/ingest',
    requireAuth,
    aiLimiter,
    upload.single('file'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const overrideTitle =
          typeof req.body?.title === 'string' && req.body.title.trim()
            ? req.body.title.trim().slice(0, 240)
            : undefined;
        const orgId = String(
          req.body?.orgId || req.headers['x-meridian-org-id'] || `org_${req.authUser!.uid.slice(0, 18)}`,
        ).trim();

        if (!/^[a-zA-Z0-9_-]{2,128}$/.test(orgId)) {
          if (req.file?.path) await fsp.unlink(req.file.path).catch(() => undefined);
          res.status(400).json({ error: 'Invalid organization ID.', code: 'INVALID_ORG_ID', requestId: req.requestId });
          return;
        }

        const member = await resolveAuthorizedOrgMember(req, orgId);
        if (!member || member.role === 'viewer' || member.role === 'auditor') {
          if (req.file?.path) await fsp.unlink(req.file.path).catch(() => undefined);
          res.status(403).json({
            error: 'Forbidden: insufficient organization role to ingest RFPs.',
            code: 'INSUFFICIENT_ROLE',
            requestId: req.requestId,
          });
          return;
        }
        req.orgMember = member;

        let buffer: Buffer;
        let fileName: string;
        if (req.file) {
          const uploadedBuf = await readAndCleanupUploadedFile(req.file);
          if (!uploadedBuf) {
            res.status(400).json({ error: 'Uploaded file is empty.', code: 'MISSING_DOCUMENT', requestId: req.requestId });
            return;
          }
          buffer = uploadedBuf;
          fileName = req.file.originalname || 'rfp_document.txt';
        } else if (typeof req.body?.textContent === 'string' && typeof req.body?.fileName === 'string') {
          buffer = Buffer.from(req.body.textContent, 'utf8');
          fileName = req.body.fileName;
        } else {
          res.status(400).json({
            error: 'Upload a PDF, DOCX, XLSX, or TXT RFP document.',
            code: 'MISSING_DOCUMENT',
            requestId: req.requestId,
          });
          return;
        }

        const result = await executeRfpIngestion({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          fileName,
          contentType: req.file?.mimetype || 'application/octet-stream',
          buffer,
          overrideTitle,
          requestedPhiPolicy: req.body?.phiPolicy as PhiPolicyMode | undefined,
          requestedModel:
            typeof req.body?.preferredModel === 'string' ? req.body.preferredModel : undefined,
        });

        res.json({
          job: result.job,
          storageObjectKey: result.storageObjectKey,
          auditEntry: result.auditEntry,
          rfp: result.rfp,
          requirements: result.requirements,
          parsed: result.parsed,
          extraction: result.extraction,
        });
      } catch (err) {
        if (req.file?.path) await fsp.unlink(req.file.path).catch(() => undefined);
        handleApiError(req, res, err);
      }
    },
  );

  // Asynchronous worker-backed RFP ingestion endpoint (202 Accepted)
  app.post(
    '/api/orgs/:orgId/rfps/ingest-async',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer']),
    aiLimiter,
    upload.single('file'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        let buffer: Buffer;
        let fileName: string;
        if (req.file) {
          buffer = req.file.path ? await fsp.readFile(req.file.path) : req.file.buffer;
          fileName = req.file.originalname || 'rfp_document.txt';
        } else if (typeof req.body?.textContent === 'string' && typeof req.body?.fileName === 'string') {
          buffer = Buffer.from(req.body.textContent, 'utf8');
          fileName = req.body.fileName;
        } else {
          res.status(400).json({
            error: 'Upload a PDF, DOCX, XLSX, or TXT RFP document.',
            code: 'MISSING_DOCUMENT',
            requestId: req.requestId,
          });
          return;
        }

        const contentHash = crypto.createHash('sha256').update(buffer).digest('hex');
        const policy = await tenantRbacService.getPolicyDurable(orgId);
        const requestedPhiPolicy = req.body?.phiPolicy as PhiPolicyMode | undefined;
        const effectivePhiPolicy: PhiPolicyMode =
          requestedPhiPolicy && ['block', 'redact', 'route_to_compliance'].includes(requestedPhiPolicy)
            ? requestedPhiPolicy
            : policy.phiPolicy;

        const stagedFilePath = await stageUploadedBytes(buffer, req.file);
        const idempotencyKey = buildStableIdempotencyKey({
          orgId,
          resourceHash: contentHash,
          operation: 'rfp_ingest',
          version: `${effectivePhiPolicy}_async`,
        });

        const { job, deduplicated } = await durableJobQueue.enqueueDurable({
          orgId,
          type: 'rfp_ingest',
          idempotencyKey,
          stageMessage: 'Queued for background worker ingestion',
          payloadJson: {
            stagedFilePath,
            fileName,
            contentType: req.file?.mimetype || 'application/octet-stream',
            title: typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 240) : undefined,
            phiPolicy: effectivePhiPolicy,
            preferredModel:
              typeof req.body?.preferredModel === 'string'
                ? req.body.preferredModel.trim().slice(0, 64)
                : policy.preferredModel,
            actorUid: req.authUser!.uid,
            actorEmail: req.authUser!.email,
          },
        });

        if (deduplicated) {
          await fsp.unlink(stagedFilePath).catch(() => undefined);
        }
        metrics.inc('jobsEnqueuedTotal');
        res.status(202).json({ job, deduplicated });
      } catch (err) {
        if (req.file?.path) await fsp.unlink(req.file.path).catch(() => undefined);
        handleApiError(req, res, err);
      }
    },
  );

  app.get(
    '/api/orgs/:orgId/rfps',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const page = Number(req.query.page) || 1;
        const pageSize = Number(req.query.pageSize) || 50;
        res.json(await enterpriseRepo.listRfps(orgId, page, pageSize));
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.get(
    '/api/orgs/:orgId/rfps/:rfpId',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const rfpId = SafeIdSchema.parse(String(req.params.rfpId));
        const rfp = await enterpriseRepo.getRfp(orgId, rfpId);
        if (!rfp) {
          res.status(404).json({ error: 'RFP not found in organization.', requestId: req.requestId });
          return;
        }
        const sections = await enterpriseRepo.getRfpSections(orgId, rfpId);
        const requirements = await enterpriseRepo.listRequirements(orgId, { rfpId, page: 1, pageSize: 200 });
        res.json({ rfp, sections, requirements });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.get(
    '/api/orgs/:orgId/rfps/:rfpId/requirements',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const rfpId = SafeIdSchema.parse(String(req.params.rfpId));
        const result = await enterpriseRepo.listRequirements(orgId, {
          rfpId,
          category: (req.query.category as RequirementCategory | 'all') || 'all',
          verificationStatus:
            (req.query.verificationStatus as RfpRequirement['verificationStatus'] | 'all') || 'all',
          flaggedOnly: req.query.flaggedOnly === 'true',
          search: typeof req.query.search === 'string' ? req.query.search : undefined,
          page: Number(req.query.page) || 1,
          pageSize: Number(req.query.pageSize) || 50,
        });
        res.json(result);
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.post(
    '/api/orgs/:orgId/rfps/:rfpId/requirements',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const rfpId = SafeIdSchema.parse(String(req.params.rfpId));
        const rfp = await enterpriseRepo.getRfp(orgId, rfpId);
        if (!rfp) {
          res.status(404).json({ error: 'RFP not found in organization.', requestId: req.requestId });
          return;
        }
        const parsed = ManualRequirementCreateSchema.parse(req.body);
        const now = new Date().toISOString();
        const created = await enterpriseRepo.addManualRequirement(orgId, {
          id: makeSafeId('req'),
          orgId,
          rfpId,
          ownerId: req.authUser!.uid,
          ...parsed,
          sourceExcerpt: parsed.requirementText.slice(0, 300),
          coordinateConfidence: 'exact',
          qualityFlags: [],
          conflictNotes: '',
          relatedRequirementIds: [],
          verificationStatus: 'verified',
          origin: 'human_edited',
          lastEditedByUid: req.authUser!.uid,
          lastEditedAt: now,
          createdAt: now,
          updatedAt: now,
        });

        await serverAuditLedger.appendDurable({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          action: 'REQUIREMENT_ADDED',
          resourceType: 'requirement',
          resourceId: created.id,
          summary: `Added manual requirement ${created.requirementCode} to RFP ${rfpId}.`,
        });
        res.status(201).json({ requirement: created });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.patch(
    '/api/orgs/:orgId/rfps/:rfpId/requirements/:reqId',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const rfpId = SafeIdSchema.parse(String(req.params.rfpId));
        const reqId = SafeIdSchema.parse(String(req.params.reqId));
        const existing = await enterpriseRepo.getRequirement(orgId, reqId);
        if (!existing || existing.rfpId !== rfpId) {
          res.status(404).json({ error: 'Requirement not found in organization.', requestId: req.requestId });
          return;
        }
        const updates = RequirementPatchSchema.parse(req.body);
        const updated = await enterpriseRepo.updateRequirement(orgId, reqId, updates, req.authUser!.uid);
        await serverAuditLedger.appendDurable({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          action: 'REQUIREMENT_UPDATED',
          resourceType: 'requirement',
          resourceId: reqId,
          summary: `Updated ${updated!.requirementCode} (status=${updated!.verificationStatus}, mandatory=${updated!.isMandatory}).`,
        });
        res.json({ requirement: updated });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  // ==================== KNOWLEDGE BASE LIFECYCLE, SERVER HYBRID SEARCH & SHAREPOINT ====================

  app.post(
    '/api/kb/process',
    requireAuth,
    aiLimiter,
    upload.single('file'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(
          req.body?.orgId || req.headers['x-meridian-org-id'] || `org_${req.authUser!.uid.slice(0, 18)}`,
        ).trim();

        const member = await resolveAuthorizedOrgMember(req, orgId);
        if (!member || member.role === 'viewer' || member.role === 'auditor') {
          if (req.file?.path) await fsp.unlink(req.file.path).catch(() => undefined);
          res.status(403).json({
            error: 'Forbidden: insufficient organization role to index Knowledge Base documents.',
            code: 'INSUFFICIENT_ROLE',
            requestId: req.requestId,
          });
          return;
        }
        req.orgMember = member;

        let buffer: Buffer;
        let fileName: string;
        if (req.file) {
          const uploadedBuf = await readAndCleanupUploadedFile(req.file);
          if (!uploadedBuf) {
            res.status(400).json({ error: 'Uploaded file is empty.', requestId: req.requestId });
            return;
          }
          buffer = uploadedBuf;
          fileName = req.file.originalname || 'kb_document.txt';
        } else if (typeof req.body?.textContent === 'string' && typeof req.body?.fileName === 'string') {
          buffer = Buffer.from(req.body.textContent, 'utf8');
          fileName = req.body.fileName;
        } else {
          res.status(400).json({ error: 'Upload a PDF, DOCX, XLSX, or TXT knowledge document.', requestId: req.requestId });
          return;
        }

        let existingHashes: string[] = [];
        if (typeof req.body?.existingHashes === 'string' && req.body.existingHashes.trim()) {
          try {
            const parsedHashes = JSON.parse(req.body.existingHashes);
            if (Array.isArray(parsedHashes)) {
              existingHashes = parsedHashes.map((h) => String(h)).slice(0, 2000);
            }
          } catch {
            existingHashes = [];
          }
        } else if (Array.isArray(req.body?.existingHashes)) {
          existingHashes = req.body.existingHashes.map((h: unknown) => String(h)).slice(0, 2000);
        }

        const existingDocId =
          typeof req.body?.existingDocId === 'string' && /^[a-zA-Z0-9_-]{2,128}$/.test(req.body.existingDocId)
            ? req.body.existingDocId
            : undefined;
        const tags = Array.isArray(req.body?.tags)
          ? req.body.tags.map((t: unknown) => String(t).trim()).filter(Boolean).slice(0, 12)
          : typeof req.body?.tags === 'string' && req.body.tags.trim()
            ? req.body.tags.split(',').map((t: string) => t.trim()).filter(Boolean).slice(0, 12)
            : undefined;

        const result = await executeKbIngestion({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          fileName,
          contentType: req.file?.mimetype || 'text/plain',
          buffer,
          existingDocId,
          existingHashes,
          title: typeof req.body?.title === 'string' ? req.body.title : undefined,
          docType: KbDocTypeSchema.safeParse(req.body?.docType).success
            ? (req.body.docType as KbDocType)
            : undefined,
          department: typeof req.body?.department === 'string' ? req.body.department : undefined,
          effectiveDate: typeof req.body?.effectiveDate === 'string' ? req.body.effectiveDate : undefined,
          expiryDate: typeof req.body?.expiryDate === 'string' ? req.body.expiryDate : undefined,
          tags,
          changeSummary: typeof req.body?.changeSummary === 'string' ? req.body.changeSummary : undefined,
        });

        if (result.routedToCompliance) {
          res.status(422).json({
            error: 'Knowledge Base upload contains detected sensitive identifiers and was routed to compliance review.',
            code: 'KB_ROUTED_TO_COMPLIANCE',
            requestId: req.requestId,
          });
          return;
        }

        res.json({
          aiStatus: result.aiStatus,
          aiWarning: result.aiWarning,
          document: result.document,
          version: result.version,
          parsed: result.parsed,
          chunks: result.chunks,
          reusedCount: result.reusedCount,
          newCount: result.newCount,
        });
      } catch (err) {
        if (req.file?.path) await fsp.unlink(req.file.path).catch(() => undefined);
        handleApiError(req, res, err);
      }
    },
  );

  // Asynchronous worker-backed Knowledge Base ingestion endpoint (202 Accepted)
  app.post(
    '/api/orgs/:orgId/kb/ingest-async',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer']),
    aiLimiter,
    upload.single('file'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        let buffer: Buffer;
        let fileName: string;
        if (req.file) {
          buffer = req.file.path ? await fsp.readFile(req.file.path) : req.file.buffer;
          fileName = req.file.originalname || 'kb_document.txt';
        } else if (typeof req.body?.textContent === 'string' && typeof req.body?.fileName === 'string') {
          buffer = Buffer.from(req.body.textContent, 'utf8');
          fileName = req.body.fileName;
        } else {
          res.status(400).json({ error: 'Upload a PDF, DOCX, XLSX, or TXT knowledge document.', requestId: req.requestId });
          return;
        }

        const contentHash = crypto.createHash('sha256').update(buffer).digest('hex');
        const stagedFilePath = await stageUploadedBytes(buffer, req.file);
        const idempotencyKey = buildStableIdempotencyKey({
          orgId,
          resourceHash: contentHash,
          operation: 'kb_index',
          version: req.body?.existingDocId ? `update_${req.body.existingDocId}` : 'v1',
        });

        const { job, deduplicated } = await durableJobQueue.enqueueDurable({
          orgId,
          type: 'kb_index',
          idempotencyKey,
          stageMessage: 'Queued for background worker Knowledge Base indexing',
          payloadJson: {
            stagedFilePath,
            fileName,
            contentType: req.file?.mimetype || 'text/plain',
            existingDocId: typeof req.body?.existingDocId === 'string' ? req.body.existingDocId : undefined,
            title: typeof req.body?.title === 'string' ? req.body.title : undefined,
            docType: KbDocTypeSchema.safeParse(req.body?.docType).success ? req.body.docType : undefined,
            department: typeof req.body?.department === 'string' ? req.body.department : undefined,
            effectiveDate: typeof req.body?.effectiveDate === 'string' ? req.body.effectiveDate : undefined,
            expiryDate: typeof req.body?.expiryDate === 'string' ? req.body.expiryDate : undefined,
            changeSummary: typeof req.body?.changeSummary === 'string' ? req.body.changeSummary : undefined,
            actorUid: req.authUser!.uid,
            actorEmail: req.authUser!.email,
          },
        });

        if (deduplicated) {
          await fsp.unlink(stagedFilePath).catch(() => undefined);
        }
        metrics.inc('jobsEnqueuedTotal');
        res.status(202).json({ job, deduplicated });
      } catch (err) {
        if (req.file?.path) await fsp.unlink(req.file.path).catch(() => undefined);
        handleApiError(req, res, err);
      }
    },
  );

  app.get(
    '/api/orgs/:orgId/kb/documents',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const result = await enterpriseRepo.listKbDocuments(orgId, {
          status: typeof req.query.status === 'string' ? req.query.status : 'all',
          department: typeof req.query.department === 'string' ? req.query.department : 'all',
          docType: typeof req.query.docType === 'string' ? req.query.docType : 'all',
          search: typeof req.query.search === 'string' ? req.query.search : undefined,
          page: Number(req.query.page) || 1,
          pageSize: Number(req.query.pageSize) || 50,
        });
        res.json(result);
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.get(
    '/api/orgs/:orgId/kb/documents/:docId/versions',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const docId = SafeIdSchema.parse(String(req.params.docId));
        const versions = await enterpriseRepo.listKbVersions(orgId, docId);
        res.json({ versions });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.patch(
    '/api/orgs/:orgId/kb/documents/:docId/status',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const docId = SafeIdSchema.parse(String(req.params.docId));
        const { status } = KbStatusPatchSchema.parse(req.body);
        const updated = await enterpriseRepo.updateKbDocumentStatus(orgId, docId, status);
        if (!updated) {
          res.status(404).json({ error: 'Knowledge Base document not found.', requestId: req.requestId });
          return;
        }
        await serverAuditLedger.appendDurable({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          action: 'KB_STATUS_UPDATED',
          resourceType: 'kb_document',
          resourceId: docId,
          summary: `Changed KB document "${updated.title}" status to ${status}.`,
        });
        res.json({ document: updated });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.post('/api/kb/embed-query', requireAuth, aiLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
      if (!query || query.length > 2000) {
        res.status(400).json({ error: 'Provide a search query between 1 and 2000 characters.', requestId: req.requestId });
        return;
      }
      const embed = await embedTextsWithMetadata([query]);
      res.json({
        embedding: embed.vectors[0],
        embeddingModel: embed.modelName,
        dimensions: embed.dimensions,
      });
    } catch (err) {
      handleApiError(req, res, err);
    }
  });

  // Authoritative server-side hybrid search (Prompt 20) — NEVER trusts client-posted chunk corpus
  app.post(
    '/api/orgs/:orgId/kb/search',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const parsed = ServerSearchSchema.parse(req.body);
        metrics.inc('searchQueriesTotal');

        const serverChunks = await enterpriseRepo.listKbChunks(orgId);
        let queryEmbedding: number[] | null = null;
        if (serverChunks.some((c) => Array.isArray(c.embedding) && c.embedding.length === cfg.embeddingDimensions)) {
          try {
            const embed = await embedTextsWithMetadata([parsed.query]);
            queryEmbedding = embed.vectors[0] ?? null;
          } catch {
            queryEmbedding = null;
          }
        }

        const result = await enterpriseRepo.hybridSearchKb({
          orgId,
          query: parsed.query,
          queryEmbedding,
          department: parsed.department || 'all',
          docType: (parsed.docType as KbDocType | 'all') || 'all',
          includeOutdated: parsed.includeOutdated ?? false,
          topK: parsed.topK ?? 8,
          page: parsed.page ?? 1,
          pageSize: parsed.pageSize ?? (parsed.topK ?? 8),
        });
        res.json(result);
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.post(
    '/api/orgs/:orgId/kb/sharepoint-sync',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const parsed = SharePointSyncSchema.parse(req.body);
        const orgId = String(req.params.orgId);
        const syncResult = await sharepointSyncAdapter.syncDelta({
          orgId,
          siteId: parsed.siteId,
          driveId: parsed.driveId,
          deltaToken: parsed.deltaToken,
          dryRun: parsed.dryRun,
        });
        await serverAuditLedger.appendDurable({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          action: 'SHAREPOINT_SYNC_EXECUTED',
          resourceType: 'kb_sync',
          resourceId: parsed.driveId.slice(0, 48),
          summary: `SharePoint delta sync (${syncResult.mode}, dryRun=${Boolean(parsed.dryRun)}): ${syncResult.documents.length} item(s).`,
        });
        res.json(syncResult);
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  // ==================== PERSISTED DRAFTS, COMMENTS, APPROVALS & CLARIFICATIONS ====================

  app.get(
    '/api/orgs/:orgId/rfps/:rfpId/drafts',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const rfpId = SafeIdSchema.parse(String(req.params.rfpId));
        const drafts = await enterpriseRepo.listDraftsByRfp(orgId, rfpId);
        const kbDocs = (await enterpriseRepo.listKbDocuments(orgId, { page: 1, pageSize: 200 })).items;
        const enriched = drafts.map((d) => ({
          ...d,
          staleSourceDocIds: detectStaleDraftSources(d, kbDocs),
        }));
        res.json({ drafts: enriched });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.post(
    '/api/orgs/:orgId/rfps/:rfpId/drafts/generate',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer']),
    aiLimiter,
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const rfpId = SafeIdSchema.parse(String(req.params.rfpId));
        const payload = AuthoritativeDraftGenerateSchema.parse(req.body);

        const requirement = await enterpriseRepo.getRequirement(orgId, payload.requirementId);
        if (!requirement || requirement.rfpId !== rfpId) {
          res.status(404).json({ error: 'Requirement not found in organization.', requestId: req.requestId });
          return;
        }

        const policy = await tenantRbacService.getPolicyDurable(orgId);
        const serverChunks = await enterpriseRepo.listKbChunks(orgId);
        let queryEmbedding: number[] | null = null;
        if (serverChunks.some((c) => Array.isArray(c.embedding) && c.embedding.length === cfg.embeddingDimensions)) {
          try {
            const embed = await embedTextsWithMetadata([`${requirement.title} ${requirement.requirementText}`]);
            queryEmbedding = embed.vectors[0] ?? null;
          } catch {
            queryEmbedding = null;
          }
        }

        const searchResult = await enterpriseRepo.hybridSearchKb({
          orgId,
          query: `${requirement.title} ${requirement.requirementText}`,
          queryEmbedding,
          includeOutdated: true,
          topK: 6,
        });

        const activeHits = searchResult.hits.filter((h) => !h.isOutdated);
        let modelGeneratedContent: string | undefined;

        if (
          searchResult.evidenceStrength !== 'missing' &&
          searchResult.evidenceStrength !== 'outdated' &&
          activeHits.length > 0
        ) {
          const citations: DraftCitation[] = activeHits.slice(0, 3).map((h) => ({
            kbDocId: h.chunk.kbDocId,
            kbDocTitle: h.chunk.kbDocTitle,
            versionNumber: h.chunk.versionNumber,
            pageNumber: h.chunk.pageNumber,
            sectionHeading: h.chunk.sectionHeading,
            chunkId: h.chunk.id,
            excerpt: h.chunk.content,
          }));

          try {
            const generated = await generateGroundedDraftWithModel({
              requirement,
              citations,
              tone: payload.tone,
              length: payload.length,
              preferredModel: policy.preferredModel,
            });
            modelGeneratedContent = generated.content;
          } catch {
            modelGeneratedContent = undefined;
          }
        }

        const existing = await enterpriseRepo.getDraftByRequirement(orgId, rfpId, requirement.id);
        const freshDraft = buildGroundedDraftFromSearch({
          orgId,
          rfpId,
          requirement,
          searchResult,
          tone: payload.tone,
          length: payload.length,
          actorName: req.authUser!.name,
          actorUid: req.authUser!.uid,
          dualSignOffCategories: policy.dualSignOffCategories as RequirementCategory[],
          modelGeneratedContent,
        });

        const toPersist: ResponseDraft = existing
          ? {
              ...freshDraft,
              id: existing.id,
              currentVersion: existing.currentVersion + 1,
              lockVersion: existing.lockVersion ?? 1,
              versions: [
                ...existing.versions,
                {
                  versionNumber: existing.currentVersion + 1,
                  content: freshDraft.content,
                  citations: freshDraft.citations,
                  claimCheckPassed: freshDraft.claimCheckPassed,
                  unsupportedClaimCount: freshDraft.unsupportedClaimCount,
                  createdBy: req.authUser!.name,
                  createdAt: new Date().toISOString(),
                  changeNote: `Regenerated (${payload.tone}, ${payload.length})`,
                  evidenceSnapshotHash: computeEvidenceSnapshotHash(freshDraft.citations),
                },
              ],
              comments: existing.comments,
              approvals: existing.approvals.map((a) => ({
                ...a,
                invalidatedAt: a.invalidatedAt ?? new Date().toISOString(),
                invalidationReason: a.invalidationReason ?? 'Draft regenerated from updated evidence.',
              })),
            }
          : freshDraft;

        const saved = await enterpriseRepo.saveDraft(orgId, toPersist, existing?.lockVersion);
        await serverAuditLedger.appendDurable({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          action: saved.isGapNotice ? 'GAP_NOTICE_RAISED' : 'DRAFT_GENERATED',
          resourceType: 'response_draft',
          resourceId: saved.id,
          summary: saved.isGapNotice
            ? `Gap notice raised for ${saved.requirementCode}: ${saved.evidenceStrength} evidence.`
            : `Generated grounded draft for ${saved.requirementCode} (${saved.citations.length} citations, v${saved.currentVersion}).`,
        });

        res.status(existing ? 200 : 201).json({ draft: saved, searchResult });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  // Backward-compatible alias that enforces strict orgId authorization & server-side repository lookup
  app.post('/api/drafts/generate', requireAuth, aiLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const orgId = SafeIdSchema.parse(String(req.body?.orgId || req.headers['x-meridian-org-id'] || ''));
      const rfpId = SafeIdSchema.parse(String(req.body?.rfpId || ''));
      const requirementId = SafeIdSchema.parse(String(req.body?.requirementId || req.body?.requirement?.id || ''));

      const member = await resolveAuthorizedOrgMember(req, orgId);
      if (!member || member.role === 'viewer' || member.role === 'auditor') {
        res.status(403).json({ error: 'Forbidden: cross-tenant or insufficient role.', requestId: req.requestId });
        return;
      }
      req.orgMember = member;

      const requirement = await enterpriseRepo.getRequirement(orgId, requirementId);
      if (!requirement || requirement.rfpId !== rfpId) {
        res.status(404).json({
          error: 'Authoritative requirement not found in organization. Persist the RFP before generating drafts.',
          code: 'REQUIREMENT_NOT_FOUND',
          requestId: req.requestId,
        });
        return;
      }

      const tone = (['formal_clinical', 'executive_concise', 'technical_detailed'].includes(req.body?.tone)
        ? req.body.tone
        : 'formal_clinical') as ResponseDraft['tone'];
      const length = (['short', 'standard', 'comprehensive'].includes(req.body?.length)
        ? req.body.length
        : 'standard') as ResponseDraft['length'];

      const policy = await tenantRbacService.getPolicyDurable(orgId);
      const searchResult = await enterpriseRepo.hybridSearchKb({
        orgId,
        query: `${requirement.title} ${requirement.requirementText}`,
        queryEmbedding: null,
        includeOutdated: true,
        topK: 6,
      });

      const draft = buildGroundedDraftFromSearch({
        orgId,
        rfpId,
        requirement,
        searchResult,
        tone,
        length,
        actorName: req.authUser!.name,
        actorUid: req.authUser!.uid,
        dualSignOffCategories: policy.dualSignOffCategories as RequirementCategory[],
      });
      const saved = await enterpriseRepo.saveDraft(orgId, draft);
      res.json({ draft: saved, searchResult });
    } catch (err) {
      handleApiError(req, res, err);
    }
  });

  app.patch(
    '/api/orgs/:orgId/drafts/:draftId',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const draftId = SafeIdSchema.parse(String(req.params.draftId));
        const parsed = DraftEditPatchSchema.parse(req.body);

        const existing = await enterpriseRepo.getDraft(orgId, draftId);
        if (!existing) {
          res.status(404).json({ error: 'Draft not found in organization.', requestId: req.requestId });
          return;
        }

        const edited = applyDraftEditWithInvalidation(existing, {
          content: parsed.content,
          changeNote: parsed.changeNote,
          actorUid: req.authUser!.uid,
          actorName: req.authUser!.name,
        });
        const saved = await enterpriseRepo.saveDraft(orgId, edited, parsed.expectedLockVersion);

        await serverAuditLedger.appendDurable({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          action: 'DRAFT_EDITED',
          resourceType: 'response_draft',
          resourceId: saved.id,
          summary: `Edited ${saved.requirementCode} to v${saved.currentVersion} (status=${saved.status}, lockVersion=${saved.lockVersion}).`,
        });
        res.json({ draft: saved });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.post(
    '/api/orgs/:orgId/drafts/:draftId/comments',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const draftId = SafeIdSchema.parse(String(req.params.draftId));
        const parsed = DraftCommentCreateSchema.parse(req.body);
        const existing = await enterpriseRepo.getDraft(orgId, draftId);
        if (!existing) {
          res.status(404).json({ error: 'Draft not found in organization.', requestId: req.requestId });
          return;
        }

        const comment = {
          id: makeSafeId('cmt'),
          authorUid: req.authUser!.uid,
          authorName: req.authUser!.name,
          authorRole: req.orgMember!.role,
          body: parsed.body,
          resolved: false,
          createdAt: new Date().toISOString(),
        };
        const saved = await enterpriseRepo.saveDraft(
          orgId,
          { ...existing, comments: [...existing.comments, comment] },
          existing.lockVersion,
        );
        await serverAuditLedger.appendDurable({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          action: 'DRAFT_COMMENT_ADDED',
          resourceType: 'response_draft',
          resourceId: saved.id,
          summary: `Added review comment on ${saved.requirementCode}.`,
        });
        res.status(201).json({ draft: saved, comment });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.post(
    '/api/orgs/:orgId/drafts/:draftId/decision',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_reviewer']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const draftId = SafeIdSchema.parse(String(req.params.draftId));
        const parsed = DraftDecisionSchema.parse(req.body);
        const existing = await enterpriseRepo.getDraft(orgId, draftId);
        if (!existing) {
          res.status(404).json({ error: 'Draft not found in organization.', requestId: req.requestId });
          return;
        }

        // Refresh stale source check against authoritative KB before approving
        const kbDocs = (await enterpriseRepo.listKbDocuments(orgId, { page: 1, pageSize: 200 })).items;
        const staleIds = detectStaleDraftSources(existing, kbDocs);
        const refreshedDraft: ResponseDraft = { ...existing, staleSourceDocIds: staleIds };

        const result = applyApprovalDecision(
          refreshedDraft,
          {
            uid: req.authUser!.uid,
            name: req.authUser!.name,
            role: req.orgMember!.role,
          },
          parsed.decision,
          parsed.comment,
        );

        if (result.error) {
          res.status(409).json({
            error: result.error,
            code: 'WORKFLOW_TRANSITION_BLOCKED',
            requestId: req.requestId,
          });
          return;
        }

        const saved = await enterpriseRepo.saveDraft(orgId, result.draft, parsed.expectedLockVersion);
        await serverAuditLedger.appendDurable({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          action: `DRAFT_${parsed.decision.toUpperCase()}`,
          resourceType: 'response_draft',
          resourceId: saved.id,
          summary: `${saved.requirementCode} -> ${saved.status} by ${req.authUser!.name} (${req.orgMember!.role}).`,
        });

        res.json({ draft: saved });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.post(
    '/api/orgs/:orgId/drafts/:draftId/promote',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const draftId = SafeIdSchema.parse(String(req.params.draftId));
        const existing = await enterpriseRepo.getDraft(orgId, draftId);
        if (!existing) {
          res.status(404).json({ error: 'Draft not found in organization.', requestId: req.requestId });
          return;
        }
        if (existing.status !== 'approved' || !existing.claimCheckPassed || existing.isGapNotice) {
          res.status(409).json({
            error: 'Only approved, claim-verified drafts can be promoted to the Knowledge Base.',
            code: 'PROMOTE_REQUIRES_APPROVAL',
            requestId: req.requestId,
          });
          return;
        }

        const now = new Date().toISOString();
        const kbDocId = makeSafeId('kb');
        const contentHash = `sha256_${crypto.createHash('sha256').update(existing.content, 'utf8').digest('hex')}`;
        const expiryDate = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const doc: KbDocument = {
          id: kbDocId,
          orgId,
          ownerId: req.authUser!.uid,
          title: `Approved Answer — ${existing.requirementCode}`,
          docType: 'approved_answer',
          department: existing.assignedDepartment,
          tags: ['approved-answer', existing.requirementCode.toLowerCase()],
          currentVersion: 1,
          status: 'active',
          indexingStatus: 'indexed',
          effectiveDate: now.slice(0, 10),
          expiryDate,
          sha256Hash: contentHash,
          chunkCount: 1,
          reusedChunkCount: 0,
          newChunkCount: 1,
          createdAt: now,
          updatedAt: now,
        };
        const version: KbVersion = {
          id: makeSafeId('ver'),
          orgId,
          kbDocId,
          ownerId: req.authUser!.uid,
          versionNumber: 1,
          fileName: `${existing.requirementCode}_approved_answer.md`,
          sha256Hash: contentHash,
          changeSummary: `Promoted from approved draft ${existing.id} (v${existing.currentVersion}).`,
          chunkCount: 1,
          reusedChunkCount: 0,
          newChunkCount: 1,
          createdAt: now,
        };
        const chunk: KbChunk = {
          id: makeSafeId('chk'),
          orgId,
          kbDocId,
          kbDocTitle: doc.title,
          docType: 'approved_answer',
          department: doc.department,
          versionNumber: 1,
          ownerId: req.authUser!.uid,
          chunkIndex: 0,
          sectionHeading: `Approved Response (${existing.requirementCode})`,
          pageNumber: 1,
          coordinateConfidence: 'exact',
          content: existing.content,
          contentHash,
          docStatus: 'active',
          expiryDate,
          isActive: true,
          embedding: [],
          createdAt: now,
        };

        await enterpriseRepo.upsertKbDocumentAndChunks({ orgId, doc, version, chunks: [chunk] });
        const savedDraft = await enterpriseRepo.saveDraft(
          orgId,
          { ...existing, promotedToKbDocId: kbDocId },
          existing.lockVersion,
        );
        await serverAuditLedger.appendDurable({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          action: 'ANSWER_PROMOTED_TO_KB',
          resourceType: 'kb_document',
          resourceId: kbDocId,
          summary: `Promoted approved answer ${existing.requirementCode} to Knowledge Base (${kbDocId}).`,
        });

        res.status(201).json({ document: doc, draft: savedDraft });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.post('/api/drafts/verify-claims', requireAuth, aiLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const parsed = VerifyClaimsSchema.parse(req.body);
      const deterministic = verifyDraftClaimsDeterministically(parsed.content, parsed.citations);

      if (parsed.useModelAudit && parsed.citations.length > 0) {
        try {
          const modelClaims = await verifyClaimsWithModel({
            draftContent: parsed.content,
            citations: parsed.citations,
          });
          const mergedUnsupported = Math.max(
            deterministic.unsupportedClaimCount,
            modelClaims.filter((c) => !c.supported).length,
          );
          res.json({
            claims: modelClaims.length > 0 ? modelClaims : deterministic.claims,
            deterministicClaims: deterministic.claims,
            advisoryModelAudit: true,
            unsupportedClaimCount: mergedUnsupported,
            claimCheckPassed: mergedUnsupported === 0 && deterministic.claimCheckPassed,
          });
          return;
        } catch {
          // Fall through to deterministic verification result
        }
      }

      res.json({ ...deterministic, advisoryModelAudit: false });
    } catch (err) {
      handleApiError(req, res, err);
    }
  });

  app.get(
    '/api/orgs/:orgId/rfps/:rfpId/clarifications',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer', 'viewer', 'auditor']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const rfpId = SafeIdSchema.parse(String(req.params.rfpId));
        const clarifications = await enterpriseRepo.listClarifications(orgId, rfpId);
        res.json({ clarifications });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.post(
    '/api/orgs/:orgId/rfps/:rfpId/clarifications',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const rfpId = SafeIdSchema.parse(String(req.params.rfpId));
        const parsed = ClarificationCreateSchema.parse(req.body);
        const item: BuyerClarificationItem = {
          id: makeSafeId('clr'),
          orgId,
          rfpId,
          requirementId: parsed.requirementId,
          requirementCode: parsed.requirementCode,
          question: parsed.question,
          rationale: parsed.rationale,
          sourceCitation: parsed.sourceCitation,
          status: 'open',
          buyerAnswer: '',
          createdByUid: req.authUser!.uid,
          createdAt: new Date().toISOString(),
        };
        const saved = await enterpriseRepo.saveClarification(orgId, item);
        res.status(201).json({ clarification: saved });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  app.patch(
    '/api/orgs/:orgId/rfps/:rfpId/clarifications/:clarificationId',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_contributor', 'sme_reviewer']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = String(req.params.orgId);
        const rfpId = SafeIdSchema.parse(String(req.params.rfpId));
        const clarificationId = SafeIdSchema.parse(String(req.params.clarificationId));
        const parsed = ClarificationPatchSchema.parse(req.body);
        const existingList = await enterpriseRepo.listClarifications(orgId, rfpId);
        const existing = existingList.find((c) => c.id === clarificationId);
        if (!existing) {
          res.status(404).json({ error: 'Clarification not found in organization.', requestId: req.requestId });
          return;
        }
        const saved = await enterpriseRepo.saveClarification(orgId, {
          ...existing,
          ...parsed,
        });
        res.json({ clarification: saved });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  // ==================== SERVER-AUTHORITATIVE EXPORT GATE & ARTIFACT AUDIT (Prompt 25) ====================

  app.post(
    '/api/orgs/:orgId/exports/package',
    requireAuth,
    requireOrgRole(['admin', 'proposal_manager', 'sme_reviewer']),
    async (req: AuthenticatedRequest, res) => {
      try {
        const payload = ExportPackageSchema.parse(req.body);
        const orgId = String(req.params.orgId);

        // Load strictly from authoritative server store — NEVER trust client-supplied approvals or drafts!
        const rfp = await enterpriseRepo.getRfp(orgId, payload.rfpId);
        if (!rfp) {
          res.status(404).json({
            error: 'RFP not found in organization. Persist the RFP on the server before exporting.',
            code: 'RFP_NOT_FOUND',
            requestId: req.requestId,
          });
          return;
        }

        const reqResult = await enterpriseRepo.listRequirements(orgId, {
          rfpId: rfp.id,
          page: 1,
          pageSize: 500,
        });
        const requirements = reqResult.items;
        const kbDocs = (await enterpriseRepo.listKbDocuments(orgId, { page: 1, pageSize: 500 })).items;
        const drafts = (await enterpriseRepo.listDraftsByRfp(orgId, rfp.id)).map((d) => ({
          ...d,
          staleSourceDocIds: detectStaleDraftSources(d, kbDocs),
        }));
        const clarifications = await enterpriseRepo.listClarifications(orgId, rfp.id);
        const finalClarifications =
          clarifications.length > 0
            ? clarifications
            : buildBuyerClarificationsFromRequirements(rfp.id, requirements);

        if (payload.format === 'xlsx') {
          const { buffer, sha256Hash, gateReport, exportedRowCount, approvedSnapshot } =
            await generateComplianceMatrixXlsx({
              orgName: payload.orgName,
              rfp,
              requirements,
              drafts,
              clarifications: finalClarifications,
              includeUnapprovedOptional: payload.includeUnapprovedOptional,
            });

          const artifact = await enterpriseRepo.recordExportArtifact({
            orgId,
            rfpId: rfp.id,
            format: 'xlsx',
            fileName: `Meridian_${rfp.id}_Compliance_Matrix.xlsx`,
            sha256Hash,
            exportedByUid: req.authUser!.uid,
            exportedByEmail: req.authUser!.email,
            exportedRowCount,
            approvedSnapshot,
            gateReport,
          });

          await serverAuditLedger.appendDurable({
            orgId,
            actorUid: req.authUser!.uid,
            actorEmail: req.authUser!.email,
            action: 'PROPOSAL_EXPORTED_XLSX',
            resourceType: 'export_artifact',
            resourceId: artifact.id,
            summary: `Exported verified XLSX matrix for ${rfp.id} (${exportedRowCount} rows, ${gateReport.mandatoryApproved}/${gateReport.mandatoryTotal} mandatory approved, sha256=${sha256Hash.slice(0, 16)}).`,
          });

          metrics.inc('exportSuccessTotal');
          res.setHeader(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          );
          res.setHeader(
            'Content-Disposition',
            `attachment; filename="Meridian_${rfp.id}_Compliance_Matrix.xlsx"`,
          );
          res.setHeader('X-Exported-Row-Count', String(exportedRowCount));
          res.setHeader('X-Export-Artifact-Id', artifact.id);
          res.setHeader('X-Export-Sha256', sha256Hash);
          res.send(buffer);
          return;
        }

        const { markdown, sha256Hash, gateReport, exportedCount, approvedSnapshot } =
          generateProposalMarkdownPackage({
            orgName: payload.orgName,
            rfp,
            requirements,
            drafts,
            clarifications: finalClarifications,
            includeUnapprovedOptional: payload.includeUnapprovedOptional,
          });

        const artifact = await enterpriseRepo.recordExportArtifact({
          orgId,
          rfpId: rfp.id,
          format: 'markdown',
          fileName: `Meridian_${rfp.id}_Proposal_Package.md`,
          sha256Hash,
          exportedByUid: req.authUser!.uid,
          exportedByEmail: req.authUser!.email,
          exportedRowCount: exportedCount,
          approvedSnapshot,
          gateReport,
        });

        await serverAuditLedger.appendDurable({
          orgId,
          actorUid: req.authUser!.uid,
          actorEmail: req.authUser!.email,
          action: 'PROPOSAL_EXPORTED_PACKAGE',
          resourceType: 'export_artifact',
          resourceId: artifact.id,
          summary: `Exported verified Proposal Package for ${rfp.id} (${exportedCount} reqs, sha256=${sha256Hash.slice(0, 16)}).`,
        });

        metrics.inc('exportSuccessTotal');
        res.json({
          artifactId: artifact.id,
          sha256Hash,
          markdown,
          gateReport,
          exportedCount,
        });
      } catch (err) {
        handleApiError(req, res, err);
      }
    },
  );

  // Explicit JSON 404 handler for unknown /api/* routes so SPA fallback never swallows API paths
  app.use('/api', (req: AuthenticatedRequest, res) => {
    res.status(404).json({
      error: 'API route not found.',
      code: 'NOT_FOUND',
      requestId: req.requestId,
    });
  });

  return app;
}
