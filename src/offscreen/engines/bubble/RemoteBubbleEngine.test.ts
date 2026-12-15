import { describe, expect, it, vi } from 'vitest';
import {
  RemoteBubbleEngine,
  unpackBitPackedProtoMask,
} from './RemoteBubbleEngine';
import {
  RemoteServerClient,
  RemoteServerError,
} from '../../services/RemoteServerClient';
import type { RemoteEndpointConfig, RemoteProtoMask } from '../../services/RemoteServerClient';
import type { RemotePageSession } from '../../services/RemotePageSession';
import type { ImagePatchData } from './HeuristicBubbleExtractor';

/** Server endpoint used by every case. */
const CONFIG: RemoteEndpointConfig = {
  serverId: 's1',
  serverName: 'Kaggle T4',
  baseUrl: 'https://gpu.example.dev',
  apiKey: 'secret',
  modelId: 'yolo11n',
  supportsPageCache: true,
};

/** Square page used for grid-to-pixel parity checks. */
const PAGE: ImagePatchData = {
  width: 256,
  height: 256,
  data: new Uint8ClampedArray(0),
};

/**
 * Builds a minimal page-session double with a cached page.
 *
 * @param imageId - Cached page ID returned by the session.
 * @returns A session-shaped object accepted by the engine constructor.
 */
function createCachedSession(imageId: string): RemotePageSession {
  return {
    getImageId: vi.fn().mockReturnValue(imageId),
    shouldCacheImage: vi.fn().mockReturnValue(true),
    setImageId: vi.fn(),
    getUploadBlob: vi.fn(),
    withCachedImageRetry: vi.fn(
      (_serverId: string, run: (activeImageId: string) => Promise<unknown>) =>
        run(imageId),
    ),
  } as unknown as RemotePageSession;
}

/**
 * Builds a transport double around one `runBubble` mock.
 *
 * @param runBubble - Bubble mock used by the engine.
 * @returns A client-shaped object accepted by the engine constructor.
 */
function createClient(runBubble: ReturnType<typeof vi.fn>): RemoteServerClient {
  return { runBubble } as unknown as RemoteServerClient;
}

/**
 * Encodes bytes as base64.
 *
 * @param bytes - Packed mask bytes.
 * @returns Base64 text.
 */
function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

describe('unpackBitPackedProtoMask', () => {
  it('unpacks MSB-first bits row-major and preserves grid offsets', () => {
    const packed: RemoteProtoMask = {
      gx: 3,
      gy: 4,
      gw: 9,
      gh: 1,
      bitsBase64: toBase64(new Uint8Array([0b1000_0001, 0b1000_0000])),
    };

    const unpacked = unpackBitPackedProtoMask(packed);

    expect([...unpacked.mask]).toEqual([1, 0, 0, 0, 0, 0, 0, 1, 1]);
    expect(unpacked.pw).toBe(9);
    expect(unpacked.ph).toBe(1);
    expect(unpacked.px1).toBe(3);
    expect(unpacked.py1).toBe(4);
  });

  it('rejects a truncated payload as a RemoteServerError', () => {
    expect(() =>
      unpackBitPackedProtoMask({
        gx: 0,
        gy: 0,
        gw: 16,
        gh: 16,
        bitsBase64: toBase64(new Uint8Array([0xff])),
      }),
    ).toThrow(expect.objectContaining({ name: 'RemoteServerError' }));
  });
});

