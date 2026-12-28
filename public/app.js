import { getFirebaseClient, normalizeLocalhostUrl } from './firebase-client.js';

const PRESET_INTERESTS = [
  'Technology', 'Gaming', 'Music', 'Movies', 'Sports',
  'Education', 'Travel', 'General', 'Books', 'Art & Design',
];

const LANGUAGES = [
  ['en', 'English'], ['hi', 'Hindi'], ['es', 'Spanish'], ['fr', 'French'],
  ['de', 'German'], ['ta', 'Tamil'], ['te', 'Telugu'], ['bn', 'Bengali'],
  ['ja', 'Japanese'], ['other', 'Other'],
];

const INTENTION_LABELS = {
  general: 'General conversation',
  friendship: 'Friendship',
  dating: 'Dating',
};

const SEEKING_LABELS = {
  any: 'Any (mutual)',
  women: 'Women',
  men: 'Men',
};

const REPORT_CATEGORIES = [
  ['suspected_minor', 'Suspected minor (under 18)'],
  ['grooming_or_exploitation', 'Grooming or exploitation'],
  ['sexual_harassment', 'Sexual harassment'],
  ['nudity_or_prohibited', 'Nudity or prohibited content'],
  ['threats', 'Threats or coercion'],
  ['hate_speech', 'Hate speech or abuse'],
  ['spam', 'Spam or scam'],
  ['other', 'Other safety concern'],
];

const ICONS = {
  chatBubble: '<svg class="icon-md" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  video: '<svg class="icon-lg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>',
  shield: '<svg class="trust-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
  lock: '<svg class="trust-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  userX: '<svg class="trust-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="18" y1="8" x2="23" y2="13"/><line x1="23" y1="8" x2="18" y2="13"/></svg>',
  eyeOff: '<svg class="trust-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>',
  mic: '<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>',
  micOff: '<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="1" y1="1" x2="23" y2="23"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"/><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>',
  cam: '<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>',
  camOff: '<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 16v1a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2m5.66 0H14a2 2 0 0 1 2 2v3.34l1 1L23 7v10"/><line x1="1" y1="1" x2="23" y2="23"/></svg>',
  flag: '<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>',
  send: '<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>',
  alert: '<svg class="icon-xl" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  close: '<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
};

const state = {
  path: window.location.pathname || '/',
  showMorePrefs: false,
  interestDraft: '',
  preferences: {
    mode: 'text',
    intention: 'general',
    identity: 'unspecified',
    seeking: 'any',
    language: 'en',
    interests: ['General'],
  },
  // Server health & capabilities (never fabricated)
  healthLoaded: false,
  serverOffline: false,
  onlineStats: { activeSessions: 0, queueACount: 0, queueBCount: 0, activeTextChats: 0, activeVideoChats: 0 },
  ageAssuranceMode: 'provider',
  sandboxDevToolsEnabled: false,
  // Consent modal
  consentModalMode: null,
  consentChecks: { adult: false, terms: false, privacy: false },
  // Session & matchmaking
  sessionId: null,
  session: null,
  challenge: null,
  waitEstimateSeconds: null,
  findingNext: false,
  partnerEnded: false,
  errorMessage: '',
  bypassResult: null,
  busy: false,
  // Chat
  wsStatus: 'disconnected',
  messages: [],
  partnerTyping: false,
  safetyBanner: null,
  chatInput: '',
  confirmStop: false,
  // Report modal
  reportOpen: false,
  reportCategory: 'suspected_minor',
  reportDesc: '',
  reportEndConv: true,
  reportSubmitting: false,
  reportResult: null,
  reportError: '',
  // Public report
  pubReportSubmitting: false,
  pubReportDone: null,
  pubReportError: '',
  // Video
  videoSafety: null,
  mediaReady: false,
  camEnabled: true,
  micEnabled: true,
  rtcState: 'idle',
  mediaError: '',
  mediaErrorType: '', // 'camera_denied' | 'mic_denied' | 'no_device' | 'generic'
  // Admin
  adminFb: null,
  adminUser: null,
  adminAuthReady: false,
  adminAuthError: '',
  adminShowOpenLink: false,
  adminOverview: null,
  adminApiError: '',
  adminTab: 'cases',
  adminNote: '',
  adminLiveLabel: '',
};

let pollTimer = null;
let healthTimer = null;
let chatWs = null;
let typingTimer = null;
let sigWs = null;
let peerConn = null;
let localStream = null;
let casesUnsub = null;

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function languageLabel(code) {
  return LANGUAGES.find(([c]) => c === code)?.[1] || code;
}

async function apiFetch(url, options = {}, { useSession = false, authToken = null } = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (useSession && state.sessionId) headers['X-Session-Id'] = state.sessionId;
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
  let res;
  try {
    res = await fetch(url, { ...options, headers });
  } catch {
    state.serverOffline = true;
    const err = new Error('Unable to reach Drift right now. Please check your connection and try again.');
    err.status = 0;
    throw err;
  }
  state.serverOffline = false;
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(data?.error || data?.reason || `Request failed (${res.status})`);
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data;
}

function updateHeaderOnlineCount() {
  const pill = document.getElementById('header-online-pill');
  const countEl = document.getElementById('header-online-num');
  if (!pill) return;
  if (state.healthLoaded && !state.serverOffline) {
    pill.hidden = false;
    if (countEl) countEl.textContent = String(state.onlineStats.activeSessions ?? 0);
  } else {
    pill.hidden = true;
  }
}

async function fetchHealthStats() {
  try {
    const h = await apiFetch('/api/v1/health');
    state.healthLoaded = true;
    state.serverOffline = false;
    if (h.stats) state.onlineStats = h.stats;
    if (h.videoSafety) state.videoSafety = h.videoSafety;
    if (h.ageAssuranceMode) state.ageAssuranceMode = h.ageAssuranceMode;
    state.sandboxDevToolsEnabled = Boolean(h.sandboxDevToolsEnabled);
    updateHeaderOnlineCount();
    if (state.path === '/' && !state.consentModalMode) {
      const offlineBanner = document.getElementById('server-offline-banner');
      if (offlineBanner) render();
    }
  } catch (err) {
    if (err?.status === 0 || (err?.status >= 500 && err?.status < 600)) {
      state.serverOffline = true;
      updateHeaderOnlineCount();
      if (!state.consentModalMode && !state.reportOpen && state.path === '/') render();
    }
  }
}

function navigate(nextPath) {
  if (nextPath !== window.location.pathname) {
    window.history.pushState({}, '', nextPath);
  }
  state.path = nextPath;
  state.errorMessage = '';
  state.confirmStop = false;
  if (nextPath === '/admin') initAdminAuth();
  if (nextPath === '/chat/video') fetchHealthStats();
  window.scrollTo({ top: 0 });
  render();
}

window.addEventListener('popstate', () => {
  state.path = window.location.pathname || '/';
  if (state.path === '/admin') initAdminAuth();
  render();
});

window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (state.consentModalMode) {
    state.consentModalMode = null;
    render();
  } else if (state.reportOpen && !state.reportSubmitting) {
    state.reportOpen = false;
    render();
  }
});

function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    if (!state.sessionId) return;
    try {
      const res = await apiFetch('/api/v1/sessions/status', {}, { useSession: true });
      state.session = res.session;
      state.waitEstimateSeconds = res.waitEstimateSeconds;
      if (res.aggregate) {
        state.healthLoaded = true;
        state.onlineStats = res.aggregate;
        updateHeaderOnlineCount();
      }
      if (state.path === '/chat/text' || state.path === '/chat/video') {
        if (isMatchedVerified()) state.findingNext = false;
        if (!isMatchedVerified()) render();
        if (state.path === '/chat/video' && isMatchedVerified() && !sigWs) {
          startVideoSignalling();
        }
      }
    } catch (err) {
      if (err.status === 404) {
        clearSessionLocal();
        state.errorMessage = 'Your temporary session expired. Start a new chat when ready.';
        render();
      }
    }
  }, 3000);
}

function clearSessionLocal() {
  clearInterval(pollTimer);
  pollTimer = null;
  if (chatWs) { try { chatWs.close(4000); } catch {} chatWs = null; }
  stopAllMedia();
  state.sessionId = null;
  state.session = null;
  state.challenge = null;
  state.waitEstimateSeconds = null;
  state.findingNext = false;
  state.partnerEnded = false;
  state.messages = [];
  state.partnerTyping = false;
  state.safetyBanner = null;
  state.bypassResult = null;
  state.errorMessage = '';
  state.confirmStop = false;
  state.chatInput = '';
  state.wsStatus = 'disconnected';
  state.mediaError = '';
  state.mediaErrorType = '';
}

function isMatchedVerified() {
  return Boolean(
    state.session?.match &&
    state.session?.ageAssurance?.verified &&
    !state.session?.safety?.restricted
  );
}

