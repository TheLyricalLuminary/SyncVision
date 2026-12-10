// SyncVision on Cloudflare.
//
// The frontend is served as static assets. Requests to /api/*, /audio/* and
// /health reach this Worker, which forwards them to a single container running
// the existing Express backend (see Dockerfile.cloudflare).
//
// Secrets and variables set on the Worker (DATABASE_URL, R2 keys, ...) are
// passed into the container as environment variables when it starts (see
// env.ts). The container sleeps after INACTIVITY_TIMEOUT_MS without requests,
// and new secret values take effect on its next start.

import { DurableObject } from "cloudflare:workers";
import {
  CONTAINER_PORT,
  buildContainerEnv,
  missingGenerated,
  missingRequired,
} from "./env";

const INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000;
const STARTUP_TIMEOUT_MS = 4 * 60 * 1000;
const INSTANCE_NAME = "main";

interface Env {
  ASSETS: Fetcher;
  BACKEND: DurableObjectNamespace<Backend>;
  [key: string]: unknown;
}

function isBackendPath(pathname: string): boolean {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/audio/") ||
    pathname === "/health"
  );
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export class Backend extends DurableObject<Env> {
  private ready = false;
  private exited = false;
  private monitoring = false;
  private starting: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container!;
    if (container.running) {
      void ctx.blockConcurrencyWhile(() =>
        container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS),
      );
    }
  }

  async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container!;
    if (!(container.running && this.ready)) {
      this.ready = false;
      this.starting ??= this.startAndWait(new URL(request.url).origin).finally(() => {
        this.starting = undefined;
      });
      try {
        await this.starting;
      } catch (err) {
        console.error("[syncvision] backend failed to start:", err);
        return Response.json(
          {
            error: "backend_unavailable",
            message: "The SyncVision backend did not start. Check the container logs.",
          },
          { status: 503, headers: { "Retry-After": "30" } },
        );
      }
    }

    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    try {
      return await container.getTcpPort(CONTAINER_PORT).fetch(forwarded);
    } catch (err) {
      this.ready = false;
      console.error("[syncvision] request to container failed:", err);
      return Response.json(
        { error: "backend_unavailable", message: "The SyncVision backend is restarting. Try again." },
        { status: 502, headers: { "Retry-After": "10" } },
      );
    }
  }

  private async startAndWait(origin: string): Promise<void> {
    const container = this.ctx.container!;
    if (!container.running) {
      const env = await this.containerEnv(origin);
      this.exited = false;
      container.start({ env, enableInternet: true });
    }
    this.watchExit();
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    await this.waitForHealth();
    this.ready = true;
  }

  private async containerEnv(origin: string): Promise<Record<string, string>> {
    const generated: Record<string, string> = {};
    for (const name of missingGenerated(this.env)) {
      generated[name] = await this.generatedSecret(name);
    }
    return buildContainerEnv(this.env, origin, generated);
  }

  // Created once, then reused, so sign-ins survive container restarts.
  private async generatedSecret(name: string): Promise<string> {
    const key = `generated-secret:${name}`;
    const stored = await this.ctx.storage.get<string>(key);
    if (stored) return stored;
    const value = randomHex(32);
    await this.ctx.storage.put(key, value);
    return value;
  }

  private watchExit(): void {
    if (this.monitoring) return;
    this.monitoring = true;
    this.ctx.container!
      .monitor()
      .then(
        () => console.log("[syncvision] container stopped"),
        (err) => console.error("[syncvision] container exited with an error:", err),
      )
      .finally(() => {
        this.monitoring = false;
        this.exited = true;
        this.ready = false;
      });
  }

  private async waitForHealth(): Promise<void> {
    const port = this.ctx.container!.getTcpPort(CONTAINER_PORT);
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    let lastError: unknown;
    while (Date.now() < deadline) {
      if (this.exited) {
        throw new Error("Container exited during startup — check the container logs");
      }
      try {
        const res = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(2000),
        });
        await res.body?.cancel();
        if (res.ok) return;
        lastError = new Error(`Health check returned ${res.status}`);
      } catch (err) {
        lastError = err;
      }
      await scheduler.wait(500);
    }
    throw new Error("Container did not become healthy in time", { cause: lastError });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (!isBackendPath(pathname)) {
      return env.ASSETS.fetch(request);
    }
    // Don't boot a container that can't start; say what's missing instead.
    const missing = missingRequired(env);
    if (missing.length > 0) {
      return Response.json(
        {
          error: "backend_not_configured",
          message: `Add these secrets to the syncvision Worker: ${missing.join(", ")}`,
          missing,
        },
        { status: 503 },
      );
    }
    return env.BACKEND.getByName(INSTANCE_NAME).fetch(request);
  },
} satisfies ExportedHandler<Env>;
