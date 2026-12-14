import { loadCruscottoStore } from './connectors/cruscotto.js';
import {
  getGiobbyBilancioInventario,
  fetchGiobbyListCached,
  buildGiobbyDocUrl,
  formatGiobbyDate,
  parseRefClientAndCode
} from './connectors/giobby-live.js';
import { getBilancioCompetenza } from './bilancio-competenza.js';
import { readPillarStore, writePillarStore } from './genesy-hub-store.js';
import { getStoricoAiKeys, isInStoricoAi, archiveToStoricoAi } from './storico-ai.js';

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normCode(v) {
  return String(v || '').trim().toUpperCase();
}

const SALDO_OR_RIPRISTINO_RX = /\b(intsal|estsal|ripristino)\b/i;

let _lastLiveSyncAt = 0;
let _lastLiveDelta = { saldoByCode: new Map(), ofItems: [], ftaByCode: new Map(), syncedAt: '' };

async function fetchLiveGiobbyDelta(minDate, forceRefresh, config) {
  const now = Date.now();
  if (!forceRefresh && _lastLiveSyncAt > 0 && (now - _lastLiveSyncAt) < 60000) {
    return { delta: _lastLiveDelta, didLiveFetch: false };
  }
  const maxDocs = forceRefresh ? 200 : 100;
  const opts = { skipDiskPersist: true, skipMemCache: Boolean(forceRefresh), minDocDate: minDate };
  const [ftvRes, ncvRes, ofRes, ftaRes] = await Promise.all([
    fetchGiobbyListCached('FTV', 'romagna', config, maxDocs, opts).catch(() => ({ items: [] })),
    fetchGiobbyListCached('NCV', 'romagna', config, 100, opts).catch(() => ({ items: [] })),
    fetchGiobbyListCached('OF', 'romagna', config, maxDocs, opts).catch(() => ({ items: [] })),
    fetchGiobbyListCached('FTA', 'romagna', config, maxDocs, opts).catch(() => ({ items: [] }))
  ]);

  const saldoByCode = new Map();
  for (const d of [...(ftvRes.items || []), ...(ncvRes.items || [])]) {
    const txt = `${d.reference || ''} ${d.note || ''} ${d.internalNote || ''}`;
    const m = txt.match(SALDO_OR_RIPRISTINO_RX);
    if (!m) continue;
    const parsed = parseRefClientAndCode(txt);
    const code = normCode(parsed.code);
    if (!code || code === '-') continue;
    if (!saldoByCode.has(code)) {
      saldoByCode.set(code, {
        saldo_code: m[1].toUpperCase(),
        ftv_number: String(d.docNumber || d.number || ''),
        ftv_date: formatGiobbyDate(d.docDate || d.date),
        ftv_amount: round2(Number(d.totalAmount ?? d.taxableAmount ?? d.total) || 0),
        cliente: parsed.client || String(d.companyName || '').trim(),
        giobby_url: buildGiobbyDocUrl('FTV', d.id || d.documentId, d.idDocumentType || null)
      });
    }
  }

  const ftaByCode = new Map();
  for (const f of (ftaRes.items || [])) {
    const txt = `${f.reference || ''} ${f.note || ''} ${f.internalNote || ''}`;
    const parsed = parseRefClientAndCode(txt);
    const code = normCode(parsed.code);
    if (!code || code === '-') continue;
    if (!ftaByCode.has(code)) ftaByCode.set(code, []);
    ftaByCode.get(code).push({
      numero: String(f.docNumber || f.number || f.id || '?'),
      data: formatGiobbyDate(f.docDate || f.date),
      fornitore: String(f.contactName || f.supplierName || f.companyName || '-').trim(),
      totale: round2(Number(f.taxableAmount ?? f.totalAmount ?? f.total) || 0),
      giobby_url: buildGiobbyDocUrl('FTA', f.id || f.documentId, f.idDocumentType || null)
    });
  }

  const ofItems = (ofRes.items || []).map(o => {
    const txt = `${o.reference || ''} ${o.note || ''} ${o.internalNote || ''}`;
    const parsed = parseRefClientAndCode(txt);
    const code = normCode(parsed.code);
    return {
      code,
      cliente: parsed.client || '',
      numero: String(o.docNumber || o.number || o.id || '?').trim(),
      data: formatGiobbyDate(o.docDate || o.date),
      fornitore: String(o.contactName || o.supplierName || o.companyName || '-').trim(),
      totale: round2(Number(o.taxableAmount ?? o.totalAmount ?? o.total) || 0),
      giobby_url: buildGiobbyDocUrl('OF', o.id || o.documentId, o.idDocumentType || null)
    };
  }).filter(x => x.code && x.code !== '-' && (!x.data || x.data >= minDate));

  _lastLiveDelta = { saldoByCode, ofItems, ftaByCode, syncedAt: new Date().toISOString() };
  _lastLiveSyncAt = now;
  return { delta: _lastLiveDelta, didLiveFetch: true };
}

