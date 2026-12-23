// Phase 8: the sidebar sync badge, booted from index.html + src/main.js in jsdom
// with no sync platform configured (the default "This device only" state).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(resolve(here, '../../index.html'), 'utf8');
const $ = (s) => document.querySelector(s);
let state;

beforeAll(async () => {
  vi.resetModules();
  delete window.billableDesktop;
  const runtime = await import('../../src/sync/runtime.js');
  runtime.setSyncRuntimeOptions({ env: {}, setTimer: () => 0, clearTimer: () => {} });
  globalThis.indexedDB = new IDBFactory();
  document.documentElement.innerHTML = html.replace(/<script[\s\S]*?<\/script>/gi, '');
  const main = await import('../../src/main.js');
  await main.appReady;
  ({ state } = await import('../../src/state.js'));
  await state.syncReady;
});

afterAll(() => { if (state.sync) state.sync.dispose(); });

describe('sidebar sync badge', () => {
  it('shows "This device only" at the bottom of the rail by default', () => {
    const badge = $('#syncBadge');
    expect(badge.dataset.state).toBe('device');
    expect(badge.hidden).toBe(false);
    expect($('#syncBadgeText').textContent).toBe('This device only');
    expect(badge.textContent.trim()).toBe('This device only');
    expect($('.rail').lastElementChild).toBe(badge);
    expect($('.rail-footer')).toBeNull();
  });

  it('has an accessible name that starts with the visible text, and is not a live region', () => {
    const badge = $('#syncBadge');
    expect(badge.getAttribute('aria-label')).toBe('This device only. Sync is not set up. Open sync settings.');
    expect(badge.title).toBe('Sync: Sync is not set up');
    expect(badge.closest('[aria-live]')).toBeNull();
  });

  it('click opens Settings and focuses the sync card', () => {
    expect($('#view-settings').classList.contains('active')).toBe(false);
    $('#syncBadge').click();
    expect($('#view-settings').classList.contains('active')).toBe(true);
    expect(document.activeElement).toBe($('#syncCard'));
  });

  it('has one decorative icon per state and no emoji brand mark', () => {
    const icons = [...$('#syncBadge').querySelectorAll('svg')];
    expect(icons.map((i) => i.getAttribute('class'))).toEqual(['ic-synced', 'ic-syncing', 'ic-offline', 'ic-device']);
    for (const i of icons) expect(i.getAttribute('aria-hidden')).toBe('true');
    expect($('.brand-mark svg').getAttribute('aria-hidden')).toBe('true');
    expect($('.brand-mark').textContent.trim()).toBe('');
    expect($('.brand').textContent).not.toContain('🧾');
  });
});
