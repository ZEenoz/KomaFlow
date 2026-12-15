import { describe, it, expect, vi } from 'vitest';

vi.hoisted(() => {
  const stubListener = { addListener: vi.fn() };
  (globalThis as any).chrome = {
    ...((globalThis as any).chrome || {}),
    contextMenus: {
      removeAll: vi.fn((cb) => cb?.()),
      create: vi.fn(),
      onClicked: stubListener,
    },
    runtime: {
      ...((globalThis as any).chrome?.runtime ?? {}),
      onMessage: stubListener,
      onStartup: stubListener,
      onInstalled: stubListener,
    },
  };
});

import type { PopupState } from '../shared/types';
import { DEFAULT_POPUP_STATE } from '../shared/types';
import { DEFAULT_PIPELINE_PRESETS, MAX_PIPELINE_PRESETS, MAX_PRESET_NAME_LENGTH } from '../shared/pipelinePresets';
import type { RemoteServerConfig } from '../shared/remoteServer';
import { normalizePopupState } from './index';
import { normalizeRemoteServers, validateRemoteServerConnection } from './remoteServerNormalizer';

const remoteServer: RemoteServerConfig = {
  id: 'rsrv_kaggle',
  name: 'Kaggle 2x T4',
  baseUrl: 'https://gpu.example.test',
  apiKey: 'test-key',
  fallbackToLocal: true,
  localFallbacks: {
    ocr: 'auto-cached',
    bubble: 'heuristic',
    inpaint: 'telea',
    translate: 'gg-translate',
  },
  capabilities: {
    protocolVersion: 1,
    serverName: 'Kaggle Gateway',
    gpuSummary: '2x Tesla T4',
    supportsPageCache: true,
    maxImageMegapixels: 25,
    maxImageEdgePx: 32768,
    pageCacheTtlSec: 120,
    ocr: [{ id: 'v6-manga', name: 'PaddleOCR v6 Manga', tag: 'CUDA' }],
    bubble: [{ id: 'yolo11n', name: 'YOLO11n' }],
    inpaint: [{ id: 'lama-manga', name: 'LaMa Manga' }],
    translate: [
      { id: 'gemma4:26b', name: 'Gemma 4 26B', outputMode: 'json-schema', contextSize: 8192 },
      { id: 'gemma4:12b', name: 'Gemma 4 12B' },
    ],
  },
  capabilitiesFetchedAt: 1_700_000_000_000,
};

const remoteFullState: PopupState = {
  ...DEFAULT_POPUP_STATE,
  activeEngineId: 'remote:rsrv_kaggle:gemma4:26b',
  activeInpaintId: 'remote:rsrv_kaggle:lama-manga',
  activeOcrId: 'remote:rsrv_kaggle:v6-manga',
  bubbleMode: 'remote:rsrv_kaggle:yolo11n',
  fallbackChain: ['remote:rsrv_kaggle:gemma4:12b'],
  remoteServers: [remoteServer],
  presets: [
    {
      id: 'remote-full',
      name: 'Remote Full',
      activeEngineId: 'remote:rsrv_kaggle:gemma4:26b',
      activeInpaintId: 'remote:rsrv_kaggle:lama-manga',
      activeColorId: 'none',
      activeOcrId: 'remote:rsrv_kaggle:v6-manga',
      bubbleMode: 'remote:rsrv_kaggle:yolo11n',
      renderFontPresetId: 'comic',
    },
  ],
};

