import { searchGiobbyDocsLocal } from './connectors/cruscotto.js';
import { computeMarginalitaAndCashflow } from './genesy-hub-engine.js';
import { analyzePagamentiIntEstFromMarginalita } from './storico-ai.js';
import { readPillarStore, writePillarStore } from './genesy-hub-store.js';

const GENERIC_CLIENT_WORDS = new Set([
  'srl', 'srls', 'spa', 'sas', 'snc', 'ss', 'soc', 'cooperativa', 'coop',
  'impresa', 'edile', 'edilizia', 'costruzioni', 'studio', 'architettura',
  'arch', 'geom', 'ing', 'dott', 'sig', 'sigra', 'italia', 'romagna',
  'parquet', 'legno', 'wood', 'casa', 'home', 'group', 'gruppo', 'nord',
  'centro', 'sud', 'nuova', 'nuovo', 'service', 'servizi', 'comm', 'commerciale',
  'cliente', 'clienti', 'privato', 'prova', 'test', 'fogli', 'blu',
  'pavimenti', 'pavimento', 'rivestimenti', 'arredo', 'design', 'infissi',
  'falegnameria', 'immobiliare', 'hotel', 'ristorante', 'tecnica', 'impianti',
  'batt', 'battiscopa', 'parq', 'rovere', 'teak', 'garapa', 'colla', 'vernice',
  'olio', 'base', 'spada', 'lacc', 'laccato', 'imp', 'impiallacciato', 'bancale',
  'rivestimento', 'scale', 'scala', 'special', 'basamento', 'regolare', 'nat',
  'naturale', 'bianco', 'nero', 'grigio', 'listelli', 'soglia'
]);

