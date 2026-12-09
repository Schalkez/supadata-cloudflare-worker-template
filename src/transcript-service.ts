import {
  type JobResult,
  Supadata,
  SupadataError,
  type Transcript,
  type TranscriptOrJobId,
} from "@supadata/js";
import {
  buildTranscriptCacheKey,
  matchesRequestedLang,
  normalizeChunks,
  normalizeVideoUrl,
  withTimeout,
} from "./cache.js";
import type {
  CachedTranscriptRecord,
  KvCacheStore,
  TranscriptMode,
  TranscriptResponsePayload,
} from "./types.js";

export interface TranscriptSdkClient {
  fetchTranscript(params: {
    url: string;
    lang?: string;
    mode: TranscriptMode;
    text: false;
  }): Promise<TranscriptOrJobId>;
  getJobStatus(jobId: string): Promise<JobResult<Transcript>>;
}

export function createSupadataSdkClient(apiKey: string | undefined): TranscriptSdkClient {
  const key = apiKey?.trim();
  if (!key) {
    throw new TranscriptServiceError(500, "missing_api_key", "SUPADATA_API_KEY is not configured.");
  }
  const supadata = new Supadata({ apiKey: key });
  return {
    fetchTranscript: (params) => supadata.transcript(params),
    getJobStatus: (jobId) => supadata.transcript.getJobStatus(jobId),
  };
}

export class TranscriptServiceError extends Error {
  readonly status: 400 | 404 | 422 | 429 | 500 | 502 | 504;
  readonly code: string;
  readonly details?: string;

  constructor(
    status: 400 | 404 | 422 | 429 | 500 | 502 | 504,
    code: string,
    message: string,
    details?: string,
  ) {
    super(message);
    this.name = "TranscriptServiceError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function mapSupadataError(err: unknown): TranscriptServiceError {
  if (err instanceof TranscriptServiceError) return err;
  if (err instanceof SupadataError) {
    const code = err.error || "upstream_error";
    if (code === "not-found" || code === "transcript-unavailable") {
      return new TranscriptServiceError(404, code, err.message, err.details);
    }
    if (code === "invalid-request") {
      return new TranscriptServiceError(400, code, err.message, err.details);
    }
    if (code === "limit-exceeded" || code === "unauthorized") {
      return new TranscriptServiceError(429, code, err.message, err.details);
    }
    return new TranscriptServiceError(502, code, err.message, err.details);
  }
  const msg = err instanceof Error ? err.message : "Unknown upstream error";
  if (msg.includes("timed out")) {
    return new TranscriptServiceError(504, "upstream_timeout", msg);
  }
  return new TranscriptServiceError(502, "upstream_error", msg);
}

async function resolveTranscriptResult(
  client: TranscriptSdkClient,
  url: string,
  lang: string | undefined,
  mode: TranscriptMode,
  timeoutMs: number,
  pollIntervalMs: number,
  maxPollAttempts: number,
): Promise<Transcript> {
  const initial = await withTimeout(
    client.fetchTranscript({ url, lang: lang || undefined, mode, text: false }),
    timeoutMs,
    "supadata.transcript",
  );

  if (!("jobId" in initial)) {
    return initial;
  }

  for (let attempt = 0; attempt < maxPollAttempts; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    const job = await withTimeout(
      client.getJobStatus(initial.jobId),
      timeoutMs,
      "supadata.transcript.getJobStatus",
    );
    if (job.status === "completed") {
      if (!job.result) {
        throw new TranscriptServiceError(
          502,
          "empty_job_result",
          `Transcript job ${initial.jobId} completed without a payload.`,
        );
      }
      return job.result;
    }
    if (job.status === "failed") {
      throw new SupadataError({
        error: job.error?.error ?? "internal-error",
        message: job.error?.message ?? "Transcript job failed",
        details: job.error?.details ?? "",
        documentationUrl: job.error?.documentationUrl,
      });
    }
  }

  throw new TranscriptServiceError(
    504,
    "job_timeout",
    `Transcript job ${initial.jobId} timed out after ${maxPollAttempts} polls.`,
  );
}

export async function resolveCachedTranscript(options: {
  url: string;
  lang?: string;
  mode?: TranscriptMode;
  cache?: KvCacheStore;
  cacheTtlSec?: number;
  timeoutMs?: number;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  getClient: () => TranscriptSdkClient;
}): Promise<TranscriptResponsePayload> {
  let canonicalUrl: string;
  try {
    canonicalUrl = normalizeVideoUrl(options.url);
  } catch (err) {
    throw new TranscriptServiceError(
      400,
      "invalid_url",
      err instanceof Error ? err.message : "Invalid video URL",
    );
  }

  const mode: TranscriptMode = options.mode ?? "auto";
  const requestedLang = options.lang?.trim() ?? "";
  const cacheKey = buildTranscriptCacheKey(canonicalUrl, requestedLang, mode);
  const cacheTtlSec = Math.max(60, Math.round(options.cacheTtlSec ?? 86_400));

  if (options.cache) {
    try {
      const cachedRaw = await options.cache.get(cacheKey);
      if (cachedRaw) {
        const parsed = JSON.parse(cachedRaw) as Partial<CachedTranscriptRecord>;
        if (parsed.version === 1 && Array.isArray(parsed.cues) && parsed.cues.length > 0) {
          return {
            ok: true,
            cache: "HIT",
            lang: parsed.lang || requestedLang || "unknown",
            availableLangs: Array.isArray(parsed.availableLangs) ? parsed.availableLangs : [],
            cues: parsed.cues,
          };
        }
      }
    } catch {
      // Fall back cleanly to upstream on cache read/parse failures
    }
  }

  let transcript: Transcript;
  try {
    const client = options.getClient();
    transcript = await resolveTranscriptResult(
      client,
      canonicalUrl,
      requestedLang || undefined,
      mode,
      options.timeoutMs ?? 10_000,
      options.pollIntervalMs ?? 1500,
      options.maxPollAttempts ?? 15,
    );
  } catch (err) {
    throw mapSupadataError(err);
  }

  if (mode === "native" && !matchesRequestedLang(transcript.lang, requestedLang)) {
    throw new TranscriptServiceError(
      422,
      "language_mismatch",
      `Requested "${requestedLang}" captions, but Supadata returned "${transcript.lang}".`,
      `availableLangs: ${transcript.availableLangs.join(", ")}`,
    );
  }

  const cues = Array.isArray(transcript.content) ? normalizeChunks(transcript.content) : [];
  if (cues.length === 0) {
    throw new TranscriptServiceError(
      404,
      "empty_transcript",
      "No timestamped transcript cues were returned for this video.",
    );
  }

  const record: CachedTranscriptRecord = {
    version: 1,
    cacheKey,
    url: canonicalUrl,
    lang: transcript.lang || requestedLang || "unknown",
    mode,
    availableLangs: transcript.availableLangs,
    cues,
    cachedAt: new Date().toISOString(),
  };

  if (options.cache) {
    try {
      await options.cache.put(cacheKey, JSON.stringify(record), { expirationTtl: cacheTtlSec });
    } catch {
      // Cache write failure should not discard a successful transcript fetch
    }
  }

  return {
    ok: true,
    cache: "MISS",
    lang: record.lang,
    availableLangs: record.availableLangs,
    cues: record.cues,
  };
}
