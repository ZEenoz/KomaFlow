# Unified Remote GPU Server (Hybrid Mod-Friendly Pipeline) — Design Spec

**Date:** 2026-12-15  
**Status:** Approved (2026-12-15 — revised to KomaFlow-only Client + Progressive Protocol + Hybrid Per-Stage Fallback)  
**Scope:** **KomaFlow Extension** (`d:\KomaFlow`) + 1-page self-hoster protocol reference (`docs/architecture/remote-gpu-protocol.md`). The Kaggle server implementation is owned by the user; Plan A remains archived as an optional reference.

---

## 1. Intent & Why

Power users who self-host GPU inference (specifically on Kaggle `2x Tesla T4` running `gemma-4-26B-A4B-it-ultra-uncensored-heretic-Q4_K_M`, or future Colab / home-PC GPUs) want two things that KomaFlow's current local-only vision pipeline cannot deliver together:

1. **Mod-friendly pipeline control ("Mod Pipeline"):** Register a personal GPU server once (URL + API key), discover whatever OCR, Bubble/Layout, Inpaint, and Translate models the server exposes, mix and match Local vs. Remote engines per stage, swap models server-side without rebuilding the extension, and bind any combination to a one-click `PipelinePreset`.
2. **Fast, high-quality translation on slow mobile devices:** Offload heavy CV + neural inpainting + 26B MoE LLM work to the remote GPU while keeping lightweight geometry, Cotrans line merging, SFX filtering, and Thai/multilingual canvas typesetting on the client — without punishing mobile connections with repeated full-page image uploads or full-page PNG downloads.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **One-stop server registration:** Add/edit/refresh/delete a `RemoteServerConfig` (Name, Base URL, API Key) once; discover all available stages via `GET /api/v1/capabilities`.
- **True per-stage Local/Remote mix-and-match:** Any of `OCR`, `Bubble/Layout`, `Inpaint`, and `Translate` can independently select a local engine or any `remote:<serverId>:<modelId>` offered by any configured server.
- **Zero-change compatibility with `PipelinePreset`:** Existing 6-field presets (`activeEngineId`, `activeOcrId`, `activeInpaintId`, `bubbleMode`, `activeColorId`, `renderFontPresetId`) store remote engine references directly and switch entire local/remote/hybrid profiles in one click.
- **Mobile-first bandwidth efficiency:**
  - When 2+ vision stages target the **same** remote server, the page image is compressed (`image/webp`, quality `0.92`) and uploaded **once** per page via an ephemeral server-side `image_id` cache.
  - Remote Inpaint returns **only cleaned patch crops** (`{ x, y, w, h, mime, dataBase64 }[]`), never a full-page PNG.
  - When OCR is Local and Inpaint is Remote, the client extracts 64px-bucket crops around text polygons and uploads **only those patches** (~100–300 KB instead of 2–5 MB).
- **Hybrid Per-Stage Fallback (opt-in per server, user decision):** Each `RemoteServerConfig` has a `fallbackToLocal` checkbox (default `false` = fail-loud) plus an optional collapsible per-stage fallback override (`localFallbacks`). When enabled and a remote stage fails (timeout/5xx/network), KomaFlow emits a visible non-blocking warning (`"Remote Layout failed (502) → used Local Heuristic"`) and falls back **only that stage** to a zero-download safe local engine (built-in CPU or already-cached local model — never triggers an unexpected multi-MB download on mobile).
- **Progressive Self-Hoster Protocol:** `supportsPageCache` (`imageId` caching) and `protoMask` (256×256 bit-packed YOLO mask) are **optional** capabilities. Minimal stateless self-hosted FastAPI scripts work out of the box without implementing page caching or bit-packed masks, and automatically gain single-upload coalescing and full tail-severing parity when those fields are present.
- **Zero algorithm duplication:** KomaFlow keeps sole ownership of its 1,400-line pure-TS `OcrManager` cleaning, SFX classification, balloon-ownership partitioning, Cotrans line merging, glossary/prompt formatting, target-script validation, and canvas typesetting. The remote server performs only heavy ML inference.
- **Safe VRAM coexistence on Kaggle `2x T4` (30 GB total):** Run Gemma 4 26B-A4B (`Q4_K_M`, `q8_0` KV) alongside ONNX CUDA Vision models (OCR + YOLO11n Bubble + LaMa Manga) with >= 8 GB safety margin and bounded VRAM allocators.
- **Studio & backward compatibility:** Keep `/v1/*` OpenAI-compatible translation 100% compatible with existing `CustomApiEngine` users; support Kites Studio granular tools (`STUDIO_OCR`, `STUDIO_INPAINT`).

### Non-Goals
- **Server-side typesetting/baking:** Final text rendering stays client-side so Thai font metrics, line pitch, and Kites Studio text/box editing remain intact.
- **Third-party CV protocol adapters in v1:** Direct adapters for non-KomaFlow server schemas (e.g., native IOPaint or ComfyUI APIs) are out of scope; servers implement the lightweight KomaFlow Remote GPU Gateway v1 contract.
- **Colorization offloading in v1:** The capabilities schema reserves an optional `color` array for future expansion, but colorization remains local in v1.
- **Implementing/maintaining the user's Kaggle Notebook server code:** KomaFlow defines and documents the clean v1 HTTP protocol (`docs/architecture/remote-gpu-protocol.md`); users run and mod their own Kaggle/Colab/PC backend.
- **24/7 production SLA / multi-tenant auth:** Designed for personal/self-hosted GPUs (Kaggle 9–12h sessions, Colab, local LAN/tunneled GPUs).

