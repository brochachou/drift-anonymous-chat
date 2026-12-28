# Drift — Public Launch Architecture Plan

**Status:** Planned — **Not implemented or activated in production.**  
**Scope:** Architecture, security, privacy, operational, and Indian compliance blueprint for transitioning Drift from the Phase 1 single-instance Google Cloud Starter Tier sandbox (`neon-lotus-q4flp`) to a multi-instance public launch.  
**Preserved Stack:** Node.js 22 (zero-dependency core or minimal vetted libraries), Vanilla JavaScript ES modules, Firebase Auth / Cloud Firestore (`drift-chat-db`), WebSocket (RFC 6455), WebRTC, Google Cloud Run.

> [!IMPORTANT]
> Do **not** activate any of the three integrations below in public production until security testing, vendor DPA/privacy review, infrastructure hardening, and qualified Indian legal review are completed.

---

## Executive Summary & Pre-Launch Prerequisites

Before leaving the Starter Tier sandbox:
1. Migrate or upgrade GCP project `neon-lotus-q4flp` to a standard **billed Google Cloud project** so that:
   - **Secret Manager** (`--set-secrets`) replaces `ALLOW_EPHEMERAL_SECRETS=true`.
   - Cloud Run `--max-instances` can scale beyond `1`.
   - VPC Serverless Egress / Memorystore (Redis) and Compute Engine (Coturn) can be provisioned.
2. Complete qualified legal review for India (and any additional target jurisdictions before geo-opening).
3. Replace the `sandbox_test` age-assurance adapter, single-instance in-memory session/queue store, and STUN-only WebRTC config with the production architectures planned below.

---

## A. Third-Party Age-Assurance Vendor Migration Plan

**Current State:** `server/services/ageAssuranceService.js` runs `AGE_ASSURANCE_ADAPTER=sandbox_test` with server-generated HMAC-SHA256 signed test assertions and an explicit UI disclosure banner.