async function connectChatWs() {
  if (!state.sessionId) return;
  if (chatWs && chatWs.readyState <= 1) return;
  state.wsStatus = 'connecting';
  let ticket;
  try {
    const issued = await apiFetch(
      '/api/v1/sessions/ws-ticket',
      { method: 'POST', body: JSON.stringify({ channel: 'chat' }) },
      { useSession: true }
    );
    ticket = issued.ticket;
  } catch (err) {
    state.wsStatus = 'disconnected';
    state.errorMessage = err.message || 'Unable to establish secure chat connection.';
    render();
    return;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  chatWs = new WebSocket(`${proto}//${window.location.host}/ws/chat?ticket=${encodeURIComponent(ticket)}`);

  chatWs.onopen = () => {
    state.wsStatus = 'connected';
    state.errorMessage = '';
    if (state.path === '/chat/text' || state.path === '/chat/video') render();
  };

  chatWs.onmessage = (evt) => {
    let data;
    try { data = JSON.parse(evt.data); } catch { return; }
    if (data.session) state.session = data.session;

    if (data.type === 'match_found') {
      state.messages = [];
      state.safetyBanner = null;
      state.partnerTyping = false;
      state.partnerEnded = false;
      state.findingNext = false;
      state.confirmStop = false;
      if (state.path === '/chat/video') startVideoSignalling();
    } else if (data.type === 'partner_disconnected') {
      state.partnerTyping = false;
      state.partnerEnded = true;
      state.safetyBanner = { level: 'info', text: data.reason || 'Your partner has disconnected.' };
      cleanupPeer();
    } else if (data.type === 'typing') {
      state.partnerTyping = Boolean(data.isTyping);
    } else if (data.type === 'message') {
      state.partnerTyping = false;
      state.messages.push({ ...data.message, from: data.from });
      if (data.safetyWarning) {
        state.safetyBanner = { level: 'medium', text: data.safetyWarning };
      }
    } else if (data.type === 'safety_action' || data.type === 'safety_notice') {
      state.safetyBanner = { level: data.level || 'high', text: data.message };
    } else if (data.type === 'session_restricted') {
      state.safetyBanner = { level: 'critical', text: data.reason };
      cleanupPeer();
    } else if (data.type === 'error') {
      state.safetyBanner = { level: 'medium', text: data.message || 'Connection error.' };
    }
    render();
    scrollTranscript();
  };

  chatWs.onclose = () => {
    state.wsStatus = 'disconnected';
    chatWs = null;
    if ((state.path === '/chat/text' || state.path === '/chat/video') && state.sessionId) {
      render();
    }
  };
}

function scrollTranscript() {
  const box = document.getElementById('transcript-log');
  if (box) box.scrollTop = box.scrollHeight;
}

async function beginQueueFirstSession(mode) {
  state.busy = true;
  state.errorMessage = '';
  state.bypassResult = null;
  state.confirmStop = false;
  state.partnerEnded = false;
  state.findingNext = false;
  state.preferences.mode = mode;
  navigate(mode === 'video' ? '/chat/video' : '/chat/text');
  try {
    const created = await apiFetch('/api/v1/sessions/create', {
      method: 'POST',
      body: JSON.stringify({ preferences: state.preferences, consentAccepted: true }),
    });
    state.sessionId = created.sessionId;
    state.session = created.session;
    if (created.aggregate) {
      state.healthLoaded = true;
      state.onlineStats = created.aggregate;
    }
    startPolling();
    connectChatWs();

    if (!created.session?.safety?.restricted) {
      const started = await apiFetch('/api/v1/age-assurance/start', { method: 'POST' }, { useSession: true });
      state.challenge = started.challenge;
      state.session = started.session;
    }
  } catch (err) {
    state.errorMessage = err.message || 'Unable to start a conversation right now.';
  } finally {
    state.busy = false;
    render();
  }
}

async function submitSandboxAgeCheck(outcome) {
  state.busy = true;
  state.errorMessage = '';
  render();
  try {
    const res = await apiFetch('/api/v1/age-assurance/callback', {
      method: 'POST',
      body: JSON.stringify({ sandboxOutcome: outcome }),
    }, { useSession: true });
    state.session = res.session;
    state.waitEstimateSeconds = res.waitEstimateSeconds ?? null;
    if (res.aggregate) state.onlineStats = res.aggregate;
    if (state.path === '/chat/video' && isMatchedVerified()) startVideoSignalling();
  } catch (err) {
    if (err.payload?.session) state.session = err.payload.session;
    state.errorMessage = err.payload?.reason || err.message || 'Verification could not be completed.';
  } finally {
    state.busy = false;
    render();
  }
}

async function retryAgeCheck() {
  state.busy = true;
  state.errorMessage = '';
  render();
  try {
    const res = await apiFetch('/api/v1/age-assurance/start', { method: 'POST' }, { useSession: true });
    state.challenge = res.challenge;
    state.session = res.session;
  } catch (err) {
    state.errorMessage = err.message || 'Unable to start a new age check.';
  } finally {
    state.busy = false;
    render();
  }
}

async function findNextStranger({ blockPair = false } = {}) {
  if (!state.sessionId) return;
  state.findingNext = true;
  state.partnerEnded = false;
  state.confirmStop = false;
  state.messages = [];
  state.partnerTyping = false;
  state.safetyBanner = null;
  state.errorMessage = '';
  cleanupPeer();
  render();

  try {
    if (blockPair) {
      await apiFetch(
        '/api/v1/matchmaking/leave',
        { method: 'POST', body: JSON.stringify({ blockPair: true }) },
        { useSession: true }
      );
    }
    const res = await apiFetch(
      '/api/v1/matchmaking/join',
      { method: 'POST', body: '{}' },
      { useSession: true }
    );
    state.session = res.session;
    state.waitEstimateSeconds = res.waitEstimateSeconds ?? null;
    if (isMatchedVerified()) {
      state.findingNext = false;
      if (state.path === '/chat/video') startVideoSignalling();
    }
  } catch (err) {
    state.findingNext = false;
    state.errorMessage = err.message || 'Could not find a new match right now.';
  }
  render();
}

async function leaveSessionAndGoHome() {
  if (state.sessionId) {
    try {
      await apiFetch(
        '/api/v1/matchmaking/leave',
        { method: 'POST', body: JSON.stringify({ terminateSession: true }) },
        { useSession: true }
      );
    } catch {}
  }
  clearSessionLocal();
  fetchHealthStats();
  navigate('/');
}

// --- WebRTC ---
function cleanupPeer() {
  if (peerConn) { try { peerConn.close(); } catch {} peerConn = null; }
  if (sigWs) { try { sigWs.close(4000); } catch {} sigWs = null; }
  state.rtcState = 'idle';
}

function stopAllMedia() {
  cleanupPeer();
  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }
  state.mediaReady = false;
}

async function requestCameraAndMic() {
  state.mediaError = '';
  state.mediaErrorType = '';
  if (!navigator.mediaDevices?.getUserMedia) {
    state.mediaErrorType = 'no_device';
    state.mediaError = 'Your browser does not support camera and microphone access. You can still use text chat.';
    render();
    return;
  }
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
      audio: true,
    });
    state.mediaReady = true;
    state.camEnabled = true;
    state.micEnabled = true;
    render();
    attachLocalStreamElement();
    if (isMatchedVerified()) {
      cleanupPeer();
      startVideoSignalling();
    }
  } catch (err) {
    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
      state.mediaErrorType = 'camera_denied';
      state.mediaError = 'Camera or microphone permission was denied. Allow access in your browser site settings and try again, or continue using text chat.';
    } else if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
      state.mediaErrorType = 'no_device';
      state.mediaError = 'No camera or microphone was detected on this device. You can still continue with text chat.';
    } else if (err.name === 'NotReadableError') {
      state.mediaErrorType = 'generic';
      state.mediaError = 'Your camera or microphone is already in use by another app. Close it and try again.';
    } else {
      state.mediaErrorType = 'generic';
      state.mediaError = 'Could not access your camera or microphone. You can retry or continue with text chat.';
    }
    render();
  }
}

function attachLocalStreamElement() {
  const el = document.getElementById('local-video');
  if (el && localStream && el.srcObject !== localStream) el.srcObject = localStream;
}

