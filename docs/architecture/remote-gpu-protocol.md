# Remote GPU Gateway protocol v1

KomaFlow can send individual pipeline stages to a user-hosted GPU gateway. This page is the
contract a self-hoster implements; it matches `src/shared/remoteServer.ts` and the typed client in
`src/offscreen/services/RemoteServerClient.ts`.

The extension talks to two path families under the registered base URL:

| Path | Purpose |
| --- | --- |
| `<baseUrl>/api/v1/*` | Vision stages, health, and optional page cache |
| `<baseUrl>/v1/*` | OpenAI-compatible translation proxy |

The base URL is an origin only. HTTPS is required; plain HTTP is accepted only for `localhost`,
loopback addresses, and RFC 1918 LAN hosts. Credentials, query strings, and fragments are rejected
at registration and a trailing slash is removed, so the server never sees them appended to a path.

## Headers, authentication, and CORS

Every `/api/v1/*` call made by `RemoteServerClient` (`/capabilities`, `/health`, page upload/delete,
OCR, bubble, and inpaint) carries `X-KomaFlow-Protocol: 1`. When the registered server has an API
key, those calls also carry `Authorization: Bearer <apiKey>`; an open server sends no
`Authorization` header at all. The one exception is the registration probe that runs before a
server is saved: it calls `/api/v1/capabilities` and `/api/v1/health` with only `Accept` and the
optional `Authorization` header, so do not hard-require the protocol header. Translation uses the
ordinary OpenAI-compatible request headers described below.

```http
Authorization: Bearer $TOKEN
X-KomaFlow-Protocol: 1
Content-Type: application/json
```

The gateway must answer `OPTIONS` preflights for extension origins. The preflight must allow
`X-KomaFlow-Protocol` in addition to `Authorization` and `Content-Type`, otherwise browsers block
every `/api/v1/*` call. Cookies and `credentials: include` are never used.

```http
Access-Control-Allow-Origin: <request Origin, or *>
Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS
Access-Control-Allow-Headers: Authorization, Content-Type, X-KomaFlow-Protocol
Access-Control-Max-Age: 600
```

A minimal supplied-key check is `hmac.compare_digest(expected, presented)`; when no key is
configured, skip the check instead of accepting only an empty header. Client timeouts are 10 s for
capabilities and health, 30 s for page upload and OCR, 20 s for bubble, and 45 s for inpaint.
The translation engine rejects an empty API key, so remote translate requires a registered key even
when the vision endpoints are open.

## Errors

All 4xx/5xx responses use one JSON shape:

```json
{ "error": { "code": "IMAGE_EXPIRED", "message": "Cached page pg_a1b2c3 is no longer available." } }
```

The client reads `error.code` and `error.message`. If the body is missing or malformed it falls back
to the HTTP status, so always send both a correct status and an explicit code.

| Code | Status | Meaning |
| --- | --- | --- |
| `UNAUTHORIZED` | 401 | Missing or wrong Bearer token |
| `FORBIDDEN` | 403 | Token valid, operation not allowed |
| `INVALID_IMAGE` | 400 | Body is not a decodable image or a field is malformed |
| `MODEL_NOT_FOUND` | 404 | Requested `model` is not installed |
| `IMAGE_EXPIRED` | 404 | `imageId` left the page cache; re-upload |
| `IMAGE_TOO_LARGE` | 413 | Page exceeds the advertised pixel limits |
| `CUDA_OOM` | 503 | GPU allocation failed; retry after the job drains |
| `UPSTREAM_UNAVAILABLE` | 5xx | llama-server or another dependency is down |

## `GET /api/v1/capabilities`

```json
{
  "protocolVersion": 1,
  "serverName": "Kaggle 2x T4 Gateway",
  "gpuSummary": "2x Tesla T4 (30 GB)",
  "supportsPageCache": true,
  "maxImageMegapixels": 25,
  "maxImageEdgePx": 32768,
  "pageCacheTtlSec": 120,
  "ocr": [{ "id": "v6-manga", "name": "OCR v6 Manga", "tag": "CUDA" }],
  "bubble": [{ "id": "yolo11n", "name": "YOLO11n Bubble Seg", "tag": "CUDA" }],
  "inpaint": [{ "id": "lama-manga", "name": "LaMa Manga", "tag": "CUDA" }],
  "translate": [{
    "id": "gemma-4-26b-a4b",
    "name": "Gemma 4 26B-A4B",
    "tag": "2x T4",
    "outputMode": "json-schema",
    "contextSize": 32768
  }]
}
```

`protocolVersion`, `serverName`, and all four model arrays are required; send `[]` for an absent
stage. Each model needs a unique `id` and a display `name`; `tag` is optional. Translate IDs are the
model names sent to `/v1/chat/completions`; `outputMode` is `json-schema`, `json-object`, or
`prompt-only`, and the client assumes `json-schema` when it is omitted.

