// An invoice without totalHours (e.g. synced from another device) must not stop
// the app from starting, hide the other invoices, or block its own re-download.
import { describe, it, expect, vi } from 'vitest';
import { useOnboardingApp, WAIT, $ } from '../helpers/onboardingApp.js';
import { buildPdfDoc } from '../../src/services/invoicePdf.js';

const h = useOnboardingApp();
const invoice = (number, extra) => ({
  number, clientId: 'c', clientName: 'Acme', month: '2026-09', currency: '$', rate: 100, totalAmount: 150, grandTotal: 150,
  generatedAt: `2026-10-0${number}T10:00:00.000Z`, from: { name: 'Me' }, to: { name: 'Acme' }, lineItems: [], ...extra
});
const hours = () => [...document.querySelectorAll('#invoicesBody td.hours')].map((td) => td.textContent);
const seen = (s) => s.doc('local/onboarding').set({ welcomeSeen: true, tourDone: true });

describe('invoice without total hours', () => {
  it.each([['missing', undefined], ['null', null], ['not a number', 'x']])('%s: the app starts, lists every invoice and re-downloads it', async (_, totalHours) => {
    const broken = invoice(1, totalHours === undefined ? {} : { totalHours });
    const app = await h.bootApp({ before: async (s) => {
      await seen(s);
      await s.doc('invoices/i1').set(broken);
      await s.doc('invoices/i2').set(invoice(2, { totalHours: 1.5 }));
    } });
    expect(hours()).toEqual(['1.50', '—']);
    $('[data-redownload="i1"]').click();
    await vi.waitFor(() => expect(app.state.downloads.save).toHaveBeenCalledTimes(1), WAIT);
  });

  it('arriving by sync: the sync ends well and duplicate marks still work', async () => {
    const a = await h.headless('A');
    const app = await h.bootApp({ platform: 'desktop', before: seen });
    await h.signInAndSync(app);
    await a.store.doc('invoices/i1').set(invoice(1));
    await a.store.doc('invoices/i2').set({ ...invoice(2, { totalHours: 1.5 }), number: 1 });
    await h.syncAll(app, a);
    await vi.waitFor(() => expect(document.querySelectorAll('#invoicesBody .dup-row')).toHaveLength(2), WAIT);
    expect(hours()).toEqual(['1.50', '—']);
    expect(app.rt.status()).toMatchObject({ state: 'idle', lastError: null });
  });

  it('PDF: unknown hours print as a dash, known ones as before', () => {
    const text = (doc) => buildPdfDoc(doc).output();
    const line = (hrs) => ({ type: 'time', date: '2026-09-01', description: 'Work', amount: 150, ...hrs });
    expect(text(invoice(1, { totalHours: 1.5, lineItems: [line({ hours: 1.5 })] }))).toContain('Total hours: 1.50');
    const unknown = text(invoice(1, { lineItems: [line({})] }));
    expect(unknown).toContain('Total hours: ');
    expect(unknown).not.toMatch(/Total hours: (\d|undefined|NaN)/);
  });
});
