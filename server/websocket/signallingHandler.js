import { sessionStore, SESSION_STATES } from '../services/sessionStore.js';
import { consumeRateLimit } from '../middleware/rateLimit.js';

function safeSend(ws, payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

export function attachSignallingWebSocket(ws, sessionId) {
  const session = sessionStore.getSession(sessionId);
  if (!session) {
    safeSend(ws, { type: 'error', code: 'INVALID_SESSION', message: 'Anonymous session not found or expired.' });
    ws.close(4001, 'Invalid session');
    return;
  }

  // HARD GATE: Reject signalling socket if restricted or unverified (PRD §3.1 & §7)
  if (session.safety.restricted) {
    safeSend(ws, { type: 'error', code: 'SESSION_RESTRICTED', message: 'Session is restricted across all modes.' });
    ws.close(4003, 'Restricted');
    return;
  }
  if (!sessionStore.isAgeVerifiedValid(session)) {
    safeSend(ws, {
      type: 'error',
      code: 'AGE_VERIFICATION_REQUIRED',
      message: 'WebRTC signalling is blocked until adult eligibility is verified by the backend.',
    });
    ws.close(4002, 'Age verification required');
    return;
  }

  const prev = sessionStore.signallingSockets.get(sessionId);
  if (prev && prev !== ws) {
    try {
      prev.close(4000, 'Replaced by new signalling connection');
    } catch {}
  }
  sessionStore.signallingSockets.set(sessionId, ws);

  const match = sessionStore.getActiveMatchForSession(sessionId);
  safeSend(ws, {
    type: 'signalling_ready',
    initiator: match ? match.aId === sessionId : false,
  });

  ws.on('message', async (raw) => {
    const active = sessionStore.getSession(sessionId);
    if (!active || active.safety.restricted || !sessionStore.isAgeVerifiedValid(active)) {
      safeSend(ws, {
        type: 'error',
        code: 'SIGNALLING_DENIED',
        message: 'Signalling blocked: session eligibility is invalid.',
      });
      return;
    }

    const activeMatch = sessionStore.getActiveMatchForSession(active.sessionId);
    const partner = sessionStore.getPartnerSession(active.sessionId);
    if (!activeMatch || !partner || !sessionStore.isAgeVerifiedValid(partner) || partner.safety.restricted) {
      safeSend(ws, {
        type: 'error',
        code: 'NO_VERIFIED_PARTNER',
        message: 'Both participants must be verified adults before establishing a peer connection.',
      });
      return;
    }

    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (data.type === 'ping') {
      safeSend(ws, { type: 'pong' });
      return;
    }

    if (['offer', 'answer', 'ice-candidate', 'media-state'].includes(data.type)) {
      const rl = await consumeRateLimit({
        prefix: 'ws_signal:sess',
        identifier: active.sessionRef,
        max: 120,
        windowMs: 10_000,
        enableCooldown: false,
      });
      if (!rl.allowed) return;
      sessionStore.transition(active, SESSION_STATES.ACTIVE_CHAT);
      const partnerWs = sessionStore.signallingSockets.get(partner.sessionId);
      safeSend(partnerWs, {
        type: data.type,
        sdp: data.sdp,
        candidate: data.candidate,
        mediaState: data.mediaState,
      });
    }
  });

  ws.on('close', () => {
    if (sessionStore.signallingSockets.get(sessionId) === ws) {
      sessionStore.signallingSockets.delete(sessionId);
    }
  });
}
