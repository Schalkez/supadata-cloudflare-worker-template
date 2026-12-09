# Supadata Cloudflare Worker Template

A minimal, production-ready **Cloudflare Workers + Hono + `@supadata/js`** template for edge-cached YouTube transcript extraction with canonical cache keys, async `jobId` polling, language verification, and clean HTTP error mapping.

> Powered by [Supadata](https://supadata.ai/r/P163KRWS) · [Read the Edge Caching Tutorial](https://schalkez.github.io/supadata-cloudflare-worker-template/)
>
> [![Powered by Supadata](https://supadata.ai/badge/powered-by-supadata-light-small.svg)](https://supadata.ai/r/P163KRWS)

## Why This Architecture

- **Cloudflare KV Edge Cache First**: Normalizes `youtube.com/watch?v=...`, `youtu.be/...`, and `/shorts/...` URLs into one canonical KV key (`transcript:v1:yt:<id>:<lang>:<mode>`) so repeat requests return `X-Cache: HIT` in milliseconds with zero API credits consumed.
- **Official `@supadata/js` SDK**: Handles both synchronous responses and async `jobId` polling cleanly.
- **Strict Language Guard**: In `native` mode, verifies that the returned caption track matches your requested base language (`ja-JP` matches `ja`, while mismatched fallback tracks return HTTP `422`).
- **Typed Error Mapping & Timeouts**: Converts `SupadataError` codes (`not-found`, `transcript-unavailable`, `invalid-request`, `limit-exceeded`) and upstream timeouts into predictable HTTP status codes.

## Quick Start

1. **Install dependencies**

```bash
npm install
```

2. **Configure secrets locally or on Cloudflare**

Get a free API key from [Supadata](https://supadata.ai/r/P163KRWS) and configure `SUPADATA_API_KEY`:

```bash
# Local development with Wrangler:
cp .env.example .dev.vars

# Production Cloudflare Worker:
npx wrangler secret put SUPADATA_API_KEY
```

3. **Run typecheck & unit tests**

```bash
npm run check
```

4. **Endpoints**

- `GET /health` — Reports configuration & KV cache status.
- `GET /api/transcript?url=<youtube-url>&lang=ja&mode=native` — Extracts normalized `{ startMs, endMs, text }[]` cues and sets `X-Cache: HIT | MISS`.

## License

MIT
