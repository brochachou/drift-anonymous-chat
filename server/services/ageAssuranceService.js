import crypto from 'node:crypto';
import { AGE_ASSURANCE_SECRET, config } from '../config.js';
import { store } from '../repositories/firestoreStore.js';
import { SESSION_STATES, sessionStore } from './sessionStore.js';

/**
 * Queue-first anonymous age assurance provider abstraction (PRD §3).
 *
 * IMPORTANT: The built-in `sandbox_test` adapter signs local test assertions with
 * HMAC-SHA256 to exercise the full cryptographic verification, expiry, replay,
 * and session-binding backend flow. It does NOT perform real government ID,
 * bank, DigiLocker, or biometric age verification. Swap this adapter for a
 * legally reviewed third-party specialist provider before public launch.
 */
function signAssertionPayload(payload) {
  const canonical = JSON.stringify({
    sessionRef: payload.sessionRef,
    nonce: payload.nonce,
    providerReference: payload.providerReference,
    adultEligible: payload.adultEligible,
    method: payload.method,
    assuranceLevel: payload.assuranceLevel,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
  });
  return crypto.createHmac('sha256', AGE_ASSURANCE_SECRET).update(canonical).digest('hex');
}

function constantTimeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function startAgeAssurance(session) {
  if (session.safety.restricted) {
    throw new Error('SESSION_RESTRICTED');
  }

  // Ensure session is inside Queue A while waiting
  if (!sessionStore.isAgeVerifiedValid(session)) {
    sessionStore.enqueuePreVerification(session);
  }

  const now = Date.now();
  const challengeId = `CHG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const nonce = crypto.randomBytes(16).toString('hex');

  session.ageAssurance.status = 'in_progress';
  session.ageAssurance.challengeId = challengeId;
  session.ageAssurance.challengeNonce = nonce;
  session.ageAssurance.challengeExpiresAtMs = now + config.challengeTtlMs;
  session.ageAssurance.lastFailureReason = null;

  sessionStore.transition(session, SESSION_STATES.AGE_ASSURANCE_PENDING);

  return {
    challengeId,
    providerReference: `SANDBOX-AGE-${challengeId.slice(4)}`,
    adapterMode: config.adapterMode,
    expiresAt: new Date(session.ageAssurance.challengeExpiresAtMs).toISOString(),
    disclosure:
      'Local Sandbox Test Adapter active. This simulates a signed third-party adult-eligibility assertion and does NOT verify real government ID or biometrics.',
  };
}

/**
 * Generates a signed assertion packet (simulating a specialist third-party provider callback).
 * Supports outcome modes strictly for verifying PRD acceptance criteria:
 *  - 'verify' (valid 18+ signed assertion)
 *  - 'fail' (underage / verification failed)
 *  - 'expire' (expired assertion timestamp)
 *  - 'tamper_signature' (corrupted cryptographic signature)
 *  - 'mismatch_session' (assertion bound to a different sessionRef)
 */
export function buildSandboxSignedAssertion(session, outcome = 'verify') {
  if (!session.ageAssurance.challengeId || !session.ageAssurance.challengeNonce) {
    throw new Error('NO_ACTIVE_CHALLENGE');
  }
  const now = Date.now();
  const expiresAtMs =
    outcome === 'expire' ? now - 60_000 : now + config.ageVerificationTtlMs;

  const payload = {
    sessionRef:
      outcome === 'mismatch_session'
        ? `SES-OTHER-${crypto.randomBytes(3).toString('hex').toUpperCase()}`
        : session.sessionRef,
    nonce: session.ageAssurance.challengeNonce,
    providerReference: `PRV-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
    adultEligible: outcome !== 'fail',
    method: 'sandbox_signed_assertion_token',
    assuranceLevel: outcome === 'fail' ? 'none' : 'test_simulated_18plus',
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
  };

  let signature = signAssertionPayload(payload);
  if (outcome === 'tamper_signature') {
    signature = signature.slice(0, -4) + 'dead';
  }

  return { payload, signature };
}

/**
 * Strictly validates an incoming provider assertion on the backend.
 * Client-side flags like { age_verified: true } are completely ignored.
 */
