import { describe, it, expect, vi } from 'vitest';

vi.hoisted(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).chrome = {
    ...((globalThis as any).chrome || {}),
    runtime: {
      ...((globalThis as any).chrome?.runtime || {}),
      onMessage: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
  };
});

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import SettingsView from './SettingsView';
import { DEFAULT_POPUP_STATE, type PopupState } from '../../shared/types';

/**
 * Clicks a sub-tab button in the Settings 4-tab bar by its visible label.
 *
 * @param container - Rendered SettingsView container.
 * @param label - Sub-tab label.
 * @returns Nothing.
 */
async function openSubTab(container: HTMLElement, label: string): Promise<void> {
  const tablist = container.querySelector('[role="tablist"][aria-label="Settings categories"]');
  const btn = Array.from(tablist?.querySelectorAll<HTMLButtonElement>('button[role="tab"]') ?? []).find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  expect(btn).toBeDefined();
  await act(async () => {
    btn?.click();
  });
}

describe('SettingsView', () => {
  it('renders OCR under Pipeline and Render Font under Type sub-tab with preset selection', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const updateState = vi.fn();

    const state: PopupState = {
      ...DEFAULT_POPUP_STATE,
      renderFontPresetId: 'standard',
    };

    await act(async () => {
      root.render(<SettingsView state={state} updateState={updateState} />);
    });

    const pipelineHeadings = Array.from(container.querySelectorAll('h2'));
    expect(pipelineHeadings.some((heading) => heading.textContent === 'OCR Engine')).toBe(true);

    await openSubTab(container, 'Type');

    const typeHeadings = Array.from(container.querySelectorAll('h2'));
    expect(typeHeadings.some((heading) => heading.textContent === 'Render Font')).toBe(true);

    const trigger = container.querySelector('button[aria-label="Render Font"]') as HTMLButtonElement | null;
    expect(trigger?.textContent).toContain('Standard');

    await act(async () => {
      trigger?.click();
    });

    const fontButtons = Array.from(trigger?.parentElement?.querySelectorAll('button') ?? []);
    const optionLabels = fontButtons
      .slice(1)
      .map((button) => button.querySelector('span')?.textContent?.trim())
      .filter(Boolean);
    for (const expected of ['Standard', 'Wild Words', 'Anime Ace', 'Comic Hand', 'Serif', 'Monospace']) {
      expect(optionLabels).toContain(expected);
    }
    const downloadButtons = trigger?.parentElement?.querySelectorAll('button[aria-label^="Download"]') ?? [];
    expect(downloadButtons.length).toBeGreaterThanOrEqual(10);

    const wildWordsOption = fontButtons.find(
      (button) => button.querySelector('span')?.textContent?.trim() === 'Wild Words',
    );
    await act(async () => {
      wildWordsOption?.click();
    });

    expect(updateState).toHaveBeenCalledWith({ renderFontPresetId: 'comic' });

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('renders Manual Selection Method under Reading sub-tab regardless of isAuto and handles mode changes', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const updateState = vi.fn();

    const state: PopupState = {
      ...DEFAULT_POPUP_STATE,
      isAuto: true,
      manualMode: 'hover',
    };

    await act(async () => {
      root.render(<SettingsView state={state} updateState={updateState} />);
    });

    await openSubTab(container, 'Reading');

    const manualMethodHeader = Array.from(container.querySelectorAll('span')).find(
      (span) => span.textContent === 'Manual Selection Method',
    );
    expect(manualMethodHeader).toBeDefined();

    const buttons = Array.from(container.querySelectorAll('button'));
    const hoverBtn = buttons.find((btn) => btn.textContent?.trim() === 'Hover');
    const persistentBtn = buttons.find((btn) => btn.textContent?.trim() === 'Persistent');

    expect(hoverBtn).toBeDefined();
    expect(persistentBtn).toBeDefined();
    expect(hoverBtn?.className).toContain('bg-[var(--color-paper)]');

    await act(async () => {
      persistentBtn?.click();
    });

    expect(updateState).toHaveBeenCalledWith({ manualMode: 'persistent' });

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('renders integration action buttons across Reading and System sub-tabs with edit icon using color-editorial', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const updateState = vi.fn();

    await act(async () => {
      root.render(<SettingsView state={DEFAULT_POPUP_STATE} updateState={updateState} />);
    });

    await openSubTab(container, 'Reading');
    for (const label of ['Name Dictionary', 'Custom Prompt', 'Site Rules & Domains']) {
      const labelSpan = Array.from(container.querySelectorAll('span')).find(
        (span) => span.textContent?.trim() === label,
      );
      expect(labelSpan).toBeDefined();
      const pencilSvg = labelSpan?.closest('button')?.querySelector('svg.lucide-pencil');
      expect(pencilSvg).toBeDefined();
      expect(pencilSvg?.classList.contains('text-[var(--color-editorial)]')).toBe(true);
    }

    await openSubTab(container, 'System');
    for (const label of ['Manage Custom APIs', 'Configure Fallback Chain']) {
      const labelSpan = Array.from(container.querySelectorAll('span')).find(
        (span) => span.textContent?.trim() === label,
      );
      expect(labelSpan).toBeDefined();
      const pencilSvg = labelSpan?.closest('button')?.querySelector('svg.lucide-pencil');
      expect(pencilSvg).toBeDefined();
      expect(pencilSvg?.classList.contains('text-[var(--color-editorial)]')).toBe(true);
    }

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
