/**
 * Utilità condivise per normalizzazione, arrotondamenti e classificazione documenti.
 */

export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function norm(s) {
  return String(s || '').toLowerCase().trim();
}

export function normCode(s) {
  return String(s || '').trim().toUpperCase();
}

export function normKey(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function classifyFtvPaid(doc) {
  const st = String(doc?.doc_status || '').toUpperCase().trim();
  return (
    st === 'PAID_STATUS' ||
    st === 'PAID' ||
    st === 'PAGATA' ||
    st === 'CLOSED_STATUS' ||
    st === 'SALDATA' ||
    Boolean(doc?.paid) ||
    Boolean(doc?.is_paid)
  );
}
