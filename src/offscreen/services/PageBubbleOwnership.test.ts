import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FREE_TEXT_BUCKET,
  createPageBubbleOwnership,
  resolveLineBuckets,
} from './PageBubbleOwnership';
import type { BubbleGeometry, IBubbleEngine } from '../engines/bubble/BaseBubbleEngine';
import type { BoxRect } from '../utils/bubbleExpansion';
import type { PreparedPageLine } from '../engines/ocr/BaseOcrEngine';
import type { PopupState } from '../../shared/types';
import type { RemoteServerConfig } from '../../shared/remoteServer';
import { RemoteServerError } from './RemoteServerClient';
import { RemoteStageFailLoudError } from './RemoteStageError';

const box = (x: number, y: number, w = 100, h = 100): BoxRect => ({ x, y, w, h });

/** @param proposals - Per-line proposal boxes. @param carriers - Per-line carrier boxes. */
const geometry = (proposals: (BoxRect | null)[], carriers: (BoxRect | null)[]): BubbleGeometry => ({
  pageWidth: 1000,
  proposals,
  carriers,
  shapes: proposals.map(() => undefined),
});

/** @param fallbackToLocal - Whether the server opts into zero-download local fallback. */
const remoteServer = (fallbackToLocal: boolean): RemoteServerConfig => ({
  id: 'rsrv_1',
  name: 'Kaggle',
  baseUrl: 'https://gpu.example.test',
  apiKey: '',
  fallbackToLocal,
  capabilities: {
    protocolVersion: 1,
    serverName: 'Kaggle',
    ocr: [],
    bubble: [{ id: 'layout-1', name: 'Layout' }],
    inpaint: [],
    translate: [],
  },
  capabilitiesFetchedAt: 0,
});

/** @param fallbackToLocal - Server fallback policy under test. */
const popupStateFor = (fallbackToLocal: boolean): PopupState =>
  ({ remoteServers: [remoteServer(fallbackToLocal)] }) as unknown as PopupState;

/** @returns One prepared line covering the shared {@link box}. */
const preparedLine = (): PreparedPageLine => ({
  box: box(0, 0),
  polygon: [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 100 },
    { x: 0, y: 100 },
  ],
  text: 'hello',
  score: 1,
  fontSize: 16,
  direction: 'h',
});

/**
 * Creates ownership bound to one remote bubble reference.
 *
 * @param acquireEngine - Engine lease injection used to simulate the remote failure and retry.
 * @param fallbackToLocal - Server fallback policy under test.
 * @returns Ownership policy for the page.
 */
const remoteOwnership = (
  acquireEngine: (mode?: 'off' | 'heuristic' | 'neural' | `remote:${string}:${string}`) =>
    Promise<{ engine: IBubbleEngine | null; release: () => void }>,
  fallbackToLocal: boolean,
) =>
  createPageBubbleOwnership({
    acquireEngine,
    canvas: {} as HTMLCanvasElement,
    image: { width: 100, height: 100, data: new Uint8ClampedArray(100 * 100) },
    pageWidth: 100,
    pageHeight: 100,
    bubbleMode: 'remote:rsrv_1:layout-1',
    jobId: 42,
    popupState: popupStateFor(fallbackToLocal),
  });

const remoteBubbleError = (): RemoteServerError =>
  new RemoteServerError('Kaggle bubble detection failed with HTTP 502: bad gateway', {
    code: 'UPSTREAM_UNAVAILABLE',
    serverName: 'Kaggle',
    httpStatus: 502,
  });

