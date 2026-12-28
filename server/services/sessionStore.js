import crypto from 'node:crypto';
import { config } from '../config.js';

/**
 * Valid session lifecycle states (PRD §4).
 */
export const SESSION_STATES = {
  CREATED: 'CREATED',
  PRE_VERIFICATION_QUEUED: 'PRE_VERIFICATION_QUEUED',
  AGE_ASSURANCE_PENDING: 'AGE_ASSURANCE_PENDING',
  AGE_VERIFIED: 'AGE_VERIFIED',
  MATCHMAKING_ELIGIBLE: 'MATCHMAKING_ELIGIBLE',
  MATCHED: 'MATCHED',
  ACTIVE_CHAT: 'ACTIVE_CHAT',
  DISCONNECTED: 'DISCONNECTED',
  EXPIRED: 'EXPIRED',
  RESTRICTED: 'RESTRICTED',
};

const VALID_TRANSITIONS = {
  CREATED: ['PRE_VERIFICATION_QUEUED', 'DISCONNECTED', 'EXPIRED', 'RESTRICTED'],
  PRE_VERIFICATION_QUEUED: [
    'AGE_ASSURANCE_PENDING',
    'DISCONNECTED',
    'EXPIRED',
    'RESTRICTED',
  ],
  AGE_ASSURANCE_PENDING: [
    'AGE_VERIFIED',
    'PRE_VERIFICATION_QUEUED',
    'DISCONNECTED',
    'EXPIRED',
    'RESTRICTED',
  ],
  AGE_VERIFIED: ['MATCHMAKING_ELIGIBLE', 'DISCONNECTED', 'EXPIRED', 'RESTRICTED'],
  MATCHMAKING_ELIGIBLE: ['MATCHED', 'AGE_VERIFIED', 'DISCONNECTED', 'EXPIRED', 'RESTRICTED'],
  MATCHED: ['ACTIVE_CHAT', 'MATCHMAKING_ELIGIBLE', 'DISCONNECTED', 'EXPIRED', 'RESTRICTED'],
  ACTIVE_CHAT: ['MATCHMAKING_ELIGIBLE', 'DISCONNECTED', 'EXPIRED', 'RESTRICTED'],
  DISCONNECTED: ['PRE_VERIFICATION_QUEUED', 'MATCHMAKING_ELIGIBLE', 'EXPIRED', 'RESTRICTED'],
  EXPIRED: [],
  RESTRICTED: [],
};

/**
 * Redis-compatible ephemeral session & two-stage queue store.
 * Single-instance in-memory implementation with automatic TTL sweeping.
 * Swap this module for ioredis when scaling horizontally off Starter Tier.
 */
class SessionStore {
  constructor() {
    this.sessions = new Map(); // sessionId -> session object
    this.refToId = new Map(); // public opaque sessionRef -> sessionId (never exposed to partner)
    this.preVerificationQueue = new Set(); // Queue A: unverified waiting sessions
    this.eligibleQueue = new Set(); // Queue B: verified adult sessions ONLY
    this.matches = new Map(); // matchId -> { matchId, mode, aId, bId, createdAt, active }
    this.sessionToMatch = new Map(); // sessionId -> matchId
    this.excludedPairs = new Map(); // "idA:idB" -> expiresAtMs
    this.consumedAssertionNonces = new Set(); // Replay protection
    this.restrictedTokens = new Map(); // hashed pseudonymous restriction key -> { reason, expiresAt }
    this.chatSockets = new Map(); // sessionId -> ws
    this.signallingSockets = new Map(); // sessionId -> ws
    this.wsTickets = new Map(); // ticket -> { sessionId, channel, expiresAtMs }

    // Sweep expired and abandoned sessions, queues, tickets, and exclusions every 10s
    this._timer = setInterval(() => this.sweepExpired(), 10_000);
    if (this._timer.unref) this._timer.unref();
  }

  _pairKey(a, b) {
    return a < b ? `${a}:${b}` : `${b}:${a}`;
  }

