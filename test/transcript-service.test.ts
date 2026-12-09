import assert from "node:assert/strict";
import test from "node:test";
import { SupadataError } from "@supadata/js";
import { buildTranscriptCacheKey, matchesRequestedLang, normalizeChunks } from "../src/cache.js";
import {
  resolveCachedTranscript,
  type TranscriptSdkClient,
  TranscriptServiceError,
} from "../src/transcript-service.js";
import type { KvCacheStore } from "../src/types.js";
import { createWorkerApp } from "../src/worker.js";

function createMemoryKv(): KvCacheStore & { data: Map<string, { value: string; ttl?: number }> } {
  const data = new Map<string, { value: string; ttl?: number }>();
  return {
    data,
    async get(key) {
      return data.get(key)?.value ?? null;
    },
    async put(key, value, options) {
      data.set(key, { value, ttl: options?.expirationTtl });
    },
  };
}

test("buildTranscriptCacheKey normalizes YouTube URL formats to one canonical key", () => {
  const k1 = buildTranscriptCacheKey("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s", "ja", "native");
  const k2 = buildTranscriptCacheKey("https://youtu.be/dQw4w9WgXcQ?si=abc", "JA", "native");
  const k3 = buildTranscriptCacheKey("https://youtube.com/shorts/dQw4w9WgXcQ", "ja", "native");
  assert.equal(k1, "transcript:v1:yt:dQw4w9WgXcQ:ja:native");
  assert.equal(k2, k1);
  assert.equal(k3, k1);
});

test("matchesRequestedLang handles base language tags and rejects mismatched languages", () => {
  assert.equal(matchesRequestedLang("ja", "ja"), true);
  assert.equal(matchesRequestedLang("ja-JP", "ja"), true);
  assert.equal(matchesRequestedLang("en", "ja"), false);
});

test("normalizeChunks skips blank cues and guards non-finite timestamps", () => {
  const cues = normalizeChunks([
    { text: "   ", offset: 0, duration: 1000 },
    { text: "こんにちは\n世界", offset: Number.NaN, duration: -5 },
    { text: "次の文", offset: 3200.4, duration: 1400.6 },
  ]);
  assert.deepEqual(cues, [
    { startMs: 0, endMs: 2500, text: "こんにちは 世界" },
    { startMs: 3200, endMs: 4601, text: "次の文" },
  ]);
});

test("resolveCachedTranscript serves KV cache HIT on second request with zero SDK calls", async () => {
  const kv = createMemoryKv();
  let sdkCalls = 0;
  const fakeClient: TranscriptSdkClient = {
    async fetchTranscript() {
      sdkCalls += 1;
      return {
        lang: "ja",
        availableLangs: ["ja", "en"],
        content: [{ text: "おはようございます", offset: 1200, duration: 1800, lang: "ja" }],
      };
    },
    async getJobStatus() {
      throw new Error("Unexpected getJobStatus call");
    },
  };

  const first = await resolveCachedTranscript({
    url: "https://youtu.be/SmxSCZzV7j0",
    lang: "ja",
    mode: "native",
    cache: kv,
    cacheTtlSec: 3600,
    getClient: () => fakeClient,
  });
  assert.equal(first.cache, "MISS");
  assert.equal(first.cues.length, 1);
  assert.equal(sdkCalls, 1);

  const second = await resolveCachedTranscript({
    url: "https://www.youtube.com/watch?v=SmxSCZzV7j0",
    lang: "ja",
    mode: "native",
    cache: kv,
    cacheTtlSec: 3600,
    getClient: () => fakeClient,
  });
  assert.equal(second.cache, "HIT");
  assert.deepEqual(second.cues, first.cues);
  assert.equal(sdkCalls, 1);
});

test("resolveCachedTranscript polls async jobId and rejects empty completed job", async () => {
  let polls = 0;
  const pollingClient: TranscriptSdkClient = {
    async fetchTranscript() {
      return { jobId: "job-async-1" };
    },
    async getJobStatus() {
      polls += 1;
      if (polls === 1) return { status: "active" };
      return {
        status: "completed",
        result: {
          lang: "ja",
          availableLangs: ["ja"],
          content: [{ text: "テスト", offset: 0, duration: 1000, lang: "ja" }],
        },
      };
    },
  };

  const res = await resolveCachedTranscript({
    url: "https://www.youtube.com/watch?v=SmxSCZzV7j0",
    lang: "ja",
    mode: "auto",
    pollIntervalMs: 1,
    getClient: () => pollingClient,
  });
  assert.equal(polls, 2);
  assert.equal(res.cues[0]?.text, "テスト");

  const emptyCompletedClient: TranscriptSdkClient = {
    async fetchTranscript() {
      return { jobId: "job-empty" };
    },
    async getJobStatus() {
      return { status: "completed" };
    },
  };
  await assert.rejects(
    () =>
      resolveCachedTranscript({
        url: "https://www.youtube.com/watch?v=SmxSCZzV7j0",
        lang: "ja",
        pollIntervalMs: 1,
        getClient: () => emptyCompletedClient,
      }),
    (err: unknown) => err instanceof TranscriptServiceError && err.code === "empty_job_result",
  );
});

test("resolveCachedTranscript enforces language check in native mode and maps SupadataError", async () => {
  const mismatchClient: TranscriptSdkClient = {
    async fetchTranscript() {
      return {
        lang: "en",
        availableLangs: ["en"],
        content: [{ text: "English fallback", offset: 0, duration: 1000, lang: "en" }],
      };
    },
    async getJobStatus() {
      throw new Error("Unused");
    },
  };

  await assert.rejects(
    () =>
      resolveCachedTranscript({
        url: "https://www.youtube.com/watch?v=SmxSCZzV7j0",
        lang: "ja",
        mode: "native",
        getClient: () => mismatchClient,
      }),
    (err: unknown) =>
      err instanceof TranscriptServiceError && err.status === 422 && err.code === "language_mismatch",
  );

  const errorClient: TranscriptSdkClient = {
    async fetchTranscript() {
      throw new SupadataError({
        error: "transcript-unavailable",
        message: "No transcript available",
        details: "Subtitles disabled",
      });
    },
    async getJobStatus() {
      throw new Error("Unused");
    },
  };

  await assert.rejects(
    () =>
      resolveCachedTranscript({
        url: "https://www.youtube.com/watch?v=SmxSCZzV7j0",
        lang: "ja",
        mode: "native",
        getClient: () => errorClient,
      }),
    (err: unknown) =>
      err instanceof TranscriptServiceError &&
      err.status === 404 &&
      err.code === "transcript-unavailable",
  );
});

test("Hono worker route validates query params and exposes health check", async () => {
  const app = createWorkerApp();

  const healthRes = await app.request("/health", {}, { SUPADATA_API_KEY: "demo" });
  assert.equal(healthRes.status, 200);
  const healthJson = (await healthRes.json()) as { configured: boolean; cacheEnabled: boolean };
  assert.equal(healthJson.configured, true);
  assert.equal(healthJson.cacheEnabled, false);

  const missingUrlRes = await app.request("/api/transcript", {}, {});
  assert.equal(missingUrlRes.status, 400);

  const badModeRes = await app.request(
    "/api/transcript?url=https://youtu.be/dQw4w9WgXcQ&mode=invalid",
    {},
    {},
  );
  assert.equal(badModeRes.status, 400);
});