describe('resolveLineBuckets', () => {
  it('assigns one bucket per shared proposal object', () => {
    const shared = box(0, 0);
    const other = box(500, 500);
    const { buckets, balloons } = resolveLineBuckets(geometry([shared, shared, other], [shared, shared, other]));
    expect(buckets).toEqual([0, 0, 1]);
    expect(balloons).toHaveLength(2);
  });

  it('falls back to the carrier for heuristic single-line chambers without a proposal', () => {
    // The heuristic tier only assigns a proposal when two or more lines share a chamber, so a
    // balloon holding one line has a carrier and no proposal.
    const carrier = box(200, 200, 95, 415);
    const { buckets, balloons } = resolveLineBuckets(geometry([null, null], [carrier, box(700, 40, 60, 60)]));
    expect(buckets[0]).toBe(0);
    expect(buckets[1]).toBe(1);
    expect(balloons[0]).toEqual(carrier);
  });

  it('treats overlapping carriers as one balloon', () => {
    const a = box(200, 200, 95, 415);
    const b = box(202, 205, 93, 410);
    const { buckets } = resolveLineBuckets(geometry([null, null], [a, b]));
    expect(buckets).toEqual([0, 0]);
  });

  it('treats a chamber that closes around part of the same balloon as the same balloon', () => {
    // Two columns of one bubble can each close their own chamber, so IoU stays low even though one
    // centre sits inside the other. They must share an identity or the sentence is split in two.
    const wide = box(100, 100, 260, 400);
    const part = box(120, 150, 90, 300);
    const { buckets, balloons } = resolveLineBuckets(geometry([null, null], [wide, part]));
    expect(buckets).toEqual([0, 0]);
    expect(balloons).toHaveLength(1);
  });

  it('puts lines with no balloon evidence in the free-text bucket', () => {
    const { buckets } = resolveLineBuckets(geometry([null, null], [null, null]));
    expect(buckets).toEqual([FREE_TEXT_BUCKET, FREE_TEXT_BUCKET]);
  });

  it('reports nothing for a page whose tier produced no geometry', () => {
    expect(resolveLineBuckets(undefined)).toEqual({ buckets: [], balloons: [] });
  });
});

describe('createPageBubbleOwnership remote fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('tags a remote bubble failure as fail-loud when the server is fail-loud', async () => {
    const error = remoteBubbleError();
    const acquireEngine = vi.fn().mockRejectedValue(error);
    const ownership = remoteOwnership(acquireEngine, false);

    const thrown = ownership.partition([preparedLine()]);

    await expect(thrown).rejects.toBeInstanceOf(RemoteStageFailLoudError);
    await expect(thrown).rejects.toMatchObject({
      stage: 'bubble',
      serverName: 'Kaggle',
      message: error.message,
      cause: error,
    });

    expect(acquireEngine).toHaveBeenCalledTimes(1);
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'REMOTE_STAGE_FALLBACK' }),
    );
  });

  it('tags a non-RemoteServerError from a remote bubble engine as fail-loud', async () => {
    const error = new TypeError('bubble payload could not be composited');
    const acquireEngine = vi.fn().mockRejectedValue(error);
    const ownership = remoteOwnership(acquireEngine, false);

    await expect(ownership.partition([preparedLine()])).rejects.toMatchObject({
      name: 'RemoteStageFailLoudError',
      stage: 'bubble',
      cause: error,
    });
  });

  it('notifies and retries with the local heuristic tier when fallback is enabled', async () => {
    const shared = box(0, 0);
    const engine = {
      acquireGeometry: vi.fn().mockResolvedValue(geometry([shared], [shared])),
    } as unknown as IBubbleEngine;
    const acquireEngine = vi
      .fn()
      .mockRejectedValueOnce(remoteBubbleError())
      .mockResolvedValueOnce({ engine, release: vi.fn() });
    const ownership = remoteOwnership(acquireEngine, true);

    await expect(ownership.partition([preparedLine()])).resolves.toEqual([0]);

    expect(acquireEngine).toHaveBeenLastCalledWith('heuristic');
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'REMOTE_STAGE_FALLBACK',
        target: 'background',
        source: 'offscreen',
        event: true,
        payload: expect.objectContaining({
          jobId: 42,
          stage: 'bubble',
          serverName: 'Kaggle',
          fallbackLabel: 'Local Heuristic',
          reason: expect.stringContaining('HTTP 502'),
        }),
      }),
    );
  });

  it('notifies and retries after a non-RemoteServerError when fallback is enabled', async () => {
    const shared = box(0, 0);
    const engine = {
      acquireGeometry: vi.fn().mockResolvedValue(geometry([shared], [shared])),
    } as unknown as IBubbleEngine;
    const acquireEngine = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('mask grid could not be decoded'))
      .mockResolvedValueOnce({ engine, release: vi.fn() });
    const ownership = remoteOwnership(acquireEngine, true);

    await expect(ownership.partition([preparedLine()])).resolves.toEqual([0]);

    expect(acquireEngine).toHaveBeenLastCalledWith('heuristic');
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'REMOTE_STAGE_FALLBACK',
        payload: expect.objectContaining({
          stage: 'bubble',
          reason: 'mask grid could not be decoded',
        }),
      }),
    );
  });
});
