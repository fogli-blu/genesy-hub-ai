import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './env.js';
import { readJsonCached, readGiobbyLiveSliceCached } from './safe-json.js';
import { buildPurchasePriceIndex, estimateRowPurchaseCost } from './connectors/purchase-prices.js';
import { loadCruscottoStore } from './connectors/cruscotto.js';
import {
  getGiobbyBilancioInventario,
  fetchGiobbyListCached,
  buildGiobbyDocUrl,
  formatGiobbyDate,
  parseRefClientAndCode,
  syncGiobbyFtaRowRefs,
  hydrateGiobbyFtaRowDetails,
  parseFtaRowSegments
} from './connectors/giobby-live.js';
import { getBilancioCompetenza } from './bilancio-competenza.js';
import { readPillarStore, writePillarStore } from './genesy-hub-store.js';
import { getStoricoAiKeys, isInStoricoAi, archiveToStoricoAi, normalizeFtvPaymentState } from './storico-ai.js';

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normCode(v) {
  return String(v || '').trim().toUpperCase();
}

const SALDO_OR_RIPRISTINO_RX = /\b(intsal|estsal|ripristino)\b/i;

const CUM_CLIENT_STOP = new Set([
  'srl', 'srls', 'snc', 'sas', 'spa', 'scarl', 'coop', 'cooperativa', 'ditta', 'geom', 'arch', 'ing',
  'del', 'della', 'dello', 'dei', 'degli', 'delle', 'di', 'da', 'per', 'con', 'in', 'su',
  'costruzioni', 'immobiliare', 'edilizia', 'edile', 'servizi', 'centro', 'gruppo', 'studio', 'impresa', 'azienda', 'societa'
]);

function buildCumulativeFtaSegmentsList(config = {}) {
  const refsPath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
  const liveCachePath = path.join(APP_ROOT, 'data', 'giobby_live_cache.json');
  const refsMap = fs.existsSync(refsPath) ? (readJsonCached(refsPath) || {}) : {};
  const liveUrls = new Map();
  if (fs.existsSync(liveCachePath)) {
    const lc = readGiobbyLiveSliceCached(liveCachePath);
    for (const [k, v] of Object.entries(lc?.lists || {})) {
      if (!k.endsWith(':FTA') || !Array.isArray(v?.items)) continue;
      for (const f of v.items) {
        if (f?.id) liveUrls.set(String(f.id), buildGiobbyDocUrl('FTA', f.id, f.idDocumentType || null));
      }
    }
  }

  const out = [];
  for (const det of Object.values(refsMap)) {
    if (!det || !Array.isArray(det.rowDetails) || det.rowDetails.length === 0) continue;
    const segs = parseFtaRowSegments(det);
    if (segs.length <= 1) continue;
    const supLow = String(det.supplier || '').toLowerCase();
    const idStr = String(det.id || '');
    const giobbyUrl = liveUrls.get(idStr) || buildGiobbyDocUrl('FTA', det.id || idStr, det.idDocumentType || null);
    for (const seg of segs) {
      const rifRaw = String(seg.rif || '').trim();
      if (!rifRaw || /^(magazzino|magaz\.?|deposito)$/i.test(rifRaw)) continue;
      const segNet = round2((seg.products || []).reduce((acc, p) => {
        const t = p.total != null ? Number(p.total) : ((Number(p.qty) || 0) * (Number(p.price) || 0));
        return acc + (Number.isFinite(t) ? t : 0);
      }, 0));
      if (!(segNet > 0)) continue;
      const segTxt = `${rifRaw} ${seg.ddt_number || ''} ${(seg.products || []).map(p => p.description).join(' ')}`.toLowerCase();
      const segWords = new Set(rifRaw.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean));
      out.push({
        fta_id: idStr,
        numero: String(det.docNumber || idStr),
        data: String(det.docDate || '').slice(0, 10),
        fornitore: String(det.supplier || '-').trim(),
        sup_low: supLow,
        giobby_url: giobbyUrl,
        rif: rifRaw,
        rif_low: rifRaw.toLowerCase(),
        seg_words: segWords,
        seg_txt: segTxt,
        quota_net: segNet
      });
    }
  }
  return out;
}

