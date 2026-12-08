import fs from 'node:fs';
import { readJsonCached as readSharedJson, readGiobbyLiveSliceCached } from './safe-json.js';
import path from 'node:path';
import { isCantiereVisibleToUser } from './auth.js';
import { readPillarStore, buildDdtRowKey, buildDdtAliasKey } from './genesy-hub-store.js';
import { getStoricoAiKeys, isInStoricoAi, summarizeBillingStatus } from './storico-ai.js';
import { buildPurchasePriceIndex, estimateRowPurchaseCost } from './connectors/purchase-prices.js';
import { fetchGiobbyDocsRaw, buildGiobbyDocUrl, parseFtaRowSegments } from './connectors/giobby-live.js';
import { buildUnlinkedGiobbyFtaCommesse, loadCruscottoStore, resolveCruscottoPath } from './connectors/cruscotto.js';
import { loadCantieriStore, resolveCantieriPath } from './connectors/cantieri.js';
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

const _normCache = new Map();
function normalizeText(str) {
  const key = String(str || '');
  const hit = _normCache.get(key);
  if (hit !== undefined) return hit;
  const out = key
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[.,;:/\\\-'"()\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (_normCache.size > 50000) _normCache.clear();
  _normCache.set(key, out);
  return out;
}

export function extractClientNameTokens(name) {
  const norm = normalizeText(name);
  if (!norm) return [];
  const raw = norm.split(' ').filter(Boolean);
  const filtered = raw.filter(t => !NAME_STOPWORDS.has(t) && t.length >= 2);
  const longTokens = filtered.filter(t => t.length >= 3);
  return longTokens.length > 0 ? longTokens : filtered;
}

const _hayCache = new WeakMap();
export function matchClientNameOrderIndependent(clientName, doc) {
  const tokens = extractClientNameTokens(clientName);
  if (tokens.length === 0) return false;
  const hayRaw = [doc.contact_name, doc.dest_company, doc.reference].filter(Boolean).join(' ');
  let cached = doc && typeof doc === 'object' ? _hayCache.get(doc) : null;
  if (!cached || cached.raw !== hayRaw) {
    const h = normalizeText(hayRaw);
    cached = { raw: hayRaw, hay: h, words: new Set(h.split(' ').filter(Boolean)) };
    if (doc && typeof doc === 'object') _hayCache.set(doc, cached);
  }
  const hay = cached.hay;
  if (!hay) return false;
  const hayWords = cached.words;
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
  if (doc._attributed_amount != null && Number.isFinite(Number(doc._attributed_amount))) {
    return Math.abs(Number(doc._attributed_amount));
  }
  const direct = Number(doc.total_amount ?? doc.total ?? doc.net_amount ?? 0);
  if (direct !== 0 && Number.isFinite(direct)) return Math.abs(direct);
  let sum = 0;
  for (const r of (doc.rows || [])) {
    const rowTot = Number(r.total ?? r.net_amount ?? 0);
    if (rowTot !== 0 && Number.isFinite(rowTot)) {
      sum += rowTot;
    } else {
      const q = Number(r.qty) || 0;
      const p = Number(r.price ?? r.unit_price ?? 0);
      sum += q * p;
    }
  }
  return Math.round(Math.abs(sum) * 100) / 100;
}

export function getDocAccountingSign(doc) {
  const t = String(doc?.doc_type || doc?.doc_type_short || doc?.type || '').trim().toUpperCase();
  if (t === 'NCV' || t === 'NCA') return -1;
  const ref = String(doc?.reference || doc?.note || '').trim();
  if ((t === 'FTV' || !t) && /^NCV\b/i.test(ref)) return -1;
  if ((t === 'FTA' || !t) && /^NCA\b/i.test(ref)) return -1;
  return 1;
}

export function signedDocAmount(doc) {
  return Math.round(Math.abs(sumDocAmount(doc)) * getDocAccountingSign(doc) * 100) / 100;
}

const matchingContextCache = new Map();

function readJsonCached(filePath, fallbackObj) {
  if (!fs.existsSync(filePath)) return { data: fallbackObj, mtimeMs: 0 };
  const mtimeMs = fs.statSync(filePath).mtimeMs;
  const data = readSharedJson(filePath);
  return { data, mtimeMs };
}

function getMatchingContext(cantPath, crusPath, user, config) {
  const cantEntry = readJsonCached(cantPath, { cantieri: [] });
  const crusEntry = cantPath === crusPath ? cantEntry : readJsonCached(crusPath, { commesse: [], giobbyDocs: [] });
  const cacheKey = `${cantPath}|${cantEntry.mtimeMs}|${crusPath}|${crusEntry.mtimeMs}|${user?.role || ''}|${user?.user || ''}`;
  const cached = matchingContextCache.get(cacheKey);
  if (cached) return cached;

  const cantData = cantEntry.data;
  const crusData = crusEntry.data;
  const deletedIds = new Set((cantData.deleted_cantieri_ids || []).map(String));
  const allVisibleCantieri = (cantData.cantieri || [])
    .filter(c => !deletedIds.has(String(c.id)))
    .filter(c => isCantiereVisibleToUser(c, user));

  // Aggiunge commesse con fattura di acquisto Giobby (FTA / warehouseValuations) non presenti in cantieri
  // e senza fattura di saldo, cosi' entrano nell'elenco AI e passano su Storico AI a saldo pagato.
  const cantieriCodes = new Set(
    allVisibleCantieri.map(x => String(x.quote_code || '').toLowerCase().trim()).filter(Boolean)
  );
  const cantieriIds = new Set(allVisibleCantieri.map(x => String(x.id || '').toLowerCase().trim()));

  const valCodes = new Set(
    Object.values(crusData.warehouseValuations || {})
      .filter(v => v && v.invoice_number)
      .map(v => String(v.quote_code || '').toLowerCase().trim())
      .filter(Boolean)
  );

  for (const cm of (crusData.commesse || [])) {
    const qc = String(cm.quote_code || '').toLowerCase().trim();
    const cid = String(cm.id || '').toLowerCase().trim();
    if (!qc || cantieriCodes.has(qc) || cantieriIds.has(cid) || deletedIds.has(String(cm.id))) continue;
    if (/annull|cancel|delet|rifiut|pers/i.test(`${cm.operational_status || ''} ${cm.genesy_status || ''}`)) continue;
    if (/^test\b/i.test(String(cm.client_name || '').trim())) continue;

    const synthetic = {
      id: cm.id,
      quote_code: cm.quote_code,
      codice: cm.quote_code,
      titolo: cm.client_name || cm.quote_code,
      cliente_nome: cm.client_name || cm.quote_code,
      agente: cm.agent_name || (valCodes.has(qc) ? 'Giobby FTA' : ''),
      sede: cm.sede_code || 'romagna',
      stato_sal: cm.operational_status === 'history' ? 'STORICO' : (cm.operational_status || 'active'),
      data_creazione: cm.quote_date || '',
      valore_totale: Number(cm.total_amount) || 0,
      is_virtual_fta: valCodes.has(qc),
      is_commercial_only: !valCodes.has(qc)
    };
    if (!isCantiereVisibleToUser(synthetic, user)) continue;
    cantieriCodes.add(qc);
    cantieriIds.add(cid);
    allVisibleCantieri.push(synthetic);
  }

  for (const vf of buildUnlinkedGiobbyFtaCommesse(crusData)) {
    const qc = String(vf.quote_code || '').toLowerCase().trim();
    const vid = String(vf.id || '').toLowerCase().trim();
    if ((qc && cantieriCodes.has(qc)) || cantieriIds.has(vid)) continue;
    if (qc) cantieriCodes.add(qc);
    cantieriIds.add(vid);
    allVisibleCantieri.push({
      id: vf.id,
      quote_code: vf.quote_code,
      codice: vf.quote_code,
      titolo: vf.client_name || vf.quote_code,
      cliente_nome: vf.client_name || vf.quote_code,
      agente: vf.agent_name || 'Giobby FTA',
      stato_sal: 'giobby_fta',
      data_creazione: vf.quote_date || '',
      valore_totale: 0,
      is_virtual_fta: true
    });
  }

  // Aggiunge le commesse importate da Rimanenze 31/12 non presenti in cantieri
  const pillarStore = readPillarStore(config);
  for (const rc of (pillarStore.rimanenze_commesse_ai || [])) {
    const qc = String(rc.quote_code || '').toLowerCase().trim();
    const rid = String(rc.id || '').toLowerCase().trim();
    if ((qc && cantieriCodes.has(qc)) || cantieriIds.has(rid)) continue;
    if (qc) cantieriCodes.add(qc);
    cantieriIds.add(rid);
    allVisibleCantieri.push({
      id: rc.id,
      quote_code: rc.quote_code,
      codice: rc.quote_code,
      titolo: rc.client_name || rc.quote_code,
      cliente_nome: rc.client_name || rc.quote_code,
      agente: rc.agent_name || 'Rimanenze 31/12',
      stato_sal: rc.operational_status || 'rimanenza_31_12',
      data_creazione: rc.quote_date || '2026-12-03',
      valore_totale: 0,
      is_rimanenza_ai: true
    });
  }

  const allDocs = crusData.giobbyDocs || [];
  const commesseByCode = new Map();
  const codeCounts = new Map();
  const manualDocClaims = new Map();
  const globallyLinkedDocIds = new Set();
  for (const cm of (crusData.commesse || [])) {
    const qc = String(cm.quote_code || '').toLowerCase().trim();
    if (qc) {
      commesseByCode.set(qc, cm);
      codeCounts.set(qc, (codeCounts.get(qc) || 0) + 1);
    }
    for (const ld of (cm.docs || [])) {
      if (ld.link_status !== 'rejected') {
        const lid = String(ld.doc_id || ld.id || '');
        if (ld.doc_id) globallyLinkedDocIds.add(String(ld.doc_id));
        if (ld.id) globallyLinkedDocIds.add(String(ld.id));
        if (ld.link_source === 'manual' && lid) {
          if (!manualDocClaims.has(lid)) manualDocClaims.set(lid, new Set());
          manualDocClaims.get(lid).add(String(cm.id));
        }
      }
    }
  }

  const knownCodes = new Set([
    ...commesseByCode.keys(),
    ...allVisibleCantieri.map(x => String(x.quote_code || '').toLowerCase().trim()).filter(Boolean)
  ]);

  // Pre-indicizza i documenti una sola volta (evita milioni di normalizzazioni nel loop)
  const preparedDocs = allDocs.map(d => {
    const refStr = String(d.reference || '');
    const refCodes = refStr.toLowerCase().match(/\b[a-z0-9]{4}\b/g) || [];
    const hay = normalizeText([d.contact_name, d.dest_company, refStr].filter(Boolean).join(' '));
    const hayWords = hay ? new Set(hay.split(' ').filter(Boolean)) : new Set();
    const addrSig = extractAddressTokens(d.dest_address, d.dest_city);
    const addrAll = new Set([...addrSig.streetTokens, ...addrSig.cityTokens]);
    const docMs = d.doc_date ? Date.parse(String(d.doc_date).slice(0, 10)) : NaN;
    return { d, refStr, refCodes, hay, hayWords, addrSig, addrAll, docMs };
  });

  // Pass 1: matching forte (solo manuale confermato, link nativo Giobby, numero DDT uscita, codice commessa esatto+univoco+sede coerente)
  const pass1ByCantiere = new Map();
  const codeClaimedDocIds = new Set();
  const certainClaimedDocIds = new Set();
  const uncertainLinkEntriesByCantiere = new Map();
  for (const c of allVisibleCantieri) {
    const code = String(c.quote_code || '').toLowerCase().trim();
    const isUniqueCode = Boolean(code && (codeCounts.get(code) || 0) <= 1);
    const commessa = code ? commesseByCode.get(code) : null;
    const cSede = String(commessa?.sede_code || c.sede_code || 'romagna').toLowerCase();
    const ddtUscitaNum = String(c.ddt_uscita || '').trim();
    const minDocDate = String(c.data_creazione || commessa?.quote_date || '').slice(0, 10);
    const minMs = minDocDate ? Date.parse(minDocDate) : NaN;
    const linkedFromCruscotto = commessa?.docs || [];
    const certainLinkMeta = new Map();
    const uncertainLinkIds = new Set();
    for (const ld of linkedFromCruscotto) {
      if (ld.link_status === 'rejected') continue;
      const lid = String(ld.doc_id || ld.id || '');
      if (!lid) continue;
      const src = String(ld.link_source || '').toLowerCase();
      if (src === 'manual') {
        const claims = manualDocClaims.get(lid);
        certainLinkMeta.set(lid, { source: 'manual', conflict: Boolean(claims && claims.size > 1) });
      } else if (src === 'giobby_native' || ((src === 'auto_ref' || src === 'auto_live_sync' || !src) && isUniqueCode)) {
        certainLinkMeta.set(lid, { source: src || 'certo', conflict: false });
      } else {
        // auto_score o auto_ref su codice duplicato: solo proposta da verificare
        uncertainLinkIds.add(lid);
      }
    }
    const codeRx = code ? new RegExp(`(^|[^a-z0-9])${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i') : null;

    const exactDocs = [];
    const exactDocIds = new Set();
    const uncertainLinkedDocs = [];
    for (const pd of preparedDocs) {
      const d = pd.d;
      const dSede = String(d.sede_code || 'romagna').toLowerCase();
      const sedeCoherent = !d.sede_code || !cSede || dSede === cSede;
      const linkMeta = certainLinkMeta.get(String(d.id)) || (d.giobby_id ? certainLinkMeta.get(String(d.giobby_id)) : null);
      const isUncertainLink = uncertainLinkIds.has(String(d.id)) || (d.giobby_id && uncertainLinkIds.has(String(d.giobby_id)));
      const isCodeMatch = Boolean(codeRx && codeRx.test(pd.refStr));
      const isCertainCodeMatch = isCodeMatch && isUniqueCode && sedeCoherent;
      const isDdtNum = Boolean(
        ddtUscitaNum &&
        d.doc_type === 'DDT' &&
        String(d.doc_number || '') === ddtUscitaNum &&
        sedeCoherent &&
        (!minDocDate || !d.doc_date || String(d.doc_date).slice(0, 4) >= minDocDate.slice(0, 4))
      );
      if (linkMeta || isCertainCodeMatch || isDdtNum) {
        const tagged = {
          ...d,
          _assoc_certainty: linkMeta?.source === 'manual' ? 'manuale' : 'certa',
          _manual_conflict: Boolean(linkMeta?.conflict)
        };
        exactDocs.push(tagged);
        exactDocIds.add(d.id);
        if (d.id) { codeClaimedDocIds.add(String(d.id)); certainClaimedDocIds.add(String(d.id)); }
        if (d.giobby_id) { codeClaimedDocIds.add(String(d.giobby_id)); certainClaimedDocIds.add(String(d.giobby_id)); }
      } else if (isUncertainLink || (isCodeMatch && (!isUniqueCode || !sedeCoherent))) {
        uncertainLinkedDocs.push({
          doc: d,
          reason: isUncertainLink ? 'auto_score_o_non_verificato' : (!isUniqueCode ? 'codice_duplicato' : 'mismatch_sede')
        });
      }
    }
    if (uncertainLinkedDocs.length > 0) uncertainLinkEntriesByCantiere.set(c.id, uncertainLinkedDocs);

    const addressList = [];
    if (c.indirizzo || c.citta) addressList.push({ address: c.indirizzo || '', city: c.citta || '' });
    if (commessa?.site_address || commessa?.city) addressList.push({ address: commessa.site_address || '', city: commessa.city || '' });
    if (commessa?.client_address || commessa?.city) addressList.push({ address: commessa.client_address || '', city: commessa.city || '' });
    for (const d of exactDocs) {
      if (d.doc_type === 'DDT' && d.dest_address) {
        addressList.push({ address: d.dest_address, city: d.dest_city || '' });
      }
    }

    const nameTokens = extractClientNameTokens(c.cliente_nome);
    const addrSigs = addressList
      .map(a => extractAddressTokens(a.address, a.city))
      .filter(s => s.streetTokens.length > 0);

    pass1ByCantiere.set(c.id, { c, code, commessa, minDocDate, minMs, exactDocs, exactDocIds, nameTokens, addrSigs });
  }

  // Pass 2: fallback veloce pre-indicizzato su nome+cognome/cognome+nome e indirizzo DDT
  const fallbackCandidatesByDoc = new Map();
  const FALLBACK_DOC_TYPES = new Set(['FTV', 'NCV', 'DDT', 'OC', 'OF']);
  const pass1List = Array.from(pass1ByCantiere.values());

  for (const pd of preparedDocs) {
    const d = pd.d;
    if (!FALLBACK_DOC_TYPES.has(d.doc_type)) continue;
    const docIdKey = String(d.id || d.giobby_id);
    if (globallyLinkedDocIds.has(String(d.id)) || globallyLinkedDocIds.has(String(d.giobby_id))) continue;
    if (codeClaimedDocIds.has(String(d.id)) || codeClaimedDocIds.has(String(d.giobby_id))) continue;

    for (const info of pass1List) {
      if (info.exactDocIds.has(d.id)) continue;
      if (pd.refCodes.some(t => t !== info.code && !/^\d{4}$/.test(t) && knownCodes.has(t))) continue;
      if (!Number.isNaN(info.minMs) && !Number.isNaN(pd.docMs) && pd.docMs < (info.minMs - 45 * 24 * 60 * 60 * 1000)) continue;

      let nameMatch = false;
      if (info.nameTokens.length === 1) {
        const t = info.nameTokens[0];
        nameMatch = t.length >= 4 && pd.hayWords.has(t);
      } else if (info.nameTokens.length >= 2) {
        nameMatch = info.nameTokens.every(t => pd.hayWords.has(t) || (t.length >= 4 && pd.hay.includes(t)));
      }

      let addrMatch = false;
      if (pd.addrSig.streetTokens.length > 0 && info.addrSigs.length > 0) {
        for (const cSig of info.addrSigs) {
          let matchedStreet = 0;
          for (const st of cSig.streetTokens) {
            if (pd.addrAll.has(st)) matchedStreet++;
          }
          const minNeeded = cSig.streetTokens.length >= 2 ? 2 : 1;
          if (matchedStreet >= minNeeded) {
            if (pd.addrSig.cityTokens.length === 0 || cSig.cityTokens.length === 0 || cSig.cityTokens.some(ct => pd.addrAll.has(ct))) {
              addrMatch = true;
              break;
            }
          }
        }
      }

      // Per FTV, NCV e OC il cliente intestatario deve corrispondere: non abbinare clienti diversi solo per omonimia della via (es. stessa strada, civici diversi)
      if ((d.doc_type === 'FTV' || d.doc_type === 'NCV' || d.doc_type === 'OC') && !nameMatch) continue;
      if (!nameMatch && !addrMatch) continue;
      const reason = nameMatch && addrMatch ? 'nome_e_indirizzo_ddt' : (nameMatch ? 'nome_cognome' : 'indirizzo_ddt');
      if (!fallbackCandidatesByDoc.has(docIdKey)) fallbackCandidatesByDoc.set(docIdKey, []);
      fallbackCandidatesByDoc.get(docIdKey).push({ cantiereId: info.c.id, c: info.c, code: info.code, doc: d, reason, nameMatch });
    }
  }

  const fallbackConfirmedByCantiere = new Map();
  const dubiousByCantiere = new Map();
  for (const [cid, list] of uncertainLinkEntriesByCantiere.entries()) {
    if (!dubiousByCantiere.has(cid)) dubiousByCantiere.set(cid, []);
    for (const item of list) {
      dubiousByCantiere.get(cid).push({
        id: item.doc.id,
        doc_type: item.doc.doc_type,
        doc_number: item.doc.doc_number,
        doc_date: item.doc.doc_date,
        total_amount: sumDocAmount(item.doc),
        doc_status: item.doc.doc_status || '',
        contact_name: item.doc.contact_name || '',
        dest_address: item.doc.dest_address || '',
        dest_city: item.doc.dest_city || '',
        reference: item.doc.reference || '',
        match_reason: item.reason,
        motivo_dubbio: 'Associazione automatica/punteggio non certificata: richiede verifica manuale',
        cantieri_candidati: []
      });
    }
  }
  // INT-05: nome cliente, indirizzo o somiglianza testuale senza codice commessa NON bastano per attribuzione economica definitiva
  for (const candList of fallbackCandidatesByDoc.values()) {
    const candidateSummaries = candList.map(x => ({
      codice: x.code ? x.code.toUpperCase() : '',
      titolo: x.c.titolo || x.c.cliente_nome || x.cantiereId,
      valore_totale: Number(x.c.valore_totale) || 0,
      match_reason: x.reason
    }));
    const motivoDubbio = candList.length > 1
      ? `Più cantieri candidati per lo stesso cliente/indirizzo (${candidateSummaries.map(s => s.codice || s.titolo).join(', ')}) senza codice commessa nel riferimento`
      : 'Corrispondenza per solo nome/indirizzo senza codice commessa esatto: da verificare manualmente';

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

  const priceIndex = buildPurchasePriceIndex(config, crusData);
  const nonAssociatiCount = allDocs.filter(d =>
    !certainClaimedDocIds.has(String(d.id)) && !(d.giobby_id && certainClaimedDocIds.has(String(d.giobby_id)))
  ).length;
  const result = {
    allVisibleCantieri,
    pass1ByCantiere,
    fallbackConfirmedByCantiere,
    dubiousByCantiere,
    priceIndex,
    nonAssociatiCount
  };
  if (matchingContextCache.size >= 1) matchingContextCache.clear();
  matchingContextCache.set(cacheKey, result);
  return result;
}

function resolveHubDataPaths(config) {
  return {
    cantPath: resolveCantieriPath(config),
    crusPath: resolveCruscottoPath(config)
  };
}

export function getCantiereFtvDocs(cantiereId, user, config) {
  const { cantPath, crusPath } = resolveHubDataPaths(config);
  const { pass1ByCantiere, fallbackConfirmedByCantiere } = getMatchingContext(cantPath, crusPath, user, config);
  const pass1 = pass1ByCantiere.get(cantiereId);
  const matched = [...(pass1 ? pass1.exactDocs : [])];
  for (const fb of (fallbackConfirmedByCantiere.get(cantiereId) || [])) {
    matched.push(fb.doc);
  }
  return matched.filter(d => d.doc_type === 'FTV' || d.doc_type === 'NCV');
}

function tokenizeForDdtFtaMatch(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !/^(rif|colore|scelta|mm|parquet|ingegnerizzato|strati|spazzolato|microbisellato|trasporto)$/i.test(w));
}

let _ftaValCtxCache = { key: '', ctx: null };

export function resetEngineCaches() {
  matchingContextCache.clear();
  _ftaValCtxCache = { key: '', ctx: null };
  _normCache.clear();
}

function loadFtaValuationContext() {
  const liveCachePath = path.join(APP_ROOT, 'data', 'giobby_live_cache.json');
  const ftaCachePath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
  const liveMtime = fs.existsSync(liveCachePath) ? fs.statSync(liveCachePath).mtimeMs : 0;
  const ftaMtime = fs.existsSync(ftaCachePath) ? fs.statSync(ftaCachePath).mtimeMs : 0;
  const cacheKey = `${liveMtime}|${ftaMtime}`;
  if (_ftaValCtxCache.ctx && _ftaValCtxCache.key === cacheKey) {
    return _ftaValCtxCache.ctx;
  }

  const taxableById = new Map();
  const docTypeById = new Map();
  const shortTypeById = new Map();
  try {
    if (liveMtime > 0) {
      const lc = readGiobbyLiveSliceCached(liveCachePath);
      for (const [k, v] of Object.entries(lc?.lists || {})) {
        if (!k.endsWith(':FTA') || !Array.isArray(v?.items)) continue;
        for (const it of v.items) {
          if (!it?.id) continue;
          const tax = Number(it.taxableAmount ?? it.netAmount ?? 0);
          if (tax > 0) taxableById.set(String(it.id), tax);
          if (it.idDocumentType) docTypeById.set(String(it.id), it.idDocumentType);
          if (it.docTypeDescShort) shortTypeById.set(String(it.id), String(it.docTypeDescShort).trim().toUpperCase());
        }
      }
    }
  } catch {}

  let cacheEntries = [];
  try {
    if (ftaMtime > 0) {
      const ftaCache = readSharedJson(ftaCachePath) || {};
      cacheEntries = Object.values(ftaCache).map(f => {
        const headerTxt = `${f.reference || ''} ${f.note || ''}`.trim();
        const rowSegs = String(f.rowText || '').split('|').map(s => s.trim()).filter(Boolean);
        const headerExplicitCodes = (headerTxt.toUpperCase().match(/\b[A-Z0-9]{4}\b/g) || [])
          .filter(tok => /[A-Z]/.test(tok) && /[0-9]/.test(tok));
        return {
          ...f,
          _segs: parseFtaRowSegments(f),
          _headerTxt: headerTxt,
          _headerDoc: { contact_name: '', dest_company: '', reference: headerTxt },
          _headerExplicitCodes: headerExplicitCodes,
          _rowSegments: rowSegs,
          _rowSegDocs: rowSegs.map(seg => ({ contact_name: '', dest_company: '', reference: seg }))
        };
      });
    }
  } catch {}
  const ctx = { taxableById, docTypeById, shortTypeById, cacheEntries };
  _ftaValCtxCache = { key: cacheKey, ctx };
  return ctx;
}

function matchCachedFtasForGroup({ codiciAccorpati = [], clientNames = [], excludedDocIds = new Set(), ftaCtx }) {
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const allCodes = codiciAccorpati.map(x => String(x || '').toLowerCase().trim()).filter(x => x.length >= 3);
  const codeRx = allCodes.length > 0
    ? new RegExp(`(^|[^a-z0-9])(${allCodes.map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})([^a-z0-9]|$)`, 'i')
    : null;
  const cleanClients = [...new Set(clientNames.map(n => String(n || '').trim()).filter(Boolean))];
  const matchesClientDoc = (docObj) => cleanClients.some(cl => matchClientNameOrderIndependent(cl, docObj));
  const matchesClient = (txt) => matchesClientDoc({ contact_name: '', dest_company: '', reference: txt });
  const isEx = (ftaId, ftaNum) =>
    excludedDocIds.has(`FTA-${ftaId}`) || excludedDocIds.has(String(ftaId)) || (ftaNum && excludedDocIds.has(`FTA-${ftaNum}`));

  const matched = [];
  const seenFtaKeys = new Set();
  let ftaImponibileTotale = 0;
  const sumProducts = (list) => list.reduce((acc, s) =>
    acc + s.products.reduce((pa, p) => pa + (Number(p.total) || (Number(p.qty || 0) * Number(p.price || 0))), 0), 0);

  for (const f of ftaCtx.cacheEntries) {
    const ftaKey = String(f.id || f.docNumber || '');
    if (!ftaKey || seenFtaKeys.has(ftaKey)) continue;
    if (isEx(ftaKey, f.docNumber)) continue;

    const headerExplicitCodes = f._headerExplicitCodes || [];
    const hasForeignHeaderCode = headerExplicitCodes.length > 0 && !allCodes.some(ac => headerExplicitCodes.includes(ac.toUpperCase()));

    let matchKind = null;
    if (codeRx && (codeRx.test(f._headerTxt) || codeRx.test(f.rowText || ''))) {
      matchKind = 'Codice';
    } else if (!hasForeignHeaderCode && matchesClientDoc(f._headerDoc)) {
      matchKind = 'Riferimento';
    } else if (!hasForeignHeaderCode && f._rowSegDocs.some(segDoc => matchesClientDoc(segDoc))) {
      matchKind = 'Descrizione';
    }
    if (!matchKind) continue;

    const segs = f._segs || [];
    let amt = Number(f.netTotal || f.taxableAmount || ftaCtx.taxableById.get(ftaKey) || 0);
    if (segs.length > 1) {
      const matchedSegs = segs.filter(s => {
        const segTxt = [s.rif, s.ddt_number, ...s.products.map(p => p.description)].filter(Boolean).join(' ');
        if (codeRx && codeRx.test(segTxt)) return true;
        return matchesClient(segTxt);
      });
      if (matchedSegs.length === 0) continue;
      if (matchedSegs.length < segs.length) {
        const segNet = sumProducts(matchedSegs);
        if (!(segNet > 0)) continue;
        amt = r2(segNet);
      }
    }
    if (!(amt > 0) && Array.isArray(f.rowDetails) && f.rowDetails.length > 0) {
      const rowSum = sumProducts(segs);
      if (rowSum > 0) amt = r2(rowSum);
    }
    if (!(amt > 0)) amt = Number(f.total || 0);
    const shortType = String(f.doc_type_short || f.doc_type || ftaCtx.shortTypeById?.get(ftaKey) || 'FTA').trim().toUpperCase();
    const refTxt = String(f.reference || f.note || '').trim();
    const isNc = shortType === 'NCA' || shortType === 'NCV' || /^NCA\b/i.test(refTxt);
    const sign = isNc ? -1 : 1;
    const signedAmt = r2(Math.abs(amt) * sign);
    seenFtaKeys.add(ftaKey);
    ftaImponibileTotale = r2(ftaImponibileTotale + signedAmt);
    matched.push({ entry: f, amt, signed_amt: signedAmt, doc_type: shortType, matchKind });
  }
  return { matched, ftaImponibileTotale };
}

export function computeMarginalitaAndCashflow({ query = '', stato = '', cantiereId = '', limit = 50, includeStoricoAi = false, storicoScope = '', includeDetailDocs = false } = {}, user, config) {
  const { cantPath, crusPath } = resolveHubDataPaths(config);
  const normScope = String(storicoScope || '').trim().toLowerCase();
  const effectiveIncludeStorico = normScope === 'all' || normScope === 'storico'
    ? true
    : (normScope === 'active' ? false : Boolean(includeStoricoAi));

  const pillar = readPillarStore(config);
  const storicoKeys = getStoricoAiKeys(config);
  const {
    allVisibleCantieri,
    pass1ByCantiere,
    fallbackConfirmedByCantiere,
    dubiousByCantiere,
    priceIndex,
    nonAssociatiCount
  } = getMatchingContext(cantPath, crusPath, user, config);

  let cantieri = allVisibleCantieri;

  if (!effectiveIncludeStorico && !cantiereId) {
    if (storicoKeys.size > 0) {
      cantieri = cantieri.filter(c => !isInStoricoAi(storicoKeys, c.quote_code, c.codice, c.id));
    }
  } else if (normScope === 'storico' && !cantiereId) {
    cantieri = storicoKeys.size > 0
      ? cantieri.filter(c => isInStoricoAi(storicoKeys, c.quote_code, c.codice, c.id))
      : [];
  }

  const accorpamenti = pillar.commesse_accorpamenti || {};
  const visibleById = new Map(allVisibleCantieri.map(c => [String(c.id), c]));
  const openPool = storicoKeys.size > 0
    ? allVisibleCantieri.filter(c => !isInStoricoAi(storicoKeys, c.quote_code, c.codice, c.id))
    : allVisibleCantieri;

  const primaryToChildren = new Map();
  const childToPrimary = new Map();
  for (const [pid, childIds] of Object.entries(accorpamenti)) {
    if (!visibleById.has(pid) || !Array.isArray(childIds)) continue;
    const validChildren = childIds.map(String).filter(id => id !== pid && visibleById.has(id));
    if (validChildren.length > 0) {
      primaryToChildren.set(pid, validChildren);
      for (const chId of validChildren) childToPrimary.set(chId, pid);
    }
  }

  if (cantiereId) {
    cantieri = cantieri.filter(c => String(c.id) === String(cantiereId));
  } else {
    cantieri = cantieri.filter(c => !childToPrimary.has(String(c.id)));
  }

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

  const rapportini = pillar.rapportini_posa || [];
  const ftaCtx = loadFtaValuationContext();

  const rows = [];
  let totRicavi = 0;
  let totCostiMat = 0;
  let totCostiDdt = 0;
  let totCostiDocumentati = 0;
  let totImpegniOf = 0;
  let totCostiStimati = 0;
  let totCostiManuali = 0;
  let totCostiDaVerificare = 0;
  let totAssocCerte = 0;
  let totAssocManuali = 0;
  let totConflittiManuali = 0;
  let totAssocDaVerificare = 0;
  let totPosaInt = 0;
  let totPosaArt = 0;
  let totFatturato = 0;

  for (const c of cantieri) {
    const mergedChildIds = primaryToChildren.get(String(c.id)) || [];
    const mergedChildren = mergedChildIds.map(id => visibleById.get(id)).filter(Boolean);
    const groupCantieri = [c, ...mergedChildren];

    const excludedDocIds = new Set();
    for (const gc of groupCantieri) {
      const exList = pillar.excluded_docs?.[gc.id];
      if (Array.isArray(exList)) {
        for (const exId of exList) excludedDocIds.add(String(exId));
      }
    }
    const isDocExcluded = (d) => {
      if (!d || excludedDocIds.size === 0) return false;
      if (d.id && excludedDocIds.has(String(d.id))) return true;
      if (d.giobby_id && excludedDocIds.has(String(d.giobby_id))) return true;
      return false;
    };

    const pass1 = pass1ByCantiere.get(c.id);
    const code = pass1 ? pass1.code : String(c.quote_code || '').toLowerCase().trim();
    const seenDocKeys = new Set();
    const matchedDocs = [];
    const pushUniqueDoc = (d) => {
      if (!d || isDocExcluded(d)) return;
      const k = d.id ? `id:${d.id}` : `${d.doc_type}:${d.doc_number}:${d.doc_date}`;
      if (seenDocKeys.has(k)) return;
      seenDocKeys.add(k);
      matchedDocs.push(d);
    };

    const fallbackEntries = [];
    const seenFbKeys = new Set();
    const opzioniDubbie = [];
    const seenDubKeys = new Set();
    const ddtOverrides = {};
    const manualEntries = [];

    const hubAssocsAll = (Array.isArray(pillar.hub_doc_associations) ? pillar.hub_doc_associations : [])
      .filter(a => groupCantieri.some(gc => String(gc.id) === String(a.cantiere_id)) || String(a.cantiere_id) === String(c.id));
    const hubActiveAssocs = hubAssocsAll.filter(a => a.status === 'active');
    const hubRejectedIds = new Set(
      hubAssocsAll.filter(a => a.status === 'rejected').flatMap(a => [a.doc_id, a.giobby_id].filter(Boolean).map(String))
    );

    for (const gc of groupCantieri) {
      const p1 = pass1ByCantiere.get(gc.id);
      for (const d of (p1 ? p1.exactDocs : [])) pushUniqueDoc(d);
      for (const fb of (fallbackConfirmedByCantiere.get(gc.id) || [])) {
        pushUniqueDoc(fb.doc);
        const fk = String(fb.doc?.id || fb.doc?.doc_number || '');
        if (!seenFbKeys.has(fk)) {
          seenFbKeys.add(fk);
          fallbackEntries.push(fb);
        }
      }
      for (const dub of (dubiousByCantiere.get(gc.id) || [])) {
        if (isDocExcluded(dub)) continue;
        if (hubRejectedIds.has(String(dub.id)) || (dub.giobby_id && hubRejectedIds.has(String(dub.giobby_id)))) continue;
        if (hubActiveAssocs.some(a => (a.doc_id && a.doc_id === dub.id) || (a.giobby_id && a.giobby_id === dub.giobby_id))) continue;
        const dk = String(dub.id || dub.doc_number || '');
        if (!seenDubKeys.has(dk)) {
          seenDubKeys.add(dk);
          opzioniDubbie.push(dub);
        }
      }
      Object.assign(ddtOverrides, pillar.ddt_price_overrides?.[gc.id] || {});
      if (Array.isArray(pillar.manual_economic_entries?.[gc.id])) {
        manualEntries.push(...pillar.manual_economic_entries[gc.id]);
      }
    }

    for (const ha of hubActiveAssocs) {
      const syntheticDoc = {
        id: ha.doc_id || `DOC-${ha.doc_type}-${ha.giobby_id}`,
        giobby_id: ha.giobby_id || '',
        doc_type: ha.doc_type || 'FTA',
        doc_number: ha.doc_number || '',
        doc_date: ha.doc_date || '',
        contact_name: ha.partner || '',
        reference: ha.reference || '',
        sede_code: ha.sede_code || 'romagna',
        total_amount: ha.total_amount ?? ha.attributed_amount,
        taxable_amount: ha.taxable_amount,
        _attributed_amount: ha.attributed_amount,
        _assoc_certainty: 'manuale',
        _hub_assoc_id: ha.id
      };
      pushUniqueDoc(syntheticDoc);
    }
    opzioniDubbie.sort((a, b) => String(b.doc_date || '').localeCompare(String(a.doc_date || '')));

    const ofDocs = matchedDocs.filter(d => d.doc_type === 'OF');
    const ocDocs = matchedDocs.filter(d => d.doc_type === 'OC');
    const ftvSeen = new Set();
    const ftvDocs = matchedDocs.filter(d => {
      if (d.doc_type !== 'FTV' && d.doc_type !== 'NCV') return false;
      const dk = String(d.id || d.giobby_id || '');
      if (dk && ftvSeen.has(dk)) return false;
      if (dk) ftvSeen.add(dk);
      return true;
    });
    const ddtDocs = matchedDocs.filter(d => d.doc_type === 'DDT');

    const ricavo = Math.round(groupCantieri.reduce((s, gc) => s + (Number(gc.valore_totale) || 0), 0) * 100) / 100;
    const codiciAccorpati = [...new Set(groupCantieri.map(gc => String(gc.quote_code || gc.codice || '').trim()).filter(Boolean))];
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

    const fatturatoAttivo = Math.round(ftvDocs.reduce((s, d) => s + signedDocAmount(d), 0) * 100) / 100;

    // Stima materiali in DDT collegati al codice alfanumerico tramite listini di acquisto (+ eventuali override manuali)
    let costoMaterialiDdt = 0;
    const ddtDettaglio = [];
    for (const d of ddtDocs) {
      const rowsDet = [];
      let ddtDocTotal = 0;
      for (const r of (d.rows || [])) {
        const rawQty = Number(r.qty ?? r.quantity) || 0;
        if (rawQty <= 0) continue;
        const itemCode = r.code || r.item_code || '';
        const rowKey = buildDdtRowKey(d.doc_number, itemCode, r.description);
        const manualOv = ddtOverrides[rowKey];
        const est = estimateRowPurchaseCost(r, priceIndex);

        const hasManualQty = manualOv && manualOv.qty != null && Number(manualOv.qty) >= 0;
        const hasManualPrice = manualOv && manualOv.unit_price != null && Number(manualOv.unit_price) >= 0;
        const qty = hasManualQty ? Number(manualOv.qty) : rawQty;
        const unitPrice = hasManualPrice ? Number(manualOv.unit_price) : (est ? est.unitPrice : 0);
        const rowTot = (hasManualPrice || hasManualQty)
          ? Math.round(qty * unitPrice * 100) / 100
          : (est ? est.total : 0);
        const source = hasManualPrice ? 'Manuale' : (est ? est.source : 'Non in listino');

        costoMaterialiDdt += rowTot;
        ddtDocTotal += rowTot;
        rowsDet.push({
          row_key: rowKey,
          code: itemCode,
          description: r.description || '',
          qty,
          uom: r.um || r.uom || '',
          unit_price: unitPrice,
          total: rowTot,
          source,
          is_manual_override: Boolean(manualOv),
          motivo_mancanza: (manualOv || est) ? '' : (itemCode ? 'Codice e descrizione assenti da Prezzi prodotti / Storico Fatture' : 'Codice articolo vuoto sul DDT e descrizione non trovata in listino')
        });
      }
      ddtDettaglio.push({
        id: d.id,
        giobby_id: d.giobby_id || '',
        giobby_url: buildGiobbyDocUrl('DDT', d.giobby_id || d.id),
        doc_number: d.doc_number,
        doc_date: d.doc_date,
        contact_name: d.contact_name || '',
        reference: d.reference,
        total_estimated: Math.round(ddtDocTotal * 100) / 100,
        rows: rowsDet
      });
    }
    costoMaterialiDdt = Math.round(costoMaterialiDdt * 100) / 100;

    const { matched: matchedFtaGroup, ftaImponibileTotale } = matchCachedFtasForGroup({
      codiciAccorpati,
      clientNames: groupCantieri.map(gc => gc.cliente_nome || c.cliente_nome),
      excludedDocIds,
      ftaCtx
    });
    if (matchedFtaGroup.length > 0) {
      costoMaterialiDdt = 0;
      for (const d of ddtDettaglio) {
        let ddtNewTotal = 0;
        for (const r of (d.rows || [])) {
          if ((Number(r.unit_price) || 0) === 0 && r.source === 'Non in listino') {
            const rQty = Number(r.qty) || 0;
            const rTokens = tokenizeForDdtFtaMatch(r.description);
            if (rTokens.length > 0) {
              let best = null;
              let bestScore = 0;
              for (const { entry: f } of matchedFtaGroup) {
                for (const seg of (f._segs || [])) {
                  for (const p of seg.products) {
                    const pPrice = Number(p.price) || 0;
                    const pQty = Number(p.qty) || 0;
                    if (pPrice <= 0) continue;
                    const pTokens = new Set(tokenizeForDdtFtaMatch(p.description));
                    const shared = rTokens.filter(t => pTokens.has(t)).length;
                    const qtyMatch = rQty > 0 && pQty > 0 && Math.abs(rQty - pQty) <= 0.05;
                    if ((qtyMatch && shared >= 2) || shared >= 3) {
                      const score = shared + (qtyMatch ? 5 : 0);
                      if (score > bestScore) {
                        bestScore = score;
                        best = { price: pPrice, docNumber: f.docNumber, supplier: f.supplier };
                      }
                    }
                  }
                }
              }
              if (best) {
                r.unit_price = Math.round(best.price * 100) / 100;
                r.total = Math.round(rQty * best.price * 100) / 100;
                r.source = `FTA ${best.docNumber} (${best.supplier})`;
              }
            }
          }
          ddtNewTotal += Number(r.total) || 0;
        }
        d.total_estimated = Math.round(ddtNewTotal * 100) / 100;
        costoMaterialiDdt += d.total_estimated;
      }
      costoMaterialiDdt = Math.round(costoMaterialiDdt * 100) / 100;
    }

    const groupIds = new Set(groupCantieri.map(gc => String(gc.id)));
    const groupCodesLower = new Set(codiciAccorpati.map(x => x.toLowerCase()));
    const rapCantiere = rapportini.filter(r =>
      groupIds.has(String(r.cantiere_id)) || (r.quote_code && groupCodesLower.has(String(r.quote_code).toLowerCase()))
    );
    const costoPosaInterno = Math.round(
      rapCantiere.filter(r => r.tipo_esecutore === 'interno').reduce((s, r) => s + (Number(r.costo_calcolato) || 0), 0) * 100
    ) / 100;
    const costoPosaArtigiani = Math.round(
      rapCantiere.filter(r => r.tipo_esecutore === 'artigiano').reduce((s, r) => s + (Number(r.costo_calcolato) || 0), 0) * 100
    ) / 100;

    const manualAcquisti = manualEntries.filter(m => m.side === 'acquisto');
    const manualVendite = manualEntries.filter(m => m.side === 'vendita');
    const costoManuale = Math.round(manualAcquisti.reduce((s, m) => s + (Number(m.amount) || 0), 0) * 100) / 100;
    const venditeManuali = Math.round(manualVendite.reduce((s, m) => s + (Number(m.amount) || 0), 0) * 100) / 100;

    // Priorita' costi materiali: FTA imponibili reali abbinate > OF / Listino > DDT valorizzati
    const costoMaterialiEffettivo = ftaImponibileTotale > 0
      ? ftaImponibileTotale
      : (costoMateriali > 0 ? costoMateriali : costoMaterialiDdt);
    const cantiereCostiDoc = ftaImponibileTotale > 0
      ? ftaImponibileTotale
      : (fonteCostoMateriali === 'Fattura Riconciliata' ? costoMateriali : 0);
    const cantiereImpegniOf = ftaImponibileTotale > 0
      ? 0
      : (fonteCostoMateriali === 'OF' ? costoMateriali : 0);
    const cantiereCostiStim = ftaImponibileTotale > 0
      ? 0
      : (fonteCostoMateriali === 'Stimato Listino' ? costoMateriali : (costoMateriali === 0 ? costoMaterialiDdt : 0));
    const cantiereCostiDaVerificare = Math.round(
      opzioniDubbie
        .filter(od => od.doc_type === 'OF' || od.doc_type === 'FTA')
        .reduce((s, od) => s + (Number(od.total_amount) || 0), 0) * 100
    ) / 100;
    const countManuali = matchedDocs.filter(d => d._assoc_certainty === 'manuale').length;
    const countConflittiManuali = matchedDocs.filter(d => d._manual_conflict).length;
    const countCerte = matchedDocs.length - countManuali;
    const countDaVerificare = opzioniDubbie.length;

    const costoTotale = Math.round((costoMaterialiEffettivo + costoPosaInterno + costoPosaArtigiani + costoManuale) * 100) / 100;
    const fatturatoTotale = Math.round((fatturatoAttivo + venditeManuali) * 100) / 100;
    const margineEuro = Math.round((ricavo - costoTotale) * 100) / 100;
    const marginePct = ricavo > 0 ? Math.round((margineEuro / ricavo) * 1000) / 10 : null;
    const guadagnoRealizzato = Math.round((fatturatoTotale - costoTotale) * 100) / 100;
    const daFatturare = Math.max(0, Math.round((ricavo - fatturatoTotale) * 100) / 100);

    totRicavi += ricavo;
    totCostiMat += costoMaterialiEffettivo;
    totCostiDdt += costoMaterialiDdt;
    totCostiDocumentati += cantiereCostiDoc;
    totImpegniOf += cantiereImpegniOf;
    totCostiStimati += cantiereCostiStim;
    totCostiManuali += costoManuale;
    totCostiDaVerificare += cantiereCostiDaVerificare;
    totAssocCerte += countCerte;
    totAssocManuali += countManuali;
    totConflittiManuali += countConflittiManuali;
    totAssocDaVerificare += countDaVerificare;
    totPosaInt += costoPosaInterno;
    totPosaArt += costoPosaArtigiani;
    totFatturato += fatturatoTotale;

    const sameClientCandidates = cantiereId
      ? allVisibleCantieri
          .filter(other => {
            const oid = String(other.id);
            if (groupIds.has(oid) || childToPrimary.has(oid) || primaryToChildren.has(oid)) return false;
            return matchClientNameOrderIndependent(c.cliente_nome, { contact_name: other.cliente_nome || '', dest_company: '', reference: '' });
          })
          .map(other => ({
            id: other.id,
            codice: other.quote_code || other.codice || '',
            titolo: other.titolo || other.cliente_nome || other.id,
            ricavo_previsto: Math.round((Number(other.valore_totale) || 0) * 100) / 100,
            is_storico: isInStoricoAi(storicoKeys, other.quote_code, other.codice, other.id)
          }))
      : [];

    rows.push({
      id: c.id,
      codice: c.quote_code || c.codice || '',
      codici_accorpati: codiciAccorpati,
      merged_children: mergedChildren.map(ch => ({
        id: ch.id,
        codice: ch.quote_code || ch.codice || '',
        titolo: ch.titolo || ch.cliente_nome || ch.id,
        ricavo_previsto: Math.round((Number(ch.valore_totale) || 0) * 100) / 100
      })),
      same_client_candidates: sameClientCandidates,
      titolo: c.titolo || c.cliente_nome || c.id,
      cliente: c.cliente_nome || '',
      agente: c.commerciale_responsabile || '',
      sede: c.sede || '',
      data_creazione: c.data_creazione || '',
      stato_sal: c.stato_sal || '',
      ricavo_previsto: ricavo,
      costo_materiali_of: costoMateriali,
      costo_materiali_ddt: costoMaterialiDdt,
      costo_manuale: costoManuale,
      costi_documentati: Math.round(cantiereCostiDoc * 100) / 100,
      impegni_of: Math.round(cantiereImpegniOf * 100) / 100,
      costi_stimati: Math.round(cantiereCostiStim * 100) / 100,
      costi_da_verificare: cantiereCostiDaVerificare,
      associazioni_stato: {
        certe: countCerte,
        manuali: countManuali,
        conflitti_manuali: countConflittiManuali,
        da_verificare: countDaVerificare
      },
      fonte_costo_materiali: ftaImponibileTotale > 0 ? 'FTA Imponibile' : (costoMateriali > 0 ? fonteCostoMateriali : (costoMaterialiDdt > 0 ? 'DDT Valorizzato' : 'N/D')),
      costo_posa_interno: costoPosaInterno,
      costo_posa_artigiani: costoPosaArtigiani,
      costo_totale: costoTotale,
      margine_euro: margineEuro,
      margine_pct: marginePct,
      fatturato_ftv: fatturatoTotale,
      fatturato_manuale: venditeManuali,
      guadagno_realizzato: guadagnoRealizzato,
      da_fatturare: daFatturare,
      docs_count: {
        OC: ocDocs.length,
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
      excluded_docs: [...excludedDocIds],
      manual_entries: manualEntries,
      hub_doc_associations: hubAssocsAll,
      rapportini_count: rapCantiere.length,
      ...(user?.role === 'ADMIN' ? {
        stato_fatturazione: summarizeBillingStatus(ftvDocs, {
          isArchived: isInStoricoAi(storicoKeys, c.quote_code, c.codice, c.id)
        })
      } : {}),
      ...((cantiereId || includeDetailDocs) ? {
        _detail_docs: {
          oc: ocDocs,
          ftv: ftvDocs,
          of: ofDocs,
          ddt: ddtDettaglio,
          rapportini: rapCantiere
        }
      } : {})
    });
  }

  // Ordina dai più recenti / valore maggiore
  rows.sort((a, b) => (b.ricavo_previsto || 0) - (a.ricavo_previsto || 0));
  const maxCap = includeDetailDocs ? 2000 : 200;
  const max = Math.min(Math.max(Number(limit) || 50, 1), maxCap);

  return {
    ok: true,
    summary: {
      totale_cantieri: rows.length,
      totale_ricavi: Math.round(totRicavi * 100) / 100,
      totale_costi_materiali: Math.round(totCostiMat * 100) / 100,
      totale_costi_documentati: Math.round(totCostiDocumentati * 100) / 100,
      totale_impegni_of: Math.round(totImpegniOf * 100) / 100,
      totale_costi_stimati: Math.round(totCostiStimati * 100) / 100,
      totale_costi_manuali: Math.round(totCostiManuali * 100) / 100,
      totale_costi_da_verificare: Math.round(totCostiDaVerificare * 100) / 100,
      totale_materiali_ddt: Math.round(totCostiDdt * 100) / 100,
      totale_posa_interna: Math.round(totPosaInt * 100) / 100,
      totale_posa_artigiani: Math.round(totPosaArt * 100) / 100,
      totale_margine: Math.round((totRicavi - totCostiMat - totPosaInt - totPosaArt - totCostiManuali) * 100) / 100,
      totale_fatturato_ftv: Math.round(totFatturato * 100) / 100,
      associazioni_summary: {
        associazioni_certe: totAssocCerte,
        associazioni_manuali: totAssocManuali,
        conflitti_manuali: totConflittiManuali,
        associazioni_da_verificare: totAssocDaVerificare,
        documenti_non_associati: nonAssociatiCount
      }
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
  const cantData = loadCantieriStore(config) || { cantieri: [] };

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

  const crusData = loadCruscottoStore(config) || { giobbyDocs: [] };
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

/**
 * Restituisce il dettaglio economico completo di un singolo cantiere con:
 * - Griglia Vendite (OC, FTV abbinate, FTV dubbie, righe manuali)
 * - Griglia Acquisti (FTA Giobby Live opzionali, OF, DDT valorizzati, Rapportini Posa, righe manuali)
 * - Confronto Previsto vs Realizzato
 */
export async function getCantiereEconomicDetail(
  cantiereId,
  { liveFta = false, sede = 'romagna' } = {},
  user,
  config
) {
  const res = computeMarginalitaAndCashflow({ cantiereId, limit: 1 }, user, config);
  if (!res.ok) return res;
  const c = res.cantieri?.[0];
  if (!c) return { ok: false, error: 'Cantiere non trovato o non visibile.' };

  const detail = c._detail_docs || { oc: [], ftv: [], of: [], ddt: [], rapportini: [] };
  const fbMap = new Map((c.abbinamenti_fallback || []).map(x => [String(x.id), x.match_reason]));

  const vendite = [];
  for (const d of (detail.oc || [])) {
    vendite.push({
      id: d.id,
      tipo: 'OC',
      doc_number: d.doc_number || '',
      doc_date: d.doc_date || '',
      partner: d.contact_name || c.cliente || '',
      description: d.reference || 'Ordine Cliente',
      amount: sumDocAmount(d),
      status: d.doc_status || '',
      source: 'Giobby (Ordine Previsto)',
      giobby_url: buildGiobbyDocUrl('OC', d.giobby_id || d.id),
      counts_in_realized: false,
      is_manual: false,
      is_dubbio: false
    });
  }
  for (const d of (detail.ftv || [])) {
    const fbReason = fbMap.get(String(d.id));
    vendite.push({
      id: d.id,
      tipo: 'FTV',
      doc_number: d.doc_number || '',
      doc_date: d.doc_date || '',
      partner: d.contact_name || c.cliente || '',
      description: d.reference || d.intsal_desc || 'Fattura di Vendita',
      amount: sumDocAmount(d),
      status: d.doc_status || '',
      source: fbReason ? `Giobby (Abbinato ${fbReason})` : 'Giobby',
      giobby_url: buildGiobbyDocUrl('FTV', d.giobby_id || d.id),
      counts_in_realized: true,
      is_manual: false,
      is_dubbio: false
    });
  }
  for (const o of (c.opzioni_dubbie || [])) {
    if (o.doc_type !== 'FTV') continue;
    vendite.push({
      id: o.id,
      tipo: 'FTV (Dubbio)',
      doc_number: o.doc_number || '',
      doc_date: o.doc_date || '',
      partner: o.contact_name || c.cliente || '',
      description: `${o.reference || ''} — ${o.motivo_dubbio || ''}`.trim(),
      amount: Number(o.total_amount) || 0,
      status: o.doc_status || '',
      source: `Dubbio (${o.match_reason})`,
      giobby_url: buildGiobbyDocUrl('FTV', o.id),
      counts_in_realized: false,
      is_manual: false,
      is_dubbio: true
    });
  }
  for (const m of (c.manual_entries || []).filter(x => x.side === 'vendita')) {
    vendite.push({
      id: m.id,
      tipo: m.tipo || 'FTV Manuale',
      doc_number: m.doc_number || '',
      doc_date: m.doc_date || '',
      partner: m.partner || c.cliente || '',
      description: m.description || m.note || 'Voce manuale vendita',
      amount: Number(m.amount) || 0,
      status: 'MANUALE',
      source: `Manuale (${m.updated_by || 'Utente'})`,
      counts_in_realized: true,
      is_manual: true,
      is_dubbio: false
    });
  }

  const acquisti = [];
  for (const d of (detail.of || [])) {
    acquisti.push({
      id: d.id,
      tipo: 'OF',
      doc_number: d.doc_number || '',
      doc_date: d.doc_date || '',
      partner: d.contact_name || '',
      description: d.reference || 'Ordine Fornitore',
      amount: sumDocAmount(d),
      status: d.doc_status || '',
      source: 'Giobby OF',
      giobby_url: buildGiobbyDocUrl('OF', d.giobby_id || d.id),
      is_manual: false
    });
  }
  for (const d of (detail.ddt || [])) {
    acquisti.push({
      id: d.id || `DDT-${d.doc_number}`,
      tipo: 'DDT',
      doc_number: d.doc_number || '',
      doc_date: d.doc_date || '',
      partner: d.contact_name || 'Magazzino / DDT',
      description: d.reference || 'Materiale da DDT',
      amount: Number(d.total_estimated) || 0,
      status: d.rows?.some(r => r.source === 'Non in listino') ? 'PREZZI_MANCANTI' : 'VALORIZZATO',
      source: 'DDT Valorizzato',
      giobby_url: d.giobby_url || buildGiobbyDocUrl('DDT', d.giobby_id || d.id),
      is_manual: false
    });
  }
  for (const r of (detail.rapportini || [])) {
    acquisti.push({
      id: r.id,
      tipo: r.tipo_esecutore === 'artigiano' ? 'Posa Artigiano' : 'Posa Interna',
      doc_number: r.id,
      doc_date: r.data || '',
      partner: r.esecutore_nome || '',
      description: `${r.tipo_lavorazione || ''} (${r.criterio_calcolo || ''})`.trim(),
      amount: Number(r.costo_calcolato) || 0,
      status: 'RAPPORTINO',
      source: 'Rapportini Posa',
      is_manual: false
    });
  }

  let ftaSource = 'Cache FTA Giobby';
  let ftaTotale = 0;
  const seenFtaIds = new Set();
  const matchedFtaEntries = [];
  const allCodes = (Array.isArray(c.codici_accorpati) && c.codici_accorpati.length > 0 ? c.codici_accorpati : [c.codice])
    .map(x => String(x || '').toLowerCase().trim())
    .filter(x => x.length >= 3);
  const codeRx = allCodes.length > 0
    ? new RegExp(`(^|[^a-z0-9])(${allCodes.map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})([^a-z0-9]|$)`, 'i')
    : null;

  const matchFtaText = (ref, notes, rowText) => {
    const headerTxt = `${ref} ${notes}`.trim();
    if (codeRx && (codeRx.test(headerTxt) || codeRx.test(rowText))) {
      return { kind: 'Codice', matchedSegment: '' };
    }
    if (matchClientNameOrderIndependent(c.cliente, { contact_name: '', dest_company: '', reference: headerTxt })) {
      return { kind: 'Riferimento', matchedSegment: '' };
    }
    if (rowText) {
      const segments = String(rowText).split('|').map(s => s.trim()).filter(Boolean);
      for (const seg of segments) {
        if (matchClientNameOrderIndependent(c.cliente, { contact_name: '', dest_company: '', reference: seg })) {
          return { kind: 'Descrizione', matchedSegment: seg };
        }
      }
    }
    return null;
  };

  const excludedSet = new Set(Array.isArray(c.excluded_docs) ? c.excluded_docs.map(String) : []);
  const isFtaExcluded = (ftaId, ftaNum) =>
    excludedSet.has(`FTA-${ftaId}`) || excludedSet.has(String(ftaId)) || (ftaNum && excludedSet.has(`FTA-${ftaNum}`));

  // 1. Ricerca su Cache FTA Giobby (include reference, note e descrizioni righe)
  try {
    const taxableById = new Map();
    const docTypeById = new Map();
    try {
      const liveCachePath = path.join(APP_ROOT, 'data', 'giobby_live_cache.json');
      if (fs.existsSync(liveCachePath)) {
        const lc = readGiobbyLiveSliceCached(liveCachePath);
        for (const [k, v] of Object.entries(lc?.lists || {})) {
          if (!k.endsWith(':FTA') || !Array.isArray(v?.items)) continue;
          for (const it of v.items) {
            if (!it?.id) continue;
            const tax = Number(it.taxableAmount ?? it.netAmount ?? 0);
            if (tax > 0) taxableById.set(String(it.id), tax);
            if (it.idDocumentType) docTypeById.set(String(it.id), it.idDocumentType);
          }
        }
      }
    } catch {}

    const ftaCachePath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
    if (fs.existsSync(ftaCachePath)) {
      const ftaCache = readSharedJson(ftaCachePath) || {};
      const cacheEntries = Object.values(ftaCache);
      ftaSource = `Cache FTA Giobby (${cacheEntries.length} FTA)`;
      for (const f of cacheEntries) {
        const ref = String(f.reference || '');
        const notes = String(f.note || '');
        const rowText = String(f.rowText || '');
        const match = matchFtaText(ref, notes, rowText);
        if (!match) continue;
        const ftaKey = String(f.id || f.docNumber || '');
        if (isFtaExcluded(ftaKey, f.docNumber)) continue;
        if (ftaKey) seenFtaIds.add(ftaKey);
        matchedFtaEntries.push(f);

        const segs = parseFtaRowSegments(f);
        const sumProducts = (list) => list.reduce((acc, s) =>
          acc + s.products.reduce((pa, p) => pa + (Number(p.total) || (Number(p.qty || 0) * Number(p.price || 0))), 0), 0);

        let amt = Number(f.netTotal || f.taxableAmount || taxableById.get(ftaKey) || 0);
        let segNote = '';
        if (segs.length > 1) {
          const matchedSegs = segs.filter(s => {
            const segTxt = [s.rif, s.ddt_number, ...s.products.map(p => p.description)].filter(Boolean).join(' ');
            if (codeRx && codeRx.test(segTxt)) return true;
            return matchClientNameOrderIndependent(c.cliente, { contact_name: '', dest_company: '', reference: segTxt });
          });
          if (matchedSegs.length > 0 && matchedSegs.length < segs.length) {
            const segNet = sumProducts(matchedSegs);
            if (segNet > 0) {
              amt = r2(segNet);
              segNote = ` · Solo imponibile (quota su fatt. cumulativa € ${Number(f.total || 0).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`;
            }
          }
        }
        if (!(amt > 0) && Array.isArray(f.rowDetails) && f.rowDetails.length > 0) {
          const rowSum = sumProducts(segs);
          if (rowSum > 0) amt = r2(rowSum);
        }
        if (!(amt > 0)) {
          amt = Number(f.total || 0);
        }

        ftaTotale = r2(ftaTotale + amt);
        const descPreview = (ref || notes || match.matchedSegment || rowText.split('|').filter(Boolean).slice(0, 2).join(' | ').slice(0, 140) || 'Fattura Acquisto Giobby') + segNote;
        acquisti.push({
          id: `FTA-${ftaKey || Math.random()}`,
          tipo: 'FTA',
          doc_number: String(f.docNumber || ''),
          doc_date: String(f.docDate || ''),
          partner: f.supplier && f.supplier !== '-' ? f.supplier : '',
          description: descPreview.slice(0, 160),
          amount: r2(amt),
          status: match.kind,
          source: `Giobby FTA (${match.kind}: ${classifyFtaSupplier(f.supplier, `${ref} ${rowText}`)})`,
          giobby_url: buildGiobbyDocUrl('FTA', f.id, f.idDocumentType || docTypeById.get(ftaKey) || null),
          is_manual: false
        });
      }
    }
  } catch {
    // non-fatal
  }

  // 2. Se richiesto, integra con Giobby Live FTA
  if (liveFta) {
    try {
      const ftaRes = await fetchGiobbyDocsRaw('FTA', sede, config, 1500);
      const ftaItems = ftaRes.items || [];
      ftaSource = `${ftaSource} + Live (${sede}: ${ftaItems.length} FTA)`;
      for (const f of ftaItems) {
        const ftaKey = String(f.id || f.docNumber || '');
        if (isFtaExcluded(ftaKey, f.docNumber || f.number)) continue;
        if (ftaKey && seenFtaIds.has(ftaKey)) continue;
        const ref = String(f.reference || '');
        const notes = String(f.notes || '');
        const match = matchFtaText(ref, notes, '');
        if (!match) continue;
        if (ftaKey) seenFtaIds.add(ftaKey);
        const amt = Number(f.taxableAmount ?? f.netAmount ?? f.totalAmount ?? f.amount ?? 0);
        ftaTotale = r2(ftaTotale + amt);
        acquisti.push({
          id: `FTA-${ftaKey || Math.random()}`,
          tipo: 'FTA',
          doc_number: String(f.docNumber || f.number || ''),
          doc_date: fmtEpochDate(f.docDate) || '',
          partner: f.contactName || f.supplierName || '',
          description: ref || notes || 'Fattura Acquisto Giobby',
          amount: r2(amt),
          status: f.docStatus || match.kind,
          source: `Giobby Live (${classifyFtaSupplier(f.contactName || f.supplierName, ref)})`,
          giobby_url: buildGiobbyDocUrl('FTA', f.id),
          is_manual: false
        });
      }
    } catch (err) {
      ftaSource = `${ftaSource} (Live non disponibile: ${err.message})`;
    }
  }

  for (const m of (c.manual_entries || []).filter(x => x.side === 'acquisto')) {
    acquisti.push({
      id: m.id,
      tipo: m.tipo || 'Costo Manuale',
      doc_number: m.doc_number || '',
      doc_date: m.doc_date || '',
      partner: m.partner || '',
      description: m.description || m.note || 'Voce manuale acquisto',
      amount: Number(m.amount) || 0,
      status: 'MANUALE',
      source: `Manuale (${m.updated_by || 'Utente'})`,
      is_manual: true
    });
  }

  vendite.sort((a, b) => String(b.doc_date || '').localeCompare(String(a.doc_date || '')));
  acquisti.sort((a, b) => String(b.doc_date || '').localeCompare(String(a.doc_date || '')));

  const tokenizeForDdtFtaMatch = (s) => String(s || '')
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !/^(rif|colore|scelta|mm|parquet|ingegnerizzato|strati|spazzolato|microbisellato|trasporto)$/i.test(w));

  const usedFtaProductKeys = new Set();
  const ddtDettaglioValued = (c.ddt_dettaglio || []).map(d => {
    let changed = false;
    const rows = (d.rows || []).map(r => {
      if ((Number(r.unit_price) || 0) > 0 || r.source !== 'Non in listino') return r;
      const rQty = Number(r.qty) || 0;
      const rTokens = tokenizeForDdtFtaMatch(r.description);
      if (rTokens.length === 0) return r;

      let best = null;
      let bestScore = 0;
      for (const f of matchedFtaEntries) {
        const segs = parseFtaRowSegments(f);
        segs.forEach((seg, sIdx) => {
          seg.products.forEach((p, pIdx) => {
            const pPrice = Number(p.price) || 0;
            const pQty = Number(p.qty) || 0;
            if (pPrice <= 0) return;
            const pTokens = new Set(tokenizeForDdtFtaMatch(p.description));
            const shared = rTokens.filter(t => pTokens.has(t)).length;
            const qtyMatch = rQty > 0 && pQty > 0 && Math.abs(rQty - pQty) <= 0.05;
            if ((qtyMatch && shared >= 2) || shared >= 3) {
              const score = shared + (qtyMatch ? 5 : 0);
              if (score > bestScore) {
                bestScore = score;
                best = { price: pPrice, docNumber: f.docNumber, supplier: f.supplier, key: `${f.id}:${sIdx}:${pIdx}` };
              }
            }
          });
        });
      }
      if (!best) return r;
      usedFtaProductKeys.add(best.key);
      changed = true;
      return {
        ...r,
        unit_price: r2(best.price),
        total: r2(rQty * best.price),
        source: `FTA ${best.docNumber} (${best.supplier})`
      };
    });
    if (!changed) return d;
    return {
      ...d,
      rows,
      total_estimated: r2(rows.reduce((s, r) => s + (Number(r.total) || 0), 0))
    };
  });

  // Raccoglie eventuali voci accessorie/extra presenti nelle FTA abbinate (es. TRASPORTO) non ancora aggiunte manualmente
  const manualAcqKeys = new Set(
    (c.manual_entries || [])
      .filter(m => m.side === 'acquisto')
      .map(m => `${String(m.doc_number || '').trim()}::${String(m.description || '').toLowerCase().trim()}`)
  );
  const acquistiByFtaId = new Map();
  for (const a of acquisti) {
    if (a.tipo === 'FTA' && a.id) {
      acquistiByFtaId.set(String(a.id), Number(a.amount) || 0);
    }
  }

  const ftaExtraSuggestions = [];
  for (const f of matchedFtaEntries) {
    const segs = parseFtaRowSegments(f);
    const matchingSegIndices = [];
    if (segs.length <= 1) {
      if (segs.length === 1) matchingSegIndices.push(0);
    } else {
      segs.forEach((seg, sIdx) => {
        const segTxt = [seg.rif, seg.ddt_number, ...seg.products.map(p => p.description)].filter(Boolean).join(' ');
        if ((codeRx && codeRx.test(segTxt)) || matchClientNameOrderIndependent(c.cliente, { contact_name: '', dest_company: '', reference: segTxt })) {
          matchingSegIndices.push(sIdx);
        }
      });
    }

    // Se l'importo gia' contabilizzato in acquisti per questa FTA copre gia' tutte le righe dei segmenti abbinati, non proporre doppioni
    const bookedFtaAmt = acquistiByFtaId.get(`FTA-${f.id}`) || 0;
    const matchedSegsNetSum = matchingSegIndices.reduce((acc, sIdx) =>
      acc + segs[sIdx].products.reduce((pa, p) => pa + (Number(p.total) || (Number(p.qty || 0) * Number(p.price || 0))), 0), 0);
    if (bookedFtaAmt > 0 && matchedSegsNetSum > 0 && bookedFtaAmt >= matchedSegsNetSum - 0.5) {
      continue;
    }

    for (const sIdx of matchingSegIndices) {
      const seg = segs[sIdx];
      seg.products.forEach((p, pIdx) => {
        const key = `${f.id}:${sIdx}:${pIdx}`;
        if (usedFtaProductKeys.has(key)) return;
        const pTotal = Number(p.total) || (Number(p.qty || 0) * Number(p.price || 0));
        if (pTotal <= 0) return;
        // Esclude righe che corrispondono gia' a righe DDT valorizzate
        const pTokens = tokenizeForDdtFtaMatch(p.description);
        const alreadyInDdt = ddtDettaglioValued.some(d => (d.rows || []).some(r => {
          const rQty = Number(r.qty) || 0;
          const pQty = Number(p.qty) || 0;
          const rToks = new Set(tokenizeForDdtFtaMatch(r.description));
          const shared = pTokens.filter(t => rToks.has(t)).length;
          return (rQty > 0 && pQty > 0 && Math.abs(rQty - pQty) <= 0.05 && shared >= 2) || shared >= 3;
        }));
        if (alreadyInDdt) return;
        const manKey = `${String(f.docNumber || '').trim()}::${String(p.description || '').toLowerCase().trim()}`;
        if (manualAcqKeys.has(manKey)) return;
        ftaExtraSuggestions.push({
          fta_id: f.id,
          doc_number: String(f.docNumber || ''),
          doc_date: String(f.docDate || ''),
          partner: f.supplier && f.supplier !== '-' ? f.supplier : '',
          description: p.description,
          qty: p.qty,
          price: p.price,
          amount: r2(pTotal),
          tipo: /trasport|spediz|consegna|imball/i.test(p.description) ? 'Trasporto / Altro' : 'Materiale Manuale'
        });
      });
    }
  }

  // Rileva materiali prelevati da magazzino (DDT) con costo > 0 non coperti da alcuna FTA abbinata e non ancora aggiunti manualmente
  const ddtWarehouseSuggestions = [];
  for (const d of ddtDettaglioValued) {
    for (const r of (d.rows || [])) {
      const rTot = Number(r.total) || 0;
      if (rTot <= 0) continue;
      if (String(r.source || '').startsWith('FTA ')) continue;
      const rQty = Number(r.qty) || 0;
      const rTokens = tokenizeForDdtFtaMatch(r.description);
      const coveredByFta = matchedFtaEntries.some(f =>
        parseFtaRowSegments(f).some(seg =>
          seg.products.some(p => {
            const pTokens = new Set(tokenizeForDdtFtaMatch(p.description));
            const shared = rTokens.filter(t => pTokens.has(t)).length;
            const pQty = Number(p.qty) || 0;
            return (rQty > 0 && pQty > 0 && Math.abs(rQty - pQty) <= 0.05 && shared >= 2) || shared >= 3;
          })
        )
      );
      if (coveredByFta) continue;
      const ddtDocNum = `DDT ${d.doc_number || ''}`.trim();
      const descWithQty = `${r.description} (${r.qty} ${r.uom || ''})`.trim();
      const alreadyManual = (c.manual_entries || []).some(m =>
        m.side === 'acquisto' &&
        (String(m.description || '').toLowerCase().includes(String(r.description || '').toLowerCase().slice(0, 24)) ||
         (String(m.doc_number || '').trim() === ddtDocNum && Math.abs((Number(m.amount) || 0) - rTot) < 0.05))
      );
      if (alreadyManual) continue;
      ddtWarehouseSuggestions.push({
        doc_number: ddtDocNum,
        doc_date: d.doc_date || '',
        partner: 'Magazzino Interno',
        description: descWithQty,
        raw_description: r.description,
        qty: r.qty,
        uom: r.uom || '',
        unit_price: r.unit_price,
        amount: r2(rTot),
        source: r.source || 'Magazzino',
        tipo: 'Materiale Manuale'
      });
    }
  }

  const cleanCantiere = { ...c };
  delete cleanCantiere._detail_docs;
  cleanCantiere.fta_totale_live = ftaTotale;

  return {
    ok: true,
    fta_source: ftaSource,
    cantiere: cleanCantiere,
    vendite,
    acquisti,
    ddt_dettaglio: ddtDettaglioValued,
    fta_extra_suggestions: ftaExtraSuggestions,
    ddt_warehouse_suggestions: ddtWarehouseSuggestions,
    excluded_docs: c.excluded_docs || []
  };
}

/**
 * Elenca le righe DDT "Non in listino" (senza codice o con codice non censito)
 * appartenenti ESCLUSIVAMENTE a commesse/cantieri attivi (escluso storico).
 */
export function listUnmappedActiveDdtRows(user, config = {}) {
  const res = computeMarginalitaAndCashflow({ limit: 500, includeStoricoAi: false }, user, config);
  const pillar = readPillarStore(config);
  const grouped = new Map();

  for (const c of (res.cantieri || [])) {
    if (String(c.stato_sal || '').toUpperCase() === 'STORICO') continue;
    for (const d of (c.ddt_dettaglio || [])) {
      for (const r of (d.rows || [])) {
        if (r.source !== 'Non in listino') continue;
        const rawCode = String(r.code || '').trim();
        const rawDesc = String(r.description || '').trim();
        const key = buildDdtAliasKey(rawCode, rawDesc);
        if (!key) continue;
        if (!grouped.has(key)) {
          grouped.set(key, {
            key,
            raw_code: rawCode,
            raw_description: rawDesc,
            uom: r.uom || '',
            total_qty: 0,
            occurrences: 0,
            commesse: [],
            ddt_numbers: []
          });
        }
        const entry = grouped.get(key);
        entry.total_qty = Math.round((entry.total_qty + (Number(r.qty) || 0)) * 100) / 100;
        entry.occurrences++;
        const codeLabel = c.codice || c.titolo || c.id;
        if (codeLabel && !entry.commesse.includes(codeLabel)) entry.commesse.push(codeLabel);
        const ddtLabel = `${d.doc_number || ''} (${c.codice || c.cliente || ''})`.trim();
        if (ddtLabel && !entry.ddt_numbers.includes(ddtLabel)) entry.ddt_numbers.push(ddtLabel);
      }
    }
  }

  const unmapped = [...grouped.values()].sort((a, b) => b.occurrences - a.occurrences || a.raw_description.localeCompare(b.raw_description));
  const aliases = Object.values(pillar.ddt_product_aliases || {})
    .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));

  return { ok: true, unmapped, aliases };
}

export function getExistingDocAttributionTotal(docId, giobbyId, excludeCantiereId, config) {
  const crusData = loadCruscottoStore(config) || { commesse: [], giobbyDocs: [] };
  const docMap = new Map((crusData.giobbyDocs || []).map(d => [String(d.id), d]));
  const docByGid = new Map((crusData.giobbyDocs || []).filter(d => d.giobby_id).map(d => [String(d.giobby_id), d]));
  let total = 0;
  for (const cm of (crusData.commesse || [])) {
    if (String(cm.id) === String(excludeCantiereId)) continue;
    for (const l of (cm.docs || [])) {
      if (l.link_status === 'rejected') continue;
      // Considera tutte le associazioni attive (manuali e automatiche certe: esclude solo auto_score incerte)
      if (String(l.link_source || '').toLowerCase() === 'auto_score') continue;
      const lid = String(l.doc_id || l.id || '');
      if ((docId && lid === String(docId)) || (giobbyId && lid === String(giobbyId))) {
        const d = docMap.get(lid) || docByGid.get(lid);
        total += d ? sumDocAmount(d) : 0;
      }
    }
  }
  return Math.round(total * 100) / 100;
}

export function searchGiobbyDocsForAssociation({ query = '', docType = '', includePre2026 = false, onlyUnlinked = false, limit = 40 } = {}, user = {}, config = {}) {
  const crusData = loadCruscottoStore(config) || { commesse: [], giobbyDocs: [] };
  const pillar = readPillarStore(config);
  const hubAssocs = Array.isArray(pillar.hub_doc_associations) ? pillar.hub_doc_associations.filter(a => a.status === 'active') : [];
  const isAdmin = user?.role === 'ADMIN';
  const authSedi = new Set((user?.authorizedSedi || ['romagna']).map(s => String(s).toLowerCase()));
  const agentName = String(user?.user || '').toLowerCase().trim();

  // Mappa associazioni esistenti per documento + controllo ownership agente
  const linksByDoc = new Map();
  const ownCommessaIds = new Set();
  const ownClientTokens = [];
  for (const cm of (crusData.commesse || [])) {
    const cmAgent = String(cm.agent_name || '').toLowerCase().trim();
    const isMine = isAdmin || (agentName && cmAgent && (cmAgent.includes(agentName) || agentName.includes(cmAgent)));
    if (isMine) {
      ownCommessaIds.add(String(cm.id));
      if (cm.client_name) ownClientTokens.push(String(cm.client_name).toLowerCase().trim());
    }
    for (const l of (cm.docs || [])) {
      if (l.link_status === 'rejected') continue;
      const lid = String(l.doc_id || l.id || '');
      if (!lid) continue;
      if (!linksByDoc.has(lid)) linksByDoc.set(lid, []);
      linksByDoc.get(lid).push({
        commessa_id: cm.id,
        codice: cm.quote_code || '',
        cliente: cm.client_name || '',
        agent_name: cm.agent_name || '',
        link_source: l.link_source || 'auto',
        amount: null
      });
    }
  }
  for (const ha of hubAssocs) {
    for (const k of [ha.doc_id, ha.giobby_id].filter(Boolean).map(String)) {
      if (!linksByDoc.has(k)) linksByDoc.set(k, []);
      linksByDoc.get(k).push({
        commessa_id: ha.cantiere_id,
        codice: ha.cantiere_id,
        cliente: ha.partner || '',
        agent_name: ha.author || '',
        link_source: ha.source || 'manual_hub',
        amount: ha.attributed_amount
      });
    }
  }

  // Costruisci pool documenti da giobbyDocs + eventuale cache FTA live
  const allDocsMap = new Map();
  for (const d of (crusData.giobbyDocs || [])) {
    if (d?.id) allDocsMap.set(String(d.id), d);
  }
  try {
    const lcPath = path.join(APP_ROOT, 'data', 'giobby_live_cache.json');
    if (fs.existsSync(lcPath)) {
      const lc = readGiobbyLiveSliceCached(lcPath);
      for (const [k, v] of Object.entries(lc?.lists || {})) {
        if (!k.endsWith(':FTA') || !Array.isArray(v?.items)) continue;
        const sede = k.split(':')[0] || 'romagna';
        for (const it of v.items) {
          const gid = String(it?.id || '').trim();
          if (!gid) continue;
          const dt = String(it.docTypeDescShort || 'FTA').trim().toUpperCase();
          const synthId = `DOC-${dt}-${gid}`;
          if (allDocsMap.has(synthId)) continue;
          const dStr = typeof it.docDate === 'number' ? new Date(it.docDate).toISOString().slice(0, 10) : String(it.docDate || '').slice(0, 10);
          allDocsMap.set(synthId, {
            id: synthId,
            giobby_id: gid,
            sede_code: sede,
            doc_type: dt,
            doc_number: String(it.docNumber || it.number || gid),
            doc_date: dStr,
            contact_name: String(it.contactName || it.supplierName || it.companyName || '').trim(),
            reference: String(it.reference || it.note || '').trim(),
            taxable_amount: it.taxableAmount != null ? Number(it.taxableAmount) : null,
            total_amount: Number(it.totalAmount ?? it.taxableAmount ?? 0) || 0
          });
        }
      }
    }
  } catch {}

  const qTerms = String(query || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
  const dtFilter = String(docType || '').toUpperCase().trim();
  const out = [];

  for (const d of allDocsMap.values()) {
    const sede = String(d.sede_code || 'romagna').toLowerCase();
    if (!isAdmin && !authSedi.has(sede)) continue;
    const dDate = String(d.doc_date || '').slice(0, 10);
    if (!includePre2026 && dDate && dDate < '2026-01-01') continue;
    const dt = String(d.doc_type || '').toUpperCase();
    if (dtFilter && dt !== dtFilter) continue;

    const existing = [
      ...(linksByDoc.get(String(d.id)) || []),
      ...(d.giobby_id ? (linksByDoc.get(String(d.giobby_id)) || []) : [])
    ];
    if (onlyUnlinked && existing.length > 0) continue;

    // Segregazione agente: se il documento è collegato ad almeno una commessa di un altro agente, NON esporlo
    if (!isAdmin) {
      const hasOtherAgentLink = existing.some(ex => !ownCommessaIds.has(String(ex.commessa_id)));
      if (hasOtherAgentLink) continue;
      if (existing.length === 0) {
        const contactLow = String(d.contact_name || '').toLowerCase();
        const refLow = String(d.reference || '').toLowerCase();
        const matchesOwnClient = ownClientTokens.some(cn => cn.length >= 4 && (contactLow.includes(cn) || refLow.includes(cn)));
        if (!matchesOwnClient && !refLow.includes(agentName)) continue;
      }
    }

    if (qTerms.length > 0) {
      const hay = `${d.doc_number || ''} ${d.doc_type || ''} ${d.doc_date || ''} ${d.contact_name || ''} ${d.reference || ''}`.toLowerCase();
      if (!qTerms.every(t => hay.includes(t))) continue;
    }

    const totalAmt = Math.round(Math.abs(Number(d.total_amount ?? d.total ?? 0)) * 100) / 100;
    const taxableAmt = d.taxable_amount != null ? Math.round(Math.abs(Number(d.taxable_amount)) * 100) / 100 : null;
    const attributedSum = Math.round(existing.reduce((s, ex) => s + (ex.amount != null ? Number(ex.amount) : totalAmt), 0) * 100) / 100;

    out.push({
      doc_id: d.id,
      giobby_id: d.giobby_id || '',
      sede_code: sede,
      doc_type: dt,
      doc_number: d.doc_number || '',
      doc_date: dDate,
      contact_name: d.contact_name || '',
      reference: d.reference || '',
      taxable_amount: taxableAmt,
      total_amount: totalAmt,
      remaining_amount: Math.max(0, Math.round((totalAmt - attributedSum) * 100) / 100),
      existing_associations: existing
    });
  }

  out.sort((a, b) => String(b.doc_date || '').localeCompare(String(a.doc_date || '')));
  const max = Math.min(Math.max(Number(limit) || 40, 1), 150);
  return { ok: true, total: out.length, documents: out.slice(0, max) };
}
