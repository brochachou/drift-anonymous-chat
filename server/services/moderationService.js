import crypto from 'node:crypto';
import { store } from '../repositories/firestoreStore.js';
import { sessionStore } from './sessionStore.js';

const REPORT_CATEGORIES = new Set([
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

export async function submitUserReport({
  reporterSession,
  category,
  description,
  endConversation = true,
}) {
  const cleanCategory = REPORT_CATEGORIES.has(category) ? category : 'other';
  const cleanDesc = typeof description === 'string' ? description.trim().slice(0, 1000) : '';
  const now = new Date().toISOString();

  const match = sessionStore.getActiveMatchForSession(reporterSession.sessionId);
  const partner = sessionStore.getPartnerSession(reporterSession.sessionId);
  const reportedSessionRef = partner ? partner.sessionRef : 'UNLINKED_SESSION';

  const reportId = `RPT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const isCritical =
    cleanCategory === 'suspected_minor' || cleanCategory === 'grooming_or_exploitation';
  const severity = isCritical
    ? 'critical'
    : HIGH_SEVERITY_CATEGORIES.has(cleanCategory)
      ? 'high'
      : MEDIUM_SEVERITY_CATEGORIES.has(cleanCategory)
        ? 'medium'
        : 'low';

  const report = {
    reportId,
    reporterSessionReference: reporterSession.sessionRef,
    reportedSessionReference: reportedSessionRef,
    category: cleanCategory,
    description: cleanDesc,
    communicationMode: match ? match.mode : reporterSession.preferences.mode,
    status: isCritical ? 'escalated' : 'open',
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
  const moderationCase = {
    caseId,
    eventReference: reportId,
    sessionReference: reportedSessionRef,
    category: cleanCategory,
    severity,
    status: isCritical ? 'escalated' : 'pending',
    assignedReviewer: '',
    action: isCritical ? 'pause_and_escalate' : 'review_pending',
    reviewNotes: cleanDesc ? `Report submitted: ${cleanDesc.slice(0, 240)}` : `Report category: ${cleanCategory}`,
    decisionHistory: [
      {
        timestamp: now,
        actor: 'system:reporting_service',
        action: 'case_opened',
        note: `Opened from user report ${reportId} (${cleanCategory})`,
      },
    ],
    createdAt: now,
    updatedAt: now,
    closedAt: '',
  };
  await store.createModerationCase(moderationCase);

  await store.recordAuditEvent({
    auditId: `AUD-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
    actionType: 'report_submitted',
    actorReference: reporterSession.sessionRef,
    targetReference: reportedSessionRef,
    outcome: isCritical ? 'escalated' : 'recorded',
    summary: `Report ${reportId} (${cleanCategory}) -> case ${caseId}`,
    timestamp: now,
  });

  // For critical suspected-minor/exploitation reports, immediately suspend reported session cross-mode
  if (partner && isCritical) {
    sessionStore.restrictSession(
      partner,
      `Paused & restricted pending human review of report ${reportId}`
    );
  }

  let ended = null;
  if (endConversation || isCritical) {
    ended = sessionStore.endMatch(reporterSession.sessionId, {
      excludePair: true,
      durationMs: 24 * 60 * 60 * 1000,
    });
  }

  return { report, moderationCase, ended };
}