describe('normalizePopupState', () => {
  it('normalizes missing or invalid renderFontPresetId to standard and flags changed', () => {
    const legacyState = {
      ...DEFAULT_POPUP_STATE,
      renderFontPresetId: undefined as any,
    } as PopupState;

    const result = normalizePopupState(legacyState);
    expect(result.changed).toBe(true);
    expect(result.state.renderFontPresetId).toBe('standard');

    const invalidState = {
      ...DEFAULT_POPUP_STATE,
      renderFontPresetId: 'comic-sans-fake' as any,
    } as PopupState;

    const invalidResult = normalizePopupState(invalidState);
    expect(invalidResult.changed).toBe(true);
    expect(invalidResult.state.renderFontPresetId).toBe('standard');
  });

  it('completes legacy state and deep-merges WebGPU overrides', () => {
    const result = normalizePopupState({
      activeEngineId: 'gg-translate',
      webgpuOverrides: { inpaint: false } as PopupState['webgpuOverrides'],
    });

    expect(result.changed).toBe(true);
    expect(result.state.webgpuOverrides).toEqual({ llm: true, inpaint: false, ocr: true, bubble: true, color: true });
    expect(result.state.activeOcrId).toBe(DEFAULT_POPUP_STATE.activeOcrId);
    expect(result.state.customApis).toEqual([]);
  });

  it('normalizes missing or invalid activeColorId to none', () => {
    const invalidState = {
      ...DEFAULT_POPUP_STATE,
      activeColorId: 'invalid-color' as any,
    } as PopupState;

    const result = normalizePopupState(invalidState);
    expect(result.changed).toBe(true);
    expect(result.state.activeColorId).toBe('none');
  });

  it('preserves valid renderFontPresetId without flagging changed', () => {
    const validState: PopupState = {
      ...DEFAULT_POPUP_STATE,
      renderFontPresetId: 'comic',
    };

    const result = normalizePopupState(validState);
    expect(result.changed).toBe(false);
    expect(result.state.renderFontPresetId).toBe('comic');
  });

  it('falls back when a stored active model was pruned from the registry', () => {
    const saved: PopupState = {
      ...DEFAULT_POPUP_STATE,
      activeEngineId: 'removed-legacy-webllm-model',
      fallbackChain: ['removed-legacy-webllm-model', 'Qwen3.5-0.8B-q4f16_1-MLC'],
    };

    const result = normalizePopupState(saved);

    expect(result.changed).toBe(true);
    expect(result.state.activeEngineId).toBe(DEFAULT_POPUP_STATE.activeEngineId);
    expect(result.state.fallbackChain).toEqual(['Qwen3.5-0.8B-q4f16_1-MLC']);
  });

  it('normalizes missing or invalid bubbleMode to off', () => {
    const legacyState = {
      ...DEFAULT_POPUP_STATE,
      bubbleMode: undefined as any,
    } as PopupState;

    const result = normalizePopupState(legacyState);
    expect(result.changed).toBe(true);
    expect(result.state.bubbleMode).toBe('off');

    const invalidState = {
      ...DEFAULT_POPUP_STATE,
      bubbleMode: 'invalid-mode' as any,
    } as PopupState;

    const invalidResult = normalizePopupState(invalidState);
    expect(invalidResult.changed).toBe(true);
    expect(invalidResult.state.bubbleMode).toBe('off');
  });

  it('preserves valid bubbleMode options without flagging changed', () => {
    const heuristicState: PopupState = {
      ...DEFAULT_POPUP_STATE,
      bubbleMode: 'heuristic',
    };
    expect(normalizePopupState(heuristicState).changed).toBe(false);
    expect(normalizePopupState(heuristicState).state.bubbleMode).toBe('heuristic');

    const neuralState: PopupState = {
      ...DEFAULT_POPUP_STATE,
      bubbleMode: 'neural',
    };
    expect(normalizePopupState(neuralState).changed).toBe(false);
    expect(normalizePopupState(neuralState).state.bubbleMode).toBe('neural');
  });

  it.each([undefined, null, 'invalid', '', 0, 7, 'toString'])('defaults invalid or missing historyRetention %s to 1week', (historyRetention) => {
    const savedState = { ...DEFAULT_POPUP_STATE, historyRetention } as unknown as PopupState;
    const result = normalizePopupState(savedState);

    expect(result.state.historyRetention).toBe('1week');
    expect(result.changed).toBe(true);
  });

  it.each(['1day', '1week', '1month', 'never'] as const)('preserves valid historyRetention %s without flagging changed', (historyRetention) => {
    const result = normalizePopupState({ ...DEFAULT_POPUP_STATE, historyRetention });

    expect(result.state.historyRetention).toBe(historyRetention);
    expect(result.changed).toBe(false);
  });

  it('defaults missing glossary settings to disabled and empty', () => {
    const result = normalizePopupState({ activeEngineId: 'gg-translate' });
    expect(result.state.glossaryEnabled).toBe(false);
    expect(result.state.glossaryEntries).toEqual([]);
  });

  it('normalizes glossary data at the background storage boundary', () => {
    const saved = {
      ...DEFAULT_POPUP_STATE,
      glossaryEnabled: 'true',
      glossaryEntries: [
        { source: '  先輩 ', target: ' Senpai ' },
        { source: '', target: 'ignored' },
        null,
      ],
    } as unknown as PopupState;
    const result = normalizePopupState(saved);
    expect(result.state.glossaryEnabled).toBe(false);
    expect(result.state.glossaryEntries).toEqual([{ source: '先輩', target: 'Senpai' }]);
    expect(result.changed).toBe(true);
  });

  it('preserves valid glossary preferences', () => {
    const saved: PopupState = {
      ...DEFAULT_POPUP_STATE,
      glossaryEnabled: true,
      glossaryEntries: [{ source: '先輩', target: 'Senpai' }],
    };
    expect(normalizePopupState(saved)).toEqual({ state: saved, changed: false });
  });

  it('normalizes disabledDomains and siteRules at storage boundary', () => {
    const raw = {
      ...DEFAULT_POPUP_STATE,
      disabledDomains: [' MangaDex.Org ', 'mangadex.org', 'https://bato.to/read', 123],
      siteRules: [
        { domain: 'MangaDex.Org', selector: ' #readerarea img ', enabled: true },
        { domain: '', selector: 'img', enabled: true },
        { domain: 'bato.to', selector: '{bad}', enabled: true },
        null,
      ],
    } as unknown as PopupState;

    const result = normalizePopupState(raw);
    expect(result.state.disabledDomains).toEqual(['mangadex.org', 'bato.to']);
    expect(result.state.siteRules).toEqual([
      { domain: 'mangadex.org', selector: '#readerarea img', enabled: true },
    ]);
    expect(result.changed).toBe(true);
  });

  it('migrates legacy settings without historyRetention to the seven-day default', () => {
    const { historyRetention: _historyRetention, ...legacyState } = DEFAULT_POPUP_STATE;
    const result = normalizePopupState(legacyState);

    expect(result.state.historyRetention).toBe('1week');
    expect(result.changed).toBe(true);
  });

  it('normalizes customPrompt and clamps to 250 characters', () => {
    const longPrompt = 'A'.repeat(300);
    const result = normalizePopupState({
      ...DEFAULT_POPUP_STATE,
      customPrompt: longPrompt,
    });

    expect(result.state.customPrompt).toHaveLength(250);
    expect(result.changed).toBe(true);
  });

  it('preserves customPrompt in custom API configurations up to 4000 characters', () => {
    const longApiPrompt = 'B'.repeat(4500);
    const result = normalizePopupState({
      ...DEFAULT_POPUP_STATE,
      customApis: [
        {
          id: 'api-1',
          provider: 'openai',
          modelName: 'gpt-4o',
          apiKey: 'key-1',
          customPrompt: longApiPrompt,
        },
      ],
    });

    expect(result.state.customApis[0].customPrompt).toHaveLength(4000);
  });

  it('upgrades legacy state without presets to the starter presets', () => {
    const { presets: _presets, ...legacyState } = DEFAULT_POPUP_STATE;
    const result = normalizePopupState(legacyState);

    expect(result.state.presets).toEqual(DEFAULT_PIPELINE_PRESETS);
    expect(result.changed).toBe(true);
  });

  it('preserves an explicitly cleared preset list', () => {
    const clearedState: PopupState = { ...DEFAULT_POPUP_STATE, presets: [] };
    const result = normalizePopupState(clearedState);

    expect(result.state.presets).toEqual([]);
    expect(result.changed).toBe(false);
  });

  it('normalizes preset fields, names, duplicate ids and the preset cap', () => {
    const validPreset = DEFAULT_PIPELINE_PRESETS[0];
    const saved = {
      ...DEFAULT_POPUP_STATE,
      presets: [
        {
          id: '  custom  ',
          name: `  ${'x'.repeat(MAX_PRESET_NAME_LENGTH + 10)}  `,
          activeEngineId: 'removed-engine',
          activeInpaintId: 'removed-inpaint',
          activeColorId: 'removed-color',
          activeOcrId: 'removed-ocr',
          bubbleMode: 'removed-mode',
          renderFontPresetId: 'removed-font',
        },
        validPreset,
        { ...validPreset, name: 'Duplicate' },
        ...Array.from({ length: MAX_PIPELINE_PRESETS }, (_, index) => ({
          ...validPreset,
          id: `extra-${index}`,
        })),
      ],
    } as unknown as PopupState;

    const result = normalizePopupState(saved);

    expect(result.state.presets).toHaveLength(MAX_PIPELINE_PRESETS);
    expect(result.state.presets?.[0]).toEqual({
      id: 'custom',
      name: 'x'.repeat(MAX_PRESET_NAME_LENGTH),
      activeEngineId: DEFAULT_POPUP_STATE.activeEngineId,
      activeInpaintId: DEFAULT_POPUP_STATE.activeInpaintId,
      activeColorId: DEFAULT_POPUP_STATE.activeColorId,
      activeOcrId: DEFAULT_POPUP_STATE.activeOcrId,
      bubbleMode: 'off',
      renderFontPresetId: 'standard',
    });
    expect(result.state.presets?.[1]).toEqual(validPreset);
    expect(result.state.presets?.filter((preset) => preset.id === validPreset.id)).toHaveLength(1);
    expect(result.changed).toBe(true);
  });

  it('falls back to starter presets when a stored preset list is not an array', () => {
    const saved = { ...DEFAULT_POPUP_STATE, presets: 'broken' } as unknown as PopupState;
    const result = normalizePopupState(saved);

    expect(result.state.presets).toEqual(DEFAULT_PIPELINE_PRESETS);
    expect(result.changed).toBe(true);
  });

  it('preserves saved Cloud Shared Pool presets after sign-out while falling back activeEngineId', () => {
    const cloudPreset = {
      ...DEFAULT_PIPELINE_PRESETS[1],
      id: 'cloud-manga',
      name: 'Cloud Manga',
      activeEngineId: 'cloudflare-translate',
    };
    const result = normalizePopupState({
      ...DEFAULT_POPUP_STATE,
      userAccount: undefined,
      activeEngineId: 'cloudflare-translate',
      presets: [cloudPreset],
    });

    expect(result.state.activeEngineId).toBe(DEFAULT_POPUP_STATE.activeEngineId);
    expect(result.state.presets?.[0].activeEngineId).toBe('cloudflare-translate');
  });

  it('does not report changed when stored keys arrive sorted alphabetically from chrome.storage.local', () => {
    const sortKeys = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(sortKeys);
      if (value && typeof value === 'object') {
        return Object.fromEntries(
          Object.keys(value as Record<string, unknown>)
            .sort()
            .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])])
        );
      }
      return value;
    };

    const normalized = normalizePopupState(DEFAULT_POPUP_STATE).state;
    const chromeOrdered = sortKeys(normalized) as PopupState;

    const rerun = normalizePopupState(chromeOrdered);
    expect(rerun.changed).toBe(false);
    expect(rerun.state).toEqual(normalized);
  });

  it('accepts valid remote references across every stage, fallback chain, and preset', () => {
    const result = normalizePopupState(remoteFullState);

    expect(result.changed).toBe(false);
    expect(result.state.remoteServers).toEqual([remoteServer]);
    expect(result.state.activeEngineId).toBe('remote:rsrv_kaggle:gemma4:26b');
    expect(result.state.activeOcrId).toBe('remote:rsrv_kaggle:v6-manga');
    expect(result.state.activeInpaintId).toBe('remote:rsrv_kaggle:lama-manga');
    expect(result.state.bubbleMode).toBe('remote:rsrv_kaggle:yolo11n');
    expect(result.state.fallbackChain).toEqual(['remote:rsrv_kaggle:gemma4:12b']);
    expect(result.state.presets?.[0]).toEqual(remoteFullState.presets?.[0]);
  });

  it('resets orphaned remote references when a server is deleted', () => {
    const result = normalizePopupState({ ...remoteFullState, remoteServers: [] });

    expect(result.changed).toBe(true);
    expect(result.state.activeEngineId).toBe(DEFAULT_POPUP_STATE.activeEngineId);
    expect(result.state.activeOcrId).toBe(DEFAULT_POPUP_STATE.activeOcrId);
    expect(result.state.activeInpaintId).toBe(DEFAULT_POPUP_STATE.activeInpaintId);
    expect(result.state.bubbleMode).toBe('off');
    expect(result.state.fallbackChain).toEqual([]);
    expect(result.state.presets?.[0]).toMatchObject({
      activeEngineId: DEFAULT_POPUP_STATE.activeEngineId,
      activeOcrId: DEFAULT_POPUP_STATE.activeOcrId,
      activeInpaintId: DEFAULT_POPUP_STATE.activeInpaintId,
      bubbleMode: 'off',
    });
  });

  it('resets only the stage whose remote model disappeared on refresh', () => {
    const refreshedServer: RemoteServerConfig = {
      ...remoteServer,
      capabilities: { ...remoteServer.capabilities, ocr: [] },
    };
    const result = normalizePopupState({ ...remoteFullState, remoteServers: [refreshedServer] });

    expect(result.changed).toBe(true);
    expect(result.state.activeOcrId).toBe(DEFAULT_POPUP_STATE.activeOcrId);
    expect(result.state.activeInpaintId).toBe('remote:rsrv_kaggle:lama-manga');
    expect(result.state.bubbleMode).toBe('remote:rsrv_kaggle:yolo11n');
    expect(result.state.activeEngineId).toBe('remote:rsrv_kaggle:gemma4:26b');
  });

  it('sanitizes invalid localFallbacks to zero-download safe defaults', () => {
    const normalized = normalizeRemoteServers([
      {
        ...remoteServer,
        localFallbacks: {
          ocr: 'removed-tier',
          bubble: 'neural',
          inpaint: 'remote:rsrv_kaggle:lama-manga',
          translate: 'remote:rsrv_kaggle:gemma4:26b',
        },
      },
    ]);

    expect(normalized.changed).toBe(true);
    expect(normalized.servers[0].localFallbacks).toEqual({
      ocr: 'auto-cached',
      bubble: 'heuristic',
      inpaint: 'telea',
      translate: 'gg-translate',
    });
  });

  it('reports actionable errors for incompatible, unauthorized, and unreachable servers', async () => {
    const fetchMock = vi.fn<typeof fetch>();

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      protocolVersion: 2,
      serverName: 'Future Gateway',
      ocr: [],
      bubble: [],
      inpaint: [],
      translate: [],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const incompatible = await validateRemoteServerConnection('https://gpu.example.test', 'key', fetchMock);
    expect(incompatible.ok).toBe(false);
    if (!incompatible.ok) expect(incompatible.error).toMatch(/protocol/i);

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      error: { code: 'UNAUTHORIZED', message: 'Invalid token' },
    }), { status: 401, headers: { 'Content-Type': 'application/json' } }));
    const unauthorized = await validateRemoteServerConnection('https://gpu.example.test', 'wrong', fetchMock);
    expect(unauthorized.ok).toBe(false);
    if (!unauthorized.ok) expect(unauthorized.error).toMatch(/401|API key/i);

    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    const unreachable = await validateRemoteServerConnection('https://offline.example.test', 'key', fetchMock);
    expect(unreachable.ok).toBe(false);
    if (!unreachable.ok) expect(unreachable.error).toMatch(/Could not reach/i);
  });
});
