// Duplicate invoice numbers (plan.md Phase 7): two devices can issue the same
// number while offline. Both invoices are kept; the UI (feature 7) shows a
// warning with an option to renumber. The engine never renumbers.

/**
 * Pure: groups invoices sharing a number. invoices: [{ id, number, ... }].
 * Returns [{ number, invoices: [...] }] for every number used by 2+ invoices,
 * sorted by number; invoices inside a group sorted by generatedAt, then id.
 * Invoices without a usable number are ignored. Numbers compare by value
 * (7 and "7" are the same number).
 */
export function groupDuplicateInvoiceNumbers(invoices) {
  const groups = new Map();
  (invoices || []).forEach((inv) => {
    if (!inv) return;
    const raw = inv.number;
    if (raw === null || raw === undefined || raw === '') return;
    const key = typeof raw === 'number' ? String(raw) : String(raw).trim();
    if (!key) return;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(inv);
  });
  const out = [];
  groups.forEach((list, key) => {
    if (list.length < 2) return;
    list.sort((a, b) => {
      const ga = String(a.generatedAt || '');
      const gb = String(b.generatedAt || '');
      if (ga !== gb) return ga < gb ? -1 : 1;
      return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
    });
    const n = Number(key);
    out.push({ number: Number.isFinite(n) && String(n) === key ? n : key, invoices: list });
  });
  out.sort((a, b) => {
    const na = Number(a.number);
    const nb = Number(b.number);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    return String(a.number) < String(b.number) ? -1 : String(a.number) > String(b.number) ? 1 : 0;
  });
  return out;
}

/** Reads store.collection('invoices') and returns groupDuplicateInvoiceNumbers of it (ids included). */
export async function findDuplicateInvoiceNumbers(store) {
  const snap = await store.collection('invoices').get();
  return groupDuplicateInvoiceNumbers(snap.docs.map((d) => Object.assign({ id: d.id }, d.data())));
}
