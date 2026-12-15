import { describe, expect, it, vi } from 'vitest';
import { RemoteOcrEngine } from './RemoteOcrEngine';
import {
  RemoteServerClient,
  RemoteServerError,
} from '../../services/RemoteServerClient';
import type { RemoteEndpointConfig } from '../../services/RemoteServerClient';
import { RemotePageSession } from '../../services/RemotePageSession';

/** Server endpoint used by every case. */
const CONFIG: RemoteEndpointConfig = {
  serverId: 's1',
  serverName: 'Kaggle T4',
  baseUrl: 'https://gpu.example.dev',
  apiKey: 'secret',
  modelId: 'v6-manga',
  supportsPageCache: true,
};

/**
 * Builds a minimal page-session double.
 *
 * @param overrides - Session methods to replace for one case.
 * @returns A session-shaped object accepted by the engine constructor.
 */
function createSession(
  overrides: Partial<{
    getImageId: (serverId: string) => string | undefined;
    shouldCacheImage: (serverId: string) => boolean;
    setImageId: (serverId: string, imageId: string) => void;
    getUploadBlob: (serverId?: string) => Promise<Blob>;
    withCachedImageRetry: (
      serverId: string,
      run: (activeImageId: string) => Promise<unknown>,
    ) => Promise<unknown>;
  }> = {},
): RemotePageSession {
  return {
    getImageId: vi.fn().mockReturnValue(undefined),
    shouldCacheImage: vi.fn().mockReturnValue(true),
    setImageId: vi.fn(),
    getUploadBlob: vi.fn().mockResolvedValue(new Blob(['page'], { type: 'image/webp' })),
    withCachedImageRetry: vi.fn(
      (_serverId: string, run: (activeImageId: string) => Promise<unknown>) =>
        run('pg_1'),
    ),
    ...overrides,
  } as unknown as RemotePageSession;
}

/**
 * Builds a transport double around one `runOcr` mock.
 *
 * @param runOcr - OCR mock used by the engine.
 * @returns A client-shaped object accepted by the engine constructor.
 */
function createClient(runOcr: ReturnType<typeof vi.fn>): RemoteServerClient {
  return { runOcr } as unknown as RemoteServerClient;
}