### Anti-Goals (Failure Conditions)
- Uploading the full source image 2–3 separate times per page when OCR, Bubble, and Inpaint point to the same server that advertises `supportsPageCache: true`.
- Returning uncompressed full-page PNGs from remote inpainting.
- Re-implementing KomaFlow's Cotrans merging, tail-severing, or SFX heuristics in Python (causes silent behavioral drift between local and remote modes).
- Triggering a surprise ONNX weight download (e.g., 197 MB LaMa or 30–160 MB OCR) on a slow mobile device during a remote-to-local fallback.
- Swallowing remote errors silently without either aborting the page (when `fallbackToLocal` is off) or showing a clear stage-fallback warning notice (when `fallbackToLocal` is on).

---

## 3. Hardware & Platform Constraints

### 3.1 Kaggle `2x Tesla T4` VRAM Budget
Hardware: `2x NVIDIA Tesla T4` (15,360 MiB / ~15.0 GB usable per GPU = ~30 GB total), Turing architecture (`sm_75`: native FP16/FP32, **no native BF16**), 4 vCPU, ~30 GB system RAM.

Measured Gemma 4 26B-A4B-heretic `Q4_K_M` (`16.8 GB` GGUF, `q8_0` KV cache, `-sm layer`, flash-attn on, thinking off, `-np 2`):
- `ctx 16,384`: **16.76 GB** peak VRAM
- `ctx 32,768`: **17.14 GB** peak VRAM

Asymmetric GPU allocation strategy:
- **`llama-server` flags:** `--split-mode layer --tensor-split 0.35,0.65` (configurable via `CFG["tensor_split"]`).
  - **GPU 1 (`cuda:1`):** ~11.0–11.5 GB Gemma layers + KV cache (~3.5 GB free).
  - **GPU 0 (`cuda:0`):** ~5.8–6.2 GB Gemma layers + KV cache (~8.8–9.2 GB free).
- **FastAPI Vision Gateway pinned to `CUDA_VISIBLE_DEVICES=0`:**
  - `onnxruntime-gpu` CUDAExecutionProvider configured with `gpu_mem_limit = 5 * 1024**3` (5 GB hard cap) and `arena_extend_strategy = "kSameAsRequested"`.
  - Vision models loaded on GPU 0:
    - OCR (`PP-OCRv6_manga`, `PP-OCRv6_small`, or `PP-OCRv5_server` ONNX): ~0.5–1.2 GB
    - Bubble (`manga109_segmentation_bubble_1024.onnx`, YOLO11n): ~0.2–0.6 GB
    - Inpaint (`lama-manga-dynamic.onnx`, 64px patch buckets): ~1.0–2.0 GB peak
  - Combined Vision peak: **~2.0–4.0 GB** -> GPU 0 total **~8–10 GB / 15 GB**, GPU 1 total **~11 GB / 15 GB**.
- **Startup ordering invariant:** `llama-server` MUST finish loading weights + KV cache and pass `GET /v1/models` health check **before** FastAPI initializes ONNX CUDA sessions, preventing allocation races during boot.
- **Vision inference serialization:** FastAPI wraps GPU 0 ONNX calls behind a single `asyncio.Lock` (or per-model lock with bounded concurrency = 1 on GPU 0) so bursty mobile page queues never cause simultaneous activation spikes.

### 3.2 Extension & Architecture Constraints (`AGENTS.md`)
- **MV3 host permissions:** `manifest.json` already grants `host_permissions: ["<all_urls>"]`; offscreen and background contexts can `fetch()` arbitrary user-configured HTTPS/localhost endpoints without dynamic permission prompts.
- **Offscreen storage boundary:** Offscreen cannot read `chrome.storage.local`; it fetches normalized `PopupState` (including `remoteServers`) via explicit addressed RPC `{ type: 'GET_POPUP_STATE', target: 'background', source: 'offscreen', request: true }`.
- **Storage keys & normalization:** `remoteServers` lives inside `PopupState` under `STORAGE_KEYS.POPUP_STATE` and is validated once at the background boundary in `normalizePopupState`.
- **OOP & decoupling (`AGENTS.md §3.1`):**
  - Remote engines implement existing `IOcrEngine`, `IBubbleEngine`, `IInpaintEngine` interfaces (no `instanceof` checks in managers; no inheritance across ML engines; compose shared pure-TS helpers).
  - Engines receive decoupled config primitives (`RemoteEndpointConfig`, `RemotePageSession`), never `PopupState`.
  - Locked `InpaintManager` polygon invariant (`InpaintManager.ts` lines 13–38): engines receive ONLY text polygons (`Point2D[][]`), never DBNet probability maps, and expand masks with `>= 4px` round stroke (`UNCLIP_RATIO = 1.8`).
- **Job heartbeat:** Background abandons offscreen jobs after 60s of silence (`JOB_STALL_TIMEOUT_MS`); existing 20s `JOB_PROGRESS` heartbeat in `src/offscreen/index.ts` remains active across remote HTTP calls.
- **Clean-room IP rule (`AGENTS.md §11`):** No commercial extension names, sites, or URLs in code, comments, or docs.

---

## 4. Approaches Considered

### Approach 1: Unified Custom GPU Server + Per-Stage Dropdowns + Smart Coalescing *(Selected)*
Register 1 server (URL + API key) -> discover all capabilities via `/api/v1/capabilities` -> expose `remote:<serverId>:<modelId>` inside each stage dropdown -> mix Local/Remote freely and save into `PipelinePreset` -> coalesce multi-stage calls to the same server via an ephemeral server-side `image_id` cache and patch-only inpaint crops.
- **Why selected:** Satisfies both "Mod Pipeline" flexibility and slow-mobile bandwidth/RAM constraints, requires entering URL/key only once, supports multiple servers if needed, preserves all KomaFlow client-side logic, and fits existing `PipelinePreset` and OOP engine interfaces cleanly.

### Approach 2: Per-Stage Separate Custom URLs *(Rejected)*
Add separate `+ Add Custom URL` forms inside each of OCR, Bubble, Inpaint, and Translate dropdowns with independent HTTP calls.
- **Why rejected:** Painful UX on mobile (updating a tunnel URL requires editing 4 places) and forces uploading the full manga page 2–3 times per page when all stages live on the same Kaggle instance.

