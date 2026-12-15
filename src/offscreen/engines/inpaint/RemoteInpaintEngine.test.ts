import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasMaskPatchCapability,
  RemoteInpaintEngine,
} from './RemoteInpaintEngine';
import {
  RemoteServerClient,
  RemoteServerError,
} from '../../services/RemoteServerClient';
import type { RemoteEndpointConfig } from '../../services/RemoteServerClient';
import type { RemotePageSession } from '../../services/RemotePageSession';

/** Server endpoint used by every case. */
const CONFIG: RemoteEndpointConfig = {
  serverId: 's1',
  serverName: 'Kaggle T4',
  baseUrl: 'https://gpu.example.dev',
  apiKey: 'secret',
  modelId: 'lama-manga',
  supportsPageCache: true,
};

/** Text polygon used by the patch planner. */
const POLYGON = [
  { x: 40, y: 40 },
  { x: 120, y: 40 },
  { x: 120, y: 120 },
  { x: 40, y: 120 },
];

/** Text polygon whose padded crop does not fill a whole 64px bucket. */
const PADDED_POLYGON = [
  { x: 40, y: 40 },
  { x: 100, y: 40 },
  { x: 100, y: 100 },
  { x: 40, y: 100 },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Builds a minimal page-session double.
 *
 * @param imageId - Cached page ID, or undefined for the patch-only path.
 * @returns A session-shaped object accepted by the engine constructor.
 */
function createSession(imageId: string | undefined): RemotePageSession {
  return {
    getImageId: vi.fn().mockReturnValue(imageId),
    shouldCacheImage: vi.fn().mockReturnValue(true),
    setImageId: vi.fn(),
    getUploadBlob: vi.fn(),
    withCachedImageRetry: vi.fn(
      (_serverId: string, run: (activeImageId: string) => Promise<unknown>) =>
        run(imageId as string),
    ),
  } as unknown as RemotePageSession;
}

/**
 * Builds a transport double around the three inpaint mocks.
 *
 * @param overrides - Inpaint methods to replace for one case.
 * @returns A client-shaped object accepted by the engine constructor.
 */
function createClient(
  overrides: Partial<{
    runInpaintCached: ReturnType<typeof vi.fn>;
    runInpaintPatches: ReturnType<typeof vi.fn>;
    runInpaintMask: ReturnType<typeof vi.fn>;
  }> = {},
): RemoteServerClient {
  return {
    runInpaintCached: vi.fn().mockResolvedValue({ patches: [] }),
    runInpaintPatches: vi.fn().mockResolvedValue({ patches: [] }),
    runInpaintMask: vi.fn(),
    ...overrides,
  } as unknown as RemoteServerClient;
}

/**
 * Installs just enough canvas support for real patch cropping in jsdom.
 *
 * Each new canvas becomes the decoded size returned by the next `createImageBitmap` call, which
 * lets the remote encoder validate the cropped patch dimensions.
 */
function stubPatchCanvas(
  pageWidth = 200,
  pageHeight = 200,
  patchWidth = 128,
  patchHeight = 128,
): Array<{ width: number; height: number; draws: unknown[][] }> {
  const encoded = { width: patchWidth, height: patchHeight };
  const canvases: Array<{ width: number; height: number; draws: unknown[][] }> = [];

  class FakeOffscreenCanvas {
    width: number;
    height: number;
    draws: unknown[][] = [];

    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      canvases.push(this);
    }

    getContext() {
      return {
        clearRect: vi.fn(),
        drawImage: (...args: unknown[]) => {
          this.draws.push(args);
        },
      };
    }

    convertToBlob(options: { type: string }) {
      encoded.width = this.width;
      encoded.height = this.height;
      return Promise.resolve(new Blob(['encoded'], { type: options.type }));
    }
  }

  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn().mockImplementation(async (blob: Blob) => {
      if (!blob.type) {
        return { width: pageWidth, height: pageHeight, close: vi.fn() };
      }
      return { width: encoded.width, height: encoded.height, close: vi.fn() };
    }),
  );
  return canvases;
}