  createSession({ preferences, consentAccepted, clientFingerprintHash }) {
    const now = Date.now();
    const sessionId = `sid_${crypto.randomBytes(24).toString('hex')}`;
    const sessionRef = `SES-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;

    const isFingerprintRestricted =
      clientFingerprintHash && this.isRestrictedKey(clientFingerprintHash);

    const session = {
      sessionId,
      sessionRef,
      createdAt: new Date(now).toISOString(),
      createdAtMs: now,
      expiresAtMs: now + config.sessionTtlMs,
      expiresAt: new Date(now + config.sessionTtlMs).toISOString(),
      consentAccepted: Boolean(consentAccepted),
      state: isFingerprintRestricted ? SESSION_STATES.RESTRICTED : SESSION_STATES.CREATED,
      preferences: this.sanitizePreferences(preferences),
      ageAssurance: {
        verified: false,
        status: 'pending',
        providerReference: null,
        method: null,
        assuranceLevel: null,
        verifiedAt: null,
        expiresAt: null,
        expiresAtMs: null,
        challengeId: null,
        challengeNonce: null,
        challengeExpiresAtMs: null,
        lastFailureReason: null,
      },
      queue: {
        stage: null, // 'A' | 'B' | null
        enteredAtMs: null,
      },
      safety: {
        riskLevel: 'low',
        warningCount: 0,
        restricted: Boolean(isFingerprintRestricted),
        restrictionReason: isFingerprintRestricted ? 'Active cross-session safety restriction' : null,
        paused: false,
        pausedReason: null,
      },
      clientFingerprintHash: clientFingerprintHash || null,
      partnerSessionId: null,
      activeMatchId: null,
      lastSeenMs: now,
    };

    this.sessions.set(sessionId, session);
    this.refToId.set(sessionRef, sessionId);
    return session;
  }

  sanitizePreferences(raw = {}) {
    const allowedModes = ['text', 'video', 'either'];
    const allowedIntentions = ['general', 'friendship', 'dating']; // 'adult' disabled per PRD §2.2
    const allowedIdentities = ['unspecified', 'woman', 'man', 'non_binary'];
    const allowedSeeking = ['any', 'women', 'men'];
    const allowedLanguages = [
      'en',
      'hi',
      'es',
      'fr',
      'de',
      'ta',
      'te',
      'bn',
      'ja',
      'other',
    ];
    const allowedInterests = [
      'Technology',
      'Gaming',
      'Music',
      'Movies',
      'Sports',
      'Education',
      'Travel',
      'General',
      'Books',
      'Art & Design',
    ];

    const mode = allowedModes.includes(raw.mode) ? raw.mode : 'text';
    const intention = allowedIntentions.includes(raw.intention) ? raw.intention : 'general';
    const identity = allowedIdentities.includes(raw.identity) ? raw.identity : 'unspecified';
    const seeking = allowedSeeking.includes(raw.seeking) ? raw.seeking : 'any';
    const language = allowedLanguages.includes(raw.language) ? raw.language : 'en';
    const interests = Array.isArray(raw.interests)
      ? raw.interests.filter((i) => allowedInterests.includes(i)).slice(0, 6)
      : ['General'];

    return {
      mode,
      intention,
      identity,
      seeking,
      language,
      interests: interests.length ? interests : ['General'],
    };
  }

  isValidSessionIdFormat(sessionId) {
    return typeof sessionId === 'string' && /^sid_[a-f0-9]{48}$/.test(sessionId);
  }

  issueWsTicket(sessionId, channel = 'chat') {
    const session = this.getSession(sessionId);
    if (!session || session.safety.restricted) return null;
    if (channel !== 'chat' && channel !== 'signalling') return null;
    const ticket = `wst_${crypto.randomBytes(24).toString('hex')}`;
    const expiresAtMs = Date.now() + (config.retention?.wsTicketTtlMs || 30_000);
    this.wsTickets.set(ticket, { sessionId, channel, expiresAtMs });
    return { ticket, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  consumeWsTicket(ticket, expectedChannel) {
    if (typeof ticket !== 'string' || !/^wst_[a-f0-9]{48}$/.test(ticket)) return null;
    const record = this.wsTickets.get(ticket);
    if (!record) return null;
    // Always delete immediately so tickets are strictly single-use
    this.wsTickets.delete(ticket);
    if (Date.now() > record.expiresAtMs) return null;
    if (record.channel !== expectedChannel) return null;
    return record.sessionId;
  }

  getSession(sessionId) {
    if (!this.isValidSessionIdFormat(sessionId)) return null;
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (Date.now() > session.expiresAtMs && session.state !== SESSION_STATES.EXPIRED) {
      this._expireSession(session);
      return null;
    }
    session.lastSeenMs = Date.now();
    return session;
  }

  getSessionByRef(sessionRef) {
    if (typeof sessionRef !== 'string' || !/^SES-[A-F0-9]{12}$/.test(sessionRef)) return null;
    const id = this.refToId.get(sessionRef);
    return id ? this.getSession(id) : null;
  }

  transition(session, nextState) {
    if (!session) return false;
    if (session.state === nextState) return true;
    const allowed = VALID_TRANSITIONS[session.state] || [];
    if (!allowed.includes(nextState)) {
      return false;
    }
    session.state = nextState;
    return true;
  }

  isAgeVerifiedValid(session) {
    if (!session || session.safety.restricted) return false;
    if (!session.ageAssurance.verified) return false;
    if (!session.ageAssurance.expiresAtMs || Date.now() >= session.ageAssurance.expiresAtMs) {
      session.ageAssurance.verified = false;
      session.ageAssurance.status = 'expired';
      return false;
    }
    return true;
  }

  enqueuePreVerification(session) {
    if (!session || session.safety.restricted) return false;
    this.eligibleQueue.delete(session.sessionId);
    this.preVerificationQueue.add(session.sessionId);
    session.queue = { stage: 'A', enteredAtMs: Date.now() };
    this.transition(session, SESSION_STATES.PRE_VERIFICATION_QUEUED);
    return true;
  }

  removeFromPreVerification(session) {
    if (!session) return;
    this.preVerificationQueue.delete(session.sessionId);
    if (session.queue.stage === 'A') {
      session.queue = { stage: null, enteredAtMs: null };
    }
  }

  enqueueEligible(session) {
    // HARD BACKEND GATE: Never allow unverified or restricted session into Queue B.
    if (!this.isAgeVerifiedValid(session)) {
      throw new Error('AGE_VERIFICATION_REQUIRED');
    }
    if (session.safety.restricted || session.safety.paused) {
      throw new Error('SESSION_RESTRICTED');
    }
    this.preVerificationQueue.delete(session.sessionId);
    this.eligibleQueue.add(session.sessionId);
    session.queue = { stage: 'B', enteredAtMs: Date.now() };
    this.transition(session, SESSION_STATES.MATCHMAKING_ELIGIBLE);
    return true;
  }

  removeFromQueues(session) {
    if (!session) return;
    this.preVerificationQueue.delete(session.sessionId);
    this.eligibleQueue.delete(session.sessionId);
    session.queue = { stage: null, enteredAtMs: null };
  }

  createMatch(sessionA, sessionB, mode) {
    if (!this.isAgeVerifiedValid(sessionA) || !this.isAgeVerifiedValid(sessionB)) {
      throw new Error('BOTH_PARTICIPANTS_MUST_BE_VERIFIED');
    }
    this.removeFromQueues(sessionA);
    this.removeFromQueues(sessionB);

    const matchId = `MCH-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const match = {
      matchId,
      mode, // 'text' | 'video'
      aId: sessionA.sessionId,
      bId: sessionB.sessionId,
      createdAt: new Date().toISOString(),
      createdAtMs: Date.now(),
      active: true,
    };

    this.matches.set(matchId, match);
    this.sessionToMatch.set(sessionA.sessionId, matchId);
    this.sessionToMatch.set(sessionB.sessionId, matchId);

    sessionA.activeMatchId = matchId;
    sessionA.partnerSessionId = sessionB.sessionId;
    sessionB.activeMatchId = matchId;
    sessionB.partnerSessionId = sessionA.sessionId;

    this.transition(sessionA, SESSION_STATES.MATCHED);
    this.transition(sessionB, SESSION_STATES.MATCHED);
    return match;
  }