### Approach 3: Single All-in-One Remote Pipeline Toggle *(Rejected)*
One toggle bypassing `OcrManager`/`BubbleManager`/`InpaintManager` to post the whole page to a monolithic endpoint.
- **Why rejected:** Violates the core user requirement to mix Local and Remote stages freely and build custom modded presets.

---

## 5. Detailed Design

### 5.1 Shared Data Model & Remote Engine Reference (`d:\KomaFlow\src\shared\remoteServer.ts`)

Single Source of Truth module for remote server configuration, capability types, URL validation, and engine ID encoding:

```ts
export const REMOTE_ENGINE_PREFIX = 'remote:';
export const MAX_REMOTE_SERVERS = 10;
export const REMOTE_PROTOCOL_VERSION = 1;

export type RemoteStageKind = 'ocr' | 'bubble' | 'inpaint' | 'translate';

export interface RemoteModelDescriptor {
  /** Model ID unique within its stage on this server (e.g. 'ppocr-v6-manga', 'lama-manga', 'yolo11n'). */
  id: string;
  /** Human-readable display label shown in dropdowns. */
  name: string;
  /** Optional short badge (e.g. 'CUDA', 'Manga CJK', 'Server Grade'). */
  tag?: string;
}

export interface RemoteTranslateModelDescriptor extends RemoteModelDescriptor {
  /** Advertised structured output capability so custom tunnel hosts auto-use json-schema. */
  outputMode?: StructuredOutputModeId;
  /** Optional advertised context window size. */
  contextSize?: number;
}

export interface RemoteServerCapabilities {
  protocolVersion: number;
  serverName: string;
  gpuSummary?: string;
  /** Optional: true when the server supports `/api/v1/pages` & `cacheImage: true` single-upload coalescing. */
  supportsPageCache?: boolean;
  /** Maximum accepted total pixel count in megapixels (e.g. 25 MP allows 800x20000 webtoon strips). */
  maxImageMegapixels?: number;
  /** Maximum accepted single image edge in pixels (e.g. 32768). */
  maxImageEdgePx?: number;
  pageCacheTtlSec?: number;
  ocr: RemoteModelDescriptor[];
  bubble: RemoteModelDescriptor[];
  inpaint: RemoteModelDescriptor[];
  translate: RemoteTranslateModelDescriptor[];
}

export interface RemoteLocalFallbackOverrides {
  /** Preferred cached local OCR tier ID, or `'auto-cached'` (default: pick first already-cached local OCR). */
  ocr?: string;
  /** Local bubble mode on remote failure (default: `'heuristic'`). */
  bubble?: 'heuristic' | 'off';
  /** Built-in or cached local inpaint tier on remote failure (default: `'telea'`). */
  inpaint?: string;
  /** Local/cloud translate fallback when `fallbackChain` is empty (default: `'gg-translate'`). */
  translate?: string;
}

export interface RemoteServerConfig {
  /** Stable unique ID: `rsrv_<uuid>`. */
  id: string;
  /** User-facing server nickname (e.g. 'Kaggle 2x T4'). */
  name: string;
  /** Normalized origin/base URL without trailing slash (e.g. 'https://api.zexnoz.dev'). */
  baseUrl: string;
  /** Bearer token sent in `Authorization: Bearer <apiKey>`. */
  apiKey: string;
  /** When true, a failing remote stage notifies the user and falls back to a safe local engine. */
  fallbackToLocal: boolean;
  /** Optional power-user per-stage local fallback overrides (shown under collapsible Advanced drawer). */
  localFallbacks?: RemoteLocalFallbackOverrides;
  /** Last discovered capabilities snapshot (persisted for instant offline popup render). */
  capabilities: RemoteServerCapabilities;
  /** Unix ms timestamp of last successful capabilities refresh. */
  capabilitiesFetchedAt: number;
}
```

**Canonical Remote Engine ID Format:**
- `remote:<serverId>:<modelId>` (e.g. `remote:rsrv_abc123:ppocr-v6-manga`).
- Because `serverId` (`rsrv_<uuid>`) never contains `:`, `parseRemoteEngineId(id)` splits on the first two colons so `modelId` may safely contain colons (e.g. Ollama-style `gemma4:26b`).
- Helpers exported from `src/shared/remoteServer.ts`:
  - `formatRemoteEngineId(serverId, modelId): string`
  - `parseRemoteEngineId(id): { serverId: string; modelId: string } | null`
  - `isRemoteEngineId(id): boolean`
  - `resolveRemoteModel(servers, stage, engineId): { server: RemoteServerConfig; model: RemoteModelDescriptor } | null`
  - `validateRemoteServerBaseUrl(raw): { normalized?: string; error?: string }` (allows `https://` for any host, plus `http://` for `localhost`, `127.0.0.1`, `[::1]`, and RFC1918 LAN IPs `10.x`, `172.16-31.x`, `192.168.x` for home-PC self-hosters; rejects `file:`, `javascript:`, credentials-in-URL).

**`PopupState` & `PipelinePreset` Integration:**
- Add `remoteServers: RemoteServerConfig[]` to `PopupState` (`DEFAULT_POPUP_STATE.remoteServers = []`).
- `BubbleDetectionMode` widens from `'off' | 'heuristic' | 'neural'` to `'off' | 'heuristic' | 'neural' | \`remote:${string}:${string}\`` (type alias `RemoteEngineId = \`remote:${string}:${string}\``).
- `PipelinePreset` fields (`activeEngineId`, `activeOcrId`, `activeInpaintId`, `bubbleMode`, `activeColorId`, `renderFontPresetId`) require **no structural change**.
- **`normalizePopupState` rules:**
  1. Sanitize `remoteServers` first (valid IDs, normalized URLs, trimmed names, valid capability arrays, cap at `MAX_REMOTE_SERVERS`, deduplicate IDs).
  2. When validating `activeOcrId`, `activeInpaintId`, `bubbleMode`, `activeEngineId`, `fallbackChain`, and every preset in `presets[]`: accept built-in catalog IDs **or** any `remote:<serverId>:<modelId>` that resolves via `resolveRemoteModel(remoteServers, stage, id)`. Any orphaned remote reference (e.g., after deleting a server or removing a model on refresh) falls back to that stage's canonical default.

