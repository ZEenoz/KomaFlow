import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RemotePageSession,
  type RemotePageSessionTransport,
  type RemoteVisionStage,
} from './RemotePageSession';
import {
  RemoteServerError,
  type RemoteEndpointConfig,
} from './RemoteServerClient';
import {
  assertRemoteImageWithinLimits,
  encodeRemoteUploadBlob,
  selectRemoteUploadMime,
} from '../utils/remoteImageEncoding';

/** Server name reused by the error assertions. */
const SERVER_NAME = 'Kaggle 2x T4';

/** Default page dimensions used by session tests. */
const PAGE_WIDTH = 800;

/** Default page height used by session tests. */
const PAGE_HEIGHT = 1_000;

/**
 * Builds one endpoint for a server with a configurable page-cache capability.
 *
 * @param supportsPageCache - Whether the server advertises `/api/v1/pages`.
 * @returns Endpoint config for the shared test server.
 */
function endpoint(supportsPageCache: boolean): RemoteEndpointConfig {
  return {
    serverId: 's1',
    serverName: SERVER_NAME,
    baseUrl: 'https://gpu.example.test',
    apiKey: 'test-key',
    modelId: 'v6-manga',
    supportsPageCache,
    maxImageMegapixels: 25,
    maxImageEdgePx: 32_768,
  };
}

/**
 * Builds stage IDs that all point at the shared test server.
 *
 * @returns Three remote vision stage IDs.
 */
function threeRemoteStages(): Record<RemoteVisionStage, string> {
  return {
    ocr: 'remote:s1:v6-manga',
    bubble: 'remote:s1:yolo11n',
    inpaint: 'remote:s1:lama-manga',
  };
}

/**
 * Creates the transport pair used by the session tests.
 *
 * @param uploads - Cache metadata returned by successive uploads.
 * @returns Transport plus the underlying mocks.
 */
