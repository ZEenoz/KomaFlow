import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, BookOpen, ChevronRight, Loader } from 'lucide-react';
import type { ChapterZipStatus } from '../../content/chapterZip';
import { sendToActiveTopFrame } from '../services/topFrameMessaging';

/** Poll cadence for the background queue summary. */
const QUEUE_POLL_INTERVAL_MS = 2500;
/** Poll cadence for chapter readiness while ZIP export is idle. */
const ZIP_IDLE_POLL_INTERVAL_MS = 2000;
/** Poll cadence while a ZIP export is running. */
const ZIP_BUSY_POLL_INTERVAL_MS = 400;

interface QueueJobStatus {
  id?: number;
  srcUrl?: string;
  status?: 'queued' | 'downloading' | 'processing' | 'completed' | 'error';
  timestamp?: number;
}

interface QueueStatusResponse {
  status?: string;
  jobs?: QueueJobStatus[];
}

interface QueueCounts {
  processing: number;
  queued: number;
  done: number;
}

interface HomeLivePulseProps {
  onOpenBatch: () => void;
}

/**
 * Orders duplicate queue rows by their last transition, matching the Batch panel.
 *
 * @param job - Queue row.
 * @returns Its transition id/timestamp, or -1 when absent.
 */
function jobRecency(job: QueueJobStatus): number {
  return job.id ?? job.timestamp ?? -1;
}

/**
 * Counts the newest queue row per source URL.
 *
 * @param jobs - Raw queue rows.
 * @returns Processing, queued, and completed counts.
 */
function countQueueJobs(jobs: readonly QueueJobStatus[]): QueueCounts {
  const newest = new Map<string, QueueJobStatus>();
  for (const job of jobs) {
    if (!job.srcUrl) continue;
    const current = newest.get(job.srcUrl);
    if (!current || jobRecency(job) >= jobRecency(current)) newest.set(job.srcUrl, job);
  }

  const counts: QueueCounts = { processing: 0, queued: 0, done: 0 };
  for (const job of newest.values()) {
    if (job.status === 'processing' || job.status === 'downloading') counts.processing += 1;
    else if (job.status === 'queued') counts.queued += 1;
    else if (job.status === 'completed') counts.done += 1;
  }
  return counts;
}

/**
 * Reads the background translation queue for the active Home chapter progress card.
 *
 * @returns Queue rows, or an empty list when the runtime is unreachable.
 */
async function fetchQueueJobs(): Promise<QueueJobStatus[]> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return [];
  try {
    const response = (await chrome.runtime.sendMessage({
      type: 'GET_QUEUE_STATUS',
    })) as QueueStatusResponse;
    return response?.status === 'success' && Array.isArray(response.jobs) ? response.jobs : [];
  } catch {
    return [];
  }
}

/**
 * Contextual chapter translation progress bar and reader/ZIP controls placed directly below Presets.
 *
 * @param props - Batch navigation callback.
 * @returns The chapter progress card, or null when the active tab has nothing in flight or translated.
 */