  getActiveMatchForSession(sessionId) {
    const matchId = this.sessionToMatch.get(sessionId);
    if (!matchId) return null;
    const match = this.matches.get(matchId);
    return match && match.active ? match : null;
  }

  getPartnerSession(sessionId) {
    const match = this.getActiveMatchForSession(sessionId);
    if (!match) return null;
    const partnerId = match.aId === sessionId ? match.bId : match.aId;
    return this.getSession(partnerId);
  }

  endMatch(sessionId, { excludePair = true, durationMs = config.repeatMatchExcludeMs } = {}) {
    const match = this.getActiveMatchForSession(sessionId);
    if (!match) return null;
    match.active = false;
    match.endedAt = new Date().toISOString();

    if (excludePair) {
      this.excludedPairs.set(this._pairKey(match.aId, match.bId), Date.now() + durationMs);
    }

    const sessionA = this.sessions.get(match.aId);
    const sessionB = this.sessions.get(match.bId);
    this.sessionToMatch.delete(match.aId);
    this.sessionToMatch.delete(match.bId);

    if (sessionA) {
      sessionA.activeMatchId = null;
      sessionA.partnerSessionId = null;
      if (!sessionA.safety.restricted && sessionA.state !== SESSION_STATES.EXPIRED) {
        sessionA.state = this.isAgeVerifiedValid(sessionA)
          ? SESSION_STATES.AGE_VERIFIED
          : SESSION_STATES.DISCONNECTED;
      }
    }
    if (sessionB) {
      sessionB.activeMatchId = null;
      sessionB.partnerSessionId = null;
      if (!sessionB.safety.restricted && sessionB.state !== SESSION_STATES.EXPIRED) {
        sessionB.state = this.isAgeVerifiedValid(sessionB)
          ? SESSION_STATES.AGE_VERIFIED
          : SESSION_STATES.DISCONNECTED;
      }
    }

    return { match, sessionA, sessionB };
  }