describe('RemoteBubbleEngine', () => {
  it('builds full geometry from a bit-packed protoMask', async () => {
    const packedMask: RemoteProtoMask = {
      gx: 32,
      gy: 32,
      gw: 64,
      gh: 64,
      bitsBase64: toBase64(new Uint8Array((64 * 64) / 8).fill(0xff)),
    };
    const runBubble = vi.fn().mockResolvedValue({
      imageId: 'pg_1',
      maskGridSize: 256,
      bubbles: [
        { x: 32, y: 32, w: 64, h: 64, score: 0.94, protoMask: packedMask },
      ],
    });
    const engine = new RemoteBubbleEngine(
      CONFIG,
      createCachedSession('pg_1'),
      createClient(runBubble),
    );
    const textBox = { x: 40, y: 40, w: 20, h: 20 };

    const geometry = await engine.acquireGeometry(null, PAGE, [textBox]);

    expect(geometry).not.toBeNull();
    expect(geometry?.tier).toBe('neural');
    expect(geometry?.pageWidth).toBe(256);
    expect(geometry?.proposals[0]).toEqual({ x: 32, y: 32, w: 64, h: 64 });
    expect(geometry?.carriers[0]).not.toBeNull();
    expect(geometry?.shapes[0]?.width).toBe(64);
    expect(geometry?.shapes[0]?.height).toBe(64);
    expect(geometry?.shapes[0]?.interior).toHaveLength(64 * 64);
    expect(geometry?.curvatures).toHaveLength(1);
  });

  it('cleanly maps box-only bubbles when protoMask is omitted', async () => {
    const box = { x: 20, y: 24, w: 80, h: 90 };
    const runBubble = vi.fn().mockResolvedValue({
      bubbles: [{ ...box, score: 0.81 }],
    });
    const engine = new RemoteBubbleEngine(
      CONFIG,
      createCachedSession('pg_1'),
      createClient(runBubble),
    );

    const geometry = await engine.acquireGeometry(null, PAGE, [
      { x: 40, y: 50, w: 20, h: 20 },
    ]);

    expect(geometry?.proposals[0]).toEqual(box);
    expect(geometry?.carriers[0]).toEqual(box);
    expect(geometry?.shapes[0]).toBeUndefined();
    expect(geometry?.curvatures).toHaveLength(1);
  });

  it('re-throws RemoteServerError instead of returning null silently', async () => {
    const error = new RemoteServerError('bubble model unavailable', {
      code: 'UPSTREAM_UNAVAILABLE',
      httpStatus: 503,
      serverName: CONFIG.serverName,
    });
    const runBubble = vi.fn().mockRejectedValue(error);
    const engine = new RemoteBubbleEngine(
      CONFIG,
      createCachedSession('pg_1'),
      createClient(runBubble),
    );

    await expect(
      engine.acquireGeometry(null, PAGE, [{ x: 40, y: 50, w: 20, h: 20 }]),
    ).rejects.toBe(error);
  });

  it('routes a cached imageId through the one-time expired-page retry', async () => {
    const imageId = 'pg_1';
    const runBubble = vi.fn().mockResolvedValue({ bubbles: [] });
    const session = createCachedSession(imageId);
    const engine = new RemoteBubbleEngine(CONFIG, session, createClient(runBubble));

    await engine.acquireGeometry(null, PAGE, [{ x: 40, y: 50, w: 20, h: 20 }]);

    expect(session.withCachedImageRetry).toHaveBeenCalledWith(
      's1',
      expect.any(Function),
    );
    expect(runBubble).toHaveBeenCalledWith(CONFIG, { imageId });
  });

  it('rejects prototype masks normalized to a grid the decoder does not assume', async () => {
    const runBubble = vi.fn().mockResolvedValue({
      maskGridSize: 128,
      bubbles: [
        {
          x: 32,
          y: 32,
          w: 64,
          h: 64,
          score: 0.9,
          protoMask: {
            gx: 0,
            gy: 0,
            gw: 8,
            gh: 8,
            bitsBase64: toBase64(new Uint8Array(8)),
          },
        },
      ],
    });
    const engine = new RemoteBubbleEngine(
      CONFIG,
      createCachedSession('pg_1'),
      createClient(runBubble),
    );

    await expect(
      engine.acquireGeometry(null, PAGE, [{ x: 40, y: 50, w: 20, h: 20 }]),
    ).rejects.toMatchObject({
      name: 'RemoteServerError',
      code: 'INVALID_RESPONSE',
      serverName: CONFIG.serverName,
    });
  });

  it('rejects a non-finite bubble coordinate at the response boundary', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        bubbles: [{ x: 20, y: 24, w: Number.POSITIVE_INFINITY, h: 90, score: 0.9 }],
      }),
    });
    const client = new RemoteServerClient(fetchImpl as unknown as typeof fetch);

    await expect(client.runBubble(CONFIG, { imageId: 'pg_1' })).rejects.toMatchObject({
      name: 'RemoteServerError',
      code: 'INVALID_RESPONSE',
      serverName: CONFIG.serverName,
    });
  });

  it('names the server when a prototype mask payload is truncated', async () => {
    const runBubble = vi.fn().mockResolvedValue({
      maskGridSize: 256,
      bubbles: [
        {
          x: 32,
          y: 32,
          w: 64,
          h: 64,
          score: 0.9,
          protoMask: {
            gx: 0,
            gy: 0,
            gw: 16,
            gh: 16,
            bitsBase64: toBase64(new Uint8Array([0xff])),
          },
        },
      ],
    });
    const engine = new RemoteBubbleEngine(
      CONFIG,
      createCachedSession('pg_1'),
      createClient(runBubble),
    );

    await expect(
      engine.acquireGeometry(null, PAGE, [{ x: 40, y: 50, w: 20, h: 20 }]),
    ).rejects.toMatchObject({
      name: 'RemoteServerError',
      code: 'INVALID_RESPONSE',
      serverName: CONFIG.serverName,
      message: expect.stringContaining('truncated prototype mask'),
    });
  });
});
