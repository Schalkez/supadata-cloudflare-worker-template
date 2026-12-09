import type { NormalizedCue, TranscriptMode } from "./types.js";

const YOUTUBE_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const DEFAULT_CUE_DURATION_MS = 2500;

export function extractYoutubeVideoId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
    if (host === "youtu.be") {
      const id = parsed.pathname.split("/").filter(Boolean)[0] ?? "";
      return YOUTUBE_ID_RE.test(id) ? id : null;
    }
    if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
      if (parsed.pathname === "/watch") {
        const id = parsed.searchParams.get("v") ?? "";
        return YOUTUBE_ID_RE.test(id) ? id : null;
      }
      const segments = parsed.pathname.split("/").filter(Boolean);
      if (segments.length >= 2 && ["shorts", "embed", "live"].includes(segments[0] ?? "")) {
        const id = segments[1] ?? "";
        return YOUTUBE_ID_RE.test(id) ? id : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function normalizeVideoUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid video URL. Expected an http(s) URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Unsupported URL protocol. Only http and https are allowed.");
  }
  const ytId = extractYoutubeVideoId(trimmed);
  return ytId ? `https://www.youtube.com/watch?v=${ytId}` : parsed.toString();
}

export function buildTranscriptCacheKey(
  rawUrl: string,
  lang: string,
  mode: TranscriptMode,
): string {
  const ytId = extractYoutubeVideoId(rawUrl);
  const target = ytId ? `yt:${ytId}` : `url:${encodeURIComponent(normalizeVideoUrl(rawUrl))}`;
  const normalizedLang = (lang.trim().toLowerCase() || "auto").slice(0, 16);
  return `transcript:v1:${target}:${normalizedLang}:${mode}`;
}

export function matchesRequestedLang(returnedLang: string | undefined, requestedLang?: string): boolean {
  const req = requestedLang?.trim().toLowerCase();
  const ret = returnedLang?.trim().toLowerCase();
  if (!req || !ret) return true;
  if (req === ret) return true;
  const reqBase = req.split("-")[0] ?? req;
  const retBase = ret.split("-")[0] ?? ret;
  return reqBase === retBase;
}

export function normalizeChunks(
  chunks: ReadonlyArray<{ text: string; offset: number; duration: number }>,
): NormalizedCue[] {
  const cues: NormalizedCue[] = [];
  for (const chunk of chunks) {
    const text = chunk.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const startMs = Number.isFinite(chunk.offset) ? Math.max(0, Math.round(chunk.offset)) : 0;
    const durMs =
      Number.isFinite(chunk.duration) && chunk.duration > 0
        ? Math.round(chunk.duration)
        : DEFAULT_CUE_DURATION_MS;
    cues.push({ startMs, endMs: startMs + durMs, text });
  }
  return cues;
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("timeoutMs must be a positive number");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
