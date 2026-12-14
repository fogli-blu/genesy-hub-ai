import { loadCruscottoStore } from './connectors/cruscotto.js';
import { analyzeGiacenzeCommesseMagazzino, getGiobbyBilancioInventario } from './connectors/giobby-live.js';
import { getBilancioCompetenza } from './bilancio-competenza.js';
import { readPillarStore, writePillarStore } from './genesy-hub-store.js';
import { getStoricoAiKeys, archiveToStoricoAi } from './storico-ai.js';

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normCode(v) {
  return String(v || '').trim().toUpperCase();
}

function buildSaldoCommessaCodes(store) {
  const out = new Set();
  const rx = /\b(INTSAL|ESTSAL)\b/i;
  for (const cm of (store?.commesse || [])) {
    const qc = normCode(cm?.quote_code);
    if (!qc) continue;
    const hasSaldo = (cm.docs || []).some(d =>
      (d.doc_type === 'FTV' || d.doc_type === 'NCV') && rx.test(String(d.reference || ''))
    );
    if (hasSaldo) out.add(qc);
  }
  return out;
}

export async function getCommercialistaRimanenze(
  { cutoffDate = '', minYear = '2025', section = 'all', onlyUnvalued = false, onlyValued = false, query = '', refresh = false } = {},
  user = {},
  config = {}
) {
  const effCutoff = String(cutoffDate || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const effMinYear = /^\d{4}$/.test(String(minYear || '').trim()) ? String(minYear).trim() : '2025';
  const minDate = `${effMinYear}-01-01`;
  const store = loadCruscottoStore(config);
  const storicoKeys = getStoricoAiKeys(config);
  const saldoCodes = buildSaldoCommessaCodes(store);
  const pillar = readPillarStore(config);
  const commOverrides = pillar.commercialista_rimanenze_overrides || {};
  const commStorico = pillar.commercialista_rimanenze_storico || {};

  // 1. Commesse con EM senza DDT di uscita
  const giacRes = await analyzeGiacenzeCommesseMagazzino(
    { sede: 'romagna', soloInGiacenza: true, storicoKeys, saldoCodes, limit: 2000, cruscottoStore: store },
    user,
    config
  );
  if (!giacRes?.ok) {
    return { ok: false, error: giacRes?.error || 'Impossibile caricare le commesse in giacenza.' };
  }

  // 2. Dati economici da Bilancio & Competenza (usa cache)
  const bilRes = getBilancioCompetenza({ cutoffDate: effCutoff }, user, config);
  const bilByCode = new Map();
  for (const r of (bilRes?.rows || [])) {
    const k = normCode(r.codice);
    if (k && !bilByCode.has(k)) bilByCode.set(k, r);
  }

  // Indice documenti Giobby (OF / EM) per fallback importi
  const docByNumType = new Map();
  for (const d of (store?.giobbyDocs || [])) {
    const dt = String(d?.doc_type || '').toUpperCase();
    const num = String(d?.doc_number || '').trim();
    if ((dt === 'OF' || dt === 'EM') && num) {
      docByNumType.set(`${dt}:${num}`, d);
    }
  }
  const cmByCode = new Map();
  for (const cm of (store?.commesse || [])) {
    const qc = normCode(cm?.quote_code);
    if (qc && !cmByCode.has(qc)) cmByCode.set(qc, cm);
  }

  const commesseRows = [];
  for (const it of (giacRes.items || [])) {
    const docDates = [
      it.ultima_em,
      ...(it.em_links || []).map(l => l.date),
      ...(it.of_links || []).map(l => l.date)
    ].map(d => String(d || '').slice(0, 10)).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d));
    if (docDates.length > 0 && docDates.every(d => d < minDate)) continue;

    const code = normCode(it.commessa);
    const key = code && code !== '-' ? code : `CLIENT:${normCode(it.cliente)}`;
    if (commStorico[key]) continue;
    const ov = commOverrides[key] || null;
    const bil = code !== '-' ? bilByCode.get(code) : null;
    const cm = code !== '-' ? cmByCode.get(code) : null;

    let valore = 0;
    let fonteValore = 'Da valorizzare';

    if (ov && ov.valore_eur != null && ov.valore_eur !== '') {
      valore = round2(ov.valore_eur);
      fonteValore = 'Rettifica Manuale';
    } else if (bil) {
      const ftaSum = round2((bil.fatture_acquisto || []).reduce((s, f) => s + (Number(f.totale) || 0), 0));
      const ofSum = round2((bil.ordini_fornitore || []).reduce((s, o) => s + (Number(o.totale) || 0), 0));
      if ((Number(bil.costi_materiali) || 0) > 0) {
        valore = round2(bil.costi_materiali);
        fonteValore = ftaSum > 0 ? 'Fatture Acquisto / Bilancio' : 'Costi Materiali (OF/Listino)';
      } else if (ftaSum > 0) {
        valore = ftaSum;
        fonteValore = 'Fatture Acquisto (FTA)';
      } else if (ofSum > 0) {
        valore = ofSum;
        fonteValore = 'Ordini Fornitore (OF)';
      } else if ((Number(bil.valore_bilancio) || 0) > 0) {
        valore = round2(bil.valore_bilancio);
        fonteValore = bil.voce_label || 'Bilancio';
      }
    }

    if (valore <= 0 && !ov) {
      // Fallback su importi OF o EM da giobbyDocs
      let ofFallback = 0;
      for (const l of (it.of_links || [])) {
        const d = docByNumType.get(`OF:${String(l.number || '').trim()}`);
        if (d) ofFallback += Number(d.taxable_amount ?? d.total_amount ?? d.total) || 0;
      }
      if (ofFallback > 0) {
        valore = round2(ofFallback);
        fonteValore = 'Ordine Fornitore (Giobby)';
      } else {
        let emFallback = 0;
        for (const l of (it.em_links || [])) {
          const d = docByNumType.get(`EM:${String(l.number || '').trim()}`);
          if (d) emFallback += Number(d.taxable_amount ?? d.total_amount ?? d.total) || 0;
        }
        if (emFallback > 0) {
          valore = round2(emFallback);
          fonteValore = 'Entrata Merci (Giobby)';
        }
      }
    }

    const senzaValore = !(valore > 0);
    const ftaLinks = (bil?.fatture_acquisto || []).map(f => ({
      numero: f.numero || '?',
      data: f.data || '',
      fornitore: f.fornitore || '-',
      totale: round2(f.totale),
      giobby_url: f.giobby_url || ''
    }));

    commesseRows.push({
      row_type: 'COMMESSA_GIACENZA',
      section_label: 'Commessa in Giacenza (EM senza DDT)',
      item_key: key,
      codice: it.commessa || '-',
      descrizione: it.cliente || '-',
      fornitore: it.fornitori_em || '-',
      agente: it.agente || '-',
      um: 'COMMESSA',
      quantita: 1,
      prezzo_unitario: valore,
      valore_totale: valore,
      fonte_valore: fonteValore,
      senza_valore: senzaValore,
      rettificato: Boolean(ov),
      nota: ov?.nota || '',
      dettaglio_doc: [
        ftaLinks.length > 0 ? `FTA: ${ftaLinks.map(f => f.numero).join(', ')}` : '',
        it.em_count > 0 ? `EM: ${(it.em_links || []).map(l => l.number).join(', ')} (${it.ultima_em})` : '',
        it.of_count > 0 ? `OF: ${(it.of_links || []).map(l => l.number).join(', ')}` : ''
      ].filter(Boolean).join(' · '),
      fta_links: ftaLinks,
      em_links: it.em_links || [],
      of_links: it.of_links || []
    });
  }

  // 3. Giacenza 26 (G26)
  const g26Res = await getGiobbyBilancioInventario(
    { storage: 'G26', sede: 'romagna', includeExcluded: false, refresh, limit: 2000 },
    user,
    config
  );
  if (!g26Res?.ok) {
    return { ok: false, error: g26Res?.error || 'Impossibile caricare Giacenza 26.' };
  }

  const g26Rows = (g26Res.items || []).map(it => ({
    row_type: 'GIACENZA_26',
    section_label: 'Giacenza 26 (G26)',
    item_key: it.rettifica_key || `G26::${it.codice}`,
    rettifica_key: it.rettifica_key,
    magazzino_cod: it.magazzino_cod || 'G26',
    codice: it.codice || '-',
    descrizione: it.descrizione || '-',
    categoria: it.categoria || '',
    fornitore: it.fornitore || '-',
    agente: '-',
    um: it.um || 'NR',
    quantita: round2(it.giacenza),
    prezzo_unitario: round2(it.prezzo_unitario),
    valore_totale: round2(it.valore_totale),
    ricavo_previsto: 0,
    fonte_valore: it.fonte_prezzo || (it.senza_prezzo ? 'Da valorizzare' : 'Listino'),
    senza_valore: Boolean(it.senza_prezzo) || !(Number(it.valore_totale) > 0),
    rettificato: Boolean(it.rettificato),
    nota: it.rettifica_note || '',
    dettaglio_doc: it.categoria ? `Cat: ${it.categoria}` : 'Magazzino G26'
  }));

  const allRows = [...commesseRows, ...g26Rows];

  // Totali globali (prima dei filtri)
  const commesseValore = round2(commesseRows.reduce((s, r) => s + r.valore_totale, 0));
  const commesseDaVal = commesseRows.filter(r => r.senza_valore).length;
  const g26Valore = round2(g26Rows.reduce((s, r) => s + r.valore_totale, 0));
  const g26DaVal = g26Rows.filter(r => r.senza_valore).length;

  const summary = {
    cutoff_date: effCutoff,
    totale_complessivo_eur: round2(commesseValore + g26Valore),
    commesse_count: commesseRows.length,
    commesse_valore_eur: commesseValore,
    commesse_da_valorizzare: commesseDaVal,
    g26_count: g26Rows.length,
    g26_valore_eur: g26Valore,
    g26_da_valorizzare: g26DaVal,
    totale_voci: allRows.length,
    totale_da_valorizzare: commesseDaVal + g26DaVal
  };

  // Filtri vista
  let filtered = allRows;
  if (section === 'commesse') filtered = filtered.filter(r => r.row_type === 'COMMESSA_GIACENZA');
  else if (section === 'g26') filtered = filtered.filter(r => r.row_type === 'GIACENZA_26');

  if (onlyUnvalued) filtered = filtered.filter(r => r.senza_valore);
  else if (onlyValued) filtered = filtered.filter(r => !r.senza_valore);

  const q = String(query || '').toLowerCase().trim();
  if (q) {
    const terms = q.split(/\s+/).filter(Boolean);
    filtered = filtered.filter(r => {
      const hay = [r.codice, r.descrizione, r.fornitore, r.agente, r.dettaglio_doc, r.fonte_valore, r.nota]
        .filter(Boolean).join(' ').toLowerCase();
      return terms.every(t => hay.includes(t));
    });
  }

  return {
    ok: true,
    summary,
    total_filtered: filtered.length,
    rows: filtered
  };
}

