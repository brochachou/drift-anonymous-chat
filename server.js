import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { config, ROOT_DIR } from './server/config.js';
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
import { acceptWebSocketUpgrade } from './server/websocket/wsServer.js';
import {
  attachChatWebSocket,
  notifyMatchFound,
  notifyPartnerDisconnected,
  notifySession,
} from './server/websocket/chatHandler.js';
import { attachSignallingWebSocket } from './server/websocket/signallingHandler.js';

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

// Sliding-window rate limiter
const rateBuckets = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, entry] of rateBuckets.entries()) {
    if (now > entry.resetAt) rateBuckets.delete(k);
  }
}, 60_000).unref?.();

function checkRateLimit(req, prefix, max = 100, windowMs = 60_000) {
  const ip =
    (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() ||
    req.socket?.remoteAddress ||
    'unknown';
  const key = `${prefix}:${ip}`;
  const now = Date.now();
  let entry = rateBuckets.get(key);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + windowMs };
    rateBuckets.set(key, entry);
  }
  entry.count += 1;
  return entry.count <= max;
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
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
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function getSessionFromReq(req, url, body) {
  const sessionId =
    req.headers['x-session-id'] ||
    (body && body.sessionId) ||
    url.searchParams.get('sessionId');
  if (typeof sessionId !== 'string') return null;
  return sessionStore.getSession(sessionId);
}

function hashClientKey(req) {
  const ip =
    (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() ||
    req.socket?.remoteAddress ||
    'unknown';
  const ua = (req.headers['user-agent'] || '').toString();
  return crypto.createHash('sha256').update(`${ip}|${ua}`).digest('hex').slice(0, 32);
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method || 'GET';

  if (!checkRateLimit(req, 'api', 180, 60_000)) {
    return sendJson(res, 429, { error: 'Too many requests. Please slow down.' });
  }

  // Public Firebase config (safe client config only — no secrets)
  if (method === 'GET' && pathname === '/api/v1/config/firebase') {
    const cfgPath = path.join(ROOT_DIR, 'firebase-applet-config.json');
    if (!fs.existsSync(cfgPath)) return sendJson(res, 404, { error: 'Firebase config not found.' });
    return sendJson(res, 200, JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
  }

  if (method === 'GET' && pathname === '/api/v1/health') {
    return sendJson(res, 200, {
      ok: true,
      service: 'drift-anonymous-chat',
      time: new Date().toISOString(),
      videoSafety: getVideoSafetyStatus(),
      adultContentCategoryEnabled: config.adultContentCategoryEnabled,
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
    if (!checkRateLimit(req, 'create_session', 40, 60_000)) {
      return sendJson(res, 429, { error: 'Session creation rate limit reached.' });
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
      clientFingerprintHash: hashClientKey(req),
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

  if (method === 'GET' && pathname === '/api/v1/sessions/status') {
    const session = getSessionFromReq(req, url);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired.' });
    return sendJson(res, 200, {
      session: sessionStore.getPublicSessionView(session),
      waitEstimateSeconds: estimateWaitSeconds(session),
      aggregate: sessionStore.getStats(),
    });
  }

  if (method === 'POST' && pathname === '/api/v1/sessions/preferences') {
    const body = await readJsonBody(req);
    const session = getSessionFromReq(req, url, body);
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
    const session = getSessionFromReq(req, url, body);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired.' });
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
    const session = getSessionFromReq(req, url, body);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired.' });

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
              : err.message,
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
      console.warn('[matchmaking] Post-verification enqueue failed:', err.message);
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
    const session = getSessionFromReq(req, url);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired.' });
    return sendJson(res, 200, {
      ageAssurance: sessionStore.getPublicSessionView(session).ageAssurance,
    });
  }

  // --- Matchmaking ---
  if (method === 'POST' && pathname === '/api/v1/matchmaking/join') {
    const body = await readJsonBody(req);
    const session = getSessionFromReq(req, url, body);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired.' });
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
    const session = getSessionFromReq(req, url, body);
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
    const session = getSessionFromReq(req, url, body);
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
      durationMs: body.blockPair ? 24 * 60 * 60 * 1000 : config.repeatMatchExcludeMs,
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
    const session = getSessionFromReq(req, url, body);
    if (!session) return sendJson(res, 404, { error: 'Valid anonymous session required.' });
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
  if (method === 'GET' && pathname === '/api/v1/admin/overview') {
    const adminUser = await authenticateAdminRequest(req);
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
    const adminUser = await authenticateAdminRequest(req);
    const caseId = decodeURIComponent(caseActionMatch[1]);
    const body = await readJsonBody(req);
    const { action, notes = '' } = body;
    const allowedActions = ['claim', 'pause_session', 'restrict_session', 'escalate', 'close'];
    if (!allowedActions.includes(action)) {
      return sendJson(res, 400, { error: 'Unsupported moderation action.' });
    }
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
      targetSession.safety.pausedReason = notes || 'Paused by moderator for review.';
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
        notes || `Restricted by moderator (${caseId}) across all communication modes.`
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
    const adminUser = await authenticateAdminRequest(req);
    const reportId = decodeURIComponent(reportResolveMatch[1]);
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
    const adminUser = await authenticateAdminRequest(req);
    if (!['admin', 'moderator'].includes(adminUser.role)) {
      return sendJson(res, 403, { error: 'Insufficient role privileges.' });
    }
    const sessionRef = decodeURIComponent(restrictMatch[1]);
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
  setSecurityHeaders(res);
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    serveStatic(req, res, url.pathname);
  } catch (err) {
    console.error('[server] Error:', err.message);
    if (!res.headersSent) {
      sendJson(res, err.status || 500, {
        error: err.message || 'Internal server error',
      });
    }
  }
});

server.on('upgrade', (req, socket) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const sessionId = url.searchParams.get('sessionId') || '';

    if (url.pathname === '/ws/chat') {
      const ws = acceptWebSocketUpgrade(req, socket, { maxPayload: 32 * 1024 });
      if (ws) attachChatWebSocket(ws, sessionId);
    } else if (url.pathname === '/ws/signalling') {
      const ws = acceptWebSocketUpgrade(req, socket, { maxPayload: 64 * 1024 });
      if (ws) attachSignallingWebSocket(ws, sessionId);
    } else {
      socket.destroy();
    }
  } catch {
    socket.destroy();
  }
});

server.listen(config.port, config.host, () => {
  console.log(`Drift server running at http://localhost:${config.port}`);
});