async function startVideoSignalling() {
  if (!state.sessionId || !isMatchedVerified() || sigWs) return;
  let iceServers = [{ urls: ['stun:stun.l.google.com:19302'] }];
  try {
    const cfg = await apiFetch('/api/v1/config/webrtc');
    if (Array.isArray(cfg.iceServers)) iceServers = cfg.iceServers;
    state.videoSafety = cfg.videoSafety;
  } catch {}

  peerConn = new RTCPeerConnection({ iceServers });
  state.rtcState = 'waiting_signal';
  if (localStream) {
    localStream.getTracks().forEach((t) => peerConn.addTrack(t, localStream));
  }
  peerConn.ontrack = (evt) => {
    const remote = document.getElementById('remote-video');
    if (remote && evt.streams[0]) remote.srcObject = evt.streams[0];
  };
  peerConn.onconnectionstatechange = () => {
    state.rtcState = peerConn?.connectionState || 'idle';
    render();
    attachLocalStreamElement();
  };

  let ticket;
  try {
    const issued = await apiFetch(
      '/api/v1/sessions/ws-ticket',
      { method: 'POST', body: JSON.stringify({ channel: 'signalling' }) },
      { useSession: true }
    );
    ticket = issued.ticket;
  } catch (err) {
    state.mediaError = err.message || 'Video connection could not be authorized.';
    state.rtcState = 'failed';
    cleanupPeer();
    render();
    return;
  }

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  sigWs = new WebSocket(`${proto}//${window.location.host}/ws/signalling?ticket=${encodeURIComponent(ticket)}`);

  peerConn.onicecandidate = (evt) => {
    if (evt.candidate && sigWs?.readyState === 1) {
      sigWs.send(JSON.stringify({ type: 'ice-candidate', candidate: evt.candidate }));
    }
  };
  sigWs.onmessage = async (evt) => {
    let data;
    try { data = JSON.parse(evt.data); } catch { return; }
    if (data.type === 'signalling_ready' && data.initiator) {
      const offer = await peerConn.createOffer();
      await peerConn.setLocalDescription(offer);
      sigWs.send(JSON.stringify({ type: 'offer', sdp: offer }));
      state.rtcState = 'connecting';
      render();
    } else if (data.type === 'offer' && data.sdp) {
      await peerConn.setRemoteDescription(new RTCSessionDescription(data.sdp));
      const answer = await peerConn.createAnswer();
      await peerConn.setLocalDescription(answer);
      sigWs.send(JSON.stringify({ type: 'answer', sdp: answer }));
      state.rtcState = 'connecting';
      render();
    } else if (data.type === 'answer' && data.sdp) {
      await peerConn.setRemoteDescription(new RTCSessionDescription(data.sdp));
    } else if (data.type === 'ice-candidate' && data.candidate) {
      try { await peerConn.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch {}
    } else if (data.type === 'error') {
      state.mediaError = data.message || 'Video signalling unavailable.';
      state.rtcState = 'failed';
      render();
    }
  };
}

// --- Admin Auth ---
async function initAdminAuth() {
  if (state.adminAuthReady) return;
  if (window.self !== window.top) state.adminShowOpenLink = true;
  normalizeLocalhostUrl();
  try {
    const fb = await getFirebaseClient();
    state.adminFb = fb;
    fb.onAuthStateChanged(fb.auth, (user) => {
      state.adminUser = user;
      state.adminAuthReady = true;
      if (casesUnsub) { casesUnsub(); casesUnsub = null; }
      if (user) {
        loadAdminOverview();
      } else {
        state.adminOverview = null;
        state.adminLiveLabel = '';
      }
      if (state.path === '/admin') render();
    });
  } catch (err) {
    state.adminAuthReady = true;
    state.adminAuthError = err.message || 'Firebase Auth unavailable in this browser.';
    render();
  }
}

async function loadAdminOverview() {
  if (!state.adminUser) return;
  state.adminApiError = '';
  try {
    const token = await state.adminUser.getIdToken();
    const data = await apiFetch('/api/v1/admin/overview', {}, { authToken: token });
    state.adminOverview = data;
    if (data.adminUser?.role === 'admin' && !casesUnsub && state.adminFb) {
      const fb = state.adminFb;
      const q = fb.query(
        fb.collection(fb.db, 'moderation_cases'),
        fb.orderBy('createdAt', 'desc'),
        fb.limit(50)
      );
      casesUnsub = fb.onSnapshot(
        q,
        (snap) => {
          state.adminLiveLabel = `Live: ${snap.size} cases`;
          if (state.adminOverview) {
            state.adminOverview.cases = snap.docs.map((d) => d.data());
            if (state.path === '/admin') render();
          }
        },
        (err) => {
          console.error('Firestore listener error:', err.message);
        }
      );
    }
  } catch (err) {
    state.adminApiError = err.message || 'Unable to load moderation overview.';
  }
  if (state.path === '/admin') render();
}

// --- Views ---
function renderHeader() {
  const showOnline = state.healthLoaded && !state.serverOffline;
  return `
    <header class="site-header">
      <div class="header-inner">
        <div class="brand-group">
          <button class="brand-btn" data-nav="/" aria-label="Drift home">
            <span class="brand-mark">${ICONS.chatBubble}</span>
            <span class="brand-name">drift</span>
          </button>
          <span class="brand-tagline">Talk to strangers!</span>
        </div>

        <div class="header-controls">
          <label class="sr-only" for="header-lang">Language</label>
          <select id="header-lang" class="lang-select" aria-label="Select Language">
            ${LANGUAGES.map(([code, label]) => `<option value="${code}" ${state.preferences.language === code ? 'selected' : ''}>${label}</option>`).join('')}
          </select>
          <button class="header-nav-link" data-nav="/admin">Moderation</button>
          <span id="header-online-pill" class="online-pill" ${showOnline ? '' : 'hidden'}>
            <span class="online-dot" aria-hidden="true"></span>
            <span><strong id="header-online-num">${state.onlineStats.activeSessions ?? 0}</strong> online</span>
          </span>
        </div>
      </div>
    </header>
  `;
}

function renderFooter() {
  return `
    <footer class="site-footer">
      <div class="footer-inner">
        <div class="footer-links">
          <button data-nav="/privacy">Privacy Policy</button>
          <button data-nav="/terms">Terms &amp; Conditions</button>
          <button data-nav="/guidelines">Community Guidelines</button>
          <button data-nav="/safety">Safety Information</button>
          <button data-nav="/report">Report an Issue</button>
        </div>
        <p class="footer-note">
          Drift is strictly for <strong>adults aged 18 and older</strong>. Conversations are not recorded by default; limited safety records may be retained for moderation and legal obligations. Draft policies are pending qualified legal review prior to public launch.
        </p>
      </div>
    </footer>
  `;
}

function renderPrefSummaryPills() {
  const p = state.preferences;
  const pills = [
    `<span class="badge badge-blue">${esc(languageLabel(p.language))}</span>`,
    `<span class="badge">${esc(INTENTION_LABELS[p.intention] || 'General')}</span>`,
  ];
  if (p.seeking !== 'any') pills.push(`<span class="badge">With: ${esc(SEEKING_LABELS[p.seeking] || p.seeking)}</span>`);
  if (p.interests.length > 0) pills.push(`<span class="badge badge-orange">${esc(p.interests.slice(0, 2).join(', '))}${p.interests.length > 2 ? ` +${p.interests.length - 2}` : ''}</span>`);
  return pills.join('');
}

function renderLanding() {
  const p = state.preferences;
  return `
    <div class="landing-shell">
      ${state.serverOffline ? `
        <div id="server-offline-banner" class="banner banner-rose mb-3 between" role="alert">
          <span>We're having trouble connecting to Drift servers right now. Please try again shortly.</span>
          <button class="btn btn-sm" id="retry-health-btn">Retry</button>
        </div>
      ` : ''}

      <section class="hero-card">
        <span class="eyebrow-pill">Adults 18+ only · One-on-one anonymous chat</span>
        <h1 class="hero-title">Meet someone new.</h1>
        <p class="hero-subtitle">
          Connect with strangers around the world through anonymous one-on-one conversations.
        </p>

        <div class="trust-row" aria-label="Platform principles">
          <span class="trust-item">${ICONS.userX} No public profiles</span>
          <span class="trust-item">${ICONS.lock} No mandatory registration</span>
          <span class="trust-item">${ICONS.eyeOff} No default recording</span>
          <span class="trust-item">${ICONS.shield} Safety &amp; moderation controls</span>
        </div>
      </section>

      <section class="mode-grid" aria-label="Choose a chat mode">
        <article class="mode-card mode-card-text">
          <div class="mode-card-head">
            <span class="mode-icon mode-icon-blue">${ICONS.chatBubble}</span>
            <span class="badge badge-blue">Recommended</span>
          </div>
          <div>
            <h2 class="mode-title">Text Chat</h2>
            <p class="mode-desc mt-1">
              Connect anonymously through instant real-time text messages. Switch to someone new anytime with one click.
            </p>
          </div>
          <div class="mode-meta">
            <strong>Safety:</strong> Automated text safety screening is active before messages are delivered. No recording by default.
          </div>
          <button id="start-text-chat-btn" class="btn btn-blue btn-lg w-full" data-start-mode="text">
            Start Text Chat
          </button>
        </article>

        <article class="mode-card mode-card-video">
          <div class="mode-card-head">
            <span class="mode-icon mode-icon-orange">${ICONS.video}</span>
            <span class="badge badge-orange">Browser Video</span>
          </div>
          <div>
            <h2 class="mode-title">Video Chat</h2>
            <p class="mode-desc mt-1">
              Talk face-to-face right in your browser with no app install. Mute your mic, turn off your camera, or leave anytime.
            </p>
          </div>
          <div class="mode-meta">
            <strong>Permissions &amp; notice:</strong> Camera and microphone access are requested only after verification and matching. Server-side AI video moderation is <strong>not active</strong> right now.
          </div>
          <button id="start-video-chat-btn" class="btn btn-orange btn-lg w-full" data-start-mode="video">
            Start Video Chat
          </button>
        </article>
      </section>

      <section class="prefs-card" aria-label="Matching preferences">
        <button class="prefs-toggle" id="toggle-prefs-btn" aria-expanded="${state.showMorePrefs ? 'true' : 'false'}">
          <span class="prefs-toggle-left">
            <span class="prefs-toggle-title">Matching preferences</span>
            <span class="prefs-summary-pills">${renderPrefSummaryPills()}</span>
          </span>
          <span class="prefs-chevron">${state.showMorePrefs ? 'Hide ▲' : 'Customize ▼'}</span>
        </button>

        ${state.showMorePrefs ? `
          <div class="prefs-body">
            <div class="prefs-section">
              <label class="field-label" for="landing-interest-input">Interests (pick up to 6)</label>
              <input
                id="landing-interest-input"
                type="text"
                placeholder="Type an interest from the list below and press Enter"
                value="${esc(state.interestDraft)}"
              />
              <div class="chips-wrap">
                ${PRESET_INTERESTS.map((item) => `
                  <button type="button" class="chip ${p.interests.includes(item) ? 'selected' : ''}" data-pref-interest="${esc(item)}">${esc(item)}</button>
                `).join('')}
              </div>
            </div>

            <div class="prefs-grid-4">
              <div>
                <label class="field-label" for="pref-language">Language</label>
                <select id="pref-language">
                  ${LANGUAGES.map(([code, label]) => `<option value="${code}" ${p.language === code ? 'selected' : ''}>${label}</option>`).join('')}
                </select>
              </div>
              <div>
                <label class="field-label" for="pref-intention">Matching intent</label>
                <select id="pref-intention">
                  <option value="general" ${p.intention === 'general' ? 'selected' : ''}>General conversation</option>
                  <option value="friendship" ${p.intention === 'friendship' ? 'selected' : ''}>Friendship</option>
                  <option value="dating" ${p.intention === 'dating' ? 'selected' : ''}>Dating</option>
                </select>
              </div>
              <div>
                <label class="field-label" for="pref-identity">Your identity (optional)</label>
                <select id="pref-identity">
                  <option value="unspecified" ${p.identity === 'unspecified' ? 'selected' : ''}>Prefer not to say</option>
                  <option value="woman" ${p.identity === 'woman' ? 'selected' : ''}>Woman</option>
                  <option value="man" ${p.identity === 'man' ? 'selected' : ''}>Man</option>
                  <option value="non_binary" ${p.identity === 'non_binary' ? 'selected' : ''}>Non-binary / Other</option>
                </select>
              </div>
              <div>
                <label class="field-label" for="pref-seeking">Match me with</label>
                <select id="pref-seeking">
                  <option value="any" ${p.seeking === 'any' ? 'selected' : ''}>Any (mutual)</option>
                  <option value="women" ${p.seeking === 'women' ? 'selected' : ''}>Women</option>
                  <option value="men" ${p.seeking === 'men' ? 'selected' : ''}>Men</option>
                </select>
              </div>
            </div>
            <p class="note-xs">
              Preferences are temporary, session-only, and strictly mutual — Drift never silently broadens your choices or infers identity from appearance or voice. Adult/explicit categories remain disabled.
            </p>
          </div>
        ` : ''}
      </section>

      <div class="safety-strip">
        <span>Adults 18+ only. Keep conversations respectful and never share private info.</span>
        <span class="safety-strip-links">
          <button class="link-btn" data-nav="/guidelines">Community Guidelines</button>
          <button class="link-btn" data-nav="/safety">Safety Information</button>
          <button class="link-btn" data-nav="/report">Report an Issue</button>
        </span>
      </div>
    </div>
  `;
}

function renderPrefSummaryBox() {
  const p = state.preferences;
  return `
    <div class="pref-summary-box">
      <div class="pref-summary-label">Your preferences</div>
      <div class="row">
        <span class="badge badge-blue">${esc(languageLabel(p.language))}</span>
        <span class="badge">${esc(INTENTION_LABELS[p.intention] || 'General conversation')}</span>
        ${p.seeking !== 'any' ? `<span class="badge">With: ${esc(SEEKING_LABELS[p.seeking] || p.seeking)}</span>` : ''}
        ${p.interests.map((item) => `<span class="badge badge-orange">${esc(item)}</span>`).join('')}
      </div>
    </div>
  `;
}

function renderDevSandboxPanel(verified, restricted, failed) {
  if (!state.sandboxDevToolsEnabled) return '';
  const s = state.session;
  return `
    <details class="dev-sandbox">
      <summary>Developer Sandbox Controls (Testing Only — Not Real Age Verification)</summary>
      <p class="note-xs">
        Visible only because this server is running in non-production sandbox mode. Ordinary production deployments never render these controls.
      </p>
      ${state.challenge && !verified ? `
        <p class="mono note-xs">Challenge: ${esc(state.challenge.challengeId)} · Session: ${esc(s?.sessionRef)}</p>
      ` : ''}
      ${!verified ? `
        <div class="row mt-3">
          <button id="age-verify-pass-btn" class="btn btn-blue btn-xs" data-age-outcome="verify" ${state.busy || restricted ? 'disabled' : ''}>Complete 18+ Test Check</button>
          <button class="btn btn-danger-soft btn-xs" data-age-outcome="fail" ${state.busy || restricted ? 'disabled' : ''}>Simulate Fail</button>
          <button class="btn btn-xs" data-age-outcome="expire" ${state.busy || restricted ? 'disabled' : ''}>Expired</button>
          <button class="btn btn-xs" data-age-outcome="tamper_signature" ${state.busy || restricted ? 'disabled' : ''}>Invalid Sig</button>
          <button class="btn btn-xs" data-age-outcome="mismatch_session" ${state.busy || restricted ? 'disabled' : ''}>Wrong Session</button>
        </div>
        <div class="row divider-row">
          ${failed ? `<button class="btn btn-xs" id="retry-age-btn">Start fresh check</button>` : ''}
          <button class="link-btn text-sm" id="test-spoof-btn">Test client spoof bypass</button>
          <button class="link-btn text-sm" id="test-queue-bypass-btn">Test direct Queue B join</button>
        </div>
        ${state.bypassResult ? `
          <div class="banner banner-green mt-3">
            <strong>${esc(state.bypassResult.label)}:</strong>
            ${state.bypassResult.blocked
              ? `Blocked (HTTP ${state.bypassResult.status}) — ${esc(state.bypassResult.reason)}`
              : 'Unexpectedly allowed'}
          </div>
        ` : ''}
      ` : `
        <div class="banner banner-green mt-3">
          Test assertion validated · Ref: <span class="mono">${esc(s?.ageAssurance?.providerReference)}</span>
        </div>
        <div class="mt-2">
          <button class="btn btn-xs" id="open-second-tab-btn">Open 2nd tab for local match test ↗</button>
        </div>
      `}
    </details>
  `;
}

function renderWaiting(modeLabel) {
  const s = state.session;
  const isVideo = modeLabel === 'Video';
  const verified = Boolean(s?.ageAssurance?.verified);
  const restricted = Boolean(s?.safety?.restricted);
  const status = s?.ageAssurance?.status || 'pending';
  const failed = ['failed', 'expired', 'invalid_signature', 'session_mismatch'].includes(status);
  const noProviderInProd = !verified && !restricted && !failed && state.ageAssuranceMode === 'sandbox' && !state.sandboxDevToolsEnabled;
  const longWait = verified && !restricted && (s?.queue?.waitSeconds ?? 0) >= 20;

  let visual = `<div class="spinner ${isVideo ? 'spinner-orange' : ''}" role="status" aria-label="Loading"></div>`;
  let title = 'Finding someone for you...';
  let subtitle = 'Looking for someone compatible. This may take a moment.';
  let detailNotice = '';

  if (restricted) {
    visual = `<div class="status-circle status-circle-err" aria-hidden="true">${ICONS.alert}</div>`;
    title = 'Conversation access paused';
    subtitle = s?.safety?.restrictionReason || 'Your session is currently restricted for safety review across text and video.';
  } else if (failed) {
    visual = `<div class="status-circle status-circle-err" aria-hidden="true">${ICONS.alert}</div>`;
    title = status === 'expired' ? 'Your age check expired' : "Age verification couldn't be completed";
    subtitle = state.errorMessage || s?.ageAssurance?.lastFailureReason || 'We could not confirm 18+ eligibility. You have not been matched with anyone.';
  } else if (noProviderInProd) {
    visual = `<div class="status-circle status-circle-warn" aria-hidden="true">${ICONS.alert}</div>`;
    title = 'Age verification is currently unavailable';
    subtitle = 'Live third-party 18+ verification is not yet enabled on this deployment, so matchmaking cannot begin yet. No messages or video have been enabled.';
  } else if (!verified) {
    subtitle = 'Completing your age verification securely.';
    detailNotice = 'You will be matched automatically once verification succeeds. Chat and video stay locked until both people are verified.';
  } else if (longWait) {
    detailNotice = 'No compatible verified adult is available right now. We never silently broaden your preferences — you can keep waiting or return home to adjust them.';
  }

  return `
    <div class="narrow-wrap">
      ${isVideo ? `
        <div class="banner banner-amber">
          <strong>Video notice:</strong> Camera and microphone permissions are requested only when you choose to turn them on. Server-side AI video moderation is <strong>not active</strong> right now. No default recording.
        </div>
      ` : ''}

      <div class="card waiting-card">
        <span class="badge ${isVideo ? 'badge-orange' : 'badge-blue'}">${isVideo ? 'Video Chat' : 'Text Chat'}</span>

        <div class="mt-4">${visual}</div>
        <h1 class="waiting-title">${title}</h1>
        <p class="waiting-sub">${esc(subtitle)}</p>

        ${detailNotice ? `<div class="banner banner-blue mt-4 text-left">${esc(detailNotice)}</div>` : ''}

        ${state.errorMessage && !failed ? `
          <div class="banner banner-rose mt-4 text-left" role="alert">${esc(state.errorMessage)}</div>
        ` : ''}

        ${verified && !restricted && typeof state.waitEstimateSeconds === 'number' && state.waitEstimateSeconds > 0 ? `
          <p class="wait-eta">Estimated wait: ~${state.waitEstimateSeconds}s</p>
        ` : ''}

        ${renderPrefSummaryBox()}

        <div class="row justify-center mt-5">
          ${failed && !restricted ? `
            <button class="btn btn-blue" id="retry-age-btn" ${state.busy ? 'disabled' : ''}>Try again</button>
          ` : ''}
          ${verified && !restricted && !s?.queue?.stage ? `
            <button class="btn btn-blue" id="rejoin-queue-btn">Resume matching</button>
          ` : ''}
          <button class="btn" id="leave-queue-btn">${noProviderInProd || restricted || failed ? 'Return home' : 'Cancel / Leave'}</button>
        </div>
      </div>

      ${renderDevSandboxPanel(verified, restricted, failed)}
    </div>
  `;
}

function renderConnectionStatus() {
  if (state.findingNext) {
    return `<span class="conn-status"><span class="conn-dot connecting"></span>Finding next stranger</span>`;
  }
  if (state.partnerEnded || !state.session?.match) {
    return `<span class="conn-status"><span class="conn-dot disconnected"></span>Disconnected</span>`;
  }
  if (state.wsStatus === 'connected') {
    return `<span class="conn-status"><span class="conn-dot connected"></span>Connected</span>`;
  }
  if (state.wsStatus === 'connecting') {
    return `<span class="conn-status"><span class="conn-dot connecting"></span>Connecting</span>`;
  }
  return `<span class="conn-status"><span class="conn-dot disconnected"></span>Disconnected</span>`;
}

function renderChatRoom(isVideo) {
  if (!state.sessionId || !state.session) {
    return `
      <div class="narrow-wrap">
        <div class="card waiting-card">
          <span class="badge ${isVideo ? 'badge-orange' : 'badge-blue'}">${isVideo ? 'Video Chat' : 'Text Chat'}</span>
          <h1 class="waiting-title">${state.busy ? 'Starting your session...' : `Start anonymous ${isVideo ? 'video' : 'text'} chat`}</h1>
          ${state.busy
            ? `<div class="spinner mt-4" role="status" aria-label="Starting session"></div><p class="waiting-sub">Preparing your anonymous waiting room.</p>`
            : `
              <p class="waiting-sub">
                Review our 18+ confirmation and safety terms before entering matchmaking.
              </p>
              ${state.errorMessage ? `<div class="banner banner-rose mt-4 text-left" role="alert">${esc(state.errorMessage)}</div>` : ''}
              <div class="row justify-center mt-5">
                <button class="btn" data-nav="/">Back</button>
                <button class="btn ${isVideo ? 'btn-orange' : 'btn-blue'}" data-start-mode="${isVideo ? 'video' : 'text'}">
                  ${isVideo ? 'Start Video Chat' : 'Start Text Chat'}
                </button>
              </div>
            `}
        </div>
      </div>
    `;
  }

  if (state.findingNext || !isMatchedVerified()) {
    return renderWaiting(isVideo ? 'Video' : 'Text');
  }

  const shared = state.session.match?.partnerSharedInterests || [];
  const canSend = !state.session.safety?.paused && !state.session.safety?.restricted && !state.partnerEnded && state.wsStatus === 'connected';
  const rtcConnected = state.rtcState === 'connected';

  return `
    <div class="chat-workspace ${isVideo ? '' : 'text-only'}">
      <div class="chat-layout ${isVideo ? '' : 'single-col'}">
        ${isVideo ? `
          <section class="video-stage" aria-label="Video conversation">
            <video id="remote-video" class="remote-video-el" autoplay playsinline></video>
            ${!rtcConnected ? `
              <div class="remote-placeholder">
                <div class="spinner spinner-orange" aria-hidden="true"></div>
                <strong>${state.rtcState === 'failed' ? 'Video connection interrupted' : 'Connecting video...'}</strong>
                <span class="text-sm">Your partner's video appears here once connected.</span>
              </div>
            ` : ''}

            <div class="video-top-overlay">
              <span class="video-pill">Stranger · ${rtcConnected ? 'Live' : 'Connecting'}</span>
              <span class="video-pill">No default recording · AI scan inactive</span>
            </div>

            <div class="local-pip">
              <video id="local-video" class="local-video-el" autoplay muted playsinline></video>
              ${!state.mediaReady ? `
                <div class="pip-empty">
                  <span>Camera &amp; mic off</span>
                  <button class="btn btn-blue btn-xs" id="enable-media-btn">Enable</button>
                </div>
              ` : ''}
            </div>

            <div class="video-controls-bar" role="toolbar" aria-label="Video controls">
              <button class="vctrl-btn ${!state.micEnabled && state.mediaReady ? 'off' : ''}" id="toggle-mic-btn" ${!state.mediaReady ? 'disabled' : ''}>
                ${state.micEnabled || !state.mediaReady ? ICONS.mic : ICONS.micOff}
                <span>${state.micEnabled || !state.mediaReady ? 'Mic' : 'Muted'}</span>
              </button>
              <button class="vctrl-btn ${!state.camEnabled && state.mediaReady ? 'off' : ''}" id="toggle-cam-btn" ${!state.mediaReady ? 'disabled' : ''}>
                ${state.camEnabled || !state.mediaReady ? ICONS.cam : ICONS.camOff}
                <span>${state.camEnabled || !state.mediaReady ? 'Camera' : 'Cam Off'}</span>
              </button>
              <button class="vctrl-btn primary" id="video-next-btn">Next Stranger</button>
              <button class="vctrl-btn danger" id="video-end-btn">End Chat</button>
              <button class="vctrl-btn" id="open-report-btn">${ICONS.flag}<span>Report</span></button>
            </div>
          </section>
        ` : ''}

        <section class="chat-panel" aria-label="Conversation">
          <div class="chat-header">
            <div class="partner-meta">
              <span class="partner-avatar" aria-hidden="true">S</span>
              <div>
                <div class="partner-title">
                  Stranger
                  ${shared.length ? `<span class="badge badge-orange ml-2">Likes ${esc(shared.slice(0, 2).join(', '))}</span>` : ''}
                </div>
                ${renderConnectionStatus()}
              </div>
            </div>
            <div class="row gap-6">
              <button class="btn btn-xs" id="chat-block-btn" title="Block this stranger and find someone new">Block</button>
              ${!isVideo ? `<button class="btn btn-danger-soft btn-xs" id="open-report-btn">${ICONS.flag}<span>Report</span></button>` : ''}
              <button class="btn btn-ghost btn-xs" id="chat-leave-btn">Home</button>
            </div>
          </div>

          ${state.mediaError ? `
            <div class="banner banner-rose banner-flush between" role="alert">
              <span>${esc(state.mediaError)}</span>
              <button class="btn btn-xs" id="retry-media-btn">Retry</button>
            </div>
          ` : ''}

          ${state.wsStatus === 'disconnected' && !state.partnerEnded ? `
            <div class="banner banner-amber banner-flush between" role="alert">
              <span>Connection lost. Reconnect to keep chatting.</span>
              <button class="btn btn-xs" id="reconnect-ws-btn">Reconnect</button>
            </div>
          ` : ''}

          ${state.safetyBanner ? `
            <div class="banner ${state.safetyBanner.level === 'critical' || state.safetyBanner.level === 'high' ? 'banner-rose' : state.safetyBanner.level === 'medium' ? 'banner-amber' : 'banner-blue'} banner-flush between" role="status">
              <span>${esc(state.safetyBanner.text)}</span>
              <button class="link-btn text-sm" id="dismiss-banner-btn">Dismiss</button>
            </div>
          ` : ''}

          <div class="messages-list" id="transcript-log" aria-live="polite">
            <div class="sys-notice">
              You're now connected with a stranger. Be kind, stay safe, and don't share personal info. (Not recorded by default.)
            </div>

            ${state.messages.map((m) => `
              <div class="bubble-row ${m.from === 'self' ? 'self' : 'partner'}">
                <div class="bubble">${esc(m.text)}</div>
                <span class="bubble-time">
                  ${m.from === 'self' ? 'You' : 'Stranger'} · ${new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
              </div>
            `).join('')}

            ${state.partnerTyping ? `
              <div class="typing-bubble" aria-label="Stranger is typing">
                <span class="typing-dots" aria-hidden="true"><span></span><span></span><span></span></span>
                <span>typing</span>
              </div>
            ` : ''}

            ${state.partnerEnded ? `
              <div class="sys-notice">
                Conversation ended. Ready to meet someone new?
              </div>
            ` : ''}
          </div>

          <form class="chat-composer" id="chat-send-form">
            <label class="sr-only" for="chat-message-input">Message</label>
            <input
              id="chat-message-input"
              class="chat-composer-input"
              type="text"
              maxlength="1200"
              autocomplete="off"
              placeholder="${state.session.safety?.paused ? 'Messaging paused for safety review...' : state.partnerEnded ? 'Conversation ended' : 'Type a message...'}"
              value="${esc(state.chatInput)}"
              ${!canSend ? 'disabled' : ''}
            />
            <button type="submit" class="btn btn-blue" ${!canSend ? 'disabled' : ''} aria-label="Send message">
              ${ICONS.send}
              <span>Send</span>
            </button>
          </form>
        </section>
      </div>

      ${!isVideo ? `
        <div class="chat-footer-bar">
          <div class="composer-actions">
            <button type="button" id="chat-next-btn" class="btn btn-blue">Next Stranger</button>
            <button type="button" id="chat-disconnect-btn" class="btn ${state.confirmStop ? 'btn-danger' : 'btn-danger-soft'}">
              ${state.confirmStop ? 'Confirm Disconnect' : 'Disconnect'}
            </button>
          </div>
          <span class="text-xs text-muted">
            Press Enter to send · Text safety checks active
          </span>
        </div>
      ` : ''}
    </div>
  `;
}

function renderAdmin() {
  if (!state.adminAuthReady) {
    return `
      <div class="narrow-wrap">
        <div class="card waiting-card">
          <div class="spinner" aria-hidden="true"></div>
          <p class="waiting-sub">Checking authentication…</p>
        </div>
      </div>
    `;
  }
  if (!state.adminUser) {
    return `
      <div class="narrow-wrap narrow-auth">
        <div class="card text-center">
          <h1 class="heading-24-mb">Moderation Console</h1>
          <p class="auth-copy">
            Protected access for authorized administrators and moderators. Verified Google Sign-In required.
            No unrestricted access to private video feeds.
          </p>
          <button id="admin-signin-btn" class="btn btn-blue btn-lg w-full mt-3">
            Sign in with Google
          </button>
          ${state.adminShowOpenLink ? `
            <div class="mt-3">
              <a href="${esc(window.location.href)}" target="_blank" rel="noopener noreferrer" class="auth-link">Open in Browser to Sign In ↗</a>
            </div>
          ` : ''}
          ${state.adminAuthError ? `<div class="banner banner-rose mt-4 text-left">${esc(state.adminAuthError)}</div>` : ''}
        </div>
      </div>
    `;
  }

  const ov = state.adminOverview;
  const m = ov?.metrics || {};
  const tab = state.adminTab;

  return `
    <div class="admin-wrap">
      <div class="card">
        <div class="between">
          <div>
            <h1 class="heading-24">Safety &amp; Moderation</h1>
            <div class="text-sm text-sub mt-1">
              <span class="mono">${esc(state.adminUser.email)}</span>
              · role: <strong>${esc(ov?.adminUser?.role || 'checking')}</strong>
              ${state.adminLiveLabel ? ` · ${esc(state.adminLiveLabel)}` : ''}
            </div>
          </div>
          <div class="row">
            <button class="btn btn-sm" id="admin-refresh-btn">Refresh</button>
            <button class="btn btn-sm" id="admin-signout-btn">Sign out</button>
          </div>
        </div>

        ${state.adminApiError ? `<div class="banner banner-rose mt-4">${esc(state.adminApiError)}</div>` : ''}

        <div class="admin-kpis">
          <div class="kpi-box"><div class="metric-lbl">Active</div><div class="metric-num">${m.activeSessions ?? 0}</div></div>
          <div class="kpi-box"><div class="metric-lbl">Queue A</div><div class="metric-num">${m.queueACount ?? 0}</div></div>
          <div class="kpi-box"><div class="metric-lbl">Queue B</div><div class="metric-num text-blue">${m.queueBCount ?? 0}</div></div>
          <div class="kpi-box"><div class="metric-lbl">Text / Video</div><div class="metric-num">${m.activeTextChats ?? 0}/${m.activeVideoChats ?? 0}</div></div>
          <div class="kpi-box"><div class="metric-lbl">Pending cases</div><div class="metric-num ${(m.pendingCases ?? 0) > 0 ? 'text-danger' : ''}">${m.pendingCases ?? 0}</div></div>
          <div class="kpi-box"><div class="metric-lbl">Open reports</div><div class="metric-num ${(m.openReports ?? 0) > 0 ? 'text-danger' : ''}">${m.openReports ?? 0}</div></div>
        </div>

        <input id="admin-note-input" type="text" value="${esc(state.adminNote)}" placeholder="Optional decision note for your next moderation action..." />

        <div class="tabs">
          ${[
            ['cases', `Safety Cases (${ov?.cases?.length ?? 0})`],
            ['reports', `Reports (${ov?.reports?.length ?? 0})`],
            ['sessions', `Active Sessions (${ov?.sessions?.length ?? 0})`],
            ['age', `Age Checks (${ov?.ageEvents?.length ?? 0})`],
            ['audit', `Audit Trail (${ov?.auditEvents?.length ?? 0})`],
          ].map(([id, label]) => `<button class="tab-btn ${tab === id ? 'active' : ''}" data-admin-tab="${id}">${label}</button>`).join('')}
        </div>

        ${tab === 'cases' ? `
          <div class="stack">
            ${(ov?.cases || []).length === 0 ? `<div class="p-empty">No moderation cases yet.</div>` : ''}
            ${(ov?.cases || []).map((c) => `
              <div class="banner banner-soft between">
                <div>
                  <span class="mono"><strong>${esc(c.caseId)}</strong></span>
                  <span class="badge ${c.severity === 'critical' ? 'badge-red' : c.severity === 'high' ? 'badge-amber' : ''}">${esc(c.severity)}</span>
                  <span class="badge">${esc(c.status)}</span>
                  <div class="mt-1">${esc(c.category)} · Session <span class="mono">${esc(c.sessionReference)}</span></div>
                  <div class="text-muted">${esc(c.reviewNotes)}</div>
                </div>
                <div class="row">
                  <button class="btn btn-sm" data-case-id="${esc(c.caseId)}" data-case-action="claim">Claim</button>
                  <button class="btn btn-amber-soft btn-sm" data-case-id="${esc(c.caseId)}" data-case-action="pause_session">Pause</button>
                  <button class="btn btn-danger-soft btn-sm" data-case-id="${esc(c.caseId)}" data-case-action="restrict_session">Restrict</button>
                  <button class="btn btn-green btn-sm" data-case-id="${esc(c.caseId)}" data-case-action="close">Close</button>
                </div>
              </div>
            `).join('')}
          </div>
        ` : ''}

        ${tab === 'reports' ? `
          <div class="stack">
            ${(ov?.reports || []).length === 0 ? `<div class="p-empty">No reports submitted yet.</div>` : ''}
            ${(ov?.reports || []).map((r) => `
              <div class="banner banner-soft between">
                <div>
                  <span class="mono"><strong>${esc(r.reportId)}</strong></span>
                  <strong class="text-danger ml-2">${esc(r.category)}</strong>
                  <span class="badge">${esc(r.status)}</span>
                  <div class="mt-1">${esc(r.description || 'No description provided.')}</div>
                </div>
                <div class="row">
                  <button class="btn btn-green btn-sm" data-report-id="${esc(r.reportId)}" data-report-status="resolved">Resolve</button>
                  <button class="btn btn-sm" data-report-id="${esc(r.reportId)}" data-report-status="dismissed">Dismiss</button>
                </div>
              </div>
            `).join('')}
          </div>
        ` : ''}

        ${tab === 'sessions' ? `
          <div class="table-wrap">
            <table>
              <thead><tr><th>Session Ref</th><th>State</th><th>Queue</th><th>Age Check</th><th>Risk</th><th>Action</th></tr></thead>
              <tbody>
                ${(ov?.sessions || []).length === 0 ? `<tr><td colspan="6" class="empty-cell">No active sessions.</td></tr>` : ''}
                ${(ov?.sessions || []).map((s) => `
                  <tr>
                    <td class="mono">${esc(s.sessionRef)}</td>
                    <td class="mono">${esc(s.state)}</td>
                    <td>${s.queueStage ? `Queue ${esc(s.queueStage)}` : '—'}</td>
                    <td class="${s.ageVerified ? 'text-green' : 'text-amber'}">${s.ageVerified ? 'Verified 18+' : esc(s.ageStatus)}</td>
                    <td>${esc(s.riskLevel)}</td>
                    <td>${s.restricted ? `<span class="badge badge-red">Restricted</span>` : `<button class="btn btn-danger-soft btn-sm" data-restrict-ref="${esc(s.sessionRef)}">Restrict</button>`}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        ` : ''}

        ${tab === 'age' ? `
          <div class="table-wrap">
            <table>
              <thead><tr><th>Event ID</th><th>Session</th><th>Result</th><th>Method</th><th>Time</th></tr></thead>
              <tbody>
                ${(ov?.ageEvents || []).length === 0 ? `<tr><td colspan="5" class="empty-cell">No verification events yet.</td></tr>` : ''}
                ${(ov?.ageEvents || []).map((e) => `
                  <tr>
                    <td class="mono">${esc(e.eventId)}</td>
                    <td class="mono">${esc(e.sessionReference)}</td>
                    <td class="${e.eligibilityStatus === 'verified_adult' ? 'text-green' : 'text-danger'}">${esc(e.eligibilityStatus)}</td>
                    <td class="mono">${esc(e.verificationMethod)}</td>
                    <td>${new Date(e.verifiedAt).toLocaleString()}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        ` : ''}

        ${tab === 'audit' ? `
          <div class="stack">
            ${(ov?.auditEvents || []).length === 0 ? `<div class="p-empty">No audit events recorded yet.</div>` : ''}
            ${(ov?.auditEvents || []).map((a) => `
              <div class="banner banner-soft between">
                <div><strong class="mono">${esc(a.actionType)}</strong> · ${esc(a.summary)}</div>
                <div class="mono text-xs text-muted">${esc(a.actorReference)} → ${esc(a.targetReference)}</div>
              </div>
            `).join('')}
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

function renderLegal(type) {
  let title = 'Privacy Policy';
  let body = `
    <p><strong>1. Minimal data:</strong> No account, email, phone number, or public username is required. Sessions are temporary and expire automatically.</p>
    <p><strong>2. Age assurance:</strong> Drift does not store raw identity documents, face images, or biometric templates. Only minimized eligibility metadata is retained. Live third-party verification must be configured and legally reviewed before public launch.</p>
    <p><strong>3. No default recording:</strong> Text and video conversations are not recorded by default. Messages clear when a conversation ends.</p>
    <p><strong>4. Anonymity limitations:</strong> Enforceable adult-only restrictions and cross-session blocking require limited pseudonymous safety records. Complete untraceability is not guaranteed.</p>
    <p><strong>5. India compliance baseline:</strong> Draft structured for qualified legal review against IT Act 2000, IT Rules 2021, DPDP Act 2023, DPDP Rules 2025, and POCSO Act 2012.</p>
  `;
  if (type === 'terms') {
    title = 'Terms & Conditions';
    body = `
      <p><strong>Adults 18+ only:</strong> Checking the age confirmation box is a declaration only, not proof of age. Matching remains blocked until server-side age assurance succeeds.</p>
      <p><strong>Prohibited conduct:</strong> Minor participation, grooming, exploitation, threats, coercion, harassment, hate speech, scams, and verification bypass attempts are strictly prohibited.</p>
      <p><strong>Mutual matchmaking:</strong> Drift never silently broadens your preferences and cannot guarantee a match when no compatible verified adult is waiting.</p>
    `;
  } else if (type === 'guidelines') {
    title = 'Community Guidelines';
    body = `
      <ul>
        <li>Treat everyone respectfully and honor boundaries when someone disconnects.</li>
        <li>Zero tolerance for minors, grooming, sexual exploitation, or abusive behavior.</li>
        <li>Never share phone numbers, home addresses, OTPs, passwords, or payment details.</li>
        <li>Report unsafe behavior immediately using the Report button.</li>
      </ul>
    `;
  } else if (type === 'safety') {
    title = 'Safety Information';
    body = `
      <p><strong>Verified-only matching:</strong> Unverified visitors cannot exchange text or video until server-side age verification succeeds.</p>
      <p><strong>Cross-mode protections:</strong> Safety restrictions apply across both text and video immediately.</p>
      <p><strong>Text safety screening:</strong> Automated baseline screening runs before text messages are relayed and may pause or restrict high-risk conversations.</p>
      <p><strong>Video moderation notice:</strong> Server-side AI video moderation is <strong>not active</strong> on this deployment. Do not rely on automated video screening.</p>
    `;
  } else if (type === 'report') {
    title = 'Report an Issue';
    body = state.pubReportDone
      ? `
        <div class="banner banner-green">
          <strong>Report submitted.</strong> Reference: <span class="mono">${esc(state.pubReportDone.reportId)}</span><br/>
          ${esc(state.pubReportDone.message)}
        </div>
        <button class="btn mt-4" id="pub-report-reset-btn">Submit another report</button>
      `
      : `
        <form id="public-report-form" class="stack">
          <div>
            <label class="field-label" for="pub-cat">Category</label>
            <select id="pub-cat">
              <option value="safety_concern">Safety or minor-protection concern</option>
              <option value="grievance_redressal">Grievance redressal / legal notice</option>
              <option value="privacy_request">Privacy or data request</option>
              <option value="technical_bug">Technical issue</option>
            </select>
          </div>
          <div>
            <label class="field-label" for="pub-desc">Description</label>
            <textarea id="pub-desc" rows="4" maxlength="1000" required placeholder="Describe the issue or share a reference ID..."></textarea>
          </div>
          <div>
            <label class="field-label" for="pub-email">Contact email (optional)</label>
            <input id="pub-email" type="email" placeholder="you@example.com" />
          </div>
          ${state.pubReportError ? `<div class="banner banner-rose" role="alert">${esc(state.pubReportError)}</div>` : ''}
          <div>
            <button class="btn btn-blue" type="submit" ${state.pubReportSubmitting ? 'disabled' : ''}>
              ${state.pubReportSubmitting ? 'Submitting…' : 'Submit report'}
            </button>
          </div>
        </form>
      `;
  }
  return `
    <div class="narrow-wrap">
      <div class="banner banner-amber">
        <strong>Draft policy — legal review required:</strong> Not legal advice or compliance certification.
      </div>
      <div class="card">
        <div class="between mb-3">
          <h1 class="heading-26">${title}</h1>
          <button class="btn btn-sm" data-nav="/">Back</button>
        </div>
        <div class="text-lg-body">${body}</div>
      </div>
    </div>
  `;
}

function renderConsentModal() {
  if (!state.consentModalMode) return '';
  const c = state.consentChecks;
  const ready = c.adult && c.terms && c.privacy;
  const isVideo = state.consentModalMode === 'video';
  return `
    <div class="modal-backdrop" id="consent-backdrop">
      <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="consent-title">
        <div class="modal-head">
          <div>
            <span class="badge ${isVideo ? 'badge-orange' : 'badge-blue'}">${isVideo ? 'Video Chat' : 'Text Chat'}</span>
            <h2 id="consent-title" class="heading-20 mt-2">Before you start</h2>
          </div>
          <button class="btn btn-ghost btn-xs" id="consent-close-x" aria-label="Close dialog">${ICONS.close}</button>
        </div>
        <p class="auth-copy">
          Please review and confirm each item below before entering our waiting room.
        </p>

        <div class="consent-list">
          <label class="check-card ${c.adult ? 'checked' : ''}">
            <input id="chk-adult" type="checkbox" ${c.adult ? 'checked' : ''} />
            <span>
              <strong>I confirm that I am 18 years or older.</strong>
              <span class="check-sub">This declaration is not proof of age. Age verification is checked separately on our server.</span>
            </span>
          </label>
          <label class="check-card ${c.terms ? 'checked' : ''}">
            <input id="chk-terms" type="checkbox" ${c.terms ? 'checked' : ''} />
            <span>
              I agree to the <button type="button" class="link-btn" data-nav-close-consent="/terms">Terms and Conditions</button> and <button type="button" class="link-btn" data-nav-close-consent="/guidelines">Community Guidelines</button>.
            </span>
          </label>
          <label class="check-card ${c.privacy ? 'checked' : ''}">
            <input id="chk-privacy" type="checkbox" ${c.privacy ? 'checked' : ''} />
            <span>
              I understand the <button type="button" class="link-btn" data-nav-close-consent="/privacy">privacy policy</button> and <button type="button" class="link-btn" data-nav-close-consent="/safety">safety information</button>.
              <span class="check-sub">No default recording. Limited safety records may be kept for moderation and legal compliance.</span>
            </span>
          </label>
        </div>

        <div class="row justify-end mt-4">
          <button type="button" class="btn" id="consent-cancel-btn">Cancel</button>
          <button type="button" class="btn ${isVideo ? 'btn-orange' : 'btn-blue'}" id="consent-confirm-btn" ${ready ? '' : 'disabled'}>
            Continue
          </button>
        </div>
      </div>
    </div>
  `;
}

function renderReportModal() {
  if (!state.reportOpen) return '';
  return `
    <div class="modal-backdrop" id="report-backdrop">
      <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="report-title">
        <div class="modal-head">
          <div>
            <h2 id="report-title" class="heading-20">Report this user</h2>
            <p class="text-sm text-muted mt-1 m-0">Drift sends minimal report metadata only — conversations are not recorded by default.</p>
          </div>
          <button class="btn btn-ghost btn-xs" id="close-report-x" aria-label="Close report dialog">${ICONS.close}</button>
        </div>

        ${state.reportResult ? `
          <div class="banner banner-green mt-3" role="status">
            <strong>Report received. Thank you for helping keep Drift safe.</strong><br/>
            <span class="mono text-xs">Ref: ${esc(state.reportResult.reportId)} · Case: ${esc(state.reportResult.caseId)}</span>
          </div>
          <div class="row justify-end mt-4">
            <button type="button" class="btn btn-blue" id="close-report-btn">Done</button>
          </div>
        ` : `
          <form id="report-submit-form" class="stack mt-3">
            <div>
              <span class="field-label">Select a reason</span>
              <div class="report-cats">
                ${REPORT_CATEGORIES.map(([id, label]) => `
                  <button type="button" class="report-cat-btn ${state.reportCategory === id ? 'selected' : ''}" data-rpt-cat="${id}">${label}</button>
                `).join('')}
              </div>
            </div>
            <div>
              <label class="field-label" for="rpt-desc">Additional details (optional)</label>
              <textarea id="rpt-desc" rows="3" maxlength="1000" placeholder="Share anything relevant for our safety team...">${esc(state.reportDesc)}</textarea>
              <div class="char-count" id="rpt-char-count">${state.reportDesc.length}/1000</div>
            </div>
            <label class="check-card ${state.reportEndConv ? 'checked' : ''}">
              <input id="rpt-end" type="checkbox" ${state.reportEndConv ? 'checked' : ''} />
              <span>End this conversation and avoid matching with this user again.</span>
            </label>
            ${state.reportError ? `<div class="banner banner-rose" role="alert">${esc(state.reportError)}</div>` : ''}
            <div class="row justify-end mt-2">
              <button type="button" class="btn" id="close-report-btn" ${state.reportSubmitting ? 'disabled' : ''}>Cancel</button>
              <button type="submit" class="btn btn-danger" ${state.reportSubmitting ? 'disabled' : ''}>
                ${state.reportSubmitting ? 'Submitting…' : 'Submit report'}
              </button>
            </div>
          </form>
        `}
      </div>
    </div>
  `;
}

function render() {
  // Preserve active text input focus & caret across real-time WebSocket updates
  const activeEl = document.activeElement;
  const activeId = activeEl?.id || '';
  const selStart = typeof activeEl?.selectionStart === 'number' ? activeEl.selectionStart : null;
  const selEnd = typeof activeEl?.selectionEnd === 'number' ? activeEl.selectionEnd : null;

  const isChatRoute = state.path === '/chat/text' || state.path === '/chat/video';
  let content = renderLanding();
  if (state.path === '/chat/text') content = renderChatRoom(false);
  else if (state.path === '/chat/video') content = renderChatRoom(true);
  else if (state.path === '/admin') content = renderAdmin();
  else if (state.path === '/privacy') content = renderLegal('privacy');
  else if (state.path === '/terms') content = renderLegal('terms');
  else if (state.path === '/guidelines') content = renderLegal('guidelines');
  else if (state.path === '/safety') content = renderLegal('safety');
  else if (state.path === '/report') content = renderLegal('report');

  document.getElementById('app').innerHTML = `
    <div class="shell">
      ${renderHeader()}
      <main>${content}</main>
      ${isChatRoute && isMatchedVerified() && !state.findingNext ? '' : renderFooter()}
      ${renderConsentModal()}
      ${renderReportModal()}
    </div>
  `;
  attachEvents();
  if (state.path === '/chat/video') attachLocalStreamElement();

  if (activeId && ['chat-message-input', 'landing-interest-input', 'admin-note-input', 'rpt-desc'].includes(activeId)) {
    const nextEl = document.getElementById(activeId);
    if (nextEl && !nextEl.disabled) {
      nextEl.focus({ preventScroll: true });
      if (selStart !== null && selEnd !== null && typeof nextEl.setSelectionRange === 'function') {
        try { nextEl.setSelectionRange(selStart, selEnd); } catch {}
      }
    }
  }
}

function attachEvents() {
  document.querySelectorAll('[data-nav]').forEach((el) => {
    el.onclick = () => navigate(el.getAttribute('data-nav'));
  });
  document.querySelectorAll('[data-nav-close-consent]').forEach((el) => {
    el.onclick = () => {
      state.consentModalMode = null;
      navigate(el.getAttribute('data-nav-close-consent'));
    };
  });

  const retryHealth = document.getElementById('retry-health-btn');
  if (retryHealth) retryHealth.onclick = () => fetchHealthStats().then(render);

  const hdrLang = document.getElementById('header-lang');
  if (hdrLang) hdrLang.onchange = () => {
    state.preferences.language = hdrLang.value;
    const prefLang = document.getElementById('pref-language');
    if (prefLang) prefLang.value = hdrLang.value;
    if (state.showMorePrefs) render();
  };

  document.querySelectorAll('[data-start-mode]').forEach((el) => {
    el.onclick = () => {
      state.consentModalMode = el.getAttribute('data-start-mode');
      state.consentChecks = { adult: false, terms: false, privacy: false };
      render();
    };
  });

  // Landing preferences
  const togglePrefs = document.getElementById('toggle-prefs-btn');
  if (togglePrefs) togglePrefs.onclick = () => { state.showMorePrefs = !state.showMorePrefs; render(); };

  const intInput = document.getElementById('landing-interest-input');
  if (intInput) {
    intInput.oninput = () => { state.interestDraft = intInput.value; };
    intInput.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const val = state.interestDraft.trim();
        const match = PRESET_INTERESTS.find((x) => x.toLowerCase() === val.toLowerCase());
        if (match && !state.preferences.interests.includes(match) && state.preferences.interests.length < 6) {
          state.preferences.interests = [...state.preferences.interests, match];
        }
        state.interestDraft = '';
        render();
      }
    };
  }
  document.querySelectorAll('[data-pref-interest]').forEach((el) => {
    el.onclick = () => {
      const item = el.getAttribute('data-pref-interest');
      const cur = state.preferences.interests;
      if (cur.includes(item)) {
        const next = cur.filter((x) => x !== item);
        state.preferences.interests = next.length ? next : ['General'];
      } else if (cur.length < 6) {
        state.preferences.interests = [...cur, item];
      }
      render();
    };
  });
  const langSel = document.getElementById('pref-language');
  if (langSel) langSel.onchange = () => {
    state.preferences.language = langSel.value;
    if (hdrLang) hdrLang.value = langSel.value;
    render();
  };
  const intenSel = document.getElementById('pref-intention');
  if (intenSel) intenSel.onchange = () => { state.preferences.intention = intenSel.value; render(); };
  const idSel = document.getElementById('pref-identity');
  if (idSel) idSel.onchange = () => { state.preferences.identity = idSel.value; };
  const seekSel = document.getElementById('pref-seeking');
  if (seekSel) seekSel.onchange = () => { state.preferences.seeking = seekSel.value; render(); };

  // Consent modal
  const cBackdrop = document.getElementById('consent-backdrop');
  if (cBackdrop) cBackdrop.onclick = (e) => {
    if (e.target === cBackdrop) { state.consentModalMode = null; render(); }
  };
  const chkA = document.getElementById('chk-adult');
  if (chkA) chkA.onchange = () => { state.consentChecks.adult = chkA.checked; render(); };
  const chkT = document.getElementById('chk-terms');
  if (chkT) chkT.onchange = () => { state.consentChecks.terms = chkT.checked; render(); };
  const chkP = document.getElementById('chk-privacy');
  if (chkP) chkP.onchange = () => { state.consentChecks.privacy = chkP.checked; render(); };
  const cCancel = document.getElementById('consent-cancel-btn');
  if (cCancel) cCancel.onclick = () => { state.consentModalMode = null; render(); };
  const cCloseX = document.getElementById('consent-close-x');
  if (cCloseX) cCloseX.onclick = () => { state.consentModalMode = null; render(); };
  const cConfirm = document.getElementById('consent-confirm-btn');
  if (cConfirm) cConfirm.onclick = () => {
    const mode = state.consentModalMode;
    state.consentModalMode = null;
    beginQueueFirstSession(mode);
  };

  // Developer sandbox controls (only present when state.sandboxDevToolsEnabled === true)
  document.querySelectorAll('[data-age-outcome]').forEach((el) => {
    el.onclick = () => submitSandboxAgeCheck(el.getAttribute('data-age-outcome'));
  });
  const retryBtn = document.getElementById('retry-age-btn');
  if (retryBtn) retryBtn.onclick = retryAgeCheck;
  const spoofBtn = document.getElementById('test-spoof-btn');
  if (spoofBtn) spoofBtn.onclick = async () => {
    try {
      await apiFetch('/api/v1/age-assurance/callback', { method: 'POST', body: JSON.stringify({ age_verified: true }) }, { useSession: true });
      state.bypassResult = { label: 'Client spoof test', blocked: false };
    } catch (err) {
      state.bypassResult = { label: 'Client spoof test', blocked: true, status: err.status, reason: err.payload?.reason || err.message };
    }
    render();
  };
  const qbBtn = document.getElementById('test-queue-bypass-btn');
  if (qbBtn) qbBtn.onclick = async () => {
    try {
      await apiFetch('/api/v1/matchmaking/join', { method: 'POST', body: '{}' }, { useSession: true });
      state.bypassResult = { label: 'Direct Queue B join', blocked: false };
    } catch (err) {
      state.bypassResult = { label: 'Direct Queue B join', blocked: true, status: err.status, reason: err.message };
    }
    render();
  };
  const rejoinBtn = document.getElementById('rejoin-queue-btn');
  if (rejoinBtn) rejoinBtn.onclick = () => findNextStranger();
  const leaveQueueBtn = document.getElementById('leave-queue-btn');
  if (leaveQueueBtn) leaveQueueBtn.onclick = leaveSessionAndGoHome;
  const secondTab = document.getElementById('open-second-tab-btn');
  if (secondTab) secondTab.onclick = () => {
    window.open(state.path === '/chat/video' ? '/chat/video' : '/chat/text', '_blank', 'noopener,noreferrer');
  };

  // Chat
  const msgInput = document.getElementById('chat-message-input');
  if (msgInput) {
    msgInput.oninput = () => {
      state.chatInput = msgInput.value;
      if (chatWs?.readyState === 1) {
        chatWs.send(JSON.stringify({ type: 'typing', isTyping: Boolean(msgInput.value) }));
        clearTimeout(typingTimer);
        typingTimer = setTimeout(() => {
          if (chatWs?.readyState === 1) chatWs.send(JSON.stringify({ type: 'typing', isTyping: false }));
        }, 2000);
      }
    };
  }
  const chatForm = document.getElementById('chat-send-form');
  if (chatForm) {
    chatForm.onsubmit = (e) => {
      e.preventDefault();
      const text = state.chatInput.trim();
      if (!text || chatWs?.readyState !== 1) return;
      chatWs.send(JSON.stringify({ type: 'message', text }));
      chatWs.send(JSON.stringify({ type: 'typing', isTyping: false }));
      state.chatInput = '';
      if (msgInput) msgInput.value = '';
    };
  }
  const nextBtn = document.getElementById('chat-next-btn');
  if (nextBtn) nextBtn.onclick = () => findNextStranger();
  const videoNextBtn = document.getElementById('video-next-btn');
  if (videoNextBtn) videoNextBtn.onclick = () => findNextStranger();
  const videoEndBtn = document.getElementById('video-end-btn');
  if (videoEndBtn) videoEndBtn.onclick = leaveSessionAndGoHome;

  const discBtn = document.getElementById('chat-disconnect-btn');
  if (discBtn) discBtn.onclick = async () => {
    if (!state.confirmStop) {
      state.confirmStop = true;
      render();
      return;
    }
    await leaveSessionAndGoHome();
  };
  const blockBtn = document.getElementById('chat-block-btn');
  if (blockBtn) blockBtn.onclick = () => findNextStranger({ blockPair: true });
  const leaveBtn = document.getElementById('chat-leave-btn');
  if (leaveBtn) leaveBtn.onclick = leaveSessionAndGoHome;
  const dismissBanner = document.getElementById('dismiss-banner-btn');
  if (dismissBanner) dismissBanner.onclick = () => { state.safetyBanner = null; render(); };
  const reconnectBtn = document.getElementById('reconnect-ws-btn');
  if (reconnectBtn) reconnectBtn.onclick = () => { connectChatWs(); render(); };

  // Video
  const enMedia = document.getElementById('enable-media-btn');
  if (enMedia) enMedia.onclick = requestCameraAndMic;
  const retryMedia = document.getElementById('retry-media-btn');
  if (retryMedia) retryMedia.onclick = requestCameraAndMic;
  const togCam = document.getElementById('toggle-cam-btn');
  if (togCam) togCam.onclick = () => {
    if (!localStream) return;
    state.camEnabled = !state.camEnabled;
    localStream.getVideoTracks().forEach((t) => { t.enabled = state.camEnabled; });
    render();
    attachLocalStreamElement();
  };
  const togMic = document.getElementById('toggle-mic-btn');
  if (togMic) togMic.onclick = () => {
    if (!localStream) return;
    state.micEnabled = !state.micEnabled;
    localStream.getAudioTracks().forEach((t) => { t.enabled = state.micEnabled; });
    render();
    attachLocalStreamElement();
  };

  // Report modal
  const rBackdrop = document.getElementById('report-backdrop');
  if (rBackdrop) rBackdrop.onclick = (e) => {
    if (e.target === rBackdrop && !state.reportSubmitting) { state.reportOpen = false; render(); }
  };
  const openRpt = document.getElementById('open-report-btn');
  if (openRpt) openRpt.onclick = () => { state.reportOpen = true; state.reportResult = null; state.reportError = ''; render(); };
  const closeRpt = document.getElementById('close-report-btn');
  if (closeRpt) closeRpt.onclick = () => { state.reportOpen = false; render(); };
  const closeRptX = document.getElementById('close-report-x');
  if (closeRptX) closeRptX.onclick = () => { state.reportOpen = false; render(); };
  document.querySelectorAll('[data-rpt-cat]').forEach((el) => {
    el.onclick = () => { state.reportCategory = el.getAttribute('data-rpt-cat'); render(); };
  });
  const rptDesc = document.getElementById('rpt-desc');
  if (rptDesc) rptDesc.oninput = () => {
    state.reportDesc = rptDesc.value;
    const cnt = document.getElementById('rpt-char-count');
    if (cnt) cnt.textContent = `${rptDesc.value.length}/1000`;
  };
  const rptEnd = document.getElementById('rpt-end');
  if (rptEnd) rptEnd.onchange = () => { state.reportEndConv = rptEnd.checked; render(); };
  const rptForm = document.getElementById('report-submit-form');
  if (rptForm) rptForm.onsubmit = async (e) => {
    e.preventDefault();
    state.reportSubmitting = true;
    state.reportError = '';
    render();
    try {
      const res = await apiFetch('/api/v1/reports/create', {
        method: 'POST',
        body: JSON.stringify({
          category: state.reportCategory,
          description: state.reportDesc,
          endConversation: state.reportEndConv,
        }),
      }, { useSession: true });
      state.reportResult = res;
      if (res.session) state.session = res.session;
      if (state.reportEndConv) {
        state.messages = [];
        state.partnerEnded = true;
        cleanupPeer();
      }
    } catch (err) {
      state.reportError = err.payload?.code === 'DUPLICATE_REPORT'
        ? 'You have already submitted this report for the current conversation.'
        : (err.message || 'Could not submit report. Please try again.');
    } finally {
      state.reportSubmitting = false;
      render();
    }
  };

  // Public report
  const pubReset = document.getElementById('pub-report-reset-btn');
  if (pubReset) pubReset.onclick = () => { state.pubReportDone = null; state.pubReportError = ''; render(); };
  const pubForm = document.getElementById('public-report-form');
  if (pubForm) pubForm.onsubmit = async (e) => {
    e.preventDefault();
    state.pubReportSubmitting = true;
    state.pubReportError = '';
    const category = document.getElementById('pub-cat').value;
    const description = document.getElementById('pub-desc').value;
    const contactEmail = document.getElementById('pub-email').value;
    render();
    try {
      state.pubReportDone = await apiFetch('/api/v1/reports/public', {
        method: 'POST',
        body: JSON.stringify({ category, description, contactEmail }),
      });
    } catch (err) {
      state.pubReportError = err.message || 'Could not submit report.';
    } finally {
      state.pubReportSubmitting = false;
      render();
    }
  };

  // Admin
  const signInBtn = document.getElementById('admin-signin-btn');
  if (signInBtn) signInBtn.onclick = async () => {
    state.adminAuthError = '';
    if (!normalizeLocalhostUrl()) return;
    try { await state.adminFb.signInWithPopup(state.adminFb.auth, state.adminFb.provider); }
    catch (err) {
      state.adminShowOpenLink = true;
      state.adminAuthError = err.message || 'Sign-in failed.';
      render();
    }
  };
  const signOutBtn = document.getElementById('admin-signout-btn');
  if (signOutBtn) signOutBtn.onclick = () => state.adminFb?.signOut(state.adminFb.auth);
  const refreshBtn = document.getElementById('admin-refresh-btn');
  if (refreshBtn) refreshBtn.onclick = loadAdminOverview;
  const noteInput = document.getElementById('admin-note-input');
  if (noteInput) noteInput.oninput = () => { state.adminNote = noteInput.value; };
  document.querySelectorAll('[data-admin-tab]').forEach((el) => {
    el.onclick = () => { state.adminTab = el.getAttribute('data-admin-tab'); render(); };
  });
  document.querySelectorAll('[data-case-action]').forEach((el) => {
    el.onclick = async () => {
      try {
        const token = await state.adminUser.getIdToken();
        await apiFetch(`/api/v1/admin/cases/${encodeURIComponent(el.getAttribute('data-case-id'))}/action`, {
          method: 'POST',
          body: JSON.stringify({ action: el.getAttribute('data-case-action'), notes: state.adminNote }),
        }, { authToken: token });
        state.adminNote = '';
        await loadAdminOverview();
      } catch (err) { state.adminApiError = err.message; render(); }
    };
  });
  document.querySelectorAll('[data-report-status]').forEach((el) => {
    el.onclick = async () => {
      try {
        const token = await state.adminUser.getIdToken();
        await apiFetch(`/api/v1/admin/reports/${encodeURIComponent(el.getAttribute('data-report-id'))}/resolve`, {
          method: 'POST',
          body: JSON.stringify({ status: el.getAttribute('data-report-status'), resolutionNote: state.adminNote }),
        }, { authToken: token });
        state.adminNote = '';
        await loadAdminOverview();
      } catch (err) { state.adminApiError = err.message; render(); }
    };
  });
  document.querySelectorAll('[data-restrict-ref]').forEach((el) => {
    el.onclick = async () => {
      try {
        const token = await state.adminUser.getIdToken();
        await apiFetch(`/api/v1/admin/sessions/${encodeURIComponent(el.getAttribute('data-restrict-ref'))}/restrict`, {
          method: 'POST',
          body: JSON.stringify({ reason: state.adminNote || 'Restricted by moderator' }),
        }, { authToken: token });
        state.adminNote = '';
        await loadAdminOverview();
      } catch (err) { state.adminApiError = err.message; render(); }
    };
  });
}

window.addEventListener('pagehide', () => {
  if (!state.sessionId) return;
  try {
    const blob = new Blob([JSON.stringify({ sessionId: state.sessionId })], {
      type: 'application/json',
    });
    navigator.sendBeacon('/api/v1/sessions/leave', blob);
  } catch {}
});

fetchHealthStats();
healthTimer = setInterval(fetchHealthStats, 15000);
if (state.path === '/admin') initAdminAuth();
render();
