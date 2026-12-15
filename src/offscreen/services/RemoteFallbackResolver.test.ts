import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OCR_TIER_CATALOG } from '../../shared/ocrTiers';
import type { RemoteServerConfig } from '../../shared/remoteServer';
import {
  emitRemoteStageFallback,
  resolveSafeLocalBubbleFallback,
  resolveSafeLocalInpaintFallback,
  resolveSafeLocalOcrFallback,
} from './RemoteFallbackResolver';

/**
 * Builds a server snapshot whose capabilities are irrelevant to fallback resolution.
 *
 * @param localFallbacks - Optional per-stage fallback overrides.
 * @returns A complete remote server config.
 */
const server = (
  localFallbacks?: RemoteServerConfig['localFallbacks'],
): RemoteServerConfig => ({
  id: 'rsrv_1',
  name: 'Kaggle',
  baseUrl: 'https://gpu.example.test',
  apiKey: '',
  fallbackToLocal: true,
  localFallbacks,
  capabilities: {
    protocolVersion: 1,
    serverName: 'Kaggle',
    ocr: [],
    bubble: [],
    inpaint: [],
    translate: [],
  },
  capabilitiesFetchedAt: 0,
});

describe('resolveSafeLocalOcrFallback', () => {
  it('prefers the smallest cached local OCR tier', async () => {
    const isCached = vi.fn(async (tierId: string) => tierId === 'v6-tiny' || tierId === 'v6-small');

    await expect(resolveSafeLocalOcrFallback(server(), isCached)).resolves.toBe('v6-tiny');
    expect(isCached).toHaveBeenNthCalledWith(1, 'v6-tiny');
  });

  it('honors a configured local OCR tier that is already cached', async () => {
    const isCached = vi.fn(async (tierId: string) => tierId === 'v6-small');

    await expect(
      resolveSafeLocalOcrFallback(server({ ocr: 'v6-small' }), isCached),
    ).resolves.toBe('v6-small');
    expect(isCached).toHaveBeenNthCalledWith(1, 'v6-small');
  });

  it('returns null when no local OCR model is cached instead of downloading one', async () => {
    const isCached = vi.fn().mockResolvedValue(false);

    await expect(resolveSafeLocalOcrFallback(server(), isCached)).resolves.toBeNull();
    expect(isCached.mock.calls.map(([tierId]) => tierId)).toEqual(
      expect.arrayContaining(OCR_TIER_CATALOG.map((tier) => tier.id)),
    );
    expect(isCached).toHaveBeenCalledTimes(OCR_TIER_CATALOG.length);
  });
});

describe('resolveSafeLocalBubbleFallback', () => {
  it('defaults to the zero-download heuristic tier', () => {
    expect(resolveSafeLocalBubbleFallback(server())).toBe('heuristic');
  });

  it('honors the off override', () => {
    expect(resolveSafeLocalBubbleFallback(server({ bubble: 'off' }))).toBe('off');
  });
});

describe('resolveSafeLocalInpaintFallback', () => {
  it('uses the built-in telea tier without checking any cached model', async () => {
    const isCached = vi.fn().mockResolvedValue(false);

    await expect(resolveSafeLocalInpaintFallback(server(), isCached)).resolves.toBe('telea');
    expect(isCached).not.toHaveBeenCalled();
  });

  it('degrades an uncached neural override to telea', async () => {
    const isCached = vi.fn().mockResolvedValue(false);

    await expect(
      resolveSafeLocalInpaintFallback(server({ inpaint: 'lama-manga' }), isCached),
    ).resolves.toBe('telea');
    expect(isCached).toHaveBeenCalledWith('lama-manga');
  });

  it('reuses a configured neural tier that is fully cached', async () => {
    const isCached = vi.fn().mockResolvedValue(true);

    await expect(
      resolveSafeLocalInpaintFallback(server({ inpaint: 'lama-manga' }), isCached),
    ).resolves.toBe('lama-manga');
  });

  it('returns built-in overrides directly', async () => {
    const isCached = vi.fn().mockResolvedValue(false);

    await expect(
      resolveSafeLocalInpaintFallback(server({ inpaint: 'simple' }), isCached),
    ).resolves.toBe('simple');
    expect(isCached).not.toHaveBeenCalled();
  });

  it('never falls back to the none bypass', async () => {
    const isCached = vi.fn().mockResolvedValue(false);

    await expect(
      resolveSafeLocalInpaintFallback(server({ inpaint: 'none' }), isCached),
    ).resolves.toBe('telea');
    expect(isCached).not.toHaveBeenCalled();
  });
});

describe('emitRemoteStageFallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends an addressed fallback event to the background', () => {
    emitRemoteStageFallback({
      jobId: 7,
      stage: 'inpaint',
      serverName: 'Kaggle',
      reason: 'HTTP 502',
      fallbackLabel: 'telea',
    });

    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'REMOTE_STAGE_FALLBACK',
      target: 'background',
      source: 'offscreen',
      event: true,
      payload: {
        jobId: 7,
        stage: 'inpaint',
        serverName: 'Kaggle',
        reason: 'HTTP 502',
        fallbackLabel: 'telea',
      },
    });
  });
});