describe('RemoteOcrEngine', () => {
  it('uploads multipart with the session cache flag, stores imageId, and maps lines', async () => {
    const page = new Blob(['page'], { type: 'image/webp' });
    const getUploadBlob = vi.fn().mockResolvedValue(page);
    const setImageId = vi.fn();
    const session = createSession({ getUploadBlob, setImageId });
    const runOcr = vi.fn().mockResolvedValue({
      imageId: 'pg_9',
      lines: [
        {
          text: '待ってくれ！',
          score: 0.96,
          detectionScore: 0.91,
          polygon: [
            { x: 10, y: 20 },
            { x: 40, y: 20 },
            { x: 40, y: 60 },
            { x: 10, y: 60 },
          ],
        },
      ],
    });
    const engine = new RemoteOcrEngine(CONFIG, session, createClient(runOcr));

    const result = await engine.recognize(new ArrayBuffer(8));

    expect(runOcr).toHaveBeenCalledWith(CONFIG, { image: page, cacheImage: true });
    expect(getUploadBlob).toHaveBeenCalledWith('s1');
    expect(setImageId).toHaveBeenCalledWith('s1', 'pg_9');
    expect(result).toEqual({
      texts: ['待ってくれ！'],
      boxes: [{ x: 10, y: 20, w: 30, h: 40 }],
      scores: [0.96],
      detectionScores: [0.91],
      polygons: [
        [
          { x: 10, y: 20 },
          { x: 40, y: 20 },
          { x: 40, y: 60 },
          { x: 10, y: 60 },
        ],
      ],
    });
  });

  it('uses a cached imageId instead of uploading the page again', async () => {
    const getUploadBlob = vi.fn();
    const withCachedImageRetry = vi.fn(
      (_serverId: string, run: (activeImageId: string) => Promise<unknown>) =>
        run('pg_1'),
    );
    const session = createSession({
      getImageId: vi.fn().mockReturnValue('pg_1'),
      getUploadBlob,
      withCachedImageRetry,
    });
    const runOcr = vi.fn().mockResolvedValue({ lines: [] });
    const engine = new RemoteOcrEngine(CONFIG, session, createClient(runOcr));

    await engine.recognize(new ArrayBuffer(8));

    expect(runOcr).toHaveBeenCalledWith(CONFIG, { imageId: 'pg_1' });
    expect(withCachedImageRetry).toHaveBeenCalledWith('s1', expect.any(Function));
    expect(getUploadBlob).not.toHaveBeenCalled();
  });

  it('forwards sourceLang on upload-mode OCR requests', async () => {
    const page = new Blob(['page'], { type: 'image/webp' });
    const runOcr = vi.fn().mockResolvedValue({ lines: [] });
    const engine = new RemoteOcrEngine(
      CONFIG,
      createSession({ getUploadBlob: vi.fn().mockResolvedValue(page) }),
      createClient(runOcr),
    );

    await engine.recognize(new ArrayBuffer(8), 'ja');

    expect(runOcr).toHaveBeenCalledWith(CONFIG, {
      image: page,
      cacheImage: true,
      sourceLang: 'ja',
    });
  });

  it('re-uploads once and retries OCR when a cached page has expired', async () => {
    const uploadPage = vi.fn().mockResolvedValue({
      imageId: 'pg_2',
      width: 200,
      height: 200,
    });
    const deletePage = vi.fn();
    const session = new RemotePageSession({
      endpoints: [CONFIG],
      visionEngineIds: {
        ocr: 'remote:s1:v6-manga',
        bubble: 'remote:s1:yolo11n',
      },
      image: new ArrayBuffer(8),
      width: 200,
      height: 200,
      client: { uploadPage, deletePage },
      encodeImage: vi.fn().mockResolvedValue(new Blob(['page'], { type: 'image/webp' })),
    });
    session.setImageId('s1', 'pg_1');
    const expired = new RemoteServerError('page expired', {
      code: 'IMAGE_EXPIRED',
      httpStatus: 404,
      serverName: CONFIG.serverName,
    });
    const runOcr = vi
      .fn()
      .mockRejectedValueOnce(expired)
      .mockResolvedValueOnce({ lines: [] });
    const engine = new RemoteOcrEngine(CONFIG, session, createClient(runOcr));

    await expect(engine.recognize(new ArrayBuffer(8), 'ja')).resolves.toMatchObject({
      texts: [],
    });

    expect(runOcr).toHaveBeenNthCalledWith(1, CONFIG, {
      imageId: 'pg_1',
      sourceLang: 'ja',
    });
    expect(runOcr).toHaveBeenNthCalledWith(2, CONFIG, {
      imageId: 'pg_2',
      sourceLang: 'ja',
    });
    expect(uploadPage).toHaveBeenCalledTimes(1);
    expect(session.getImageId('s1')).toBe('pg_2');
  });

  it('propagates RemoteServerError unchanged', async () => {
    const error = new RemoteServerError('gateway exploded', {
      code: 'UPSTREAM_UNAVAILABLE',
      httpStatus: 502,
      serverName: CONFIG.serverName,
    });
    const runOcr = vi.fn().mockRejectedValue(error);
    const engine = new RemoteOcrEngine(CONFIG, createSession(), createClient(runOcr));

    await expect(engine.recognize(new ArrayBuffer(8))).rejects.toBe(error);
  });

  it.each([
    { label: 'NaN', coordinate: Number.NaN },
    { label: 'Infinity', coordinate: Number.POSITIVE_INFINITY },
  ])('rejects an OCR polygon with a $label coordinate', async ({ coordinate }) => {
    const runOcr = vi.fn().mockResolvedValue({
      lines: [
        {
          text: '待ってくれ！',
          score: 0.96,
          polygon: [
            { x: 10, y: 20 },
            { x: coordinate, y: 20 },
            { x: 40, y: 60 },
            { x: 10, y: 60 },
          ],
        },
      ],
    });
    const engine = new RemoteOcrEngine(CONFIG, createSession(), createClient(runOcr));

    await expect(engine.recognize(new ArrayBuffer(8))).rejects.toMatchObject({
      name: 'RemoteServerError',
      code: 'INVALID_RESPONSE',
      serverName: CONFIG.serverName,
      message: expect.stringContaining('non-finite'),
    });
  });

  it('rejects a non-finite OCR score at the response boundary', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        lines: [
          {
            text: '待ってくれ！',
            score: Number.NaN,
            polygon: [
              { x: 10, y: 20 },
              { x: 40, y: 20 },
              { x: 40, y: 60 },
              { x: 10, y: 60 },
            ],
          },
        ],
      }),
    });
    const client = new RemoteServerClient(fetchImpl as unknown as typeof fetch);

    await expect(client.runOcr(CONFIG, { imageId: 'pg_1' })).rejects.toMatchObject({
      name: 'RemoteServerError',
      code: 'INVALID_RESPONSE',
      serverName: CONFIG.serverName,
    });
  });
});
