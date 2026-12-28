import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { store } from '../server/repositories/firestoreStore.js';
import { sessionStore } from '../server/services/sessionStore.js';
import {
  submitUserReport,
  resetReportTrackerForTests,
  REPEAT_REPORT_ESCALATION_THRESHOLD,
} from '../server/services/moderationService.js';

const TEST_PORT = 8097;
const BASE = `http://localhost:${TEST_PORT}`;

function startServer() {
  const proc = spawn('node', ['server.js'], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      NODE_ENV: 'test',
      ALLOW_EPHEMERAL_SECRETS: 'true',
      TRUST_PROXY_HOPS: '0',
      ALLOWED_ORIGINS: `http://localhost:${TEST_PORT}`,
      REPORT_ESCALATION_THRESHOLD: '2',
      RL_SESSION_CREATE_PER_MIN: '30',
      RL_REPORT_PER_MIN: '20',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server boot timeout')), 5000);
    let stderr = '';
    proc.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Drift server')) {
        clearTimeout(timer);
        resolve(proc);
      }
    });
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    proc.on('exit', (code) => {
      if (code !== null && code !== 0) {
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}): ${stderr}`));
      }
    });
  });
}

async function reqJson(pathname, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

test('Reports unit: validation, persistence, duplicate suppression, and threshold escalation', async () => {
  resetReportTrackerForTests();
  store.init();

  const target = sessionStore.createSession({ consentAccepted: true, preferences: { mode: 'text' } });
  const r1 = sessionStore.createSession({ consentAccepted: true, preferences: { mode: 'text' } });
  const r2 = sessionStore.createSession({ consentAccepted: true, preferences: { mode: 'text' } });

  for (const s of [target, r1, r2]) {
    s.ageAssurance.verified = true;
    s.ageAssurance.status = 'verified_adult';
    s.ageAssurance.expiresAtMs = Date.now() + 60 * 60_000;
    s.ageAssurance.expiry = new Date(s.ageAssurance.expiresAtMs).toISOString();
  }

  // Invalid / missing category rejected 400
  await assert.rejects(
    () => submitUserReport({ reporterSession: r1, category: 'bogus_cat', description: 'bad' }),
    (err) => err.status === 400
  );
  await assert.rejects(
    () => submitUserReport({ reporterSession: r1, category: '', description: 'missing' }),
    (err) => err.status === 400
  );
  await assert.rejects(
    () => submitUserReport({ reporterSession: null, category: 'spam', description: 'no session' }),
    (err) => err.status === 401
  );

  // Pair target with reporter 1
  sessionStore.createMatch(r1, target, 'text', 80);

  // Valid report 1 (keep conversation open momentarily to verify duplicate suppression)
  const first = await submitUserReport({
    reporterSession: r1,
    category: 'spam',
    description: 'Repeated link spam',
    endConversation: false,
  });
  assert.match(first.report.reportId, /^RPT-[A-F0-9]{12}$/);
  assert.match(first.moderationCase.caseId, /^CAS-[A-F0-9]{12}$/);
  assert.equal(first.report.status, 'open');
  assert.equal(first.escalated, false);
  assert.equal(target.safety.restricted, false);

  // Verify persisted in store
  const persistedReports = await store.listReports(50);
  assert.ok(persistedReports.some((x) => x.reportId === first.report.reportId));
  const persistedCases = await store.listModerationCases(50);
  assert.ok(persistedCases.some((x) => x.caseId === first.moderationCase.caseId));

  // Duplicate report by SAME reporter for SAME target & category within 10 min -> 409
  await assert.rejects(
    () => submitUserReport({
      reporterSession: r1,
      category: 'spam',
      description: 'duplicate click',
      endConversation: false,
    }),
    (err) => err.status === 409 && err.code === 'DUPLICATE_REPORT'
  );

  // End match 1 and pair target with distinct reporter 2 -> hits escalation threshold (default 2)
  sessionStore.endMatch(r1.sessionId, { excludePair: true });
  sessionStore.createMatch(r2, target, 'text', 80);

  assert.ok(REPEAT_REPORT_ESCALATION_THRESHOLD <= 2, 'Default threshold should be 2 for test');
  const second = await submitUserReport({
    reporterSession: r2,
    category: 'spam',
    description: 'Also spamming me',
    endConversation: true,
  });
  assert.equal(second.escalated, true);
  assert.equal(second.report.status, 'escalated');
  assert.equal(second.moderationCase.severity, 'high');
  assert.equal(second.moderationCase.status, 'escalated');
  assert.equal(target.safety.restricted, true, 'Target must be restricted cross-mode after threshold');

  // Verify child-safety category escalates immediately even on 1st report
  const csTarget = sessionStore.createSession({ consentAccepted: true, preferences: { mode: 'video' } });
  const csReporter = sessionStore.createSession({ consentAccepted: true, preferences: { mode: 'video' } });
  for (const s of [csTarget, csReporter]) {
    s.ageAssurance.verified = true;
    s.ageAssurance.status = 'verified_adult';
    s.ageAssurance.expiresAtMs = Date.now() + 60 * 60_000;
    s.ageAssurance.expiry = new Date(s.ageAssurance.expiresAtMs).toISOString();
  }
  sessionStore.createMatch(csReporter, csTarget, 'video', 80);
  const csRes = await submitUserReport({
    reporterSession: csReporter,
    category: 'suspected_minor',
    description: 'User appeared underage',
  });
  assert.equal(csRes.escalated, true);
  assert.equal(csRes.moderationCase.severity, 'critical');
  assert.equal(csTarget.safety.restricted, true);
});

test('Reports HTTP API: validation, privacy non-leakage, duplicate 409, and admin access control', async (t) => {
  const proc = await startServer();
  t.after(() => proc.kill('SIGTERM'));

  const createVerified = async () => {
    const s = await reqJson('/api/v1/sessions/create', {
      method: 'POST',
      body: { consentAccepted: true, preferences: { mode: 'text', seeking: 'any', language: 'en' } },
    });
    const id = s.data.sessionId;
    const ref = s.data.session.sessionRef;
    await reqJson('/api/v1/age-assurance/start', { method: 'POST', headers: { 'X-Session-Id': id } });
    await reqJson('/api/v1/age-assurance/callback', {
      method: 'POST',
      headers: { 'X-Session-Id': id },
      body: { sandboxOutcome: 'verify' },
    });
    return { id, ref };
  };

  const A = await createVerified();
  const B = await createVerified();

  // Missing / invalid category -> 400
  const badCat = await reqJson('/api/v1/reports/create', {
    method: 'POST',
    headers: { 'X-Session-Id': A.id },
    body: { category: 'not_valid', description: 'test' },
  });
  assert.equal(badCat.status, 400);

  // Valid report must NOT leak B's sessionId or sessionRef
  const ok = await reqJson('/api/v1/reports/create', {
    method: 'POST',
    headers: { 'X-Session-Id': A.id },
    body: { category: 'spam', description: 'Spamming ads', endConversation: false },
  });
  assert.equal(ok.status, 201);
  assert.match(ok.data.reportId, /^RPT-/);
  assert.match(ok.data.caseId, /^CAS-/);
  assert.equal(JSON.stringify(ok.data).includes(B.id), false, 'Must not leak partner sessionId');
  assert.equal(JSON.stringify(ok.data).includes(B.ref), false, 'Must not leak partner sessionRef');

  // Duplicate report -> 409 DUPLICATE_REPORT
  const dup = await reqJson('/api/v1/reports/create', {
    method: 'POST',
    headers: { 'X-Session-Id': A.id },
    body: { category: 'spam', description: 'Spamming ads again', endConversation: false },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.code, 'DUPLICATE_REPORT');

  // Unauthorized access to admin report listing and modification must fail 401
  const unauthOverview = await reqJson('/api/v1/admin/overview');
  assert.equal(unauthOverview.status, 401);
  const unauthModify = await reqJson(`/api/v1/admin/reports/${ok.data.reportId}/resolve`, {
    method: 'POST',
    body: { status: 'dismissed', resolutionNote: 'attacker trying to clear report' },
  });
  assert.equal(unauthModify.status, 401);

  // Anonymous sessionId cannot authorize admin report modification either
  const anonAdminAttempt = await reqJson(`/api/v1/admin/reports/${ok.data.reportId}/resolve`, {
    method: 'POST',
    headers: { 'X-Session-Id': A.id },
    body: { status: 'dismissed' },
  });
  assert.equal(anonAdminAttempt.status, 401);
});