### 1. Target Provider Selection Criteria
Evaluate specialist, legally reviewed age-assurance providers offering **double-blind / tokenised adult-eligibility assertions** (e.g., Yoti, Persona, Ondato, Veriff, or DigiLocker-compatible licensed KYC/age-token gateways subject to Indian legal opinion):
- **Anonymous compatibility:** Must work without requiring the user to create a permanent Drift profile or disclose their legal name/email/phone to Drift.
- **Minimal data return:** Vendor returns **only** a cryptographically signed assertion (JWT/JWS via RS256/ES256 verified against the vendor's JWKS endpoint):
  - `eligible_18_plus: boolean`
  - `verification_status: 'verified_adult' | 'failed' | 'expired' | 'pending'`
  - `assurance_level` (e.g. `liveness_estimation` / `id_token_check` / `zero_knowledge_vc`)
  - `issued_at`, `expires_at`, `jti` (unique nonce/replay ID)
  - `session_binding` (opaque hashed challenge nonce bound to the temporary Drift session)
  - `provider_reference` (opaque vendor transaction ID for dispute/audit, not raw ID)
- **Zero raw document retention by Drift:** Drift MUST never receive, proxy, or store Aadhaar numbers, PAN images, passport scans, selfies, or biometric templates.
- **No AI appearance estimation as proof:** Appearance-based AI age estimation may only ever serve as a *supplementary risk signal* (e.g., flagging uncertainty during video chat), never as sole proof of adulthood or sole basis for permanent minor classification.
- **Vendor security & privacy audit:** Verify SOC 2 Type II / ISO 27001, data-residency options, encryption in transit/at rest, immediate post-check deletion of biometric/document inputs, breach-notification SLA, and processor DPA terms.

### 2. Queue-First Integration Architecture
```
Browser                    Drift Backend (Cloud Run)                Age-Assurance Vendor
  |--- POST /sessions/create --->| (Queue A: PRE_VERIFICATION_QUEUED)         |
  |--- POST /age-assurance/start>|--- Create challenge + opaque nonce ------->|
  |<-- widget/redirect token ----|<-- session_ref_nonce + vendor_tx_id -------|
  |=== Completes check inside vendor-hosted iframe/popup (no docs to Drift) ==>|
  |                              |<-- Signed webhook (JWS + HMAC/JWKS) -------|
  |                              |    1. Verify JWS signature via cached JWKS
  |                              |    2. Verify iss, aud, exp, iat, jti replay
  |                              |    3. Verify challenge nonce == current session
  |                              |    4. Record minimal metadata in Firestore
  |                              |       (age_assurance_events)
  |                              |    5. Move session Queue A -> Queue B
  |<-- WS/status update ---------| (MATCHMAKING_ELIGIBLE; eligible for match)
```

### 3. Failure, Retry, Replay & Bypass Controls
- **Replay prevention:** Store consumed `jti` values in Redis with `SET key 1 NX PX <remaining_ttl_ms>` so a captured assertion cannot be replayed across sessions or retries.
- **Session binding:** Bind every vendor transaction to a server-generated CSPRNG `challengeNonce` tied exclusively to one `sessionId`. Mismatched nonce → `403` + audit event.
- **Failure / incomplete / expired states:** Never transition to `AGE_VERIFIED` or Queue B on timeout, network drop, invalid signature, or uncertain outcome. Clear `challengeNonce`, show a clear retry/exit UI, and rate-limit retries (`RL_AGE_START_PER_MIN`, `RL_AGE_CALLBACK_PER_MIN`).
- **No bypass paths:** Enforce server-side `isAgeVerifiedValid(session)` across matchmaking join, WS ticket issuance (`chat` and `signalling`), WebSocket message relay, and mode switching (`text` ↔ `video`). Ignore any client-supplied flags such as `age_verified: true`.

### 4. Adapter Swap Design
Extend `server/services/ageAssuranceService.js` behind a clean provider interface:
- `createChallenge(session)` → returns `{ provider, challengeId, launchUrl/token, expiresAt }`
- `verifyWebhook(rawBody, headers)` → verifies vendor signature & timestamp freshness
- `parseAssertion(verifiedPayload)` → maps to Drift's canonical assertion struct
- Keep `sandbox_test` gated behind explicit `NODE_ENV !== 'production'` check (startup refuses `sandbox_test` when `ALLOW_SANDBOX_IN_PROD` is unset).

### 5. Indian Legal & Privacy Compliance Baseline (Requires Qualified Legal Review)
| Law / Instrument | Drift Design Requirement |
|---|---|
| **Information Technology Act, 2000** | Intermediary status assessment, reasonable security practices, lawful takedown/assistance process. |
| **IT (Intermediary Guidelines & Digital Media Ethics Code) Rules, 2021** | Grievance Officer & published grievance redressal mechanism, response SLAs, prohibited-content notice, automated/human moderation transparency, traceability/retention obligations where legally triggered. |
| **DPDP Act, 2023 & DPDP Rules, 2025** | Purpose limitation, data minimisation, verifiable notice & consent before processing, children's data protections (strict 18+ gate; no behavioural monitoring of children), Data Fiduciary / Data Processor agreements with the age-assurance vendor, cross-border transfer assessment, phased commencement tracking, breach-reporting readiness. |
| **POCSO Act, 2012** | Zero-tolerance adult-only policy, immediate cross-mode session suspension on credible child-safety signals, human escalation, legally reviewed evidence-preservation & reporting workflow. |

---

## B. Redis-Backed Shared Session & Matchmaking Store Plan

**Current State:** `server/services/sessionStore.js` holds sessions, Queue A, Queue B, active matches, WS tickets, and repeat-match exclusions in process memory (`--max=1`), while `server/middleware/rateLimit.js` already provides a tested zero-dependency RESP2 Redis client (`RedisRateLimitStore`) with `AUTH`, `GET`, `SET` (+`PX`), `INCR`, `PTTL`, `EXPIRE`, `PSETEX`, and `DEL`. Firestore (`drift-chat-db`) stores durable compliance/safety/moderation/audit records and **remains unchanged**.

### 1. Deployment Topology & Network Isolation
- **Managed Redis:** Google Cloud **Memorystore for Redis** (Standard Tier HA with automatic failover) in `asia-southeast1` (co-located with Cloud Run).
- **Network isolation:** Private IP only inside a dedicated VPC; Cloud Run connects via **Direct VPC Egress** (private ranges only). Zero public Redis IP exposed.
- **Transport & Auth:** Enable **in-transit encryption (TLS / `rediss://`)** and **Redis AUTH** (password/ACL stored exclusively in Secret Manager as `REDIS_URL`).
- **Least privilege:** Dedicated Redis ACL user scoped strictly to `drift:*` key prefixes with dangerous commands (`FLUSHALL`, `FLUSHDB`, `CONFIG`, `EVAL` if unused, `DEBUG`) disabled.

### 2. Keyspace Schema & TTL Policy
All operational keys must carry explicit TTLs so abandoned anonymous sessions expire automatically (zero-persistent-identity principle):

| Key Pattern | Type | TTL | Purpose |
|---|---|---|---|
| `drift:sess:{sessionIdHash}` | JSON String | `SESSION_TTL_MS` (2h sliding) | Session metadata, state machine, preferences, safety flags, `ageAssurance` verification metadata |
| `drift:sessref:{sessionRef}` | String | `SESSION_TTL_MS` | Reverse lookup `sessionRef` → `sessionIdHash` (for admin moderation/restriction) |
| `drift:q:pre` | ZSET | Per-member prune | Queue A (`score = enteredAtMs`, `member = sessionIdHash`) |
| `drift:q:eligible:{mode}` | ZSET | Per-member prune | Queue B (`text` / `video` / `either`) for fast mutual compatibility scans |
| `drift:match:{matchId}` | JSON String | 2h (renewed while active) | Active match record (`aId`, `bId`, `mode`, timestamps) |
| `drift:ws_ticket:{ticket}` | JSON String | 30s | Single-use WS ticket consumed atomically via `GETDEL` |
| `drift:age_jti:{jti}` | String | Assertion remaining TTL | Replay-prevention marker |
| `drift:excl:{pairKey}` | String | 15m (skip) / 24h (report) | Repeat-match prevention & report pair exclusion |
| `drift:revoke:{sessionRef}` | String | Remaining session TTL | Immediate session revocation flag checked on HTTP & WS frames |
| `drift:rl:*` | String / Counter | Window / cooldown TTL | Existing distributed rate-limit counters & progressive cooldowns |
| `drift:pubsub:ctrl` | Pub/Sub Channel | N/A | Cross-instance relay for chat messages, typing, WebRTC signalling, match notifications, and instant moderation disconnects |

> Note: Hash `sessionId` with HMAC-SHA256 before storing as a Redis key so raw bearer session IDs never appear in Redis slow-logs or memory dumps.

### 3. Concurrency, Anti-Fixation & Multi-Instance Delivery
- **Session creation:** Always generate a fresh 256-bit CSPRNG `sessionId` server-side on `POST /api/v1/sessions/create`; reject client-supplied IDs and rotate on any privilege/state anomaly (prevents session fixation).
- **Atomic matchmaking:** Use a Redis Lua script (or `WATCH`/`MULTI`/`EXEC`) to pop and pair two eligible verified adults atomically so two Cloud Run instances never double-match the same user.
- **Single-use WS ticket:** Consume via atomic `GETDEL` (Redis 6.2+) so concurrent upgrade attempts across instances can never reuse one ticket.
- **Cross-instance WebSocket fanout:** When User A connects to Cloud Run Instance 1 and User B connects to Instance 2, publish relay payloads to `drift:pubsub:session:{sessionRef}` so Instance 2 delivers to User B's open socket.
- **Immediate revocation:** On `restrictSession` or admin moderation action, set `drift:revoke:{sessionRef}` AND publish a `session_restricted` event on Pub/Sub so every instance terminates active matches and blocks further chat/signalling immediately.

### 4. Failure Handling & Degradation Policy
- **Fail-closed for safety-critical gates:** If Redis is unreachable, **block** new matches, WS upgrades, and age-assurance state promotions (`503 Service Unavailable`) rather than bypassing adult-verification or restriction checks.
- **Rate limiter:** Use `failOpenToFallback: true` (existing local `MemoryRateLimitStore`) during brief Redis blips so basic per-instance flood protection never turns off completely, paired with Cloud Monitoring alerts if fallback rate > 0 for > 1 minute.
- **Keep Firestore separate:** Durable compliance records (`age_assurance_events`, `safety_events`, `user_reports`, `moderation_cases`, `audit_events`) stay in Firestore with independent retention/TTL policies.

---

## C. Coturn TURN Relay Deployment Architecture

**Current State:** `server/config.js` defaults to Google public STUN servers (`stun.l.google.com:19302`), which fail behind symmetric NATs and expose direct peer IP addresses to the matched stranger.

### 1. Why Coturn Must NOT Run on Cloud Run
Cloud Run is designed for stateless HTTP/WebSocket request handling over TCP ports 80/443:
- It does **not** support listening on **UDP** ports or wide dynamic UDP relay port ranges (`49152–65535`).
- It cannot hold long-lived symmetric UDP media allocations or bind a dedicated public static IP per relay node.
- **Required Architecture:** Deploy Coturn on **dedicated Compute Engine VMs / VPS nodes** (or managed regional VM group behind static external IPs) separate from Cloud Run.

### 2. Recommended Infrastructure Layout
```
User A (Browser) ──┐                                ┌── User B (Browser)
                   │ WebRTC Media (TURN/UDP/TCP/TLS)│
                   └────► [ Coturn VM(s) ] ◄────────┘
                          Static Public IP(s)
                          Ports: 3478 UDP/TCP
                                 5349 TCP (TURNS/TLS)
                                 49152-65535 UDP relay
                                  ▲
                                  │ Shared HMAC Secret (Secret Manager)
                          [ Cloud Run: drift-chat ]
                          GET /api/v1/config/webrtc
                          (Issues short-lived TURN creds
                           ONLY to verified adult sessions)
```

### 3. Transport, Ports & Firewall Rules
| Direction | Protocol | Port(s) | Source / Dest | Purpose |
|---|---|---|---|---|
| Ingress | UDP + TCP | `3478` | `0.0.0.0/0` | STUN / TURN |
| Ingress | TCP | `5349` | `0.0.0.0/0` | **TURNS (TURN over TLS)** for strict corporate/mobile firewalls |
| Ingress | TCP | `443` *(optional alt)* | `0.0.0.0/0` on dedicated IP | Fallback TURNS through port-443-only networks |
| Ingress | UDP | `49152–65535` | `0.0.0.0/0` | WebRTC SRTP media relay allocations |
| Ingress | TCP | `22` | Bastion / IAP only | Administration (SSH disabled to public Internet) |
| Ingress | TCP | `9641` | Monitoring subnet only | Coturn Prometheus metrics endpoint |

### 4. Short-Lived Authenticated Credentials (REST / RFC 8489)
Use Coturn's `use-auth-secret` mode with a high-entropy `TURN_STATIC_AUTH_SECRET` stored in Secret Manager (shared only between Cloud Run and Coturn VMs — **never** sent to browsers):
- On `GET /api/v1/config/webrtc` (upgrade endpoint to require a **valid verified adult session** before returning TURN credentials):
  - `ttl = 3600` (1 hour, or shorter e.g. `1800`s)
  - `username = "${Math.floor(Date.now() / 1000) + ttl}:${opaqueSessionRef}"`
  - `credential = base64(HMAC-SHA1(TURN_STATIC_AUTH_SECRET, username))`
- Return `turn:turn.example.com:3478?transport=udp`, `turn:turn.example.com:3478?transport=tcp`, and `turns:turn.example.com:5349?transport=tcp`.
- Set `iceTransportPolicy: 'relay'` option when privacy-relay mode is enabled so peers never see each other's raw IP addresses.

### 5. Abuse Prevention, SSRF Protection & Resource Limits
Recommended `turnserver.conf` baseline controls:
- `lt-cred-mech` disabled; use `use-auth-secret` only.
- `no-multicast-peers`, `no-loopback-peers`.
- Explicit `denied-peer-ip` blocks for RFC 1918, loopback, link-local, and cloud metadata ranges (`10.0.0.0/8`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `::1`, `fc00::/7`, `fe80::/10`) to prevent SSRF/internal-network probing via TURN!
- `user-quota=12`, `total-quota=1200` (tune per VM capacity).
- `max-bps=1500000` (e.g. 1.5 Mbps per allocation cap) and `bps-capacity` aggregate cap to prevent egress-bill runaway.
- `stale-nonce=600`, `no-cli`, `no-tlsv1`, `no-tlsv1_1` (TLS 1.2+ only with automated Let's Encrypt cert renewal).
- `realm=turn.<your-domain>`.
- `simple-log` / disable verbose IP/session logging in production; never log shared secrets.

### 6. Monitoring, Scaling & Cost Controls
- Scrape Coturn metrics (`turn_traffic_rcvb`, `turn_traffic_sentb`, `turn_total_allocations`, `turn_rejected_allocations`) into Cloud Monitoring / Prometheus.
- Alert on CPU > 70%, relay allocation saturation > 75%, TLS cert expiry < 14 days, and egress spikes.
- Scale horizontally across regional VMs (`asia-south1` / `asia-southeast1` + EU/US regions) using Geo-DNS or returning the nearest regional TURN host from `/api/v1/config/webrtc`.
- Track egress GB/month strictly (TURN relay traffic is the primary variable cost of WebRTC video at scale).

---

## Rollout Checklist (When Ready to Move Beyond Starter Tier)

1. Provision billed GCP project + Secret Manager (`AGE_ASSURANCE_SECRET`, `FINGERPRINT_SECRET`, `REDIS_URL`, `TURN_STATIC_AUTH_SECRET`, vendor API keys/webhook secrets).
2. Remove `ALLOW_EPHEMERAL_SECRETS=true` and `sandbox_test`.
3. Configure Firestore automated TTL policies matching retention schedule (`age_assurance_events`, `safety_events`, `user_reports`, `audit_events`).
4. Complete load testing, penetration testing (including WebSocket/WebRTC/TURN SSRF tests), incident-response drill, and qualified legal review.
5. Roll out progressively: Text-only verified beta → Video with TURN relay (disclosed as unmonitored unless a real server-side SFU media-moderation pipeline is implemented & tested) → General availability.