---

### 5.2 Remote GPU Gateway HTTP Protocol (`v1`)

All endpoints live behind the FastAPI Gateway (`127.0.0.1:8080` -> Cloudflare Named/Quick Tunnel). Binding the gateway to `8080` (and moving internal `llama-server` to `8081`) ensures existing Cloudflare Zero Trust Named Tunnel ingress rules (`http://127.0.0.1:8080`) work with zero dashboard changes.

**Common Headers & Auth:**
- Every `/api/v1/*` and `/v1/*` endpoint requires `Authorization: Bearer <api_key>` verified via `hmac.compare_digest` (when `api_key` is non-empty).
- CORS: allow extension origins (`chrome-extension://*`, `moz-extension://*`) and `OPTIONS` preflight with `Authorization`, `Content-Type`, `X-KomaFlow-Protocol`.
- Error shape (consistent JSON for all 4xx/5xx):
  ```json
  { "error": { "code": "IMAGE_EXPIRED" | "MODEL_NOT_FOUND" | "CUDA_OOM" | "UNAUTHORIZED" | "INVALID_IMAGE" | "IMAGE_TOO_LARGE" | "UPSTREAM_UNAVAILABLE", "message": "..." } }
  ```

#### 1. `GET /api/v1/capabilities`
Returns `RemoteServerCapabilities` JSON:
```json
{
  "protocolVersion": 1,
  "serverName": "Kaggle 2x T4 Gateway",
  "gpuSummary": "2x Tesla T4 (30 GB)",
  "maxImageMegapixels": 25,
  "maxImageEdgePx": 32768,
  "pageCacheTtlSec": 120,
  "ocr": [
    { "id": "v6-manga", "name": "PaddleOCR v6 Manga (JA/ZH)", "tag": "CUDA" },
    { "id": "v6-small", "name": "PaddleOCR v6 Small", "tag": "CUDA" },
    { "id": "v5-server", "name": "PaddleOCR v5 Server", "tag": "CUDA Server" }
  ],
  "bubble": [
    { "id": "yolo11n", "name": "YOLO11n Bubble Seg", "tag": "CUDA" }
  ],
  "inpaint": [
    { "id": "lama-manga", "name": "LaMa Manga Dynamic", "tag": "CUDA" }
  ],
  "translate": [
    { "id": "gemma-4-26B-A4B-heretic", "name": "Gemma 4 26B-A4B Heretic", "tag": "2x T4", "outputMode": "json-schema", "contextSize": 32768 }
  ]
}
```

#### 2. `GET /api/v1/health`
Returns `{ "status": "ok" | "degraded", "llamaHealthy": true, "visionReady": true, "cachedPages": 2, "gpus": [{ "index": 0, "usedMb": 9200, "totalMb": 15360 }, ...] }`.

#### 3. `POST /api/v1/pages` & `DELETE /api/v1/pages/{imageId}`
- `POST /api/v1/pages`: raw binary body (`Content-Type: image/webp`, `image/jpeg`, or `image/png`) -> decodes to RGB `np.ndarray`, stores in thread-safe LRU cache (`max_pages=16`, `ttl_sec=120`), returns `{ "imageId": "pg_<hex>", "width": 1200, "height": 1800, "expiresInSec": 120 }`.
- `DELETE /api/v1/pages/{imageId}`: evicts immediately, returns `204 No Content`.

#### 4. `POST /api/v1/ocr`
Supports **two request forms** to eliminate extra round-trips on mobile:
- **Cached mode (`application/json`):** `{ "imageId": "pg_...", "model": "v6-manga", "sourceLang": "ja" }`
- **Upload + OCR in 1 round-trip (`multipart/form-data`):**
  - part `image`: binary `image/webp` / `image/jpeg` / `image/png`
  - part `meta`: JSON `{ "model": "v6-manga", "sourceLang": "ja", "cacheImage": true }`
- **Response (`200 OK`):**
  ```json
  {
    "imageId": "pg_a1b2c3",
    "width": 1200,
    "height": 1800,
    "timingMs": 145,
    "lines": [
      {
        "text": "待ってくれ！",
        "score": 0.96,
        "detectionScore": 0.91,
        "polygon": [{"x": 102, "y": 54}, {"x": 148, "y": 54}, {"x": 148, "y": 290}, {"x": 102, "y": 290}]
      }
    ]
  }
  ```
- **Invariant:** Server returns **unmerged raw detected lines** with 4-point oriented polygons in native source image pixel coordinates (exact same contract as `PaddleOcrEngine.recognize`). KomaFlow's `OcrManager` runs all filtering, SFX classification, balloon ownership, and Cotrans merging locally.
- **Tall webtoon strips:** Server handles tall-strip tiling (`height / width > 2.5`, overlapping windows with deduplication) matching KomaFlow's `tallStripTiling.ts` so long vertical webtoons work cleanly on remote OCR too.

#### 5. `POST /api/v1/bubble`
- **Cached mode (`application/json`):** `{ "imageId": "pg_...", "model": "yolo11n" }`
- **Upload mode (`multipart/form-data`):** `image` binary + `meta` JSON `{ "model": "yolo11n", "cacheImage": true }`
- **Response (`200 OK`):**
  ```json
  {
    "imageId": "pg_a1b2c3",
    "timingMs": 42,
    "maskGridSize": 256,
    "bubbles": [
      {
        "x": 80, "y": 30, "w": 190, "h": 310,
        "score": 0.94,
        "protoMask": {
          "gx": 18, "gy": 6, "gw": 42, "gh": 68,
          "bitsBase64": "..."
        }
      }
    ]
  }
  ```
