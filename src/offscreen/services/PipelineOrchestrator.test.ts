import { describe, it, expect, vi, beforeEach } from 'vitest';
import { pipelineOrchestrator } from './PipelineOrchestrator';
import { db } from '../../db';
import { InpaintCacheManager } from './InpaintCacheManager';
import { createCanvas, Canvas } from 'canvas';
import { resolveRenderFontFamily } from '../../shared/renderFontPresets';
import * as canvasTypesetting from '../utils/canvasTypesetting';
import * as textColorDetection from '../utils/textColorDetection';
import type { RemoteServerConfig } from '../../shared/remoteServer';
import { RemotePageSession } from './RemotePageSession';
import { RemoteServerError } from './RemoteServerClient';


/**
 * Routes a mocked OCR result through the ownership contract the pipeline now expects.
 *
 * Balloon ownership is resolved inside the OCR stage, per prepared line, so a mocked
 * `processImage` must invoke `partitionLines` (one prepared line per mocked box) and return the
 * prepared-line indices of each region. Without this, no balloon geometry would reach layout.
 *
 * @param result - Mocked OcrResult body.
 * @returns The same result, with `groupLineIndices` naming one region per box.
 */
const withOwnership = (result: any) => {
  processImageMock.mockImplementation(async (
    _buffer: ArrayBuffer,
    _tier: string,
    _context: unknown,
    _onInitialization: unknown,
    options?: { partitionLines?: (lines: any[]) => Promise<number[]> },
  ) => {
    const lines = (result.boxes ?? []).map((box: any, index: number) => ({
      box,
      polygon: result.polygons?.[index] ?? [
        { x: box.x, y: box.y }, { x: box.x + box.w, y: box.y },
        { x: box.x + box.w, y: box.y + box.h }, { x: box.x, y: box.y + box.h },
      ],
      text: result.texts?.[index] ?? '',
      score: 1,
      fontSize: result.fontSizes?.[index] ?? 0,
      direction: result.directions?.[index] ?? 'h',
    }));
    if (options?.partitionLines) await options.partitionLines(lines);
    return {
      ...result,
      groupLineIndices: (result.boxes ?? []).map((_: unknown, index: number) => [index]),
    };
  });
  return result;
};

// vi.hoisted lifts the mock above the module imports. PipelineOrchestrator.ts constructs an
// OcrManager at module scope (`export const pipelineOrchestrator = ...`), so the mock class
// body runs during import — before a plain `const` here would have been initialized.
const { processImageMock } = vi.hoisted(() => ({
  processImageMock: vi.fn().mockResolvedValue({
    texts: ['こんにちは', '世界'],
    boxes: [
      { x: 10, y: 10, w: 100, h: 50 },
      { x: 10, y: 70, w: 100, h: 50 }
    ],
    polygons: [
      [{ x: 10, y: 10 }, { x: 110, y: 10 }, { x: 110, y: 60 }, { x: 10, y: 60 }],
      [{ x: 10, y: 70 }, { x: 110, y: 70 }, { x: 110, y: 120 }, { x: 10, y: 120 }]
    ]
  })
}));

// The audit prints one line per block; stubbed here so a test can assert the wiring without
// depending on console formatting.
const auditMock = vi.hoisted(() => ({
  isEnabled: vi.fn(),
  log: vi.fn(),
}));

vi.mock('./pipelineAudit', () => ({
  isPipelineAuditEnabled: auditMock.isEnabled,
  logPipelineAudit: auditMock.log,
}));

// Mock dependencies
vi.mock('../../db', () => ({
  db: {
    images: {
      where: vi.fn().mockReturnThis(),
      equals: vi.fn().mockReturnThis(),
      first: vi.fn(),
      update: vi.fn(),
    },
    translationJobs: {
      update: vi.fn(),
      // The pipeline reads the row before writing `completed`, so that a job the background already
      // failed is not resurrected as finished. The fake models that read.
      get: vi.fn().mockResolvedValue({ jobId: 1, status: 'processing' }),
    },
    textBlocks: {
      add: vi.fn(),
      bulkAdd: vi.fn(),
      where: vi.fn().mockReturnValue({
        delete: vi.fn(),
      }),
    }
  }
}));

vi.mock('../../popup/index', () => ({
  // Mock PopupState types if needed
}));

vi.mock('./OcrManager', () => {
  return {
    OcrManager: class {
      processImage = processImageMock
    }
  };
});

vi.mock('./TranslationManager', async () => {
  const actual = await vi.importActual<typeof import('./TranslationManager')>('./TranslationManager');
  return {
    // The target-script guard is a pure predicate; keeping the real one makes the untranslated-page
    // test exercise the production echo detection instead of a stub that can drift from it.
    returnedPageUntranslated: actual.returnedPageUntranslated,
    translationManager: {
      processTranslation: vi.fn().mockResolvedValue(['Hello', 'World'])
    }
  };
});

vi.mock('./InpaintCacheManager', () => ({
  InpaintCacheManager: { isModelCached: vi.fn().mockResolvedValue(true) },
}));

const ocrCacheMock = vi.hoisted(() => ({
  isModelCached: vi.fn().mockResolvedValue(false),
}));

vi.mock('./OcrCacheManager', () => ({
  OcrCacheManager: ocrCacheMock,
}));

vi.mock('./InpaintManager', () => {
  return {
    InpaintManager: class {
      // Matches the real InpaintManager surface used by runPipeline.
      eraseText = vi.fn().mockResolvedValue(new ArrayBuffer(123)) // cleaned buffer
      cleanup = vi.fn().mockResolvedValue(undefined)
      destroy = vi.fn().mockResolvedValue(undefined)
      getEngine = vi.fn().mockResolvedValue({
        inpaint: vi.fn().mockResolvedValue(new ArrayBuffer(123))
      })
    }
  };
});

// Mock browser globals for jsdom/node
global.createImageBitmap = vi.fn().mockImplementation(() => Promise.resolve(createCanvas(100, 100)));
global.OffscreenCanvas = class extends Canvas {
  constructor(w: number, h: number) {
    super(w, h);
  }
  convertToBlob() {
    return Promise.resolve(new Blob(['fake'], { type: 'image/png' }));
  }
} as any;
global.FileReader = class {
  result: string = 'data:image/png;base64,fake';
  onloadend: any;
  readAsDataURL() {
    setTimeout(() => {
      if (this.onloadend) this.onloadend();
    }, 0);
  }
} as any;

const REMOTE_OCR_ID = 'remote:rsrv_1:ocr-1';
const REMOTE_INPAINT_ID = 'remote:rsrv_1:inpaint-1';

/**
 * Builds one registered Remote GPU server with a model for every vision stage.
 *
 * @param fallbackToLocal - Whether the server opts into zero-download local fallback.
 * @param localFallbacks - Optional per-stage fallback overrides.
 * @param identity - Optional server ID and nickname for multi-server jobs.
 * @returns A complete server snapshot.
 */
const remoteServer = (
  fallbackToLocal: boolean,
  localFallbacks?: RemoteServerConfig['localFallbacks'],
  identity: { id: string; name: string } = { id: 'rsrv_1', name: 'Kaggle' },
): RemoteServerConfig => ({
  id: identity.id,
  name: identity.name,
  baseUrl: 'https://gpu.example.test',
  apiKey: '',
  fallbackToLocal,
  localFallbacks,
  capabilities: {
    protocolVersion: 1,
    serverName: identity.name,
    ocr: [{ id: 'ocr-1', name: 'Remote OCR' }],
    bubble: [{ id: 'bubble-1', name: 'Remote Layout' }],
    inpaint: [{ id: 'inpaint-1', name: 'Remote Inpaint' }],
    translate: [{ id: 'translate-1', name: 'Remote Translate' }],
  },
  capabilitiesFetchedAt: 0,
});

/**
 * Answers the popup-state request and captures fallback notices sent to the background.
 *
 * @param state - Popup state returned to the offscreen document.
 * @returns Notices emitted through `REMOTE_STAGE_FALLBACK`.
 */
const mockPopupStateAndNotices = (state: Record<string, unknown>): Record<string, any>[] => {
  const notices: Record<string, any>[] = [];
  vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(((message: any, callback?: any) => {
    if (message?.type === 'REMOTE_STAGE_FALLBACK') {
      notices.push(message.payload);
      return Promise.resolve();
    }
    callback?.(state);
    return Promise.resolve();
  }) as any);
  return notices;
};