function createTransport(uploads: Array<{ imageId: string }> = [{ imageId: 'pg_1' }]) {
  const uploadPage = vi.fn();
  for (const upload of uploads) {
    uploadPage.mockResolvedValueOnce({
      imageId: upload.imageId,
      width: PAGE_WIDTH,
      height: PAGE_HEIGHT,
    });
  }
  const deletePage = vi.fn().mockResolvedValue(undefined);
  const transport: RemotePageSessionTransport = { uploadPage, deletePage };
  return { transport, uploadPage, deletePage };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('remote image encoding', () => {
  it('uses WebP up to 16,383 px and JPEG above that edge', () => {
    expect(selectRemoteUploadMime(800, 16_383, true)).toBe('image/webp');
    expect(selectRemoteUploadMime(800, 16_384, true)).toBe('image/jpeg');
    expect(selectRemoteUploadMime(16_384, 800, true)).toBe('image/jpeg');
    expect(selectRemoteUploadMime(800, 1_000, false)).toBe('image/jpeg');
  });

  it('encodes a tall webtoon strip as JPEG without rescaling it', async () => {
    const requestedTypes: string[] = [];
    class FakeOffscreenCanvas {
      width: number;
      height: number;

      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }

      getContext() {
        return { drawImage: vi.fn() };
      }

      convertToBlob(options: { type: string }) {
        requestedTypes.push(options.type);
        return Promise.resolve(new Blob(['encoded'], { type: options.type }));
      }
    }
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
    const close = vi.fn();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn().mockResolvedValue({ width: 800, height: 16_384, close }),
    );

    const blob = await encodeRemoteUploadBlob(new ArrayBuffer(8), 800, 16_384);

    expect(requestedTypes).toEqual(['image/jpeg']);
    expect(blob.type).toBe('image/jpeg');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('guards megapixel and edge limits before upload', () => {
    expect(() =>
      assertRemoteImageWithinLimits(800, 20_000, SERVER_NAME, 25, 32_768),
    ).not.toThrow();

    expect(() =>
      assertRemoteImageWithinLimits(6_000, 5_000, SERVER_NAME, 25, 32_768),
    ).toThrow(
      expect.objectContaining({
        name: 'RemoteServerError',
        code: 'IMAGE_TOO_LARGE',
        serverName: SERVER_NAME,
      }),
    );
    expect(() =>
      assertRemoteImageWithinLimits(100, 40_000, SERVER_NAME, 25, 32_768),
    ).toThrow(/at most 25 MP and 32768 px/);
  });
});

describe('RemotePageSession', () => {
  it('never caches or deletes pages on a stateless server', async () => {
    const { transport, uploadPage, deletePage } = createTransport();
    const session = new RemotePageSession({
      endpoints: [endpoint(false)],
      visionEngineIds: threeRemoteStages(),
      image: new ArrayBuffer(8),
      width: PAGE_WIDTH,
      height: PAGE_HEIGHT,
      client: transport,
      encodeImage: vi.fn().mockResolvedValue(new Blob(['webp'], { type: 'image/webp' })),
    });

    expect(session.shouldCacheImage('s1')).toBe(false);

    session.setImageId('s1', 'pg_stray');
    expect(session.getImageId('s1')).toBeUndefined();

    await session.dispose();

    expect(uploadPage).not.toHaveBeenCalled();
    expect(deletePage).not.toHaveBeenCalled();
  });

  it('uploads once, retries an expired page once, and deletes the refreshed page on dispose', async () => {
    // The first cache key is seeded as if OCR had uploaded it; the retry upload returns the next one.
    const { transport, uploadPage, deletePage } = createTransport([{ imageId: 'pg_2' }]);
    const encodeImage = vi.fn().mockResolvedValue(new Blob(['webp'], { type: 'image/webp' }));
    const session = new RemotePageSession({
      endpoints: [endpoint(true)],
      visionEngineIds: threeRemoteStages(),
      image: new ArrayBuffer(8),
      width: PAGE_WIDTH,
      height: PAGE_HEIGHT,
      client: transport,
      encodeImage,
    });

    expect(session.shouldCacheImage('s1')).toBe(true);

    const firstBlob = await session.getUploadBlob('s1');
    const secondBlob = await session.getUploadBlob('s1');
    expect(secondBlob).toBe(firstBlob);
    expect(encodeImage).toHaveBeenCalledTimes(1);

    session.setImageId('s1', 'pg_1');
    const expired = new RemoteServerError('page expired', {
      code: 'IMAGE_EXPIRED',
      httpStatus: 404,
      serverName: SERVER_NAME,
    });
    const run = vi
      .fn<(imageId: string) => Promise<string>>()
      .mockRejectedValueOnce(expired)
      .mockResolvedValueOnce('cleaned');

    await expect(session.withCachedImageRetry('s1', run)).resolves.toBe('cleaned');

    expect(run).toHaveBeenNthCalledWith(1, 'pg_1');
    expect(run).toHaveBeenNthCalledWith(2, 'pg_2');
    expect(uploadPage).toHaveBeenCalledTimes(1);
    expect(uploadPage).toHaveBeenCalledWith(endpoint(true), firstBlob);
    expect(session.getImageId('s1')).toBe('pg_2');

    await session.dispose();

    expect(deletePage).toHaveBeenCalledTimes(1);
    expect(deletePage).toHaveBeenCalledWith(endpoint(true), 'pg_2');
  });

  it('reuses the cached page across stages instead of uploading again', async () => {
    const { transport, uploadPage } = createTransport();
    const session = new RemotePageSession({
      endpoints: [endpoint(true)],
      visionEngineIds: threeRemoteStages(),
      image: new ArrayBuffer(8),
      width: PAGE_WIDTH,
      height: PAGE_HEIGHT,
      client: transport,
      encodeImage: vi.fn().mockResolvedValue(new Blob(['webp'], { type: 'image/webp' })),
    });

    const runOcr = vi.fn().mockResolvedValue('ocr');
    const runBubble = vi.fn().mockResolvedValue('bubble');
    const runInpaint = vi.fn().mockResolvedValue('inpaint');

    await expect(session.withCachedImageRetry('s1', runOcr)).resolves.toBe('ocr');
    await expect(session.withCachedImageRetry('s1', runBubble)).resolves.toBe('bubble');
    await expect(session.withCachedImageRetry('s1', runInpaint)).resolves.toBe('inpaint');

    expect(uploadPage).toHaveBeenCalledTimes(1);
    expect(runOcr).toHaveBeenCalledWith('pg_1');
    expect(runBubble).toHaveBeenCalledWith('pg_1');
    expect(runInpaint).toHaveBeenCalledWith('pg_1');

    await session.dispose();
  });

  it('propagates a second IMAGE_EXPIRED instead of re-uploading in a loop', async () => {
    const { transport, uploadPage } = createTransport([{ imageId: 'pg_2' }]);
    const session = new RemotePageSession({
      endpoints: [endpoint(true)],
      visionEngineIds: threeRemoteStages(),
      image: new ArrayBuffer(8),
      width: PAGE_WIDTH,
      height: PAGE_HEIGHT,
      client: transport,
      encodeImage: vi.fn().mockResolvedValue(new Blob(['webp'], { type: 'image/webp' })),
    });
    session.setImageId('s1', 'pg_1');

    const expired = new RemoteServerError('page expired', {
      code: 'IMAGE_EXPIRED',
      httpStatus: 404,
      serverName: SERVER_NAME,
    });
    const run = vi.fn().mockRejectedValue(expired);

    await expect(session.withCachedImageRetry('s1', run)).rejects.toBe(expired);

    expect(run).toHaveBeenCalledTimes(2);
    expect(uploadPage).toHaveBeenCalledTimes(1);
  });

  it('swallows a synchronous deletePage failure during dispose', async () => {
    const { transport, uploadPage } = createTransport();
    const deletePage = vi.fn(
      (_config: RemoteEndpointConfig, _imageId: string): Promise<void> => {
        throw new Error('synchronous delete failure');
      },
    );
    const session = new RemotePageSession({
      endpoints: [endpoint(true)],
      visionEngineIds: threeRemoteStages(),
      image: new ArrayBuffer(8),
      width: PAGE_WIDTH,
      height: PAGE_HEIGHT,
      client: { ...transport, deletePage },
      encodeImage: vi.fn().mockResolvedValue(new Blob(['webp'], { type: 'image/webp' })),
    });
    session.setImageId('s1', 'pg_1');

    await expect(session.dispose()).resolves.toBeUndefined();

    expect(uploadPage).not.toHaveBeenCalled();
    expect(deletePage).toHaveBeenCalledWith(endpoint(true), 'pg_1');
  });
});