  isPairExcluded(idA, idB) {
    const key = this._pairKey(idA, idB);
    const exp = this.excludedPairs.get(key);
    if (!exp) return false;
    if (Date.now() > exp) {
      this.excludedPairs.delete(key);
      return false;
    }
    return true;
  }

  excludePair(idA, idB, durationMs = 24 * 60 * 60 * 1000) {
    this.excludedPairs.set(this._pairKey(idA, idB), Date.now() + durationMs);
  }

  restrictSession(session, reason) {
    if (!session) return;
    this.removeFromQueues(session);
    session.safety.restricted = true;
    session.safety.restrictionReason = reason || 'Safety restriction enforced';
    session.safety.riskLevel = 'critical';
    session.ageAssurance.verified = false;
    session.state = SESSION_STATES.RESTRICTED;

    if (session.clientFingerprintHash) {
      this.restrictedTokens.set(session.clientFingerprintHash, {
        reason: session.safety.restrictionReason,
        expiresAt: Date.now() + 24 * 60 * 60 * 1000, // 24h temporary pseudonymous block
      });
    }
  }

  isRestrictedKey(hash) {
    const rec = this.restrictedTokens.get(hash);
    if (!rec) return false;
    if (Date.now() > rec.expiresAt) {
      this.restrictedTokens.delete(hash);
      return false;
    }
    return true;
  }

  markNonceConsumed(nonce) {
    if (this.consumedAssertionNonces.has(nonce)) return false;
    this.consumedAssertionNonces.add(nonce);
    return true;
  }

  isSessionOnline(session, now = Date.now()) {
    if (!session) return false;
    if (
      session.state === SESSION_STATES.EXPIRED ||
      session.state === SESSION_STATES.DISCONNECTED ||
      session.state === SESSION_STATES.RESTRICTED
    ) {
      return false;
    }
    const hasSocket =
      this.chatSockets.has(session.sessionId) || this.signallingSockets.has(session.sessionId);
    if (hasSocket) return true;
    return now - (session.lastSeenMs || session.createdAtMs) < 20_000;
  }

  closeSession(sessionId, { excludePair = false } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    this.removeFromQueues(session);
    const ended = this.endMatch(session.sessionId, { excludePair });
    session.state = SESSION_STATES.EXPIRED;
    const chatWs = this.chatSockets.get(session.sessionId);
    if (chatWs) {
      try {
        chatWs.close(4001, 'Session closed');
      } catch {}
      this.chatSockets.delete(session.sessionId);
    }
    const sigWs = this.signallingSockets.get(session.sessionId);
    if (sigWs) {
      try {
        sigWs.close(4001, 'Session closed');
      } catch {}
      this.signallingSockets.delete(session.sessionId);
    }
    this.sessions.delete(session.sessionId);
    this.refToId.delete(session.sessionRef);
    for (const [ticket, info] of this.wsTickets.entries()) {
      if (info.sessionId === sessionId) this.wsTickets.delete(ticket);
    }
    return ended;
  }

  _expireSession(session) {
    this.closeSession(session.sessionId, { excludePair: false });
  }

