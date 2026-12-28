import { sessionStore, SESSION_STATES } from './sessionStore.js';

/**
 * Mutual preference-based matchmaking engine (PRD §5).
 * Enforces hard constraints BEFORE scoring and never silently broadens preferences.
 *
 * Weights (PRD §5.4):
 *  - Mutual preference compatibility: 35%
 *  - Conversation intention:          25%
 *  - Shared interests:                15%
 *  - Language compatibility:          10%
 *  - Communication mode:              10%
 *  - Other communication preferences:  5%
 */

function acceptsIdentity(seeking, partnerIdentity) {
  if (seeking === 'any') return true;
  if (seeking === 'women') return partnerIdentity === 'woman';
  if (seeking === 'men') return partnerIdentity === 'man';
  return false;
}

function resolveMutualMode(modeA, modeB) {
  if (modeA === 'either' && modeB === 'either') return 'text';
  if (modeA === 'either') return modeB;
  if (modeB === 'either') return modeA;
  return modeA === modeB ? modeA : null;
}

export function checkHardConstraints(sessionA, sessionB) {
  if (!sessionA || !sessionB || sessionA.sessionId === sessionB.sessionId) {
    return { ok: false, reason: 'same_session' };
  }
  // 1. Both verified adults with unexpired assertion
  if (!sessionStore.isAgeVerifiedValid(sessionA) || !sessionStore.isAgeVerifiedValid(sessionB)) {
    return { ok: false, reason: 'unverified_participant' };
  }
  // 2. Neither restricted or paused
  if (
    sessionA.safety.restricted ||
    sessionB.safety.restricted ||
    sessionA.safety.paused ||
    sessionB.safety.paused
  ) {
    return { ok: false, reason: 'restricted_participant' };
  }
  // 3. Both available in Queue B
  if (
    sessionA.state !== SESSION_STATES.MATCHMAKING_ELIGIBLE ||
    sessionB.state !== SESSION_STATES.MATCHMAKING_ELIGIBLE
  ) {
    return { ok: false, reason: 'unavailable' };
  }
  // 4. Repeat-match exclusion
  if (sessionStore.isPairExcluded(sessionA.sessionId, sessionB.sessionId)) {
    return { ok: false, reason: 'recently_paired' };
  }
  // 5. Mutual communication mode compatibility
  const resolvedMode = resolveMutualMode(sessionA.preferences.mode, sessionB.preferences.mode);
  if (!resolvedMode) {
    return { ok: false, reason: 'incompatible_mode' };
  }
  // 6. Mutual gender matching preferences (never inferred from face/voice; never broadened)
  const aAcceptsB = acceptsIdentity(sessionA.preferences.seeking, sessionB.preferences.identity);
  const bAcceptsA = acceptsIdentity(sessionB.preferences.seeking, sessionA.preferences.identity);
  if (!aAcceptsB || !bAcceptsA) {
    return { ok: false, reason: 'incompatible_preference' };
  }

  return { ok: true, resolvedMode };
}

export function computeCompatibilityScore(sessionA, sessionB, resolvedMode) {
  const pA = sessionA.preferences;
  const pB = sessionB.preferences;

  // Mutual preference compatibility (35%)
  const exactSeeking = pA.seeking !== 'any' && pB.seeking !== 'any' ? 35 : 28;

  // Conversation intention (25%)
  const intentionScore =
    pA.intention === pB.intention
      ? 25
      : pA.intention === 'general' || pB.intention === 'general'
        ? 12
        : 4;

  // Shared interests (15%)
  const setA = new Set(pA.interests);
  const sharedCount = pB.interests.filter((i) => setA.has(i)).length;
  const interestScore = Math.min(15, sharedCount * 5);

  // Language compatibility (10%)
  const langScore = pA.language === pB.language ? 10 : 0;

  // Communication mode (10%)
  const modeScore = pA.mode === pB.mode ? 10 : 7;

  // Other communication preferences + fairness wait boost (5%)
  const waitA = sessionA.queue.enteredAtMs ? (Date.now() - sessionA.queue.enteredAtMs) / 1000 : 0;
  const waitB = sessionB.queue.enteredAtMs ? (Date.now() - sessionB.queue.enteredAtMs) / 1000 : 0;
  const fairnessBoost = Math.min(5, Math.floor((waitA + waitB) / 20));

  return {
    total: exactSeeking + intentionScore + interestScore + langScore + modeScore + fairnessBoost,
    resolvedMode,
    sharedInterests: pB.interests.filter((i) => setA.has(i)),
  };
}

/**
 * Attempts to find the highest-scoring mutually compatible verified adult partner
 * for `targetSession` strictly within Queue B.
 */
export function attemptMatch(targetSession) {
  if (!sessionStore.isAgeVerifiedValid(targetSession)) {
    return null;
  }
  if (targetSession.state !== SESSION_STATES.MATCHMAKING_ELIGIBLE) {
    return null;
  }

  let bestCandidate = null;
  let bestScore = -1;
  let bestMode = 'text';

  for (const candidateId of sessionStore.eligibleQueue) {
    if (candidateId === targetSession.sessionId) continue;
    const candidate = sessionStore.getSession(candidateId);
    if (!candidate) continue;

    const hard = checkHardConstraints(targetSession, candidate);
    if (!hard.ok) continue;

    const score = computeCompatibilityScore(targetSession, candidate, hard.resolvedMode);
    if (score.total > bestScore) {
      bestScore = score.total;
      bestCandidate = candidate;
      bestMode = hard.resolvedMode;
    }
  }

  if (!bestCandidate) return null;

  const match = sessionStore.createMatch(targetSession, bestCandidate, bestMode);
  return {
    match,
    partner: bestCandidate,
    compatibilityScore: bestScore,
  };
}

export function estimateWaitSeconds(session) {
  if (!sessionStore.isAgeVerifiedValid(session)) return null;
  const compatibleCount = Array.from(sessionStore.eligibleQueue)
    .map((id) => sessionStore.getSession(id))
    .filter((c) => c && c.sessionId !== session.sessionId && checkHardConstraints(session, c).ok)
    .length;

  if (compatibleCount > 0) return 2;
  const queueSize = sessionStore.eligibleQueue.size;
  return queueSize <= 1 ? 45 : 25;
}