describe('RemoteInpaintEngine', () => {
  it('uses runInpaintCached when a session imageId exists', async () => {
    stubPatchCanvas();
    const runInpaintCached = vi.fn().mockResolvedValue({ patches: [] });
    const runInpaintPatches = vi.fn();
    const session = createSession('pg_1');
    const engine = new RemoteInpaintEngine(
      CONFIG,
      session,
      createClient({ runInpaintCached, runInpaintPatches }),
    );
    const source = new ArrayBuffer(8);

    await expect(engine.inpaint(source, [POLYGON])).rejects.toMatchObject({
      name: 'RemoteServerError',
      code: 'INVALID_RESPONSE',
    });

    expect(runInpaintCached).toHaveBeenCalledWith(CONFIG, {
      imageId: 'pg_1',
      polygons: [POLYGON],
    });
    expect(session.withCachedImageRetry).toHaveBeenCalledWith('s1', expect.any(Function));
    expect(runInpaintPatches).not.toHaveBeenCalled();
  });

  it('crops 64px-bucket patches when no imageId is cached', async () => {
    stubPatchCanvas();
    const runInpaintCached = vi.fn();
    const runInpaintPatches = vi.fn().mockResolvedValue({ patches: [] });
    const engine = new RemoteInpaintEngine(
      CONFIG,
      createSession(undefined),
      createClient({ runInpaintCached, runInpaintPatches }),
    );
    const source = new ArrayBuffer(8);

    await expect(engine.inpaint(source, [POLYGON])).rejects.toMatchObject({
      name: 'RemoteServerError',
      code: 'INVALID_RESPONSE',
    });

    expect(runInpaintCached).not.toHaveBeenCalled();
    expect(runInpaintPatches).toHaveBeenCalledTimes(1);
    const request = runInpaintPatches.mock.calls[0][1] as {
      patches: Array<{
        x: number;
        y: number;
        w: number;
        h: number;
        polygons: { x: number; y: number }[][];
        image: Blob;
      }>;
    };
    expect(request.patches).toHaveLength(1);
    expect(request.patches[0]).toMatchObject({
      x: 16,
      y: 16,
      w: 128,
      h: 128,
      polygons: [
        [
          { x: 24, y: 24 },
          { x: 104, y: 24 },
          { x: 104, y: 104 },
          { x: 24, y: 104 },
        ],
      ],
    });
    expect(request.patches[0].image).toBeInstanceOf(Blob);
  });

  it('composites only the true patch region so snapped padding never overwrites artwork', async () => {
    const canvases = stubPatchCanvas();
    const runInpaintPatches = vi.fn().mockImplementation(
      async (
        _config: RemoteEndpointConfig,
        request: { patches: Array<{ x: number; y: number; w: number; h: number }> },
      ) => ({
        patches: request.patches.map((patch) => ({
          x: patch.x,
          y: patch.y,
          w: patch.w,
          h: patch.h,
          mime: 'image/png',
          dataBase64: btoa('cleaned'),
        })),
      }),
    );
    const engine = new RemoteInpaintEngine(
      CONFIG,
      createSession(undefined),
      createClient({ runInpaintPatches }),
    );

    await engine.inpaint(new ArrayBuffer(8), [PADDED_POLYGON]);

    const compositeCanvas = canvases.find(
      (canvas) => canvas.width === 200 && canvas.height === 200,
    );
    expect(compositeCanvas).toBeDefined();
    // Source 108x108 from the returned 128x128 snapshot; the 20px transparent padding is ignored.
    expect(compositeCanvas?.draws.at(-1)).toEqual([
      expect.anything(),
      0,
      0,
      108,
      108,
      16,
      16,
      108,
      108,
    ]);
  });

  it('clamps cached-mode patch rectangles to the source canvas bounds', async () => {
    const canvases = stubPatchCanvas();
    const runInpaintCached = vi.fn().mockResolvedValue({
      patches: [
        {
          x: 190,
          y: 190,
          w: 128,
          h: 128,
          mime: 'image/png',
          dataBase64: btoa('cleaned'),
        },
      ],
    });
    const engine = new RemoteInpaintEngine(
      CONFIG,
      createSession('pg_1'),
      createClient({ runInpaintCached }),
    );

    await engine.inpaint(new ArrayBuffer(8), [POLYGON]);

    const compositeCanvas = canvases.find(
      (canvas) => canvas.width === 200 && canvas.height === 200,
    );
    expect(compositeCanvas?.draws.at(-1)).toEqual([
      expect.anything(),
      0,
      0,
      10,
      10,
      190,
      190,
      10,
      10,
    ]);
  });

  it('rejects an empty patch list for a non-empty text mask', async () => {
    stubPatchCanvas();
    const engine = new RemoteInpaintEngine(
      CONFIG,
      createSession(undefined),
      createClient(),
    );

    await expect(engine.inpaint(new ArrayBuffer(8), [POLYGON])).rejects.toMatchObject({
      name: 'RemoteServerError',
      code: 'INVALID_RESPONSE',
      serverName: CONFIG.serverName,
      message: expect.stringContaining('returned no inpaint patches'),
    });
  });

  it('rejects an inpaint patch without pixel data at the response boundary', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        patches: [{ x: 16, y: 16, w: 128, h: 128, mime: 'image/png', dataBase64: '' }],
      }),
    });
    const client = new RemoteServerClient(fetchImpl as unknown as typeof fetch);

    await expect(
      client.runInpaintCached(CONFIG, { imageId: 'pg_1', polygons: [POLYGON] }),
    ).rejects.toMatchObject({
      name: 'RemoteServerError',
      code: 'INVALID_RESPONSE',
      serverName: CONFIG.serverName,
    });
  });

  it('skips HTTP entirely when maskPolygons is empty', async () => {
    const runInpaintCached = vi.fn();
    const runInpaintPatches = vi.fn();
    const engine = new RemoteInpaintEngine(
      CONFIG,
      createSession('pg_1'),
      createClient({ runInpaintCached, runInpaintPatches }),
    );
    const source = new ArrayBuffer(8);

    await expect(engine.inpaint(source, [])).resolves.toBe(source);

    expect(runInpaintCached).not.toHaveBeenCalled();
    expect(runInpaintPatches).not.toHaveBeenCalled();
  });

  it('propagates RemoteServerError unchanged', async () => {
    const error = new RemoteServerError('inpaint model failed', {
      code: 'UPSTREAM_UNAVAILABLE',
      httpStatus: 500,
      serverName: CONFIG.serverName,
    });
    const runInpaintCached = vi.fn().mockRejectedValue(error);
    const engine = new RemoteInpaintEngine(
      CONFIG,
      createSession('pg_1'),
      createClient({ runInpaintCached }),
    );

    await expect(engine.inpaint(new ArrayBuffer(8), [POLYGON])).rejects.toBe(error);
  });

  it('exposes the mask-patch capability without instanceof downcasting', async () => {
    const runInpaintMask = vi.fn().mockResolvedValue({
      mime: 'image/png',
      dataBase64: btoa('abc'),
    });
    const engine = new RemoteInpaintEngine(
      CONFIG,
      createSession(undefined),
      createClient({ runInpaintMask }),
    );

    expect(hasMaskPatchCapability(engine)).toBe(true);
    expect(hasMaskPatchCapability({})).toBe(false);

    const cleaned = await engine.inpaintMaskPatch(
      new Blob(['image']),
      new Blob(['mask']),
    );
    expect([...new Uint8Array(cleaned)]).toEqual([97, 98, 99]);
  });
});