export function saveCommercialistaCommessaValue(commessaKey, valoreEur, nota = '', user = {}, config = {}) {
  const key = normCode(commessaKey);
  if (!key) return { ok: false, error: 'commessa_key obbligatoria' };
  const val = Number(valoreEur);
  if (!Number.isFinite(val) || val < 0) {
    return { ok: false, error: 'Valore € non valido' };
  }
  const store = readPillarStore(config);
  if (!store.commercialista_rimanenze_overrides || typeof store.commercialista_rimanenze_overrides !== 'object') {
    store.commercialista_rimanenze_overrides = {};
  }
  store.commercialista_rimanenze_overrides[key] = {
    valore_eur: round2(val),
    nota: String(nota || '').trim(),
    updatedBy: user?.user || 'system',
    updatedAt: new Date().toISOString()
  };
  writePillarStore(store, config);
  return { ok: true, item: store.commercialista_rimanenze_overrides[key] };
}

export function moveCommercialistaCommessaToStorico({ item_key, codice, cliente, nota = '' } = {}, user = {}, config = {}) {
  const key = normCode(item_key || codice);
  if (!key) return { ok: false, error: 'item_key obbligatoria' };

  const store = readPillarStore(config);
  if (!store.commercialista_rimanenze_storico || typeof store.commercialista_rimanenze_storico !== 'object') {
    store.commercialista_rimanenze_storico = {};
  }
  store.commercialista_rimanenze_storico[key] = {
    codice: String(codice || '').trim(),
    cliente: String(cliente || '').trim(),
    nota: String(nota || '').trim(),
    movedBy: user?.user || 'system',
    movedAt: new Date().toISOString()
  };
  writePillarStore(store, config);

  const cleanCode = String(codice || '').trim();
  if (cleanCode && cleanCode !== '-') {
    archiveToStoricoAi(
      [{
        commessa_key: cleanCode,
        quote_code: cleanCode,
        cliente: String(cliente || '').trim(),
        closure_source: 'Rimanenze Commercialista',
        doc_status: 'MANUAL_STORICO'
      }],
      user,
      config
    );
  }

  return { ok: true, item_key: key, archived: store.commercialista_rimanenze_storico[key] };
}
