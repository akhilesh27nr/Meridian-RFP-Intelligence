/**
 * Meridian RFP Intelligence — k6 Load Test (10 & 20 Concurrent Users)
 *
 * Run against a running self-hosted instance:
 *   k6 run -e BASE_URL=http://localhost:3000 -e VUS=10 -e DURATION=30s tests/load/k6_meridian.js
 *   k6 run -e BASE_URL=http://localhost:3000 -e VUS=20 -e DURATION=30s tests/load/k6_meridian.js
 *
 * Optional authenticated scenario:
 *   k6 run -e BASE_URL=http://localhost:3000 -e EMAIL=admin@example.local -e PASSWORD='...' -e ORG_ID=org_... tests/load/k6_meridian.js
 */

import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:3000';
const VUS = Number(__ENV.VUS || 10);
const DURATION = __ENV.DURATION || '30s';
const EMAIL = __ENV.EMAIL || '';
const PASSWORD = __ENV.PASSWORD || '';

export const options = {
  vus: VUS,
  duration: DURATION,
  thresholds: {
    http_req_failed: ['rate<0.02'],
    http_req_duration: ['p(95)<1500'],
  },
};

export function setup() {
  if (!EMAIL || !PASSWORD) {
    return { cookie: '', csrfToken: '', orgId: '' };
  }

  const loginRes = http.post(
    `${BASE_URL}/api/auth/login`,
    JSON.stringify({ email: EMAIL, password: PASSWORD }),
    { headers: { 'Content-Type': 'application/json' } },
  );

  check(loginRes, { 'setup login succeeded (200)': (r) => r.status === 200 });
  const body = loginRes.json();
  const cookies = loginRes.cookies?.meridian_session;
  const cookieHeader = cookies && cookies.length > 0 ? `meridian_session=${cookies[0].value}` : '';
  const orgId =
    __ENV.ORG_ID ||
    (body && body.memberships && body.memberships.length > 0 ? body.memberships[0].orgId : '');

  return {
    cookie: cookieHeader,
    csrfToken: (body && body.csrfToken) || '',
    orgId,
  };
}

export default function (data) {
  // 1. Public health & config endpoints (all users)
  const liveRes = http.get(`${BASE_URL}/api/health/live`);
  check(liveRes, { 'health/live 200': (r) => r.status === 200 });

  const cfgRes = http.get(`${BASE_URL}/api/config/public`);
  check(cfgRes, { 'config/public 200': (r) => r.status === 200 });

  const aiRes = http.get(`${BASE_URL}/api/ai/status`);
  check(aiRes, { 'ai/status 200': (r) => r.status === 200 });

  // 2. Authenticated multi-tenant workload when credentials are supplied
  if (data.cookie && data.orgId) {
    const authHeaders = {
      Cookie: data.cookie,
      'Content-Type': 'application/json',
      'X-CSRF-Token': data.csrfToken,
      Origin: BASE_URL,
    };

    const meRes = http.get(`${BASE_URL}/api/auth/me`, { headers: authHeaders });
    check(meRes, { 'auth/me 200': (r) => r.status === 200 });

    const rfpRes = http.get(`${BASE_URL}/api/orgs/${data.orgId}/rfps`, { headers: authHeaders });
    check(rfpRes, { 'orgs/rfps 200': (r) => r.status === 200 });

    const searchRes = http.post(
      `${BASE_URL}/api/orgs/${data.orgId}/kb/search`,
      JSON.stringify({ query: 'HIPAA medical coding accuracy SLA', topK: 5 }),
      { headers: authHeaders },
    );
    check(searchRes, { 'kb/search 200': (r) => r.status === 200 });

    const auditRes = http.get(`${BASE_URL}/api/orgs/${data.orgId}/audit-logs`, {
      headers: authHeaders,
    });
    check(auditRes, { 'audit-logs 200': (r) => r.status === 200 });
  }

  sleep(0.2);
}
