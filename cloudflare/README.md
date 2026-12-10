# SyncVision on Cloudflare

One Worker (`syncvision`) serves everything:

- **Frontend**: `apps/frontend/dist`, served as static assets.
- **Backend**: `/api/*`, `/audio/*` and `/health` go through `cloudflare/worker.ts` to a single
  Cloudflare Container built from `Dockerfile.cloudflare` (the same Node/Express + Python/librosa
  backend that ran on Fly.io). The frontend calls the API on the same origin, so `VITE_API_URL`
  stays empty.
- **Audio**: the R2 bucket `syncvision-audio`, mounted at `/var/audio` inside the container with
  tigrisfs. If the R2 secrets are missing, the container falls back to local disk and logs that
  audio is ephemeral.
- **Database**: Neon Postgres (unchanged). Migrations run at container start over the direct
  (unpooled) connection, derived from `DATABASE_URL` unless `DATABASE_URL_UNPOOLED` is set.
- **Queue**: Redis inside the container, unless `REDIS_URL` is set (set it, e.g. to Upstash,
  before turning on Stripe webhooks: their dedupe keys must outlive the container).
- **JWT_SECRET / AUDIO_TOKEN_SECRET**: generated once and kept in the Durable Object's storage
  unless set as secrets.

The container stops after 15 minutes without requests; the next request starts it again (expect a
cold start of up to a minute or so).

## One-time setup (Cloudflare dashboard)

1. Workers Paid plan (required for Containers).
2. R2: create bucket `syncvision-audio`, then an R2 API token with Object Read & Write on that bucket.
3. Worker `syncvision` → Settings → Variables and Secrets. Add as secrets:

| Name | Value |
| --- | --- |
| `DATABASE_URL` | Neon connection string (pooled is fine) |
| `R2_ACCOUNT_ID` | Cloudflare account ID |
| `R2_ACCESS_KEY_ID` | R2 token Access Key ID |
| `R2_SECRET_ACCESS_KEY` | R2 token Secret Access Key |

Optional: `REDIS_URL`, `JWT_SECRET`, `AUDIO_TOKEN_SECRET`, `DATABASE_URL_UNPOOLED`,
`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `OWNER_EMAIL`, and the metadata API keys
(`LASTFM_API_KEY`, `GENIUS_ACCESS_TOKEN`, `DISCOGS_TOKEN`, `ACOUSTID_APP_ID`, `AUDD_API_TOKEN`,
`JAMENDO_CLIENT_ID`, `CREDITS_FM_API_KEY`). Every string variable or secret on the Worker is passed
to the container, except `KEEP_ALIVE_URL`, which would keep it awake. New values apply the next
time the container starts.

4. Workers Builds (Settings → Build): build command `npm run build`, deploy command
   `npx wrangler deploy`, root directory `/`. Do not set `VITE_API_URL`.

## Check it

`https://syncvision.thelyricalluminary.workers.dev/health` should return `{"status":"ok"}` (the
first request after a sleep waits for the container). If a required secret is missing, it returns
503 and names it. Container logs: Workers & Pages → syncvision → Containers (or Observability).
