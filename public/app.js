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
  onlineStats: { activeSessions: 0, queueACount: 0, queueBCount: 0, activeTextChats: 0, activeVideoChats: 0 },
  consentModalMode: null,
  consentChecks: { adult: false, terms: false, privacy: false },
  sessionId: null,
  session: null,
  challenge: null,
  waitEstimateSeconds: null,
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
  reportResult: null,
  reportError: '',
  // Public report
  pubReportDone: null,
  pubReportError: '',
  // Video
  videoSafety: null,
  mediaReady: false,
  camEnabled: true,
  micEnabled: true,
  rtcState: 'idle',
  mediaError: '',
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

async function apiFetch(url, options = {}, { useSession = false, authToken = null } = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (useSession && state.sessionId) headers['X-Session-Id'] = state.sessionId;
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
  const res = await fetch(url, { ...options, headers });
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

async function fetchHealthStats() {
  try {
    const h = await apiFetch('/api/v1/health');
    if (h.stats) state.onlineStats = h.stats;
    if (h.videoSafety) state.videoSafety = h.videoSafety;
    const countEl = document.getElementById('header-online-num');
    if (countEl) countEl.textContent = String(state.onlineStats.activeSessions ?? 0);
  } catch {}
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

function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    if (!state.sessionId) return;
    try {
      const res = await apiFetch('/api/v1/sessions/status', {}, { useSession: true });
      state.session = res.session;
      state.waitEstimateSeconds = res.waitEstimateSeconds;
      if (res.aggregate) {
        state.onlineStats = res.aggregate;
        const countEl = document.getElementById('header-online-num');
        if (countEl) countEl.textContent = String(state.onlineStats.activeSessions ?? 0);
      }
      if (state.path === '/chat/text' || state.path === '/chat/video') {
        if (!isMatchedVerified()) render();
        if (state.path === '/chat/video' && isMatchedVerified() && !sigWs) {
          startVideoSignalling();
        }
      }
    } catch (err) {
      if (err.status === 404) {
        clearSessionLocal();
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
  state.messages = [];
  state.safetyBanner = null;
  state.bypassResult = null;
  state.errorMessage = '';
  state.confirmStop = false;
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
    return;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  chatWs = new WebSocket(`${proto}//${window.location.host}/ws/chat?ticket=${encodeURIComponent(ticket)}`);

  chatWs.onopen = () => {
    state.wsStatus = 'connected';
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
      state.confirmStop = false;
      if (state.path === '/chat/video') startVideoSignalling();
    } else if (data.type === 'partner_disconnected') {
      state.partnerTyping = false;
      state.safetyBanner = { level: 'info', text: data.reason || 'Stranger has disconnected.' };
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
      state.errorMessage = data.message || 'Connection error.';
    }
    render();
    scrollTranscript();
  };

  chatWs.onclose = () => {
    state.wsStatus = 'disconnected';
    chatWs = null;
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
  state.preferences.mode = mode;
  render();
  try {
    const created = await apiFetch('/api/v1/sessions/create', {
      method: 'POST',
      body: JSON.stringify({ preferences: state.preferences, consentAccepted: true }),
    });
    state.sessionId = created.sessionId;
    state.session = created.session;
    if (created.aggregate) state.onlineStats = created.aggregate;
    startPolling();
    connectChatWs();

    if (!created.session?.safety?.restricted) {
      const started = await apiFetch('/api/v1/age-assurance/start', { method: 'POST' }, { useSession: true });
      state.challenge = started.challenge;
      state.session = started.session;
    }
    navigate(mode === 'video' ? '/chat/video' : '/chat/text');
  } catch (err) {
    state.errorMessage = err.message || 'Unable to start session.';
    navigate(mode === 'video' ? '/chat/video' : '/chat/text');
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
    state.errorMessage = err.payload?.reason || err.message || 'Verification rejected.';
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
    state.errorMessage = err.message;
  } finally {
    state.busy = false;
    render();
  }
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
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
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
    state.mediaError = err.name === 'NotAllowedError'
      ? 'Camera or microphone permission denied.'
      : 'Could not access camera/microphone on this device.';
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
    state.mediaError = err.message || 'Signalling ticket denied.';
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
      state.mediaError = data.message || 'Signalling blocked.';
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
  return `
    <header class="site-header">
      <div class="header-inner">
        <div class="brand-wrap">
          <button class="brand" data-nav="/" aria-label="Drift home">
            <span class="brand-icon">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
              </svg>
            </span>
            <span class="brand-word">drift</span>
          </button>
          <span class="tagline-tilt">Talk to strangers!</span>
        </div>

        <div class="header-right">
          <select id="header-lang" class="lang-mini" aria-label="Select Language">
            ${LANGUAGES.map(([code, label]) => `<option value="${code}" ${state.preferences.language === code ? 'selected' : ''}>${label}</option>`).join('')}
          </select>
          <button class="header-link" data-nav="/admin">Moderation</button>
          <span class="online-count"><strong id="header-online-num">${state.onlineStats.activeSessions ?? 0}</strong> online now</span>
        </div>
      </div>
    </header>
  `;
}

function renderFooter() {
  return `
    <footer class="site-footer">
      <div class="footer-links">
        <button data-nav="/privacy">Privacy Policy</button>
        <button data-nav="/terms">Terms &amp; Conditions</button>
        <button data-nav="/guidelines">Community Guidelines</button>
        <button data-nav="/safety">Safety Information</button>
        <button data-nav="/report">Report an Issue</button>
      </div>
      <div>
        By using Drift, you confirm you are 18+ and agree to our terms. Chats are anonymous with no default recording;
        limited safety records are retained for moderation and legal compliance (India baseline draft — legal review required before public launch).
      </div>
    </footer>
  `;
}

function renderLanding() {
  const p = state.preferences;
  return `
    <div class="landing-wrap">
      <div class="main-box">
        <p class="mobile-note">You don't need an app to use Drift! It works right in your browser on phone or desktop.</p>

        <p class="intro-copy">
          <strong>Drift</strong> is a simple way to meet someone new anywhere in the world. When you use Drift,
          we pair you one-on-one with a verified adult whose preferences match yours. To help protect your privacy,
          there are no public profiles, no default recording, and chats stay anonymous unless you choose to share info.
        </p>

        <p class="intro-copy">
          When you press Start, you enter our waiting queue immediately while a quick, privacy-preserving
          <strong>18+ age check</strong> completes in the background. No messages or video are enabled until both people are verified.
        </p>

        <p class="terms-micro">
          By using Drift, you accept the <button data-nav="/terms">terms</button> and <button data-nav="/privacy">privacy notice</button>.
          Strictly for <strong>adults aged 18+</strong>.
        </p>

        <div class="blue-notice">
          <p class="blue-notice-title">Adults 18+ only. Keep it clean.</p>
          <p class="blue-notice-sub">
            Text safety checks active · Server-side AI video moderation is <strong>not active</strong> in this sandbox preview · Adult category disabled
          </p>
        </div>

        <div class="start-grid">
          <div>
            <p class="start-heading">What do you wanna talk about?</p>
            <input
              id="landing-interest-input"
              class="interest-input"
              type="text"
              placeholder="Pick interests below"
              value="${esc(state.interestDraft)}"
            />
            <div class="chips-row">
              ${PRESET_INTERESTS.slice(0, 8).map((item) => `
                <button class="chip ${p.interests.includes(item) ? 'selected' : ''}" data-pref-interest="${esc(item)}">${esc(item)}</button>
              `).join('')}
            </div>
            <button class="pref-toggle-btn" id="toggle-prefs-btn">
              ${state.showMorePrefs ? 'Hide matching preferences ▲' : 'Matching preferences (gender, intent, language) ▼'}
            </button>
          </div>

          <div>
            <p class="start-heading">Start chatting:</p>
            <div class="start-buttons">
              <button id="start-text-chat-btn" class="btn-blue-big" data-start-mode="text">Text</button>
              <span class="or-word">or</span>
              <button id="start-video-chat-btn" class="btn-blue-big" data-start-mode="video">Video</button>
            </div>
            <div class="sub-mode-notes">
              <span>Queue-first 18+ check</span>
              <span>Beta · No AI video scan</span>
            </div>
          </div>
        </div>

        ${state.showMorePrefs ? `
          <div class="prefs-drawer">
            <div class="prefs-grid">
              <div>
                <label class="field-label" for="pref-intention">Conversation intent</label>
                <select id="pref-intention">
                  <option value="general" ${p.intention === 'general' ? 'selected' : ''}>General</option>
                  <option value="friendship" ${p.intention === 'friendship' ? 'selected' : ''}>Friendship</option>
                  <option value="dating" ${p.intention === 'dating' ? 'selected' : ''}>Dating</option>
                </select>
              </div>
              <div>
                <label class="field-label" for="pref-identity">My identity (voluntary)</label>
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
            <p style="font-size:11px;color:#666;margin:8px 0 0">
              Preferences are session-only and strictly mutual. Drift never infers identity from face or voice, and adult/explicit matching categories remain disabled.
            </p>
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

function renderWaiting(modeLabel) {
  const s = state.session;
  const verified = Boolean(s?.ageAssurance?.verified);
  const inQueueB = s?.queue?.stage === 'B' || s?.state === 'MATCHMAKING_ELIGIBLE';
  const restricted = Boolean(s?.safety?.restricted);
  const status = s?.ageAssurance?.status || 'pending';
  const failed = ['failed', 'expired', 'invalid_signature', 'session_mismatch'].includes(status);

  return `
    <div class="narrow-wrap">
      ${modeLabel === 'Video' ? `
        <div class="banner banner-amber">
          <strong>Video Safety Note:</strong> Server-side AI video moderation is <strong>not active</strong> in this sandbox preview. No default recording.
        </div>
      ` : ''}

      <div class="main-box">
        <div class="between" style="align-items:flex-start">
          <div>
            <span class="badge ${restricted ? 'badge-red' : verified ? 'badge-green' : 'badge-blue'}">
              ${restricted ? 'Restricted' : verified ? 'Queue B — Verified' : 'Queue A — Waiting'}
            </span>
            <h1 style="font-size:24px;margin:8px 0 4px">
              ${restricted
                ? 'This session is suspended'
                : verified
                  ? 'Looking for a compatible verified adult...'
                  : 'Finding someone compatible. Completing a quick age check while you wait.'}
            </h1>
            <p style="font-size:12.5px;color:#555;margin:0">
              ${restricted
                ? esc(s?.safety?.restrictionReason || 'Restricted across both text and video modes.')
                : verified
                  ? 'Verified by backend. We only pair mutually compatible verified adults.'
                  : 'Waiting in Queue A does not enable chat or video until backend verification succeeds.'}
            </p>
          </div>
          <button class="btn btn-sm" id="leave-queue-btn">Leave</button>
        </div>

        <div class="rail-grid">
          <div class="rail-step done">1. Anonymous session created</div>
          <div class="rail-step done">2. Waiting in Queue A (unverified)</div>
          <div class="rail-step ${verified ? 'done' : ''}">3. Backend validates signed assertion</div>
          <div class="rail-step ${verified && inQueueB ? 'done' : ''}">4. Eligible Queue B matchmaking</div>
        </div>

        <div class="metrics-strip">
          <div><div class="metric-lbl">Queue A</div><div class="metric-num">${state.onlineStats.queueACount ?? 0}</div></div>
          <div><div class="metric-lbl">Queue B</div><div class="metric-num" style="color:var(--blue)">${state.onlineStats.queueBCount ?? 0}</div></div>
          <div><div class="metric-lbl">Wait</div><div class="metric-num">${s?.queue?.waitSeconds ?? 0}s</div></div>
          <div><div class="metric-lbl">Est. wait</div><div class="metric-num">${verified && state.waitEstimateSeconds ? `~${state.waitEstimateSeconds}s` : '—'}</div></div>
        </div>

        ${verified && !restricted ? `
          <div class="banner banner-blue between" style="margin-top:14px">
            <span>Testing solo? Open a second fresh tab with matching preferences to chat live.</span>
            <div class="row">
              ${!inQueueB ? `<button class="btn btn-blue btn-sm" id="rejoin-queue-btn">Re-enter Queue B</button>` : ''}
              <button class="btn btn-sm" id="open-second-tab-btn">Open 2nd tab ↗</button>
            </div>
          </div>
        ` : ''}
      </div>

      <div class="main-box">
        <div class="between">
          <strong style="font-size:14px">Age Assurance Check</strong>
          <span class="badge badge-amber">Sandbox Test Adapter</span>
        </div>
        <div class="banner banner-amber" style="margin-top:10px">
          Real ID/biometric verification requires a reviewed third-party provider before launch. Use these controls to test cryptographic verification, expiry, tampering, and session binding live.
        </div>

        ${state.challenge && !verified ? `
          <p class="mono" style="font-size:11px;color:#666;margin:10px 0 0">
            Challenge: ${esc(state.challenge.challengeId)} · Session: ${esc(s?.sessionRef)}
          </p>
        ` : ''}

        ${(state.errorMessage || s?.ageAssurance?.lastFailureReason) && !verified ? `
          <div class="banner banner-rose" role="alert" style="margin-top:10px">
            ${esc(state.errorMessage || s?.ageAssurance?.lastFailureReason)}
          </div>
        ` : ''}

        ${!verified ? `
          <div class="row" style="margin-top:12px">
            <button id="age-verify-pass-btn" class="btn btn-blue btn-sm" data-age-outcome="verify" ${state.busy || restricted ? 'disabled' : ''}>Complete 18+ Test Check</button>
            <button class="btn btn-danger-soft btn-sm" data-age-outcome="fail" ${state.busy || restricted ? 'disabled' : ''}>Simulate Fail</button>
            <button class="btn btn-sm" data-age-outcome="expire" ${state.busy || restricted ? 'disabled' : ''}>Expired</button>
            <button class="btn btn-sm" data-age-outcome="tamper_signature" ${state.busy || restricted ? 'disabled' : ''}>Invalid Sig</button>
            <button class="btn btn-sm" data-age-outcome="mismatch_session" ${state.busy || restricted ? 'disabled' : ''}>Wrong Session</button>
          </div>
          <div class="row" style="margin-top:10px;padding-top:10px;border-top:1px solid #ececec;font-size:12px">
            ${failed ? `<button class="header-link" style="color:var(--blue)" id="retry-age-btn">Start fresh check</button>` : ''}
            <button class="header-link" id="test-spoof-btn">Test client spoof bypass</button>
            <button class="header-link" id="test-queue-bypass-btn">Test direct Queue B join</button>
          </div>
          ${state.bypassResult ? `
            <div class="banner banner-green" style="margin-top:10px">
              <strong>${esc(state.bypassResult.label)}:</strong>
              ${state.bypassResult.blocked
                ? `Blocked (HTTP ${state.bypassResult.status}) — ${esc(state.bypassResult.reason)}`
                : 'Unexpectedly allowed'}
            </div>
          ` : ''}
        ` : `
          <div class="banner banner-green" style="margin-top:12px">
            <strong>Verified 18+</strong> · Ref: <span class="mono">${esc(s.ageAssurance.providerReference)}</span>
            · Expires ${s.ageAssurance.expiresAt ? new Date(s.ageAssurance.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'}
          </div>
        `}
      </div>
    </div>
  `;
}

function renderChatRoom(isVideo) {
  if (!state.sessionId || !state.session) {
    return `
      <div class="narrow-wrap" style="text-align:center">
        <div class="main-box">
          <h1 style="font-size:24px;margin:0 0 8px">Start anonymous ${isVideo ? 'video' : 'text'} chat</h1>
          <p style="color:#555;font-size:13px">You will enter the waiting queue while a quick 18+ check runs in the background.</p>
          ${isVideo ? `<div class="banner banner-amber" style="margin:12px 0;text-align:left">Server-side AI video moderation is <strong>not active</strong> in this sandbox preview. No default recording.</div>` : ''}
          <div class="row" style="justify-content:center;margin-top:14px">
            <button class="btn" data-nav="/">Back</button>
            <button class="btn btn-blue" id="${isVideo ? 'quick-start-video' : 'quick-start-text'}">Confirm 18+ &amp; Start</button>
          </div>
        </div>
      </div>
    `;
  }

  if (!isMatchedVerified()) return renderWaiting(isVideo ? 'Video' : 'Text');

  const shared = state.session.match?.partnerSharedInterests || [];

  return `
    <div class="chat-workspace ${isVideo ? '' : 'text-only'}">
      ${isVideo ? `
        <div class="banner banner-amber between" style="padding:6px 12px;font-size:11.5px">
          <span>Server-side AI video moderation is <strong>not active</strong> in this sandbox. No default recording.</span>
          <span class="mono">${esc(state.rtcState)}</span>
        </div>
      ` : ''}

      <div class="split-area ${isVideo ? '' : 'single-col'}">
        ${isVideo ? `
          <div class="video-stack">
            <div class="video-tile">
              <video id="remote-video" autoplay playsinline></video>
              <span class="video-label">Stranger (${esc(state.rtcState)})</span>
            </div>
            <div class="video-tile">
              <video id="local-video" autoplay muted playsinline></video>
              ${!state.mediaReady ? `
                <div class="video-empty">
                  <span>Camera &amp; mic off</span>
                  <button class="btn btn-blue btn-sm" id="enable-media-btn">Enable camera &amp; mic</button>
                </div>
              ` : `
                <div class="video-mini-bar">
                  <button class="video-mini-btn" id="toggle-cam-btn">${state.camEnabled ? 'Cam On' : 'Cam Off'}</button>
                  <button class="video-mini-btn" id="toggle-mic-btn">${state.micEnabled ? 'Mic On' : 'Muted'}</button>
                </div>
              `}
              <span class="video-label">You</span>
            </div>
          </div>
        ` : ''}

        <div class="transcript-panel">
          <div class="transcript-head">
            <span>
              <strong>Verified Stranger</strong>
              ${shared.length ? ` · both like ${esc(shared.join(', '))}` : ''}
              · <span class="mono" style="font-size:11px">${esc(state.wsStatus)}</span>
            </span>
            <div class="row" style="gap:6px">
              <button class="btn btn-sm" id="chat-block-btn" title="Exclude partner and skip">Block</button>
              <button class="btn btn-danger-soft btn-sm" id="open-report-btn">Report</button>
              <button class="btn btn-sm" id="chat-leave-btn">Home</button>
            </div>
          </div>

          ${state.mediaError ? `<div class="banner banner-rose" style="border-radius:0;border-left:none;border-right:none">${esc(state.mediaError)}</div>` : ''}

          ${state.safetyBanner ? `
            <div class="banner ${state.safetyBanner.level === 'critical' || state.safetyBanner.level === 'high' ? 'banner-rose' : state.safetyBanner.level === 'medium' ? 'banner-amber' : 'banner-blue'} between" style="border-radius:0;border-left:none;border-right:none">
              <span>${esc(state.safetyBanner.text)}</span>
              <button class="header-link" id="dismiss-banner-btn">Dismiss</button>
            </div>
          ` : ''}

          <div class="transcript-log" id="transcript-log">
            <div class="sys-line">You're now chatting with a verified adult stranger. Say hi! (Not recorded by default.)</div>
            ${state.messages.map((m) => `
              <p class="log-line">
                <span class="${m.from === 'self' ? 'log-prefix-you' : 'log-prefix-stranger'}">${m.from === 'self' ? 'You' : 'Stranger'}:</span>
                ${esc(m.text)}
                <span class="log-time">${new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
              </p>
            `).join('')}
            ${state.partnerTyping ? `<div class="sys-line">Stranger is typing...</div>` : ''}
          </div>
        </div>
      </div>

      <form class="chat-bottom-bar" id="chat-send-form">
        <button
          type="button"
          id="chat-disconnect-btn"
          class="btn-disconnect ${state.confirmStop ? 'next-state' : ''}"
        >
          ${state.confirmStop ? 'New? (Click)' : 'Disconnect'}
        </button>
        <input
          id="chat-message-input"
          class="chat-input-box"
          type="text"
          maxlength="1200"
          placeholder="${state.session.safety?.paused ? 'Messaging paused by safety review...' : 'Type a message...'}"
          value="${esc(state.chatInput)}"
          ${state.session.safety?.paused || state.session.safety?.restricted ? 'disabled' : ''}
        />
        <button
          type="submit"
          class="btn-send"
          ${state.session.safety?.paused || state.session.safety?.restricted ? 'disabled' : ''}
        >
          Send
        </button>
      </form>
    </div>
  `;
}

function renderAdmin() {
  if (!state.adminAuthReady) {
    return `<div class="narrow-wrap"><div class="main-box" style="text-align:center;color:#666">Checking authentication...</div></div>`;
  }
  if (!state.adminUser) {
    return `
      <div class="narrow-wrap" style="max-width:440px;margin-top:48px">
        <div class="main-box" style="text-align:center">
          <h1 style="font-size:24px;margin:0 0 8px">Moderation Console</h1>
          <p style="font-size:12.5px;color:#555">
            Protected access for authorized moderators. Verified Google Sign-In required.
            No unrestricted access to private video feeds.
          </p>
          <button id="admin-signin-btn" class="btn btn-blue" style="width:100%;padding:11px;margin-top:12px">
            Sign in with Google
          </button>
          ${state.adminShowOpenLink ? `
            <div style="margin-top:10px">
              <a href="${esc(window.location.href)}" target="_blank" rel="noopener noreferrer" style="font-size:12px;color:var(--blue)">Open in Browser to Sign In ↗</a>
            </div>
          ` : ''}
          ${state.adminAuthError ? `<div class="banner banner-rose" style="margin-top:12px">${esc(state.adminAuthError)}</div>` : ''}
        </div>
      </div>
    `;
  }

  const ov = state.adminOverview;
  const m = ov?.metrics || {};
  const tab = state.adminTab;

  return `
    <div class="admin-wrap">
      <div class="main-box">
        <div class="between">
          <div>
            <h1 style="font-size:24px;margin:0">Safety &amp; Moderation</h1>
            <div style="font-size:12px;color:#555;margin-top:2px">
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

        ${state.adminApiError ? `<div class="banner banner-rose" style="margin-top:12px">${esc(state.adminApiError)}</div>` : ''}

        <div class="admin-kpis">
          <div class="kpi-box"><div class="metric-lbl">Active</div><div class="metric-num">${m.activeSessions ?? 0}</div></div>
          <div class="kpi-box"><div class="metric-lbl">Queue A</div><div class="metric-num">${m.queueACount ?? 0}</div></div>
          <div class="kpi-box"><div class="metric-lbl">Queue B</div><div class="metric-num" style="color:var(--blue)">${m.queueBCount ?? 0}</div></div>
          <div class="kpi-box"><div class="metric-lbl">Text / Video</div><div class="metric-num">${m.activeTextChats ?? 0}/${m.activeVideoChats ?? 0}</div></div>
          <div class="kpi-box"><div class="metric-lbl">Pending cases</div><div class="metric-num" style="color:${(m.pendingCases ?? 0) > 0 ? 'var(--danger)' : 'inherit'}">${m.pendingCases ?? 0}</div></div>
          <div class="kpi-box"><div class="metric-lbl">Open reports</div><div class="metric-num" style="color:${(m.openReports ?? 0) > 0 ? 'var(--danger)' : 'inherit'}">${m.openReports ?? 0}</div></div>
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
            ${(ov?.cases || []).length === 0 ? `<div style="text-align:center;color:#777;padding:18px">No moderation cases yet.</div>` : ''}
            ${(ov?.cases || []).map((c) => `
              <div class="banner between" style="background:#fafafa">
                <div>
                  <span class="mono"><strong>${esc(c.caseId)}</strong></span>
                  <span class="badge ${c.severity === 'critical' ? 'badge-red' : c.severity === 'high' ? 'badge-amber' : ''}">${esc(c.severity)}</span>
                  <span class="badge">${esc(c.status)}</span>
                  <div style="margin-top:4px">${esc(c.category)} · Session <span class="mono">${esc(c.sessionReference)}</span></div>
                  <div style="color:#666">${esc(c.reviewNotes)}</div>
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
            ${(ov?.reports || []).length === 0 ? `<div style="text-align:center;color:#777;padding:18px">No reports submitted yet.</div>` : ''}
            ${(ov?.reports || []).map((r) => `
              <div class="banner between" style="background:#fafafa">
                <div>
                  <span class="mono"><strong>${esc(r.reportId)}</strong></span>
                  <strong style="color:var(--danger);margin-left:6px">${esc(r.category)}</strong>
                  <span class="badge">${esc(r.status)}</span>
                  <div style="margin-top:4px">${esc(r.description || 'No description provided.')}</div>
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
                ${(ov?.sessions || []).length === 0 ? `<tr><td colspan="6" style="text-align:center;color:#777">No active sessions.</td></tr>` : ''}
                ${(ov?.sessions || []).map((s) => `
                  <tr>
                    <td class="mono">${esc(s.sessionRef)}</td>
                    <td class="mono">${esc(s.state)}</td>
                    <td>${s.queueStage ? `Queue ${esc(s.queueStage)}` : '—'}</td>
                    <td style="color:${s.ageVerified ? 'var(--green)' : 'var(--amber-ink)'}">${s.ageVerified ? 'Verified 18+' : esc(s.ageStatus)}</td>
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
                ${(ov?.ageEvents || []).length === 0 ? `<tr><td colspan="5" style="text-align:center;color:#777">No verification events yet.</td></tr>` : ''}
                ${(ov?.ageEvents || []).map((e) => `
                  <tr>
                    <td class="mono">${esc(e.eventId)}</td>
                    <td class="mono">${esc(e.sessionReference)}</td>
                    <td style="color:${e.eligibilityStatus === 'verified_adult' ? 'var(--green)' : 'var(--danger)'}">${esc(e.eligibilityStatus)}</td>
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
            ${(ov?.auditEvents || []).length === 0 ? `<div style="text-align:center;color:#777;padding:18px">No audit events recorded yet.</div>` : ''}
            ${(ov?.auditEvents || []).map((a) => `
              <div class="banner between" style="background:#fafafa">
                <div><strong class="mono">${esc(a.actionType)}</strong> · ${esc(a.summary)}</div>
                <div class="mono" style="font-size:11px;color:#666">${esc(a.actorReference)} → ${esc(a.targetReference)}</div>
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
    <p><strong>1. Minimal data:</strong> No account, email, phone number, or public username is required. Sessions are temporary with automatic expiry.</p>
    <p><strong>2. Age assurance:</strong> Drift does not store raw identity documents, face images, or biometric templates. Only minimized eligibility metadata is retained. This preview uses a sandbox test adapter.</p>
    <p><strong>3. No default recording:</strong> Text and video conversations are not recorded by default. Messages clear when a conversation ends.</p>
    <p><strong>4. Anonymity trade-offs:</strong> Enforceable adult-only restrictions and cross-session blocking require limited pseudonymous safety records. Complete untraceability is not promised.</p>
    <p><strong>5. India compliance baseline:</strong> Designed for review against IT Act 2000, IT Rules 2021, DPDP Act 2023, DPDP Rules 2025, and POCSO Act 2012.</p>
  `;
  if (type === 'terms') {
    title = 'Terms & Conditions';
    body = `
      <p><strong>Adults 18+ only:</strong> Declaring 18+ is notice only; communication remains blocked until backend age assurance succeeds.</p>
      <p><strong>Prohibited conduct:</strong> Minor participation, grooming, exploitation, threats, coercion, harassment, hate speech, scams, and bypass attempts are prohibited.</p>
      <p><strong>Mutual matchmaking:</strong> Drift never silently widens preferences and cannot guarantee a match when no compatible verified adult is waiting.</p>
    `;
  } else if (type === 'guidelines') {
    title = 'Community Guidelines';
    body = `<ul><li>Respect consent and disconnect boundaries.</li><li>Zero tolerance for minors, grooming, or exploitation.</li><li>Do not share personal contact details, OTPs, addresses, or payment info.</li><li>Report unsafe behaviour immediately.</li></ul>`;
  } else if (type === 'safety') {
    title = 'Safety Information';
    body = `
      <p><strong>Queue-first separation:</strong> Unverified visitors wait in Queue A. Only valid, unexpired signed adult assertions enter Queue B.</p>
      <p><strong>Cross-mode restrictions:</strong> Safety suspensions apply across both text and video immediately.</p>
      <p><strong>Text safety baseline:</strong> Messages are screened before relay; critical minor-safety signals disconnect and restrict the session.</p>
      <p><strong>Video safety disclosure:</strong> Server-side AI video moderation is NOT active in this sandbox preview.</p>
    `;
  } else if (type === 'report') {
    title = 'Report an Issue';
    body = state.pubReportDone
      ? `<div class="banner banner-green"><strong>Report logged.</strong> Ref: <span class="mono">${esc(state.pubReportDone.reportId)}</span><br/>${esc(state.pubReportDone.message)}</div>`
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
            <textarea id="pub-desc" rows="4" required placeholder="Describe the issue or reference ID..."></textarea>
          </div>
          <div>
            <label class="field-label" for="pub-email">Contact email (optional)</label>
            <input id="pub-email" type="email" placeholder="you@example.com" />
          </div>
          ${state.pubReportError ? `<div class="banner banner-rose">${esc(state.pubReportError)}</div>` : ''}
          <div><button class="btn btn-blue" type="submit">Submit report</button></div>
        </form>
      `;
  }
  return `
    <div class="narrow-wrap">
      <div class="banner banner-amber"><strong>Draft template — legal review required:</strong> India compliance baseline draft. Not legal advice or certification.</div>
      <div class="main-box">
        <div class="between" style="margin-bottom:12px">
          <h1 style="font-size:26px;margin:0">${title}</h1>
          <button class="btn btn-sm" data-nav="/">Back</button>
        </div>
        <div style="font-size:13.5px;line-height:1.65">${body}</div>
      </div>
    </div>
  `;
}

function renderConsentModal() {
  if (!state.consentModalMode) return '';
  const c = state.consentChecks;
  const ready = c.adult && c.terms && c.privacy;
  return `
    <div class="modal-backdrop">
      <div class="modal-card" role="dialog" aria-modal="true">
        <h2 style="font-size:20px;margin:0 0 6px">Confirm before starting (${esc(state.consentModalMode)})</h2>
        <p style="font-size:12.5px;color:#555;margin:0 0 12px">
          You will enter our waiting queue while a quick 18+ age check runs in the background.
        </p>
        <div class="banner stack" style="background:#fafafa;gap:10px">
          <label class="check-row"><input id="chk-adult" type="checkbox" ${c.adult ? 'checked' : ''} /><span>I confirm I am <strong>18+</strong> and understand this checkbox alone is not proof of age.</span></label>
          <label class="check-row"><input id="chk-terms" type="checkbox" ${c.terms ? 'checked' : ''} /><span>I agree to the Terms &amp; Community Guidelines.</span></label>
          <label class="check-row"><input id="chk-privacy" type="checkbox" ${c.privacy ? 'checked' : ''} /><span>I understand there is no default recording and limited safety records may be kept.</span></label>
        </div>
        <div class="row" style="justify-content:flex-end;margin-top:16px">
          <button class="btn btn-sm" id="consent-cancel-btn">Cancel</button>
          <button class="btn btn-blue btn-sm" id="consent-confirm-btn" ${ready ? '' : 'disabled'}>Enter queue</button>
        </div>
      </div>
    </div>
  `;
}

function renderReportModal() {
  if (!state.reportOpen) return '';
  return `
    <div class="modal-backdrop">
      <div class="modal-card" role="dialog" aria-modal="true">
        <h2 style="font-size:20px;margin:0 0 6px">Report a safety issue</h2>
        <p style="font-size:12px;color:#555;margin:0 0 12px">Minimal metadata only — full conversation is not recorded.</p>
        ${state.reportResult ? `
          <div class="banner banner-green">
            <strong>Report recorded.</strong><br/>
            <span class="mono">Ref: ${esc(state.reportResult.reportId)} · Case: ${esc(state.reportResult.caseId)}</span>
          </div>
          <button class="btn btn-blue" style="width:100%;margin-top:14px" id="close-report-btn">Close</button>
        ` : `
          <form id="report-submit-form" class="stack">
            <div>
              <label class="field-label" for="rpt-cat">Category</label>
              <select id="rpt-cat">
                ${REPORT_CATEGORIES.map(([id, label]) => `<option value="${id}" ${state.reportCategory === id ? 'selected' : ''}>${label}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="field-label" for="rpt-desc">Details (optional)</label>
              <textarea id="rpt-desc" rows="3" maxlength="1000">${esc(state.reportDesc)}</textarea>
            </div>
            <label class="check-row"><input id="rpt-end" type="checkbox" ${state.reportEndConv ? 'checked' : ''} /><span>End conversation &amp; exclude partner</span></label>
            ${state.reportError ? `<div class="banner banner-rose">${esc(state.reportError)}</div>` : ''}
            <div class="row" style="justify-content:flex-end">
              <button type="button" class="btn btn-sm" id="close-report-btn">Cancel</button>
              <button type="submit" class="btn btn-danger btn-sm">Submit report</button>
            </div>
          </form>
        `}
      </div>
    </div>
  `;
}

function render() {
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
      ${isChatRoute && isMatchedVerified() ? '' : renderFooter()}
      ${renderConsentModal()}
      ${renderReportModal()}
    </div>
  `;
  attachEvents();
  if (state.path === '/chat/video') attachLocalStreamElement();
}

function attachEvents() {
  document.querySelectorAll('[data-nav]').forEach((el) => {
    el.onclick = () => navigate(el.getAttribute('data-nav'));
  });
  const hdrLang = document.getElementById('header-lang');
  if (hdrLang) hdrLang.onchange = () => { state.preferences.language = hdrLang.value; };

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
  const intenSel = document.getElementById('pref-intention');
  if (intenSel) intenSel.onchange = () => { state.preferences.intention = intenSel.value; };
  const idSel = document.getElementById('pref-identity');
  if (idSel) idSel.onchange = () => { state.preferences.identity = idSel.value; };
  const seekSel = document.getElementById('pref-seeking');
  if (seekSel) seekSel.onchange = () => { state.preferences.seeking = seekSel.value; };

  // Consent
  const chkA = document.getElementById('chk-adult');
  if (chkA) chkA.onchange = () => { state.consentChecks.adult = chkA.checked; render(); };
  const chkT = document.getElementById('chk-terms');
  if (chkT) chkT.onchange = () => { state.consentChecks.terms = chkT.checked; render(); };
  const chkP = document.getElementById('chk-privacy');
  if (chkP) chkP.onchange = () => { state.consentChecks.privacy = chkP.checked; render(); };
  const cCancel = document.getElementById('consent-cancel-btn');
  if (cCancel) cCancel.onclick = () => { state.consentModalMode = null; render(); };
  const cConfirm = document.getElementById('consent-confirm-btn');
  if (cConfirm) cConfirm.onclick = () => {
    const mode = state.consentModalMode;
    state.consentModalMode = null;
    beginQueueFirstSession(mode);
  };

  // Quick start
  const qsText = document.getElementById('quick-start-text');
  if (qsText) qsText.onclick = () => beginQueueFirstSession('text');
  const qsVideo = document.getElementById('quick-start-video');
  if (qsVideo) qsVideo.onclick = () => beginQueueFirstSession('video');

  // Age assurance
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
  if (rejoinBtn) rejoinBtn.onclick = async () => {
    const res = await apiFetch('/api/v1/matchmaking/join', { method: 'POST', body: '{}' }, { useSession: true });
    state.session = res.session;
    state.waitEstimateSeconds = res.waitEstimateSeconds;
    render();
  };
  const leaveQueueBtn = document.getElementById('leave-queue-btn');
  if (leaveQueueBtn) leaveQueueBtn.onclick = async () => {
    try { await apiFetch('/api/v1/matchmaking/leave', { method: 'POST', body: JSON.stringify({ terminateSession: true }) }, { useSession: true }); } catch {}
    clearSessionLocal();
    fetchHealthStats();
    navigate('/');
  };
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
  // Classic two-tap Disconnect -> New!
  const discBtn = document.getElementById('chat-disconnect-btn');
  if (discBtn) discBtn.onclick = async () => {
    if (!state.confirmStop) {
      state.confirmStop = true;
      render();
      return;
    }
    state.confirmStop = false;
    state.messages = [];
    state.safetyBanner = null;
    cleanupPeer();
    const res = await apiFetch('/api/v1/matchmaking/join', { method: 'POST', body: '{}' }, { useSession: true });
    state.session = res.session;
    state.waitEstimateSeconds = res.waitEstimateSeconds;
    render();
  };
  const blockBtn = document.getElementById('chat-block-btn');
  if (blockBtn) blockBtn.onclick = async () => {
    state.messages = [];
    await apiFetch('/api/v1/matchmaking/leave', { method: 'POST', body: JSON.stringify({ blockPair: true }) }, { useSession: true });
    const res = await apiFetch('/api/v1/matchmaking/join', { method: 'POST', body: '{}' }, { useSession: true });
    state.session = res.session;
    render();
  };
  const leaveBtn = document.getElementById('chat-leave-btn');
  if (leaveBtn) leaveBtn.onclick = async () => {
    try { await apiFetch('/api/v1/matchmaking/leave', { method: 'POST', body: JSON.stringify({ terminateSession: true }) }, { useSession: true }); } catch {}
    clearSessionLocal();
    fetchHealthStats();
    navigate('/');
  };
  const dismissBanner = document.getElementById('dismiss-banner-btn');
  if (dismissBanner) dismissBanner.onclick = () => { state.safetyBanner = null; render(); };

  // Video
  const enMedia = document.getElementById('enable-media-btn');
  if (enMedia) enMedia.onclick = requestCameraAndMic;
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
  const openRpt = document.getElementById('open-report-btn');
  if (openRpt) openRpt.onclick = () => { state.reportOpen = true; state.reportResult = null; state.reportError = ''; render(); };
  const closeRpt = document.getElementById('close-report-btn');
  if (closeRpt) closeRpt.onclick = () => { state.reportOpen = false; render(); };
  const rptForm = document.getElementById('report-submit-form');
  if (rptForm) rptForm.onsubmit = async (e) => {
    e.preventDefault();
    state.reportCategory = document.getElementById('rpt-cat').value;
    state.reportDesc = document.getElementById('rpt-desc').value;
    state.reportEndConv = document.getElementById('rpt-end').checked;
    try {
      const res = await apiFetch('/api/v1/reports/create', {
        method: 'POST',
        body: JSON.stringify({ category: state.reportCategory, description: state.reportDesc, endConversation: state.reportEndConv }),
      }, { useSession: true });
      state.reportResult = res;
      if (res.session) state.session = res.session;
      state.messages = [];
      cleanupPeer();
    } catch (err) { state.reportError = err.message; }
    render();
  };

  // Public report
  const pubForm = document.getElementById('public-report-form');
  if (pubForm) pubForm.onsubmit = async (e) => {
    e.preventDefault();
    try {
      state.pubReportDone = await apiFetch('/api/v1/reports/public', {
        method: 'POST',
        body: JSON.stringify({
          category: document.getElementById('pub-cat').value,
          description: document.getElementById('pub-desc').value,
          contactEmail: document.getElementById('pub-email').value,
        }),
      });
    } catch (err) { state.pubReportError = err.message; }
    render();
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
