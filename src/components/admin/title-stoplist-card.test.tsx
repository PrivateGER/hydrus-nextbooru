/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TitleStoplistCard } from './title-stoplist-card';
import { useTitleStoplist } from '@/hooks/admin/use-title-stoplist';

let container: HTMLDivElement;
let root: Root;
let stored: string;
let pending: boolean;
let saved: unknown[];
const setMessage = vi.fn();

function Harness() {
  const stoplist = useTitleStoplist(setMessage, () => {});
  return <TitleStoplistCard stoplist={stoplist} />;
}

async function flush() {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
}
const saveButton = () =>
  [...container.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === 'Save')!;
const textarea = () => container.querySelector('textarea')!;

async function type(value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(textarea(), value);
    textarea().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('TitleStoplistCard', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    stored = 'うずめ';
    pending = false;
    saved = [];
    setMessage.mockReset();
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { stoplist: string };
        saved.push(body);
        stored = body.stoplist.split('\n').map((line) => line.trim()).filter(Boolean).join('\n');
        pending = true;
      }
      const entries = stored ? stored.split('\n').length : 0;
      return new Response(JSON.stringify({
        stoplist: stored, entries, pendingReconcile: pending, limits: { maxEntries: 500, maxEntryLength: 200 },
      }), { status: 200 });
    }));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('shows the stored list with save disabled until it is edited', async () => {
    await act(async () => root.render(<Harness />));
    await flush();

    expect(textarea().value).toBe('うずめ');
    expect(container.textContent).toContain('1 title applied');
    expect(saveButton().disabled).toBe(true);

    await type('うずめ\nntr');
    expect(saveButton().disabled).toBe(false);
  });

  it('saves the list and says the next sync applies it', async () => {
    await act(async () => root.render(<Harness />));
    await flush();

    await type('うずめ\n  ntr  ');
    await act(async () => saveButton().click());
    await flush();

    expect(saved).toEqual([{ stoplist: 'うずめ\n  ntr  ' }]);
    expect(textarea().value).toBe('うずめ\nntr');
    expect(saveButton().disabled).toBe(true);
    expect(container.textContent).toContain('next sync');
    expect(setMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'success' }));
  });
});