const remoteInpaintError = (): RemoteServerError =>
  new RemoteServerError('Kaggle inpaint failed with HTTP 502: bad gateway', {
    code: 'UPSTREAM_UNAVAILABLE',
    serverName: 'Kaggle',
    httpStatus: 502,
  });

const remoteOcrError = (): RemoteServerError =>
  new RemoteServerError('Kaggle OCR failed with HTTP 502: bad gateway', {
    code: 'UPSTREAM_UNAVAILABLE',
    serverName: 'Kaggle',
    httpStatus: 502,
  });

describe('PipelineOrchestrator', () => {
  let disposeSpy: any;

  beforeEach(() => {
    vi.clearAllMocks();
    ocrCacheMock.isModelCached.mockReset();
    ocrCacheMock.isModelCached.mockResolvedValue(false);
    disposeSpy = vi.spyOn(RemotePageSession.prototype, 'dispose');
    vi.mocked(global.createImageBitmap).mockImplementation(() => Promise.resolve(createCanvas(100, 100)) as any);
    withOwnership({
      texts: ['こんにちは', '世界'],
      boxes: [{ x: 10, y: 10, w: 100, h: 50 }, { x: 10, y: 70, w: 100, h: 50 }],
      polygons: [
        [{x:10,y:10}, {x:110,y:10}, {x:110,y:60}, {x:10,y:60}],
        [{x:10,y:70}, {x:110,y:70}, {x:110,y:120}, {x:10,y:120}]
      ]
    });
    
    // Mock chrome storage using spy
    (vi.spyOn(chrome.storage.local, 'get') as any).mockResolvedValue({
      popupState: {
        activeInpaintId: 'simple'
      }
    });

    (pipelineOrchestrator.getTranslationManager().processTranslation as any) = vi.fn().mockResolvedValue(['Hello', 'World']);
    (pipelineOrchestrator.getInpaintManager().eraseText as any) = vi.fn().mockResolvedValue(new ArrayBuffer(123));
    (pipelineOrchestrator.getInpaintManager().cleanup as any) = vi.fn().mockResolvedValue(undefined);
  });

  it('should run the full pipeline successfully', async () => {
    // Setup DB mock for image
    const mockImageRecord = {
      id: 1,
      jobId: 100,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' })
    };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);

    // Spy on the blob helper to avoid FileReader issues in Node/JSDOM
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer')
      .mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(100);

    // Verifications
    expect(db.translationJobs.update).toHaveBeenCalledWith(100, { status: 'processing' });
    
    // OCR is called internally and works via mocked OcrManager
    // Translation works via mocked translationManager
    
    // Should save translated blob
    expect(db.images.update).toHaveBeenCalledWith(1, expect.objectContaining({
      translatedImageBlob: expect.any(Blob)
    }));

    // Should save text blocks in a single bulk transaction
    expect(db.textBlocks.bulkAdd).toHaveBeenCalledTimes(1);
    expect(db.textBlocks.bulkAdd).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ imageId: 1, originalText: 'こんにちは', translatedText: 'Hello' }),
        expect.objectContaining({ imageId: 1, originalText: '世界', translatedText: 'World' }),
      ])
    );

    expect(db.translationJobs.update).toHaveBeenCalledWith(100, expect.objectContaining({ status: 'completed' }));
    
    blobSpy.mockRestore();
  });

  it('runs OCR on the configured tier or defaults gracefully to v6-small', async () => {
    const mockImageRecord = { id: 1, jobId: 100, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }) };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback({ activeInpaintId: 'simple', activeOcrId: 'v6-medium', targetLang: 'en' });
    });
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(100);

    expect(processImageMock).toHaveBeenCalledWith(
      expect.any(ArrayBuffer),
      'v6-medium',
      expect.any(Object),
      expect.any(Function),
      expect.objectContaining({ partitionLines: expect.any(Function) }),
      expect.anything(),
    );
    blobSpy.mockRestore();
  });

  it('translates into the language the job was queued with, not the live popup state', async () => {
    const mockImageRecord = { id: 1, jobId: 100, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }) };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);
    // The popup still answers English: reading the pair from this unaddressed reply is exactly what
    // used to turn a Thai batch into English pages.
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback({ activeInpaintId: 'simple', activeOcrId: 'v6-small', targetLang: 'en', activeEngineId: 'gg-translate' });
    });
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));
    // The guard refuses a page with no Thai letters; this test is about where the pair comes from.
    (pipelineOrchestrator.getTranslationManager().processTranslation as any) = vi.fn()
      .mockResolvedValue(['สวัสดี', 'โลก']);

    await pipelineOrchestrator.runPipeline(100, undefined, { sourceLang: 'en', targetLang: 'th' });

    expect(pipelineOrchestrator.getTranslationManager().processTranslation).toHaveBeenCalledWith(
      expect.any(Array),
      'en',
      'th',
      expect.any(Function),
      expect.anything(),
    );
    blobSpy.mockRestore();
  });

  it('falls back to Simple Fill when an advanced inpaint model is not cached', async () => {
    const mockImageRecord = { id: 1, jobId: 100, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }) };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback({ activeInpaintId: 'lama-manga', activeOcrId: 'v6-small', targetLang: 'en' });
    });
    vi.mocked(InpaintCacheManager.isModelCached).mockResolvedValue(false);
    const eraseTextSpy = vi.spyOn((pipelineOrchestrator as any).inpaintManager, 'eraseText');
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(100);

    expect(eraseTextSpy).toHaveBeenCalledWith(
      expect.any(ArrayBuffer),
      expect.any(Array),
      'simple',
      undefined,
      expect.any(Function),
      expect.anything(),
    );
    blobSpy.mockRestore();
  });

  it('should handle no text detected', async () => {
    // Setup DB mock for image
    const mockImageRecord = {
      id: 1,
      jobId: 100,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' })
    };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);

    // Override OCR mock for this test
    // We have to reach into the instance, so we mock the prototype instead or use a simpler trick:
    const ocrSpy = vi.spyOn((pipelineOrchestrator as any).ocrManager, 'processImage')
      .mockResolvedValue({ texts: [], boxes: [], polygons: [] });
      
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer')
      .mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(100);

    // Should save the raw image as translated
    expect(db.images.update).toHaveBeenCalledWith(1, expect.objectContaining({
      translatedImageBlob: mockImageRecord.rawImageBlob
    }));

    // Should not add text blocks
    expect(db.textBlocks.bulkAdd).not.toHaveBeenCalled();
    expect(db.textBlocks.add).not.toHaveBeenCalled();

    // Should complete successfully
    expect(db.translationJobs.update).toHaveBeenCalledWith(100, { status: 'completed' });

    ocrSpy.mockRestore();
    blobSpy.mockRestore();
  });

  it('resolves font preset from popup state and persists resolved family in TextBlock', async () => {
    const mockImageRecord = {
      id: 2,
      jobId: 200,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' })
    };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);

    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback({ activeInpaintId: 'simple', renderFontPresetId: 'comic', targetLang: 'en' });
    });

    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(200);

    expect(db.textBlocks.bulkAdd).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          imageId: 2,
          fontFamily: resolveRenderFontFamily('comic')
        })
      ])
    );

    blobSpy.mockRestore();
  });

  it('fits translated text in an enclosed single bubble before persisting accepted fixed geometry', async () => {
    ((db.images as any).first as any).mockResolvedValue({ id: 5, jobId: 500,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }) });
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback?.({ activeInpaintId: 'none', bubbleMode: 'heuristic', targetLang: 'en' });
    });
    const source = createCanvas(200, 200);
    const context = source.getContext('2d');
    context.fillStyle = '#222'; context.fillRect(0, 0, 200, 200);
    context.fillStyle = '#fff'; context.fillRect(50, 50, 100, 100);
    const bitmapSpy = vi.spyOn(global, 'createImageBitmap').mockResolvedValue(source as any);
    withOwnership({ texts: ['テスト'], boxes: [{ x: 90, y: 80, w: 20, h: 40 }],
      directions: ['v'], fontSizes: [18], angles: [0],
      polygons: [[{ x: 90, y: 80 }, { x: 110, y: 80 }, { x: 110, y: 120 }, { x: 90, y: 120 }]] });
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));
    const measureSpy = vi.spyOn(canvasTypesetting, 'measureBubbleLayoutFontSize');
    const renderSpy = vi.spyOn(canvasTypesetting, 'renderTextBlocksBatch');
    await pipelineOrchestrator.runPipeline(500);
    expect(measureSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ text: 'Hello', fontSize: 18 }),
      expect.any(Object), expect.any(String), expect.any(Boolean), expect.any(String), undefined,
      expect.objectContaining({ width: expect.any(Number), height: expect.any(Number) }));
    for (const call of measureSpy.mock.calls) {
      expect(call[7]).toEqual({ width: call[2].w, height: call[2].h });
    }
    const fixed = renderSpy.mock.calls[0][1][0].typesetBox!;
    expect(fixed).toBeDefined();
    expect(fixed.w).toBeGreaterThan(20);
    expect(db.textBlocks.bulkAdd).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({
      posX: fixed.x, posY: fixed.y, width: fixed.w, height: fixed.h, angle: 0, direction: 'h'
    })]));
    bitmapSpy.mockRestore(); blobSpy.mockRestore(); measureSpy.mockRestore(); renderSpy.mockRestore();
  });

  it('partitions two utterances sharing one rectangular chamber into expanded sibling regions', async () => {
    ((db.images as any).first as any).mockResolvedValue({ id: 31, jobId: 3100,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }) });
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback?.({ activeInpaintId: 'none', bubbleMode: 'heuristic', targetLang: 'en' });
    });
    const source = createCanvas(200, 340);
    const context = source.getContext('2d')!;
    context.fillStyle = '#222'; context.fillRect(0, 0, 200, 340);
    context.fillStyle = '#fff'; context.fillRect(40, 40, 120, 260);
    const bitmapSpy = vi.spyOn(global, 'createImageBitmap').mockResolvedValue(source as any);
    // Two stacked utterance regions inside one shared rectangular chamber.
    withOwnership({ texts: ['テスト', 'だよ'], boxes: [
        { x: 70, y: 60, w: 60, h: 60 }, { x: 70, y: 210, w: 60, h: 60 },
      ], directions: ['v', 'v'], fontSizes: [18, 18], angles: [0, 0],
      polygons: [
        [{ x: 70, y: 60 }, { x: 130, y: 60 }, { x: 130, y: 120 }, { x: 70, y: 120 }],
        [{ x: 70, y: 210 }, { x: 130, y: 210 }, { x: 130, y: 270 }, { x: 70, y: 270 }],
      ] });
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));
    const renderSpy = vi.spyOn(canvasTypesetting, 'renderTextBlocksBatch');
    await pipelineOrchestrator.runPipeline(3100);
    const saved = vi.mocked(db.textBlocks.bulkAdd).mock.calls[0][0] as any[];
    const fixed = saved.filter((block) => block.posX !== undefined);
    expect(fixed).toHaveLength(2);
    for (const block of fixed) {
      // Each sibling expands well past its narrow 60px OCR region inside the shared chamber.
      expect(block.height).toBeGreaterThan(80);
      // The partition contour describes the sibling's own region, not the whole chamber.
      expect(block.contourPoints.length).toBeGreaterThanOrEqual(3);
      const xs = block.contourPoints.map((p: { x: number }) => p.x);
      const ys = block.contourPoints.map((p: { y: number }) => p.y);
      expect(Math.min(...xs)).toBeGreaterThanOrEqual(-2);
      expect(Math.min(...ys)).toBeGreaterThanOrEqual(-2);
      expect(Math.max(...xs)).toBeLessThanOrEqual(block.width + 2);
      expect(Math.max(...ys)).toBeLessThanOrEqual(block.height + 2);
    }
    const [top, bottom] = fixed;
    expect(top.posY + top.height).toBeLessThanOrEqual(bottom.posY + 2);
    bitmapSpy.mockRestore(); blobSpy.mockRestore(); renderSpy.mockRestore();
  });

  it('persists canonical typesetMode contour for Heuristic tier when speech bubble is rounded', async () => {
    ((db.images as any).first as any).mockResolvedValue({ id: 15, jobId: 1500,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }) });
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback?.({ activeInpaintId: 'none', bubbleMode: 'heuristic', targetLang: 'en' });
    });
    const source = createCanvas(200, 200);
    const context = source.getContext('2d');
    context.fillStyle = '#000'; context.fillRect(0, 0, 200, 200);
    context.fillStyle = '#fff';
    context.beginPath(); context.arc(100, 100, 45, 0, Math.PI * 2); context.fill();
    const bitmapSpy = vi.spyOn(global, 'createImageBitmap').mockResolvedValue(source as any);
    withOwnership({ texts: ['テスト'], boxes: [{ x: 90, y: 80, w: 20, h: 40 }],
      directions: ['v'], fontSizes: [18], angles: [0],
      polygons: [[{ x: 90, y: 80 }, { x: 110, y: 80 }, { x: 110, y: 120 }, { x: 90, y: 120 }]] });
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));
    await pipelineOrchestrator.runPipeline(1500);
    expect(db.textBlocks.bulkAdd).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({
      typesetMode: 'contour', isRounded: true,
    })]));
    bitmapSpy.mockRestore(); blobSpy.mockRestore();
  });

  it('persists preserved artwork as isArtwork and never paints it', async () => {
    ((db.images as any).first as any).mockResolvedValue({ id: 77, jobId: 7700,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }) });
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback?.({ activeInpaintId: 'none', bubbleMode: 'off', targetLang: 'en' });
    });
    const bitmapSpy = vi.spyOn(global, 'createImageBitmap').mockResolvedValue(createCanvas(200, 200) as any);
    withOwnership({
      texts: ['ドン', 'テスト'],
      boxes: [{ x: 10, y: 10, w: 60, h: 60 }, { x: 10, y: 90, w: 60, h: 60 }],
      polygons: [
        [{ x: 10, y: 10 }, { x: 70, y: 10 }, { x: 70, y: 70 }, { x: 10, y: 70 }],
        [{ x: 10, y: 90 }, { x: 70, y: 90 }, { x: 70, y: 150 }, { x: 10, y: 150 }],
      ],
      artwork: [{ index: 0, kind: 'sound-effect' }],
    });
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));
    const renderSpy = vi.spyOn(canvasTypesetting, 'renderTextBlocksBatch');
    await pipelineOrchestrator.runPipeline(7700);
    const saved = vi.mocked(db.textBlocks.bulkAdd).mock.calls[0][0] as any[];
    // The erase/draw pair: preserved artwork is flagged so Studio keeps its original ink.
    expect(saved[0]).toMatchObject({ originalText: 'ドン', isArtwork: true });
    expect(saved[1]).toMatchObject({ originalText: 'テスト', isArtwork: false });
    // ...and it is never handed to the renderer.
    const rendered = renderSpy.mock.calls[0][1] as any[];
    expect(rendered.map((item) => item.originalText)).toEqual(['テスト']);
    bitmapSpy.mockRestore(); blobSpy.mockRestore(); renderSpy.mockRestore();
  });

  it('never sends preserved artwork or fragments to the translator', async () => {
    ((db.images as any).first as any).mockResolvedValue({ id: 78, jobId: 7800,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }) });
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback?.({ activeInpaintId: 'none', bubbleMode: 'off', targetLang: 'en' });
    });
    const bitmapSpy = vi.spyOn(global, 'createImageBitmap').mockResolvedValue(createCanvas(200, 200) as any);
    withOwnership({
      texts: ['ドン', 'テスト', '断片'],
      boxes: [{ x: 10, y: 10, w: 60, h: 60 }, { x: 10, y: 90, w: 60, h: 60 }, { x: 10, y: 170, w: 60, h: 20 }],
      polygons: [
        [{ x: 10, y: 10 }, { x: 70, y: 10 }, { x: 70, y: 70 }, { x: 10, y: 70 }],
        [{ x: 10, y: 90 }, { x: 70, y: 90 }, { x: 70, y: 150 }, { x: 10, y: 150 }],
        [{ x: 10, y: 170 }, { x: 70, y: 170 }, { x: 70, y: 190 }, { x: 10, y: 190 }],
      ],
      // Index 0 is a sound effect kept as artwork, index 2 an OCR fragment: neither carries dialogue.
      artwork: [{ index: 0, kind: 'sound-effect' }, { index: 2, kind: 'fragment' }],
    });
    const processTranslation = vi.fn().mockResolvedValue(['Hello']);
    (pipelineOrchestrator.getTranslationManager().processTranslation as any) = processTranslation;
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));
    const renderSpy = vi.spyOn(canvasTypesetting, 'renderTextBlocksBatch');

    await pipelineOrchestrator.runPipeline(7800);

    // Only the dialogue line is translated; paying tokens for brush lettering buys nothing
    //, because the result is discarded at render time.
    expect(processTranslation.mock.calls[0][0]).toEqual(['テスト']);
    const saved = vi.mocked(db.textBlocks.bulkAdd).mock.calls[0][0] as any[];
    expect(saved.map((block) => block.originalText)).toEqual(['ドン', 'テスト', '断片']);
    expect(saved.map((block) => block.isArtwork)).toEqual([true, false, true]);
    expect((renderSpy.mock.calls[0][1] as any[]).map((item) => item.originalText)).toEqual(['テスト']);
    bitmapSpy.mockRestore(); blobSpy.mockRestore(); renderSpy.mockRestore();
  });

  it('maps actual render metadata by OCR index and retains fallback only for skipped blocks', async () => {
    ((db.images as any).first as any).mockResolvedValue({ id: 8, jobId: 800,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }) });
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback?.({ activeInpaintId: 'none', bubbleMode: 'off', targetLang: 'en' });
    });
    withOwnership({
      texts: ['Skipped', 'Rendered'],
      boxes: [{ x: 5, y: 6, w: 7, h: 8 }, { x: 10, y: 20, w: 30, h: 40 }],
      typesetBoxes: [undefined, { x: 15, y: 25, w: 35, h: 45 }],
      directions: ['v', 'v'], angles: [12, 37], fontSizes: [11, 18],
      polygons: [undefined, [{ x: 10, y: 20 }, { x: 40, y: 20 }, { x: 40, y: 60 }, { x: 10, y: 60 }]],
    });
    const info: canvasTypesetting.RenderedBlockInfo = {
      fontSize: 17, lines: ['Measured', 'layout'], lineCount: 2,
      textColor: '#123456', strokeColor: '#abcdef', direction: 'h', angle: 0, lineSpacing: 1.2,
      dstPoints: [{ x: 15, y: 25 }, { x: 50, y: 25 }, { x: 50, y: 70 }, { x: 15, y: 70 }],
    };
    const renderSpy = vi.spyOn(canvasTypesetting, 'renderTextBlocksBatch').mockReturnValue([info]);
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));
    await pipelineOrchestrator.runPipeline(800);
    const saved = vi.mocked(db.textBlocks.bulkAdd).mock.calls[0][0] as any[];
    expect(saved[0]).toMatchObject({ posX: 5, posY: 6, width: 7, height: 8, direction: 'v', angle: 12, fontSize: 11 });
    expect(saved[0].lines).toBeUndefined();
    expect(saved[1]).toMatchObject({ posX: 15, posY: 25, width: 35, height: 45,
      direction: 'h', angle: 0, fontSize: 17, lines: info.lines, lineSpacing: 1.2, color: '#123456', strokeColor: '#abcdef' });
    renderSpy.mockRestore(); blobSpy.mockRestore();
  });

  it('detects per-bubble text colors on the original image and feeds them to the renderer', async () => {
    ((db.images as any).first as any).mockResolvedValue({ id: 21, jobId: 2100,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }) });
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback?.({ activeInpaintId: 'none', bubbleMode: 'off', targetLang: 'en' });
    });
    withOwnership({
      texts: ['Blue', 'Plain'],
      boxes: [{ x: 10, y: 20, w: 30, h: 40 }, { x: 60, y: 20, w: 30, h: 40 }],
      polygons: [
        [{ x: 10, y: 20 }, { x: 40, y: 20 }, { x: 40, y: 60 }, { x: 10, y: 60 }],
        [{ x: 60, y: 20 }, { x: 90, y: 20 }, { x: 90, y: 60 }, { x: 60, y: 60 }],
      ],
    });
    const detectSpy = vi.spyOn(textColorDetection, 'detectBlockTextColorsFromContext').mockReturnValue([
      { textColor: '#1473eb', strokeColor: '#ffffff' }, null,
    ]);
    const renderSpy = vi.spyOn(canvasTypesetting, 'renderTextBlocksBatch').mockReturnValue([]);
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));
    await pipelineOrchestrator.runPipeline(2100);
    // Detection ran once against the shared pre-inpaint original raster with the OCR boxes.
    expect(detectSpy).toHaveBeenCalledTimes(1);
    expect(detectSpy.mock.calls[0][1]).toEqual([
      { x: 10, y: 20, w: 30, h: 40 }, { x: 60, y: 20, w: 30, h: 40 },
    ]);
    const renderedBlocks = renderSpy.mock.calls[0][1] as any[];
    // Detected color rides into the block; null detection keeps the renderer fallback.
    expect(renderedBlocks[0]).toMatchObject({ textColor: '#1473eb', strokeColor: '#ffffff' });
    expect(renderedBlocks[1].textColor).toBeUndefined();
    expect(renderedBlocks[1].strokeColor).toBeUndefined();
    detectSpy.mockRestore(); renderSpy.mockRestore(); blobSpy.mockRestore();
  });

  it.each(['en', 'zh'])('persists final %s renderer geometry and layout instead of OCR proposals', async (targetLang) => {
    ((db.images as any).first as any).mockResolvedValue({ id: 7, jobId: 700,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }) });
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback?.({ activeInpaintId: 'none', bubbleMode: 'off', targetLang });
    });
    const bitmapSpy = vi.spyOn(global, 'createImageBitmap').mockResolvedValue(createCanvas(1000, 1000) as any);
    withOwnership({
      texts: ['テスト', 'もう一つ'],
      boxes: [{ x: 100, y: 100, w: 40, h: 60 }, { x: 125, y: 100, w: 40, h: 60 }],
      directions: ['v', 'v'], fontSizes: [2, 2], angles: [37, 37],
      polygons: [
        [{ x: 100, y: 100 }, { x: 140, y: 100 }, { x: 140, y: 160 }, { x: 100, y: 160 }],
        [{ x: 125, y: 100 }, { x: 165, y: 100 }, { x: 165, y: 160 }, { x: 125, y: 160 }],
      ],
    });
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));
    const renderSpy = vi.spyOn(canvasTypesetting, 'renderTextBlocksBatch');
    await pipelineOrchestrator.runPipeline(700);
    const infos = renderSpy.mock.results[0].value as canvasTypesetting.RenderedBlockInfo[];
    const saved = vi.mocked(db.textBlocks.bulkAdd).mock.calls[0][0] as any[];
    expect(saved).toHaveLength(2);
    saved.forEach((block, index) => {
      const info = infos[index];
      expect(info).not.toBeNull();
      const final = canvasTypesetting.getRenderedBlockGeometry(info.dstPoints)!;
      expect(block).toMatchObject({
        posX: final.x, posY: final.y, width: final.w, height: final.h,
        fontSize: info.fontSize, lines: info.lines, direction: 'h', angle: info.angle, lineSpacing: info.lineSpacing,
      });
      expect(block.width).not.toBe(40);
      expect(block.angle).toBe(targetLang === 'en' ? 37 : 0);
    });
    bitmapSpy.mockRestore(); blobSpy.mockRestore(); renderSpy.mockRestore();
  });

  it('passes uncertain bubble fallback to renderer exactly like Disabled and preserves raw inpaint polygons', async () => {
    ((db.images as any).first as any).mockResolvedValue({ id: 4, jobId: 400,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }) });
    let mode = 'off';
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback?.({ activeInpaintId: 'simple', bubbleMode: mode, targetLang: 'en' });
    });
    const original = {
      texts: ['テスト'], boxes: [{ x: 20, y: 20, w: 30, h: 40 }], fontSizes: [16], angles: [0],
      polygons: [[{ x: 20, y: 20 }, { x: 50, y: 20 }, { x: 50, y: 60 }, { x: 20, y: 60 }]],
      rawPolygons: [[{ x: 25, y: 25 }, { x: 45, y: 25 }, { x: 45, y: 55 }, { x: 25, y: 55 }]]
    };
    processImageMock.mockImplementation(async () => structuredClone(original));
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));
    const renderSpy = vi.spyOn(canvasTypesetting, 'renderTextBlocksBatch');
    const eraseSpy = vi.spyOn((pipelineOrchestrator as any).inpaintManager, 'eraseText');
    await pipelineOrchestrator.runPipeline(400);
    const disabledBlocks = structuredClone(renderSpy.mock.calls[0][1]);
    mode = 'heuristic';
    await pipelineOrchestrator.runPipeline(400);
    expect(renderSpy.mock.calls[1][1]).toEqual(disabledBlocks);
    expect(renderSpy.mock.calls[1][1][0].typesetBox).toBeUndefined();
    expect(eraseSpy.mock.calls[0][1]).toEqual(original.rawPolygons);
    expect(eraseSpy.mock.calls[1][1]).toEqual(original.rawPolygons);
    blobSpy.mockRestore();
    renderSpy.mockRestore();
    eraseSpy.mockRestore();
  });

  it('persists typesetBox coordinates to db.textBlocks when bubble carrier is extracted', async () => {
    const mockImageRecord = {
      id: 3,
      jobId: 300,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' })
    };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);

    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback({ activeInpaintId: 'simple', bubbleMode: 'heuristic', targetLang: 'en' });
    });

    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    // Mock OCR result with an explicitly attached typesetBox
    const ocrSpy = vi.spyOn((pipelineOrchestrator as any).ocrManager, 'processImage').mockResolvedValue({
      texts: ['テスト'],
      boxes: [{ x: 50, y: 50, w: 30, h: 80 }],
      typesetBoxes: [{ x: 30, y: 40, w: 70, h: 100 }],
      directions: ['v']
    });

    await pipelineOrchestrator.runPipeline(300);

    expect(db.textBlocks.bulkAdd).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          imageId: 3,
          posX: 30,
          posY: 40,
          width: 70,
          height: 100
        })
      ])
    );

    blobSpy.mockRestore();
    ocrSpy.mockRestore();
  });

  it('reports stage-aware model initialization events with model identities', async () => {
    const mockImageRecord = {
      id: 6,
      jobId: 600,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' })
    };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);

    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback({ activeOcrId: 'v6-medium', activeInpaintId: 'lama-manga', activeEngineId: 'webllm-test', targetLang: 'en' });
    });

    const initEvents: Array<{ jobId: number; phase: string; stage?: string; modelName?: string }> = [];
    const onInit = vi.fn((jobId, phase, stage, modelName) => {
      initEvents.push({ jobId, phase, stage, modelName });
    });

    vi.mocked(InpaintCacheManager.isModelCached).mockResolvedValue(true);
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));
    const ocrSpy = vi.spyOn((pipelineOrchestrator as any).ocrManager, 'processImage')
      .mockImplementation(async (_buf: any, _tier: any, _opts: any, onLifecycle?: any) => {
        onLifecycle?.('started');
        onLifecycle?.('finished');
        return { texts: ['Hello'], boxes: [{ x: 10, y: 10, w: 50, h: 20 }], polygons: [[[10, 10], [60, 10], [60, 30], [10, 30]]] };
      });
    const inpaintSpy = vi.spyOn((pipelineOrchestrator as any).inpaintManager, 'eraseText')
      .mockImplementation(async (_buf: any, _polys: any, _tier: any, _rawMask: any, onLifecycle?: any) => {
        onLifecycle?.('started');
        onLifecycle?.('finished');
        return new ArrayBuffer(8);
      });

    await pipelineOrchestrator.runPipeline(600, onInit);

    expect(initEvents).toContainEqual({ jobId: 600, phase: 'started', stage: 'ocr', modelName: 'v6-medium' });
    expect(initEvents).toContainEqual({ jobId: 600, phase: 'finished', stage: 'ocr', modelName: 'v6-medium' });
    expect(initEvents).toContainEqual({ jobId: 600, phase: 'started', stage: 'inpaint', modelName: 'lama-manga' });
    expect(initEvents).toContainEqual({ jobId: 600, phase: 'finished', stage: 'inpaint', modelName: 'lama-manga' });

    blobSpy.mockRestore();
    ocrSpy.mockRestore();
    inpaintSpy.mockRestore();
  });

  it('supports constructor dependency injection for test isolation', () => {
    const mockOcr = { processImage: vi.fn() } as any;
    const mockInpaint = { eraseText: vi.fn() } as any;
    const mockTranslation = { processTranslation: vi.fn() } as any;
    const mockBubble = { acquireEngine: vi.fn(), destroy: vi.fn() } as any;

    const custom = new (pipelineOrchestrator.constructor as any)({
      ocrManager: mockOcr,
      inpaintManager: mockInpaint,
      translationManager: mockTranslation,
      bubbleManager: mockBubble,
    });

    expect(custom.getOcrManager()).toBe(mockOcr);
    expect(custom.getInpaintManager()).toBe(mockInpaint);
    expect(custom.getTranslationManager()).toBe(mockTranslation);
    expect(custom.getBubbleManager()).toBe(mockBubble);
  });

  it('runs translation and inpainting sequentially when translation engine is webllm', async () => {
    const mockImageRecord = {
      id: 9,
      jobId: 900,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' })
    };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);

    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback({ activeInpaintId: 'simple', activeEngineId: 'webllm', targetLang: 'en' });
    });

    const executionLog: string[] = [];
    pipelineOrchestrator.getTranslationManager().processTranslation = vi.fn().mockImplementation(async () => {
      executionLog.push('translation-start');
      await new Promise((r) => setTimeout(r, 20));
      executionLog.push('translation-end');
      return ['Hello', 'World'];
    });

    pipelineOrchestrator.getInpaintManager().eraseText = vi.fn().mockImplementation(async () => {
      executionLog.push('inpaint-start');
      await new Promise((r) => setTimeout(r, 20));
      executionLog.push('inpaint-end');
      return new ArrayBuffer(8);
    });

    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(900);

    // Verify sequential execution: translation finishes before inpainting starts
    expect(executionLog).toEqual(['translation-start', 'translation-end', 'inpaint-start', 'inpaint-end']);

    blobSpy.mockRestore();
  });

  it('calls inpaintManager.cleanup when inpaintTier is none to prevent zombie models', async () => {
    const mockImageRecord = {
      id: 10,
      jobId: 1000,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' })
    };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);

    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback({ activeInpaintId: 'none', activeEngineId: 'cloudflare-translate', targetLang: 'en' });
    });

    const cleanupMock = vi.fn().mockResolvedValue(undefined);
    pipelineOrchestrator.getInpaintManager().cleanup = cleanupMock;
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(1000);

    expect(cleanupMock).toHaveBeenCalledOnce();

    blobSpy.mockRestore();
  });

  it('explicitly closes createImageBitmap to free backing memory', async () => {
    const mockImageRecord = {
      id: 11,
      jobId: 1100,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' })
    };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);

    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback({ activeInpaintId: 'simple', targetLang: 'en' });
    });

    const mockBitmaps: any[] = [];
    vi.mocked(global.createImageBitmap).mockImplementation(() => {
      const c = createCanvas(100, 100) as any;
      c.close = vi.fn();
      mockBitmaps.push(c);
      return Promise.resolve(c);
    });

    pipelineOrchestrator.getInpaintManager().eraseText = vi.fn().mockResolvedValue(new ArrayBuffer(8));
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(1100);

    expect(mockBitmaps.length).toBeGreaterThanOrEqual(1);
    for (const b of mockBitmaps) {
      expect(b.close).toHaveBeenCalled();
    }

    blobSpy.mockRestore();
  });

  it('calls colorManager.destroy when activeColorId is none to evict VRAM', async () => {
    const mockImageRecord = {
      id: 12,
      jobId: 1200,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' })
    };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);

    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback({ activeInpaintId: 'none', activeColorId: 'none', targetLang: 'en' });
    });

    const destroyMock = vi.fn().mockResolvedValue(undefined);
    pipelineOrchestrator.getColorManager().destroy = destroyMock;
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(1200);

    expect(destroyMock).toHaveBeenCalled();

    blobSpy.mockRestore();
  });

  it('executes colorization before inpainting and feeds colorized buffer into inpaintManager', async () => {
    const mockImageRecord = {
      id: 13,
      jobId: 1300,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' })
    };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);

    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback({ activeInpaintId: 'simple', activeColorId: 'manga-colorization-v2', targetLang: 'en' });
    });

    // Mock resolveInstalledColorTier to return manga-colorization-v2
    vi.spyOn(pipelineOrchestrator as any, 'resolveInstalledColorTier').mockResolvedValue('manga-colorization-v2');

    const colorizedBuffer = new ArrayBuffer(999);
    const colorizeMock = vi.fn().mockResolvedValue(colorizedBuffer);
    pipelineOrchestrator.getColorManager().colorize = colorizeMock;

    const eraseTextMock = vi.fn().mockResolvedValue(new ArrayBuffer(888));
    pipelineOrchestrator.getInpaintManager().eraseText = eraseTextMock;

    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(1300);

    expect(colorizeMock).toHaveBeenCalled();
    // Inpainting must receive the colorized buffer, NOT the original B&W buffer!
    expect(eraseTextMock.mock.calls[0][0]).toBe(colorizedBuffer);
    expect(eraseTextMock.mock.calls[0][2]).toBe('simple');

    blobSpy.mockRestore();
  });

  it('does not mark a job complete after the background already failed it', async () => {
    // The pipeline keeps running when the background abandons the wait, and it used to write
    // `completed` over the stored `error`; the UI then had no failure to show.
    const mockImageRecord = { id: 1, jobId: 1200, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }) };
    ((db.images as any).first as any).mockResolvedValue(mockImageRecord);
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback({ activeInpaintId: 'simple', activeOcrId: 'v6-small', targetLang: 'en' });
    });
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    const jobs = db.translationJobs as unknown as { get: any; update: any };
    jobs.get.mockResolvedValue({ jobId: 1200, status: 'error' });

    await pipelineOrchestrator.runPipeline(1200);
    blobSpy.mockRestore();

    expect(jobs.update).not.toHaveBeenCalledWith(1200, expect.objectContaining({ status: 'completed' }));
  });

  it('audits every block, naming the stage that stopped it', async () => {
    // Which stage dropped a bubble is otherwise only answerable by reading four logs.
    auditMock.isEnabled.mockResolvedValue(true);

    ((db.translationJobs as any).get as any).mockResolvedValue({ jobId: 1200, status: 'processing' });
    ((db.translationJobs as any).update as any).mockResolvedValue(1);
    ((db.images as any).first as any).mockResolvedValue({
      id: 1,
      jobId: 1200,
      rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(1200);

    expect(auditMock.log).toHaveBeenCalledTimes(1);
    const [jobId, blocks] = auditMock.log.mock.calls[0];
    expect(jobId).toBe(1200);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ index: 0, text: 'こんにちは', preserved: false });
    // Every block reports what the engine answered, so "empty" versus "echoed" is visible.
    expect(blocks[0]).toHaveProperty('translatedText');
    auditMock.isEnabled.mockReset();
  });

  it('fails the job instead of baking raw OCR text when the translation waterfall rejects', async () => {
    const jobId = 2000;
    ((db.images as any).first as any).mockResolvedValue({
      id: 20, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    ((db.translationJobs as any).get as any).mockResolvedValue({ jobId, status: 'processing' });
    // A network engine keeps the translation concurrent with colorization/inpainting: the failure
    // has to wait for that promise instead of surfacing as an unhandled rejection.
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback?.({ activeInpaintId: 'none', activeColorId: 'none', activeEngineId: 'gg-translate', targetLang: 'en' });
    });
    (pipelineOrchestrator.getTranslationManager().processTranslation as any) = vi.fn()
      .mockRejectedValue(new Error('Failed to fetch'));
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    await expect(pipelineOrchestrator.runPipeline(jobId)).rejects.toThrow('Failed to fetch');

    expect(db.translationJobs.update).toHaveBeenCalledWith(jobId, {
      status: 'error',
      errorMessage: 'Failed to fetch',
    });
    expect(db.translationJobs.update).not.toHaveBeenCalledWith(
      jobId,
      expect.objectContaining({ status: 'completed' })
    );
    // No page was saved, so raw source text can never reach the reader as a "translation".
    expect(db.images.update).not.toHaveBeenCalled();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'JOB_ERROR',
      payload: expect.objectContaining({ jobId, error: 'Failed to fetch' }),
    }));

    blobSpy.mockRestore();
  });

  it('refuses to cache an untranslated English page as Thai', async () => {
    const jobId = 2100;
    ((db.images as any).first as any).mockResolvedValue({
      id: 21, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    ((db.translationJobs as any).get as any).mockResolvedValue({ jobId, status: 'processing' });
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback?.({
        activeInpaintId: 'none', activeColorId: 'none', bubbleMode: 'off',
        activeOcrId: 'v6-small', sourceLang: 'en', targetLang: 'th',
      });
    });
    withOwnership({
      texts: ['Hello there, how are you?', 'I am fine, thank you.'],
      boxes: [{ x: 10, y: 10, w: 100, h: 50 }, { x: 10, y: 70, w: 100, h: 50 }],
      polygons: [
        [{ x: 10, y: 10 }, { x: 110, y: 10 }, { x: 110, y: 60 }, { x: 10, y: 60 }],
        [{ x: 10, y: 70 }, { x: 110, y: 70 }, { x: 110, y: 120 }, { x: 10, y: 120 }],
      ],
    });
    const sourceLines = ['Hello there, how are you?', 'I am fine, thank you.'];
    (pipelineOrchestrator.getTranslationManager().processTranslation as any) = vi.fn()
      .mockResolvedValue(sourceLines);
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    await expect(pipelineOrchestrator.runPipeline(jobId)).rejects.toThrow(
      'Translation returned no th text; refusing to save untranslated page.'
    );

    expect(db.translationJobs.update).toHaveBeenCalledWith(jobId, {
      status: 'error',
      errorMessage: 'Translation returned no th text; refusing to save untranslated page.',
    });
    expect(db.translationJobs.update).not.toHaveBeenCalledWith(
      jobId,
      expect.objectContaining({ status: 'completed' })
    );
    expect(db.images.update).not.toHaveBeenCalled();

    blobSpy.mockRestore();
  });

  it.each([
    { label: 'an empty array', output: [] as string[] },
    { label: 'empty strings', output: ['', ''] },
  ])(
    'rejects $label translation output instead of caching raw OCR text',
    async ({ output: translationOutput }) => {
      const jobId = 2150;
      ((db.images as any).first as any).mockResolvedValue({
        id: 21, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
      });
      ((db.translationJobs as any).get as any).mockResolvedValue({ jobId, status: 'processing' });
      vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
        callback?.({
          activeInpaintId: 'none', activeColorId: 'none', bubbleMode: 'off',
          activeOcrId: 'v6-small', sourceLang: 'ja', targetLang: 'en',
        });
      });
      (pipelineOrchestrator.getTranslationManager().processTranslation as any) = vi.fn()
        .mockResolvedValue(translationOutput);
      const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

      await expect(pipelineOrchestrator.runPipeline(jobId)).rejects.toThrow(
        'Translation returned empty output; refusing to save untranslated page.'
      );

      expect(db.translationJobs.update).toHaveBeenCalledWith(jobId, {
        status: 'error',
        errorMessage: 'Translation returned empty output; refusing to save untranslated page.',
      });
      expect(db.translationJobs.update).not.toHaveBeenCalledWith(
        jobId,
        expect.objectContaining({ status: 'completed' })
      );
      expect(db.images.update).not.toHaveBeenCalled();

      blobSpy.mockRestore();
    }
  );

  it('records the dominant OCR script on a completed job', async () => {
    const jobId = 2200;
    ((db.images as any).first as any).mockResolvedValue({
      id: 22, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    ((db.translationJobs as any).get as any).mockResolvedValue({ jobId, status: 'processing' });
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback?.({ activeInpaintId: 'none', activeColorId: 'none', bubbleMode: 'off', targetLang: 'en' });
    });
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(jobId);

    expect(db.translationJobs.update).toHaveBeenCalledWith(jobId, expect.objectContaining({
      status: 'completed',
      detectedSourceLang: 'ja',
    }));

    blobSpy.mockRestore();
  });

  it('skips inpainting when a network translation already rejected before inpaint starts', async () => {
    const jobId = 2300;
    ((db.images as any).first as any).mockResolvedValue({
      id: 23, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    ((db.translationJobs as any).get as any).mockResolvedValue({ jobId, status: 'processing' });
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((_message: any, callback: any) => {
      callback?.({ activeInpaintId: 'simple', activeColorId: 'manga-colorization-v2', activeEngineId: 'gg-translate', targetLang: 'th' });
    });
    vi.spyOn(pipelineOrchestrator as any, 'resolveInstalledColorTier').mockResolvedValue('manga-colorization-v2');
    vi.spyOn(pipelineOrchestrator.getColorManager(), 'colorize').mockImplementation(
      async (buf) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return buf;
      }
    );
    (pipelineOrchestrator.getTranslationManager().processTranslation as any) = vi.fn()
      .mockRejectedValue(new Error('Cannot reach Custom API'));
    const eraseSpy = vi.spyOn(pipelineOrchestrator.getInpaintManager(), 'eraseText');
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer').mockResolvedValue(new ArrayBuffer(8));

    await expect(pipelineOrchestrator.runPipeline(jobId)).rejects.toThrow('Cannot reach Custom API');
    expect(eraseSpy).not.toHaveBeenCalled();

    blobSpy.mockRestore();
  });

  it('passes a per-job remote context to OCR and inpaint, then disposes the page session', async () => {
    const jobId = 2400;
    ((db.images as any).first as any).mockResolvedValue({
      id: 24, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    mockPopupStateAndNotices({
      activeOcrId: REMOTE_OCR_ID,
      activeInpaintId: REMOTE_INPAINT_ID,
      activeColorId: 'none',
      activeEngineId: 'gg-translate',
      bubbleMode: 'off',
      targetLang: 'en',
      remoteServers: [remoteServer(true)],
    });
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer')
      .mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(jobId);

    const ocrCall = processImageMock.mock.calls.at(-1)!;
    expect(ocrCall[5]).toMatchObject({
      servers: [expect.objectContaining({ id: 'rsrv_1' })],
      session: expect.any(RemotePageSession),
    });
    const eraseCall = (pipelineOrchestrator.getInpaintManager().eraseText as any).mock.calls.at(-1)!;
    expect(eraseCall[5]).toBe(ocrCall[5]);
    expect(disposeSpy).toHaveBeenCalledTimes(1);

    blobSpy.mockRestore();
  });

  it('omits the cached page session from inpaint after colorization changes the base image', async () => {
    const jobId = 2410;
    ((db.images as any).first as any).mockResolvedValue({
      id: 241, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    mockPopupStateAndNotices({
      activeOcrId: REMOTE_OCR_ID,
      activeInpaintId: REMOTE_INPAINT_ID,
      activeColorId: 'manga-colorization-v2',
      activeEngineId: 'gg-translate',
      bubbleMode: 'off',
      targetLang: 'en',
      remoteServers: [remoteServer(true)],
    });
    const colorTierSpy = vi.spyOn(pipelineOrchestrator as any, 'resolveInstalledColorTier')
      .mockResolvedValue('manga-colorization-v2');
    const colorizedBuffer = new ArrayBuffer(999);
    vi.spyOn(pipelineOrchestrator.getColorManager(), 'colorize')
      .mockResolvedValue(colorizedBuffer);
    const eraseText = vi.fn().mockResolvedValue(new ArrayBuffer(123));
    pipelineOrchestrator.getInpaintManager().eraseText = eraseText;
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer')
      .mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(jobId);

    const ocrContext = processImageMock.mock.calls.at(-1)![5] as {
      servers: unknown;
      session?: unknown;
    };
    const inpaintContext = eraseText.mock.calls.at(-1)![5] as {
      servers: unknown;
      session?: unknown;
    };
    expect(eraseText.mock.calls.at(-1)![0]).toBe(colorizedBuffer);
    expect(ocrContext.session).toBeInstanceOf(RemotePageSession);
    expect(inpaintContext.session).toBeUndefined();
    expect(inpaintContext.servers).toBe(ocrContext.servers);

    colorTierSpy.mockRestore();
    blobSpy.mockRestore();
  });

  it('aborts a job when remote inpaint fails and the server is fail-loud', async () => {
    const jobId = 2500;
    ((db.images as any).first as any).mockResolvedValue({
      id: 25, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    const notices = mockPopupStateAndNotices({
      activeOcrId: 'v6-small',
      activeInpaintId: REMOTE_INPAINT_ID,
      activeColorId: 'none',
      activeEngineId: 'gg-translate',
      bubbleMode: 'off',
      targetLang: 'en',
      remoteServers: [remoteServer(false)],
    });
    const error = remoteInpaintError();
    const eraseText = vi.fn().mockRejectedValueOnce(error);
    pipelineOrchestrator.getInpaintManager().eraseText = eraseText;
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer')
      .mockResolvedValue(new ArrayBuffer(8));

    await expect(pipelineOrchestrator.runPipeline(jobId)).rejects.toBe(error);

    expect(notices).toHaveLength(0);
    expect(eraseText).toHaveBeenCalledTimes(1);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(db.images.update).not.toHaveBeenCalled();

    blobSpy.mockRestore();
  });

  it('notifies and retries only inpainting locally when the server allows fallback', async () => {
    const jobId = 2600;
    ((db.images as any).first as any).mockResolvedValue({
      id: 26, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    const notices = mockPopupStateAndNotices({
      activeOcrId: 'v6-small',
      activeInpaintId: REMOTE_INPAINT_ID,
      activeColorId: 'none',
      activeEngineId: 'gg-translate',
      bubbleMode: 'off',
      targetLang: 'en',
      remoteServers: [remoteServer(true)],
    });
    const eraseText = vi.fn()
      .mockRejectedValueOnce(remoteInpaintError())
      .mockResolvedValueOnce(new ArrayBuffer(123));
    pipelineOrchestrator.getInpaintManager().eraseText = eraseText;
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer')
      .mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(jobId);

    expect(eraseText).toHaveBeenCalledTimes(2);
    expect(eraseText.mock.calls[0][2]).toBe(REMOTE_INPAINT_ID);
    expect(eraseText.mock.calls[1][2]).toBe('telea');
    expect(notices).toContainEqual(expect.objectContaining({
      jobId,
      stage: 'inpaint',
      serverName: 'Kaggle',
      fallbackLabel: 'telea',
    }));
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(db.translationJobs.update).toHaveBeenCalledWith(
      jobId,
      expect.objectContaining({ status: 'completed', inpaintTier: 'telea' }),
    );

    blobSpy.mockRestore();
  });

  it('aborts a job when remote inpaint throws a non-RemoteServerError and the server is fail-loud', async () => {
    const jobId = 2510;
    ((db.images as any).first as any).mockResolvedValue({
      id: 251, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    const notices = mockPopupStateAndNotices({
      activeOcrId: 'v6-small',
      activeInpaintId: REMOTE_INPAINT_ID,
      activeColorId: 'none',
      activeEngineId: 'gg-translate',
      bubbleMode: 'off',
      targetLang: 'en',
      remoteServers: [remoteServer(false)],
    });
    // A composite failure surfaces as a DOM/TypeError, not a RemoteServerError. The remote policy
    // must still decide: fail-loud means abort, never silently deliver the source page.
    const error = new TypeError('compositeInpaintPatches could not draw the patch');
    const eraseText = vi.fn().mockRejectedValueOnce(error);
    pipelineOrchestrator.getInpaintManager().eraseText = eraseText;
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer')
      .mockResolvedValue(new ArrayBuffer(8));

    await expect(pipelineOrchestrator.runPipeline(jobId)).rejects.toBe(error);

    expect(notices).toHaveLength(0);
    expect(eraseText).toHaveBeenCalledTimes(1);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(db.images.update).not.toHaveBeenCalled();

    blobSpy.mockRestore();
  });

  it('retries remote inpaint locally after a non-RemoteServerError when fallback is enabled', async () => {
    const jobId = 2610;
    ((db.images as any).first as any).mockResolvedValue({
      id: 261, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    const notices = mockPopupStateAndNotices({
      activeOcrId: 'v6-small',
      activeInpaintId: REMOTE_INPAINT_ID,
      activeColorId: 'none',
      activeEngineId: 'gg-translate',
      bubbleMode: 'off',
      targetLang: 'en',
      remoteServers: [remoteServer(true)],
    });
    const eraseText = vi.fn()
      .mockRejectedValueOnce(new TypeError('compositeInpaintPatches could not draw the patch'))
      .mockResolvedValueOnce(new ArrayBuffer(123));
    pipelineOrchestrator.getInpaintManager().eraseText = eraseText;
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer')
      .mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(jobId);

    expect(eraseText).toHaveBeenCalledTimes(2);
    expect(eraseText.mock.calls[0][2]).toBe(REMOTE_INPAINT_ID);
    expect(eraseText.mock.calls[1][2]).toBe('telea');
    expect(notices).toContainEqual(expect.objectContaining({
      jobId,
      stage: 'inpaint',
      serverName: 'Kaggle',
      fallbackLabel: 'telea',
      reason: 'compositeInpaintPatches could not draw the patch',
    }));
    expect(db.translationJobs.update).toHaveBeenCalledWith(
      jobId,
      expect.objectContaining({ status: 'completed' }),
    );

    blobSpy.mockRestore();
  });

  it('aborts a job when remote OCR fails and the server is fail-loud', async () => {
    const jobId = 2700;
    ((db.images as any).first as any).mockResolvedValue({
      id: 27, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    const notices = mockPopupStateAndNotices({
      activeOcrId: REMOTE_OCR_ID,
      activeInpaintId: 'none',
      activeColorId: 'none',
      bubbleMode: 'off',
      targetLang: 'en',
      remoteServers: [remoteServer(false)],
    });
    const error = remoteOcrError();
    processImageMock.mockRejectedValueOnce(error);
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer')
      .mockResolvedValue(new ArrayBuffer(8));

    await expect(pipelineOrchestrator.runPipeline(jobId)).rejects.toBe(error);

    expect(notices).toHaveLength(0);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(db.images.update).not.toHaveBeenCalled();

    blobSpy.mockRestore();
  });

  it('fails loudly when remote OCR falls back but no local OCR model is cached', async () => {
    const jobId = 2800;
    ((db.images as any).first as any).mockResolvedValue({
      id: 28, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    const notices = mockPopupStateAndNotices({
      activeOcrId: REMOTE_OCR_ID,
      activeInpaintId: 'none',
      activeColorId: 'none',
      bubbleMode: 'off',
      targetLang: 'en',
      remoteServers: [remoteServer(true)],
    });
    processImageMock.mockRejectedValueOnce(remoteOcrError());
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer')
      .mockResolvedValue(new ArrayBuffer(8));

    await expect(pipelineOrchestrator.runPipeline(jobId)).rejects.toThrow(
      'Remote OCR failed and no local OCR model is cached.',
    );

    expect(notices).toHaveLength(0);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(db.images.update).not.toHaveBeenCalled();

    blobSpy.mockRestore();
  });

  it('notifies and retries OCR with a cached local tier when fallback is enabled', async () => {
    const jobId = 2900;
    ((db.images as any).first as any).mockResolvedValue({
      id: 29, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    const notices = mockPopupStateAndNotices({
      activeOcrId: REMOTE_OCR_ID,
      activeInpaintId: 'none',
      activeColorId: 'none',
      bubbleMode: 'off',
      targetLang: 'en',
      remoteServers: [remoteServer(true)],
    });
    ocrCacheMock.isModelCached.mockImplementation(async (tierId: string) => tierId === 'v6-tiny');
    processImageMock.mockRejectedValueOnce(remoteOcrError());
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer')
      .mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(jobId);

    expect(processImageMock).toHaveBeenNthCalledWith(
      1,
      expect.any(ArrayBuffer),
      REMOTE_OCR_ID,
      expect.any(Object),
      expect.any(Function),
      undefined,
      expect.anything(),
    );
    expect(processImageMock).toHaveBeenNthCalledWith(
      2,
      expect.any(ArrayBuffer),
      'v6-tiny',
      expect.any(Object),
      expect.any(Function),
      undefined,
      expect.anything(),
    );
    expect(notices).toContainEqual(expect.objectContaining({
      jobId,
      stage: 'ocr',
      serverName: 'Kaggle',
      fallbackLabel: 'v6-tiny',
    }));
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(db.translationJobs.update).toHaveBeenCalledWith(
      jobId,
      expect.objectContaining({ status: 'completed', ocrEngineId: 'v6-tiny' }),
    );

    blobSpy.mockRestore();
  });

  it('rethrows a fail-loud bubble failure instead of retrying OCR on another server', async () => {
    const jobId = 2710;
    ((db.images as any).first as any).mockResolvedValue({
      id: 271, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    ((db.translationJobs as any).get as any).mockResolvedValue({ jobId, status: 'processing' });
    const notices = mockPopupStateAndNotices({
      activeOcrId: REMOTE_OCR_ID,
      activeInpaintId: 'none',
      activeColorId: 'none',
      activeEngineId: 'gg-translate',
      bubbleMode: 'remote:rsrv_2:bubble-1',
      targetLang: 'en',
      remoteServers: [
        remoteServer(true),
        remoteServer(false, undefined, { id: 'rsrv_2', name: 'Kaggle Layout' }),
      ],
    });
    const bubbleError = new RemoteServerError('Kaggle Layout bubble detection failed', {
      code: 'UPSTREAM_UNAVAILABLE',
      serverName: 'Kaggle Layout',
      httpStatus: 502,
    });
    const acquireEngine = vi
      .spyOn(pipelineOrchestrator.getBubbleManager(), 'acquireEngine')
      .mockRejectedValue(bubbleError);
    // Balloon ownership runs inside the OCR stage, so this is the path a bubble failure takes.
    processImageMock.mockImplementationOnce(async (
      _buffer: ArrayBuffer,
      _tier: string,
      _context: unknown,
      _onInitialization: unknown,
      options?: { partitionLines?: (lines: any[]) => Promise<number[]> },
    ) => {
      await options?.partitionLines?.([{
        box: { x: 10, y: 10, w: 100, h: 50 },
        polygon: [
          { x: 10, y: 10 }, { x: 110, y: 10 },
          { x: 110, y: 60 }, { x: 10, y: 60 },
        ],
        text: 'こんにちは',
        score: 1,
        fontSize: 16,
        direction: 'h',
      }]);
      return { texts: [], boxes: [], polygons: [] };
    });
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer')
      .mockResolvedValue(new ArrayBuffer(8));

    await expect(pipelineOrchestrator.runPipeline(jobId)).rejects.toMatchObject({
      name: 'RemoteStageFailLoudError',
      stage: 'bubble',
      cause: bubbleError,
    });

    // The bubble error is not an OCR failure: no OCR fallback notice and no second OCR attempt.
    expect(notices).toHaveLength(0);
    expect(processImageMock).toHaveBeenCalledTimes(1);
    expect(db.images.update).not.toHaveBeenCalled();
    expect(disposeSpy).toHaveBeenCalledTimes(1);

    acquireEngine.mockRestore();
    blobSpy.mockRestore();
  });

  it('retries remote OCR locally when a fail-loud bubble server targets another server', async () => {
    const jobId = 2910;
    ((db.images as any).first as any).mockResolvedValue({
      id: 291, jobId, rawImageBlob: new Blob(['fake image data'], { type: 'image/png' }),
    });
    ((db.translationJobs as any).get as any).mockResolvedValue({ jobId, status: 'processing' });
    const notices = mockPopupStateAndNotices({
      activeOcrId: REMOTE_OCR_ID,
      activeInpaintId: 'none',
      activeColorId: 'none',
      activeEngineId: 'gg-translate',
      bubbleMode: 'remote:rsrv_2:bubble-1',
      targetLang: 'en',
      remoteServers: [
        remoteServer(true),
        remoteServer(false, undefined, { id: 'rsrv_2', name: 'Kaggle Layout' }),
      ],
    });
    ocrCacheMock.isModelCached.mockImplementation(async (tierId: string) => tierId === 'v6-tiny');
    processImageMock.mockRejectedValueOnce(remoteOcrError());
    // The retry succeeds, so the fail-loud bubble server never raises and must not disable OCR's
    // own local fallback just because it belongs to a different server.
    const acquireEngine = vi
      .spyOn(pipelineOrchestrator.getBubbleManager(), 'acquireEngine')
      .mockResolvedValue({
        engine: {
          acquireGeometry: vi.fn().mockResolvedValue({
            tier: 'heuristic',
            pageWidth: 100,
            pageHeight: 100,
            proposals: [null, null],
            carriers: [
              { x: 10, y: 10, w: 100, h: 50 },
              { x: 10, y: 70, w: 100, h: 50 },
            ],
            shapes: [undefined, undefined],
          }),
        } as any,
        release: vi.fn(),
      });
    const blobSpy = vi.spyOn(pipelineOrchestrator as any, 'blobToArrayBuffer')
      .mockResolvedValue(new ArrayBuffer(8));

    await pipelineOrchestrator.runPipeline(jobId);

    expect(processImageMock).toHaveBeenNthCalledWith(
      2,
      expect.any(ArrayBuffer),
      'v6-tiny',
      expect.any(Object),
      expect.any(Function),
      expect.objectContaining({ partitionLines: expect.any(Function) }),
      expect.anything(),
    );
    expect(notices).toContainEqual(expect.objectContaining({
      jobId,
      stage: 'ocr',
      serverName: 'Kaggle',
      fallbackLabel: 'v6-tiny',
    }));
    expect(db.translationJobs.update).toHaveBeenCalledWith(
      jobId,
      expect.objectContaining({ status: 'completed', ocrEngineId: 'v6-tiny' }),
    );

    acquireEngine.mockRestore();
    blobSpy.mockRestore();
  });
});
