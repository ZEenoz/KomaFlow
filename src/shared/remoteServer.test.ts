import { describe, expect, it } from 'vitest';
import {
  buildPresetFromRemoteServer,
  DEFAULT_REMOTE_LOCAL_FALLBACKS,
  formatRemoteEngineId,
  isRemoteEngineId,
  MAX_REMOTE_SERVERS,
  parseRemoteEngineId,
  REMOTE_PROTOCOL_VERSION,
  resolveRemoteModel,
  validateRemoteServerBaseUrl,
  type RemoteServerConfig,
} from './remoteServer';

const KAGGLE_SERVER: RemoteServerConfig = {
  id: 'rsrv_k1',
  name: 'Kaggle 2x T4',
  baseUrl: 'https://api.zexnoz.dev',
  apiKey: 'k',
  fallbackToLocal: true,
  capabilitiesFetchedAt: 1,
  capabilities: {
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    serverName: 'Kaggle',
    supportsPageCache: true,
    ocr: [{ id: 'v6-manga', name: 'OCR' }],
    bubble: [{ id: 'yolo11n', name: 'YOLO' }],
    inpaint: [{ id: 'lama-manga', name: 'LaMa' }],
    translate: [{ id: 'gemma4', name: 'Gemma', outputMode: 'json-schema' }],
  },
};

describe('remoteServer shared contract', () => {
  it('preserves colons inside model IDs on format/parse roundtrip', () => {
    const id = formatRemoteEngineId('rsrv_1', 'gemma4:26b-q4');
    expect(id).toBe('remote:rsrv_1:gemma4:26b-q4');
    expect(parseRemoteEngineId(id)).toEqual({ serverId: 'rsrv_1', modelId: 'gemma4:26b-q4' });
    expect(parseRemoteEngineId('v6-small')).toBeNull();
    expect(parseRemoteEngineId('remote:onlyone')).toBeNull();
    expect(parseRemoteEngineId('remote::model')).toBeNull();
    expect(parseRemoteEngineId('remote:server:')).toBeNull();
  });

  it('recognizes only well-formed remote engine references', () => {
    expect(isRemoteEngineId('remote:rsrv_1:model')).toBe(true);
    expect(isRemoteEngineId('remote:rsrv_1:model:tag')).toBe(true);
    expect(isRemoteEngineId('remote:rsrv_1')).toBe(false);
    expect(isRemoteEngineId('neural')).toBe(false);
    expect(isRemoteEngineId(undefined)).toBe(false);
  });

  it('rejects a server ID that would break the two-colon parse invariant', () => {
    expect(() => formatRemoteEngineId('rsrv:1', 'model')).toThrow();
    expect(() => formatRemoteEngineId('', 'model')).toThrow();
    expect(() => formatRemoteEngineId('rsrv_1', '')).toThrow();
  });

  it('allows https and local/LAN http URLs and rejects unsafe schemes or credentials', () => {
    expect(validateRemoteServerBaseUrl('https://api.zexnoz.dev/').normalized).toBe('https://api.zexnoz.dev');
    expect(validateRemoteServerBaseUrl('http://127.0.0.1:8080/').normalized).toBe('http://127.0.0.1:8080');
    expect(validateRemoteServerBaseUrl('http://192.168.1.50:8080').normalized).toBe('http://192.168.1.50:8080');
    expect(validateRemoteServerBaseUrl('http://10.1.2.3:8080/').normalized).toBe('http://10.1.2.3:8080');
    expect(validateRemoteServerBaseUrl('http://172.20.0.4:8080').normalized).toBe('http://172.20.0.4:8080');
    expect(validateRemoteServerBaseUrl('http://localhost:8080/').normalized).toBe('http://localhost:8080');
    expect(validateRemoteServerBaseUrl('http://[::1]:8080/').normalized).toBe('http://[::1]:8080');
    expect(validateRemoteServerBaseUrl('http://example.com').error).toBeTruthy();
    expect(validateRemoteServerBaseUrl('https://user:pass@api.zexnoz.dev').error).toBeTruthy();
    expect(validateRemoteServerBaseUrl('file:///etc/passwd').error).toBeTruthy();
    expect(validateRemoteServerBaseUrl('https://api.zexnoz.dev?token=1').error).toBeTruthy();
    expect(validateRemoteServerBaseUrl('not a url').error).toBeTruthy();
  });

  it('resolves stage models and builds a full preset from server capabilities', () => {
    expect(resolveRemoteModel([KAGGLE_SERVER], 'ocr', 'remote:rsrv_k1:v6-manga')?.model.id).toBe('v6-manga');
    expect(resolveRemoteModel([KAGGLE_SERVER], 'translate', 'remote:rsrv_k1:gemma4')?.model.outputMode).toBe('json-schema');
    expect(resolveRemoteModel([KAGGLE_SERVER], 'inpaint', 'remote:rsrv_k1:v6-manga')).toBeNull();
    expect(resolveRemoteModel([KAGGLE_SERVER], 'ocr', 'remote:rsrv_missing:v6-manga')).toBeNull();
    expect(resolveRemoteModel([KAGGLE_SERVER], 'ocr', 'v6-manga')).toBeNull();

    const preset = buildPresetFromRemoteServer(KAGGLE_SERVER);
    expect(preset.activeOcrId).toBe('remote:rsrv_k1:v6-manga');
    expect(preset.bubbleMode).toBe('remote:rsrv_k1:yolo11n');
    expect(preset.activeInpaintId).toBe('remote:rsrv_k1:lama-manga');
    expect(preset.activeEngineId).toBe('remote:rsrv_k1:gemma4');
  });

  it('keeps local defaults for stages the server does not advertise', () => {
    const preset = buildPresetFromRemoteServer({
      ...KAGGLE_SERVER,
      capabilities: {
        ...KAGGLE_SERVER.capabilities,
        ocr: [],
        bubble: [],
        inpaint: [],
        translate: [],
      },
    });
    expect(preset.activeOcrId).not.toMatch(/^remote:/);
    expect(preset.bubbleMode).not.toMatch(/^remote:/);
    expect(preset.activeInpaintId).not.toMatch(/^remote:/);
    expect(preset.activeEngineId).not.toMatch(/^remote:/);
  });

  it('exposes the documented protocol defaults', () => {
    expect(MAX_REMOTE_SERVERS).toBe(10);
    expect(REMOTE_PROTOCOL_VERSION).toBe(1);
    expect(DEFAULT_REMOTE_LOCAL_FALLBACKS).toEqual({
      ocr: 'auto-cached',
      bubble: 'heuristic',
      inpaint: 'telea',
      translate: 'gg-translate',
    });
  });
});