- **Optional `protoMask` (Progressive Protocol):** `protoMask` is optional on each bubble item. When provided, `RemoteBubbleEngine` unpacks the tight cropped region (`gx, gy, gw, gh`, 1 bit/pixel, ~1–2 KB/page) and runs KomaFlow's exact TypeScript `severTailOnBinaryMask` + `computeMaskCurvature` + `extractMaskContour` with 100% local YOLO parity. When omitted (e.g. a lightweight custom box-only YOLO server), `RemoteBubbleEngine` cleanly uses the bubble bounding box `{ x, y, w, h }` directly as the proposal/carrier without failing.
- **Tall webtoon strips:** For tall strips (`height / width > 2.5`), server runs tiled YOLO11n inference matching KomaFlow's strip slicing and merges detections before returning native-coordinate boxes and per-bubble cropped prototype masks (with per-bubble tile coordinate mapping if sliced).

#### 6. `POST /api/v1/inpaint` (Cached Page) & `POST /api/v1/inpaint/patches` (Patch-Only Mixed Mode) & `POST /api/v1/inpaint/mask` (Studio Brush)
- **`POST /api/v1/inpaint` (`application/json`, when `imageId` is cached on this server):**
  - Request:
    ```json
    {
      "imageId": "pg_a1b2c3",
      "model": "lama-manga",
      "polygons": [[{"x": 102, "y": 54}, {"x": 148, "y": 54}, {"x": 148, "y": 290}, {"x": 102, "y": 290}]],
      "responseFormat": "webp",
      "quality": 92
    }
    ```
  - Server builds binary mask from `polygons` with `>= 4px` round-stroke dilation, groups nearby polygons into 64px-bucketed patch regions (same dynamic patch strategy as `LamaMangaInpaintEngine` — never squishes the full page to 512px), runs `lama-manga-dynamic.onnx` on CUDA EP, encodes **only the cleaned patch regions** as WebP (or PNG), and returns:
    ```json
    {
      "timingMs": 310,
      "patches": [
        { "x": 64, "y": 32, "w": 256, "h": 320, "mime": "image/webp", "dataBase64": "..." }
      ]
    }
    ```
- **`POST /api/v1/inpaint/patches` (`multipart/form-data`, when OCR was Local and Inpaint is Remote):**
  - Client locally extracts the 64px-bucketed crop patches from the source image and translates polygons into patch-local coordinates.
  - Multipart parts: `meta` JSON `{ "model": "lama-manga", "responseFormat": "webp", "quality": 92, "patches": [{ "x": 64, "y": 32, "w": 256, "h": 320, "polygons": [...] }] }` + binary parts `patch_0`, `patch_1`, ... (`image/webp` q92).
  - Returns the same `{ "timingMs", "patches": [{ "x", "y", "w", "h", "mime", "dataBase64" }] }` response.
- **`POST /api/v1/inpaint/mask` (`multipart/form-data`, for Kites Studio arbitrary brush strokes):**
  - Parts: `image` (crop WebP/PNG), `mask` (grayscale PNG, white = erase), `meta` JSON `{ "model": "lama-manga", "responseFormat": "png" }`.
  - Returns `{ "timingMs", "mime": "image/png", "dataBase64": "..." }`.

#### 7. `/v1/*` (Reverse Proxy to `llama-server`)
- Transparently proxies `/v1/chat/completions`, `/v1/models`, `/props`, `/health` to internal `http://127.0.0.1:8081` (supporting both non-streaming JSON and SSE streaming).
- Existing `CustomApiEngine` configs pointing at `https://api.zexnoz.dev/v1` continue working unchanged.

---

### 5.3 KomaFlow Client Architecture (`d:\KomaFlow`)

#### 1. Upload Encoder (`src/offscreen/utils/remoteImageEncoding.ts`)
- Converts raw `ArrayBuffer` / `OffscreenCanvas` to `Blob`:
  - Uses `image/webp` (quality `0.92`) when `Math.max(width, height) <= 16383` (WebP format maximum dimension).
  - Automatically falls back to `image/jpeg` (quality `0.92`, supports up to `65,535 px` per edge) for ultra-tall webtoon strips exceeding `16,383 px` or when WebP encoding is unavailable.
- Preserves original pixel dimensions (`1:1` coordinate space — zero rescaling on upload, so returned OCR polygons, bubble masks, and inpaint patch coordinates map directly to original image pixels without rounding drift). Validates against the server's advertised `maxImageMegapixels` (default 25 MP) / `maxImageEdgePx` (default 32,768 px) before upload and fails with a clear `IMAGE_TOO_LARGE` error if exceeded.

#### 2. Transport & Ephemeral Session (`src/offscreen/services/RemoteServerClient.ts` & `RemotePageSession.ts`)
- `RemoteServerClient`:
  - Wraps `fetch()` with `Authorization: Bearer <apiKey>`, `AbortSignal.timeout(timeoutMs)` (OCR 30s, Bubble 20s, Inpaint 45s, Capabilities 10s), and structured error classification (`RemoteServerError` with `code`, `httpStatus`, `serverName`).
- `RemotePageSession` (scoped to one `runPipeline(jobId)` execution):
  - Instantiated by `PipelineOrchestrator` when at least one active stage (`ocr`, `bubble`, `inpaint`) uses a remote engine.
  - Knows which `serverId`s are used by >1 vision stage for this job -> sets `shouldCacheImage(serverId): boolean`.
  - Holds `imageIds: Map<serverId, string>` and `encodedImageBlob: Promise<Blob>` (encoded lazily at most once per page).
  - If a downstream stage receives `404 IMAGE_EXPIRED` (e.g., mobile paused >120s), `RemotePageSession` clears that `imageId`, re-uploads once via `POST /api/v1/pages`, and retries the stage transparently.
  - `dispose()` in `PipelineOrchestrator`'s `finally` block sends fire-and-forget `DELETE /api/v1/pages/{imageId}` for every cached page.