function normWords(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function extractClientMatchTokens(clientName) {
  return normWords(clientName).filter(w => w.length >= 4 && !GENERIC_CLIENT_WORDS.has(w) && !/^\d+$/.test(w));
}

function isStrongClientMatch(codeOrDescLower, hayWords, candTokens) {
  if (!candTokens || candTokens.length === 0) return false;
  const matched = candTokens.filter(t => hayWords.has(t) || (t.length >= 5 && codeOrDescLower.includes(t)));
  return candTokens.length >= 2
    ? matched.length >= 2
    : (matched.length === 1 && matched[0].length >= 6);
}

export function annotatePossibleOutItems(items = [], config = {}, { autoArchivePaidSaldo = true } = {}) {
  if (!Array.isArray(items) || items.length === 0) return { items, count: 0, autoArchived: 0 };

  const m = computeMarginalitaAndCashflow({ limit: 2000, includeStoricoAi: true, includeDetailDocs: true }, { role: 'ADMIN' }, config);
  const scan = analyzePagamentiIntEstFromMarginalita(m, { fromYear: 2024, toYear: 2026 }, config);
  const ftvDocs = (searchGiobbyDocsLocal({ docType: 'FTV', limit: 2500 }, { role: 'ADMIN' }, config).documents || []);

  const candidates = [];
  const seenClients = new Set();

  // 1. Candidati da Storico AI / Fatturazione (Saldi pagati o emessi)
  for (const r of (scan.rows || [])) {
    const st = String(r.stato_chiusura || '');
    if (!['SALDO_PAGATO', 'FTV_DIRETTA_PAGATA', 'SALDO_DA_INCASSARE', 'GIA_IN_STORICO_AI'].includes(st)) continue;
    const cliente = String(r.cliente || '').trim();
    const tokens = extractClientMatchTokens(cliente);
    if (tokens.length === 0) continue;
    seenClients.add(cliente.toLowerCase());
    const paidSaldo = st !== 'SALDO_DA_INCASSARE';
    candidates.push({
      cliente,
      commessa: r.commessa || '',
      tokens,
      paidSaldo,
      stato: paidSaldo ? 'Saldo Pagato' : 'Saldo da incassare',
      saldoInfo: r.saldo || '',
      priority: paidSaldo ? 3 : 2
    });
  }

  // 2. Candidati da FTV dirette con dicitura "saldo" nel testo
  for (const d of ftvDocs) {
    const txt = [d.intsal_desc, d.reference, ...(Array.isArray(d.rows) ? d.rows.map(r => r.description) : [])]
      .filter(Boolean).join(' ').toLowerCase();
    if (!/\bsaldo\b|saldo finale|a saldo|ultima rata|chiusura lavori/i.test(txt)) continue;
    const cliente = String(d.contact_name || '').trim();
    if (!cliente || seenClients.has(cliente.toLowerCase())) continue;
    const tokens = extractClientMatchTokens(cliente);
    if (tokens.length === 0) continue;
    seenClients.add(cliente.toLowerCase());
    const paidSaldo = String(d.doc_status || '').toUpperCase() === 'PAID_STATUS';
    candidates.push({
      cliente,
      commessa: '',
      tokens,
      paidSaldo,
      stato: paidSaldo ? 'Saldo Pagato' : 'Saldo da incassare',
      saldoInfo: `FTV ${d.doc_number || '?'} (${d.doc_date || '-'}) €${Number(d.total_amount || 0).toFixed(2)} [${paidSaldo ? 'Pagata' : 'Da incassare'}]`,
      priority: paidSaldo ? 3 : 2
    });
  }

  candidates.sort((a, b) => b.priority - a.priority || b.tokens.length - a.tokens.length);

  const store = readPillarStore(config);
  const rettifiche = store.inventario_rettifiche || {};
  const noAuto = store.inventario_no_auto_archive || {};
  let storeDirty = false;
  let possibleOutCount = 0;
  let autoArchivedCount = 0;

  const enriched = items.map(it => {
    const hay = `${it.codice || ''} ${it.descrizione || ''}`.toLowerCase();
    const hayWords = new Set(normWords(hay));

    let bestMatch = null;
    for (const cand of candidates) {
      if (isStrongClientMatch(hay, hayWords, cand.tokens)) {
        bestMatch = {
          cliente: cand.cliente,
          commessa: cand.commessa,
          stato: cand.stato,
          paid_saldo: cand.paidSaldo,
          saldo_info: cand.saldoInfo,
          priority: cand.priority
        };
        break;
      }
    }

    if (bestMatch) possibleOutCount += 1;

    // Auto-sposta in Storico Inventario quando la fattura di saldo risulta PAGATA
    if (autoArchivePaidSaldo && bestMatch?.paid_saldo && !it.escluso && !it.rettificato) {
      const key = it.rettifica_key || `${it.magazzino_cod}::${it.codice}`;
      if (!rettifiche[key] && !noAuto[key]) {
        rettifiche[key] = {
          key,
          magazzino_cod: it.magazzino_cod,
          codice: it.codice,
          giacenza: it.giacenza,
          prezzo_unitario: it.prezzo_unitario,
          exclude: true,
          note: `Auto-Storico (Saldo pagato): ${bestMatch.cliente}${bestMatch.commessa ? ' · ' + bestMatch.commessa : ''}${bestMatch.saldo_info ? ' · ' + bestMatch.saldo_info : ''}`,
          updated_at: new Date().toISOString(),
          updated_by: 'Auto-Sync Saldo'
        };
        storeDirty = true;
        autoArchivedCount += 1;
        return {
          ...it,
          rettifica_key: key,
          valore_totale: 0,
          fonte_prezzo: 'Escluso (Saldo Pagato)',
          senza_prezzo: false,
          rettificato: true,
          escluso: true,
          rettifica_note: rettifiche[key].note,
          possibile_uscito: bestMatch
        };
      }
    }

    return {
      ...it,
      possibile_uscito: bestMatch
    };
  });

  if (storeDirty) {
    store.inventario_rettifiche = rettifiche;
    writePillarStore(store);
  }

  return { items: enriched, count: possibleOutCount, autoArchived: autoArchivedCount };
}
