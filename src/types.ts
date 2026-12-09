export type TranscriptMode = "native" | "auto" | "generate";

export interface KvCacheStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface WorkerEnv {
  SUPADATA_API_KEY?: string;
  TRANSCRIPT_CACHE?: KvCacheStore;
  TRANSCRIPT_CACHE_TTL_SEC?: string;
}

export interface NormalizedCue {
  startMs: number;
  endMs: number;
  text: string;
}

export interface CachedTranscriptRecord {
  version: 1;
  cacheKey: string;
  url: string;
  lang: string;
  mode: TranscriptMode;
  availableLangs: string[];
  cues: NormalizedCue[];
  cachedAt: string;
}

export interface TranscriptResponsePayload {
  ok: true;
  cache: "HIT" | "MISS";
  lang: string;
  availableLangs: string[];
  cues: NormalizedCue[];
}