export async function validateAndApplyAssertion(session, assertionEnvelope) {
  const now = Date.now();
  const payload = assertionEnvelope?.payload;
  const signature = assertionEnvelope?.signature;

  const reject = async (status, reason, providerRef = 'UNVERIFIED', { preservePending = false } = {}) => {
    session.ageAssurance.verified = false;
    session.ageAssurance.status = status;
    session.ageAssurance.lastFailureReason = reason;
    if (!preservePending) {
      sessionStore.removeFromQueues(session);
      session.ageAssurance.challengeNonce = null;
      session.ageAssurance.challengeExpiresAtMs = null;
      if (!session.safety.restricted) {
        session.state = SESSION_STATES.PRE_VERIFICATION_QUEUED;
      }
    }

    const event = {
      eventId: `AAE-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
      sessionReference: session.sessionRef,
      providerReference: providerRef,
      adapterMode: config.adapterMode,
      eligibilityStatus: status,
      verificationMethod: payload?.method || 'unknown',
      assuranceLevel: 'none',
      verifiedAt: new Date(now).toISOString(),
      expiresAt: payload?.expiresAt || '',
      signatureRef: typeof signature === 'string' ? signature.slice(0, 16) : 'missing',
    };
    try {
      await store.recordAgeAssuranceEvent(event);
    } catch (err) {
      console.error('[age-assurance] Failed to persist rejection event');
    }
    return { ok: false, status, reason, event };
  };

  if (!payload || typeof payload !== 'object' || typeof signature !== 'string') {
    return reject(
      'invalid_signature',
      'Missing assertion payload or cryptographic signature.',
      'UNVERIFIED',
      { preservePending: session.state === SESSION_STATES.AGE_ASSURANCE_PENDING }
    );
  }

  if (session.safety.restricted) {
    return reject('failed', 'Session is restricted and cannot complete age assurance.');
  }

  // 1. Verify HMAC-SHA256 signature integrity
  const expectedSig = signAssertionPayload(payload);
  if (!constantTimeHexEqual(signature, expectedSig)) {
    return reject(
      'invalid_signature',
      'Assertion signature validation failed. Untrusted or tampered proof rejected.',
      payload.providerReference
    );
  }

  // 2. Verify binding to this exact anonymous session
  if (payload.sessionRef !== session.sessionRef) {
    return reject(
      'session_mismatch',
      'Assertion is bound to a different anonymous session and cannot be reused.',
      payload.providerReference
    );
  }

  // 3. Verify challenge nonce & replay protection
  if (
    !session.ageAssurance.challengeNonce ||
    payload.nonce !== session.ageAssurance.challengeNonce
  ) {
    return reject(
      'session_mismatch',
      'Assertion nonce does not match the active challenge for this session.',
      payload.providerReference
    );
  }
  if (!sessionStore.markNonceConsumed(payload.nonce)) {
    return reject(
      'session_mismatch',
      'Assertion replay detected. This verification token has already been used.',
      payload.providerReference
    );
  }

  // 4. Verify expiry
  const expiresAtMs = Date.parse(payload.expiresAt);
  if (!Number.isFinite(expiresAtMs) || now >= expiresAtMs) {
    return reject(
      'expired',
      'Age-assurance assertion has expired. Please start a fresh check.',
      payload.providerReference
    );
  }

  // 5. Verify adult eligibility result
  if (payload.adultEligible !== true) {
    return reject(
      'failed',
      'Adult eligibility (18+) was not confirmed. Access to matchmaking remains blocked.',
      payload.providerReference
    );
  }

  // Success: promote session out of Queue A -> AGE_VERIFIED -> eligible Queue B
  session.ageAssurance = {
    verified: true,
    status: 'verified_adult',
    providerReference: payload.providerReference,
    method: payload.method,
    assuranceLevel: payload.assuranceLevel,
    verifiedAt: new Date(now).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
    challengeId: session.ageAssurance.challengeId,
    challengeNonce: null, // Cleared once consumed
    challengeExpiresAtMs: null,
    lastFailureReason: null,
  };

  sessionStore.removeFromPreVerification(session);
  sessionStore.transition(session, SESSION_STATES.AGE_VERIFIED);

  const event = {
    eventId: `AAE-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
    sessionReference: session.sessionRef,
    providerReference: payload.providerReference,
    adapterMode: config.adapterMode,
    eligibilityStatus: 'verified_adult',
    verificationMethod: payload.method,
    assuranceLevel: payload.assuranceLevel,
    verifiedAt: session.ageAssurance.verifiedAt,
    expiresAt: session.ageAssurance.expiresAt,
    signatureRef: crypto.createHash('sha256').update(signature).digest('hex').slice(0, 24),
  };

  try {
    await store.recordAgeAssuranceEvent(event);
  } catch (err) {
    console.error('[age-assurance] Failed to persist verified event:', err.message);
  }

  return { ok: true, status: 'verified_adult', event };
}
