# Kaggle Vision + LLM Gateway Implementation Plan *(Parked / Optional Reference)*

> **Status:** Parked on 2026-12-15 — user chose to build KomaFlow Client (Plan B) only and self-host/mod their Kaggle server against `docs/architecture/remote-gpu-protocol.md`. Keep as an optional reference blueprint.
>
> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic` so Kaggle `2x Tesla T4` serves PaddleOCR, YOLO11n Bubble Segmentation, and LaMa Manga Inpainting on GPU 0 alongside Gemma 4 26B-A4B Heretic behind a single port-`8080` FastAPI Gateway.

**Architecture:** FastAPI (`127.0.0.1:8080`, `CUDA_VISIBLE_DEVICES=0`) receives all external traffic from `cloudflared` (zero Cloudflare Named Tunnel dashboard changes), reverse-proxies `/v1/*` to internal `llama-server` (`127.0.0.1:8081`, `--split-mode layer --tensor-split 0.35,0.65`), and serves `/api/v1/*` vision inference using `onnxruntime-gpu` capped at 5 GB VRAM with an in-memory LRU page cache (`imageId`) for single-upload mobile efficiency. Local modular Python files under `kernel/gateway/` are pytest-tested directly and embedded by `launch.py` into the pushed Kaggle single-file script.

**Tech Stack:** Python 3.11, FastAPI, Uvicorn, httpx, Pillow, OpenCV (`opencv-python-headless`), NumPy, `onnxruntime-gpu` (CUDA EP), pytest, `llama.cpp` (`llama-server`), `cloudflared`.

**Spec:** [2026-12-15-unified-remote-gpu-server-design.md](file:///d:/KomaFlow/docs/superpowers/specs/2026-12-15-unified-remote-gpu-server-design.md)

## Global Constraints

- Hardware: Kaggle `2x Tesla T4` (15 GB usable each, Turing `sm_75`: FP16/FP32 only, **no native BF16**).
- External port stays `8080` (`CFG["port"]`); internal `llama-server` binds `8081` (`CFG["llama_internal_port"]`) when `enable_vision_gateway=True`, or `8080` when `--no-vision-gateway`.
- Startup order invariant: `llama-server` MUST pass `/v1/models` health check BEFORE FastAPI creates ORT CUDA sessions.
- ORT CUDA EP cap: `device_id=0`, `gpu_mem_limit = 5 * 1024**3`, `arena_extend_strategy = "kSameAsRequested"`, `cudnn_conv_algo_search = "HEURISTIC"`.
- Vision execution lock: single `asyncio.Lock` serializes GPU 0 ONNX calls.
- Auth: `Authorization: Bearer <api_key>` verified via `hmac.compare_digest` on all `/api/v1/*` and `/v1/*` routes when `api_key` is non-empty.
- Image limits: `maxImageMegapixels = 25`, `maxImageEdgePx = 32768`; error shape `{ "error": { "code": "...", "message": "..." } }`.
- Inpaint mask invariant: `>= 4px` round-stroke dilation, 64px patch bucketing (never full-page 512px squish), return cropped patches only.
- Clean-room IP rule: no commercial extension names, sites, or URLs in code or comments.

## Review Focus

1. **Corrupt or oversized image upload** (truncated WebP bytes or 30 MP decompression bomb): `/api/v1/pages` and multipart vision endpoints must reject before full decode with `400 INVALID_IMAGE` or `413 IMAGE_TOO_LARGE` without crashing the worker (pinned in Task 1 & Task 6).
2. **Expired or unknown `imageId`** (mobile resumes after >120s TTL or LRU eviction): `/api/v1/ocr`, `/api/v1/bubble`, `/api/v1/inpaint` must return `404` with `error.code == "IMAGE_EXPIRED"` so the client's 1-time re-upload retry triggers reliably (pinned in Task 1 & Task 6).
3. **Timing-safe Bearer auth + CORS preflight**: unauthenticated `/api/v1/*` or `/v1/*` requests must return `401 UNAUTHORIZED`, while `OPTIONS` preflight from `chrome-extension://*` must pass with CORS headers without requiring a Bearer header (pinned in Task 6).
4. **Empty polygons or zero-detection pages**: `/api/v1/ocr` on blank art returns `lines: []`, `/api/v1/bubble` returns `bubbles: []`, and `/api/v1/inpaint` with `polygons: []` returns `patches: []` without invoking ONNX (pinned in Task 3, Task 4, Task 5).
5. **Single-script Kaggle bundle fidelity**: `launch.py` bundles `kernel/gateway/*.py` into the pushed `serve_gemma4_26b_a4b.py` payload; extracting and importing the bundled script must boot cleanly in an isolated temp dir with zero missing module imports (pinned in Task 7).

---

## File Structure

Working root: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic`

- `kernel/gateway/__init__.py` — package marker & protocol version constant (`PROTOCOL_VERSION = 1`).
- `kernel/gateway/page_cache.py` — thread-safe `PageCache` (LRU + TTL + megapixel/edge validation + Pillow/OpenCV decode).
- `kernel/gateway/ort_runtime.py` — bounded `OrtSessionManager` (CUDA EP 5 GB cap on GPU 0, CPU fallback for local pytest, model download helper).
- `kernel/gateway/vision_ocr.py` — `PaddleOcrRunner` (DBNet detect + unclip + CRNN rec + tall-strip 1D tiling for `h/w > 2.5`).
- `kernel/gateway/vision_bubble.py` — `YoloBubbleRunner` (YOLO11n seg inference + bit-packed cropped 256-grid `protoMask` encoder + tall-strip tiling).
- `kernel/gateway/vision_inpaint.py` — `LamaInpaintRunner` (polygon rasterization with `>=4px` round dilation, 64px patch bucketing, LaMa ONNX inference, WebP/PNG patch crop encoding, plus patch-only & Studio brush-mask modes).
- `kernel/gateway/app.py` — `create_gateway_app(config, runners)` FastAPI app (`/api/v1/*` routes, auth middleware, CORS, GPU lock, `/v1/*` streaming reverse proxy to `127.0.0.1:8081`).
- `kernel/serve_gemma4_26b_a4b.py` — updated `DEFAULTS`, `--tensor-split 0.35,0.65`, internal `llama-server` on `8081`, FastAPI on `8080`, `cloudflared` unchanged, bundle unpacker hook.
- `launch.py` — `--no-vision-gateway` / `--tensor-split` CLI flags + base64 tar bundle injection of `kernel/gateway/` into pushed kernel script.
- `tests/test_page_cache.py`, `tests/test_vision_ocr.py`, `tests/test_vision_bubble.py`, `tests/test_vision_inpaint.py`, `tests/test_gateway_app.py`, `tests/test_launcher_bundle.py`.

---

### Task 1: Ephemeral `PageCache` & Image Validation

**Files:**
- Create: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\kernel\gateway\__init__.py`
- Create: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\kernel\gateway\page_cache.py`
- Test: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_page_cache.py`

**Interfaces:**
- Consumes: standard library + `PIL.Image` + `numpy`.
- Produces:
  - `PROTOCOL_VERSION = 1` in `kernel/gateway/__init__.py`
  - `class GatewayError(Exception)` with `.status_code: int`, `.code: str`, `.message: str`
  - `class CachedPage(NamedTuple)` with `image_id: str`, `rgb: np.ndarray` (`H x W x 3 uint8`), `width: int`, `height: int`, `expires_at: float`
  - `class PageCache(max_items: int = 16, ttl_sec: int = 120, max_megapixels: float = 25.0, max_edge_px: int = 32768)`
  - Methods: `decode_rgb(raw_bytes: bytes) -> np.ndarray`, `put(raw_bytes: bytes) -> CachedPage`, `get(image_id: str) -> CachedPage` (raises `GatewayError(404, "IMAGE_EXPIRED", ...)`), `delete(image_id: str) -> bool`, `size() -> int`.

- [ ] **Step 1: Write failing tests in `tests/test_page_cache.py`**

```python
import io, time
import pytest
from PIL import Image
from kernel.gateway.page_cache import PageCache, GatewayError

def _make_png(w: int, h: int, color=(200, 100, 50)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (w, h), color).save(buf, format="PNG")
    return buf.getvalue()

def test_put_get_delete_roundtrip():
    cache = PageCache(max_items=4, ttl_sec=60)
    page = cache.put(_make_png(64, 96))
    assert page.image_id.startswith("pg_")
    assert (page.width, page.height) == (64, 96)
    assert cache.get(page.image_id).rgb.shape == (96, 64, 3)
    assert cache.delete(page.image_id) is True
    with pytest.raises(GatewayError) as exc:
        cache.get(page.image_id)
    assert (exc.value.status_code, exc.value.code) == (404, "IMAGE_EXPIRED")

def test_lru_eviction_and_ttl_expiry(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(time, "monotonic", lambda: now[0])
    cache = PageCache(max_items=2, ttl_sec=10)
    p1 = cache.put(_make_png(16, 16))
    p2 = cache.put(_make_png(16, 16))
    cache.get(p1.image_id)  # refresh p1
    p3 = cache.put(_make_png(16, 16))  # evicts p2
    with pytest.raises(GatewayError) as exc:
        cache.get(p2.image_id)
    assert exc.value.code == "IMAGE_EXPIRED"
    now[0] += 11.0
    with pytest.raises(GatewayError) as exc2:
        cache.get(p3.image_id)
    assert exc2.value.code == "IMAGE_EXPIRED"

def test_rejects_corrupt_and_oversized_images():
    cache = PageCache(max_megapixels=0.01, max_edge_px=200)
    with pytest.raises(GatewayError) as bad:
        cache.put(b"not-an-image")
    assert (bad.value.status_code, bad.value.code) == (400, "INVALID_IMAGE")
    with pytest.raises(GatewayError) as big_mp:
        cache.put(_make_png(150, 150))  # 0.0225 MP > 0.01 MP
    assert (big_mp.value.status_code, big_mp.value.code) == (413, "IMAGE_TOO_LARGE")
    with pytest.raises(GatewayError) as big_edge:
        cache.put(_make_png(250, 10))
    assert (big_edge.value.status_code, big_edge.value.code) == (413, "IMAGE_TOO_LARGE")
```

- [ ] **Step 2: Run pytest to verify failure**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_page_cache.py -v`
Expected: FAIL (`ModuleNotFoundError: No module named 'kernel.gateway.page_cache'`).

- [ ] **Step 3: Implement `kernel/gateway/__init__.py` and `kernel/gateway/page_cache.py`**

Check image dimensions via Pillow header inspection (`Image.open`, read `img.size` before `.load()` / `convert("RGB")`, setting `Image.MAX_IMAGE_PIXELS = None` only after enforcing `max_megapixels` and `max_edge_px`) so 30 MP bombs are rejected before pixel allocation. Guard `OrderedDict` with `threading.Lock`.

- [ ] **Step 4: Run tests to verify pass**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_page_cache.py -v`
Expected: PASS (3 passed).

- [ ] **Step 5: Commit**

```bash
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic add kernel/gateway/__init__.py kernel/gateway/page_cache.py tests/test_page_cache.py
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic commit -m "feat(gateway): add bounded LRU/TTL PageCache with image limit guards"
```

---

### Task 2: Bounded ONNX Runtime CUDA Session Manager

**Files:**
- Create: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\kernel\gateway\ort_runtime.py`
- Test: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_ort_runtime.py`

**Interfaces:**
- Consumes: `onnxruntime` (injected/imported lazily so CPU tests pass without CUDA), `urllib`/`huggingface_hub`.
- Produces:
  - `build_cuda_provider_options(device_id: int = 0, gpu_mem_limit_mb: int = 5120) -> dict`
  - `class OrtSessionManager(model_dir: Path, device_id: int = 0, gpu_mem_limit_mb: int = 5120, ort_module=None)`
  - Methods: `ensure_file(url: str, filename: str, hf_token: str = "") -> Path`, `get_session(key: str, onnx_path: Path) -> Any`, `close_all() -> None`.

- [ ] **Step 1: Write failing tests in `tests/test_ort_runtime.py`**

```python
from pathlib import Path
from kernel.gateway.ort_runtime import build_cuda_provider_options, OrtSessionManager

def test_cuda_provider_options_pin_vram_cap_and_heuristic_cudnn():
    opts = build_cuda_provider_options(device_id=0, gpu_mem_limit_mb=5120)
    assert opts["device_id"] == 0
    assert opts["gpu_mem_limit"] == 5120 * 1024 * 1024
    assert opts["arena_extend_strategy"] == "kSameAsRequested"
    assert opts["cudnn_conv_algo_search"] == "HEURISTIC"

def test_session_manager_caches_and_prefers_cuda_when_available(tmp_path: Path):
    calls = []
    class FakeOrt:
        @staticmethod
        def get_available_providers():
            return ["CUDAExecutionProvider", "CPUExecutionProvider"]
        @staticmethod
        def InferenceSession(path, providers=None, provider_options=None):
            calls.append((path, providers, provider_options))
            return object()

    mgr = OrtSessionManager(tmp_path, gpu_mem_limit_mb=4096, ort_module=FakeOrt)
    f = tmp_path / "m.onnx"
    f.write_bytes(b"fake")
    s1 = mgr.get_session("k", f)
    s2 = mgr.get_session("k", f)
    assert s1 is s2 and len(calls) == 1
    assert calls[0][1][0] == "CUDAExecutionProvider"
    assert calls[0][2][0]["gpu_mem_limit"] == 4096 * 1024 * 1024
```

- [ ] **Step 2: Run pytest to verify failure**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_ort_runtime.py -v`
Expected: FAIL (`ModuleNotFoundError`).

- [ ] **Step 3: Implement `kernel/gateway/ort_runtime.py`**

Include atomic temp-file download in `ensure_file` and clean fallback to `["CPUExecutionProvider"]` when `CUDAExecutionProvider` is not in `ort.get_available_providers()`.

- [ ] **Step 4: Run tests to verify pass**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_ort_runtime.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic add kernel/gateway/ort_runtime.py tests/test_ort_runtime.py
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic commit -m "feat(gateway): add VRAM-capped OrtSessionManager for GPU 0"
```

---

### Task 3: Remote PaddleOCR ONNX Runner (`vision_ocr.py`)

**Files:**
- Create: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\kernel\gateway\vision_ocr.py`
- Test: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_vision_ocr.py`

**Interfaces:**
- Consumes: `OrtSessionManager` (Task 2), `GatewayError` (Task 1).
- Produces:
  - `DEFAULT_OCR_MODELS: dict[str, dict]` (URLs matching `d:\KomaFlow\src\offscreen\engines\ocr\ocrRegistry.ts` for `v6-manga`, `v6-small`, `v5-server`, including per-tier `detection_threshold`, `unclip_ratio`, `box_threshold`)
  - `compute_tall_strip_windows(height: int, width: int) -> list[tuple[int, int]]` (returns `[(0, height)]` when `height / width <= 2.5`, else overlapping 1D vertical tiles)
  - `class PaddleOcrRunner(session_mgr: OrtSessionManager, models_cfg: dict[str, dict])`
  - Methods: `list_models() -> list[dict]`, `recognize(rgb: np.ndarray, model_id: str, source_lang: str | None = None) -> list[dict]` (returns raw unmerged lines `[{"text", "score", "detectionScore", "polygon": [{"x","y"}x4]}]`).

- [ ] **Step 1: Write failing tests in `tests/test_vision_ocr.py`**

```python
import numpy as np
import pytest
from kernel.gateway.page_cache import GatewayError
from kernel.gateway.vision_ocr import (
    compute_tall_strip_windows,
    decode_ctc_greedy,
    dedupe_strip_lines,
    PaddleOcrRunner,
)

def test_tall_strip_windows_splits_only_when_aspect_exceeds_2_5():
    assert compute_tall_strip_windows(1600, 1000) == [(0, 1600)]
    wins = compute_tall_strip_windows(10000, 800)
    assert len(wins) >= 5
    assert wins[0][0] == 0 and wins[-1][1] == 10000
    assert all(wins[i][1] > wins[i + 1][0] for i in range(len(wins) - 1))

def test_ctc_greedy_decode_collapses_repeats_and_blanks():
    # blank=0, dict=['', 'A', 'B'] -> logits for [1, 1, 0, 1, 2] => "AAB"
    logits = np.full((1, 5, 3), -10.0, dtype=np.float32)
    for t, idx in enumerate([1, 1, 0, 1, 2]):
        logits[0, t, idx] = 10.0
    text, score = decode_ctc_greedy(logits[0], ["", "A", "B"])
    assert text == "AAB" and score > 0.99

def test_dedupe_strip_lines_removes_overlap_duplicates():
    a = {"text": "HELLO", "score": 0.95, "detectionScore": 0.9,
         "polygon": [{"x": 10, "y": 1000}, {"x": 110, "y": 1000}, {"x": 110, "y": 1040}, {"x": 10, "y": 1040}]}
    b = {"text": "HELLO", "score": 0.80, "detectionScore": 0.85,
         "polygon": [{"x": 12, "y": 1002}, {"x": 108, "y": 1002}, {"x": 108, "y": 1038}, {"x": 12, "y": 1038}]}
    kept = dedupe_strip_lines([a, b])
    assert len(kept) == 1 and kept[0]["score"] == 0.95

def test_unknown_model_raises_model_not_found():
    runner = PaddleOcrRunner(session_mgr=None, models_cfg={})
    with pytest.raises(GatewayError) as exc:
        runner.recognize(np.zeros((64, 64, 3), dtype=np.uint8), "missing")
    assert (exc.value.status_code, exc.value.code) == (404, "MODEL_NOT_FOUND")
```

- [ ] **Step 2: Run pytest to verify failure**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_vision_ocr.py -v`
Expected: FAIL.

- [ ] **Step 3: Implement `kernel/gateway/vision_ocr.py`**

Use OpenCV (`cv2.findContours`, `cv2.minAreaRect`, polygon unclip via `pyclipper` or pure-NumPy miter offset matching `extractPolygons.ts`, perspective warp crop for CRNN, auto-rotate vertical crops `h / w >= 1.5` by 90° CCW matching PaddleOCR convention). Return `[]` cleanly when DBNet finds zero contours.

- [ ] **Step 4: Run tests to verify pass**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_vision_ocr.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic add kernel/gateway/vision_ocr.py tests/test_vision_ocr.py
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic commit -m "feat(gateway): add PaddleOcrRunner with tall-strip tiling and CTC decode"
```

---

### Task 4: Remote YOLO11n Bubble Segmentation Runner (`vision_bubble.py`)

**Files:**
- Create: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\kernel\gateway\vision_bubble.py`
- Test: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_vision_bubble.py`

**Interfaces:**
- Consumes: `OrtSessionManager` (Task 2), `GatewayError` (Task 1), `compute_tall_strip_windows` (Task 3).
- Produces:
  - `DEFAULT_BUBBLE_MODELS: dict[str, dict]` (`yolo11n` pointing to `manga109_segmentation_bubble_1024.onnx`, `input_size=1024`, `mask_grid_size=256`)
  - `pack_binary_proto_mask(mask_2d: np.ndarray, gx: int, gy: int) -> dict` -> `{"gx", "gy", "gw", "gh", "bitsBase64"}` (MSB-first bit-packing matching `np.packbits(..., bitorder="big")`)
  - `unpack_binary_proto_mask(payload: dict) -> np.ndarray` (helper used by tests & parity check)
  - `class YoloBubbleRunner(session_mgr: OrtSessionManager, models_cfg: dict[str, dict])`
  - Methods: `list_models() -> list[dict]`, `detect(rgb: np.ndarray, model_id: str) -> dict` -> `{"maskGridSize": 256, "bubbles": [{"x", "y", "w", "h", "score", "protoMask": {"gx", "gy", "gw", "gh", "bitsBase64"}}]}`.

- [ ] **Step 1: Write failing tests in `tests/test_vision_bubble.py`**

```python
import numpy as np
import pytest
from kernel.gateway.page_cache import GatewayError
from kernel.gateway.vision_bubble import (
    pack_binary_proto_mask,
    unpack_binary_proto_mask,
    YoloBubbleRunner,
)

def test_pack_unpack_binary_proto_mask_exact_roundtrip():
    mask = np.zeros((13, 19), dtype=np.uint8)
    mask[2:10, 3:15] = 1
    mask[0, 0] = 1
    mask[12, 18] = 1
    packed = pack_binary_proto_mask(mask, gx=40, gy=12)
    assert packed["gx"] == 40 and packed["gy"] == 12
    assert packed["gw"] == 19 and packed["gh"] == 13
    assert len(packed["bitsBase64"]) < 100
    restored = unpack_binary_proto_mask(packed)
    assert np.array_equal(restored, mask)

def test_unknown_bubble_model_raises_404():
    runner = YoloBubbleRunner(session_mgr=None, models_cfg={})
    with pytest.raises(GatewayError) as exc:
        runner.detect(np.zeros((64, 64, 3), dtype=np.uint8), "nope")
    assert (exc.value.status_code, exc.value.code) == (404, "MODEL_NOT_FOUND")
```

- [ ] **Step 2: Run pytest to verify failure**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_vision_bubble.py -v`
Expected: FAIL.

- [ ] **Step 3: Implement `kernel/gateway/vision_bubble.py`**

Match `NeuralBubbleDetector.ts` preprocessing (`1024x1024` RGB `[0, 1]` planar NCHW), YOLO11-seg NMS + 32 mask coefficient linear combination against `32 x 256 x 256` prototype tensor, sigmoid `> 0.5` cropped to `(px1, py1, pw, ph)` inside the 256×256 grid, and bit-pack via `np.packbits(..., bitorder="big")`. For tall strips (`h/w > 2.5`), slice vertically, map boxes to full-page coordinates, and project each tile's mask into the full-page 256-grid coordinates (or include optional `tileY`/`tileH` when finer resolution is needed; keeping `gx, gy, gw, gh` normalized to `maskGridSize=256`).

- [ ] **Step 4: Run tests to verify pass**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_vision_bubble.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic add kernel/gateway/vision_bubble.py tests/test_vision_bubble.py
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic commit -m "feat(gateway): add YoloBubbleRunner with bit-packed 256-grid protoMasks"
```

---

### Task 5: Remote LaMa Manga 64px-Patch Inpaint Runner (`vision_inpaint.py`)

**Files:**
- Create: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\kernel\gateway\vision_inpaint.py`
- Test: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_vision_inpaint.py`

**Interfaces:**
- Consumes: `OrtSessionManager` (Task 2), `GatewayError` (Task 1).
- Produces:
  - `DEFAULT_INPAINT_MODELS: dict[str, dict]` (`lama-manga` pointing to `lama-manga-dynamic.onnx`)
  - `plan_inpaint_patches(polygons: list[list[dict]], img_w: int, img_h: int, pad: int = 24, bucket: int = 64) -> list[dict]` -> `[{"x", "y", "w", "h", "polygons": [...]}]` (snapped to 64px multiples within image bounds, matching `LamaMangaInpaintEngine.ts`)
  - `rasterize_polygon_mask(polygons: list[list[dict]], w: int, h: int, offset_x: int, offset_y: int, stroke_px: int = 4) -> np.ndarray` (`H x W uint8` `{0, 255}`, filled polygon + `>=4px` circular dilation)
  - `class LamaInpaintRunner(session_mgr: OrtSessionManager, models_cfg: dict[str, dict])`
  - Methods:
    - `list_models() -> list[dict]`
    - `inpaint_page(rgb: np.ndarray, polygons: list[list[dict]], model_id: str, response_format: str = "webp", quality: int = 92) -> list[dict]` -> `[{"x", "y", "w", "h", "mime", "dataBase64"}]` (returns `[]` immediately when `polygons` is empty)
    - `inpaint_patches(crops: list[tuple[np.ndarray, dict]], model_id: str, response_format: str = "webp", quality: int = 92) -> list[dict]`
    - `inpaint_mask(crop_rgb: np.ndarray, mask_gray: np.ndarray, model_id: str, response_format: str = "png", quality: int = 92) -> dict` -> `{"mime", "dataBase64"}`.

- [ ] **Step 1: Write failing tests in `tests/test_vision_inpaint.py`**

```python
import numpy as np
from kernel.gateway.vision_inpaint import (
    plan_inpaint_patches,
    rasterize_polygon_mask,
    LamaInpaintRunner,
)

def test_plan_inpaint_patches_merges_nearby_and_snaps_64px():
    p1 = [{"x": 100, "y": 100}, {"x": 140, "y": 100}, {"x": 140, "y": 130}, {"x": 100, "y": 130}]
    p2 = [{"x": 150, "y": 110}, {"x": 180, "y": 110}, {"x": 180, "y": 140}, {"x": 150, "y": 140}]
    p3 = [{"x": 600, "y": 700}, {"x": 660, "y": 700}, {"x": 660, "y": 740}, {"x": 600, "y": 740}]
    patches = plan_inpaint_patches([p1, p2, p3], img_w=1000, img_h=1000)
    assert len(patches) == 2
    for patch in patches:
        assert patch["w"] % 64 == 0 and patch["h"] % 64 == 0
        assert 0 <= patch["x"] and patch["x"] + patch["w"] <= 1000

def test_rasterize_polygon_mask_applies_at_least_4px_dilation():
    poly = [{"x": 20, "y": 20}, {"x": 30, "y": 20}, {"x": 30, "y": 30}, {"x": 20, "y": 30}]
    mask = rasterize_polygon_mask([poly], w=64, h=64, offset_x=0, offset_y=0, stroke_px=4)
    assert mask[25, 25] == 255
    assert mask[17, 25] == 255  # dilated outside raw edge
    assert mask[0, 0] == 0

def test_inpaint_page_empty_polygons_returns_empty_without_session():
    runner = LamaInpaintRunner(session_mgr=None, models_cfg={"lama-manga": {"name": "LaMa", "url": ""}})
    assert runner.inpaint_page(np.zeros((128, 128, 3), dtype=np.uint8), [], "lama-manga") == []
```

- [ ] **Step 2: Run pytest to verify failure**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_vision_inpaint.py -v`
Expected: FAIL.

- [ ] **Step 3: Implement `kernel/gateway/vision_inpaint.py`**

Normalize patch RGB `[0, 1]` NCHW float32 + binary mask `{0.0, 1.0}` `[1, 1, H, W]`, run dynamic LaMa ONNX session, clamp output `[0, 1]` -> `* 255` uint8 (handles both `[0, 1]` and `[0, 255]` output ranges defensively if max > 2.0), encode each patch to WebP/PNG base64.

- [ ] **Step 4: Run tests to verify pass**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_vision_inpaint.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic add kernel/gateway/vision_inpaint.py tests/test_vision_inpaint.py
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic commit -m "feat(gateway): add LamaInpaintRunner with 64px patch bucketing"
```

---

### Task 6: FastAPI Gateway App & `/v1/*` Reverse Proxy (`app.py`)

**Files:**
- Create: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\kernel\gateway\app.py`
- Test: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_gateway_app.py`

**Interfaces:**
- Consumes: `PageCache`, `GatewayError` (Task 1), `PaddleOcrRunner` (Task 3), `YoloBubbleRunner` (Task 4), `LamaInpaintRunner` (Task 5).
- Produces:
  - `create_gateway_app(cfg: dict, page_cache: PageCache, ocr_runner, bubble_runner, inpaint_runner, llama_base_url: str = "http://127.0.0.1:8081") -> FastAPI`
  - Endpoints:
    - `GET /api/v1/capabilities`
    - `GET /api/v1/health`
    - `POST /api/v1/pages`, `DELETE /api/v1/pages/{image_id}`
    - `POST /api/v1/ocr` (JSON `{imageId, model, sourceLang?}` OR multipart `image` + `meta`)
    - `POST /api/v1/bubble` (JSON `{imageId, model}` OR multipart `image` + `meta`)
    - `POST /api/v1/inpaint` (JSON cached page), `POST /api/v1/inpaint/patches` (multipart), `POST /api/v1/inpaint/mask` (multipart Studio brush)
    - `ANY /v1/{path:path}` + `GET /props` + `GET /health` proxied transparently (including SSE streaming) to `llama_base_url`.

- [ ] **Step 1: Write failing tests in `tests/test_gateway_app.py`**

```python
import io, json
from fastapi.testclient import TestClient
from PIL import Image
from kernel.gateway.page_cache import PageCache
from kernel.gateway.app import create_gateway_app

class StubOcr:
    def list_models(self): return [{"id": "v6-manga", "name": "OCR", "tag": "CUDA"}]
    def recognize(self, rgb, model_id, source_lang=None):
        return [{"text": "Hi", "score": 0.9, "detectionScore": 0.9,
                 "polygon": [{"x": 10, "y": 10}, {"x": 50, "y": 10}, {"x": 50, "y": 30}, {"x": 10, "y": 30}]}]

class StubBubble:
    def list_models(self): return [{"id": "yolo11n", "name": "YOLO", "tag": "CUDA"}]
    def detect(self, rgb, model_id):
        return {"maskGridSize": 256, "bubbles": []}

class StubInpaint:
    def list_models(self): return [{"id": "lama-manga", "name": "LaMa", "tag": "CUDA"}]
    def inpaint_page(self, rgb, polygons, model_id, response_format="webp", quality=92):
        return [{"x": 0, "y": 0, "w": 64, "h": 64, "mime": "image/webp", "dataBase64": "AA=="}]
    def inpaint_patches(self, crops, model_id, response_format="webp", quality=92):
        return [{"x": 0, "y": 0, "w": 64, "h": 64, "mime": "image/webp", "dataBase64": "AA=="}]
    def inpaint_mask(self, rgb, mask, model_id, response_format="png", quality=92):
        return {"mime": "image/png", "dataBase64": "AA=="}

def _png(w=64, h=64):
    b = io.BytesIO()
    Image.new("RGB", (w, h), (255, 255, 255)).save(b, format="PNG")
    return b.getvalue()

def _make_client():
    app = create_gateway_app(
        cfg={"api_key": "secret-123", "model_name": "gemma-4-26B-A4B-heretic", "context_size": 32768},
        page_cache=PageCache(), ocr_runner=StubOcr(), bubble_runner=StubBubble(), inpaint_runner=StubInpaint(),
    )
    return TestClient(app)

def test_auth_rejects_missing_and_allows_options_preflight():
    client = _make_client()
    assert client.get("/api/v1/capabilities").status_code == 401
    opt = client.options("/api/v1/capabilities", headers={"Origin": "chrome-extension://abc", "Access-Control-Request-Method": "GET"})
    assert opt.status_code == 200
    ok = client.get("/api/v1/capabilities", headers={"Authorization": "Bearer secret-123"})
    assert ok.status_code == 200
    body = ok.json()
    assert body["protocolVersion"] == 1
    assert body["maxImageMegapixels"] == 25 and body["maxImageEdgePx"] == 32768
    assert body["translate"][0]["outputMode"] == "json-schema"

def test_single_upload_ocr_then_cached_bubble_and_inpaint_then_delete():
    client = _make_client()
    hdr = {"Authorization": "Bearer secret-123"}
    r_ocr = client.post("/api/v1/ocr", headers=hdr,
                        files={"image": ("p.png", _png(), "image/png")},
                        data={"meta": json.dumps({"model": "v6-manga", "cacheImage": True})})
    assert r_ocr.status_code == 200
    image_id = r_ocr.json()["imageId"]
    assert image_id.startswith("pg_")
    assert client.post("/api/v1/bubble", headers=hdr, json={"imageId": image_id, "model": "yolo11n"}).status_code == 200
    r_inp = client.post("/api/v1/inpaint", headers=hdr, json={"imageId": image_id, "model": "lama-manga", "polygons": []})
    assert r_inp.status_code == 200
    assert client.delete(f"/api/v1/pages/{image_id}", headers=hdr).status_code == 204
    expired = client.post("/api/v1/bubble", headers=hdr, json={"imageId": image_id, "model": "yolo11n"})
    assert expired.status_code == 404 and expired.json()["error"]["code"] == "IMAGE_EXPIRED"
```

- [ ] **Step 2: Run pytest to verify failure**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_gateway_app.py -v`
Expected: FAIL.

- [ ] **Step 3: Implement `kernel/gateway/app.py`**

Wrap vision calls in `asyncio.Lock` + `asyncio.to_thread(...)` so the event loop stays responsive to `/v1/*` LLM streaming while GPU 0 runs ONNX. Proxy `/v1/*` with `httpx.AsyncClient` streaming response and forward `Authorization` header cleanly. Register global `GatewayError` exception handler returning `{ "error": { "code", "message" } }`.

- [ ] **Step 4: Run tests to verify pass**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_gateway_app.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic add kernel/gateway/app.py tests/test_gateway_app.py
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic commit -m "feat(gateway): add FastAPI Vision+LLM gateway and /v1 reverse proxy"
```

---

### Task 7: Kaggle Kernel & `launch.py` Single-Script Bundle Integration

**Files:**
- Modify: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\kernel\serve_gemma4_26b_a4b.py:32-85,450-691`
- Modify: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\launch.py:220-290`
- Test: `D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_launcher_bundle.py`

**Interfaces:**
- Consumes: `kernel/gateway/*` (Tasks 1–6).
- Produces:
  - `DEFAULTS` additions in `serve_gemma4_26b_a4b.py`: `enable_vision_gateway=True`, `llama_internal_port=8081`, `tensor_split="0.35,0.65"`, `vision_gpu_mem_limit_mb=5120`, `page_cache_max_items=16`, `page_cache_ttl_sec=120`, `max_image_megapixels=25`, `max_image_edge_px=32768`, `vision_models={...}`
  - `pack_gateway_bundle(gateway_dir: Path) -> str` (base64 gzip tar) in `launch.py` and `unpack_gateway_bundle(bundle_b64: str, target_dir: Path) -> Path` in `serve_gemma4_26b_a4b.py`
  - CLI flags in `launch.py serve`: `--no-vision-gateway`, `--tensor-split`.

- [ ] **Step 1: Write failing test in `tests/test_launcher_bundle.py`**

```python
import importlib, sys
from pathlib import Path
from launch import pack_gateway_bundle
from kernel.serve_gemma4_26b_a4b import unpack_gateway_bundle, build_server_cmd, CFG

def test_gateway_bundle_roundtrip_imports_cleanly(tmp_path: Path):
    gw_dir = Path(r"D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\kernel\gateway")
    b64 = pack_gateway_bundle(gw_dir)
    extracted = unpack_gateway_bundle(b64, tmp_path)
    assert (extracted / "kernel" / "gateway" / "app.py").exists()
    sys.path.insert(0, str(extracted))
    try:
        mod = importlib.import_module("kernel.gateway.page_cache")
        assert hasattr(mod, "PageCache")
    finally:
        sys.path.remove(str(extracted))

def test_build_server_cmd_uses_internal_port_and_tensor_split_when_gateway_enabled(tmp_path: Path):
    old = dict(CFG)
    try:
        CFG.update({"enable_vision_gateway": True, "port": 8080, "llama_internal_port": 8081, "tensor_split": "0.35,0.65"})
        cmd = build_server_cmd(tmp_path / "llama-server", tmp_path / "m.gguf", "--port --tensor-split --split-mode")
        assert "--port" in cmd and cmd[cmd.index("--port") + 1] == "8081"
        assert "--tensor-split" in cmd and cmd[cmd.index("--tensor-split") + 1] == "0.35,0.65"
    finally:
        CFG.clear(); CFG.update(old)
```

- [ ] **Step 2: Run pytest to verify failure**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests\test_launcher_bundle.py -v`
Expected: FAIL.

- [ ] **Step 3: Wire `serve_gemma4_26b_a4b.py` and `launch.py`**

In `serve_gemma4_26b_a4b.py`:
- When `enable_vision_gateway=True`: launch `llama-server` on `CFG["llama_internal_port"]` (`8081`) with `--tensor-split 0.35,0.65`, wait for `wait_for_server_ready(8081)`, install/verify gateway Python deps, unpack `GATEWAY_BUNDLE_B64`, launch `uvicorn` on `127.0.0.1:8080` with `CUDA_VISIBLE_DEVICES=0`, wait for `GET http://127.0.0.1:8080/api/v1/health`, then start `cloudflared` (unchanged: Named Tunnel token hits `8080` automatically, Quick Tunnel hits `8080`). Terminate `gateway_proc` in `cleanup()` and monitor it in the keepalive loop.
- When `enable_vision_gateway=False`: launch `llama-server` directly on `CFG["port"]` (`8080`) with default 50/50 split.

In `launch.py`:
- Inject `GATEWAY_BUNDLE_B64` alongside `CFG` when pushing `serve_gemma4_26b_a4b.py`. Add `--no-vision-gateway` and `--tensor-split` flags to `serve` subcommand.

- [ ] **Step 4: Run full Kaggle gateway pytest suite**

Run: `pytest D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic\tests -v`
Expected: PASS (all tests green).

- [ ] **Step 5: Commit**

```bash
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic add kernel/serve_gemma4_26b_a4b.py launch.py tests/test_launcher_bundle.py
git -C D:\Kaggle_Lab\kaggle\gemma4_26b_a4b_heretic commit -m "feat(kaggle): integrate port-8080 vision gateway and single-script bundle"
```
