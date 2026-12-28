# Drift — Security Hardening Phase 1 (Deployment & Operations Guide)

Phase 1 covers **Configuration & Secret Security**, **Authentication & Authorization**, and **Rate Limiting & Abuse Protection** without altering Drift's zero-dependency Node.js 22 architecture, anonymous UX, or Firestore data model.

## 1. Required & Optional Environment Variables

See `.env.example` for the full list. Key production settings:

| Variable | Required in Prod | Notes |
|---|---|---|
| `NODE_ENV` | Yes (`production`) | Enables HSTS and strict production defaults |
| `AGE_ASSURANCE_SECRET` | Yes (Secret Manager) | `>= 32` random chars. Fails closed on startup if missing unless `ALLOW_EPHEMERAL_SECRETS=true` |
| `FINGERPRINT_SECRET` | Recommended (Secret Manager) | `>= 32` chars for HMAC-salted restriction fingerprints (derived via HMAC if unset) |
| `ALLOW_EPHEMERAL_SECRETS` | Sandbox only (`false` in real prod) | Must remain `false` for multi-instance Cloud Run |
| `ALLOWED_ORIGINS` | Yes | Comma-separated exact HTTPS origins (wildcard `*` rejected at boot) |
| `TRUST_PROXY_HOPS` | Yes (`1` on Cloud Run) | Reads client IP from the RIGHT side of `X-Forwarded-For` (`0` locally) |
| `ADMIN_ALLOWED_EMAILS` | Yes | Comma-separated verified Google Sign-In emails permitted in `/admin` |
| `ADMIN_ALLOW_OPEN_DEV_BOOTSTRAP` | Never in prod (`false`) | Must stay `false`; opt-in dev convenience only |
| `CHECK_TOKEN_REVOCATION` | Yes (`true` in prod) | Verifies `disabled` / `validSince` via Identity Toolkit REST lookup |
| `REDIS_URL` | Required for `--max > 1` | `rediss://:PASSWORD@host:6379` for shared rate limits & cooldowns |
| `RL_*` | Optional | Override default per-route limits and cooldown thresholds |

## 2. Google Cloud Secret Manager Setup (Standard / Upgraded GCP Project)

> Note: Google Cloud Starter Tier does not include Secret Manager. Upgrade the project before enabling Secret Manager in production.

```bash
# Create secrets (never commit values or pass plaintext via --set-env-vars)
openssl rand -hex 32 | gcloud secrets create drift-age-assurance-secret --data-file=- --project="${PROJECT_ID}"
openssl rand -hex 32 | gcloud secrets create drift-fingerprint-secret --data-file=- --project="${PROJECT_ID}"

# Grant Cloud Run runtime service account access
gcloud secrets add-iam-policy-binding drift-age-assurance-secret \
  --member="serviceAccount:${RUN_SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor" \
  --project="${PROJECT_ID}"
```

## 3. Firebase & GCP API Restrictions (Manual Console Steps)

1. **Browser API key restrictions** (`APIs & Services > Credentials`):
   - Restrict the public Firebase Web `apiKey` to HTTP referrers:
     - `https://drift-chat-650171136715.asia-southeast1.run.app/*`
     - `https://drift-chat-af2jrkv6oa-as.a.run.app/*`
     - Any custom `.cloud.run` domain you attach
   - Restrict API targets to Identity Toolkit API, Token Service API, and Cloud Firestore API only.
2. **Firebase Auth authorized domains**: Keep only production domains (remove `localhost` before public launch if desired).
3. **Firestore TTL policies**: Configure separate retention policies matching `AUDIT_RETENTION_DAYS` / `REPORT_RETENTION_DAYS` rather than leaving records indefinitely.
4. **Admin MFA**: Enforce Google Account 2-Step Verification (and move off hardcoded email in `firestore.rules` to Firebase Auth custom claims or server-only reads once upgrading past single-owner prototype mode).

## 4. Shared Redis Configuration (Multi-Instance Cloud Run)

When scaling beyond `--max=1`, provision Memorystore for Redis (or TLS-enabled managed Redis such as Upstash) and pass `REDIS_URL` via Secret Manager (`--set-secrets=REDIS_URL=drift-redis-url:latest`). `server/middleware/rateLimit.js` switches automatically to `RedisRateLimitStore` using Node.js native TCP/TLS RESP2 with automatic fallback to in-memory limiting on transient errors.

## 5. Cloud Run Deployment Command

### Starter Tier sandbox (single instance `--max=1`, no Secret Manager)
```bash
CLOUDSDK_CORE_INTERACTIVE_UX_STYLE=OFF gcloud alpha run deploy drift-chat \
  --project=neon-lotus-q4flp \
  --source . --no-build --base-image=nodejs22 --run-upload \
  --region=asia-southeast1 --allow-unauthenticated \
  --max=1 --no-cpu-boost --labels=managed-by=antigravity \
  --set-env-vars="NODE_ENV=production,ALLOW_EPHEMERAL_SECRETS=true,TRUST_PROXY_HOPS=1,ADMIN_ALLOWED_EMAILS=anshulmehra8@gmail.com,ALLOWED_ORIGINS=https://drift-chat-650171136715.asia-southeast1.run.app" \
  --quiet
```

### Standard GCP / BYOP production (with Secret Manager & Redis)
```bash
gcloud alpha run deploy drift-chat \
  --project="${PROJECT_ID}" \
  --source . --no-build --base-image=nodejs22 --run-upload \
  --region="${REGION}" --allow-unauthenticated \
  --set-secrets="AGE_ASSURANCE_SECRET=drift-age-assurance-secret:latest,FINGERPRINT_SECRET=drift-fingerprint-secret:latest,REDIS_URL=drift-redis-url:latest" \
  --set-env-vars="NODE_ENV=production,ALLOW_EPHEMERAL_SECRETS=false,TRUST_PROXY_HOPS=1,CHECK_TOKEN_REVOCATION=true,ADMIN_ALLOWED_EMAILS=${ADMIN_EMAILS},ALLOWED_ORIGINS=${ORIGINS}" \
  --quiet
```

## 6. Rollback Procedure

```bash
# List revisions
gcloud run revisions list --service=drift-chat --project="${PROJECT_ID}" --region="${REGION}" --limit=10

# Route 100% of traffic back to a previous healthy revision
gcloud run services update-traffic drift-chat \
  --to-revisions="<PREVIOUS_REVISION_NAME>=100" \
  --project="${PROJECT_ID}" --region="${REGION}" --quiet
```
