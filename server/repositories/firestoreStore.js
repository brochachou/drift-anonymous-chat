import { firebaseConfig } from '../config.js';

/**
 * Zero-dependency Firestore Enterprise REST v1 repository.
 * Uses the Cloud Run metadata server access token when deployed on GCP.
 * Portable design: swap this module for a MongoDB repository when migrating off Google Cloud.
 */
const BASE_URL = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${firebaseConfig.firestoreDatabaseId}/documents`;

let cachedToken = null;
let cachedTokenExp = 0;

async function getAccessToken() {
  if (cachedToken && Date.now() < cachedTokenExp - 60_000) {
    return cachedToken;
  }
  if (process.env.GCP_ACCESS_TOKEN) {
    return process.env.GCP_ACCESS_TOKEN;
  }
  // Cloud Run / GCE Metadata Server
  const res = await fetch(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
    {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(4000),
    }
  );
  if (!res.ok) {
    throw new Error(`Metadata token fetch failed (${res.status})`);
  }
  const data = await res.json();
  cachedToken = data.access_token;
  cachedTokenExp = Date.now() + Number(data.expires_in || 300) * 1000;
  return cachedToken;
}

function encodeValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((v) => encodeValue(v)) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = encodeValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function decodeValue(wrapped) {
  if (!wrapped || typeof wrapped !== 'object') return null;
  if ('stringValue' in wrapped) return wrapped.stringValue;
  if ('booleanValue' in wrapped) return wrapped.booleanValue;
  if ('integerValue' in wrapped) return Number(wrapped.integerValue);
  if ('doubleValue' in wrapped) return Number(wrapped.doubleValue);
  if ('timestampValue' in wrapped) return wrapped.timestampValue;
  if ('nullValue' in wrapped) return null;
  if ('arrayValue' in wrapped) {
    return (wrapped.arrayValue?.values || []).map((v) => decodeValue(v));
  }
  if ('mapValue' in wrapped) {
    const obj = {};
    for (const [k, v] of Object.entries(wrapped.mapValue?.fields || {})) {
      obj[k] = decodeValue(v);
    }
    return obj;
  }
  return null;
}

function encodeDoc(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) fields[k] = encodeValue(v);
  }
  return { fields };
}

function decodeDoc(doc) {
  if (!doc || !doc.fields) return null;
  const out = {};
  for (const [k, v] of Object.entries(doc.fields)) {
    out[k] = decodeValue(v);
  }
  return out;
}

class FirestoreRestRepository {
  constructor() {
    this.available = true;
    this.memoryFallback = new Map(); // Used ONLY if local dev runs without metadata server
  }

  init() {
    console.log(
      `[store] Firestore REST repository configured for ${firebaseConfig.projectId}/${firebaseConfig.firestoreDatabaseId}`
    );
  }

  async _fetch(url, options = {}) {
    const token = await getAccessToken();
    return fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      signal: AbortSignal.timeout(8000),
    });
  }

  async _setDoc(col, id, data) {
    try {
      const res = await this._fetch(`${BASE_URL}/${col}/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(encodeDoc(data)),
      });
      if (!res.ok) {
        const txt = await res.text();
        throw new Error(`Firestore set ${col}/${id} failed (${res.status}): ${txt.slice(0, 160)}`);
      }
      return data;
    } catch (err) {
      if (!process.env.K_SERVICE) {
        this.memoryFallback.set(`${col}/${id}`, data);
        return data;
      }
      throw err;
    }
  }

  async _getDoc(col, id) {
    try {
      const res = await this._fetch(`${BASE_URL}/${col}/${encodeURIComponent(id)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Firestore get ${col}/${id} failed (${res.status})`);
      return decodeDoc(await res.json());
    } catch (err) {
      if (!process.env.K_SERVICE) {
        return this.memoryFallback.get(`${col}/${id}`) || null;
      }
      throw err;
    }
  }

  async _listCollection(col, orderField, limitCount = 50) {
    try {
      const res = await this._fetch(`${BASE_URL}:runQuery`, {
        method: 'POST',
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: col }],
            orderBy: orderField
              ? [{ field: { fieldPath: orderField }, direction: 'DESCENDING' }]
              : [],
            limit: limitCount,
          },
        }),
      });
      if (!res.ok) {
        throw new Error(`Firestore query ${col} failed (${res.status})`);
      }
      const rows = await res.json();
      return rows
        .filter((r) => r.document)
        .map((r) => decodeDoc(r.document))
        .filter(Boolean);
    } catch (err) {
      if (!process.env.K_SERVICE) {
        const prefix = `${col}/`;
        const items = [];
        for (const [k, v] of this.memoryFallback.entries()) {
          if (k.startsWith(prefix)) items.push(v);
        }
        return items.slice(0, limitCount);
      }
      throw err;
    }
  }

  _assertSafeId(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(id) || id === '.' || id === '..') {
      throw new Error('Invalid document identifier');
    }
  }

  // --- Admin profiles ---
  async getAdminProfile(uid) {
    this._assertSafeId(uid);
    return this._getDoc('admin_profiles', uid);
  }

  async ensureOrBootstrapAdmin(
    { uid, email, displayName },
    allowedEmails = [],
    { allowOpenDevBootstrap = false } = {}
  ) {
    this._assertSafeId(uid);
    const now = new Date().toISOString();
    const existing = await this._getDoc('admin_profiles', uid);
    if (existing) {
      if (!existing.active) return existing;
      const updated = { ...existing, lastLoginAt: now, displayName: displayName || existing.displayName || '' };
      await this._setDoc('admin_profiles', uid, updated);
      return updated;
    }

    const emailLower = (email || '').trim().toLowerCase();
    const allowList = Array.isArray(allowedEmails)
      ? allowedEmails.map((e) => String(e).trim().toLowerCase()).filter(Boolean)
      : [String(allowedEmails || '').trim().toLowerCase()].filter(Boolean);

    if (emailLower && allowList.includes(emailLower)) {
      const profile = {
        uid,
        email: emailLower,
        displayName: displayName || emailLower,
        role: 'admin',
        active: true,
        createdAt: now,
        lastLoginAt: now,
      };
      await this._setDoc('admin_profiles', uid, profile);
      return profile;
    }

    // Disabled by default everywhere; requires explicit ADMIN_ALLOW_OPEN_DEV_BOOTSTRAP=true outside production
    if (
      allowOpenDevBootstrap &&
      !process.env.K_SERVICE &&
      process.env.NODE_ENV !== 'production' &&
      allowList.length === 0
    ) {
      const all = await this._listCollection('admin_profiles', 'createdAt', 1);
      if (all.length === 0) {
        const profile = {
          uid,
          email: emailLower,
          displayName: displayName || emailLower,
          role: 'admin',
          active: true,
          createdAt: now,
          lastLoginAt: now,
        };
        await this._setDoc('admin_profiles', uid, profile);
        return profile;
      }
    }

    return null;
  }

  // --- Age assurance events ---
  async recordAgeAssuranceEvent(event) {
    return this._setDoc('age_assurance_events', event.eventId, event);
  }
  async listAgeAssuranceEvents(limitCount = 50) {
    return this._listCollection('age_assurance_events', 'verifiedAt', limitCount);
  }

  // --- Safety events ---
  async recordSafetyEvent(event) {
    return this._setDoc('safety_events', event.eventId, event);
  }
  async listSafetyEvents(limitCount = 50) {
    return this._listCollection('safety_events', 'timestamp', limitCount);
  }

  // --- User reports ---
  async createReport(report) {
    return this._setDoc('user_reports', report.reportId, report);
  }
  async getReport(reportId) {
    return this._getDoc('user_reports', reportId);
  }
  async updateReport(reportId, patch) {
    const cur = await this.getReport(reportId);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    return this._setDoc('user_reports', reportId, next);
  }
  async listReports(limitCount = 50) {
    return this._listCollection('user_reports', 'createdAt', limitCount);
  }

  // --- Moderation cases ---
  async createModerationCase(moderationCase) {
    return this._setDoc('moderation_cases', moderationCase.caseId, moderationCase);
  }
  async getModerationCase(caseId) {
    return this._getDoc('moderation_cases', caseId);
  }
  async updateModerationCase(caseId, patch) {
    const cur = await this.getModerationCase(caseId);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    return this._setDoc('moderation_cases', caseId, next);
  }
  async listModerationCases(limitCount = 50) {
    return this._listCollection('moderation_cases', 'createdAt', limitCount);
  }

  // --- Append-only audit events ---
  async recordAuditEvent(auditEvent) {
    return this._setDoc('audit_events', auditEvent.auditId, auditEvent);
  }
  async listAuditEvents(limitCount = 100) {
    return this._listCollection('audit_events', 'timestamp', limitCount);
  }
}

export const store = new FirestoreRestRepository();
