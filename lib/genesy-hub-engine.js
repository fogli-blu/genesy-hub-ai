import fs from 'node:fs';
import path from 'node:path';
import { isCantiereVisibleToUser } from './auth.js';
import { readPillarStore } from './genesy-hub-store.js';
import { buildPurchasePriceIndex, estimateRowPurchaseCost } from './connectors/purchase-prices.js';
import { fetchGiobbyDocsRaw } from './connectors/giobby-live.js';
import { APP_ROOT } from './env.js';

const NAME_STOPWORDS = new Set([
  'srl', 'srls', 'spa', 'sas', 'snc', 'ss', 'soc', 'societa', 'agr', 'agricola',
  'coop', 'cooperativa', 'sociale', 'impresa', 'ditta', 'di', 'del', 'della',
  'dello', 'dei', 'degli', 'delle', 'da', 'in', 'e', 'ed', 'per', 'la', 'il',
  'lo', 'le', 'i', 'gli', 'un', 'una', 'uno', 'studio', 'arch', 'geom', 'ing'
]);

const ADDR_STOPWORDS = new Set([
  'via', 'viale', 'strada', 'corso', 'piazza', 'piazzale', 'vicolo', 'largo',
  'loc', 'localita', 'frazione', 'fraz', 'piano', 'int', 'interno', 'scala',
  'nc', 'n', 'italia', 'emilia', 'romagna', 'ra', 'fc', 'rn', 'bo', 'fo', 'fe'
]);

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[.,;:/\\\-'"()\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractClientNameTokens(name) {
  const norm = normalizeText(name);
  if (!norm) return [];
  const raw = norm.split(' ').filter(Boolean);
  const filtered = raw.filter(t => !NAME_STOPWORDS.has(t) && t.length >= 2);
  const longTokens = filtered.filter(t => t.length >= 3);
  return longTokens.length > 0 ? longTokens : filtered;
}

export function matchClientNameOrderIndependent(clientName, doc) {
  const tokens = extractClientNameTokens(clientName);
  if (tokens.length === 0) return false;
  const hay = normalizeText([doc.contact_name, doc.dest_company, doc.reference].filter(Boolean).join(' '));
  if (!hay) return false;
  const hayWords = new Set(hay.split(' ').filter(Boolean));
  if (tokens.length === 1) {
    const t = tokens[0];
    return t.length >= 4 && hayWords.has(t);
  }
  return tokens.every(t => hayWords.has(t) || (t.length >= 4 && hay.includes(t)));
}

export function extractAddressTokens(addr, city = '') {
  const rawAddr = normalizeText(addr);
  if (!rawAddr || rawAddr === 'idem') return { streetTokens: [], cityTokens: [] };
  const cleanAddr = rawAddr
    .replace(/\b\d{5}\b/g, ' ')
    .split(' ')
    .filter(t => t && !ADDR_STOPWORDS.has(t));
  const streetTokens = cleanAddr.filter(t => t.length >= 3);
  const cityTokens = normalizeText(city)
    .split(' ')
    .filter(t => t.length >= 3 && !ADDR_STOPWORDS.has(t));
  return { streetTokens, cityTokens };
}

export function matchCantiereAddress(cantiereAddressList, doc) {
  const docSig = extractAddressTokens(doc.dest_address, doc.dest_city);
  if (docSig.streetTokens.length === 0) return false;
  const docAll = new Set([...docSig.streetTokens, ...docSig.cityTokens]);

  for (const entry of cantiereAddressList) {
    const cSig = extractAddressTokens(entry.address, entry.city);
    if (cSig.streetTokens.length === 0) continue;
    const matchedStreet = cSig.streetTokens.filter(t => docAll.has(t));
    const minNeeded = cSig.streetTokens.length >= 2 ? 2 : 1;
    if (matchedStreet.length >= minNeeded) {
      if (docSig.cityTokens.length === 0 || cSig.cityTokens.length === 0) return true;
      if (cSig.cityTokens.some(ct => docAll.has(ct))) return true;
    }
  }
  return false;
}

function isDocDateCompatible(minDocDate, docDate) {
  if (!minDocDate || !docDate) return true;
  const minMs = Date.parse(String(minDocDate).slice(0, 10));
  const docMs = Date.parse(String(docDate).slice(0, 10));
  if (Number.isNaN(minMs) || Number.isNaN(docMs)) return true;
  // Tollera fino a 45 giorni prima della data ordine/creazione (acconti antecedenti)
  return docMs >= (minMs - 45 * 24 * 60 * 60 * 1000);
}

