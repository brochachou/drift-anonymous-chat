import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  config,
  ROOT_DIR,
  validateConfig,
  isOriginAllowed,
  getClientIp,
  computeClientFingerprint,
  getPublicFirebaseConfig,
} from './server/config.js';
import { store } from './server/repositories/firestoreStore.js';
import { sessionStore } from './server/services/sessionStore.js';
import {
  startAgeAssurance,
  buildSandboxSignedAssertion,
  validateAndApplyAssertion,
} from './server/services/ageAssuranceService.js';
import { attemptMatch, estimateWaitSeconds } from './server/services/matchmakingService.js';
import { getVideoSafetyStatus } from './server/services/videoSafetyService.js';
import { submitUserReport } from './server/services/moderationService.js';
import { authenticateAdminRequest } from './server/middleware/auth.js';
import {
  checkHttpRateLimit,
  consumeRateLimit,
  peekCooldown,
  getRateLimitBackendName,
} from './server/middleware/rateLimit.js';
import { acceptWebSocketUpgrade } from './server/websocket/wsServer.js';
import {
  attachChatWebSocket,
  notifyMatchFound,
  notifyPartnerDisconnected,
  notifySession,
} from './server/websocket/chatHandler.js';
import { attachSignallingWebSocket } from './server/websocket/signallingHandler.js';

const cfgCheck = validateConfig();
for (const w of cfgCheck.warnings) {
  console.warn(`[config] WARNING: ${w}`);
}
store.init();

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const CASE_ID_RE = /^CAS-[A-F0-9]{12}$/;
const REPORT_ID_RE = /^RPT-[A-F0-9]{12}$/;
const SESSION_REF_RE = /^SES-[A-F0-9]{12}$/;

function setSecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' https://www.gstatic.com https://apis.google.com",
      "style-src 'self'",
      "font-src 'self'",
      "img-src 'self' data: https://lh3.googleusercontent.com",
      "connect-src 'self' wss: ws: https://*.googleapis.com https://*.firebaseio.com https://www.gstatic.com",
      "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com",
      "media-src 'self' blob:",
      "form-action 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'self'",
    ].join('; ')
  );
  const isHttps =
    req?.socket?.encrypted ||
    String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  if (config.isProduction && isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

function applyCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (!isOriginAllowed(origin, req.headers.host)) {
    return false;
  }
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Session-Id');
  res.setHeader('Access-Control-Max-Age', '600');
  return true;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(Object.assign(new Error('Request body too large'), { status: 413, expose: true }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('JSON body must be an object'), { status: 400, expose: true }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400, expose: true }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Resolves the authenticated anonymous session strictly from the `X-Session-Id` header.
 * Never accepts `sessionId` from URL query strings on HTTP endpoints (prevents log leakage).
 * `allowBodyFallback` is reserved strictly for POST /api/v1/sessions/leave (navigator.sendBeacon).
 */
function getSessionFromReq(req, body, { allowBodyFallback = false } = {}) {
  const headerId = req.headers['x-session-id'];
  const raw = typeof headerId === 'string'
    ? headerId.trim()
    : allowBodyFallback && typeof body?.sessionId === 'string'
      ? body.sessionId.trim()
      : '';
  if (!sessionStore.isValidSessionIdFormat(raw)) return null;
  return sessionStore.getSession(raw);
}

async function enforceLimit(req, res, opts) {
  const result = await checkHttpRateLimit(req, res, opts);
  if (!result.allowed) {
    sendJson(res, 429, {
      code: 'RATE_LIMITED',
      error: `Too many requests. Please wait ${result.retryAfterSec}s before trying again.`,
      retryAfterSec: result.retryAfterSec,
    });
    return false;
  }
  return true;
}

async function authenticateWithBruteForceGuard(req, res, allowedRoles) {
  const ip = getClientIp(req);
  const failCheck = await peekCooldown({
    prefix: 'admin_auth_fail:ip',
    identifier: ip,
  });
  if (!failCheck.allowed) {
    res.setHeader('Retry-After', String(failCheck.retryAfterSec));
    const err = new Error(`Too many failed sign-in attempts. Try again in ${failCheck.retryAfterSec}s.`);
    err.status = 429;
    err.expose = true;
    throw err;
  }

  try {
    return await authenticateAdminRequest(req, allowedRoles);
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      const failRl = await consumeRateLimit({
        prefix: 'admin_auth_fail:ip',
        identifier: ip,
        max: config.rateLimits.adminAuthFailPer15Min,
        windowMs: 15 * 60_000,
        enableCooldown: true,
      });
      if (!failRl.allowed) {
        res.setHeader('Retry-After', String(failRl.retryAfterSec));
        const lockErr = new Error(
          `Too many failed sign-in attempts. Try again in ${failRl.retryAfterSec}s.`
        );
        lockErr.status = 429;
        lockErr.expose = true;
        throw lockErr;
      }
    }
    throw err;
  }
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method || 'GET';

  if (!applyCorsHeaders(req, res)) {
    return sendJson(res, 403, { error: 'Origin not allowed.' });
  }
  if (method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  if (
    !(await enforceLimit(req, res, {
      prefix: 'api',
      max: config.rateLimits.apiPerMin,
      windowMs: 60_000,
      enableCooldown: true,
    }))
  ) {
    return;
  }

  // Public Firebase Web config (safe public fields only — no server secrets)
  if (method === 'GET' && pathname === '/api/v1/config/firebase') {
    const pub = getPublicFirebaseConfig();
    if (!pub.projectId || !pub.apiKey) {
      return sendJson(res, 404, { error: 'Firebase client configuration unavailable.' });
    }
    return sendJson(res, 200, pub);
  }

  if (method === 'GET' && pathname === '/api/v1/health') {
    const sandboxDevToolsEnabled =
      config.adapterMode === 'sandbox_test' &&
      (!config.isProduction || process.env.ENABLE_SANDBOX_UI === 'true');
    const publicVideoEnabled =
      !config.isProduction || process.env.ENABLE_PUBLIC_VIDEO === 'true';
    return sendJson(res, 200, {
      ok: true,
      service: 'drift-anonymous-chat',
      time: new Date().toISOString(),
      videoSafety: getVideoSafetyStatus(),
      adultContentCategoryEnabled: config.adultContentCategoryEnabled,
      ageAssuranceMode: config.adapterMode === 'sandbox_test' ? 'sandbox' : 'provider',
      sandboxDevToolsEnabled,
      publicVideoEnabled,
      rateLimitBackend: getRateLimitBackendName(),
      stats: sessionStore.getStats(),
    });
  }

  if (method === 'GET' && pathname === '/api/v1/config/webrtc') {
    return sendJson(res, 200, {
      iceServers: config.iceServers,
      videoSafety: getVideoSafetyStatus(),
    });
  }

  // --- Sessions ---
  if (method === 'POST' && pathname === '/api/v1/sessions/create') {
    if (
      !(await enforceLimit(req, res, {
        prefix: 'session_create_min',
        max: config.rateLimits.sessionCreatePerMin,
        windowMs: 60_000,
      }))
    ) {
      return;
    }
    if (
      !(await enforceLimit(req, res, {
        prefix: 'session_create_hour',
        max: config.rateLimits.sessionCreatePerHour,
        windowMs: 60 * 60_000,
      }))
    ) {
      return;
    }
    const body = await readJsonBody(req);
    if (!body.consentAccepted) {
      return sendJson(res, 400, {
        error: 'You must confirm you are 18+ and accept the Terms & Community Guidelines.',
      });
    }
    const session = sessionStore.createSession({
      preferences: body.preferences,
      consentAccepted: body.consentAccepted,
      clientFingerprintHash: computeClientFingerprint(req),
    });
    if (!session.safety.restricted) {
      sessionStore.enqueuePreVerification(session);
    }
    return sendJson(res, 201, {
      sessionId: session.sessionId,
      session: sessionStore.getPublicSessionView(session),
      aggregate: sessionStore.getStats(),
    });
  }

  if (method === 'POST' && pathname === '/api/v1/sessions/ws-ticket') {
    const body = await readJsonBody(req);
    const session = getSessionFromReq(req, body);
    if (!session) return sendJson(res, 401, { error: 'Valid anonymous session required.' });
    if (
      !(await enforceLimit(req, res, {
        prefix: 'ws_ticket',
        max: config.rateLimits.wsTicketPerMin,
        windowMs: 60_000,
        sessionKey: session.sessionRef,
      }))
    ) {
      return;
    }
    const channel = body.channel === 'signalling' ? 'signalling' : 'chat';
    if (channel === 'signalling' && !sessionStore.isAgeVerifiedValid(session)) {
      return sendJson(res, 403, {
        code: 'AGE_VERIFICATION_REQUIRED',
        error: 'WebRTC signalling requires completed backend age assurance.',
      });
    }
    const issued = sessionStore.issueWsTicket(session.sessionId, channel);
    if (!issued) {
      return sendJson(res, 403, { error: 'Session is restricted and cannot open a socket.' });
    }
    return sendJson(res, 200, issued);
  }

  if (method === 'GET' && pathname === '/api/v1/sessions/status') {
    const session = getSessionFromReq(req);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired.' });
    return sendJson(res, 200, {
      session: sessionStore.getPublicSessionView(session),
      waitEstimateSeconds: estimateWaitSeconds(session),
      aggregate: sessionStore.getStats(),
    });
  }

  if (method === 'POST' && pathname === '/api/v1/sessions/preferences') {
    const body = await readJsonBody(req);
    const session = getSessionFromReq(req, body);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired.' });
    if (session.safety.restricted) {
      return sendJson(res, 403, { error: 'Session is restricted across all communication modes.' });
    }
    session.preferences = sessionStore.sanitizePreferences(body.preferences);
    return sendJson(res, 200, { session: sessionStore.getPublicSessionView(session) });
  }

  // --- Age Assurance ---
  if (method === 'POST' && pathname === '/api/v1/age-assurance/start') {
    const body = await readJsonBody(req);
    const session = getSessionFromReq(req, body);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired.' });
    if (
      !(await enforceLimit(req, res, {
        prefix: 'age_start',
        max: config.rateLimits.ageStartPerMin,
        windowMs: 60_000,
        sessionKey: session.sessionRef,
      }))
    ) {
      return;
    }
    if (session.safety.restricted) {
      return sendJson(res, 403, { error: 'Session is restricted and cannot start verification.' });
    }
    const challenge = startAgeAssurance(session);
    return sendJson(res, 200, {
      challenge,
      session: sessionStore.getPublicSessionView(session),
    });
  }

  if (method === 'POST' && pathname === '/api/v1/age-assurance/callback') {
    const body = await readJsonBody(req);
    const session = getSessionFromReq(req, body);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired.' });
    if (
      !(await enforceLimit(req, res, {
        prefix: 'age_callback',
        max: config.rateLimits.ageCallbackPerMin,
        windowMs: 60_000,
        sessionKey: session.sessionRef,
      }))
    ) {
      return;
    }

    let assertionEnvelope = body.assertion;
    if (!assertionEnvelope && body.sandboxOutcome) {
      if (config.adapterMode !== 'sandbox_test') {
        return sendJson(res, 403, { error: 'Sandbox assertions are disabled.' });
      }
      const allowed = ['verify', 'fail', 'expire', 'tamper_signature', 'mismatch_session'];
      const outcome = allowed.includes(body.sandboxOutcome) ? body.sandboxOutcome : 'fail';
      try {
        assertionEnvelope = buildSandboxSignedAssertion(session, outcome);
      } catch (err) {
        return sendJson(res, 400, {
          error:
            err.message === 'NO_ACTIVE_CHALLENGE'
              ? 'Start an age-assurance check first.'
              : 'Unable to prepare verification assertion.',
        });
      }
    }

    // Explicitly ignores spoofed client flags like body.age_verified
    const result = await validateAndApplyAssertion(session, assertionEnvelope);
    if (!result.ok) {
      return sendJson(res, 403, {
        ok: false,
        status: result.status,
        reason: result.reason,
        session: sessionStore.getPublicSessionView(session),
      });
    }

    let matchResult = null;
    try {
      sessionStore.enqueueEligible(session);
      matchResult = attemptMatch(session);
      if (matchResult) {
        notifyMatchFound(session, matchResult.partner, matchResult.match);
      }
    } catch (err) {
      console.warn('[matchmaking] Post-verification enqueue failed');
    }

    return sendJson(res, 200, {
      ok: true,
      status: result.status,
      event: result.event,
      matched: Boolean(matchResult),
      session: sessionStore.getPublicSessionView(session),
      waitEstimateSeconds: estimateWaitSeconds(session),
      aggregate: sessionStore.getStats(),
    });
  }

  if (method === 'GET' && pathname === '/api/v1/age-assurance/status') {
    const session = getSessionFromReq(req);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired.' });
    return sendJson(res, 200, {
      ageAssurance: sessionStore.getPublicSessionView(session).ageAssurance,
    });
  }

  // --- Matchmaking ---
  if (method === 'POST' && pathname === '/api/v1/matchmaking/join') {
    const body = await readJsonBody(req);
    const session = getSessionFromReq(req, body);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired.' });
    if (
      !(await enforceLimit(req, res, {
        prefix: 'match_join',
        max: config.rateLimits.matchJoinPerMin,
        windowMs: 60_000,
        sessionKey: session.sessionRef,
      }))
    ) {
      return;
    }
    if (session.safety.restricted) {
      return sendJson(res, 403, {
        code: 'SESSION_RESTRICTED',
        error: session.safety.restrictionReason || 'Session is restricted across all modes.',
      });
    }
    if (!sessionStore.isAgeVerifiedValid(session)) {
      return sendJson(res, 403, {
        code: 'AGE_VERIFICATION_REQUIRED',
        error: 'Cannot join eligible matchmaking queue before backend validates adult eligibility (18+).',
      });
    }

    if (body.preferences) {
      session.preferences = sessionStore.sanitizePreferences(body.preferences);
    }

    const existingEnded = sessionStore.endMatch(session.sessionId, { excludePair: true });
    if (existingEnded) {
      notifyPartnerDisconnected(existingEnded, session.sessionId, 'Your partner skipped to a new conversation.');
    }

    session.safety.paused = false;
    session.safety.pausedReason = null;
    sessionStore.enqueueEligible(session);
    const matchResult = attemptMatch(session);
    if (matchResult) {
      notifyMatchFound(session, matchResult.partner, matchResult.match);
    }

    return sendJson(res, 200, {
      matched: Boolean(matchResult),
      session: sessionStore.getPublicSessionView(session),
      waitEstimateSeconds: estimateWaitSeconds(session),
      aggregate: sessionStore.getStats(),
    });
  }

  if (method === 'POST' && pathname === '/api/v1/sessions/leave') {
    const body = await readJsonBody(req).catch(() => ({}));
    const session = getSessionFromReq(req, body, { allowBodyFallback: true });
    if (!session) return sendJson(res, 200, { ok: true });
    if (!session.safety.restricted) {
      const ended = sessionStore.closeSession(session.sessionId, { excludePair: false });
      if (ended) {
        notifyPartnerDisconnected(ended, session.sessionId, 'Stranger disconnected.');
      }
    }
    return sendJson(res, 200, { ok: true, stats: sessionStore.getStats() });
  }

  if (method === 'POST' && pathname === '/api/v1/matchmaking/leave') {
    const body = await readJsonBody(req);
    const session = getSessionFromReq(req, body);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired.' });
    if (body.terminateSession && !session.safety.restricted) {
      const ended = sessionStore.closeSession(session.sessionId, {
        excludePair: Boolean(body.blockPair),
      });
      if (ended) {
        notifyPartnerDisconnected(ended, session.sessionId, 'Stranger disconnected.');
      }
      return sendJson(res, 200, { ok: true, closed: true, stats: sessionStore.getStats() });
    }
    const ended = sessionStore.endMatch(session.sessionId, {
      excludePair: Boolean(body.blockPair),
      durationMs: body.blockPair ? config.retention.restrictionBlockMs : config.repeatMatchExcludeMs,
    });
    if (ended) {
      notifyPartnerDisconnected(ended, session.sessionId, 'Your partner disconnected.');
    }
    sessionStore.removeFromQueues(session);
    return sendJson(res, 200, { session: sessionStore.getPublicSessionView(session), stats: sessionStore.getStats() });
  }

  // --- Reports ---
  if (method === 'POST' && pathname === '/api/v1/reports/create') {
    const body = await readJsonBody(req);
    const session = getSessionFromReq(req, body);
    if (!session) return sendJson(res, 404, { error: 'Valid anonymous session required.' });
    if (
      !(await enforceLimit(req, res, {
        prefix: 'report_create',
        max: config.rateLimits.reportPerMin,
        windowMs: 60_000,
        sessionKey: session.sessionRef,
      }))
    ) {
      return;
    }
    const { report, moderationCase, ended } = await submitUserReport({
      reporterSession: session,
      category: body.category,
      description: body.description,
      endConversation: body.endConversation !== false,
    });
    if (ended) {
      notifyPartnerDisconnected(
        ended,
        session.sessionId,
        'This conversation has been ended for safety review.'
      );
    }
    return sendJson(res, 201, {
      reportId: report.reportId,
      caseId: moderationCase.caseId,
      status: report.status,
      message: 'Report received. Reference ID generated for follow-up.',
      session: sessionStore.getPublicSessionView(session),
    });
  }

  if (method === 'POST' && pathname === '/api/v1/reports/public') {
    if (
      !(await enforceLimit(req, res, {
        prefix: 'public_report',
        max: config.rateLimits.publicReportPerHour,
        windowMs: 60 * 60_000,
      }))
    ) {
      return;
    }
    const body = await readJsonBody(req);
    const cleanDesc = String(body.description || '').trim().slice(0, 1000);
    if (!cleanDesc) {
      return sendJson(res, 400, { error: 'Please include a short description.' });
    }
    const now = new Date().toISOString();
    const reportId = `RPT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const contactEmail = String(body.contactEmail || '').trim().slice(0, 120);
    const category = String(body.category || 'other').slice(0, 60);
    await store.createReport({
      reportId,
      reporterSessionReference: 'PUBLIC_FORM',
      reportedSessionReference: 'GENERAL_ISSUE',
      category,
      description: (contactEmail ? `[Contact: ${contactEmail}] ${cleanDesc}` : cleanDesc).slice(0, 1000),
      communicationMode: 'web',
      status: 'open',
      createdAt: now,
      resolutionNote: '',
      resolvedAt: '',
    });
    await store.recordAuditEvent({
      auditId: `AUD-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
      actionType: 'public_issue_reported',
      actorReference: 'PUBLIC_FORM',
      targetReference: reportId,
      outcome: 'recorded',
      summary: `Public report ${reportId} submitted (${category})`,
      timestamp: now,
    });
    return sendJson(res, 201, {
      reportId,
      status: 'open',
      message: 'Your report has been logged with our grievance & safety queue.',
    });
  }

  // --- Protected Admin & Moderation API ---
  if (pathname.startsWith('/api/v1/admin/')) {
    if (
      !(await enforceLimit(req, res, {
        prefix: 'admin_api',
        max: config.rateLimits.adminPerMin,
        windowMs: 60_000,
      }))
    ) {
      return;
    }
  }

  if (method === 'GET' && pathname === '/api/v1/admin/overview') {
    const adminUser = await authenticateWithBruteForceGuard(req, res, ['admin', 'moderator', 'reviewer']);
    const [cases, reports, safetyEvents, ageEvents, auditEvents] = await Promise.all([
      store.listModerationCases(50),
      store.listReports(50),
      store.listSafetyEvents(50),
      store.listAgeAssuranceEvents(50),
      store.listAuditEvents(80),
    ]);
    return sendJson(res, 200, {
      adminUser,
      metrics: {
        ...sessionStore.getStats(),
        pendingCases: cases.filter((c) => c.status !== 'closed').length,
        escalatedCases: cases.filter((c) => c.status === 'escalated').length,
        openReports: reports.filter((r) => r.status === 'open' || r.status === 'escalated').length,
        verifiedEventsCount: ageEvents.filter((e) => e.eligibilityStatus === 'verified_adult').length,
      },
      sessions: sessionStore.listSessionsForAdmin(),
      cases,
      reports,
      safetyEvents,
      ageEvents,
      auditEvents,
      videoSafety: getVideoSafetyStatus(),
    });
  }

  const caseActionMatch = pathname.match(/^\/api\/v1\/admin\/cases\/([^/]+)\/action$/);
  if (method === 'POST' && caseActionMatch) {
    const caseId = decodeURIComponent(caseActionMatch[1]);
    if (!CASE_ID_RE.test(caseId)) {
      return sendJson(res, 400, { error: 'Invalid case identifier.' });
    }
    const body = await readJsonBody(req);
    const { action, notes = '' } = body;
    const allowedActions = ['claim', 'pause_session', 'restrict_session', 'escalate', 'close'];
    if (!allowedActions.includes(action)) {
      return sendJson(res, 400, { error: 'Unsupported moderation action.' });
    }
    const requiredRoles =
      action === 'restrict_session' || action === 'pause_session'
        ? ['admin', 'moderator']
        : ['admin', 'moderator', 'reviewer'];
    const adminUser = await authenticateWithBruteForceGuard(req, res, requiredRoles);

    const existing = await store.getModerationCase(caseId);
    if (!existing) return sendJson(res, 404, { error: 'Moderation case not found.' });

    const now = new Date().toISOString();
    const targetSession = sessionStore.getSessionByRef(existing.sessionReference);
    let nextStatus = existing.status;
    if (action === 'claim') nextStatus = 'in_review';
    if (action === 'escalate') nextStatus = 'escalated';
    if (action === 'close') nextStatus = 'closed';

    if (targetSession && action === 'pause_session') {
      targetSession.safety.paused = true;
      targetSession.safety.pausedReason = String(notes).slice(0, 300) || 'Paused by moderator for review.';
      notifySession(targetSession.sessionId, {
        type: 'safety_action',
        level: 'high',
        decision: 'pause',
        message: targetSession.safety.pausedReason,
        session: sessionStore.getPublicSessionView(targetSession),
      });
    }
    if (targetSession && action === 'restrict_session') {
      sessionStore.restrictSession(
        targetSession,
        String(notes).slice(0, 300) || `Restricted by moderator (${caseId}) across all communication modes.`
      );
      const ended = sessionStore.endMatch(targetSession.sessionId, { excludePair: true });
      notifySession(targetSession.sessionId, {
        type: 'session_restricted',
        reason: targetSession.safety.restrictionReason,
        session: sessionStore.getPublicSessionView(targetSession),
      });
      notifyPartnerDisconnected(ended, targetSession.sessionId, 'Conversation ended by moderation safety action.');
    }

    const historyEntry = {
      timestamp: now,
      actor: adminUser.email,
      action,
      note: String(notes).trim().slice(0, 500) || `Action: ${action}`,
    };
    const updated = await store.updateModerationCase(caseId, {
      status: nextStatus,
      action,
      assignedReviewer: adminUser.email,
      reviewNotes: String(notes).trim().slice(0, 1500) || existing.reviewNotes,
      decisionHistory: [...(existing.decisionHistory || []), historyEntry],
      updatedAt: now,
      ...(nextStatus === 'closed' ? { closedAt: now } : {}),
    });
    await store.recordAuditEvent({
      auditId: `AUD-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
      actionType: `moderation_${action}`,
      actorReference: adminUser.email,
      targetReference: `${caseId} (${existing.sessionReference})`,
      outcome: 'completed',
      summary: historyEntry.note,
      timestamp: now,
    });
    return sendJson(res, 200, { case: updated });
  }

  const reportResolveMatch = pathname.match(/^\/api\/v1\/admin\/reports\/([^/]+)\/resolve$/);
  if (method === 'POST' && reportResolveMatch) {
    const adminUser = await authenticateWithBruteForceGuard(req, res, ['admin', 'moderator', 'reviewer']);
    const reportId = decodeURIComponent(reportResolveMatch[1]);
    if (!REPORT_ID_RE.test(reportId)) {
      return sendJson(res, 400, { error: 'Invalid report identifier.' });
    }
    const body = await readJsonBody(req);
    const status = body.status || 'resolved';
    const resolutionNote = String(body.resolutionNote || '').trim().slice(0, 500);
    if (!['under_review', 'resolved', 'dismissed', 'escalated'].includes(status)) {
      return sendJson(res, 400, { error: 'Invalid report status.' });
    }
    const now = new Date().toISOString();
    const updated = await store.updateReport(reportId, {
      status,
      resolutionNote,
      resolvedAt: status === 'resolved' || status === 'dismissed' ? now : '',
    });
    if (!updated) return sendJson(res, 404, { error: 'Report not found.' });
    await store.recordAuditEvent({
      auditId: `AUD-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
      actionType: `report_${status}`,
      actorReference: adminUser.email,
      targetReference: reportId,
      outcome: status,
      summary: resolutionNote || `Report marked ${status}`,
      timestamp: now,
    });
    return sendJson(res, 200, { report: updated });
  }

  const restrictMatch = pathname.match(/^\/api\/v1\/admin\/sessions\/([^/]+)\/restrict$/);
  if (method === 'POST' && restrictMatch) {
    const adminUser = await authenticateWithBruteForceGuard(req, res, ['admin', 'moderator']);
    const sessionRef = decodeURIComponent(restrictMatch[1]);
    if (!SESSION_REF_RE.test(sessionRef)) {
      return sendJson(res, 400, { error: 'Invalid session reference.' });
    }
    const body = await readJsonBody(req);
    const target = sessionStore.getSessionByRef(sessionRef);
    if (!target) return sendJson(res, 404, { error: 'Session is no longer active.' });
    const reason = String(body.reason || 'Restricted by moderator').slice(0, 300);
    sessionStore.restrictSession(target, reason);
    const ended = sessionStore.endMatch(target.sessionId, { excludePair: true });
    notifySession(target.sessionId, {
      type: 'session_restricted',
      reason: target.safety.restrictionReason,
      session: sessionStore.getPublicSessionView(target),
    });
    notifyPartnerDisconnected(ended, target.sessionId, 'Conversation ended by moderation safety action.');
    await store.recordAuditEvent({
      auditId: `AUD-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
      actionType: 'admin_restrict_session',
      actorReference: adminUser.email,
      targetReference: sessionRef,
      outcome: 'restricted',
      summary: reason,
      timestamp: new Date().toISOString(),
    });
    return sendJson(res, 200, { ok: true, sessionRef, state: target.state });
  }

  return sendJson(res, 404, { error: 'API route not found.' });
}

function serveStatic(req, res, pathname) {
  const safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(PUBLIC_DIR, safePath === '/' ? 'index.html' : safePath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(PUBLIC_DIR, 'index.html');
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const content = fs.readFileSync(filePath);
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': content.length,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
  });
  res.end(content);
}

const server = http.createServer(async (req, res) => {
  setSecurityHeaders(req, res);
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    serveStatic(req, res, url.pathname);
  } catch (err) {
    const status = typeof err.status === 'number' ? err.status : 500;
    const requestId = crypto.randomBytes(4).toString('hex');
    if (status >= 500) {
      // Log minimal safe context; never dump raw headers, tokens, or credentials
      console.error(`[server] err=${requestId} status=${status} path=${url.pathname}`);
    }
    if (!res.headersSent) {
      sendJson(res, status, {
        ...(err.code && (err.expose || status < 500) ? { code: err.code } : {}),
        error: err.expose || status < 500 ? err.message : 'Internal server error.',
        ...(status >= 500 ? { requestId } : {}),
      });
    }
  }
});

function rejectWsUpgrade(socket, statusLine, message) {
  socket.write(
    `HTTP/1.1 ${statusLine}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${message}`
  );
  socket.destroy();
}

server.on('upgrade', async (req, socket) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const origin = req.headers.origin;
    // Prevent Cross-Site WebSocket Hijacking (CSWSH)
    if (origin && !isOriginAllowed(origin, req.headers.host)) {
      return rejectWsUpgrade(socket, '403 Forbidden', 'Origin not allowed');
    }

    const ip = getClientIp(req);
    const rl = await consumeRateLimit({
      prefix: 'ws_upgrade:ip',
      identifier: ip,
      max: config.rateLimits.wsUpgradePerMin,
      windowMs: 60_000,
      enableCooldown: true,
    });
    if (!rl.allowed) {
      return rejectWsUpgrade(socket, '429 Too Many Requests', 'Rate limit exceeded');
    }

    const expectedChannel =
      url.pathname === '/ws/chat'
        ? 'chat'
        : url.pathname === '/ws/signalling'
          ? 'signalling'
          : null;
    if (!expectedChannel) {
      return rejectWsUpgrade(socket, '404 Not Found', 'Unknown WebSocket endpoint');
    }

    // Prefer single-use short-lived ticket so raw sessionId never appears in URL logs.
    // Fallback to X-Session-Id header only (for non-browser clients). Query `?sessionId=` is rejected.
    const ticket = url.searchParams.get('ticket') || '';
    let sessionId = '';
    if (ticket) {
      sessionId = sessionStore.consumeWsTicket(ticket, expectedChannel) || '';
    } else if (typeof req.headers['x-session-id'] === 'string') {
      sessionId = req.headers['x-session-id'].trim();
    }

    if (!sessionStore.isValidSessionIdFormat(sessionId) || !sessionStore.getSession(sessionId)) {
      return rejectWsUpgrade(socket, '401 Unauthorized', 'Valid WebSocket ticket or session required');
    }

    const ws = acceptWebSocketUpgrade(req, socket, {
      maxPayload: expectedChannel === 'chat' ? 32 * 1024 : 64 * 1024,
    });
    if (!ws) return;

    if (expectedChannel === 'chat') {
      attachChatWebSocket(ws, sessionId);
    } else {
      attachSignallingWebSocket(ws, sessionId);
    }
  } catch {
    socket.destroy();
  }
});

server.listen(config.port, config.host, () => {
  console.log(`Drift server (${config.env}) running at http://localhost:${config.port}`);
});