export default function HomeLivePulse({ onOpenBatch }: HomeLivePulseProps) {
  const [jobs, setJobs] = useState<QueueJobStatus[]>([]);
  const [zipStatus, setZipStatus] = useState<ChapterZipStatus | null>(null);
  const [exporting, setExporting] = useState(false);
  const mountedRef = useRef(true);
  const exportingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshQueue = useCallback(async () => {
    const nextJobs = await fetchQueueJobs();
    if (mountedRef.current) setJobs(nextJobs);
  }, []);

  const refreshZipStatus = useCallback(async () => {
    const status = await sendToActiveTopFrame<ChapterZipStatus>('GET_CHAPTER_ZIP_STATUS');
    if (mountedRef.current) setZipStatus(status);
  }, []);

  useEffect(() => {
    void refreshQueue();
    const timer = setInterval(() => void refreshQueue(), QUEUE_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [refreshQueue]);

  const zipBusy = Boolean(exporting || zipStatus?.busy);
  const zipPollInterval = zipBusy ? ZIP_BUSY_POLL_INTERVAL_MS : ZIP_IDLE_POLL_INTERVAL_MS;
  useEffect(() => {
    void refreshZipStatus();
    const timer = setInterval(() => void refreshZipStatus(), zipPollInterval);
    return () => clearInterval(timer);
  }, [refreshZipStatus, zipPollInterval]);

  const counts = useMemo(() => countQueueJobs(jobs), [jobs]);
  const activeJobs = counts.processing + counts.queued;
  const totalQueued = counts.processing + counts.queued + counts.done;
  const translatedPages = zipStatus?.total ?? 0;
  const progressPercent = activeJobs > 0 && totalQueued > 0
    ? Math.round((counts.done / totalQueued) * 100)
    : translatedPages > 0
      ? 100
      : 0;

  /** @returns Nothing; opens the distraction-free reader and dismisses the popup. */
  const handleOpenReader = async (): Promise<void> => {
    await sendToActiveTopFrame('OPEN_CHAPTER_READER');
    window.close();
  };

  /** @returns Nothing; starts a chapter ZIP export and mirrors its live status. */
  const handleExport = async (): Promise<void> => {
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    try {
      const status = await sendToActiveTopFrame<ChapterZipStatus>('EXPORT_CHAPTER_ZIP');
      if (mountedRef.current && status) setZipStatus(status);
    } finally {
      exportingRef.current = false;
      if (mountedRef.current) {
        setExporting(false);
        void refreshZipStatus();
      }
    }
  };

  if (activeJobs === 0 && translatedPages === 0) return null;

  return (
    <section
      aria-label="Chapter translation progress"
      className="flex flex-col gap-2.5 rounded-xl border border-[var(--color-dust)]/30 bg-[var(--color-vellum)] p-3"
    >
      <button
        type="button"
        onClick={onOpenBatch}
        title="Open the Chapter translation queue"
        className="flex w-full flex-col gap-2 text-left transition-colors cursor-pointer group"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[var(--color-ink)]">
              {activeJobs > 0
                ? 'Chapter translation'
                : `${translatedPages} translated ${translatedPages === 1 ? 'page' : 'pages'} ready`}
            </div>
            <div className="truncate font-mono text-[11px] tabular-nums text-[var(--color-muted)]">
              {activeJobs > 0
                ? `Processing ${counts.processing} · Queued ${counts.queued} · Done ${counts.done}`
                : 'Open Chapter tab to manage or retranslate'}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <span className="font-mono text-xs font-medium tabular-nums text-[var(--color-editorial)]">
              {progressPercent}%
            </span>
            <ChevronRight
              size={14}
              strokeWidth={1.5}
              className="text-[var(--color-muted)] transition-transform group-hover:translate-x-0.5"
            />
          </div>
        </div>

        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-paper)]">
          <div
            className="h-full rounded-full bg-[var(--color-editorial)] transition-[width] duration-300"
            style={{ width: `${progressPercent}%` }}
          />
        </div>
      </button>

      {translatedPages > 0 ? (
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={handleOpenReader}
            title="Open the distraction-free chapter reader"
            className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-[var(--color-dust)]/35 bg-[var(--color-paper)] px-2.5 text-xs font-medium text-[var(--color-ink)] transition-colors hover:border-[var(--color-editorial)]/60 hover:text-[var(--color-editorial)] cursor-pointer"
          >
            <BookOpen size={14} strokeWidth={1.5} className="shrink-0 text-[var(--color-editorial)]" />
            <span className="truncate tabular-nums">{`Reader (${translatedPages})`}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleExport()}
            disabled={zipBusy}
            title="Download all translated pages as a ZIP archive"
            className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-[var(--color-dust)]/35 bg-[var(--color-paper)] px-2.5 text-xs font-medium text-[var(--color-ink)] transition-colors hover:border-[var(--color-editorial)]/60 hover:text-[var(--color-editorial)] disabled:cursor-wait disabled:opacity-60 cursor-pointer"
          >
            {zipBusy ? (
              <Loader size={14} strokeWidth={1.5} className="shrink-0 animate-spin text-[var(--color-editorial)]" />
            ) : (
              <Archive size={14} strokeWidth={1.5} className="shrink-0 text-[var(--color-editorial)]" />
            )}
            <span className="truncate tabular-nums">
              {zipBusy
                ? `Exporting${zipStatus && zipStatus.percent > 0 ? ` ${zipStatus.percent}%` : '…'}`
                : 'ZIP'}
            </span>
          </button>
        </div>
      ) : null}
    </section>
  );
}
