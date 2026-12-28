# Drift — Anonymous Chat Platform (18+)

Privacy-first global anonymous random chat platform built around **queue-first anonymous age assurance**, **mutual preference-based matchmaking**, **real-time safety monitoring**, **WebRTC video signalling**, and a **protected moderation console**.

## Live Deployment
- **Cloud Run Service:** `drift-chat` (`asia-southeast1`)
- **Live URL:** https://drift-chat-650171136715.asia-southeast1.run.app
- **Firestore Database:** `drift-chat-db` (Enterprise Edition)

## Key Features
- **Queue-first anonymous flow:** Users pick preferences, confirm 18+ consent, enter **Queue A** (pre-verification waiting), and only enter **Queue B** after backend validation of an HMAC-SHA256 signed assertion bound to their session, nonce, and expiry.
- **Built-in bypass verification tests:** Live UI buttons to test client spoof (`age_verified: true`), direct Queue B join, tampered signature, expired assertion, wrong session, and failed check rejection.
- **Mutual-preference matchmaking:** Hard constraints run before weighted scoring (35/25/15/10/10/5). Voluntary identity is separated from matching preference; explicit/adult categories stay disabled by default.
- **Classic simple interface:** Warm cream background, orange **drift** wordmark, sky-blue 18+ notice bar, **Text** / **Video** start buttons, split-screen stacked video + white text log (`You:` in blue, `Stranger:` in red), and two-tap **Disconnect → New? (Click)** bar.
- **Real-time presence & cleanup:** Counts only actively connected WebSocket or recently polled sessions, with `pagehide` beacon cleanup, 8s disconnect grace period, and 10s background sweeping (preserving safety restriction keys and replay nonces).
- **Text safety pipeline & risk engine:** Rule-based baseline classifier screening messages before relay (`low` / `medium` / `high` / `critical` with immediate cross-mode suspension on credible minor-safety signals).
- **WebRTC video beta shell:** Signalling is blocked server-side until both participants are verified adults. Includes camera/mic toggles and `deploy/coturn/turnserver.conf.example`.
- **Protected Moderation Console (`/admin`):** RS256 Google Sign-In verification (`email_verified: true`, `google.com` provider), live Firestore `moderation_cases` listener gated on admin role, plus Safety Cases, Reports, Active Sessions (no raw chat transcripts/video feeds), Age Checks, and Audit Trail tabs.
- **Legal & Compliance drafts:** Privacy Policy, Terms & Conditions, Community Guidelines, Safety Info, and Public Report form (India baseline — IT Act 2000, IT Rules 2021, DPDP Act 2023, DPDP Rules 2025, POCSO Act 2012).

## Honest Prototype Disclosures
- **Age assurance:** Uses a clearly labeled **Sandbox Test Adapter** (not real ID or biometric verification). Swap `server/services/ageAssuranceService.js` for a legally reviewed specialist provider before public launch.
- **Text safety:** Rule-based baseline classifier; plug in an external ML safety API before public launch.
- **Video moderation:** Server-side AI video moderation is **not active** in this sandbox preview.
- **Legal pages:** Draft templates requiring qualified Indian legal review before public launch.

## Running Locally
Requires Node.js `>= 22` (zero external npm dependencies for the live server & UI):

```bash
npm start
# Open http://localhost:8080
```

### Environment Variables
- `PORT` (default `8080`)
- `ADMIN_BOOTSTRAP_EMAIL` (verified Google email allowed to access `/admin`)
- `AGE_ASSURANCE_SECRET` (HMAC secret for signed assertions; ephemeral random secret generated per boot if unset)
- `ICE_SERVERS_JSON` (optional JSON array of STUN/TURN servers)
- `ALLOWED_ORIGINS` (optional comma-separated CORS allowlist)

## Repository Structure
```
server.js                         # Zero-dependency Node.js 22 HTTP + WebSocket server
server/
  config.js                       # Runtime config, TTLs, honest capability flags
  repositories/firestoreStore.js  # Firestore REST v1 repository (swappable for MongoDB)
  services/                       # SessionStore, age assurance, matchmaking, safety, risk, moderation
  middleware/auth.js              # RS256 Firebase ID token verification
  websocket/                      # RFC 6455 WS server, chat handler, WebRTC signalling handler
public/                           # Live zero-dependency frontend (index.html, styles.css, app.js)
firestore.rules                   # Hardened least-privilege Firestore security rules
firebase-blueprint.json           # Firestore schema blueprint
firebase.json                     # Named database binding (drift-chat-db)
docs/MIGRATION.md                 # Guide to migrate off Google Cloud to VPS/MongoDB/Redis/Coturn
deploy/coturn/                    # Example Coturn TURN relay configuration
```

## Migrating Off Google Cloud
See [docs/MIGRATION.md](docs/MIGRATION.md) for instructions on swapping Firestore/Auth for MongoDB, Redis, OIDC/SSO, and Coturn on any VPS.
