import { Hono } from "hono";
import {
  createSupadataSdkClient,
  resolveCachedTranscript,
  TranscriptServiceError,
} from "./transcript-service.js";
import type { TranscriptMode, WorkerEnv } from "./types.js";

function parseMode(raw: string | undefined): TranscriptMode | null {
  if (!raw || !raw.trim()) return "auto";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "native" || normalized === "auto" || normalized === "generate") {
    return normalized;
  }
  return null;
}

export function createWorkerApp() {
  const app = new Hono<{ Bindings: WorkerEnv }>();

  app.get("/health", (c) => {
    return c.json({
      ok: true,
      service: "supadata-cloudflare-worker-template",
      configured: Boolean(c.env.SUPADATA_API_KEY?.trim()),
      cacheEnabled: Boolean(c.env.TRANSCRIPT_CACHE),
    });
  });

  app.get("/api/transcript", async (c) => {
    const url = c.req.query("url") ?? "";
    const lang = c.req.query("lang") ?? undefined;
    const mode = parseMode(c.req.query("mode"));

    if (!url.trim()) {
      return c.json({ ok: false, error: "missing_url", message: "Query parameter ?url= is required." }, 400);
    }
    if (!mode) {
      return c.json(
        { ok: false, error: "invalid_mode", message: "mode must be one of: native, auto, generate." },
        400,
      );
    }

    const ttlRaw = Number(c.env.TRANSCRIPT_CACHE_TTL_SEC ?? "86400");
    const cacheTtlSec = Number.isFinite(ttlRaw) && ttlRaw >= 60 ? ttlRaw : 86_400;

    try {
      const result = await resolveCachedTranscript({
        url,
        lang,
        mode,
        cache: c.env.TRANSCRIPT_CACHE,
        cacheTtlSec,
        getClient: () => createSupadataSdkClient(c.env.SUPADATA_API_KEY),
      });
      c.header("X-Cache", result.cache);
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof TranscriptServiceError) {
        return c.json(
          {
            ok: false,
            error: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
          err.status,
        );
      }
      return c.json({ ok: false, error: "internal_error", message: "Unexpected error" }, 500);
    }
  });

  return app;
}

const app = createWorkerApp();

export default app;