function matchCumulativeSegmentsForCommessa({ codice, cliente, fornitore, ofDate }, cumSegs) {
  if (!cumSegs || cumSegs.length === 0) return [];
  const code = normCode(codice);
  const isSynth = !code || code === '-' || /^(OC|CNT|RIM|GIOBBY)-/i.test(code);
  const cTokens = String(cliente || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter(t => t.length >= 3 && !CUM_CLIENT_STOP.has(t));
  const supTokens = String(fornitore || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter(t => t.length >= 4 && !CUM_CLIENT_STOP.has(t));

  const matched = [];
  for (const seg of cumSegs) {
    if (ofDate && seg.data && seg.data < ofDate) continue;
    if (supTokens.length > 0 && !supTokens.some(t => seg.sup_low.includes(t))) continue;

    let ok = false;
    // 1. Codice commessa esplicito nel segmento
    if (!isSynth && code.length >= 3 && new RegExp(`(^|[^a-z0-9])${code.toLowerCase()}([^a-z0-9]|$)`, 'i').test(seg.seg_txt)) {
      ok = true;
    }
    // 2. Nome + Cognome / Cognome + Nome (indipendente dall'ordine)
    if (!ok && cTokens.length >= 2) {
      if (cTokens.every(t => seg.seg_words.has(t) || (t.length >= 4 && seg.rif_low.includes(t)))) {
        ok = true;
      }
    }
    // 3. Riferimento breve / ragione sociale (es. "FRER SRL", "SANTUCCI", "EDILMAX", "SARACENO", "CALEIDOSCOPIO")
    if (!ok && cTokens.length >= 1) {
      const firstTok = cTokens[0];
      if ((cTokens.length === 1 && firstTok.length >= 4) || firstTok.length >= 7) {
        if (seg.seg_words.has(firstTok) || seg.rif_low.includes(firstTok)) {
          ok = true;
        }
      }
    }
    if (ok) matched.push(seg);
  }
  return matched;
}

let _lastLiveSyncAt = 0;
let _lastLiveDelta = { saldoByCode: new Map(), ofItems: [], ftaByCode: new Map(), syncedAt: '' };
let _liveSyncInFlight = null;
const _commRimBaseCache = new Map();

function triggerBackgroundLiveSync(minDate, config) {
  if (_liveSyncInFlight) return _liveSyncInFlight;
  _liveSyncInFlight = (async () => {
    try {
      await fetchLiveGiobbyDelta(minDate, true, config);
      _commRimBaseCache.clear();
    } catch {}
    finally {
      _liveSyncInFlight = null;
    }
  })();
  return _liveSyncInFlight;
}

async function fetchLiveGiobbyDelta(minDate, forceRefresh, config) {
  const now = Date.now();
  if (!forceRefresh) {
    if (_lastLiveSyncAt === 0 || (now - _lastLiveSyncAt) >= 60000) {
      triggerBackgroundLiveSync(minDate, config);
    }
    return { delta: _lastLiveDelta, didLiveFetch: false };
  }
  if (_lastLiveSyncAt > 0 && (now - _lastLiveSyncAt) < 15000) {
    return { delta: _lastLiveDelta, didLiveFetch: false };
  }
  const maxDocs = 100;
  const opts = { skipDiskPersist: true, skipMemCache: true, minDocDate: minDate };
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
  { cutoffDate = '', minYear = '2025', section = 'all', supplier = '', onlyUnvalued = false, onlyValued = false, query = '', refresh = false } = {},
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

  const cacheKey = `${effCutoff}|${effMinYear}|${user?.role || ''}|${user?.user || ''}|${_lastLiveSyncAt}|${Object.keys(commOverrides).length}|${Object.keys(commStorico).length}|${storicoKeys.size}`;
  let baseEntry = !refresh ? _commRimBaseCache.get(cacheKey) : null;
  if (!baseEntry) {

  // Indice commesse Cruscotto per controllo data e fatture di saldo (intsal/estsal/ripristino)
  const cmByCode = new Map();
  const saldoCodesExtra = new Set();
  const saldoDocsAll = [];
  for (const cm of (store?.commesse || [])) {
    const qc = normCode(cm?.quote_code);
    if (!qc) continue;
    if (!cmByCode.has(qc)) cmByCode.set(qc, cm);
    const hasSaldoDoc = (cm.docs || []).some(d =>
      (d.doc_type === 'FTV' || d.doc_type === 'NCV') &&
      SALDO_OR_RIPRISTINO_RX.test(`${d.reference || ''} ${d.note || ''} ${(d.rows || []).map(x => x.description || '').join(' ')}`)
    );
    if (hasSaldoDoc) saldoCodesExtra.add(qc);
  }
  for (const d of (store?.giobbyDocs || [])) {
    if (d.doc_type !== 'FTV' && d.doc_type !== 'NCV') continue;
    if (normalizeFtvPaymentState(d.doc_status || d.docStatus) !== 'pagata') continue;
    const rowsTxt = (d.rows || []).map(x => x.description || '').join(' ');
    const full = `${d.reference || ''} ${d.note || ''} ${rowsTxt}`;
    if (!SALDO_OR_RIPRISTINO_RX.test(full)) continue;
    const hay = `${d.reference || ''} ${d.contact_name || ''} ${full}`.toLowerCase();
    saldoDocsAll.push({
      doc: String(d.doc_number || ''),
      date: String(d.doc_date || '').slice(0, 10),
      hay,
      words: new Set(hay.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean))
    });
  }
  const hasSaldoByNameOrCode = (codice, cliente, minRefDate = '') => {
    const cCode = normCode(codice);
    const isSynth = !cCode || cCode === '-' || /^(OC|CNT|RIM|GIOBBY)-/i.test(cCode);
    const toks = String(cliente || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
      .filter(t => t.length >= 3 && !CUM_CLIENT_STOP.has(t));
    for (const s of saldoDocsAll) {
      const codeOk = !isSynth && cCode.length >= 3 && s.words.has(cCode.toLowerCase());
      if (codeOk) return true;
      if (toks.length >= 2 && toks.every(t => s.words.has(t) || (t.length >= 4 && s.hay.includes(t)))) {
        if (!minRefDate || !s.date || s.date >= minRefDate) return true;
      }
    }
    return false;
  };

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
  const cumSegs = buildCumulativeFtaSegmentsList(config);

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

    // Esclude commesse con fattura di saldo (intsal/estsal/ripristino) per codice o nome/cognome indipendente dall'ordine
    if (r.has_saldo) continue;
    if (SALDO_OR_RIPRISTINO_RX.test(String(r.ftv_dettaglio || ''))) continue;
    if (code && saldoCodesExtra.has(code)) continue;
    const cm = code ? cmByCode.get(code) : null;
    const minSaldoDate = (Array.isArray(r.ordini_fornitore) ? r.ordini_fornitore : [])
      .map(o => String(o.data || '').slice(0, 10)).filter(Boolean).sort()[0] || String(cm?.quote_date || '').slice(0, 10);
    if (hasSaldoByNameOrCode(r.codice || commKey, r.cliente || '', minSaldoDate)) continue;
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
        const cumMatched = matchCumulativeSegmentsForCommessa({
          codice: r.codice || commKey,
          cliente: r.cliente || '',
          fornitore: ofDoc.fornitore || r.fornitore || '',
          ofDate: ofDoc.data || ''
        }, cumSegs);

        // Unisce eventuali segmenti cumulativi (Spada & Gardini ecc.) ai link FTA
        const effectiveFtaLinks = [...ftaLinks];
        let cumQuotaSum = 0;
        for (const cmSeg of cumMatched) {
          cumQuotaSum = round2(cumQuotaSum + cmSeg.quota_net);
          const idxExist = effectiveFtaLinks.findIndex(x => String(x.numero) === cmSeg.numero);
          const segEntry = {
            numero: cmSeg.numero,
            data: cmSeg.data,
            fornitore: cmSeg.fornitore,
            totale: cmSeg.quota_net,
            giobby_url: cmSeg.giobby_url,
            rif_segmento: cmSeg.rif
          };
          if (idxExist >= 0) effectiveFtaLinks[idxExist] = segEntry;
          else effectiveFtaLinks.push(segEntry);
        }
        const effectiveFtaSum = round2(effectiveFtaLinks.reduce((s, f) => s + (Number(f.totale) || 0), 0));

        if (ov && ov.valore_eur != null && ov.valore_eur !== '') {
          valore = round2(ov.valore_eur);
          fonteValore = 'Rettifica Manuale';
        } else if ((Number(ofDoc.totale) || 0) > 0) {
          valore = round2(ofDoc.totale);
          fonteValore = `OF ${ofNum}`;
        } else if (cumQuotaSum > 0) {
          valore = cumQuotaSum;
          fonteValore = `FTA Cumulativa (${cumMatched.map(s => s.numero).join(', ')})`;
        } else if (effectiveFtaSum > 0) {
          valore = validOfs.length === 1 ? effectiveFtaSum : round2(effectiveFtaSum / validOfs.length);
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
          doc_url: ov?.doc_url || '',
          of_link: {
            numero: ofNum,
            data: ofDoc.data || '',
            fornitore: ofDoc.fornitore || '',
            totale: round2(ofDoc.totale),
            giobby_url: ofDoc.giobby_url || ''
          },
          fta_links: effectiveFtaLinks,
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
    if (hasSaldoByNameOrCode(code, cm?.client_name || ofLive.cliente || '', ofLive.data || '')) continue;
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
    live_synced_at: liveDelta.syncedAt || '',
    live_stale: !liveDelta.syncedAt || (Date.now() - _lastLiveSyncAt) >= 60000,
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

  const supplierSet = new Set();
  for (const r of allRows) {
    for (const part of String(r.fornitore || '').split(',')) {
      const clean = part.trim();
      if (clean && clean !== '-') supplierSet.add(clean);
    }
  }
  const suppliers = [...supplierSet].sort((a, b) => a.localeCompare(b, 'it'));

    baseEntry = { allRows, summary, suppliers };
    if (_commRimBaseCache.size >= 3) {
      const oldest = _commRimBaseCache.keys().next().value;
      if (oldest) _commRimBaseCache.delete(oldest);
    }
    _commRimBaseCache.set(cacheKey, baseEntry);
  }

  const { allRows, summary, suppliers } = baseEntry;

  let filtered = allRows;
  if (section === 'commesse') filtered = filtered.filter(r => r.row_type === 'COMMESSA_OF');
  else if (section === 'g26') filtered = filtered.filter(r => r.row_type === 'GIACENZA_26');

  const supFilter = String(supplier || '').toLowerCase().trim();
  if (supFilter) {
    filtered = filtered.filter(r => String(r.fornitore || '').toLowerCase().includes(supFilter));
  }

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
    suppliers,
    total_filtered: filtered.length,
    rows: filtered
  };
}

export function saveCommercialistaCommessaValue(commessaKey, valoreEur, nota = '', user = {}, config = {}, docUrl = '') {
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
  const prevOv = store.commercialista_rimanenze_overrides[key] || {};
  const cleanDocUrl = String(docUrl || prevOv.doc_url || '').trim();
  store.commercialista_rimanenze_overrides[key] = {
    valore_eur: round2(val),
    nota: String(nota || '').trim(),
    ...(cleanDocUrl ? { doc_url: cleanDocUrl } : {}),
    updatedBy: user?.user || 'system',
    updatedAt: new Date().toISOString()
  };
  writePillarStore(store, config);
  _commRimBaseCache.clear();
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
  _commRimBaseCache.clear();
  if (toArchive.length > 0) {
    archiveToStoricoAi(toArchive, user, config);
  }

  return { ok: true, moved_count: movedKeys.length, moved_keys: movedKeys };
}

export function moveCommercialistaCommessaToStorico(payload = {}, user = {}, config = {}) {
  return moveCommercialistaBatchToStorico([payload], user, config);
}

const SEARCH_STOP_WORDS = new Set([
  'srl', 'srls', 'snc', 'sas', 'spa', 'scarl', 'coop', 'cooperativa', 'ditta', 'geom', 'arch', 'ing',
  'del', 'della', 'dello', 'dei', 'degli', 'delle', 'di', 'da', 'per', 'con', 'in', 'su', 'il', 'lo', 'la', 'le', 'gli',
  'parquet', 'posa', 'fornitura', 'materiale', 'trasporto', 'centro', 'servizi', 'storico', 'bologna', 'romagna', 'italia'
]);

function findDriveClientDocs(cliente = '') {
  const idxPath = path.join(APP_ROOT, 'data', 'drive_client_invoices_index.json');
  if (!fs.existsSync(idxPath)) return { folders: [], files: [], docNums: new Set() };
  const idxData = readJsonCached(idxPath) || {};
  const entries = Array.isArray(idxData.entries) ? idxData.entries : [];
  const rawTokens = String(cliente || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter(t => t.length >= 3 && !['srl', 'srls', 'snc', 'sas', 'spa', 'scarl', 'ditta'].includes(t));
  let cTokens = rawTokens.filter(t => !CUM_CLIENT_STOP.has(t));
  if (cTokens.length === 0) cTokens = rawTokens;
  if (cTokens.length === 0) return { folders: [], files: [], docNums: new Set() };

  const folders = [];
  const files = [];
  const docNums = new Set();

  for (const e of entries) {
    const fLow = String(e.folder || '').toLowerCase().replace(/\s*-\s*[a-z]{2,6}$/i, '').replace(/[^a-z0-9\s]/g, ' ');
    const fWords = new Set(fLow.split(/\s+/).filter(Boolean));
    const ok = cTokens.length >= 2
      ? cTokens.every(t => fWords.has(t) || (t.length >= 4 && fLow.includes(t)))
      : (cTokens[0].length >= 4 && (fWords.has(cTokens[0]) || fLow.includes(cTokens[0])));
    if (!ok) continue;

    folders.push(`${e.year}/${e.folder}`);
    for (const fn of (e.files || [])) {
      files.push({ year: e.year, folder: e.folder, name: fn });
      // Estrae numeri fattura dai nomi file Drive (es. _260005196_, 01-478 -> 01/478, Fattura-160_2026 -> 160)
      const mLong = fn.match(/(?:^|[^0-9])(2[456]\d{7})(?=[^0-9]|$)/g) || [];
      for (const n of mLong) docNums.add(n.replace(/[^0-9]/g, '').toLowerCase());
      const mSlash = fn.match(/(?:^|[^0-9])(\d{2}-\d{2,4})(?=[^0-9]|$)/g) || [];
      for (const s of mSlash) {
        const clean = s.replace(/[^0-9-]/g, '').toLowerCase();
        docNums.add(clean);
        docNums.add(clean.replace('-', '/'));
      }
      const mFatt = fn.match(/fattura[-_\s]+([a-z0-9]+)/i);
      if (mFatt && mFatt[1]) docNums.add(mFatt[1].toLowerCase());
      const mNum = fn.match(/(?:^|[^0-9])(\d{3,5})(?=[^0-9]|$)/g) || [];
      for (const n of mNum) {
        const clean = n.replace(/[^0-9]/g, '').toLowerCase();
        if (!/^(2024|2025|2026)$/.test(clean)) docNums.add(clean);
      }
    }
  }
  return { folders, files: files.slice(0, 30), docNums };
}

export async function searchCommercialistaValutazione(
  { codice = '', cliente = '', fornitore = '', ofNumero = '', query = '', live = false } = {},
  config = {}
) {
  const code = normCode(codice);
  const store = loadCruscottoStore(config);
  const cm = (store?.commesse || []).find(x => normCode(x?.quote_code) === code) || null;
  const priceIndex = buildPurchasePriceIndex(config);

  // 1. Recupera SOLO l'ODA (OF) target su Giobby (e relativi riferimenti OC) per associare quell'ODA alla sua fattura
  const ocDocs = [];
  const ofDocs = [];
  const ofMaterials = [];
  const targetOfStr = String(ofNumero || '').trim();

  const clientToksEarly = String(cliente || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter(t => t.length >= 3 && !SEARCH_STOP_WORDS.has(t));
  const supToksEarly = String(fornitore || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter(t => t.length >= 3 && !SEARCH_STOP_WORDS.has(t));
  const isSyntheticCode = !code || code === '-' || /^(OC|CNT|RIM|GIOBBY)-/i.test(code);

  for (const d of (store?.giobbyDocs || [])) {
    const dt = String(d?.doc_type || '').toUpperCase();
    const num = String(d?.doc_number || '').trim();
    const ref = String(d?.reference || '');
    const refLow = ref.toLowerCase();
    const supLow = String(d?.contact_name || d?.supplier_name || '').toLowerCase();
    const matchByClientOrSup = (clientToksEarly.length > 0 && clientToksEarly.every(t => refLow.includes(t))) ||
      (supToksEarly.length > 0 && supToksEarly.some(t => supLow.includes(t)));
    const matchesCodeInRef = (!isSyntheticCode && ref.toUpperCase().includes(code)) || matchByClientOrSup;
    const isTargetOf = dt === 'OF' && targetOfStr && num === targetOfStr && matchesCodeInRef;
    const isCodeOf = dt === 'OF' && !targetOfStr && !isSyntheticCode && ref.toUpperCase().includes(code);
    const isCodeOc = dt === 'OC' && ((!isSyntheticCode && ref.toUpperCase().includes(code)) || (isSyntheticCode && code === `OC-${num}`));

    if (isCodeOc && !ocDocs.some(x => x.numero === num)) {
      ocDocs.push({
        numero: num,
        data: String(d.doc_date || '').slice(0, 10),
        totale: round2(Number(d.taxable_amount ?? d.total_amount ?? d.total) || 0),
        giobby_url: d.giobby_url || buildGiobbyDocUrl('OC', d.giobby_id || d.id)
      });
    }
    if (isTargetOf || isCodeOf) {
      if (!ofDocs.some(x => x.numero === num)) {
        ofDocs.push({
          numero: num,
          data: String(d.doc_date || '').slice(0, 10),
          fornitore: d.contact_name || d.supplier_name || '',
          totale: round2(Number(d.taxable_amount ?? d.total_amount ?? d.total) || 0),
          giobby_url: d.giobby_url || buildGiobbyDocUrl('OF', d.giobby_id || d.id)
        });
      }
      for (const r of (d.rows || [])) {
        const qty = Number(r.qty ?? r.quantity ?? 0) || 0;
        const desc = String(r.description || '').trim();
        if (!desc || /^riferimento\s+a\s+odv/i.test(desc)) continue;
        ofMaterials.push({
          of_numero: num,
          of_data: String(d.doc_date || '').slice(0, 10),
          code: r.code || '',
          description: desc,
          qty,
          uom: r.um || r.uom || '',
          supplier: d.contact_name || '',
          is_target_of: true
        });
      }
    }
  }

  let estimatedListinoTotal = 0;
  for (const m of ofMaterials) {
    const est = estimateRowPurchaseCost({ item_code: m.code || '', description: m.description, qty: m.qty || 1 }, priceIndex);
    const unitEst = est ? round2(Number(est.unitPrice ?? est.unit_price) || 0) : 0;
    const totEst = round2(unitEst * (m.qty || 1));
    m.unit_est = unitEst;
    m.total_est = totEst;
    estimatedListinoTotal = round2(estimatedListinoTotal + totEst);
  }
  const materials = [];

  // 2. Se richiesto live, indicizza prima eventuali nuove fatture fornitore su Giobby (solo delta)
  if (live) {
    try {
      await syncGiobbyFtaRowRefs({ sede: 'romagna', maxDocs: 250, force: false }, config);
    } catch {}
  }

  // Carica tutte le Fatture Fornitore / Elettroniche (FTA) da cache locale + live opzionale
  const ftaById = new Map();
  const refsPath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
  const liveCachePath = path.join(APP_ROOT, 'data', 'giobby_live_cache.json');
  const refsMap = fs.existsSync(refsPath) ? (readJsonCached(refsPath) || {}) : {};
  const calcNetFromRows = (rds) => {
    if (!Array.isArray(rds) || rds.length === 0) return 0;
    return round2(rds.reduce((s, rd) => {
      const t = rd?.t != null ? Number(rd.t) : 0;
      return s + (Number.isFinite(t) ? t : 0);
    }, 0));
  };
  const resolveImponibile = (det, f) => {
    const rawNet = Number(det?.netTotal ?? f?.taxableAmount ?? f?.netAmount ?? 0) || 0;
    if (rawNet > 0) return round2(rawNet);
    return calcNetFromRows(det?.rowDetails);
  };

  if (fs.existsSync(liveCachePath)) {
    const lc = readGiobbyLiveSliceCached(liveCachePath);
    for (const [k, v] of Object.entries(lc?.lists || {})) {
      if (!k.endsWith(':FTA') || !Array.isArray(v?.items)) continue;
      for (const f of v.items) {
        const idStr = String(f.id || f.documentId || '');
        if (!idStr) continue;
        const det = refsMap[idStr] || {};
        ftaById.set(idStr, {
          id: idStr,
          numero: String(f.docNumber || f.number || det.docNumber || idStr),
          data: formatGiobbyDate(f.docDate || f.date) || det.docDate || '',
          fornitore: String(f.contactName || f.supplierName || f.companyName || det.supplier || '-').trim(),
          riferimento: String(f.reference || det.reference || '').trim(),
          note: String(f.note || f.internalNote || det.note || '').trim(),
          row_text: String(det.rowText || '').trim(),
          row_details: Array.isArray(det.rowDetails) ? det.rowDetails : null,
          imponibile: resolveImponibile(det, f),
          totale: round2(Number(f.totalAmount ?? det.total ?? f.taxableAmount ?? 0) || 0),
          giobby_url: buildGiobbyDocUrl('FTA', f.id || f.documentId, f.idDocumentType || null)
        });
      }
    }
  }
  for (const [idStr, det] of Object.entries(refsMap)) {
    if (ftaById.has(idStr)) continue;
    ftaById.set(idStr, {
      id: idStr,
      numero: String(det.docNumber || idStr),
      data: det.docDate || '',
      fornitore: String(det.supplier || '-').trim(),
      riferimento: String(det.reference || '').trim(),
      note: String(det.note || '').trim(),
      row_text: String(det.rowText || '').trim(),
      row_details: Array.isArray(det.rowDetails) ? det.rowDetails : null,
      imponibile: resolveImponibile(det, null),
      totale: round2(Number(det.total ?? det.netTotal ?? 0) || 0),
      giobby_url: buildGiobbyDocUrl('FTA', det.id || idStr)
    });
  }
  if (live) {
    try {
      const liveFta = await fetchGiobbyListCached('FTA', 'romagna', config, 250, { skipDiskPersist: true, skipMemCache: true });
      for (const f of (liveFta.items || [])) {
        const idStr = String(f.id || f.documentId || '');
        if (!idStr) continue;
        const det = refsMap[idStr] || {};
        ftaById.set(idStr, {
          id: idStr,
          numero: String(f.docNumber || f.number || idStr),
          data: formatGiobbyDate(f.docDate || f.date) || det.docDate || '',
          fornitore: String(f.contactName || f.supplierName || f.companyName || det.supplier || '-').trim(),
          riferimento: String(f.reference || det.reference || '').trim(),
          note: String(f.note || f.internalNote || det.note || '').trim(),
          row_text: String(det.rowText || '').trim(),
          row_details: Array.isArray(det.rowDetails) ? det.rowDetails : null,
          imponibile: resolveImponibile(det, f),
          totale: round2(Number(f.totalAmount ?? f.taxableAmount ?? 0) || 0),
          giobby_url: buildGiobbyDocUrl('FTA', f.id || f.documentId, f.idDocumentType || null)
        });
      }
    } catch {}
  }

  // 3. Calcola indizi di corrispondenza (codice, OC, OF, cliente, fornitore, materiale + q.tà, query libera)
  const qTerms = String(query || '').toLowerCase().replace(/[^a-z0-9.,\s/-]/g, ' ').split(/\s+/).filter(Boolean);
  const clientTokens = String(cliente || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter(t => t.length >= 3 && !SEARCH_STOP_WORDS.has(t));
  const supTokens = String(fornitore || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter(t => t.length >= 3 && !SEARCH_STOP_WORDS.has(t));
  const ocNums = ocDocs.map(o => String(o.numero || '').trim()).filter(Boolean);
  const ofNums = [...new Set([ofNumero, ...ofDocs.map(o => o.numero)].map(x => String(x || '').trim()).filter(Boolean))];
  const allMatSources = ofMaterials;
  const matHints = allMatSources.map(m => {
    const cleanToks = String(m.description || '').toLowerCase().replace(/[^a-z0-9/\s]/g, ' ').split(/\s+/)
      .filter(t => (t.length >= 4 || /\d+\/\d+/.test(t)) && !SEARCH_STOP_WORDS.has(t));
    const modelCodes = (String(m.description || '').toLowerCase().match(/\b(?=[a-z0-9]*[a-z])(?=[a-z0-9]*\d)[a-z0-9]{4,}\b/g) || [])
      .filter(tok => !/^\d+x\d+/.test(tok));
    return {
      tokens: [...new Set(cleanToks)].slice(0, 8),
      dimTokens: (String(m.description || '').toLowerCase().match(/\d+\/\d+x\d+x\d+/g) || []),
      modelCodes,
      qty: Number(m.qty) || 0,
      qtyStr: m.qty > 0 ? String(m.qty) : '',
      qtyComma: m.qty > 0 ? String(m.qty).replace('.', ',') : '',
      isTargetOf: Boolean(m.is_target_of)
    };
  });
  const targetOfDates = ofDocs
    .filter(o => !ofNumero || String(o.numero) === String(ofNumero))
    .map(o => o.data).filter(Boolean).sort();
  const minTargetOfDate = targetOfDates[0] || '';

  // Idrata al volo i dettagli righe (q.tà e imponibile netto) per i candidati senza row_details o imponibile in cache
  const needHydrateIds = [];
  for (const f of ftaById.values()) {
    if (Array.isArray(f.row_details) && f.row_details.length > 0 && f.imponibile > 0) continue;
    const hay = `${f.numero} ${f.fornitore} ${f.riferimento} ${f.note} ${f.row_text}`.toLowerCase();
    if (qTerms.length > 0 && !qTerms.every(t => hay.includes(t))) continue;
    if (minTargetOfDate && f.data && f.data < minTargetOfDate && qTerms.length === 0) continue;
    const isSup = supTokens.length > 0 && supTokens.some(t => f.fornitore.toLowerCase().includes(t));
    const hasDimOrTok = matHints.some(mh =>
      (mh.dimTokens.length === 0 || mh.dimTokens.some(dt => hay.includes(dt))) &&
      mh.tokens.filter(t => hay.includes(t)).length >= Math.max(2, Math.ceil(mh.tokens.length * 0.55))
    );
    if (isSup && hasDimOrTok) {
      needHydrateIds.push(f.id);
    }
  }
  if (needHydrateIds.length > 0) {
    try {
      const hydrated = await hydrateGiobbyFtaRowDetails(needHydrateIds.slice(0, 15), config);
      const refreshedMap = fs.existsSync(refsPath) ? (JSON.parse(fs.readFileSync(refsPath, 'utf8')) || {}) : {};
      for (const [idStr, rd] of hydrated.entries()) {
        const entry = ftaById.get(idStr);
        if (entry) {
          entry.row_details = rd;
          const detNet = Number(refreshedMap[idStr]?.netTotal) || 0;
          if (detNet > 0) entry.imponibile = round2(detNet);
          else if (!(entry.imponibile > 0)) entry.imponibile = calcNetFromRows(rd);
        }
      }
    } catch {}
  }

  const driveInfo = findDriveClientDocs(cliente);
  const matches = [];
  for (const f of ftaById.values()) {
    const hay = `${f.numero} ${f.fornitore} ${f.riferimento} ${f.note} ${f.row_text}`.toLowerCase();
    if (qTerms.length > 0 && !qTerms.every(t => hay.includes(t))) continue;

    let score = qTerms.length > 0 ? 10 : 0;
    const reasons = [];
    let hasDirectRef = false;

    const fNumLow = String(f.numero || '').trim().toLowerCase();
    const fNumShort = fNumLow.split('/')[0];
    const inDriveFolder = Boolean(
      (fNumLow && driveInfo.docNums.has(fNumLow)) ||
      (fNumShort && fNumShort.length >= 3 && driveInfo.docNums.has(fNumShort))
    );
    if (inDriveFolder) {
      score += 120;
      hasDirectRef = true;
      reasons.push('📁 Cartella Drive Cliente');
    }

    if (code && code.length >= 3 && hay.includes(code.toLowerCase())) {
      score += 100;
      hasDirectRef = true;
      reasons.push(`Codice ${code}`);
    }
    const isSupplierMatch = supTokens.length > 0 && supTokens.some(t => f.fornitore.toLowerCase().includes(t));
    // Nei suggerimenti automatici (senza ricerca manuale), non proporre fatture di un fornitore diverso da quello dell'ODA
    if (qTerms.length === 0 && supTokens.length > 0 && !isSupplierMatch) {
      continue;
    }
    const headerRefTxt = `${f.riferimento} ${f.note}`.toLowerCase();

    for (const ocn of ocNums) {
      if (ocn.length < 2) continue;
      const escOc = ocn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const explicitOcRx = new RegExp(`\\b(?:oc|odv)\\s*(?:n\\.?|nr\\.?|°)?\\s*${escOc}(?:[^0-9]|$)`, 'i');
      const headerOcRx = new RegExp(`(^|[^0-9])${escOc}([^0-9]|$)`, 'i');
      if (explicitOcRx.test(hay) || (isSupplierMatch && headerOcRx.test(headerRefTxt))) {
        score += 45;
        hasDirectRef = true;
        reasons.push(`OC ${ocn}`);
      }
    }
    for (const ofn of ofNums) {
      if (ofn.length < 2) continue;
      const escOf = ofn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const explicitOfRx = new RegExp(`\\b(?:of|oda|ordine|ord\\.?)\\s*(?:n\\.?|nr\\.?|°)?\\s*${escOf}(?:[^0-9]|$)`, 'i');
      const headerOfRx = new RegExp(`(^|[^0-9])${escOf}([^0-9]|$)`, 'i');
      if (explicitOfRx.test(hay) || (isSupplierMatch && headerOfRx.test(headerRefTxt))) {
        score += 40;
        hasDirectRef = true;
        reasons.push(`OF ${ofn}`);
      }
    }
    if (clientTokens.length > 0) {
      const hits = clientTokens.filter(t => hay.includes(t));
      if (hits.length === clientTokens.length || hits.length >= 2) {
        score += 60 + hits.length * 10;
        hasDirectRef = true;
        reasons.push(`Cliente (${hits.join(' ')})`);
      }
    }

    // 1) Mai proporre fatture antecedenti all'ODA nei suggerimenti automatici (salvo se presenti nella cartella Drive del cliente)
    if (qTerms.length === 0 && !inDriveFolder && minTargetOfDate && f.data && f.data < minTargetOfDate) {
      continue;
    }

    if (isSupplierMatch) {
      score += 25;
      reasons.push('Fornitore OF');
    }

    let bestMatBonus = 0;
    let bestMatReason = '';
    let strictMatAndQtyOk = false;

    for (const mh of matHints) {
      const matHits = mh.tokens.filter(t => hay.includes(t));
      const minDescHits = Math.max(2, Math.ceil(mh.tokens.length * 0.55));
      const dimOk = mh.dimTokens.length === 0 || mh.dimTokens.some(dt => hay.includes(dt));
      const modelOk = mh.modelCodes.length === 0 || mh.modelCodes.every(mc => hay.includes(mc));
      const descMatchStrong = dimOk && modelOk && matHits.length >= minDescHits;

      // Verifica quantità con tolleranza +-10% su row_details (se presenti)
      let qtyOk = false;
      let qtyChecked = false;
      if (mh.qty > 0 && Array.isArray(f.row_details) && f.row_details.length > 0) {
        qtyChecked = true;
        const tol = mh.qty * 0.10;
        for (const rd of f.row_details) {
          const rdQty = Number(rd?.q) || 0;
          if (!(rdQty > 0)) continue;
          const rdDesc = String(rd?.d || '').toLowerCase();
          const rdHits = mh.tokens.filter(t => rdDesc.includes(t));
          const rdDimOk = mh.dimTokens.length === 0 || mh.dimTokens.some(dt => rdDesc.includes(dt));
          if (rdDimOk && rdHits.length >= Math.max(2, Math.ceil(mh.tokens.length * 0.5)) && Math.abs(rdQty - mh.qty) <= tol) {
            qtyOk = true;
            break;
          }
        }
      } else if (mh.qty > 0) {
        qtyOk = Boolean((mh.qtyStr && hay.includes(mh.qtyStr)) || (mh.qtyComma && hay.includes(mh.qtyComma)));
      }

      if (descMatchStrong && (!qtyChecked || qtyOk)) {
        strictMatAndQtyOk = true;
        const bonus = (mh.dimTokens.length > 0 ? 45 : 0) + matHits.length * 10 + (qtyOk ? 40 : 0) + (mh.isTargetOf ? 20 : 0);
        if (bonus > bestMatBonus) {
          bestMatBonus = bonus;
          bestMatReason = qtyOk
            ? `Materiale + Q.tà (~${mh.qtyStr})`
            : (mh.dimTokens.length > 0 ? `Materiale (${mh.dimTokens[0]})` : 'Materiale');
        }
      }
    }

    // 2) & 3) Se non c'è riferimento/codice diretto, esige descrizione coerente + quantità entro +-10%
    if (qTerms.length === 0 && !hasDirectRef && !strictMatAndQtyOk) {
      continue;
    }

    if (bestMatBonus > 0) {
      score += bestMatBonus;
      reasons.push(bestMatReason);
    }

    if (minTargetOfDate && f.data && f.data >= minTargetOfDate && (isSupplierMatch || bestMatBonus > 0)) {
      score += 20;
      reasons.push('Data >= OF');
    }

    if (score > 0 || qTerms.length > 0) {
      // Calcola differenze puntuali fra ODA e Fattura proposta
      const diffs = [];
      if (!isSupplierMatch && (fornitore || ofDocs[0]?.fornitore)) {
        diffs.push({
          level: 'warn',
          label: `Fornitore: ODA "${fornitore || ofDocs[0]?.fornitore}" ≠ FTA "${f.fornitore}"`
        });
      }
      if (minTargetOfDate && f.data && f.data < minTargetOfDate) {
        diffs.push({
          level: 'warn',
          label: `Data FTA (${f.data}) antecedente a ODA (${minTargetOfDate})`
        });
      }
      const targetOfTot = ofDocs.find(o => !ofNumero || String(o.numero) === String(ofNumero))?.totale || 0;
      if (targetOfTot > 0 && f.imponibile > 0 && Math.abs(f.imponibile - targetOfTot) > 1) {
        const diffEur = round2(f.imponibile - targetOfTot);
        diffs.push({
          level: Math.abs(diffEur) > targetOfTot * 0.1 ? 'warn' : 'info',
          label: `Imponibile: ODA € ${targetOfTot.toFixed(2)} ≠ FTA € ${f.imponibile.toFixed(2)} (${diffEur >= 0 ? '+' : ''}${diffEur.toFixed(2)} €)`
        });
      }

      // Gestione fatture cumulative:
      // A) Con segmenti RIF. (es. Spada e Gardini): estrae il segmento specifico della commessa
      // B) Senza RIF. ma multi-prodotto (es. Italwood): estrae la quota della riga prodotto + eventuale sconto unitario associato
      let quotaCommessa = 0;
      let isCumulativa = false;
      let quotaDettaglio = '';
      let segProductsForDiff = null;
      if (Array.isArray(f.row_details) && f.row_details.length > 0) {
        const segs = parseFtaRowSegments({ rowDetails: f.row_details, rowText: f.row_text });
        if (segs.length > 1) {
          isCumulativa = true;
          let matchedSegs = segs.filter(seg => {
            const segTxt = [seg.rif, seg.ddt_number, ...(seg.products || []).map(p => p.description)].filter(Boolean).join(' ').toLowerCase();
            if (code && !isSyntheticCode && code.length >= 3 && segTxt.includes(code.toLowerCase())) return true;
            if (clientTokens.length > 0 && clientTokens.every(t => segTxt.includes(t))) return true;
            return false;
          });
          if (matchedSegs.length === 0 && matHints.length > 0) {
            const matchSegMatQty = (seg) => (seg.products || []).some(p => {
              const pDesc = String(p.description || '').toLowerCase();
              const pQty = Number(p.qty) || 0;
              return matHints.some(mh => {
                const hits = mh.tokens.filter(t => pDesc.includes(t)).length;
                const qtyOk = !(mh.qty > 0) || (pQty > 0 && Math.abs(pQty - mh.qty) <= mh.qty * 0.10);
                return hits >= Math.max(2, Math.ceil(mh.tokens.length * 0.5)) && qtyOk;
              });
            });
            matchedSegs = segs.filter(seg => {
              const segTxt = [seg.rif, seg.ddt_number, ...(seg.products || []).map(p => p.description)].filter(Boolean).join(' ').toLowerCase();
              const hasOneClientTok = clientTokens.some(t => t.length >= 4 && segTxt.includes(t));
              return hasOneClientTok && matchSegMatQty(seg);
            });
            if (matchedSegs.length === 0) {
              matchedSegs = segs.filter(matchSegMatQty);
            }
          }
          if (matchedSegs.length > 0 && matchedSegs.length < segs.length) {
            const segSum = round2(matchedSegs.reduce((acc, seg) =>
              acc + (seg.products || []).reduce((pa, p) => {
                const t = p.total != null ? Number(p.total) : ((Number(p.qty) || 0) * (Number(p.price) || 0));
                return pa + (Number.isFinite(t) ? t : 0);
              }, 0), 0));
            if (segSum > 0) {
              quotaCommessa = segSum;
              quotaDettaglio = matchedSegs.map(s =>
                `${s.rif || 'Segmento'}: ${(s.products || []).map(p => `${p.qty || ''} ${p.description} (€ ${round2(p.total ?? ((p.qty || 0) * (p.price || 0)))})`).join(', ')}`
              ).join(' | ');
              segProductsForDiff = matchedSegs.flatMap(s => (s.products || []).map(p => ({
                d: p.description,
                q: p.qty,
                p: p.price,
                t: p.total
              })));
            }
          }
        } else if (matHints.length > 0) {
          const prodRows = f.row_details.filter(rd => {
            const d = String(rd?.d || '').trim();
            return d && !/^(sconto|maggiorazione|trasporto|rimb|contributo|magg\.)/i.test(d);
          });
          if (prodRows.length > 1) {
            isCumulativa = true;
            const matchedRows = [];
            for (let ri = 0; ri < f.row_details.length; ri++) {
              const rd = f.row_details[ri];
              const rdDesc = String(rd?.d || '').trim();
              const rdLow = rdDesc.toLowerCase();
              if (!rdDesc || /^(sconto|maggiorazione|trasporto|rimb|contributo|magg\.)/i.test(rdDesc)) continue;
              const rdQty = Number(rd?.q) || 0;
              const isRowMatch = matHints.some(mh => {
                const hits = mh.tokens.filter(t => rdLow.includes(t)).length;
                const dimOk = mh.dimTokens.length === 0 || mh.dimTokens.some(dt => rdLow.includes(dt));
                const modelOk = mh.modelCodes.length === 0 || mh.modelCodes.every(mc => rdLow.includes(mc));
                const qtyOk = !(mh.qty > 0) || (rdQty > 0 && Math.abs(rdQty - mh.qty) <= mh.qty * 0.10);
                return dimOk && modelOk && hits >= Math.max(2, Math.ceil(mh.tokens.length * 0.5)) && qtyOk;
              });
              if (!isRowMatch) continue;

              let rowNet = 0;
              if (rd.t != null && Number(rd.t) > 0) {
                rowNet = round2(Number(rd.t));
              } else {
                let unitNet = Number(rd.p) || 0;
                const nextRd = f.row_details[ri + 1];
                if (nextRd && /^sconto\/maggiorazione/i.test(String(nextRd.d || '').trim())) {
                  unitNet += Number(nextRd.p) || 0;
                }
                rowNet = round2(rdQty * Math.max(0, unitNet));
              }
              if (rowNet > 0) {
                matchedRows.push({ d: rdDesc, q: rdQty, p: rd.p, t: rowNet });
              }
            }
            if (matchedRows.length > 0 && matchedRows.length < prodRows.length) {
              quotaCommessa = round2(matchedRows.reduce((s, x) => s + x.t, 0));
              quotaDettaglio = matchedRows.map(x => `${x.q} ${x.d} (€ ${x.t.toFixed(2)})`).join(' | ');
              segProductsForDiff = matchedRows;
            }
          }
        }
      }

      if (matHints.length > 0) {
        const mh0 = matHints[0];
        let bestRd = null;
        let bestRdHits = -1;
        const rdSource = (segProductsForDiff && segProductsForDiff.length > 0) ? segProductsForDiff : f.row_details;
        if (Array.isArray(rdSource) && rdSource.length > 0) {
          for (const rd of rdSource) {
            const rdDesc = String(rd?.d || '').toLowerCase();
            if (!rdDesc || /sconto|maggiorazione|trasporto/i.test(rdDesc)) continue;
            const hits = mh0.tokens.filter(t => rdDesc.includes(t)).length;
            if (hits > bestRdHits) {
              bestRdHits = hits;
              bestRd = rd;
            }
          }
        }
        if (bestRd) {
          const rdQty = Number(bestRd.q) || 0;
          if (mh0.qty > 0 && rdQty > 0 && Math.abs(rdQty - mh0.qty) > 0.005) {
            const pct = Math.round(((rdQty - mh0.qty) / mh0.qty) * 1000) / 10;
            diffs.push({
              level: Math.abs(rdQty - mh0.qty) > mh0.qty * 0.10 ? 'warn' : 'info',
              label: `Quantità: ODA ${mh0.qty} ≠ FTA ${rdQty} (${pct >= 0 ? '+' : ''}${pct}%)`
            });
          }
          const rdDescLow = String(bestRd.d || '').toLowerCase();
          const missingInFta = mh0.tokens.filter(t => !rdDescLow.includes(t));
          const rdExtra = rdDescLow.replace(/[^a-z0-9/\s]/g, ' ').split(/\s+/)
            .filter(t => (t.length >= 4 || /\d+\/\d+/.test(t)) && !SEARCH_STOP_WORDS.has(t) && !mh0.tokens.includes(t));
          if (missingInFta.length > 0 || rdExtra.length > 0) {
            diffs.push({
              level: missingInFta.length >= 2 ? 'warn' : 'info',
              label: `Descrizione: ${missingInFta.length ? `ODA ha [${missingInFta.join(', ')}]` : ''}${missingInFta.length && rdExtra.length ? ' · ' : ''}${rdExtra.length ? `FTA ha [${[...new Set(rdExtra)].slice(0, 4).join(', ')}]` : ''}`
            });
          }
        } else {
          const rowLow = String(f.row_text || '').toLowerCase();
          const missingInFta = mh0.tokens.filter(t => !rowLow.includes(t));
          if (missingInFta.length > 0) {
            diffs.push({
              level: missingInFta.length >= 2 ? 'warn' : 'info',
              label: `Descrizione: ODA ha [${missingInFta.join(', ')}] non presenti in FTA`
            });
          }
          if (!Array.isArray(f.row_details) || f.row_details.length === 0) {
            diffs.push({
              level: 'info',
              label: 'Dettaglio quantità riga FTA non in cache (apri link Giobby per verifica)'
            });
          }
        }
      }

      matches.push({
        ...f,
        score,
        match_reasons: [...new Set(reasons)],
        diffs,
        is_cumulativa: isCumulativa,
        quota_commessa: quotaCommessa,
        quota_dettaglio: quotaDettaglio,
        estratto_righe: quotaDettaglio || (f.row_text ? f.row_text.slice(0, 260) : '')
      });
    }
  }

  matches.sort((a, b) => b.score - a.score || String(b.data).localeCompare(String(a.data)));

  return {
    ok: true,
    codice: code,
    oc_docs: ocDocs,
    of_docs: ofDocs,
    of_materials: ofMaterials,
    materials,
    drive_folders: driveInfo.folders,
    drive_files: driveInfo.files,
    estimated_listino_total: estimatedListinoTotal,
    fta_matches: matches.slice(0, 35)
  };
}