function sumDocAmount(doc) {
  if (!doc) return 0;
  const direct = Number(doc.total_amount ?? doc.total ?? doc.net_amount ?? 0);
  if (direct > 0) return direct;
  let sum = 0;
  for (const r of (doc.rows || [])) {
    const rowTot = Number(r.total ?? r.net_amount ?? 0);
    if (rowTot > 0) {
      sum += rowTot;
    } else {
      const q = Number(r.qty) || 0;
      const p = Number(r.price ?? r.unit_price ?? 0);
      sum += q * p;
    }
  }
  return Math.round(sum * 100) / 100;
}

export function computeMarginalitaAndCashflow({ query = '', stato = '', limit = 50 } = {}, user, config) {
  const snapPath = path.join(APP_ROOT, 'data', 'cloud_snapshot.json');
  const localCantPath = path.join(config.ANTIGRAVITY_ROOT, 'Gestione cantieri', 'backend', 'cantieritech_data.json');
  const localCrusPath = path.join(config.ANTIGRAVITY_ROOT, 'Nuovo Cruscotto', 'data', 'local_cruscotto.json');

  const cantPath = fs.existsSync(localCantPath) ? localCantPath : snapPath;
  const crusPath = fs.existsSync(localCrusPath) ? localCrusPath : snapPath;

  const cantData = fs.existsSync(cantPath) ? JSON.parse(fs.readFileSync(cantPath, 'utf8')) : { cantieri: [] };
  const crusData = fs.existsSync(crusPath) ? JSON.parse(fs.readFileSync(crusPath, 'utf8')) : { commesse: [], giobbyDocs: [] };
  const pillar = readPillarStore(config);

  const deletedIds = new Set((cantData.deleted_cantieri_ids || []).map(String));
  const allVisibleCantieri = (cantData.cantieri || [])
    .filter(c => !deletedIds.has(String(c.id)))
    .filter(c => isCantiereVisibleToUser(c, user));
  let cantieri = allVisibleCantieri;

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  if (terms.length > 0) {
    cantieri = cantieri.filter(c => {
      const txt = `${c.titolo || ''} ${c.cliente_nome || ''} ${c.quote_code || ''} ${c.indirizzo || ''} ${c.citta || ''}`.toLowerCase();
      return terms.every(t => txt.includes(t));
    });
  }

  if (stato) {
    const st = String(stato).toUpperCase().trim();
    cantieri = cantieri.filter(c => String(c.stato_sal || '').toUpperCase() === st);
  }

  // Indicizza commesse Cruscotto per quote_code (associazioni già riconciliate) + documenti Giobby + listino
  const allDocs = crusData.giobbyDocs || [];
  const commesseByCode = new Map();
  const globallyLinkedDocIds = new Set();
  for (const cm of (crusData.commesse || [])) {
    const qc = String(cm.quote_code || '').toLowerCase().trim();
    if (qc) commesseByCode.set(qc, cm);
    for (const ld of (cm.docs || [])) {
      if (ld.link_status !== 'rejected') {
        if (ld.doc_id) globallyLinkedDocIds.add(String(ld.doc_id));
        if (ld.id) globallyLinkedDocIds.add(String(ld.id));
      }
    }
  }

  const knownCodes = new Set([
    ...commesseByCode.keys(),
    ...allVisibleCantieri.map(x => String(x.quote_code || '').toLowerCase().trim()).filter(Boolean)
  ]);

  const refHasOtherCode = (ref, ownCode) => {
    const tokens = String(ref || '').toLowerCase().match(/\b[a-z0-9]{4}\b/g) || [];
    return tokens.some(t => t !== ownCode && !/^\d{4}$/.test(t) && knownCodes.has(t));
  };

  // Pass 1: matching forte (link esplicito cruscotto, numero DDT uscita, codice commessa nel Rif.) su tutti i cantieri visibili
  const pass1ByCantiere = new Map();
  const codeClaimedDocIds = new Set();
  for (const c of allVisibleCantieri) {
    const code = String(c.quote_code || '').toLowerCase().trim();
    const commessa = code ? commesseByCode.get(code) : null;
    const ddtUscitaNum = String(c.ddt_uscita || '').trim();
    const minDocDate = String(c.data_creazione || commessa?.quote_date || '').slice(0, 10);
    const linkedFromCruscotto = commessa?.docs || [];
    const linkedIds = new Set(
      linkedFromCruscotto
        .filter(d => d.link_status !== 'rejected')
        .map(d => d.doc_id || d.id)
        .filter(Boolean)
        .map(String)
    );
    const codeRx = code ? new RegExp(`(^|[^a-z0-9])${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i') : null;

    const exactDocs = [];
    for (const d of allDocs) {
      const isLinked = linkedIds.has(String(d.id)) || linkedIds.has(String(d.giobby_id));
      const isCodeMatch = codeRx ? codeRx.test(String(d.reference || '')) : false;
      const isDdtNum = Boolean(
        ddtUscitaNum &&
        d.doc_type === 'DDT' &&
        String(d.doc_number || '') === ddtUscitaNum &&
        (!minDocDate || !d.doc_date || String(d.doc_date).slice(0, 4) >= minDocDate.slice(0, 4))
      );
      if (isLinked || isCodeMatch || isDdtNum) {
        exactDocs.push(d);
        if (isLinked || isCodeMatch) {
          if (d.id) codeClaimedDocIds.add(String(d.id));
          if (d.giobby_id) codeClaimedDocIds.add(String(d.giobby_id));
        }
      }
    }

    const addressList = [];
    if (c.indirizzo || c.citta) addressList.push({ address: c.indirizzo || '', city: c.citta || '' });
    if (commessa?.site_address || commessa?.city) addressList.push({ address: commessa.site_address || '', city: commessa.city || '' });
    if (commessa?.client_address || commessa?.city) addressList.push({ address: commessa.client_address || '', city: commessa.city || '' });
    for (const d of exactDocs) {
      if (d.doc_type === 'DDT' && d.dest_address) {
        addressList.push({ address: d.dest_address, city: d.dest_city || '' });
      }
    }

    pass1ByCantiere.set(c.id, { c, code, commessa, minDocDate, exactDocs, addressList });
  }

  // Pass 2: in mancanza di codice, associa per nome+cognome/cognome+nome o indirizzo DDT; evidenzia opzioni se dubbie
  const fallbackCandidatesByDoc = new Map();
  const FALLBACK_DOC_TYPES = new Set(['FTV', 'DDT', 'OC', 'OF']);
  for (const d of allDocs) {
    if (!FALLBACK_DOC_TYPES.has(d.doc_type)) continue;
    const docIdKey = String(d.id || d.giobby_id);
    if (globallyLinkedDocIds.has(String(d.id)) || globallyLinkedDocIds.has(String(d.giobby_id))) continue;
    if (codeClaimedDocIds.has(String(d.id)) || codeClaimedDocIds.has(String(d.giobby_id))) continue;

    for (const info of pass1ByCantiere.values()) {
      const { c, code, minDocDate, exactDocs, addressList } = info;
      if (exactDocs.some(ed => ed.id === d.id)) continue;
      if (refHasOtherCode(d.reference, code)) continue;
      if (!isDocDateCompatible(minDocDate, d.doc_date)) continue;

      const nameMatch = matchClientNameOrderIndependent(c.cliente_nome, d);
      const addrMatch = matchCantiereAddress(addressList, d);
      if (!nameMatch && !addrMatch) continue;

      const reason = nameMatch && addrMatch
        ? 'nome_e_indirizzo_ddt'
        : nameMatch
          ? 'nome_cognome'
          : 'indirizzo_ddt';

      if (!fallbackCandidatesByDoc.has(docIdKey)) fallbackCandidatesByDoc.set(docIdKey, []);
      fallbackCandidatesByDoc.get(docIdKey).push({ cantiereId: c.id, c, code, doc: d, reason, nameMatch, addrMatch });
    }
  }

  const fallbackConfirmedByCantiere = new Map();
  const dubiousByCantiere = new Map();
  for (const candList of fallbackCandidatesByDoc.values()) {
    const isUniqueStrong = candList.length === 1 && candList[0].nameMatch;
    if (isUniqueStrong) {
      const only = candList[0];
      if (!fallbackConfirmedByCantiere.has(only.cantiereId)) fallbackConfirmedByCantiere.set(only.cantiereId, []);
      fallbackConfirmedByCantiere.get(only.cantiereId).push({ doc: only.doc, reason: only.reason });
    } else {
      const candidateSummaries = candList.map(x => ({
        codice: x.code ? x.code.toUpperCase() : '',
        titolo: x.c.titolo || x.c.cliente_nome || x.cantiereId,
        valore_totale: Number(x.c.valore_totale) || 0,
        match_reason: x.reason
      }));
      const motivoDubbio = candList.length > 1
        ? `Più cantieri candidati per lo stesso cliente/indirizzo (${candidateSummaries.map(s => s.codice || s.titolo).join(', ')}) senza codice commessa nel riferimento`
        : 'Match solo su indirizzo DDT (nome cliente non coincidente o assente) senza codice commessa';

      for (const x of candList) {
        if (!dubiousByCantiere.has(x.cantiereId)) dubiousByCantiere.set(x.cantiereId, []);
        dubiousByCantiere.get(x.cantiereId).push({
          id: x.doc.id,
          doc_type: x.doc.doc_type,
          doc_number: x.doc.doc_number,
          doc_date: x.doc.doc_date,
          total_amount: sumDocAmount(x.doc),
          doc_status: x.doc.doc_status || '',
          contact_name: x.doc.contact_name || '',
          dest_address: x.doc.dest_address || '',
          dest_city: x.doc.dest_city || '',
          reference: x.doc.reference || '',
          match_reason: x.reason,
          motivo_dubbio: motivoDubbio,
          cantieri_candidati: candidateSummaries
        });
      }
    }
  }

  const rapportini = pillar.rapportini_posa || [];
  const priceIndex = buildPurchasePriceIndex(config, crusData);

  const rows = [];
  let totRicavi = 0;
  let totCostiMat = 0;
  let totCostiDdt = 0;
  let totPosaInt = 0;
  let totPosaArt = 0;
  let totFatturato = 0;

  for (const c of cantieri) {
    const pass1 = pass1ByCantiere.get(c.id);
    const code = pass1 ? pass1.code : String(c.quote_code || '').toLowerCase().trim();
    const matchedDocs = [...(pass1 ? pass1.exactDocs : [])];
    const fallbackEntries = fallbackConfirmedByCantiere.get(c.id) || [];
    for (const fb of fallbackEntries) {
      matchedDocs.push(fb.doc);
    }
    const opzioniDubbie = (dubiousByCantiere.get(c.id) || []).sort((a, b) =>
      String(b.doc_date || '').localeCompare(String(a.doc_date || ''))
    );

    const ofDocs = matchedDocs.filter(d => d.doc_type === 'OF');
    const ftvDocs = matchedDocs.filter(d => d.doc_type === 'FTV');
    const ddtDocs = matchedDocs.filter(d => d.doc_type === 'DDT');

    const ricavo = Math.round((Number(c.valore_totale) || 0) * 100) / 100;
    let costoMateriali = Math.round(ofDocs.reduce((s, d) => s + sumDocAmount(d), 0) * 100) / 100;
    let fonteCostoMateriali = costoMateriali > 0 ? 'OF' : 'N/D';
    const gid = String(c.genesy_id || '').toLowerCase().trim();

    if (costoMateriali === 0 && code && priceIndex.byQuoteCode.has(code)) {
      costoMateriali = Math.round(priceIndex.byQuoteCode.get(code) * 100) / 100;
      fonteCostoMateriali = 'Fattura Riconciliata';
    } else if (costoMateriali === 0 && gid && priceIndex.byCommessaId?.has(gid)) {
      costoMateriali = Math.round(priceIndex.byCommessaId.get(gid) * 100) / 100;
      fonteCostoMateriali = 'Fattura Riconciliata';
    } else if (costoMateriali === 0 && ofDocs.some(d => priceIndex.byOfNumber?.has(String(d.doc_number || '').toLowerCase().trim()))) {
      let sumOf = 0;
      for (const d of ofDocs) {
        const num = String(d.doc_number || '').toLowerCase().trim();
        if (num && priceIndex.byOfNumber.has(num)) sumOf += priceIndex.byOfNumber.get(num);
      }
      if (sumOf > 0) {
        costoMateriali = Math.round(sumOf * 100) / 100;
        fonteCostoMateriali = 'Fattura Riconciliata';
      }
    } else if (costoMateriali === 0 && ofDocs.length > 0) {
      let estimated = 0;
      for (const d of ofDocs) {
        for (const r of (d.rows || [])) {
          const est = estimateRowPurchaseCost(r, priceIndex);
          if (est) estimated += est.total;
        }
      }
      if (estimated > 0) {
        costoMateriali = Math.round(estimated * 100) / 100;
        fonteCostoMateriali = 'Stimato Listino';
      }
    }

    const fatturatoAttivo = Math.round(ftvDocs.reduce((s, d) => s + sumDocAmount(d), 0) * 100) / 100;

    // Stima materiali in DDT collegati al codice alfanumerico tramite listini di acquisto
    let costoMaterialiDdt = 0;
    const ddtDettaglio = [];
    for (const d of ddtDocs) {
      const rowsDet = [];
      for (const r of (d.rows || [])) {
        const qty = Number(r.qty ?? r.quantity) || 0;
        if (qty <= 0) continue;
        const est = estimateRowPurchaseCost(r, priceIndex);
        const rowTot = est ? est.total : 0;
        costoMaterialiDdt += rowTot;
        rowsDet.push({
          code: r.code || r.item_code || '',
          description: r.description || '',
          qty,
          uom: r.um || r.uom || '',
          unit_price: est ? est.unitPrice : 0,
          total: rowTot,
          source: est ? est.source : 'Non in listino',
          motivo_mancanza: est ? '' : ((r.code || r.item_code) ? 'Codice e descrizione assenti da Prezzi prodotti / Storico Fatture' : 'Codice articolo vuoto sul DDT e descrizione non trovata in listino')
        });
      }
      ddtDettaglio.push({
        doc_number: d.doc_number,
        doc_date: d.doc_date,
        reference: d.reference,
        rows: rowsDet
      });
    }
    costoMaterialiDdt = Math.round(costoMaterialiDdt * 100) / 100;

    const rapCantiere = rapportini.filter(r =>
      r.cantiere_id === c.id || (code && String(r.quote_code || '').toLowerCase() === code)
    );
    const costoPosaInterno = Math.round(
      rapCantiere.filter(r => r.tipo_esecutore === 'interno').reduce((s, r) => s + (Number(r.costo_calcolato) || 0), 0) * 100
    ) / 100;
    const costoPosaArtigiani = Math.round(
      rapCantiere.filter(r => r.tipo_esecutore === 'artigiano').reduce((s, r) => s + (Number(r.costo_calcolato) || 0), 0) * 100
    ) / 100;

    const costoTotale = Math.round((costoMateriali + costoPosaInterno + costoPosaArtigiani) * 100) / 100;
    const margineEuro = Math.round((ricavo - costoTotale) * 100) / 100;
    const marginePct = ricavo > 0 ? Math.round((margineEuro / ricavo) * 1000) / 10 : null;
    const daFatturare = Math.max(0, Math.round((ricavo - fatturatoAttivo) * 100) / 100);

    totRicavi += ricavo;
    totCostiMat += costoMateriali;
    totCostiDdt += costoMaterialiDdt;
    totPosaInt += costoPosaInterno;
    totPosaArt += costoPosaArtigiani;
    totFatturato += fatturatoAttivo;

    rows.push({
      id: c.id,
      codice: c.quote_code || c.codice || '',
      titolo: c.titolo || c.cliente_nome || c.id,
      cliente: c.cliente_nome || '',
      agente: c.commerciale_responsabile || '',
      stato_sal: c.stato_sal || '',
      ricavo_previsto: ricavo,
      costo_materiali_of: costoMateriali,
      costo_materiali_ddt: costoMaterialiDdt,
      fonte_costo_materiali: fonteCostoMateriali,
      costo_posa_interno: costoPosaInterno,
      costo_posa_artigiani: costoPosaArtigiani,
      costo_totale: costoTotale,
      margine_euro: margineEuro,
      margine_pct: marginePct,
      fatturato_ftv: fatturatoAttivo,
      da_fatturare: daFatturare,
      docs_count: {
        OF: ofDocs.length,
        DDT: ddtDocs.length,
        FTV: ftvDocs.length
      },
      ddt_invoiced_count: ddtDocs.filter(d => String(d.doc_status || '').toUpperCase() === 'INVOICED').length,
      abbinamenti_fallback: fallbackEntries.map(fb => ({
        id: fb.doc.id,
        doc_type: fb.doc.doc_type,
        doc_number: fb.doc.doc_number,
        doc_date: fb.doc.doc_date,
        total_amount: sumDocAmount(fb.doc),
        match_reason: fb.reason
      })),
      opzioni_dubbie: opzioniDubbie,
      ddt_dettaglio: ddtDettaglio,
      rapportini_count: rapCantiere.length
    });
  }

  // Ordina dai più recenti / valore maggiore
  rows.sort((a, b) => (b.ricavo_previsto || 0) - (a.ricavo_previsto || 0));
  const max = Math.min(Math.max(Number(limit) || 50, 1), 200);

  return {
    ok: true,
    summary: {
      totale_cantieri: rows.length,
      totale_ricavi: Math.round(totRicavi * 100) / 100,
      totale_costi_materiali: Math.round(totCostiMat * 100) / 100,
      totale_materiali_ddt: Math.round(totCostiDdt * 100) / 100,
      totale_posa_interna: Math.round(totPosaInt * 100) / 100,
      totale_posa_artigiani: Math.round(totPosaArt * 100) / 100,
      totale_margine: Math.round((totRicavi - totCostiMat - totPosaInt - totPosaArt) * 100) / 100,
      totale_fatturato_ftv: Math.round(totFatturato * 100) / 100
    },
    cantieri: rows.slice(0, max)
  };
}

export function listScadenzeWithStatus(config) {
  const store = readPillarStore(config);
  const now = Date.now();
  return (store.scadenze_sicurezza || []).map(s => {
    const expMs = Date.parse(s.data_scadenza);
    let giorni_residui = null;
    let stato = 'DA_VERIFICARE';
    if (!Number.isNaN(expMs)) {
      giorni_residui = Math.ceil((expMs - now) / (24 * 60 * 60 * 1000));
      if (giorni_residui < 0) stato = 'SCADUTO';
      else if (giorni_residui <= 30) stato = 'IN_SCADENZA';
      else stato = 'VALIDO';
    }
    return { ...s, giorni_residui, stato };
  }).sort((a, b) => (a.giorni_residui ?? 9999) - (b.giorni_residui ?? 9999));
}

function parseItDate(str) {
  if (!str) return '';
  const s = String(str).trim();
  const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return '';
}

export function getCalendarioPose({ query = '', posatore = '', soloConfermate = false, limit = 80 } = {}, user, config) {
  const snapPath = path.join(APP_ROOT, 'data', 'cloud_snapshot.json');
  const localCantPath = path.join(config.ANTIGRAVITY_ROOT, 'Gestione cantieri', 'backend', 'cantieritech_data.json');
  const cantPath = fs.existsSync(localCantPath) ? localCantPath : snapPath;
  const cantData = fs.existsSync(cantPath) ? JSON.parse(fs.readFileSync(cantPath, 'utf8')) : { cantieri: [] };

  const deletedIds = new Set((cantData.deleted_cantieri_ids || []).map(String));
  let list = (cantData.cantieri || [])
    .filter(c => !deletedIds.has(String(c.id)))
    .filter(c => isCantiereVisibleToUser(c, user))
    .filter(c => c.data_posa_inizio || c.data_posa_prevista || c.posa_pianificata_calendario || c.posa_calendario_date || c.data_appuntamento);

  const q = String(query || '').toLowerCase().trim();
  if (q) {
    const terms = q.split(/\s+/).filter(Boolean);
    list = list.filter(c => {
      const txt = `${c.titolo || ''} ${c.cliente_nome || ''} ${c.quote_code || ''} ${c.indirizzo || ''} ${c.citta || ''} ${c.posatore_assegnato || ''} ${c.posatore || ''}`.toLowerCase();
      return terms.every(t => txt.includes(t));
    });
  }

  if (posatore) {
    const p = String(posatore).toLowerCase().trim();
    list = list.filter(c => `${c.posatore_assegnato || ''} ${c.posatore || ''}`.toLowerCase().includes(p));
  }

  if (soloConfermate) {
    list = list.filter(c => Boolean(c.calendario_confermato || c.posa_pianificata_calendario));
  }

  const mapped = list.map(c => {
    const isoStart = parseItDate(c.data_posa_inizio || c.data_posa_prevista || c.data_appuntamento);
    return {
      id: c.id,
      codice: c.quote_code || c.codice || '',
      titolo: c.titolo || c.cliente_nome || c.id,
      indirizzo: [c.indirizzo, c.citta].filter(Boolean).join(', '),
      stato_sal: c.stato_sal || '',
      agente: c.commerciale_responsabile || '',
      posatore: c.posatore_assegnato || c.posatore || 'Da assegnare',
      data_inizio: c.data_posa_inizio || c.data_posa_prevista || '',
      data_fine: c.data_posa_fine || '',
      iso_sort: isoStart || '0000-00-00',
      confermato: Boolean(c.calendario_confermato || c.posa_pianificata_calendario),
      is_consegnato: Boolean(c.is_consegnato),
      appuntamento: c.data_appuntamento ? `${c.data_appuntamento} ${c.ora_appuntamento || ''}`.trim() : ''
    };
  });

  // Ordina per data più recente / prossima
  mapped.sort((a, b) => b.iso_sort.localeCompare(a.iso_sort));
  const max = Math.min(Math.max(Number(limit) || 80, 1), 200);

  return {
    ok: true,
    totale_trovate: mapped.length,
    pose: mapped.slice(0, max)
  };
}

const MATERIAL_SUPPLIER_KW = [
  'italwood', 'spada', 'gardini', 'r&g', 'rg ', 'ravaioli', 'italprofil', 'italproil'
];
const MAGAZZINO_SUPPLIER_KW = [
  'mapei', 'chimiver', 'fatelli', 'mida', 'sangiorgi', 'bandini'
];
const ALTRO_SUPPLIER_KW = [
  'trasport', 'corrier', 'brt', 'bartolini', 'gls', 'dhl', 'sda', 'fedex',
  'nolegg', 'smaltim', 'mycicero', 'sosty', 'spedizion', 'assicuraz', 'banca', 'eni', 'enel', 'telepass'
];

function classifyFtaSupplier(supplierName = '', noteOrRef = '') {
  const s = String(supplierName || '').toLowerCase();
  const extra = String(noteOrRef || '').toLowerCase();
  if (MATERIAL_SUPPLIER_KW.some(kw => s.includes(kw))) return 'materiale';
  if (MAGAZZINO_SUPPLIER_KW.some(kw => s.includes(kw))) return 'magazzino';
  if (ALTRO_SUPPLIER_KW.some(kw => s.includes(kw) || extra.includes(kw))) return 'altro';
  return 'lavorazioni_esterne';
}

function fmtEpochDate(val) {
  if (!val) return null;
  if (typeof val === 'number') {
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  return String(val).slice(0, 10);
}

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Calcola i costi della commessa divisi in 4 categorie:
 * 1. Costo Materiale (OF/OC + FTA fornitori materiali)
 * 2. Prodotti da Magazzino (DDT valorizzati + FTA fornitori magazzino)
 * 3. Lavorazioni Esterne (FTA artigiani + rapportini artigiani)
 * 4. Altro (altre FTA con rif. cliente/codice)
 */
export async function analyzeCostiCommessa(
  { query = '', sede = 'romagna', limit = 10 } = {},
  user,
  config
) {
  const max = Math.min(Math.max(Number(limit) || 10, 1), 30);
  const base = computeMarginalitaAndCashflow({ query, limit: max }, user, config);
  if (!base.ok) return base;

  let ftaItems = [];
  let ftaSource = 'Giobby Live FTA non disponibile';
  try {
    const ftaRes = await fetchGiobbyDocsRaw('FTA', sede, config, 1500);
    ftaItems = ftaRes.items || [];
    ftaSource = `Giobby Live (${sede} / purchases/invoices: ${ftaItems.length} FTA)`;
  } catch (err) {
    ftaSource = `Giobby Live FTA errore: ${err.message}`;
  }

  const snapPath = path.join(APP_ROOT, 'data', 'cloud_snapshot.json');
  const localCrusPath = path.join(config.ANTIGRAVITY_ROOT, 'Nuovo Cruscotto', 'data', 'local_cruscotto.json');
  const crusPath = fs.existsSync(localCrusPath) ? localCrusPath : snapPath;
  const crusData = fs.existsSync(crusPath) ? JSON.parse(fs.readFileSync(crusPath, 'utf8')) : { giobbyDocs: [] };
  const allLocalDocs = crusData.giobbyDocs || [];

  const cantieri = (base.cantieri || []).map(c => {
    const code = String(c.codice || '').toLowerCase().trim();
    const cliente = String(c.cliente || '').toLowerCase().trim();
    const clientWords = cliente.split(/\s+/).filter(w => w.length >= 4);
    const codeRx = code.length >= 3
      ? new RegExp(`(^|[^a-z0-9])${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i')
      : null;

    const matchesCommessa = (text) => {
      const txt = String(text || '').toLowerCase();
      if (!txt) return false;
      if (codeRx && codeRx.test(txt)) return true;
      if (clientWords.length >= 2 && clientWords.every(w => txt.includes(w))) return true;
      if (clientWords.length === 1 && clientWords[0].length >= 5 && txt.includes(clientWords[0])) return true;
      return false;
    };

    // OC e OF locali collegati
    const ocDocs = allLocalDocs.filter(d => d.doc_type === 'OC' && (matchesCommessa(d.reference) || matchesCommessa(d.contact_name)));
    const ofDocs = allLocalDocs.filter(d => d.doc_type === 'OF' && matchesCommessa(d.reference));

    // FTA live collegate tramite reference o note (codice alfanumerico e/o nome cliente)
    const ftaMat = [];
    const ftaMag = [];
    const ftaLav = [];
    const ftaAltro = [];

    for (const f of ftaItems) {
      const refAndNote = `${f.reference || ''} ${f.note || ''} ${f.internalNote || ''}`;
      if (!matchesCommessa(refAndNote)) continue;

      const supplier = f.companyName || f.supplierName || '';
      const cat = classifyFtaSupplier(supplier, refAndNote);
      const taxable = Number(f.taxableAmount) || Number(f.totalAmount) || 0;
      const mapped = {
        numero: f.docNumber || f.number,
        data: fmtEpochDate(f.docDate),
        fornitore: supplier,
        riferimento: f.reference || '',
        imponibile: r2(taxable),
        totale: r2(f.totalAmount || taxable),
        stato: f.docStatusDesc || f.docStatus || ''
      };

      if (cat === 'materiale') ftaMat.push(mapped);
      else if (cat === 'magazzino') ftaMag.push(mapped);
      else if (cat === 'altro') ftaAltro.push(mapped);
      else ftaLav.push(mapped);
    }

    const sumTaxable = (arr) => r2(arr.reduce((s, x) => s + (Number(x.imponibile) || 0), 0));
    const ftaMatTot = sumTaxable(ftaMat);
    const ftaMagTot = sumTaxable(ftaMag);
    const ftaLavTot = sumTaxable(ftaLav);
    const ftaAltroTot = sumTaxable(ftaAltro);

    // Se ci sono FTA fornitori materiali per questa commessa, usa il maggiore/reale evitando doppio conteggio con OF
    const ofTot = Number(c.costo_materiali_of) || 0;
    const costoMateriale = ftaMatTot > 0 ? ftaMatTot : ofTot;
    const fonteMateriale = ftaMatTot > 0
      ? (ofTot > 0 ? 'FTA Fornitori Materiali (OF presenti a riferimento)' : 'FTA Fornitori Materiali')
      : c.fonte_costo_materiali;

    const ddtTot = Number(c.costo_materiali_ddt) || 0;
    const prodottiMagazzino = r2(ddtTot + ftaMagTot);
    const lavorazioniEsterne = r2(ftaLavTot + (Number(c.costo_posa_artigiani) || 0));
    const altro = ftaAltroTot;
    const posaInterna = Number(c.costo_posa_interno) || 0;

    const totaleCosti = r2(costoMateriale + prodottiMagazzino + lavorazioniEsterne + altro + posaInterna);
    const ricavo = Number(c.ricavo_previsto) || 0;
    const margine = r2(ricavo - totaleCosti);
    const marginePct = ricavo > 0 ? Math.round((margine / ricavo) * 1000) / 10 : null;

    return {
      codice: c.codice,
      titolo: c.titolo,
      cliente: c.cliente,
      ricavo_previsto: ricavo,
      fatturato_ftv: c.fatturato_ftv,
      costi_suddivisi: {
        costo_materiale: costoMateriale,
        fonte_materiale: fonteMateriale,
        of_totale_riferimento: ofTot,
        prodotti_da_magazzino: prodottiMagazzino,
        ddt_valorizzato: ddtTot,
        fta_magazzino: ftaMagTot,
        lavorazioni_esterne: lavorazioniEsterne,
        fta_artigiani: ftaLavTot,
        rapportini_artigiani: c.costo_posa_artigiani,
        altro,
        posa_interna: posaInterna,
        totale_costi: totaleCosti
      },
      margine_euro: margine,
      margine_pct: marginePct,
      dettagli: {
        oc_count: ocDocs.length,
        of_count: ofDocs.length,
        of_dettaglio: query ? ofDocs.map(d => ({
          doc_number: d.doc_number,
          doc_date: d.doc_date,
          fornitore: d.contact_name,
          reference: d.reference,
          total_amount: d.total_amount ?? d.total ?? null,
          rows: (d.rows || []).slice(0, 15).map(r => {
            const est = estimateRowPurchaseCost(r, buildPurchasePriceIndex(config, crusData));
            return {
              code: r.code || r.item_code || '',
              description: r.description || '',
              qty: r.qty ?? r.quantity ?? null,
              uom: r.um || r.uom || '',
              unit_price: r.price ?? r.unit_price ?? (est ? est.unitPrice : null),
              total: r.total ?? r.net_amount ?? (est ? est.total : null),
              source: (r.price || r.unit_price || r.total) ? 'OF Giobby' : (est ? est.source : 'Non in listino')
            };
          })
        })) : [],
        ddt_count: c.docs_count?.DDT || 0,
        fta_materiali: ftaMat,
        fta_magazzino: ftaMag,
        fta_lavorazioni_esterne: ftaLav,
        fta_altro: ftaAltro,
        ddt_dettaglio: query ? (c.ddt_dettaglio || []) : (c.ddt_dettaglio || []).map(d => ({ doc_number: d.doc_number, doc_date: d.doc_date, rows_count: (d.rows || []).length }))
      }
    };
  });

  return {
    ok: true,
    fta_source: ftaSource,
    cantieri_count: cantieri.length,
    cantieri
  };
}