  sweepExpired() {
    const now = Date.now();
    for (const session of this.sessions.values()) {
      const hasSocket =
        this.chatSockets.has(session.sessionId) || this.signallingSockets.has(session.sessionId);
      const idleMs = now - (session.lastSeenMs || session.createdAtMs);
      if (now > session.expiresAtMs) {
        this._expireSession(session);
      } else if (!hasSocket && idleMs > 45_000 && !session.safety.restricted) {
        // Abandoned/reloaded browser tab with no open socket or poll heartbeat
        this._expireSession(session);
      } else if (
        session.queue.stage === 'A' &&
        session.queue.enteredAtMs &&
        now - session.queue.enteredAtMs > config.queueTimeoutMs
      ) {
        this.removeFromPreVerification(session);
      } else if (
        session.ageAssurance.verified &&
        session.ageAssurance.expiresAtMs &&
        now >= session.ageAssurance.expiresAtMs
      ) {
        session.ageAssurance.verified = false;
        session.ageAssurance.status = 'expired';
        if (session.queue.stage === 'B') {
          this.removeFromQueues(session);
        }
      }
    }
    for (const [k, exp] of this.excludedPairs.entries()) {
      if (now > exp) this.excludedPairs.delete(k);
    }
    for (const [k, rec] of this.restrictedTokens.entries()) {
      if (now > rec.expiresAt) this.restrictedTokens.delete(k);
    }
    for (const [ticket, info] of this.wsTickets.entries()) {
      if (now > info.expiresAtMs) this.wsTickets.delete(ticket);
    }
  }

  getPublicSessionView(session) {
    if (!session) return null;
    const partner = this.getPartnerSession(session.sessionId);
    const match = this.getActiveMatchForSession(session.sessionId);
    return {
      sessionRef: session.sessionRef,
      state: session.state,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      preferences: session.preferences,
      ageAssurance: {
        verified: this.isAgeVerifiedValid(session),
        status: session.ageAssurance.status,
        method: session.ageAssurance.method,
        assuranceLevel: session.ageAssurance.assuranceLevel,
        providerReference: session.ageAssurance.providerReference,
        verifiedAt: session.ageAssurance.verifiedAt,
        expiresAt: session.ageAssurance.expiresAt,
        challengeId: session.ageAssurance.challengeId,
        lastFailureReason: session.ageAssurance.lastFailureReason,
        adapterMode: config.adapterMode,
      },
      queue: {
        stage: session.queue.stage,
        waitSeconds: session.queue.enteredAtMs
          ? Math.floor((Date.now() - session.queue.enteredAtMs) / 1000)
          : 0,
      },
      match: match
        ? {
            matchId: match.matchId,
            mode: match.mode,
            createdAt: match.createdAt,
            // Never expose partner's internal sessionId or sessionRef to client
            partnerVerifiedAdult: partner ? this.isAgeVerifiedValid(partner) : false,
            partnerSharedInterests: partner
              ? session.preferences.interests.filter((i) =>
                  partner.preferences.interests.includes(i)
                )
              : [],
          }
        : null,
      safety: {
        riskLevel: session.safety.riskLevel,
        warningCount: session.safety.warningCount,
        restricted: session.safety.restricted,
        restrictionReason: session.safety.restrictionReason,
        paused: session.safety.paused,
        pausedReason: session.safety.pausedReason,
      },
    };
  }

  getStats() {
    const now = Date.now();
    let activeSessions = 0;
    let queueACount = 0;
    let queueBCount = 0;
    let restrictedSessions = 0;

    for (const s of this.sessions.values()) {
      if (s.safety.restricted) {
        restrictedSessions += 1;
        continue;
      }
      if (this.isSessionOnline(s, now)) {
        activeSessions += 1;
        if (this.preVerificationQueue.has(s.sessionId)) queueACount += 1;
        if (this.eligibleQueue.has(s.sessionId)) queueBCount += 1;
      }
    }

    let activeTextChats = 0;
    let activeVideoChats = 0;
    for (const m of this.matches.values()) {
      if (m.active) {
        if (m.mode === 'video') activeVideoChats += 1;
        else activeTextChats += 1;
      }
    }
    return {
      activeSessions,
      queueACount,
      queueBCount,
      activeTextChats,
      activeVideoChats,
      restrictedSessions,
    };
  }

  listSessionsForAdmin() {
    return Array.from(this.sessions.values())
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
      .slice(0, 100)
      .map((s) => ({
        sessionRef: s.sessionRef,
        state: s.state,
        mode: s.preferences.mode,
        language: s.preferences.language,
        ageVerified: this.isAgeVerifiedValid(s),
        ageStatus: s.ageAssurance.status,
        queueStage: s.queue.stage,
        riskLevel: s.safety.riskLevel,
        restricted: s.safety.restricted,
        paused: s.safety.paused,
        createdAt: s.createdAt,
      }));
  }
}

export const sessionStore = new SessionStore();
