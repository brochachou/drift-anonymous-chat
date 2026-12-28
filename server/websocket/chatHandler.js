import crypto from 'node:crypto';
import { config } from '../config.js';
import { sessionStore, SESSION_STATES } from '../services/sessionStore.js';
import { analyzeTextMessage } from '../services/textSafetyService.js';
import { evaluateAndAct } from '../services/riskEngine.js';
import { consumeRateLimit } from '../middleware/rateLimit.js';

function safeSend(ws, payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

export function notifySession(sessionId, payload) {
  const ws = sessionStore.chatSockets.get(sessionId);
  safeSend(ws, payload);
}

export function notifyMatchFound(sessionA, sessionB, match) {
  notifySession(sessionA.sessionId, {
    type: 'match_found',
    match: {
      matchId: match.matchId,
      mode: match.mode,
      partnerVerifiedAdult: sessionStore.isAgeVerifiedValid(sessionB),
      partnerSharedInterests: sessionA.preferences.interests.filter((i) =>
        sessionB.preferences.interests.includes(i)
      ),
    },
    session: sessionStore.getPublicSessionView(sessionA),
  });

  notifySession(sessionB.sessionId, {
    type: 'match_found',
    match: {
      matchId: match.matchId,
      mode: match.mode,
      partnerVerifiedAdult: sessionStore.isAgeVerifiedValid(sessionA),
      partnerSharedInterests: sessionB.preferences.interests.filter((i) =>
        sessionA.preferences.interests.includes(i)
      ),
    },
    session: sessionStore.getPublicSessionView(sessionB),
  });
}

export function notifyPartnerDisconnected(ended, initiatorId, reason = 'Partner left the conversation.') {
  if (!ended) return;
  const { sessionA, sessionB } = ended;
  if (sessionA && sessionA.sessionId !== initiatorId) {
    notifySession(sessionA.sessionId, {
      type: 'partner_disconnected',
      reason,
      session: sessionStore.getPublicSessionView(sessionA),
    });
  }
  if (sessionB && sessionB.sessionId !== initiatorId) {
    notifySession(sessionB.sessionId, {
      type: 'partner_disconnected',
      reason,
      session: sessionStore.getPublicSessionView(sessionB),
    });
  }
}

export function attachChatWebSocket(ws, sessionId) {
  const session = sessionStore.getSession(sessionId);
  if (!session) {
    safeSend(ws, { type: 'error', code: 'INVALID_SESSION', message: 'Anonymous session not found or expired.' });
    ws.close(4001, 'Invalid session');
    return;
  }

  // Replace previous socket for this session cleanly
  const prev = sessionStore.chatSockets.get(sessionId);
  if (prev && prev !== ws) {
    try {
      prev.close(4000, 'Replaced by new connection');
    } catch {}
  }
  sessionStore.chatSockets.set(sessionId, ws);

  safeSend(ws, {
    type: 'connected',
    session: sessionStore.getPublicSessionView(session),
  });

  ws.on('message', async (raw) => {
    const active = sessionStore.getSession(sessionId);
    if (!active) {
      safeSend(ws, { type: 'error', code: 'SESSION_EXPIRED', message: 'Session has expired.' });
      ws.close(4001, 'Expired');
      return;
    }

    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      safeSend(ws, { type: 'error', code: 'BAD_PAYLOAD', message: 'Invalid JSON frame.' });
      return;
    }

    if (data.type === 'ping') {
      safeSend(ws, { type: 'pong', ts: Date.now() });
      return;
    }

    // HARD SERVER-SIDE GATE: No typing indicators or messages before BOTH participants are verified adults!
    if (active.safety.restricted) {
      safeSend(ws, {
        type: 'session_restricted',
        reason: active.safety.restrictionReason,
        session: sessionStore.getPublicSessionView(active),
      });
      return;
    }

    if (!sessionStore.isAgeVerifiedValid(active)) {
      safeSend(ws, {
        type: 'error',
        code: 'AGE_VERIFICATION_REQUIRED',
        message: 'Communication is blocked until backend age assurance validates adult eligibility.',
      });
      return;
    }

    const partner = sessionStore.getPartnerSession(active.sessionId);
    const match = sessionStore.getActiveMatchForSession(active.sessionId);

    if (!match || !partner) {
      safeSend(ws, {
        type: 'error',
        code: 'NOT_MATCHED',
        message: 'No active verified match found.',
      });
      return;
    }

    if (!sessionStore.isAgeVerifiedValid(partner) || partner.safety.restricted) {
      const ended = sessionStore.endMatch(active.sessionId, { excludePair: true });
      notifyPartnerDisconnected(ended, null, 'Conversation ended because safety eligibility changed.');
      return;
    }

    if (data.type === 'typing') {
      const rl = await consumeRateLimit({
        prefix: 'ws_typing:sess',
        identifier: active.sessionRef,
        max: config.rateLimits.chatTypingPer10Sec,
        windowMs: 10_000,
        enableCooldown: false,
      });
      if (!rl.allowed) return;
      notifySession(partner.sessionId, {
        type: 'typing',
        isTyping: Boolean(data.isTyping),
      });
      return;
    }

    if (data.type === 'message') {
      const rl = await consumeRateLimit({
        prefix: 'ws_msg:sess',
        identifier: active.sessionRef,
        max: config.rateLimits.chatMsgPer10Sec,
        windowMs: 10_000,
        enableCooldown: true,
      });
      if (!rl.allowed) {
        safeSend(ws, {
          type: 'error',
          code: 'RATE_LIMITED',
          retryAfterSec: rl.retryAfterSec,
          message: `Sending messages too quickly. Please wait ${rl.retryAfterSec}s.`,
        });
        return;
      }

      if (active.safety.paused) {
        safeSend(ws, {
          type: 'safety_action',
          level: 'high',
          decision: 'pause',
          message: active.safety.pausedReason || 'This session is currently paused for safety review.',
        });
        return;
      }

      const text = typeof data.text === 'string' ? data.text.trim() : '';
      if (!text) return;
      if (text.length > config.maxMessageLength) {
        safeSend(ws, {
          type: 'error',
          code: 'MESSAGE_TOO_LONG',
          message: `Messages are limited to ${config.maxMessageLength} characters.`,
        });
        return;
      }

      // Run text safety pipeline BEFORE relaying to partner
      const signal = analyzeTextMessage(text);
      const { decision } = await evaluateAndAct({
        session: active,
        signal,
        source: 'text_safety_baseline',
        eventType: 'chat_message_signal',
      });

      if (decision === 'disconnect_and_restrict') {
        const ended = sessionStore.endMatch(active.sessionId, {
          excludePair: true,
          durationMs: 24 * 60 * 60 * 1000,
        });
        safeSend(ws, {
          type: 'session_restricted',
          reason: active.safety.restrictionReason,
          session: sessionStore.getPublicSessionView(active),
        });
        notifyPartnerDisconnected(
          ended,
          active.sessionId,
          'This conversation was ended automatically by our safety system. Your session remains verified.'
        );
        return;
      }

      if (decision === 'pause') {
        safeSend(ws, {
          type: 'safety_action',
          level: 'high',
          decision: 'pause',
          message:
            'Your message was blocked and your session has been paused for safety review.',
          reasons: signal.reasons,
          session: sessionStore.getPublicSessionView(active),
        });
        notifySession(partner.sessionId, {
          type: 'safety_notice',
          level: 'high',
          message: 'A safety pause was triggered on this conversation. You may disconnect or report anytime.',
        });
        return;
      }

      // Promote state to ACTIVE_CHAT once verified message flows
      sessionStore.transition(active, SESSION_STATES.ACTIVE_CHAT);
      sessionStore.transition(partner, SESSION_STATES.ACTIVE_CHAT);

      const message = {
        id: `MSG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
        text,
        timestamp: new Date().toISOString(),
        riskLevel: signal.riskLevel,
      };

      safeSend(ws, {
        type: 'message',
        from: 'self',
        message,
        ...(decision === 'monitor'
          ? {
              safetyWarning:
                'Safety reminder: Avoid sharing phone numbers, emails, OTPs, addresses, or financial details with strangers.',
            }
          : {}),
      });

      notifySession(partner.sessionId, {
        type: 'message',
        from: 'partner',
        message,
        ...(decision === 'monitor'
          ? {
              safetyWarning:
                'Safety reminder: Never share personal contact or financial details. Use Report if anything feels unsafe.',
            }
          : {}),
      });
    }
  });

  ws.on('close', () => {
    if (sessionStore.chatSockets.get(sessionId) === ws) {
      sessionStore.chatSockets.delete(sessionId);
      const closedAt = Date.now();
      const timer = setTimeout(() => {
        if (sessionStore.chatSockets.has(sessionId)) return;
        const stale = sessionStore.sessions.get(sessionId);
        if (!stale || stale.safety.restricted) return;
        // If tab hasn't polled or reconnected within grace window, close it so online count stays accurate
        if ((stale.lastSeenMs || 0) <= closedAt + 2000) {
          const ended = sessionStore.closeSession(sessionId, { excludePair: false });
          if (ended) {
            notifyPartnerDisconnected(ended, sessionId, 'Stranger disconnected.');
          }
        }
      }, 8_000);
      if (timer.unref) timer.unref();
    }
  });
}