#### 3. Remote Engine Implementations (OCP & ISP Compliant)
All engines take decoupled config (`RemoteEndpointConfig = { serverId, serverName, baseUrl, apiKey, modelId }` + optional `RemotePageSession`), never `PopupState`:
- **`RemoteOcrEngine` (`src/offscreen/engines/ocr/RemoteOcrEngine.ts`):**
  - Implements `IOcrEngine`.
  - Calls `POST /api/v1/ocr` (uploading compressed page with `cacheImage: session.shouldCacheImage(serverId)` if no `imageId` yet, or sending `{ imageId }`).
  - Stores returned `imageId` into `session`.
  - Maps response `lines[]` to `OcrResult` (`texts`, `boxes`, `scores`, `detectionScores`, `polygons`) so `OcrManager` executes its exact existing cleaning, SFX classification, balloon-ownership, and Cotrans merge pipeline.
- **`RemoteBubbleEngine` (`src/offscreen/engines/bubble/RemoteBubbleEngine.ts`):**
  - Implements `IBubbleEngine`.
  - Calls `POST /api/v1/bubble` (using cached `imageId` when available, otherwise uploading once with `cacheImage`).
  - Unpacks each bubble's cropped bit-packed 256-grid `protoMask` into a `Uint8Array` and composes the shared pure-TS neural geometry builder extracted from `NeuralBubbleEngine` (`severTailOnBinaryMask`, `computeMaskCurvature`, `extractMaskContour`, proposal matching — no class inheritance per `AGENTS.md §3.1`), guaranteeing exact geometric parity with local YOLO.
  - Throws `RemoteServerError` on network/auth/server failure (never returns `null` silently).
- **`RemoteInpaintEngine` (`src/offscreen/engines/inpaint/RemoteInpaintEngine.ts`):**
  - Implements `IInpaintEngine`.
  - Composes the shared 64px-bucket patch planner extracted from `LamaMangaInpaintEngine`.
  - If `session?.getImageId(serverId)` exists -> calls `POST /api/v1/inpaint` with `{ imageId, model, polygons }`.
  - Else (mixed Local OCR -> Remote Inpaint) -> extracts local 64px-bucket crops and calls `POST /api/v1/inpaint/patches`.
  - Composites returned patch crops onto a clean canvas copy of the source image and returns the resulting `ArrayBuffer`.
  - Also exposes a `inpaintMaskPatch(imagePatchBlob, maskPatchBlob)` capability method (declared on an explicit `IMaskPatchInpaintCapability` interface — no `instanceof` downcasting) for `STUDIO_INPAINT`.
- **Remote Translation (`TranslationManager` + `CustomApiEngine`):**
  - Zero new HTTP engine class needed! When `activeEngineId` (or a `fallbackChain` entry) matches `isRemoteEngineId(id)`, `TranslationManager` resolves `{ server, model }` from `popupState.remoteServers` and constructs a `CustomApiEngine` configured with `provider: 'openai-compatible'`, `baseUrl: "${server.baseUrl}/v1"`, `apiKey: server.apiKey`, `modelName: model.id`, `outputMode: model.outputMode ?? 'json-schema'`.
  - Automatically inherits KomaFlow's glossary, custom prompt, keyed JSON schema, chunking, retry logic, fallback chain, and `assertTranslatedPageUsesTargetScript`.

#### 4. `PipelineOrchestrator`, Per-Stage Fallback & Notification Boundaries
- `resolveInstalledInpaintTier` and OCR/Bubble status checks treat any valid `remote:<serverId>:<modelId>` as **installed / ready** (never triggers local ONNX download or falls back to `simple` fill).
- `PipelineOrchestrator.runPipeline` creates one `RemotePageSession` (activating `cacheImage: true` only for servers advertising `supportsPageCache: true` and targeted by 2+ vision stages), passes it through `analyzePageText` and `InpaintManager`, and calls `session.dispose()` in `finally`.
- **Per-Stage Remote Error Handling (`fallbackToLocal` off vs. on):**
  - **When `server.fallbackToLocal === false` (default — fail-loud):** `PageBubbleOwnership` and `PipelineOrchestrator` re-throw `RemoteServerError` immediately so a failing remote OCR, Bubble, or Inpaint stage aborts the page job with a clear error (never painting translated text over uncleaned art).
  - **When `server.fallbackToLocal === true` (opt-in per-stage fallback with visible warning):**
    1. Emit a non-blocking `REMOTE_STAGE_FALLBACK` runtime event (`offscreen -> background -> content/studio`) carrying `{ jobId, stage, serverName, reason, fallbackLabel }` so the reader/Studio displays a concise warning toast (e.g., `"Remote Layout failed (502) → used Local Heuristic"`).
    2. Re-run **only the failed stage** using a **zero-download safe local engine**:
       - **Bubble/Layout:** `localFallbacks.bubble ?? 'heuristic'` (`'heuristic'` or `'off'`, <1 ms CPU, 0 MB download).
       - **Inpaint:** `localFallbacks.inpaint ?? 'telea'`; if a neural tier (e.g. `'lama-manga'`) was chosen as override, verify it is already cached via `resolveInstalledInpaintTier` — if not cached, degrade to `'telea'` rather than downloading weights.
       - **OCR:** check `localFallbacks.ocr` (if explicit and cached) or scan `OCR_TIER_CATALOG` for an already-cached local tier (preferring `'v6-tiny'`, `'v6-small'`, then any cached tier); **if zero local OCR models are cached**, do NOT trigger an unexpected download — abort with `"Remote OCR failed and no local OCR model is cached."`.
       - **Translate:** honor `fallbackChain` first; if empty and `fallbackToLocal === true`, append `localFallbacks.translate ?? 'gg-translate'`.
