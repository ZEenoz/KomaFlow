# KomaFlow Remote GPU Server Client Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable KomaFlow to register custom Unified Remote GPU Servers (Base URL + API key), discover OCR/Bubble/Inpaint/Translate models via `/api/v1/capabilities`, mix Local and Remote stages freely (persisted in `PipelinePreset`), coalesce multi-stage uploads when supported, support opt-in per-stage zero-download Local Fallback with visible warnings, and ship a 1-page open protocol doc (`docs/architecture/remote-gpu-protocol.md`) for self-hosted Kaggle/Colab/PC backends.

**Architecture:** `src/shared/remoteServer.ts` is the single source of truth for `RemoteServerConfig` (including `fallbackToLocal` and optional `localFallbacks`), `remote:<serverId>:<modelId>` IDs, and URL/capability validation. In offscreen, `RemotePageSession` coordinates progressive single-upload `imageId` reuse (only when `supportsPageCache: true`), `RemoteOcrEngine` / `RemoteBubbleEngine` (supporting both bit-packed 256-grid `protoMask` and box-only servers) / `RemoteInpaintEngine` implement existing OOP interfaces via composition, `TranslationManager` reuses `CustomApiEngine` at `<baseUrl>/v1`, and `PipelineOrchestrator` + `PageBubbleOwnership` enforce fail-loud when `fallbackToLocal` is off or zero-download per-stage local fallback + `REMOTE_STAGE_FALLBACK` warning notice when `fallbackToLocal` is on.

**Tech Stack:** TypeScript, React, Vite 8 + CRXJS, Chrome MV3 Offscreen/Background/Content RPC, Vitest, TSDoc (`npm run docs:check`, `npm run docs:api`).

