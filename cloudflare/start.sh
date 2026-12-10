#!/bin/sh
# Container entrypoint for Cloudflare.
# 1. Mount the R2 bucket at /var/audio (falls back to local disk if R2 is not configured).
# 2. Start a local Redis if REDIS_URL is not set.
# 3. Apply pending Prisma migrations over the direct (unpooled) Neon connection.
# 4. Run the Express server, and unmount R2 cleanly when the container stops.
set -u

AUDIO_DIR=/var/audio
mkdir -p "$AUDIO_DIR"
FUSE_PID=""

if [ -n "${R2_ACCOUNT_ID:-}" ] && [ -n "${R2_BUCKET_NAME:-}" ] \
   && [ -n "${AWS_ACCESS_KEY_ID:-}" ] && [ -n "${AWS_SECRET_ACCESS_KEY:-}" ]; then
  echo "[start] mounting R2 bucket ${R2_BUCKET_NAME} at ${AUDIO_DIR}"
  /usr/local/bin/tigrisfs \
    --endpoint "https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com" \
    --region auto \
    -f "$R2_BUCKET_NAME" "$AUDIO_DIR" &
  FUSE_PID=$!

  attempt=0
  until mountpoint -q "$AUDIO_DIR"; do
    if ! kill -0 "$FUSE_PID" 2>/dev/null; then
      echo "[start] ERROR: R2 mount failed. Audio is EPHEMERAL until this is fixed." >&2
      FUSE_PID=""
      break
    fi
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 30 ]; then
      echo "[start] ERROR: timed out mounting R2. Audio is EPHEMERAL until this is fixed." >&2
      kill "$FUSE_PID" 2>/dev/null || true
      FUSE_PID=""
      break
    fi
    sleep 1
  done
  [ -n "$FUSE_PID" ] && echo "[start] R2 mounted"
else
  echo "[start] WARNING: R2 secrets not set. Uploaded audio is EPHEMERAL and is lost when the container sleeps." >&2
fi

# Queue: use REDIS_URL when set (e.g. Upstash); otherwise run Redis inside the container.
# The local queue only lives as long as the container, which is fine for in-session
# track analysis. Set REDIS_URL before turning on Stripe webhooks.
if [ -z "${REDIS_URL:-}" ]; then
  echo "[start] REDIS_URL not set, starting local Redis"
  redis-server --daemonize yes --bind 127.0.0.1 --port 6379 --save "" --appendonly no
  attempt=0
  until redis-cli -h 127.0.0.1 -p 6379 ping >/dev/null 2>&1; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 20 ]; then
      echo "[start] ERROR: local Redis did not start. Track uploads will fail." >&2
      break
    fi
    sleep 1
  done
  export REDIS_URL="redis://127.0.0.1:6379"
fi

cd /app/apps/backend

if [ -n "${DATABASE_URL_UNPOOLED:-}" ]; then
  echo "[start] applying migrations"
  if ! DATABASE_URL="$DATABASE_URL_UNPOOLED" npx prisma migrate deploy; then
    echo "[start] ERROR: prisma migrate deploy failed. Starting the server anyway." >&2
  fi
else
  echo "[start] DATABASE_URL_UNPOOLED not set, skipping migrations"
fi

echo "[start] starting server"
node /app/apps/backend/dist/index.js &
NODE_PID=$!

shutdown() {
  kill -TERM "$NODE_PID" 2>/dev/null || true
}
trap shutdown TERM INT

wait "$NODE_PID"
STATUS=$?
# wait returns early when a trapped signal arrives; wait again for the real exit.
if kill -0 "$NODE_PID" 2>/dev/null; then
  wait "$NODE_PID"
  STATUS=$?
fi

if [ -n "$FUSE_PID" ]; then
  echo "[start] unmounting R2"
  sync
  fusermount3 -u "$AUDIO_DIR" 2>/dev/null || umount "$AUDIO_DIR" 2>/dev/null || true
  wait "$FUSE_PID" 2>/dev/null || true
fi

exit "$STATUS"