- **Single-upload happy path (Full Remote Preset on Mobile):**
  1. `POST /api/v1/ocr` (multipart: 1 WebP page ~400 KB + `cacheImage: true`) -> returns `imageId` + raw lines (~5 KB)
  2. Client runs `OcrManager` pre-filter (<3 ms) -> triggers `ownership`
  3. `POST /api/v1/bubble` (JSON: `{ imageId }`, ~80 bytes) -> returns bubbles + contours (~4 KB)
  4. Client runs balloon-ownership merge + SFX filter (<5 ms) -> produces exact filtered `inpaintPolygons`
  5. `POST /api/v1/inpaint` (JSON: `{ imageId, polygons }`, ~2 KB) + `POST /v1/chat/completions` (JSON: ~2 KB) **run in parallel** (GPU 0 inpaints while GPU 0/1 decodes Gemma 4? Note: see §5.4 concurrency note below — running them concurrently or sequentially is safe because `llama-server` and GPU 0 Vision are bounded, though `llama-server` uses both GPUs during forward pass so sequential or overlapped is controlled cleanly) -> returns inpainted patch crops (~200 KB) + translated Thai JSON (~1 KB)
  6. Client pastes patch crops onto canvas + runs Thai canvas typesetting (<15 ms) -> done!
  - **Total mobile network transfer per page:** ~400 KB up + ~210 KB down (vs. ~9 MB up + ~3 MB down without coalescing/patches!).

#### 5. Popup, Settings & Studio UI
- **Settings -> Remote GPU Servers section** (new modular component `RemoteServersPanel.tsx` + `AddRemoteServerForm.tsx`, <250 lines each):
  - Fields: Server Name, Base URL, API Key (never populated back into DOM input value on edit, matching `AddApiForm.tsx` security rule).
  - Save triggers background RPC `VALIDATE_REMOTE_SERVER` -> fetches `/api/v1/capabilities` + `/api/v1/health`, shows inline error if unreachable/401, persists capabilities snapshot on success.
  - Server card shows: Name, host, GPU summary badge, discovered model counts per stage, **Refresh** button (re-fetches `/api/v1/capabilities` after swapping models on Kaggle), **Create Full Preset** quick action (builds a `PipelinePreset` selecting the first discovered OCR/Bubble/Inpaint/Translate model on that server), Edit, and Delete.
- **Stage Dropdowns (`EngineSelectionPanel` & Studio selectors):**
  - Append a `"Remote GPU"` group in OCR, Bubble, Inpaint, and Translate dropdowns derived dynamically from `state.remoteServers`.
  - Never show download/delete buttons on remote entries; show server badge (e.g., `Kaggle 2x T4 · CUDA`).
- **Home Preset Selector:** Works unchanged — users save/edit/apply Hybrid or Full Remote presets via the existing `PipelinePreset` UI.

---

### 5.4 Kaggle Gateway Server Architecture (`D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic`)

Extends the existing launcher + script kernel without breaking existing text-only serving or benchmarking:

