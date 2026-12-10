// Builds the environment the backend container starts with.
// Pure functions only, so they can be tested outside the Workers runtime.

export const CONTAINER_PORT = 8080;

// Generated once and kept in Durable Object storage when not set as secrets.
export const GENERATED_SECRET_NAMES = ["JWT_SECRET", "AUDIO_TOKEN_SECRET"] as const;

// Secrets the backend cannot start without.
export const REQUIRED_SECRET_NAMES = ["DATABASE_URL"] as const;

// Never forwarded: a self-ping would keep the container awake around the clock.
const BLOCKED_KEYS = new Set(["KEEP_ALIVE_URL"]);

function isSet(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** Neon pooled host "ep-x-pooler.region.aws.neon.tech" → direct host "ep-x.region.aws.neon.tech". */
export function directNeonUrl(url: string): string {
  const at = url.lastIndexOf("@");
  if (at === -1) return url;
  const rest = url.slice(at + 1);
  const hostEnd = rest.search(/[/?#]/);
  const host = hostEnd === -1 ? rest : rest.slice(0, hostEnd);
  return url.slice(0, at + 1) + host.replace("-pooler.", ".") + rest.slice(host.length);
}

export function missingRequired(source: Record<string, unknown>): string[] {
  return REQUIRED_SECRET_NAMES.filter((name) => !isSet(source[name]));
}

export function missingGenerated(source: Record<string, unknown>): string[] {
  return GENERATED_SECRET_NAMES.filter((name) => !isSet(source[name]));
}

export function buildContainerEnv(
  source: Record<string, unknown>,
  origin: string,
  generated: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {
    NODE_ENV: "production",
    TRUST_PROXY: "true",
    FRONTEND_URL: origin,
    APP_URL: origin,
  };
  for (const [key, value] of Object.entries(source)) {
    if (isSet(value) && !BLOCKED_KEYS.has(key)) out[key] = value;
  }
  for (const [key, value] of Object.entries(generated)) {
    if (!isSet(out[key])) out[key] = value;
  }
  if (!isSet(out.DATABASE_URL_UNPOOLED) && isSet(out.DATABASE_URL)) {
    out.DATABASE_URL_UNPOOLED = directNeonUrl(out.DATABASE_URL);
  }
  // tigrisfs reads the standard S3 variable names.
  if (!isSet(out.AWS_ACCESS_KEY_ID) && isSet(out.R2_ACCESS_KEY_ID)) {
    out.AWS_ACCESS_KEY_ID = out.R2_ACCESS_KEY_ID;
  }
  if (!isSet(out.AWS_SECRET_ACCESS_KEY) && isSet(out.R2_SECRET_ACCESS_KEY)) {
    out.AWS_SECRET_ACCESS_KEY = out.R2_SECRET_ACCESS_KEY;
  }
  // Fixed by the image and the R2 mount; not overridable.
  out.PORT = String(CONTAINER_PORT);
  out.AUDIO_STORAGE_PATH = "/var/audio";
  return out;
}