Optional capability fields and their client defaults:

- `supportsPageCache` defaults to `false`. Set it to `true` only when `/api/v1/pages` exists.
- `maxImageMegapixels` defaults to `25`; `maxImageEdgePx` defaults to `32768`. Advertise lower
  values if the gateway cannot accept the defaults.
- `pageCacheTtlSec` is documentation for the cache lifetime; the client does not enforce it.
- `gpuSummary` is shown on the server card.

## `GET /api/v1/health`

The shape is intentionally open; this is the recommended payload:

```json
{
  "status": "ok",
  "llamaHealthy": true,
  "visionReady": true,
  "cachedPages": 2,
  "gpus": [{ "index": 0, "usedMb": 9200, "totalMb": 15360 }]
}
```

Return non-2xx only when the gateway cannot serve at all. Validation in the popup uses this probe
together with `/capabilities`; a `degraded` status is still a successful HTTP response.

## Optional page cache

Stateless servers omit this section entirely and leave `supportsPageCache` false. For a stateless
gateway the client uploads the page on each vision stage and never sends `cacheImage: true` or calls
`DELETE /pages/{imageId}`. Caching pays off only when OCR, bubble, and/or inpaint target the same
server in one job.

`POST /api/v1/pages` takes the encoded image as the raw request body, not multipart:

```http
POST /api/v1/pages
Content-Type: image/webp
<bytes>
```

```json
{ "imageId": "pg_a1b2c3", "width": 1200, "height": 1800, "expiresInSec": 120 }
```

`imageId` is opaque; `width` and `height` are the decoded page dimensions. A server that receives
`cacheImage: true` on an OCR or bubble upload may return the same metadata inline and must honour
the cache. On expiry, cached calls return `404` with code `IMAGE_EXPIRED`; the client re-uploads
once and retries. A second expiry becomes a stage failure.

`DELETE /api/v1/pages/{imageId}` evicts one page and returns `204 No Content`. The client calls it
best-effort after the job, so do not treat a repeated delete as a fatal error.

## `POST /api/v1/ocr`

Cached page, `application/json`:

```json
{ "imageId": "pg_a1b2c3", "model": "v6-manga", "sourceLang": "ja" }
```

Upload mode, `multipart/form-data` with `image` bytes and a JSON `meta` part:

```json
{ "model": "v6-manga", "sourceLang": "ja", "cacheImage": true }
```

Response `200`:

```json
{
  "imageId": "pg_a1b2c3",
  "width": 1200,
  "height": 1800,
  "timingMs": 145,
  "lines": [{
    "text": "待ってくれ！",
    "score": 0.96,
    "detectionScore": 0.91,
    "polygon": [
      { "x": 102, "y": 54 }, { "x": 148, "y": 54 },
      { "x": 148, "y": 290 }, { "x": 102, "y": 290 }
    ]
  }]
}
```

`lines` is required. Return unmerged raw detections with four-point polygons in native source-image
pixels; KomaFlow performs filtering, balloon ownership, SFX classification, and text merging
locally. `imageId`, `width`, `height`, and `timingMs` are optional. Pages are never rescaled by the
client, so no coordinate conversion is needed. Tall strips may be tiled server-side before the
native-coordinate response is assembled.

## `POST /api/v1/bubble`

Cached mode sends `{ "imageId": "pg_a1b2c3", "model": "yolo11n" }`; upload mode uses the same
multipart `image` + `meta` convention with `{ "model": "yolo11n", "cacheImage": true }`.

A box-only server may return bounding boxes and nothing else:

```json
{
  "timingMs": 42,
  "bubbles": [
    { "x": 80, "y": 30, "w": 190, "h": 310, "score": 0.94 }
  ]
}
```

That is a complete response. Do not send a `maskGridSize` other than `256`; omitting it is correct
for box-only output.

A server that also segments bubbles may attach a cropped prototype mask:

```json
{
  "timingMs": 57,
  "maskGridSize": 256,
  "bubbles": [{
    "x": 80, "y": 30, "w": 190, "h": 310, "score": 0.94,
    "protoMask": { "gx": 18, "gy": 6, "gw": 42, "gh": 68, "bitsBase64": "..." }
  }]
}
```

`protoMask` is a binary mask normalized to a 256 × 256 grid. `gx`/`gy` are the crop offsets in grid
cells, `gw`/`gh` its size in cells. Bits are packed row-major, most-significant bit first within each
byte, with `ceil(gw * gh / 8)` bytes and zero padding in the final byte; `bitsBase64` is standard
base64 of those bytes. `maskGridSize` is required whenever any bubble carries `protoMask` and must
be exactly `256`. Decoded grid space is `256` cells across each image edge.

