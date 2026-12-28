import crypto from 'node:crypto';
import { store } from '../repositories/firestoreStore.js';
import { sessionStore } from './sessionStore.js';

export const REPORT_CATEGORIES = new Set([
  'suspected_minor',
  'sexual_harassment',
  'nudity_or_prohibited',
  'threats',
  'hate_speech',
  'grooming_or_exploitation',
  'spam',
  'other',
]);

const HIGH_SEVERITY_CATEGORIES = new Set(['suspected_minor', 'grooming_or_exploitation', 'threats']);
const MEDIUM_SEVERITY_CATEGORIES = new Set(['sexual_harassment', 'nudity_or_prohibited', 'hate_speech']);

// Configurable repeat-report escalation threshold (distinct reporters against the same sessionRef)
export const REPEAT_REPORT_ESCALATION_THRESHOLD = Number(process.env.REPORT_ESCALATION_THRESHOLD || 2);

// In-memory recent duplicate & abuse tracker (keyed by opaque sessionRef, never raw identity)
const duplicatePairs = new Map(); // "reporterRef:reportedRef:category" -> expiresAtMs
const distinctReportersByTarget = new Map(); // reportedRef -> Set(reporterRef)

export function resetReportTrackerForTests() {
  duplicatePairs.clear();
  distinctReportersByTarget.clear();
}

export async function submitUserReport({
  reporterSession,
  category,
  description,
  endConversation = true,
}) {
  if (!reporterSession || !reporterSession.sessionRef) {
    const err = new Error('Valid anonymous session required.');
    err.status = 401;
    err.expose = true;
    throw err;
  }

  if (typeof category !== 'string' || !REPORT_CATEGORIES.has(category)) {
    const err = new Error('Invalid or missing report category.');
    err.status = 400;
    err.expose = true;
    throw err;
  }

  const cleanDesc = typeof description === 'string' ? description.trim().slice(0, 1000) : '';
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();

  const match = sessionStore.getActiveMatchForSession(reporterSession.sessionId);
  const partner = sessionStore.getPartnerSession(reporterSession.sessionId);
  const reportedSessionRef = partner ? partner.sessionRef : 'UNLINKED_SESSION';

  // Suppress duplicate report spam from same reporter against same target + category within 10 minutes
  const dupKey = `${reporterSession.sessionRef}:${reportedSessionRef}:${category}`;
  const prevDupExp = duplicatePairs.get(dupKey);
  if (partner && prevDupExp && nowMs < prevDupExp) {
    const err = new Error('A duplicate report for this conversation was already submitted.');
    err.status = 409;
    err.code = 'DUPLICATE_REPORT';
    err.expose = true;
    throw err;
  }
  duplicatePairs.set(dupKey, nowMs + 10 * 60_000);

  // Track distinct reporters for automatic repeated-abuse escalation
  let targetReporterCount = 1;
  if (partner) {
    let set = distinctReportersByTarget.get(reportedSessionRef);
    if (!set) {
      set = new Set();
      distinctReportersByTarget.set(reportedSessionRef, set);
    }
    set.add(reporterSession.sessionRef);
    targetReporterCount = set.size;
  }

  const reportId = `RPT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const isChildSafety =
    category === 'suspected_minor' || category === 'grooming_or_exploitation';
  const thresholdEscalated = partner && targetReporterCount >= REPEAT_REPORT_ESCALATION_THRESHOLD;
  const isEscalated = isChildSafety || thresholdEscalated;

  const severity = isChildSafety
    ? 'critical'
    : thresholdEscalated || HIGH_SEVERITY_CATEGORIES.has(category)
      ? 'high'
      : MEDIUM_SEVERITY_CATEGORIES.has(category)
        ? 'medium'
        : 'low';

  const report = {
    reportId,
    reporterSessionReference: reporterSession.sessionRef,
    reportedSessionReference: reportedSessionRef,
    category,
    description: cleanDesc,
    communicationMode: match ? match.mode : reporterSession.preferences.mode,
    status: isEscalated ? 'escalated' : 'open',
    createdAt: now,
    resolutionNote: '',
    resolvedAt: '',
  };

  await store.createReport(report);

  // Exclude pair immediately from future matching (24h)
  if (partner) {
    sessionStore.excludePair(reporterSession.sessionId, partner.sessionId, 24 * 60 * 60 * 1000);
  }

  // Create moderation case for human review
  const caseId = `CAS-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const escalationReason = isChildSafety
    ? 'Critical child-safety category'
    : thresholdEscalated
      ? `Reached repeat-report threshold (${targetReporterCount} distinct reporters)`
      : `Report category: ${category}`;

  const moderationCase = {
    caseId,
    eventReference: reportId,
    sessionReference: reportedSessionRef,
    category,
    severity,
    status: isEscalated ? 'escalated' : 'pending',
    assignedReviewer: '',
    action: isEscalated ? 'pause_and_escalate' : 'review_pending',
    reviewNotes: cleanDesc ? `${escalationReason}. Note: ${cleanDesc.slice(0, 240)}` : escalationReason,
    decisionHistory: [
      {
        timestamp: now,
        actor: 'system:reporting_service',
        action: isEscalated ? 'case_escalated' : 'case_opened',
        note: `Opened from report ${reportId} (${category}; ${escalationReason})`,
      },
    ],
    createdAt: now,
    updatedAt: now,
    closedAt: '',
  };
  await store.createModerationCase(moderationCase);

  await store.recordAuditEvent({
    auditId: `AUD-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
    actionType: isEscalated ? 'report_escalated' : 'report_submitted',
    actorReference: reporterSession.sessionRef,
    targetReference: reportedSessionRef,
    outcome: isEscalated ? 'escalated' : 'recorded',
    summary: `Report ${reportId} (${category}) -> case ${caseId}`,
    timestamp: now,
  });

  // For critical child-safety OR threshold-escalated repeat abuse, immediately suspend reported session cross-mode
  if (partner && isEscalated) {
    sessionStore.restrictSession(
      partner,
      `Paused & restricted pending human review of report ${reportId} (${escalationReason})`
    );
  }

  let ended = null;
  if (endConversation || isEscalated) {
    ended = sessionStore.endMatch(reporterSession.sessionId, {
      excludePair: true,
      durationMs: 24 * 60 * 60 * 1000,
    });
  }

  return { report, moderationCase, ended, escalated: isEscalated, targetReporterCount };
}