**Spec:** [2026-12-15-unified-remote-gpu-server-design.md](file:///d:/KomaFlow/docs/superpowers/specs/2026-12-15-unified-remote-gpu-server-design.md)

## Global Constraints

- Follow `AGENTS.md §3`: Single Source of Truth in `src/shared/`, mandatory TSDoc on all exported/helper functions, no magic numbers, `STORAGE_KEYS` only, no new logic in God files (`src/background/index.ts`, `src/content/index.tsx` -> extract focused modules <250 lines).
- Follow `AGENTS.md §3.1`: no class inheritance across ML engines (compose shared pure-TS helpers), no `instanceof` engine downcasting (use capability interfaces), engines never receive `PopupState`.
- Locked `InpaintManager` polygon invariant: engines receive ONLY text polygons (`Point2D[][]`), never DBNet raw masks.
- Zero-download fallback invariant: when `fallbackToLocal: true`, per-stage fallback MUST ONLY use built-in CPU tiers (`heuristic`, `off`, `telea`, `simple`, `gg-translate`) or already-cached local models — NEVER trigger an unexpected ONNX download mid-reading. If Remote OCR fails and zero local OCR models are cached, abort loudly with a clear message.
- Fail-loud invariant when `fallbackToLocal: false`: `RemoteServerError` in OCR, Bubble, or Inpaint MUST abort the page job (never silently paint text over uncleaned art).
- Progressive protocol: `supportsPageCache` (default `false`) and bubble `protoMask` are optional so minimal stateless Kaggle scripts work immediately.
- Mobile image encoding: `image/webp` q92 when `max(w, h) <= 16383`, automatic `image/jpeg` q92 fallback when `max(w, h) > 16383`, zero rescaling (`1:1` coordinate space).
- Verification gate: `npm test`, `npm run lint`, `npm run build`, `npm run docs:check`, `npm run docs:api`.
- Clean-room IP rule (`AGENTS.md §11`): no commercial extension names, sites, or URLs.

## Review Focus

1. **Colons inside remote model IDs** (e.g. `remote:rsrv_1:gemma4:26b`): `parseRemoteEngineId` must split only on the first two colons so tagged model IDs survive serialization and preset normalization (pinned in Task 1).
2. **Orphaned remote references after server deletion or capability refresh**: deleting a server or refreshing when a model disappeared must reset stale `activeOcrId`, `activeInpaintId`, `bubbleMode`, `activeEngineId`, `fallbackChain`, and `presets[]` entries to safe defaults without crashing popup render (pinned in Task 2).
3. **Stateless self-hosted servers (`supportsPageCache: false`) vs. cached servers (`IMAGE_EXPIRED`)**: `RemotePageSession` must never send `cacheImage: true` or call `DELETE /api/v1/pages` on stateless servers, while still retrying once via `POST /api/v1/pages` on `404 IMAGE_EXPIRED` for caching servers (pinned in Task 3).
4. **Box-only remote bubble servers (no `protoMask`) & ultra-tall strips (>16,383 px)**: `RemoteBubbleEngine` must cleanly produce box-carrier geometry when `protoMask` is absent, and `encodeRemoteUploadBlob` must switch WebP -> JPEG above `16,383 px` (pinned in Task 3 & Task 5).
5. **Zero-download safety during `fallbackToLocal: true` vs. strict fail-loud when `fallbackToLocal: false`**: a remote Bubble/Inpaint failure with `fallbackToLocal: false` must abort the job loudly; with `fallbackToLocal: true` it must emit `REMOTE_STAGE_FALLBACK` and fall back to built-in `heuristic` / `telea` (or cached local model), and an OCR fallback with zero cached local OCR models must fail loudly instead of downloading weights (pinned in Task 7).

---

## File Structure

Working root: `d:\KomaFlow`

- `src/shared/remoteServer.ts` — `RemoteServerConfig`, `RemoteLocalFallbackOverrides`, `RemoteServerCapabilities`, `RemoteEngineId`, ID parse/format, URL validator, capability resolver, preset builder helper.
- `src/shared/types.ts` — widen `BubbleDetectionMode` with `RemoteEngineId`, add `remoteServers: RemoteServerConfig[]` to `PopupState` & `DEFAULT_POPUP_STATE`, add `VALIDATE_REMOTE_SERVER`, `REFRESH_REMOTE_SERVER`, and `REMOTE_STAGE_FALLBACK` message types.
- `src/background/remoteServerNormalizer.ts` — extracted (<200 lines) storage-boundary normalizer + `VALIDATE_REMOTE_SERVER` / `REFRESH_REMOTE_SERVER` handler wired from `src/background/index.ts`.
- `src/offscreen/utils/remoteImageEncoding.ts` — `encodeRemoteUploadBlob` (WebP <= 16383 px, JPEG > 16383 px, megapixel/edge guard) + `compositeInpaintPatches`.
- `src/offscreen/services/RemoteServerClient.ts` — `RemoteServerError`, Bearer fetch client with timeouts and typed API methods (`/capabilities`, `/health`, `/pages`, `/ocr`, `/bubble`, `/inpaint`, `/inpaint/patches`, `/inpaint/mask`).
- `src/offscreen/services/RemotePageSession.ts` — per-job progressive `imageId` cache coordinator (respects `supportsPageCache`) + `IMAGE_EXPIRED` 1-time retry + `dispose()`.
- `src/offscreen/engines/bubble/neuralGeometryHelper.ts` — pure-TS helper extracted from `NeuralBubbleEngine.ts` (shared via composition by `NeuralBubbleEngine` and `RemoteBubbleEngine`).
- `src/offscreen/engines/inpaint/lamaPatchPlanner.ts` — pure-TS 64px-bucket patch planner extracted from `LamaMangaInpaintEngine.ts` (shared via composition by `LamaMangaInpaintEngine` and `RemoteInpaintEngine`).
- `src/offscreen/engines/ocr/RemoteOcrEngine.ts` — `IOcrEngine` adapter.
- `src/offscreen/engines/bubble/RemoteBubbleEngine.ts` — `IBubbleEngine` adapter + bit-packed 256-grid `protoMask` unpacker + box-only fallback.
- `src/offscreen/engines/inpaint/RemoteInpaintEngine.ts` — `IInpaintEngine` + `IMaskPatchInpaintCapability` adapter.
- `src/offscreen/services/RemoteFallbackResolver.ts` — pure/async zero-download safe local fallback resolver for OCR, Bubble, Inpaint, Translate + `REMOTE_STAGE_FALLBACK` notifier.
- `src/offscreen/services/{OcrManager,BubbleManager,InpaintManager,TranslationManager,PageBubbleOwnership,PageTextAnalysis,PipelineOrchestrator}.ts` — wire remote engine resolution, `RemotePageSession`, and per-stage fallback / fail-loud boundaries.
- `src/popup/components/AddRemoteServerForm.tsx` & `RemoteServersPanel.tsx` (<200 lines each) + dropdown integration in `EngineSelectionPanel.tsx` & `src/studio/tools/StudioEngineSelector.tsx` + lightweight `REMOTE_STAGE_FALLBACK` toast listener in reader/Studio.
- `docs/architecture/remote-gpu-protocol.md` — concise 1-page open protocol spec + minimal FastAPI Kaggle starter snippet for self-hosters.

---

### Task 1: Shared Remote Server Contract (`src/shared/remoteServer.ts`)

**Files:**
- Create: `d:\KomaFlow\src\shared\remoteServer.ts`
- Modify: `d:\KomaFlow\src\shared\types.ts:10-40,255-351`
- Test: `d:\KomaFlow\src\shared\remoteServer.test.ts`

**Interfaces:**
- Consumes: `StructuredOutputModeId` (`src/shared/translation/outputModes.ts`), `PipelinePreset` (`src/shared/pipelinePresets.ts`).
- Produces:
  - Constants: `REMOTE_ENGINE_PREFIX = 'remote:'`, `MAX_REMOTE_SERVERS = 10`, `REMOTE_PROTOCOL_VERSION = 1`, `DEFAULT_REMOTE_LOCAL_FALLBACKS = { ocr: 'auto-cached', bubble: 'heuristic', inpaint: 'telea', translate: 'gg-translate' } as const`
  - Types: `RemoteStageKind`, `RemoteEngineId`, `RemoteModelDescriptor`, `RemoteTranslateModelDescriptor`, `RemoteServerCapabilities`, `RemoteLocalFallbackOverrides`, `RemoteServerConfig`
  - Functions: `formatRemoteEngineId`, `parseRemoteEngineId`, `isRemoteEngineId`, `validateRemoteServerBaseUrl`, `resolveRemoteModel`, `buildPresetFromRemoteServer`.

- [ ] **Step 1: Write failing tests in `src/shared/remoteServer.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import {
  formatRemoteEngineId,
  parseRemoteEngineId,
  validateRemoteServerBaseUrl,
  resolveRemoteModel,
  buildPresetFromRemoteServer,
  type RemoteServerConfig,
} from './remoteServer';

describe('remoteServer shared contract', () => {
  it('preserves colons inside model IDs on format/parse roundtrip', () => {
    const id = formatRemoteEngineId('rsrv_1', 'gemma4:26b-q4');
    expect(id).toBe('remote:rsrv_1:gemma4:26b-q4');
    expect(parseRemoteEngineId(id)).toEqual({ serverId: 'rsrv_1', modelId: 'gemma4:26b-q4' });
    expect(parseRemoteEngineId('v6-small')).toBeNull();
    expect(parseRemoteEngineId('remote:onlyone')).toBeNull();
  });

  it('allows https and local/LAN http URLs and rejects unsafe schemes or credentials', () => {
    expect(validateRemoteServerBaseUrl('https://api.zexnoz.dev/').normalized).toBe('https://api.zexnoz.dev');
    expect(validateRemoteServerBaseUrl('http://127.0.0.1:8080/').normalized).toBe('http://127.0.0.1:8080');
    expect(validateRemoteServerBaseUrl('http://192.168.1.50:8080').normalized).toBe('http://192.168.1.50:8080');
    expect(validateRemoteServerBaseUrl('http://example.com').error).toBeTruthy();
    expect(validateRemoteServerBaseUrl('https://user:pass@api.zexnoz.dev').error).toBeTruthy();
    expect(validateRemoteServerBaseUrl('file:///etc/passwd').error).toBeTruthy();
  });

  it('resolves stage models and builds a full preset from server capabilities', () => {
    const server: RemoteServerConfig = {
      id: 'rsrv_k1', name: 'Kaggle 2x T4', baseUrl: 'https://api.zexnoz.dev', apiKey: 'k',
      fallbackToLocal: true, capabilitiesFetchedAt: 1,
      capabilities: {
        protocolVersion: 1, serverName: 'Kaggle', supportsPageCache: true,
        ocr: [{ id: 'v6-manga', name: 'OCR' }],
        bubble: [{ id: 'yolo11n', name: 'YOLO' }],
        inpaint: [{ id: 'lama-manga', name: 'LaMa' }],
        translate: [{ id: 'gemma4', name: 'Gemma', outputMode: 'json-schema' }],
      },
    };
    expect(resolveRemoteModel([server], 'ocr', 'remote:rsrv_k1:v6-manga')?.model.id).toBe('v6-manga');
    expect(resolveRemoteModel([server], 'inpaint', 'remote:rsrv_k1:v6-manga')).toBeNull();
    const preset = buildPresetFromRemoteServer(server);
    expect(preset.activeOcrId).toBe('remote:rsrv_k1:v6-manga');
    expect(preset.bubbleMode).toBe('remote:rsrv_k1:yolo11n');
    expect(preset.activeInpaintId).toBe('remote:rsrv_k1:lama-manga');
    expect(preset.activeEngineId).toBe('remote:rsrv_k1:gemma4');
  });
});
```

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run src/shared/remoteServer.test.ts`
Expected: FAIL (`Cannot find module './remoteServer'`).

- [ ] **Step 3: Implement `src/shared/remoteServer.ts` and update `src/shared/types.ts`**

Add full TSDoc to every exported symbol. In `src/shared/types.ts`: widen `BubbleDetectionMode` with `RemoteEngineId`, add `remoteServers: RemoteServerConfig[]` to `PopupState` & `DEFAULT_POPUP_STATE`, and add `VALIDATE_REMOTE_SERVER`, `REFRESH_REMOTE_SERVER`, and `REMOTE_STAGE_FALLBACK` (`RemoteStageFallbackMessage`) to `MessageType`.

- [ ] **Step 4: Run test to verify pass**

Run: `npx vitest run src/shared/remoteServer.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared/remoteServer.ts src/shared/remoteServer.test.ts src/shared/types.ts
git commit -m "feat(remote): add shared RemoteServerConfig contract with fallback overrides"
```

---

### Task 2: Background Normalization & Server Validation RPC

**Files:**
- Create: `d:\KomaFlow\src\background\remoteServerNormalizer.ts`
- Modify: `d:\KomaFlow\src\background\index.ts` (wire normalizer, `VALIDATE_REMOTE_SERVER`, `REFRESH_REMOTE_SERVER`, and forward `REMOTE_STAGE_FALLBACK` event to active tab/Studio)
- Modify: `d:\KomaFlow\src\background\normalizePopupState.test.ts`

**Interfaces:**
- Consumes: `src/shared/remoteServer.ts` (Task 1), `PopupState` (`src/shared/types.ts`), local OCR/Inpaint/Bubble catalogs.
- Produces:
  - `normalizeRemoteServers(raw: unknown): { servers: RemoteServerConfig[]; changed: boolean }` (sanitizes `fallbackToLocal` boolean + validates `localFallbacks` against local non-remote catalogs so a remote server can never fallback to another remote ID or invalid tier)
  - `validateRemoteServerConnection(baseUrl: string, apiKey: string, fetchImpl?: typeof fetch): Promise<{ ok: true; capabilities: RemoteServerCapabilities; health?: unknown } | { ok: false; error: string }>`

- [ ] **Step 1: Write failing tests in `src/background/normalizePopupState.test.ts`**

Pin:
1. Valid `remoteServers` (including `fallbackToLocal: true` + `localFallbacks`) and valid `remote:<serverId>:<modelId>` across all 4 stages + `fallbackChain` + `presets[]` normalize with `changed: false`.
2. Deleting a server (or removing a model on refresh) resets orphaned remote references across active fields, `fallbackChain`, and `presets[]` to canonical defaults (`changed: true`).
3. Invalid `localFallbacks` (e.g. `bubble: 'neural'` or `inpaint: 'remote:...'`) sanitize to safe defaults (`bubble: 'heuristic'`, `inpaint: 'telea'`).
4. `validateRemoteServerConnection` rejects `protocolVersion !== 1`, `401`, and unreachable hosts with actionable messages.

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run src/background/normalizePopupState.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/background/remoteServerNormalizer.ts` and wire thin handlers in `src/background/index.ts`**

Keep `src/background/index.ts` concise (per `AGENTS.md §3.1`): all validation/sanitization logic lives in `remoteServerNormalizer.ts`.

- [ ] **Step 4: Run test to verify pass**

Run: `npx vitest run src/background/normalizePopupState.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/background/remoteServerNormalizer.ts src/background/index.ts src/background/normalizePopupState.test.ts
git commit -m "feat(background): normalize remoteServers and add validation + fallback forwarding"
```

---

### Task 3: Mobile Upload Encoding, `RemoteServerClient` & Progressive `RemotePageSession`

**Files:**
- Create: `d:\KomaFlow\src\offscreen\utils\remoteImageEncoding.ts`
- Create: `d:\KomaFlow\src\offscreen\services\RemoteServerClient.ts`
- Create: `d:\KomaFlow\src\offscreen\services\RemotePageSession.ts`
- Test: `d:\KomaFlow\src\offscreen\services\RemotePageSession.test.ts`

**Interfaces:**
- Consumes: `RemoteServerConfig`, `RemoteServerCapabilities` (Task 1).
- Produces:
  - `class RemoteServerError extends Error` (`code: string`, `httpStatus?: number`, `serverName: string`) + `isRemoteServerError(err: unknown): err is RemoteServerError`
  - `interface RemoteEndpointConfig { serverId: string; serverName: string; baseUrl: string; apiKey: string; modelId: string; supportsPageCache?: boolean; maxImageMegapixels?: number; maxImageEdgePx?: number }`
  - `selectRemoteUploadMime(width: number, height: number, webpSupported: boolean): 'image/webp' | 'image/jpeg'`
  - `assertRemoteImageWithinLimits(width: number, height: number, serverName: string, maxMp?: number, maxEdge?: number): void`
  - `encodeRemoteUploadBlob(...)` & `compositeInpaintPatches(sourceImageBuffer: ArrayBuffer, patches: RemoteInpaintPatch[]): Promise<ArrayBuffer>`
  - `class RemoteServerClient(fetchImpl?: typeof fetch)` with `uploadPage`, `deletePage`, `runOcr`, `runBubble`, `runInpaintCached`, `runInpaintPatches`, `runInpaintMask`
  - `class RemotePageSession(...)` with `shouldCacheImage(serverId)` (returns `true` ONLY when server advertises `supportsPageCache === true` AND 2+ vision stages target `serverId`), `getImageId`, `setImageId`, `getUploadBlob`, `withCachedImageRetry`, `dispose()`.

- [ ] **Step 1: Write failing tests in `src/offscreen/services/RemotePageSession.test.ts`**

Pin:
1. `selectRemoteUploadMime(800, 16383, true) === 'image/webp'` and `selectRemoteUploadMime(800, 16384, true) === 'image/jpeg'`.
2. `assertRemoteImageWithinLimits(800, 20000, 'Kaggle', 25, 32768)` passes; `6000 × 5000` throws `RemoteServerError` (`IMAGE_TOO_LARGE`).
3. Stateless server (`supportsPageCache: false`): `shouldCacheImage('s1') === false` even with 3 stages, and `dispose()` calls `deletePage` 0 times.
4. Caching server (`supportsPageCache: true`): `shouldCacheImage('s1') === true`, retries once via `uploadPage` on `404 IMAGE_EXPIRED`, and `dispose()` deletes the active `imageId`.

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run src/offscreen/services/RemotePageSession.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `remoteImageEncoding.ts`, `RemoteServerClient.ts`, and `RemotePageSession.ts`**

Use `AbortSignal.timeout` (OCR 30s, Bubble 20s, Inpaint 45s) and parse JSON `{ error: { code, message } }` into `RemoteServerError`.

- [ ] **Step 4: Run test to verify pass**

Run: `npx vitest run src/offscreen/services/RemotePageSession.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/offscreen/utils/remoteImageEncoding.ts src/offscreen/services/RemoteServerClient.ts src/offscreen/services/RemotePageSession.ts src/offscreen/services/RemotePageSession.test.ts
git commit -m "feat(offscreen): add RemoteServerClient, progressive RemotePageSession, and mobile encoder"
```

---

### Task 4: Extract Shared Pure-TS Helpers (`neuralGeometryHelper` & `lamaPatchPlanner`)

**Files:**
- Create: `d:\KomaFlow\src\offscreen\engines\bubble\neuralGeometryHelper.ts`
- Modify: `d:\KomaFlow\src\offscreen\engines\bubble\NeuralBubbleEngine.ts:78-161`
- Create: `d:\KomaFlow\src\offscreen\engines\inpaint\lamaPatchPlanner.ts`
- Modify: `d:\KomaFlow\src\offscreen\engines\inpaint\LamaMangaInpaintEngine.ts:97-170`

**Interfaces:**
- Consumes: `DecodedYoloBubble` (`NeuralBubbleDetector.ts`), `HeuristicBubbleExtractor`, `Point2D`.
- Produces:
  - `buildNeuralBubbleShapes(bubbles: BoxRect[], items: DecodedYoloBubble[], textBoxes: BoxRect[], imgW: number, imgH: number): (BubbleShapeEvidence | undefined)[]`
  - `planLamaPatches(polygons: Point2D[][], imgW: number, imgH: number, pad?: number, bucket?: number): PlannedInpaintPatch[]`.

- [ ] **Step 1: Extract both pure-TS helpers and delegate from `NeuralBubbleEngine` and `LamaMangaInpaintEngine`**

Preserve existing behavior 1:1 (composition over inheritance per `AGENTS.md §3.1`).

- [ ] **Step 2: Run existing bubble & inpaint test suites**

Run: `npx vitest run src/offscreen/engines/bubble src/offscreen/engines/inpaint`
Expected: PASS (zero regressions).

- [ ] **Step 3: Commit**

```bash
git add src/offscreen/engines/bubble/neuralGeometryHelper.ts src/offscreen/engines/bubble/NeuralBubbleEngine.ts src/offscreen/engines/inpaint/lamaPatchPlanner.ts src/offscreen/engines/inpaint/LamaMangaInpaintEngine.ts
git commit -m "refactor(engines): extract shared neural bubble shape and LaMa patch planner helpers"
```

---

### Task 5: Remote Vision Engine Adapters (`RemoteOcrEngine`, `RemoteBubbleEngine`, `RemoteInpaintEngine`)

**Files:**
- Create: `d:\KomaFlow\src\offscreen\engines\ocr\RemoteOcrEngine.ts`
- Create: `d:\KomaFlow\src\offscreen\engines\bubble\RemoteBubbleEngine.ts`
- Create: `d:\KomaFlow\src\offscreen\engines\inpaint\RemoteInpaintEngine.ts`
- Test: `d:\KomaFlow\src\offscreen\engines\ocr\RemoteOcrEngine.test.ts`
- Test: `d:\KomaFlow\src\offscreen\engines\bubble\RemoteBubbleEngine.test.ts`
- Test: `d:\KomaFlow\src\offscreen\engines\inpaint\RemoteInpaintEngine.test.ts`

**Interfaces:**
- Consumes: `RemoteServerClient`, `RemotePageSession`, `RemoteEndpointConfig` (Task 3), `buildNeuralBubbleShapes` & `planLamaPatches` (Task 4).
- Produces:
  - `class RemoteOcrEngine implements IOcrEngine`
  - `unpackBitPackedProtoMask(packed: { gx: number; gy: number; gw: number; gh: number; bitsBase64: string }): { mask: Uint8Array; pw: number; ph: number; px1: number; py1: number }`
  - `class RemoteBubbleEngine implements IBubbleEngine`
  - `interface IMaskPatchInpaintCapability { inpaintMaskPatch(imagePatch: Blob, maskPatch: Blob): Promise<ArrayBuffer> }`
  - `class RemoteInpaintEngine implements IInpaintEngine, IMaskPatchInpaintCapability`.

- [ ] **Step 1: Write failing unit tests for all 3 remote engines**

Pin:
- `RemoteOcrEngine.test.ts`: multipart upload with `cacheImage: session.shouldCacheImage(serverId)`, stores returned `imageId` when present, maps raw `lines[]` to `OcrResult`, throws `RemoteServerError` on failure.
- `RemoteBubbleEngine.test.ts`:
  1. When `protoMask` is present: unpacks MSB-first bit-packed mask into `Uint8Array` and builds full `BubbleGeometry` via `buildNeuralBubbleShapes` + `finalizeBubbleGeometry`.
  2. When `protoMask` is **omitted** (box-only self-hosted server): cleanly maps each bubble box `{ x, y, w, h }` as proposal/carrier without throwing.
  3. Re-throws `RemoteServerError` on HTTP/network failure (never returns `null` silently).
- `RemoteInpaintEngine.test.ts`: uses `runInpaintCached` when `imageId` exists; uses `planLamaPatches` + `runInpaintPatches` when no `imageId` (mixed local OCR OR stateless server); skips HTTP when `maskPolygons` is empty; throws `RemoteServerError` on failure.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run src/offscreen/engines/ocr/RemoteOcrEngine.test.ts src/offscreen/engines/bubble/RemoteBubbleEngine.test.ts src/offscreen/engines/inpaint/RemoteInpaintEngine.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement all 3 engines with full TSDoc**

Ensure zero `PopupState` imports (ISP compliant).

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/offscreen/engines/ocr/RemoteOcrEngine.test.ts src/offscreen/engines/bubble/RemoteBubbleEngine.test.ts src/offscreen/engines/inpaint/RemoteInpaintEngine.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/offscreen/engines/ocr/RemoteOcrEngine.* src/offscreen/engines/bubble/RemoteBubbleEngine.* src/offscreen/engines/inpaint/RemoteInpaintEngine.*
git commit -m "feat(engines): add RemoteOcrEngine, RemoteBubbleEngine, and RemoteInpaintEngine"
```

---

### Task 6: Manager Wiring (`OcrManager`, `BubbleManager`, `InpaintManager`, `TranslationManager`) & Studio Support

**Files:**
- Modify: `d:\KomaFlow\src\offscreen\services\OcrManager.ts`
- Modify: `d:\KomaFlow\src\offscreen\services\BubbleManager.ts`
- Modify: `d:\KomaFlow\src\offscreen\services\InpaintManager.ts`
- Modify: `d:\KomaFlow\src\offscreen\services\TranslationManager.ts`
- Modify: `d:\KomaFlow\src\offscreen\services\StudioOcr.ts` & `src/offscreen/index.ts`
- Test: `d:\KomaFlow\src\offscreen\services\TranslationManager.test.ts`

**Interfaces:**
- Consumes: `resolveRemoteModel`, `isRemoteEngineId` (Task 1), `RemotePageSession`, `RemoteEndpointConfig` (Task 3), `Remote*Engine` (Task 5).
- Produces:
  - Optional `remoteContext?: { servers: readonly RemoteServerConfig[]; session?: RemotePageSession }` parameter on `OcrManager.processImage`, `BubbleManager.acquireEngine`, `InpaintManager.eraseText` / `eraseMaskPatch`
  - `TranslationManager` resolves `remote:<serverId>:<modelId>` into `CustomApiEngine` targeting `"${server.baseUrl}/v1"` with `outputMode: model.outputMode ?? 'json-schema'`; if `server.fallbackToLocal === true` and `popupState.fallbackChain` is empty, appends `server.localFallbacks?.translate ?? 'gg-translate'` and emits `REMOTE_STAGE_FALLBACK` when falling back.

- [ ] **Step 1: Write failing tests in `TranslationManager.test.ts`**

Verify:
1. Primary `remote:rsrv_1:gemma4` resolves to `CustomApiEngine` (`https://api.zexnoz.dev/v1`, `outputMode: 'json-schema'`).
2. When `server.fallbackToLocal === true` and remote translate fails with empty `fallbackChain`, `TranslationManager` falls back to `localFallbacks?.translate ?? 'gg-translate'` and fires the fallback notice callback.
3. When `server.fallbackToLocal === false` and `fallbackChain` is empty, remote translate failure rejects cleanly.

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run src/offscreen/services/TranslationManager.test.ts`
Expected: FAIL.

- [ ] **Step 3: Wire remote engines across all 4 managers and Studio handlers**

Use a capability type guard (`hasMaskPatchCapability`) for `STUDIO_INPAINT` (zero `instanceof`).

- [ ] **Step 4: Run manager test suites**

Run: `npx vitest run src/offscreen/services/OcrManager.test.ts src/offscreen/services/InpaintManager.test.ts src/offscreen/services/TranslationManager.test.ts src/offscreen/services/StudioOcr.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/offscreen/services/OcrManager.ts src/offscreen/services/BubbleManager.ts src/offscreen/services/InpaintManager.ts src/offscreen/services/TranslationManager.ts src/offscreen/services/StudioOcr.ts src/offscreen/index.ts src/offscreen/services/TranslationManager.test.ts
git commit -m "feat(services): wire remote GPU engines across all 4 managers and Studio"
```

---

### Task 7: Per-Stage Zero-Download Local Fallback (`RemoteFallbackResolver`), Coalescing & Fail-Loud Boundaries

**Files:**
- Create: `d:\KomaFlow\src\offscreen\services\RemoteFallbackResolver.ts`
- Modify: `d:\KomaFlow\src\offscreen\services\PageBubbleOwnership.ts:170-220`
- Modify: `d:\KomaFlow\src\offscreen\services\PageTextAnalysis.ts:24-72`
- Modify: `d:\KomaFlow\src\offscreen\services\PipelineOrchestrator.ts:115-127,258-385,525-580`
- Test: `d:\KomaFlow\src\offscreen\services\RemoteFallbackResolver.test.ts`
- Test: `d:\KomaFlow\src\offscreen\services\PageBubbleOwnership.test.ts`
- Test: `d:\KomaFlow\src\offscreen\services\PipelineOrchestrator.test.ts`

**Interfaces:**
- Consumes: `RemoteServerConfig`, `DEFAULT_REMOTE_LOCAL_FALLBACKS` (Task 1), `RemotePageSession`, `isRemoteServerError` (Task 3), `OcrCacheManager`, `InpaintCacheManager`, managers (Task 6).
- Produces:
  - `resolveSafeLocalOcrFallback(server: RemoteServerConfig, isCachedFn?: (tierId: string) => Promise<boolean>): Promise<string | null>` (returns preferred cached local OCR tier, or first cached tier in `['v6-tiny', 'v6-small', ...]`, or `null` if zero local OCR models are cached — NEVER triggers a download)
  - `resolveSafeLocalBubbleFallback(server: RemoteServerConfig): 'heuristic' | 'off'`
  - `resolveSafeLocalInpaintFallback(server: RemoteServerConfig, isCachedFn?: (tierId: string) => Promise<boolean>): Promise<InpaintTier>` (built-in `'telea'`/`'simple'`/`'stroke-fill'` directly, or cached neural tier, else `'telea'`)
  - `emitRemoteStageFallback(payload: { jobId?: number; stage: RemoteStageKind; serverName: string; reason: string; fallbackLabel: string }): void` (sends `REMOTE_STAGE_FALLBACK` message to background).

- [ ] **Step 1: Write failing tests in `RemoteFallbackResolver.test.ts`, `PageBubbleOwnership.test.ts`, and `PipelineOrchestrator.test.ts`**

Pin:
1. `resolveSafeLocalOcrFallback`: returns `'v6-tiny'` when cached; returns `null` when zero local OCR models are cached (never triggers download).
2. `resolveSafeLocalInpaintFallback`: falls back to `'telea'` if user configured `'lama-manga'` override but LaMa is not cached.
3. `PageBubbleOwnership.partition`: when Remote Bubble throws `RemoteServerError`:
   - `fallbackToLocal: false` -> re-throws `RemoteServerError` (aborts page).
   - `fallbackToLocal: true` -> emits `REMOTE_STAGE_FALLBACK` (`"Remote Layout failed → Local Heuristic"`) and re-runs with local `heuristic` (or `'off'`), continuing the page!
4. `PipelineOrchestrator.runPipeline`:
   - `fallbackToLocal: false` + Remote Inpaint `RemoteServerError` -> rejects job cleanly (does NOT bake over uncleaned art) and calls `session.dispose()`.
   - `fallbackToLocal: true` + Remote Inpaint `RemoteServerError` -> emits `REMOTE_STAGE_FALLBACK` and runs `telea` locally so the page completes cleanly while Remote Translate still succeeds.
   - `fallbackToLocal: true` + Remote OCR `RemoteServerError` with zero cached local OCR models -> fails loudly with `"Remote OCR failed and no local OCR model is cached"`.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run src/offscreen/services/RemoteFallbackResolver.test.ts src/offscreen/services/PageBubbleOwnership.test.ts src/offscreen/services/PipelineOrchestrator.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `RemoteFallbackResolver.ts` and wire into `PageBubbleOwnership`, `PageTextAnalysis`, and `PipelineOrchestrator`**

Keep `RemotePageSession` lifecycle inside `PipelineOrchestrator.runPipeline` with `try / finally { await session?.dispose(); }`.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/offscreen/services/RemoteFallbackResolver.test.ts src/offscreen/services/PageBubbleOwnership.test.ts src/offscreen/services/PipelineOrchestrator.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/offscreen/services/RemoteFallbackResolver.ts src/offscreen/services/RemoteFallbackResolver.test.ts src/offscreen/services/PageBubbleOwnership.ts src/offscreen/services/PageBubbleOwnership.test.ts src/offscreen/services/PageTextAnalysis.ts src/offscreen/services/PipelineOrchestrator.ts src/offscreen/services/PipelineOrchestrator.test.ts
git commit -m "feat(pipeline): add zero-download per-stage remote fallback and fail-loud boundaries"
```

---

### Task 8: Popup, Settings, Studio UI & Fallback Warning Notice

**Files:**
- Create: `d:\KomaFlow\src\popup\components\AddRemoteServerForm.tsx` (<200 lines)
- Create: `d:\KomaFlow\src\popup\components\RemoteServersPanel.tsx` (<200 lines)
- Modify: `d:\KomaFlow\src\popup\components\EngineSelectionPanel.tsx` (render `RemoteServersPanel` + append `"Remote GPU"` group in OCR, Bubble, Inpaint, and Translate dropdowns)
- Modify: `d:\KomaFlow\src\studio\tools\StudioEngineSelector.tsx` (include remote OCR/Inpaint/Translate models from `state.remoteServers`)
- Create: `d:\KomaFlow\src\content\remoteFallbackToast.ts` (<100 lines, listens for `REMOTE_STAGE_FALLBACK` and renders a dismissible non-blocking status toast, wired minimally from `src/content/index.tsx`)

**Interfaces:**
- Consumes: `src/shared/remoteServer.ts` (Task 1), `VALIDATE_REMOTE_SERVER` / `REFRESH_REMOTE_SERVER` RPC (Task 2), `REMOTE_STAGE_FALLBACK` event (Task 7).
- Produces:
  - `AddRemoteServerForm`: Name, Base URL, API Key (blank on edit keeps stored key), **1 checkbox** `Fallback to Local if a remote stage fails`, plus collapsible **`Customize local fallbacks ▸`** drawer (OCR / Layout / Inpaint / Translate local fallback selectors).
  - `RemoteServersPanel`: Server cards showing host, GPU badge, model counts, fallback badge (`Local Fallback ON` / `Fail-Loud`), Refresh Capabilities button, 1-click **Save as Preset** (`buildPresetFromRemoteServer`), Edit, Delete.

- [ ] **Step 1: Implement `AddRemoteServerForm.tsx` and `RemoteServersPanel.tsx`**

Match KomaFlow's dark/light Tailwind theme tokens and `AddApiForm.tsx` security pattern. Keep both components under 200 lines.

- [ ] **Step 2: Wire `"Remote GPU"` groups into `EngineSelectionPanel.tsx` and `StudioEngineSelector.tsx`, plus `remoteFallbackToast.ts`**

Derive dropdown items dynamically via `formatRemoteEngineId` (no download/delete buttons on remote rows). Keep `src/content/index.tsx` change to a 1-line hook registration into `remoteFallbackToast.ts`.

- [ ] **Step 3: Run build and tests to verify UI compiles cleanly**

Run: `npm run lint; if ($LASTEXITCODE -eq 0) { npm run build }`
Expected: Exit `0`, zero TypeScript or ESLint errors.

- [ ] **Step 4: Commit**

```bash
git add src/popup/components/AddRemoteServerForm.tsx src/popup/components/RemoteServersPanel.tsx src/popup/components/EngineSelectionPanel.tsx src/studio/tools/StudioEngineSelector.tsx src/content/remoteFallbackToast.ts src/content/index.tsx
git commit -m "feat(ui): add Remote GPU Servers panel, hybrid fallback form, and fallback toast"
```

---

### Task 9: Self-Hoster Protocol Reference Doc & Full Verification Gate

**Files:**
- Create: `d:\KomaFlow\docs\architecture\remote-gpu-protocol.md`

**Interfaces:**
- Consumes: Finalized v1 HTTP endpoints & JSON payloads from Tasks 1–7.
- Produces: Concise 1-page open protocol documentation covering Bearer auth, CORS, `GET /api/v1/capabilities` (including optional `supportsPageCache`), `POST /api/v1/ocr`, `POST /api/v1/bubble` (box-only minimal response + optional bit-packed 256-grid `protoMask`), `POST /api/v1/inpaint` + `/api/v1/inpaint/patches` + `/api/v1/inpaint/mask`, `/v1/chat/completions` proxy, error codes (`IMAGE_EXPIRED`, `IMAGE_TOO_LARGE`, `MODEL_NOT_FOUND`), and a minimal Kaggle 2x T4 FastAPI starter checklist.

- [ ] **Step 1: Write `docs/architecture/remote-gpu-protocol.md`**

Follow `docs/doc_guide.md` and `AGENTS.md §11` (clean-room, zero AI slop, runnable curl/JSON examples).

- [ ] **Step 2: Run full KomaFlow verification gate**

Run:
```powershell
npm test; if ($LASTEXITCODE -eq 0) { npm run lint }; if ($LASTEXITCODE -eq 0) { npm run build }; if ($LASTEXITCODE -eq 0) { npm run docs:check }; if ($LASTEXITCODE -eq 0) { npm run docs:api }
```
Expected: All 5 checks exit `0` with zero warnings.

- [ ] **Step 3: Commit**

```bash
git add docs/architecture/remote-gpu-protocol.md
git commit -m "docs(architecture): document KomaFlow Remote GPU Gateway v1 protocol"
```