export async function getCommercialistaRimanenze(
  { cutoffDate = '', minYear = '2025', section = 'all', onlyUnvalued = false, onlyValued = false, query = '', refresh = false } = {},
  user = {},
  config = {}
) {
  const effCutoff = String(cutoffDate || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const effMinYear = /^\d{4}$/.test(String(minYear || '').trim()) ? String(minYear).trim() : '2025';
  const minDate = `${effMinYear}-01-01`;

  let liveInfo = { delta: _lastLiveDelta, didLiveFetch: false };
  try {
    liveInfo = await fetchLiveGiobbyDelta(minDate, refresh, config);
  } catch {}
  const liveDelta = liveInfo.delta || _lastLiveDelta;

  const store = loadCruscottoStore(config);
  const storicoKeys = getStoricoAiKeys(config);
  const pillar = readPillarStore(config);
  const commOverrides = pillar.commercialista_rimanenze_overrides || {};
  const commStorico = pillar.commercialista_rimanenze_storico || {};

  // Indice commesse Cruscotto per controllo data e fatture di saldo (intsal/estsal/ripristino)
  const cmByCode = new Map();
  const saldoCodesExtra = new Set();
  for (const cm of (store?.commesse || [])) {
    const qc = normCode(cm?.quote_code);
    if (!qc) continue;
    if (!cmByCode.has(qc)) cmByCode.set(qc, cm);
    const hasSaldoDoc = (cm.docs || []).some(d =>
      (d.doc_type === 'FTV' || d.doc_type === 'NCV') &&
      SALDO_OR_RIPRISTINO_RX.test(`${d.reference || ''} ${d.note || ''}`)
    );
    if (hasSaldoDoc) saldoCodesExtra.add(qc);
  }

  // Auto-spostamento in Storico AI per commesse con fattura di saldo rilevata live su Giobby
  const autoArchivedCodes = [];
  const toAutoArchive = [];
  for (const [code, sInfo] of liveDelta.saldoByCode.entries()) {
    saldoCodesExtra.add(code);
    if (!isInStoricoAi(storicoKeys, code) && !commStorico[code]) {
      autoArchivedCodes.push(code);
      toAutoArchive.push({
        commessa_key: code,
        quote_code: code,
        cliente: sInfo.cliente || (cmByCode.get(code)?.client_name || ''),
        saldo_code: sInfo.saldo_code,
        ftv_number: sInfo.ftv_number,
        ftv_date: sInfo.ftv_date,
        ftv_amount: sInfo.ftv_amount,
        giobby_url: sInfo.giobby_url,
        closure_source: 'Auto-Saldo Giobby Live (Rimanenze Commercialista)',
        doc_status: 'PAID_STATUS'
      });
    }
  }
  if (toAutoArchive.length > 0) {
    try {
      archiveToStoricoAi(toAutoArchive, user, config);
      for (const code of autoArchivedCodes) storicoKeys.add(code.toLowerCase());
    } catch {}
  }

  // 1. Commesse dal 2025 senza fattura di saldo (intsal/estsal/ripristino) da Bilancio & Competenza (cached)
  const bilRes = getBilancioCompetenza({ cutoffDate: effCutoff }, user, config);
  if (!bilRes?.ok) {
    return { ok: false, error: bilRes?.error || 'Impossibile calcolare le commesse.' };
  }

  const seenOfRowKeys = new Set();
  const commesseRows = [];
  for (const r of (bilRes.rows || [])) {
    if (r.is_unlinked_giobby) continue;
    if (r.voce_bilancio === 'ESCLUDI' || r.voce_bilancio === 'COMPETENZA_OK') continue;

    const code = normCode(r.codice);
    const commKey = code && code !== '-' ? code : normCode(r.commessa_key);
    if (!commKey) continue;

    // Esclude commesse già in Storico AI o già spostate manualmente
    if (r.in_storico_ai || isInStoricoAi(storicoKeys, r.codice, r.cantiere_id)) continue;
    if (commStorico[commKey] || commStorico[normCode(r.commessa_key)]) continue;

    // Esclude commesse con fattura di saldo (intsal/estsal/ripristino)
    if (r.has_saldo) continue;
    if (SALDO_OR_RIPRISTINO_RX.test(String(r.ftv_dettaglio || ''))) continue;
    if (code && saldoCodesExtra.has(code)) continue;

    const cm = code ? cmByCode.get(code) : null;
    const allOfs = Array.isArray(r.ordini_fornitore) ? r.ordini_fornitore : [];
    const liveFtas = code ? (liveDelta.ftaByCode.get(code) || []) : [];
    const cachedFtas = Array.isArray(r.fatture_acquisto) ? r.fatture_acquisto : [];
    const ftaMap = new Map();
    for (const f of [...cachedFtas, ...liveFtas]) {
      const fk = String(f.numero || '').trim().toLowerCase();
      if (fk && !ftaMap.has(fk)) ftaMap.set(fk, f);
    }
    const allFtas = [...ftaMap.values()];

    // Filtro anno >= 2025: controlla date OF, FTA o data commessa
    const validOfs = allOfs.filter(o => !o.data || String(o.data).slice(0, 10) >= minDate);
    const hasRecentFta = allFtas.some(f => f.data && String(f.data).slice(0, 10) >= minDate);
    const cmDate = String(cm?.quote_date || '').slice(0, 10);
    const isFromMinYear = validOfs.length > 0 || hasRecentFta || (cmDate && cmDate >= minDate);
    if (!isFromMinYear) continue;

    // Richiede almeno un OF (o almeno una FTA se non ci sono OF)
    if (validOfs.length === 0 && allFtas.length === 0) continue;

    const ftaLinks = allFtas.map(f => ({
      numero: f.numero || '?',
      data: f.data || '',
      fornitore: f.fornitore || '-',
      totale: round2(f.totale),
      giobby_url: f.giobby_url || ''
    }));
    const ftaTotalSum = round2(ftaLinks.reduce((s, f) => s + f.totale, 0));

    if (validOfs.length > 0) {
      // Una riga per ogni OF della commessa
      for (const ofDoc of validOfs) {
        const ofNum = String(ofDoc.numero || '?').trim();
        const rowKey = `${commKey}::OF::${ofNum}`;
        if (commStorico[normCode(rowKey)]) continue;
        seenOfRowKeys.add(normCode(rowKey));
        const ov = commOverrides[normCode(rowKey)] || commOverrides[commKey] || null;

        let valore = 0;
        let fonteValore = 'Da valorizzare';
        if (ov && ov.valore_eur != null && ov.valore_eur !== '') {
          valore = round2(ov.valore_eur);
          fonteValore = 'Rettifica Manuale';
        } else if ((Number(ofDoc.totale) || 0) > 0) {
          valore = round2(ofDoc.totale);
          fonteValore = `OF ${ofNum}`;
        } else if (ftaTotalSum > 0) {
          valore = validOfs.length === 1 ? ftaTotalSum : round2(ftaTotalSum / validOfs.length);
          fonteValore = 'Fattura Acquisto (FTA)';
        }

        commesseRows.push({
          row_type: 'COMMESSA_OF',
          section_label: 'Commessa senza Saldo (OF)',
          item_key: rowKey,
          commessa_key: commKey,
          codice: r.codice || commKey,
          descrizione: r.cliente || '-',
          fornitore: ofDoc.fornitore || r.fornitore || '-',
          agente: r.agente || '-',
          um: 'OF',
          quantita: 1,
          prezzo_unitario: valore,
          valore_totale: valore,
          fonte_valore: fonteValore,
          senza_valore: !(valore > 0),
          rettificato: Boolean(ov),
          nota: ov?.nota || '',
          of_link: {
            numero: ofNum,
            data: ofDoc.data || '',
            fornitore: ofDoc.fornitore || '',
            totale: round2(ofDoc.totale),
            giobby_url: ofDoc.giobby_url || ''
          },
          fta_links: ftaLinks,
          dettaglio_doc: `OF ${ofNum}${ofDoc.data ? ` (${ofDoc.data})` : ''}`
        });
      }
    } else {
      // Nessun OF ma ha FTA collegate
      const rowKey = `${commKey}::FTA`;
      if (commStorico[normCode(rowKey)]) continue;
      const ov = commOverrides[normCode(rowKey)] || commOverrides[commKey] || null;
      const valore = (ov && ov.valore_eur != null && ov.valore_eur !== '')
        ? round2(ov.valore_eur)
        : ftaTotalSum;
      const fonteValore = ov ? 'Rettifica Manuale' : (valore > 0 ? 'Fattura Acquisto (FTA)' : 'Da valorizzare');

      commesseRows.push({
        row_type: 'COMMESSA_OF',
        section_label: 'Commessa senza Saldo (FTA)',
        item_key: rowKey,
        commessa_key: commKey,
        codice: r.codice || commKey,
        descrizione: r.cliente || '-',
        fornitore: r.fornitore || '-',
        agente: r.agente || '-',
        um: 'COMMESSA',
        quantita: 1,
        prezzo_unitario: valore,
        valore_totale: valore,
        fonte_valore: fonteValore,
        senza_valore: !(valore > 0),
        rettificato: Boolean(ov),
        nota: ov?.nota || '',
        of_link: null,
        fta_links: ftaLinks,
        dettaglio_doc: `FTA: ${ftaLinks.map(f => f.numero).join(', ')}`
      });
    }
  }

  // Aggiunta automatica eventuali nuovi OF live da Giobby non ancora nello snapshot
  for (const ofLive of liveDelta.ofItems) {
    const code = ofLive.code;
    if (!code || saldoCodesExtra.has(code)) continue;
    if (isInStoricoAi(storicoKeys, code) || commStorico[code]) continue;
    const rowKey = `${code}::OF::${ofLive.numero}`;
    if (seenOfRowKeys.has(normCode(rowKey)) || commStorico[normCode(rowKey)]) continue;
    seenOfRowKeys.add(normCode(rowKey));

    const ov = commOverrides[normCode(rowKey)] || commOverrides[code] || null;
    const cm = cmByCode.get(code);
    const ftaLinks = liveDelta.ftaByCode.get(code) || [];
    const ftaSum = round2(ftaLinks.reduce((s, f) => s + f.totale, 0));
    let valore = 0;
    let fonteValore = 'Da valorizzare';
    if (ov && ov.valore_eur != null && ov.valore_eur !== '') {
      valore = round2(ov.valore_eur);
      fonteValore = 'Rettifica Manuale';
    } else if (ofLive.totale > 0) {
      valore = ofLive.totale;
      fonteValore = `OF ${ofLive.numero} (Live)`;
    } else if (ftaSum > 0) {
      valore = ftaSum;
      fonteValore = 'Fattura Acquisto (FTA Live)';
    }

    commesseRows.push({
      row_type: 'COMMESSA_OF',
      section_label: 'Commessa senza Saldo (OF)',
      item_key: rowKey,
      commessa_key: code,
      codice: code,
      descrizione: cm?.client_name || ofLive.cliente || '-',
      fornitore: ofLive.fornitore || '-',
      agente: cm?.agent_name || '-',
      um: 'OF',
      quantita: 1,
      prezzo_unitario: valore,
      valore_totale: valore,
      fonte_valore: fonteValore,
      senza_valore: !(valore > 0),
      rettificato: Boolean(ov),
      nota: ov?.nota || '',
      of_link: {
        numero: ofLive.numero,
        data: ofLive.data,
        fornitore: ofLive.fornitore,
        totale: ofLive.totale,
        giobby_url: ofLive.giobby_url
      },
      fta_links: ftaLinks,
      dettaglio_doc: `OF ${ofLive.numero}${ofLive.data ? ` (${ofLive.data})` : ''}`
    });
  }

  // 2. Giacenza 26 (G26) in tempo reale da Giobby (con fallback su cache se Giobby chiude la connessione)
  const wantLiveG26 = Boolean(refresh || liveInfo.didLiveFetch);
  let g26Res;
  try {
    g26Res = await getGiobbyBilancioInventario(
      { storage: 'G26', sede: 'romagna', includeExcluded: false, refresh: wantLiveG26, limit: 2000 },
      user,
      config
    );
  } catch {
    g26Res = null;
  }
  if ((!g26Res || !g26Res.ok) && wantLiveG26) {
    try {
      g26Res = await getGiobbyBilancioInventario(
        { storage: 'G26', sede: 'romagna', includeExcluded: false, refresh: false, limit: 2000 },
        user,
        config
      );
    } catch {}
  }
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
    fonte_valore: it.fonte_prezzo || (it.senza_prezzo ? 'Da valorizzare' : 'Listino'),
    senza_valore: Boolean(it.senza_prezzo) || !(Number(it.valore_totale) > 0),
    rettificato: Boolean(it.rettificato),
    nota: it.rettifica_note || '',
    of_link: null,
    fta_links: [],
    dettaglio_doc: it.categoria ? `Cat: ${it.categoria}` : 'Magazzino G26'
  }));

  const allRows = [...commesseRows, ...g26Rows];

  const commesseValore = round2(commesseRows.reduce((s, r) => s + r.valore_totale, 0));
  const commesseDaVal = commesseRows.filter(r => r.senza_valore).length;
  const g26Valore = round2(g26Rows.reduce((s, r) => s + r.valore_totale, 0));
  const g26DaVal = g26Rows.filter(r => r.senza_valore).length;

  const summary = {
    cutoff_date: effCutoff,
    min_year: effMinYear,
    live_synced_at: liveDelta.syncedAt || new Date().toISOString(),
    auto_archived_count: autoArchivedCodes.length,
    auto_archived_codes: autoArchivedCodes,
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

  let filtered = allRows;
  if (section === 'commesse') filtered = filtered.filter(r => r.row_type === 'COMMESSA_OF');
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
  if (!key) return { ok: false, error: 'item_key obbligatoria' };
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

export function moveCommercialistaBatchToStorico(items = [], user = {}, config = {}) {
  const list = Array.isArray(items) ? items : [items];
  if (list.length === 0) return { ok: false, error: 'Nessuna voce selezionata' };

  const store = readPillarStore(config);
  if (!store.commercialista_rimanenze_storico || typeof store.commercialista_rimanenze_storico !== 'object') {
    store.commercialista_rimanenze_storico = {};
  }

  const now = new Date().toISOString();
  const movedKeys = [];
  const toArchive = [];

  for (const raw of list) {
    if (!raw) continue;
    const commKey = normCode(raw.commessa_key || raw.codice || raw.item_key);
    const itemKey = normCode(raw.item_key || commKey);
    if (!itemKey) continue;

    store.commercialista_rimanenze_storico[itemKey] = {
      codice: String(raw.codice || '').trim(),
      cliente: String(raw.cliente || '').trim(),
      nota: String(raw.nota || '').trim(),
      movedBy: user?.user || 'system',
      movedAt: now
    };
    if (commKey && commKey !== itemKey && raw.archive_commessa !== false) {
      store.commercialista_rimanenze_storico[commKey] = store.commercialista_rimanenze_storico[itemKey];
    }
    movedKeys.push(itemKey);

    const cleanCode = String(raw.codice || '').trim();
    if (cleanCode && cleanCode !== '-' && raw.archive_commessa !== false) {
      toArchive.push({
        commessa_key: cleanCode,
        quote_code: cleanCode,
        cliente: String(raw.cliente || '').trim(),
        closure_source: 'Rimanenze Commercialista',
        doc_status: 'MANUAL_STORICO'
      });
    }
  }

  writePillarStore(store, config);
  if (toArchive.length > 0) {
    archiveToStoricoAi(toArchive, user, config);
  }

  return { ok: true, moved_count: movedKeys.length, moved_keys: movedKeys };
}

export function moveCommercialistaCommessaToStorico(payload = {}, user = {}, config = {}) {
  return moveCommercialistaBatchToStorico([payload], user, config);
}
