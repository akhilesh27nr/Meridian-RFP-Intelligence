/**
 * Meridian RFP Intelligence — Local Node.js Concurrency Load Benchmark (10 & 20 Users)
 *
 * Runs real concurrent HTTP virtual users against the live server without requiring
 * external load-test binaries. Supports both public health/config traffic and full
 * authenticated multi-tenant workflows (login -> Cookie + CSRF -> RFP list -> KB search -> Audit logs).
 *
 * Usage:
 *   npx tsx scripts/loadTestLocal.ts [--base-url http://127.0.0.1:3000] [--duration-ms 8000]
 */

import { performance } from 'node:perf_hooks';

interface LoadResult {
  concurrency: number;
  durationMs: number;
  thinkMs: number;
  totalRequests: number;
  succeeded: number;
  failed: number;
  errorRatePct: number;
  rps: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  statusCounts: Record<string, number>;
  endpointBreakdown: Record<string, { count: number; errors: number; avgMs: number }>;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function runScenario(params: {
  baseUrl: string;
  concurrency: number;
  durationMs: number;
  thinkMs: number;
  cookie?: string;
  csrfToken?: string;
  orgId?: string;
}): Promise<LoadResult> {
  const { baseUrl, concurrency, durationMs, thinkMs, cookie, csrfToken, orgId } = params;
  const latencies: number[] = [];
  const statusCounts: Record<string, number> = {};
  const breakdown: Record<string, { count: number; errors: number; totalMs: number }> = {};
  let succeeded = 0;
  let failed = 0;

  const endTime = Date.now() + durationMs;
  const startedAt = performance.now();

  const record = (name: string, ms: number, ok: boolean, statusCode: string) => {
    latencies.push(ms);
    statusCounts[statusCode] = (statusCounts[statusCode] || 0) + 1;
    if (!breakdown[name]) breakdown[name] = { count: 0, errors: 0, totalMs: 0 };
    breakdown[name].count += 1;
    breakdown[name].totalMs += ms;
    if (ok) {
      succeeded += 1;
    } else {
      failed += 1;
      breakdown[name].errors += 1;
    }
  };

  const hit = async (name: string, url: string, init?: RequestInit) => {
    const t0 = performance.now();
    try {
      const res = await fetch(url, init);
      await res.arrayBuffer();
      record(name, performance.now() - t0, res.ok, String(res.status));
    } catch {
      record(name, performance.now() - t0, false, 'NETWORK_ERR');
    }
  };

  const workers = Array.from({ length: concurrency }, async (_, vuIdx) => {
    // Stagger VU startup slightly to mirror realistic concurrent users
    await new Promise((r) => setTimeout(r, (vuIdx % 10) * 25));
    let iter = 0;
    while (Date.now() < endTime) {
      iter += 1;
      await hit('GET /api/health/live', `${baseUrl}/api/health/live`);
      await hit('GET /api/config/public', `${baseUrl}/api/config/public`);
      await hit('GET /api/auth/bootstrap-status', `${baseUrl}/api/auth/bootstrap-status`);

      if (cookie && orgId) {
        const headers: Record<string, string> = {
          Cookie: cookie,
          'Content-Type': 'application/json',
          Origin: baseUrl,
          ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
        };
        await hit('GET /api/auth/me', `${baseUrl}/api/auth/me`, { headers });
        await hit('GET /api/orgs/:orgId/rfps', `${baseUrl}/api/orgs/${orgId}/rfps`, { headers });
        await hit('POST /api/orgs/:orgId/kb/search', `${baseUrl}/api/orgs/${orgId}/kb/search`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ query: `coding accuracy SLA vu_${vuIdx}_${iter}`, topK: 5 }),
        });
        await hit('GET /api/orgs/:orgId/audit-logs', `${baseUrl}/api/orgs/${orgId}/audit-logs`, {
          headers,
        });
      }

      if (thinkMs > 0 && Date.now() < endTime) {
        await new Promise((r) => setTimeout(r, thinkMs));
      }
    }
  });

  await Promise.all(workers);
  const actualDurationMs = performance.now() - startedAt;
  latencies.sort((a, b) => a - b);

  const totalRequests = succeeded + failed;
  const endpointBreakdown: LoadResult['endpointBreakdown'] = {};
  for (const [k, v] of Object.entries(breakdown)) {
    endpointBreakdown[k] = {
      count: v.count,
      errors: v.errors,
      avgMs: Number((v.totalMs / Math.max(1, v.count)).toFixed(2)),
    };
  }

  return {
    concurrency,
    durationMs: Math.round(actualDurationMs),
    thinkMs,
    totalRequests,
    succeeded,
    failed,
    errorRatePct: Number(((failed / Math.max(1, totalRequests)) * 100).toFixed(2)),
    rps: Number((totalRequests / (actualDurationMs / 1000)).toFixed(1)),
    p50Ms: Number(percentile(latencies, 50).toFixed(2)),
    p95Ms: Number(percentile(latencies, 95).toFixed(2)),
    p99Ms: Number(percentile(latencies, 99).toFixed(2)),
    maxMs: Number((latencies[latencies.length - 1] ?? 0).toFixed(2)),
    statusCounts,
    endpointBreakdown,
  };
}

async function main() {
  const args = process.argv.slice(2);
  let baseUrl = process.env.BASE_URL || 'http://127.0.0.1:3000';
  let durationMs = Number(process.env.DURATION_MS || 5000);
  let thinkMs = Number(process.env.THINK_MS || 450);

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--base-url' && args[i + 1]) baseUrl = args[++i];
    if (args[i] === '--duration-ms' && args[i + 1]) durationMs = Number(args[++i]);
    if (args[i] === '--think-ms' && args[i + 1]) thinkMs = Number(args[++i]);
  }

  // Optional authenticated mode if LOADTEST_EMAIL + LOADTEST_PASSWORD are provided
  let cookie = '';
  let csrfToken = '';
  let orgId = process.env.LOADTEST_ORG_ID || '';

  const email = process.env.LOADTEST_EMAIL || '';
  const password = process.env.LOADTEST_PASSWORD || '';
  if (email && password) {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ email, password }),
    });
    if (loginRes.ok) {
      const setCookie = loginRes.headers.get('set-cookie') || '';
      const match = setCookie.match(/meridian_session=([^;]+)/);
      if (match) cookie = `meridian_session=${match[1]}`;
      const body = (await loginRes.json()) as {
        csrfToken?: string;
        memberships?: Array<{ orgId: string }>;
      };
      csrfToken = body.csrfToken || '';
      if (!orgId && body.memberships?.[0]?.orgId) orgId = body.memberships[0].orgId;
    }
  }

  console.log(
    JSON.stringify(
      {
        target: baseUrl,
        authenticated: Boolean(cookie && orgId),
        durationMsPerStage: durationMs,
      },
      null,
      2,
    ),
  );

  const stage10 = await runScenario({
    baseUrl,
    concurrency: 10,
    durationMs,
    thinkMs,
    cookie,
    csrfToken,
    orgId,
  });
  const stage20 = await runScenario({
    baseUrl,
    concurrency: 20,
    durationMs,
    thinkMs,
    cookie,
    csrfToken,
    orgId,
  });

  console.log('\n=== 10 CONCURRENT USERS ===');
  console.log(JSON.stringify(stage10, null, 2));
  console.log('\n=== 20 CONCURRENT USERS ===');
  console.log(JSON.stringify(stage20, null, 2));

  if (stage10.errorRatePct > 2 || stage20.errorRatePct > 2) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
