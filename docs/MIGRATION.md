# Migrating Drift Off Google Cloud

Drift is structured so the core product logic (queue-first age assurance, mutual matchmaking, WebSocket chat, WebRTC signalling, safety pipeline, moderation UI) stays portable and cloud-agnostic.

## What stays unchanged on any VPS / cloud
- `src/` (React 19 + Vite + Tailwind CSS v4)
- `server.js` (standard HTTP + WebSocket server listening on `PORT`)
- `server/services/matchmakingService.js`
- `server/services/textSafetyService.js`
- `server/services/videoSafetyService.js`
- `server/services/ageAssuranceService.js` (swap `sandbox_test` adapter for a specialist third-party provider)
- `server/websocket/chatHandler.js` and `server/websocket/signallingHandler.js`

## Two adapters to swap when moving to Ubuntu VPS + Docker Compose

### 1. Ephemeral state (`server/services/sessionStore.js` → Redis)
Currently implemented as an in-memory `Map`/`Set` store with automatic TTL sweeping for single-instance deployment (`--max=1`). For multi-instance horizontal scaling:
- Replace `sessions`, `preVerificationQueue` (Queue A), `eligibleQueue` (Queue B), `excludedPairs`, `consumedAssertionNonces`, and `restrictedTokens` with Redis keys/sets using TTLs.
- Use Redis Pub/Sub or Streams to route WebSocket events across multiple API nodes.

### 2. Durable records (`server/repositories/firestoreStore.js` → MongoDB)
Every method in `firestoreStore.js` maps 1:1 to the MongoDB collections described in PRD §11.1:
- `age_assurance_events`
- `safety_events`
- `user_reports`
- `moderation_cases`
- `audit_events`
- `admin_profiles`

Implement the same method signatures using the official `mongodb` driver (or Mongoose) and export it as `store`.

### 3. Admin authentication (`server/middleware/auth.js` → OIDC/SSO with MFA)
Currently verifies Firebase Auth Google Sign-In ID tokens via `firebase-admin`. When leaving Firebase Auth:
- Swap `requireAdminAuth` to verify JWTs from Keycloak, Auth0, Google Workspace OIDC, or your chosen identity provider with mandatory MFA.

### 4. TURN Relay for Video Chat
Deploy Coturn using `deploy/coturn/turnserver.conf.example` and configure `ICE_SERVERS_JSON` in the backend environment.
