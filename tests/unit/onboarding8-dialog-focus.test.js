// Phase 8: the reusable dialog keyboard/focus helper (src/ui/dialogFocus.js).
import { describe, it, expect, beforeEach, vi } from 'vitest';

let openDialog;
const $ = (s) => document.querySelector(s);
const key = (k, opts = {}, target = document.activeElement) => {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts });
  target.dispatchEvent(e);
  return e;
};
const inert = () => $('.app').hasAttribute('inert');

beforeEach(async () => {
  vi.resetModules();
  document.body.innerHTML = `
    <div class="app"><button class="nav-item active" id="nav">Nav</button><button id="opener">Open</button></div>
    <div id="one"><h2 id="t" tabindex="-1">Title</h2><button id="a">A</button><button id="b" aria-disabled="true">B</button>
      <button disabled>No</button><button id="c">C</button><div hidden><button>No</button></div><div style="display:none"><button>No</button></div></div>
    <div id="two"><button id="x">X</button></div>
    <div class="modal-overlay" id="other"><button id="o">O</button></div>`;
  ({ openDialog } = await import('../../src/ui/dialogFocus.js'));
});

describe('openDialog', () => {
  it('focuses initialFocus (element or function), else the dialog itself', () => {
    openDialog($('#one'), { initialFocus: $('#t') })();
    openDialog($('#one'), { initialFocus: () => $('#c') });
    expect(document.activeElement).toBe($('#c'));
    openDialog($('#two'));
    expect(document.activeElement).toBe($('#two'));
  });

  it('wraps Tab and Shift+Tab at the edges and leaves the moves in between to the browser', () => {
    openDialog($('#one'), { initialFocus: $('#t') });
    expect(key('Tab').defaultPrevented).toBe(false); // title -> A
    expect(key('Tab', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe($('#c'));
    expect(key('Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe($('#a'));
    expect(key('Tab').defaultPrevented).toBe(false);
    key('Tab', { shiftKey: true });
    expect(document.activeElement).toBe($('#c'));
  });

  it('recomputes the stops on every Tab', () => {
    openDialog($('#one'), { initialFocus: $('#a') });
    $('#c').disabled = true;
    key('Tab', { shiftKey: true });
    expect(document.activeElement).toBe($('#b')); // aria-disabled stays reachable
    $('#a').hidden = true;
    key('Tab');
    expect(document.activeElement).toBe($('#b'));
  });

  it('brings the focus back in when it fell out to the page (a click on the backdrop)', () => {
    openDialog($('#one'), { initialFocus: $('#c') });
    $('#c').blur();
    key('Tab', {}, document.body);
    expect(document.activeElement).toBe($('#a'));
  });

  it('Esc calls onEscape once per press, not on key repeat; nothing without onEscape', () => {
    const onEscape = vi.fn();
    const close = openDialog($('#one'), { onEscape });
    key('Escape');
    key('Escape', { repeat: true });
    expect(onEscape).toHaveBeenCalledTimes(1);
    close();
    key('Escape', {}, document.body);
    expect(onEscape).toHaveBeenCalledTimes(1);
    openDialog($('#two'));
    expect(key('Escape').defaultPrevented).toBe(false);
  });

  it('does not steal the focus or the keys of another modal', () => {
    const onEscape = vi.fn();
    openDialog($('#one'), { onEscape });
    $('#o').focus();
    expect(document.activeElement).toBe($('#o'));
    expect(key('Tab').defaultPrevented).toBe(false);
    key('Escape');
    expect(onEscape).not.toHaveBeenCalled();
  });
});

describe('close', () => {
  it('returns the focus to the opener, or to returnFocus', () => {
    $('#opener').focus();
    openDialog($('#one'))();
    expect(document.activeElement).toBe($('#opener'));
    openDialog($('#one'), { returnFocus: () => $('#nav') })();
    expect(document.activeElement).toBe($('#nav'));
  });

  it.each([
    ['removed', (el) => el.remove()],
    ['hidden', (el) => { el.hidden = true; }],
    ['disabled', (el) => { el.disabled = true; }]
  ])('falls back to the active nav item when the opener was %s', (_, change) => {
    const opener = $('#opener');
    opener.focus();
    const close = openDialog($('#one'));
    change(opener);
    close();
    expect(document.activeElement).toBe($('#nav'));
  });

  it('nested: only the top dialog handles keys, .app stays inert until the last one closes', () => {
    const outer = vi.fn(), inner = vi.fn();
    $('#opener').focus();
    const closeOne = openDialog($('#one'), { initialFocus: $('#a'), onEscape: outer });
    const closeTwo = openDialog($('#two'), { initialFocus: $('#x'), onEscape: inner });
    key('Escape');
    expect([outer.mock.calls.length, inner.mock.calls.length]).toEqual([0, 1]);
    closeTwo();
    closeTwo(); // a second call changes nothing
    expect(inert()).toBe(true);
    expect(document.activeElement).toBe($('#a'));
    closeOne();
    expect(inert()).toBe(false);
    expect(document.activeElement).toBe($('#opener'));
  });

  it('closing the lower dialog first leaves the focus in the top one', () => {
    const closeOne = openDialog($('#one'));
    const closeTwo = openDialog($('#two'), { initialFocus: $('#x') });
    closeOne();
    expect(document.activeElement).toBe($('#x'));
    expect(inert()).toBe(true);
    closeTwo();
    expect(inert()).toBe(false);
  });

  it('a dialog removed without close() lets go on the next key', () => {
    const onEscape = vi.fn();
    openDialog($('#one'), { onEscape });
    $('#one').remove();
    key('Escape', {}, document.body);
    expect(onEscape).not.toHaveBeenCalled();
    expect(inert()).toBe(false);
  });
});
