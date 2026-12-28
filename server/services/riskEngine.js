import crypto from 'node:crypto';
import { store } from '../repositories/firestoreStore.js';
import { sessionStore } from './sessionStore.js';

/**
 * Central Risk Decision Engine (PRD §8.1–8.2).
 * Translates text/video/report signals into enforceable backend decisions.
 *
 * Does NOT persist full raw message transcripts by default (privacy-by-design).
 */
export async function evaluateAndAct({ session, signal, source, eventType }) {
  const now = new Date().toISOString();
  let decision = 'continue';
  let reviewStatus = 'auto_cleared';

  if (signal.riskLevel === 'medium') {
    session.safety.warningCount += 1;
    if (session.safety.warningCount >= 3) {
      decision = 'pause';
      reviewStatus = 'pending_review';
      session.safety.riskLevel = 'high';
      session.safety.paused = true;
      session.safety.pausedReason =
        'Repeated safety warnings triggered an automatic pause pending human review.';
    } else {
      decision = 'monitor';
      reviewStatus = 'auto_cleared';
      if (session.safety.riskLevel === 'low') {
        session.safety.riskLevel = 'medium';
      }
    }
  } else if (signal.riskLevel === 'high') {
    decision = 'pause';
    reviewStatus = 'pending_review';
    session.safety.riskLevel = 'high';
    session.safety.warningCount += 1;
    session.safety.paused = true;
    session.safety.pausedReason =
      'Message paused by automated safety review. A moderator may review this event.';
  } else if (signal.riskLevel === 'critical') {
    decision = 'disconnect_and_restrict';
    reviewStatus = 'escalated';
    sessionStore.restrictSession(
      session,
      signal.childSafetySignal
        ? 'Immediate safety suspension due to credible minor-safety risk signal (applies across text and video modes).'
        : 'Immediate safety suspension due to critical policy violation signal.'
    );
  }

  // Only persist non-low events to Firestore to keep storage minimized & free-tier friendly
  let safetyEvent = null;
  let moderationCase = null;

  if (signal.riskLevel !== 'low') {
    safetyEvent = {
      eventId: `SEV-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
      sessionReference: session.sessionRef,
      eventType: eventType || 'message_safety_signal',
      riskLevel: signal.riskLevel,
      detectionSource: source || signal.source || 'risk_engine',
      decision,
      reasons: signal.reasons || [],
      timestamp: now,
      reviewStatus,
    };

    try {
      await store.recordSafetyEvent(safetyEvent);
    } catch (err) {
      console.error('[risk-engine] Failed to record safety event:', err.message);
    }

    if (signal.riskLevel === 'high' || signal.riskLevel === 'critical' || decision === 'pause') {
      moderationCase = {
        caseId: `CAS-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
        eventReference: safetyEvent.eventId,
        sessionReference: session.sessionRef,
        category: signal.childSafetySignal
          ? 'suspected_minor_or_grooming'
          : (signal.reasons && signal.reasons[0]) || 'safety_violation',
        severity: decision === 'pause' && signal.riskLevel === 'medium' ? 'high' : signal.riskLevel,
        status: signal.riskLevel === 'critical' ? 'escalated' : 'pending',
        assignedReviewer: '',
        action: decision,
        reviewNotes: signal.childSafetySignal
          ? 'Auto-escalated credible child-safety signal. No raw conversation transcript stored by default.'
          : decision === 'pause' && signal.riskLevel === 'medium'
            ? 'Auto-paused after repeated medium-risk safety warnings.'
            : 'Auto-created from high-risk safety signal for human review.',
        decisionHistory: [
          {
            timestamp: now,
            actor: 'system:risk_engine',
            action: decision,
            note: `Risk level ${signal.riskLevel} (${(signal.reasons || []).join(', ')})`,
          },
        ],
        createdAt: now,
        updatedAt: now,
        closedAt: '',
      };

      try {
        await store.createModerationCase(moderationCase);
        await store.recordAuditEvent({
          auditId: `AUD-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
          actionType: `auto_${decision}`,
          actorReference: 'system:risk_engine',
          targetReference: session.sessionRef,
          outcome: 'enforced',
          summary: `${signal.riskLevel.toUpperCase()} safety event ${safetyEvent.eventId} -> case ${moderationCase.caseId}`,
          timestamp: now,
        });
      } catch (err) {
        console.error('[risk-engine] Failed to persist moderation case/audit:', err.message);
      }
    }
  }

  return { decision, safetyEvent, moderationCase };
}