1. **Configuration additions in `DEFAULTS` (`serve_gemma4_26b_a4b.py`):**
   - `enable_vision_gateway: True` (CLI `--no-vision-gateway` preserves pure `llama-server` mode on port `8080` for benchmarks)
   - `port: 8080` (unchanged external port; FastAPI Gateway listens here when `enable_vision_gateway=True` so existing Cloudflare Named Tunnel tokens routing to `127.0.0.1:8080` work with zero dashboard changes)
   - `llama_internal_port: 8081` (internal loopback port for `llama-server` when `enable_vision_gateway=True`; when `False`, `llama-server` binds directly to `port` `8080`)
   - `tensor_split: "0.35,0.65"` (used when `enable_vision_gateway` is True; default `"0.5,0.5"` when False)
   - `vision_gpu_mem_limit_mb: 5120` (5 GB cap for ORT CUDA EP on GPU 0)
   - `vision_models`: declarative dict mapping logical IDs -> ONNX download URLs (reusing the exact Hugging Face / GitHub URLs from KomaFlow's `ocrRegistry.ts`, `bubbleRegistry.ts`, `inpaintRegistry.ts` so outputs are 100% consistent and users can swap models just by editing this dict!):
     - Default OCR: `v6-manga` + `v6-small` (optional `v5-server`)
     - Default Bubble: `yolo11n` (`manga109_segmentation_bubble_1024.onnx`)
     - Default Inpaint: `lama-manga` (`lama-manga-dynamic.onnx`)
   - `page_cache_max_items: 16`, `page_cache_ttl_sec: 120`
   - `max_image_megapixels: 25`, `max_image_edge_px: 32768`
2. **Process Lifecycle:**
   - Install/verify `fastapi`, `uvicorn`, `httpx`, `python-multipart`, `pillow`, `opencv-python-headless`, `onnxruntime-gpu` (matching Kaggle's CUDA runtime; fallback check logged clearly).
   - Download Gemma 4 GGUF + Vision ONNX weights into `/kaggle/tmp/models/`.
   - Start `llama-server` (`127.0.0.1:8081`, `--tensor-split 0.35,0.65`) and wait for `wait_for_server_ready(8081)`.
   - Start FastAPI Gateway (`127.0.0.1:8080`, `CUDA_VISIBLE_DEVICES=0`, proxying `/v1/*` -> `127.0.0.1:8081`) and wait for `GET http://127.0.0.1:8080/api/v1/health`.
   - Start `cloudflared` tunnel (`--token <cf_token>` for Named Tunnel or `--url http://127.0.0.1:8080` for Quick Tunnel — unchanged from existing script!).
   - `cleanup()` terminates all 3 processes (`llama-server`, `uvicorn`, `cloudflared`).
3. **VRAM & Concurrency Safety on `2x T4`:**
   - ORT sessions created with `CUDAExecutionProvider` options: `device_id: 0`, `gpu_mem_limit: 5 * 1024**3`, `arena_extend_strategy: "kSameAsRequested"`, `cudnn_conv_algo_search: "HEURISTIC"` (avoids EXHAUSTIVE cuDNN workspace spikes on T4!).
   - All vision ONNX executions guarded by an `asyncio.Lock` inside the gateway so at most 1 CV inference runs on GPU 0 at a time.
   - `llama-server` uses `-np 2` as before; even if Translate overlaps with Inpaint on GPU 0, `llama-server`'s memory is pre-allocated at boot and ORT's memory is hard-capped at 5 GB, keeping peak VRAM safely below 15 GB on GPU 0.
4. **Modding Experience on Kaggle:**
   - Changing `CFG["vision_models"]` (e.g., adding `v5-server` or switching `lama-manga` to `aotgan`) and restarting the kernel automatically updates `/api/v1/capabilities`. Clicking **Refresh** in KomaFlow immediately surfaces the new models in dropdowns with zero extension rebuild.

---

## 6. Verification & Testing Strategy

- **KomaFlow Unit Tests (`vitest`):**
  - `remoteServer.test.ts`: URL validation (HTTPS, localhost, LAN IPs, rejected schemes), ID parse/format with colons in model names, capability resolution.
  - `normalizePopupState.test.ts`: remote server sanitization, valid remote IDs across all 4 stages + `fallbackChain` + `presets[]`, graceful fallback when a server is deleted or a model disappears on refresh.
  - `RemotePageSession.test.ts`: single-upload coalescing across OCR -> Bubble -> Inpaint, `404 IMAGE_EXPIRED` single re-upload retry, `dispose()` cleanup, WebP -> JPEG fallback above 16,383 px edge.
  - `RemoteOcrEngine.test.ts`, `RemoteBubbleEngine.test.ts`, `RemoteInpaintEngine.test.ts`: cached-page path, bit-packed 256-grid `protoMask` unpack parity with local YOLO geometry, mixed local-OCR -> remote-patch inpaint path, patch compositing accuracy, strict `RemoteServerError` propagation.
  - `PipelineOrchestrator.test.ts` & `PageBubbleOwnership.test.ts`: end-to-end mocked hybrid runs (Full Remote, Local OCR + Remote Inpaint + Remote Translate, Remote OCR + Local Telea + Local Google Translate) and verification that `RemoteServerError` in Bubble or Inpaint aborts the job loudly instead of degrading.
- **Kaggle Gateway Tests (`pytest`):**
  - FastAPI `TestClient` tests covering Bearer auth, `/api/v1/capabilities`, `/api/v1/pages` LRU + TTL eviction, `/api/v1/ocr` (`cacheImage: true` + `imageId` reuse), `/api/v1/bubble` bit-packed `protoMask`s, `/api/v1/inpaint` patch-crop coordinates, `/api/v1/inpaint/patches`, `/api/v1/inpaint/mask`, and `/v1/*` proxy forwarding to `127.0.0.1:8081`.
- **Live Kaggle `2x T4` Soak & Benchmark Check:**
  - Verify `nvidia-smi` peak VRAM per GPU across 20 consecutive manga pages (including tall webtoon strips) with simultaneous `/api/v1/inpaint` + `/v1/chat/completions`, confirming zero OOM and measuring per-stage wall latency.
- **Extension Build & Docs Gate:**
  - `npm test`, `npm run lint`, `npm run build`, `npm run docs:check`, `npm run docs:api`.

---

## 7. Decisions & Calls Log

### Explicitly Decided by User
- **Approach 1 selected:** Unified Custom GPU Server + per-stage Local/Remote dropdowns + `PipelinePreset` compatibility + single-upload coalescing.
- **KomaFlow-only implementation scope (Plan B):** Build the KomaFlow extension client + 1-page open protocol doc (`docs/architecture/remote-gpu-protocol.md`); user runs and mods their own Kaggle/self-hosted server.
- **Hybrid Per-Stage Fallback (`fallbackToLocal` + collapsible `Customize local fallbacks`):** When unchecked, remote vision errors abort the page loudly; when checked, only the failing stage falls back to a zero-download safe local engine (built-in CPU or already-cached model) with a visible `REMOTE_STAGE_FALLBACK` warning notice.
- **Progressive Protocol:** `supportsPageCache` and bubble `protoMask` are optional so minimal stateless Kaggle scripts work immediately and unlock single-upload caching / full mask parity as the user adds them.

### Technical Calls Made During Spec Review
- **Gateway on port `8080`, internal `llama-server` on `8081`:** Preserves existing Cloudflare Zero Trust Named Tunnel ingress rules (`http://127.0.0.1:8080`) with zero dashboard edits.
- **Bit-packed cropped 256-grid `protoMask` for `/api/v1/bubble`:** Keeps payload at ~1–2 KB/page while reusing KomaFlow's exact TypeScript tail-severing and curvature geometry with zero Python duplication.
- **`maxImageMegapixels: 25` + `maxImageEdgePx: 32768` with WebP-to-JPEG fallback above `16,383 px`:** Allows full `800 × 20,000 px` stitched webtoon strips to upload `1:1` without client rescaling or hitting WebP's `16,383 px` format ceiling.

---

## 8. Left to the Builder

- Exact Python file organization under `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\kernel\` (whether gateway modules are bundled into `serve_gemma4_26b_a4b.py` or packaged as auxiliary files pushed by `launch.py`).
- Exact `onnxruntime-gpu` version pin compatible with Kaggle's active CUDA/cuDNN image at implementation time.
- Exact React component layout, Tailwind styling, and icon choices for `RemoteServersPanel.tsx` / `AddRemoteServerForm.tsx` (following KomaFlow's existing dark/light popup theme and `<250` line module rule).
- Exact TypeScript helper refactoring boundaries when extracting shared 64px patch bucketing from `LamaMangaInpaintEngine` and shared neural contour alignment from `NeuralBubbleEngine`.