## `POST /api/v1/inpaint` (cached page)

```json
{
  "imageId": "pg_a1b2c3",
  "model": "lama-manga",
  "polygons": [[
    { "x": 102, "y": 54 }, { "x": 148, "y": 54 },
    { "x": 148, "y": 290 }, { "x": 102, "y": 290 }
  ]],
  "responseFormat": "webp",
  "quality": 92
}
```

`polygons` are text regions in source-image pixels and are the only mask input; the server owns
dilation (`>= 4 px` round stroke is the reference), 64 px patch bucketing, and model execution.
Return only cleaned crops:

```json
{
  "timingMs": 310,
  "patches": [{
    "x": 64, "y": 32, "w": 256, "h": 320,
    "mime": "image/webp", "dataBase64": "..."
  }]
}
```

`patches` is required. Each crop carries absolute source coordinates, its size, its MIME type, and
base64 pixel data; KomaFlow composites them onto the original page. `responseFormat` defaults to
`webp` and `quality` to `92`.

## `POST /api/v1/inpaint/patches` (stateless mixed mode)

Used when OCR ran locally and only inpaint is remote. The client crops 64 px-bucketed regions and
sends multipart form data:

- `meta`: JSON `{ "model": "lama-manga", "responseFormat": "webp", "quality": 92, "patches": [{ "x": 64, "y": 32, "w": 256, "h": 320, "polygons": [...] }] }`
- `patch_0`, `patch_1`, …: the crop bytes, in the same order as the `meta.patches` entries.

Each polygon is already translated into that crop's local coordinates. The response is identical to
`POST /api/v1/inpaint`: `{ "timingMs", "patches": [{ "x", "y", "w", "h", "mime", "dataBase64" }] }`.

## `POST /api/v1/inpaint/mask` (Studio brush)

Multipart form data:

- `image`: the crop to clean.
- `mask`: grayscale image, white pixels mark areas to erase.
- `meta`: JSON `{ "model": "lama-manga", "responseFormat": "png" }`.

Response:

```json
{ "timingMs": 210, "mime": "image/png", "dataBase64": "..." }
```

`mime` and `dataBase64` are required. This endpoint is stateless: it receives both pixels and mask
in one call and returns one cleaned image.

## `/v1/chat/completions` (translation proxy)

Translation reuses KomaFlow's OpenAI-compatible engine. The client sets its base URL to
`<baseUrl>/v1`, sends `Authorization: Bearer <apiKey>` plus `HTTP-Referer` and `X-Title`, and calls
`POST /v1/chat/completions` with the usual fields (`model`, `messages`, `temperature`,
`max_tokens`, `stream`, and provider-specific `response_format`). This path does not send
`X-KomaFlow-Protocol`. The model is one of the IDs advertised under `translate[]`.

Proxy the request to the local `llama-server` and preserve both non-streaming JSON and SSE
streaming. `/v1/models` should list the same IDs so gateway readiness can be checked before the
proxy starts accepting traffic.

## Kaggle `2x Tesla T4` deployment checklist

1. Install `fastapi`, `uvicorn`, `httpx`, `python-multipart`, `pillow`, `opencv-python-headless`,
   and `onnxruntime-gpu`; confirm the ORT build matches Kaggle's CUDA runtime.
2. Download the GGUF translation model and the OCR, bubble, and inpaint ONNX files to persistent
   `/kaggle/tmp/models/` storage.
3. Run `llama-server` on `127.0.0.1:8081` with `--tensor-split 0.35,0.65`, and wait for
   `GET /v1/models` before starting vision sessions (avoids boot-time allocation races).
4. Run the FastAPI gateway on `127.0.0.1:8080` with `CUDA_VISIBLE_DEVICES=0`; port `8080` keeps an
   existing tunnel ingress rule working. Proxy `/v1/*` to `127.0.0.1:8081`.
5. Create ORT CUDA sessions with `device_id: 0`, a 5 GiB `gpu_mem_limit`, and
   `cudnn_conv_algo_search: "HEURISTIC"`; serialize vision inference with one `asyncio.Lock`.
   llama-server pre-allocates its share, keeping GPU 0 below the ~15 GiB per-T4 limit.
6. Advertise `maxImageMegapixels: 25` and `maxImageEdgePx: 32768`, with a 16-item, 120-second page
   cache when `supportsPageCache` is enabled.
7. Expose the gateway with `cloudflared` (named token or quick tunnel), then register the public
   HTTPS origin and key in **Settings → System → Remote GPU**.
8. Verify `GET /api/v1/health`, `/capabilities`, one OCR page, one bubble request, one inpaint
   patch, and one `/v1/chat/completions` call before running a full page. Watch `nvidia-smi` peak
   VRAM with inpaint and translation overlapping.
