/**
 * Verifica completa Battiscopa & Fornitore "Spada e Gardini":
 * Incrocia ODA (OF) -> Entrate Merce (EM) -> Fatture Acquisto (FTA Spada e Gardini, per singolo DDT/riferimento)
 * con Commesse Genesy/OC, DDT di uscita al cliente (distinguendo DDT battiscopa da DDT solo pavimento),
 * Fatture di Saldo ai clienti (FTV con INTSAL / ESTSAL) e Verifica Fisica Magazzino (17/12/2026).
 */
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './env.js';
import { readJsonCached, readGiobbyLiveSliceCached } from './safe-json.js';
import { isCommessaVisibleToUser } from './auth.js';
import { loadCruscottoStore } from './connectors/cruscotto.js';
import { buildGiobbyDocUrl, parseFtaRowSegments, parseRefClientAndCode } from './connectors/giobby-live.js';
import { SALDO_CODES, extractFtvBillingCodes, normalizeFtvPaymentState, getStoricoAiList } from './storico-ai.js';
import { getVerificheMagazzino } from './magazzino-commesse-reali.js';

const yieldLoop = () => new Promise(resolve => setImmediate(resolve));
const up = v => String(v || '').toUpperCase().trim();
const low = v => String(v || '').toLowerCase().trim();
const round2 = n => Math.round((Number(n) || 0) * 100) / 100;

function toIsoDate(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const it = s.match(/^(\d{2})[./](\d{2})[./](\d{2,4})/);
  if (it) {
    const yr = it[3].length === 2 ? `20${it[3]}` : it[3];
    return `${yr}-${it[2]}-${it[1]}`;
  }
  return '';
}

const BATT_ROW_RX = /\b(battiscop\w*|batt\.|batt\s|bt\b|zoccolin\w*)\b/i;
const SPADA_RX = /spada\s*(?:e|&)\s*gardini|\bspada\b/i;
const OTHER_BATT_SUP_RX = /antico\s+filo|artinfissi\s+petrini/i;
const SCORTA_REF_RX = /^(?:magazzino|magaz\.?|scorta|stock|campion[ei]|esposizion[ei])$|\b(?:per\s+magazzino|scorta\s+magazzino)\b/i;

const NAME_STOP = new Set([
  'rif', 'riferimento', 'srl', 'srls', 'snc', 'sas', 'spa', 'scarl', 'ditta', 'impresa',
  'di', 'de', 'del', 'della', 'dello', 'dei', 'degli', 'da', 'la', 'le', 'il', 'lo', 'e', 'ed',
  'batt', 'battiscopa', 'bt', 'aggiunta', 'agg', 'integr', 'integrazione', 'sost', 'sostituzione', 'nuovo', 'compl',
  'edo', 'giac', 'fra', 'dan', 'ful', 'bis', 'bea', 'fil', 'mon', 'rus', 'bo', 'rom'
]);

function cleanPersonTokens(raw) {
  // Rimuove suffissi agente dopo "/" tipo "/EDO", "/GIAC", "/BIS"
  const stripped = String(raw || '')
    .replace(/\/\s*(?:edo|giac|fra|dan|ful|bis|bea|fil|mon|rus)\b/gi, ' ')
    .replace(/\bBO-([A-Z0-9]{4})\b/gi, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ');
  return stripped
    .split(/\s+/)
    .filter(t => t.length >= 2 && !NAME_STOP.has(t) && !/^\d+$/.test(t) && !/^(?=[a-z0-9]*[a-z])(?=[a-z0-9]*\d)[a-z0-9]{4}$/.test(t));
}

function buildSortedNameKey(raw) {
  const toks = [...new Set(cleanPersonTokens(raw))];
  return toks.sort().join(' ');
}

function extractExplicitCode(text, validCodesSet = null) {
  const s = String(text || '').toUpperCase();
  const boMatch = s.match(/\bBO-([A-Z0-9]{4})\b/);
  if (boMatch && (!validCodesSet || validCodesSet.has(boMatch[1]))) return boMatch[1];
  const ocMatch = s.match(/\b(OC-\d{2,5})\b/);
  if (ocMatch && (!validCodesSet || validCodesSet.has(ocMatch[1]))) return ocMatch[1];
  if (validCodesSet) {
    const all4 = s.match(/\b[A-Z0-9]{4}\b/g) || [];
    for (const m of all4) {
      if (/^(?:202\d|19\d\d|RAL\d|A\d00)$/.test(m)) continue;
      if (validCodesSet.has(m)) return m;
    }
  }
  const matches = s.match(/\b(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{4}\b/g) || [];
  for (const m of matches) {
    if (/^(?:202\d|19\d\d|RAL\d|A\d00)$/.test(m)) continue;
    if (!validCodesSet || validCodesSet.has(m)) return m;
  }
  return validCodesSet ? '' : (matches[0] || '');
}

function extractOdaOdvRefsFromRows(rows = []) {
  const odaNums = [];
  const odvNums = [];
  for (const r of (rows || [])) {
    const d = String(r?.description || r?.d || '');
    const mOda = d.match(/Riferimento\s+a\s+ODA\s+N\.\s*([A-Za-z0-9/_.-]+)/i);
    if (mOda) odaNums.push(mOda[1].trim());
    const mOdv = d.match(/Riferimento\s+a\s+ODV\s+N\.\s*([A-Za-z0-9/_.-]+)/i);
    if (mOdv) odvNums.push(mOdv[1].trim());
  }
  return { odaNums, odvNums };
}

function extractNumericPrefix(docNum) {
  const m = String(docNum || '').trim().match(/^0*(\d{1,6})/);
  return m ? m[1] : '';
}

export async function verifyBattiscopaSpadaGardiniAsync(
  { minYear = '2025', includeOtherBattSuppliers = true, query = '' } = {},
  user = {},
  config = {}
) {
  const minDate = `${/^\d{4}$/.test(String(minYear)) ? minYear : '2025'}-01-01`;
  const store = loadCruscottoStore(config) || { commesse: [], giobbyDocs: [] };
  const commesse = Array.isArray(store.commesse) ? store.commesse : [];
  const giobbyDocs = Array.isArray(store.giobbyDocs) ? store.giobbyDocs : [];

  // Verifica fisica 17/12/2026
  const verifiche = getVerificheMagazzino(config);
  const latestSession = (verifiche.sessions || []).slice().sort((a, b) => String(b.date).localeCompare(String(a.date)))[0] || null;
  const foglioByCode = new Map();
  const foglioByName = new Map();
  for (const it of (latestSession?.items || [])) {
    for (const c of (it.codici || [])) foglioByCode.set(up(c), it);
    const nk = buildSortedNameKey(it.cliente || it.voce);
    if (nk) foglioByName.set(nk, it);
  }

  // Storico AI (per eventuale saldo archiviato o storico magazzino manuale)
  const storicoByCode = new Map();
  for (const st of getStoricoAiList(config)) {
    const k = up(st?.quote_code || st?.commessa_key);
    if (k) storicoByCode.set(k, st);
  }

  // Indici commesse
  const commessaByCode = new Map();
  const commessaByDocId = new Map();
  const commessaByOcNum = new Map(); // num -> [{ cm, year }]
  const commessaByOfNum = new Map(); // num -> [{ cm, year }]
  const commesseByNameKey = new Map();
  const commesseTokenList = [];

  const pushNumYear = (map, num, cm, dateStr) => {
    const k = String(num || '').trim();
    if (!k || !cm) return;
    const yr = toIsoDate(dateStr).slice(0, 4) || toIsoDate(cm.quote_date).slice(0, 4) || '';
    if (!map.has(k)) map.set(k, []);
    const arr = map.get(k);
    if (!arr.some(x => x.cm === cm && x.year === yr)) arr.push({ cm, year: yr });
  };
  const pickByYear = (map, num, refDate) => {
    const arr = map.get(String(num || '').trim());
    if (!arr || arr.length === 0) return null;
    if (arr.length === 1) return arr[0].cm;
    const refYr = String(refDate || '').slice(0, 4);
    if (refYr) {
      const exact = arr.find(x => x.year === refYr);
      if (exact) return exact.cm;
      const prev = arr.filter(x => x.year && x.year <= refYr).sort((a, b) => b.year.localeCompare(a.year))[0];
      if (prev) return prev.cm;
    }
    return arr[arr.length - 1].cm;
  };

  for (const cm of commesse) {
    if (!cm) continue;
    const code = up(cm.quote_code);
    if (code) commessaByCode.set(code, cm);
    const nk = buildSortedNameKey(cm.client_name);
    if (nk) {
      if (!commesseByNameKey.has(nk)) commesseByNameKey.set(nk, []);
      commesseByNameKey.get(nk).push(cm);
    }
    const docRefsTxt = (cm.docs || []).map(d => d?.reference || '').join(' ');
    const toks = cleanPersonTokens(`${cm.client_name || ''} ${cm.genesy_reference || ''} ${docRefsTxt}`);
    if (toks.length > 0) commesseTokenList.push({ cm, code, toks: new Set(toks), tokArr: [...new Set(toks)] });

    for (const d of (cm.docs || [])) {
      if (d?.link_status === 'rejected') continue;
      for (const rawId of [d?.id, d?.doc_id, d?.giobby_id]) {
        if (rawId) commessaByDocId.set(`${up(d.doc_type)}:${rawId}`, cm);
      }
      if (up(d.doc_type) === 'OC' && d.doc_number) pushNumYear(commessaByOcNum, d.doc_number, cm, d.doc_date);
      if (up(d.doc_type) === 'OF' && d.doc_number) pushNumYear(commessaByOfNum, d.doc_number, cm, d.doc_date);
    }
  }

  // Indicizza anche OC da giobbyDocs per numero ODV + anno
  for (const d of giobbyDocs) {
    if (up(d.doc_type) !== 'OC') continue;
    const num = String(d.doc_number || '').trim();
    if (!num) continue;
    const code = extractExplicitCode(d.reference || '', commessaByCode);
    const cm = code ? commessaByCode.get(code) : null;
    if (cm) pushNumYear(commessaByOcNum, num, cm, d.doc_date);
  }

  const validCodesSet = new Set(commessaByCode.keys());

  function resolveCommessa({ doc = null, text = '', odaNums = [], odvNums = [], refDate = '', allowMultiCandFallback = true } = {}) {
    if (doc) {
      const dt = up(doc.doc_type);
      for (const id of [doc.id, doc.doc_id, doc.giobby_id]) {
        if (id && commessaByDocId.has(`${dt}:${id}`)) {
          return { cm: commessaByDocId.get(`${dt}:${id}`), method: 'Link documento Cruscotto' };
        }
      }
    }
    for (const odvN of odvNums) {
      const hit = pickByYear(commessaByOcNum, odvN, refDate);
      if (hit) return { cm: hit, method: `Rif. ODV N. ${odvN}` };
    }
    for (const odaN of odaNums) {
      const hit = pickByYear(commessaByOfNum, odaN, refDate);
      if (hit) return { cm: hit, method: `Rif. ODA N. ${odaN}` };
    }
    const expCode = extractExplicitCode(text, validCodesSet);
    if (expCode && commessaByCode.has(expCode)) {
      return { cm: commessaByCode.get(expCode), method: `Codice esplicito ${expCode}` };
    }
    const nk = buildSortedNameKey(text);
    if (nk && commesseByNameKey.has(nk)) {
      const cands = commesseByNameKey.get(nk);
      if (cands.length === 1) {
        return { cm: cands[0], method: 'Nome cliente esatto' };
      }
    }
    // Token subset / sub-cliente (es. "EDILMAX / BORTOLOTTI" -> G3XT, "EDILMAX / CIANFRONE" -> L3SI)
    const qToks = cleanPersonTokens(text);
    if (qToks.length >= 2 || (qToks.length === 1 && qToks[0].length >= 5 && qToks[0] !== 'edilmax')) {
      let best = null;
      let bestScore = 0;
      for (const item of commesseTokenList) {
        let shared = 0;
        for (const t of qToks) {
          if (item.toks.has(t)) shared++;
        }
        const nonEdilShared = qToks.filter(t => t !== 'edilmax' && item.toks.has(t)).length;
        const needed = qToks.includes('edilmax') ? 2 : (qToks.length === 1 ? 1 : 2);
        if (shared >= needed && (!qToks.includes('edilmax') || nonEdilShared >= 1)) {
          // Evita di agganciare una ditta multi-commessa se i token condivisi sono solo la ragione sociale generica
          const itemNk = buildSortedNameKey(item.cm.client_name);
          const sameCompanyCands = itemNk ? (commesseByNameKey.get(itemNk) || []) : [];
          if (sameCompanyCands.length > 1) {
            const companyToks = new Set(cleanPersonTokens(item.cm.client_name));
            const subClientShared = qToks.filter(t => !companyToks.has(t) && item.toks.has(t)).length;
            if (subClientShared === 0 && !allowMultiCandFallback) continue;
          }
          let score = shared * 10 + nonEdilShared * 5 - Math.min(5, Math.abs(item.tokArr.length - qToks.length));
          if (refDate && item.cm.quote_date && toIsoDate(item.cm.quote_date) <= refDate) score += 3;
          if (score > bestScore) {
            bestScore = score;
            best = item.cm;
          }
        }
      }
      if (best) return { cm: best, method: 'Proposta per nominativo/riferimento' };
    }
    if (allowMultiCandFallback && nk && commesseByNameKey.has(nk)) {
      const cands = commesseByNameKey.get(nk);
      const picked = pickBestCommessaByDate(cands, refDate);
      if (picked) return { cm: picked, method: 'Nome cliente (più commesse omonime, data più vicina)' };
    }
    return { cm: null, rawCode: expCode || '', method: expCode ? `Codice ${expCode} non in Cruscotto` : 'Non associato' };
  }

  function pickBestCommessaByDate(cands, refDate) {
    if (!cands || cands.length <= 1) return cands?.[0] || null;
    if (!refDate) return cands.slice().sort((a, b) => toIsoDate(b.quote_date).localeCompare(toIsoDate(a.quote_date)))[0];
    const before = cands
      .filter(c => !c.quote_date || toIsoDate(c.quote_date) <= refDate)
      .sort((a, b) => toIsoDate(b.quote_date).localeCompare(toIsoDate(a.quote_date)));
    return before[0] || cands[0];
  }

  await yieldLoop();

  // Indice DDT uscita clienti e FTV (fatture di saldo / acconto) per commessa e per nome cliente
  const ddtByCode = new Map();
  const ddtByName = new Map();
  const ftvByCode = new Map();
  const ftvByName = new Map();

  const pushMap = (map, key, val) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(val);
  };

  for (const d of giobbyDocs) {
    const dt = up(d.doc_type);
    if (dt !== 'DDT' && dt !== 'FTV') continue;
    const dDate = toIsoDate(d.doc_date);
    const { odvNums } = extractOdaOdvRefsFromRows(d.rows || []);
    const { cm } = resolveCommessa({
      doc: d,
      text: `${d.reference || ''} ${d.contact_name || ''}`,
      odvNums,
      refDate: dDate,
      allowMultiCandFallback: false
    });
    const code = up(cm?.quote_code || extractExplicitCode(d.reference || '', validCodesSet));
    const nk = buildSortedNameKey(cm?.client_name || d.contact_name || d.reference || '');

    if (dt === 'DDT') {
      const rowsTxt = (d.rows || []).map(r => `${r.code || ''} ${r.description || ''}`).join(' ');
      const hasBattRow = BATT_ROW_RX.test(`${d.reference || ''} ${rowsTxt}`);
      const ddtObj = {
        number: String(d.doc_number || '-'),
        date: dDate,
        has_batt: hasBattRow,
        reference: String(d.reference || ''),
        contact: String(d.contact_name || ''),
        giobby_url: buildGiobbyDocUrl('DDT', d.giobby_id || d.id)
      };
      if (code) pushMap(ddtByCode, code, ddtObj);
      if (nk) pushMap(ddtByName, nk, ddtObj);
    } else if (dt === 'FTV') {
      const billingCodes = extractFtvBillingCodes(d);
      const saldoCodes = billingCodes.filter(c => SALDO_CODES.has(c));
      const rowTxt = (d.rows || []).map(r => `${r.code || ''} ${r.description || ''}`).join(' ');
      const hasSaldoWord = saldoCodes.length > 0 || Boolean(d.has_intsal) || /\b(intsal|estsal|saldo)\b/i.test(`${d.reference || ''} ${rowTxt}`);
      const payState = normalizeFtvPaymentState(d.doc_status);
      const ftvObj = {
        number: String(d.doc_number || '-'),
        date: dDate,
        amount: round2(d.total_amount),
        pay_state: payState,
        billing_codes: billingCodes,
        saldo_codes: saldoCodes,
        is_saldo: hasSaldoWord,
        giobby_url: buildGiobbyDocUrl('FTV', d.giobby_id || d.id)
      };
      if (code) pushMap(ftvByCode, code, ftvObj);
      if (nk) pushMap(ftvByName, nk, ftvObj);
    }
  }

  await yieldLoop();

  // 1. Raccogli OF e EM di Spada e Gardini (+ altri fornitori battiscopa materiali se richiesto, escludendo fatture/servizi di posa!)
  const isTargetSupplier = (sup, rowsTxt = '', refTxt = '', docType = 'OF') => {
    if (SPADA_RX.test(sup)) return { ok: true, isSpada: true };
    if (!includeOtherBattSuppliers) return { ok: false, isSpada: false };
    if (OTHER_BATT_SUP_RX.test(sup)) return { ok: true, isSpada: false };
    // Per le FTA includiamo solo i fornitori dedicati di battiscopa (Spada e Gardini, Antico Filò, Artinfissi Petrini) per non tirare dentro fatture posatori!
    if (docType === 'FTA') return { ok: false, isSpada: false };
    // Per OF/EM di altri fornitori di legno: includiamo solo se il documento è specificamente un ordine/entrata di battiscopa (non misto pavimento/colla e non posa/lavorazione)
    if (
      BATT_ROW_RX.test(rowsTxt) &&
      !/\b(posa|posator\w*|manodopera|montaggio|levigatur\w*|lamatur\w*|paviment\w*|parquet|spc|colla|primer|materassin\w*)\b/i.test(rowsTxt)
    ) {
      return { ok: true, isSpada: false };
    }
    return { ok: false, isSpada: false };
  };

  const spadaOfs = [];
  const spadaOfByNum = new Map();
  const spadaEms = [];
  const spadaEmByNumPrefix = new Map();

  for (const d of giobbyDocs) {
    const dt = up(d.doc_type);
    if (dt !== 'OF' && dt !== 'EM') continue;
    const dDate = toIsoDate(d.doc_date);
    if (dDate && dDate < minDate) continue;
    const sup = String(d.contact_name || '').trim();
    const rowsTxt = (d.rows || []).map(r => `${r.code || ''} ${r.description || ''}`).join(' ');
    const supCheck = isTargetSupplier(sup, rowsTxt, d.reference || '', dt);
    if (!supCheck.ok) continue;

    const { odaNums, odvNums } = extractOdaOdvRefsFromRows(d.rows || []);
    const battRows = (d.rows || []).filter(r => !/Riferimento\s+a\s+OD[AV]/i.test(r?.description || ''));
    const totMl = round2(battRows.reduce((s, r) => s + (Number(r?.qty) || 0), 0));
    const descPreview = battRows.map(r => r?.description || '').filter(Boolean).join(' · ').slice(0, 140);
    // Priorità al codice esplicito nel reference (evita che un EM/OF condiviso ereditato in cm.docs finisca sulla commessa sbagliata)
    const expInRef = extractExplicitCode(d.reference || '', validCodesSet);
    const res = expInRef && commessaByCode.has(expInRef)
      ? { cm: commessaByCode.get(expInRef), method: `Codice esplicito ${expInRef}` }
      : resolveCommessa({
          doc: d,
          text: `${d.reference || ''} ${battRows.map(r => r?.code || '').join(' ')}`,
          odaNums,
          odvNums,
          refDate: dDate
        });
    // Arricchisce l'indice token della commessa coi riferimenti sub-cliente di OF/EM (es. "edilmax bortolotti - G3XT", "EDILMAX RIF CIANFRONE - L3SI")
    if (res.cm) {
      const extraToks = cleanPersonTokens(d.reference || '');
      if (extraToks.length > 0) {
        const tokEntry = commesseTokenList.find(x => x.cm === res.cm);
        if (tokEntry) {
          for (const t of extraToks) {
            if (!tokEntry.toks.has(t)) {
              tokEntry.toks.add(t);
              tokEntry.tokArr.push(t);
            }
          }
        }
      }
    }

    const entry = {
      doc: d,
      type: dt,
      number: String(d.doc_number || '-').trim(),
      num_prefix: extractNumericPrefix(d.doc_number),
      date: dDate,
      supplier: sup,
      is_spada: supCheck.isSpada,
      reference: String(d.reference || '').trim(),
      oda_refs: odaNums,
      odv_refs: odvNums,
      qty_ml: totMl,
      desc: descPreview,
      cm: res.cm,
      raw_code: res.rawCode || '',
      assoc_method: res.method,
      giobby_url: buildGiobbyDocUrl(dt, d.giobby_id || d.id)
    };

    if (dt === 'OF') {
      spadaOfs.push(entry);
      const yr = (entry.date || '').slice(0, 4);
      if (entry.number) {
        if (yr) spadaOfByNum.set(`${yr}:${entry.number}`, entry);
        if (!spadaOfByNum.has(entry.number)) spadaOfByNum.set(entry.number, entry);
      }
      if (entry.cm) pushNumYear(commessaByOfNum, entry.number, entry.cm, entry.date);
    } else {
      spadaEms.push(entry);
      if (entry.num_prefix && entry.is_spada) {
        const yr = (entry.date || '').slice(0, 4);
        if (yr) pushMap(spadaEmByNumPrefix, `${yr}:${entry.num_prefix}`, entry);
        pushMap(spadaEmByNumPrefix, entry.num_prefix, entry);
      }
    }
  }

  // Secondo passaggio su EM: se l'EM aveva "Riferimento a ODA N. X" e l'OF X dello stesso anno ha trovato la commessa, ereditala
  for (const em of spadaEms) {
    if (!em.cm && em.oda_refs.length > 0) {
      const yr = (em.date || '').slice(0, 4);
      for (const odaN of em.oda_refs) {
        const linkedOf = (yr && spadaOfByNum.get(`${yr}:${odaN}`)) || spadaOfByNum.get(odaN);
        if (linkedOf?.cm) {
          em.cm = linkedOf.cm;
          em.assoc_method = `Da ODA N. ${odaN} (${linkedOf.assoc_method})`;
          break;
        }
      }
    }
  }

  await yieldLoop();

  // 2. Raccogli Fatture di Acquisto (FTA) di Spada e Gardini (e altri fornitori battiscopa) e spacchetta i segmenti
  const refsPath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
  const liveCachePath = path.join(APP_ROOT, 'data', 'giobby_live_cache.json');
  const refsMap = fs.existsSync(refsPath) ? (readJsonCached(refsPath) || {}) : {};
  const liveFtaUrlById = new Map();
  if (fs.existsSync(liveCachePath)) {
    try {
      const lc = readGiobbyLiveSliceCached(liveCachePath);
      for (const [k, v] of Object.entries(lc?.lists || {})) {
        if (!k.endsWith(':FTA') || !Array.isArray(v?.items)) continue;
        for (const f of v.items) {
          if (f?.id) liveFtaUrlById.set(String(f.id), buildGiobbyDocUrl('FTA', f.id, f.idDocumentType || 8));
        }
      }
    } catch {}
  }

  const ftaSegments = [];
  for (const det of Object.values(refsMap)) {
    if (!det) continue;
    const fDate = toIsoDate(det.docDate);
    if (fDate && fDate < minDate) continue;
    const sup = String(det.supplier || '').trim();
    const supCheck = isTargetSupplier(sup, det.rowText || '', det.reference || '', 'FTA');
    if (!supCheck.ok) continue;

    const ftaUrl = liveFtaUrlById.get(String(det.id)) || buildGiobbyDocUrl('FTA', det.id, det.idDocumentType || 8);
    const parsedSegs = parseFtaRowSegments(det);
    const effectiveSegs = parsedSegs.length > 0
      ? parsedSegs
      : [{
          ddt_number: '',
          ddt_date: fDate,
          rif: det.reference || det.rowText || '',
          products: (det.rowDetails || []).map(r => ({
            description: r.d || r.description || '',
            qty: Number(r.q ?? r.qty) || 0,
            price: Number(r.p ?? r.price) || 0,
            total: r.t != null ? Number(r.t) : null
          }))
        }];

    for (const seg of effectiveSegs) {
      const segNet = round2((seg.products || []).reduce((acc, p) => {
        const t = p.total != null ? Number(p.total) : ((Number(p.qty) || 0) * (Number(p.price) || 0));
        return acc + (Number.isFinite(t) ? t : 0);
      }, 0));
      const segMl = round2((seg.products || []).reduce((acc, p) => acc + (Number(p.qty) || 0), 0));
      const prodDesc = (seg.products || []).map(p => p.description || '').filter(Boolean).join(' · ').slice(0, 140);
      if (segNet <= 0 && segMl <= 0 && !seg.rif) continue;
      // Salta righe puramente accessorie (bollo, trasporto, spese incasso) prive di riferimento cliente
      if (!seg.rif && /\b(bollo|trasporto|spese\s+di\s+incasso|riba|imballo|conai|arrotondament)\b/i.test(prodDesc)) continue;

      const ddtPrefix = extractNumericPrefix(seg.ddt_number);
      const ddtYr = (toIsoDate(seg.ddt_date) || fDate).slice(0, 4);
      const matchingEms = ddtPrefix && supCheck.isSpada
        ? (spadaEmByNumPrefix.get(`${ddtYr}:${ddtPrefix}`) || spadaEmByNumPrefix.get(ddtPrefix) || [])
        : [];

      let res = resolveCommessa({
        text: `${seg.rif || ''} ${det.reference || ''}`,
        refDate: toIsoDate(seg.ddt_date) || fDate
      });

      // Se l'EM corrispondente allo stesso DDT fornitore ha una sola commessa (o matcha per token), usa quella!
      let matchedEm = null;
      if (matchingEms.length === 1) {
        matchedEm = matchingEms[0];
        if (!res.cm && matchedEm.cm) {
          res = { cm: matchedEm.cm, method: `Da EM ${matchedEm.number} (DDT Spada ${seg.ddt_number})` };
        }
      } else if (matchingEms.length > 1) {
        const segKey = buildSortedNameKey(seg.rif);
        matchedEm = matchingEms.find(e =>
          (res.cm && e.cm && up(res.cm.quote_code) === up(e.cm.quote_code)) ||
          (segKey && buildSortedNameKey(e.reference).includes(segKey))
        ) || matchingEms[0];
        if (!res.cm && matchedEm?.cm && matchingEms.every(e => e.cm && up(e.cm.quote_code) === up(matchedEm.cm.quote_code))) {
          res = { cm: matchedEm.cm, method: `Da EM ${matchedEm.number}` };
        }
      }

      // Se l'EM corrispondente aveva reference generico ("EM N. 734 DEL ...") senza commessa né cliente, arricchiscila dal segmento FTA Spada!
      if (matchedEm && !matchedEm.cm && /^EM\s+N\./i.test(matchedEm.reference)) {
        if (res.cm) {
          matchedEm.cm = res.cm;
          matchedEm.assoc_method = `Da FTA Spada ${det.docNumber || det.id} DDT ${seg.ddt_number} (${res.method})`;
        } else if (seg.rif) {
          matchedEm.fta_inferred_rif = String(seg.rif).trim();
          matchedEm.assoc_method = `Nominativo da FTA Spada ${det.docNumber || det.id} DDT ${seg.ddt_number}`;
        }
      }

      ftaSegments.push({
        fta_id: String(det.id),
        fta_number: String(det.docNumber || det.id),
        fta_date: fDate,
        supplier: sup,
        is_spada: supCheck.isSpada,
        ddt_spada_num: String(seg.ddt_number || ''),
        ddt_spada_date: toIsoDate(seg.ddt_date) || fDate,
        rif: String(seg.rif || det.reference || '-').trim(),
        qty_ml: segMl,
        quota_net_eur: segNet > 0 ? segNet : round2(Number(det.netTotal || det.total) || 0),
        desc: prodDesc,
        matched_em: matchedEm,
        cm: res.cm,
        raw_code: res.rawCode || '',
        assoc_method: res.method,
        giobby_url: ftaUrl
      });
    }
  }

  await yieldLoop();

  // 3. Aggrega per Commessa / Cliente (Catena: ODA -> EM -> FTA Spada -> DDT Cliente -> FTV Saldo Cliente)
  const groups = new Map();

  function getGroup({ cm, rawCode, fallbackClient, isScorta = false, supplier = '', uniqueFallbackKey = '' }) {
    if (isScorta) {
      const k = `SCORTA:${up(fallbackClient || supplier || 'MAGAZZINO')}`;
      if (!groups.has(k)) {
        groups.set(k, {
          key: k,
          is_scorta: true,
          commessa: 'SCORTA',
          cliente: up(fallbackClient || 'SCORTA MAGAZZINO'),
          agente: '-',
          sede: 'ROMAGNA',
          cm: null,
          assoc_methods: new Set(['Scorta / Campione']),
          ofs: [],
          ems: [],
          ftas: []
        });
      }
      return groups.get(k);
    }

    const code = up(cm?.quote_code || rawCode);
    const cleanFb = String(fallbackClient || '').replace(/^(?:EM|ODA|ODV|FTV|FTA)\s+N\..*$/i, '').trim();
    const nameKey = buildSortedNameKey(cm?.client_name || cleanFb);
    const k = code
      ? `CODE:${code}`
      : (nameKey ? `NAME:${nameKey}` : `UNLINKED:${uniqueFallbackKey || up(fallbackClient || Math.random())}`);
    if (!groups.has(k)) {
      groups.set(k, {
        key: k,
        is_scorta: false,
        commessa: code || '-',
        cliente: up(cm?.client_name || fallbackClient || '-'),
        agente: String(cm?.agent_name || '-'),
        sede: up(cm?.sede_code || 'ROMAGNA'),
        cm: cm || null,
        assoc_methods: new Set(),
        ofs: [],
        ems: [],
        ftas: []
      });
    }
    const g = groups.get(k);
    if (!g.cm && cm) {
      g.cm = cm;
      g.cliente = up(cm.client_name || g.cliente);
      g.agente = String(cm.agent_name || g.agente);
      g.sede = up(cm.sede_code || g.sede);
    }
    return g;
  }

  const effectiveUser = user && user.role ? user : { role: 'ADMIN', user: 'ADMIN' };

  for (const o of spadaOfs) {
    if (o.cm && !isCommessaVisibleToUser(o.cm, effectiveUser)) continue;
    if (!o.cm && effectiveUser.role !== 'ADMIN') continue;
    const isScorta = !o.cm && SCORTA_REF_RX.test(o.reference);
    const g = getGroup({ cm: o.cm, rawCode: o.raw_code, fallbackClient: parseRefClientAndCode(o.reference).client || o.reference, isScorta, supplier: o.supplier, uniqueFallbackKey: `OF:${o.number}:${o.date}` });
    g.assoc_methods.add(o.assoc_method);
    g.ofs.push(o);
  }

  for (const e of spadaEms) {
    if (e.cm && !isCommessaVisibleToUser(e.cm, effectiveUser)) continue;
    if (!e.cm && effectiveUser.role !== 'ADMIN') continue;
    const effRef = e.fta_inferred_rif || e.reference;
    const isScorta = !e.cm && SCORTA_REF_RX.test(effRef);
    const g = getGroup({ cm: e.cm, rawCode: e.raw_code, fallbackClient: parseRefClientAndCode(effRef).client || effRef, isScorta, supplier: e.supplier, uniqueFallbackKey: `EM:${e.number}:${e.date}` });
    g.assoc_methods.add(e.assoc_method);
    g.ems.push(e);
  }

  for (const f of ftaSegments) {
    if (f.cm && !isCommessaVisibleToUser(f.cm, effectiveUser)) continue;
    if (!f.cm && effectiveUser.role !== 'ADMIN') continue;
    const isScorta = !f.cm && SCORTA_REF_RX.test(f.rif);
    const g = getGroup({ cm: f.cm, rawCode: f.raw_code, fallbackClient: f.rif, isScorta, supplier: f.supplier, uniqueFallbackKey: `FTA:${f.fta_number}:${f.ddt_spada_num}` });
    g.assoc_methods.add(f.assoc_method);
    g.ftas.push(f);
    // Se il segmento FTA corrisponde a un'EM cumulativa multi-cliente (es. EM 966 Marchionni + Gallinucci), collega quell'EM anche qui
    if (f.matched_em && !g.ems.some(x => x.number === f.matched_em.number && x.date === f.matched_em.date)) {
      g.ems.push(f.matched_em);
    }
  }

  await yieldLoop();

  // 4. Classifica ogni gruppo incrociando DDT cliente, FTV Saldo cliente e Foglio 17/12
  const rows = [];
  const proposteAssociazione = [];

  for (const g of groups.values()) {
    const code = g.commessa !== '-' && g.commessa !== 'SCORTA' ? g.commessa : '';
    const nk = buildSortedNameKey(g.cliente);

    const ddtsAll = [
      ...(code ? (ddtByCode.get(code) || []) : []),
      ...(!code && nk ? (ddtByName.get(nk) || []) : [])
    ];
    const seenDdt = new Set();
    const ddts = ddtsAll.filter(d => {
      const k = `${d.number}:${d.date}`;
      if (seenDdt.has(k)) return false;
      seenDdt.add(k);
      return true;
    });
    const battDdts = ddts.filter(d => d.has_batt);

    const ftvsAll = [
      ...(code ? (ftvByCode.get(code) || []) : []),
      ...(!code && nk ? (ftvByName.get(nk) || []) : [])
    ];
    const seenFtv = new Set();
    const ftvs = ftvsAll.filter(f => {
      const k = `${f.number}:${f.date}`;
      if (seenFtv.has(k)) return false;
      seenFtv.add(k);
      return true;
    });

    const stArch = code ? storicoByCode.get(code) : null;
    const paidSaldoFtv = ftvs.find(f => f.is_saldo && f.pay_state === 'pagata') || null;
    const unpaidSaldoFtv = !paidSaldoFtv ? (ftvs.find(f => f.is_saldo) || null) : null;
    const archivedPaidSaldo = !paidSaldoFtv && stArch && SALDO_CODES.has(up(stArch.saldo_code)) && up(stArch.doc_status) === 'PAID_STATUS'
      ? stArch
      : null;

    let statoSaldo = 'Nessuna FTV';
    let saldoCode = '';
    let saldoFtv = null;
    const hasSaldoPagato = Boolean(paidSaldoFtv || archivedPaidSaldo);
    const hasSaldoEmesso = Boolean(hasSaldoPagato || unpaidSaldoFtv);

    if (paidSaldoFtv) {
      saldoCode = paidSaldoFtv.saldo_codes.join('/') || 'SALDO';
      statoSaldo = `✅ ${saldoCode} Pagato (FTV ${paidSaldoFtv.number})`;
      saldoFtv = paidSaldoFtv;
    } else if (archivedPaidSaldo) {
      saldoCode = up(archivedPaidSaldo.saldo_code);
      statoSaldo = `✅ ${saldoCode} Pagato (FTV ${archivedPaidSaldo.ftv_number || '-'})`;
      saldoFtv = {
        number: archivedPaidSaldo.ftv_number || '-',
        date: toIsoDate(archivedPaidSaldo.ftv_date),
        amount: round2(archivedPaidSaldo.ftv_amount),
        giobby_url: archivedPaidSaldo.giobby_url || ''
      };
    } else if (unpaidSaldoFtv) {
      saldoCode = unpaidSaldoFtv.saldo_codes.join('/') || 'SALDO';
      statoSaldo = `⏳ ${saldoCode} Emesso da incassare (FTV ${unpaidSaldoFtv.number})`;
      saldoFtv = unpaidSaldoFtv;
    } else if (ftvs.length > 0) {
      const allPaid = ftvs.every(f => f.pay_state === 'pagata');
      statoSaldo = `🟡 Solo Acconto / FTV (${ftvs.length} FTV${allPaid ? ' pagate' : ''})`;
    }

    const foglioHit = (code && foglioByCode.get(code)) || (nk && foglioByName.get(nk)) || null;
    const inStoricoMagManual = Boolean(stArch && low(stArch.storico_scope) === 'magazzino');

    const lastOfDate = g.ofs.map(x => x.date).filter(Boolean).sort().slice(-1)[0] || '';
    const lastEmDate = g.ems.map(x => x.date).filter(Boolean).sort().slice(-1)[0] || '';
    const lastFtaDate = g.ftas.map(x => x.ddt_spada_date || x.fta_date).filter(Boolean).sort().slice(-1)[0] || '';
    const lastArrivedDate = [lastEmDate, lastFtaDate].filter(Boolean).sort().slice(-1)[0] || '';
    const lastDdtDate = ddts.map(x => x.date).filter(Boolean).sort().slice(-1)[0] || '';
    const lastBattDdtDate = battDdts.map(x => x.date).filter(Boolean).sort().slice(-1)[0] || '';

    const hasArrived = g.ems.length > 0 || g.ftas.length > 0;
    const hasBattExitDdt = battDdts.length > 0 && (!lastArrivedDate || lastBattDdtDate >= lastArrivedDate);
    const hasAnyExitDdtAfterArrival = ddts.length > 0 && (!lastArrivedDate || lastDdtDate >= lastArrivedDate);
    const hasExit = hasBattExitDdt || hasAnyExitDdtAfterArrival || inStoricoMagManual;

    let categoria = 'ALTRO';
    let esito = '';
    if (g.is_scorta) {
      categoria = 'SCORTA_MAGAZZINO';
      esito = '📦 Scorta / Campione magazzino';
    } else if (g.ftas.length > 0 && g.ems.length === 0 && !hasExit) {
      categoria = hasSaldoEmesso ? 'ANOMALIA_SALDO_SENZA_DDT_E_EM' : 'FATTURATO_SPADA_SENZA_EM';
      esito = hasSaldoEmesso
        ? '🔴 Fatturato da Spada (senza EM né DDT uscita) e cliente già con Saldo!'
        : '🟠 Fatturato da Spada e Gardini ma manca EM su Giobby (e nessun DDT uscita)';
    } else if (!hasArrived && g.ofs.length > 0) {
      categoria = 'ODA_APERTO_IN_ATTESA';
      esito = hasSaldoEmesso
        ? '🔴 ODA aperto senza EM, ma cliente già con Saldo!'
        : '⏳ ODA inviato a fornitore (in attesa di consegna EM)';
    } else if (hasArrived && !hasExit) {
      if (hasSaldoPagato) {
        categoria = 'ANOMALIA_SALDO_PAGATO_NO_DDT';
        esito = foglioHit
          ? '⚠️ In magazzino (sul foglio 17/12) ma cliente GIÀ SALDATO!'
          : '🔴 EM/FTA presente senza DDT uscita, cliente GIÀ SALDATO (probabile uscita senza DDT)';
      } else if (hasSaldoEmesso) {
        categoria = 'ANOMALIA_SALDO_EMESSO_NO_DDT';
        esito = foglioHit
          ? '⚠️ In magazzino (sul foglio 17/12) con Saldo già emesso da incassare'
          : '🟠 EM/FTA presente senza DDT uscita, Saldo già emesso';
      } else {
        categoria = 'IN_MAGAZZINO_DA_CONSEGNARE';
        esito = foglioHit
          ? '✅ In magazzino (confermato sul foglio 17/12, in attesa DDT e Saldo)'
          : '🟡 Dai documenti risulta in magazzino (EM senza DDT né Saldo, ma NON sul foglio 17/12)';
      }
    } else if (hasExit) {
      categoria = hasSaldoPagato ? 'COMPLETO_USCITO_E_SALDATO' : 'USCITO_DDT_DA_SALDARE';
      esito = hasSaldoPagato
        ? '✅ Uscito con DDT e Saldo cliente pagato'
        : (hasSaldoEmesso ? '⏳ Uscito con DDT · Saldo emesso da incassare' : '💶 Uscito con DDT · Cliente ancora da saldare');
    }

    const ftaTotEur = round2(g.ftas.reduce((s, f) => s + (Number(f.quota_net_eur) || 0), 0));
    const totMl = round2(
      g.ftas.reduce((s, f) => s + (Number(f.qty_ml) || 0), 0) ||
      g.ems.reduce((s, e) => s + (Number(e.qty_ml) || 0), 0) ||
      g.ofs.reduce((s, o) => s + (Number(o.qty_ml) || 0), 0)
    );
    const suppliers = [...new Set([...g.ofs, ...g.ems, ...g.ftas].map(x => x.supplier).filter(Boolean))];

    // Proposte di associazione per documenti privi di codice esplicito nel loro reference
    for (const docItem of [...g.ofs, ...g.ems]) {
      const hasCodeInRef = Boolean(extractExplicitCode(docItem.reference, validCodesSet));
      if (!hasCodeInRef) {
        proposteAssociazione.push({
          tipo_doc: docItem.type,
          numero_doc: docItem.number,
          data_doc: docItem.date,
          fornitore: docItem.supplier,
          riferimento_attuale: docItem.reference || '-',
          commessa_proposta: code || '-',
          cliente_commessa: g.cliente,
          metodo: docItem.assoc_method,
          stato_saldo_cliente: statoSaldo,
          giobby_url: docItem.giobby_url
        });
      }
    }
    for (const fItem of g.ftas) {
      const hasCodeInRef = Boolean(extractExplicitCode(fItem.rif, validCodesSet));
      if (!hasCodeInRef && !g.is_scorta) {
        proposteAssociazione.push({
          tipo_doc: 'FTA (Riga)',
          numero_doc: `${fItem.fta_number}${fItem.ddt_spada_num ? ` (DDT ${fItem.ddt_spada_num})` : ''}`,
          data_doc: fItem.fta_date,
          fornitore: fItem.supplier,
          riferimento_attuale: fItem.rif || '-',
          commessa_proposta: code || '-',
          cliente_commessa: g.cliente,
          metodo: fItem.assoc_method,
          quota_eur: fItem.quota_net_eur,
          stato_saldo_cliente: statoSaldo,
          giobby_url: fItem.giobby_url
        });
      }
    }

    const lastRefDate = [lastArrivedDate, lastOfDate, lastDdtDate].filter(Boolean).sort().slice(-1)[0] || '';
    rows.push({
      commessa: g.commessa,
      cliente: g.cliente,
      agente: g.agente,
      sede: g.sede,
      fornitori: suppliers.join(', '),
      has_spada: [...g.ofs, ...g.ems, ...g.ftas].some(x => x.is_spada),
      qty_ml: totMl,
      of_docs: g.ofs.map(o => ({ number: o.number, date: o.date, qty_ml: o.qty_ml, ref: o.reference, giobby_url: o.giobby_url })),
      em_docs: g.ems.map(e => ({ number: e.number, date: e.date, qty_ml: e.qty_ml, ref: e.reference, giobby_url: e.giobby_url })),
      fta_docs: g.ftas.map(f => ({
        number: f.fta_number,
        date: f.fta_date,
        ddt_spada: f.ddt_spada_num,
        rif: f.rif,
        quota_eur: f.quota_net_eur,
        qty_ml: f.qty_ml,
        giobby_url: f.giobby_url
      })),
      fta_totale_netto_eur: ftaTotEur,
      ddt_cliente_docs: ddts.slice(0, 6),
      ddt_batt_count: battDdts.length,
      ddt_tot_count: ddts.length,
      stato_saldo_cliente: statoSaldo,
      has_saldo_pagato: hasSaldoPagato,
      has_saldo_emesso: hasSaldoEmesso,
      saldo_ftv: saldoFtv,
      sul_foglio_17_12: Boolean(foglioHit),
      voce_foglio: foglioHit?.voce || '',
      categoria,
      esito,
      assoc_methods: [...g.assoc_methods],
      last_date: lastRefDate
    });
  }

  const qLow = low(query);
  const terms = qLow ? qLow.split(/\s+/).filter(Boolean) : [];
  const filtered = terms.length > 0
    ? rows.filter(r => {
        const hay = [
          r.commessa, r.cliente, r.agente, r.fornitori, r.stato_saldo_cliente, r.esito,
          ...r.of_docs.map(x => `${x.number} ${x.ref}`),
          ...r.em_docs.map(x => `${x.number} ${x.ref}`),
          ...r.fta_docs.map(x => `${x.number} ${x.ddt_spada} ${x.rif}`)
        ].join(' ').toLowerCase();
        return terms.every(t => hay.includes(t));
      })
    : rows;

  const rankCat = {
    IN_MAGAZZINO_DA_CONSEGNARE: 1,
    ANOMALIA_SALDO_PAGATO_NO_DDT: 2,
    ANOMALIA_SALDO_EMESSO_NO_DDT: 3,
    ANOMALIA_SALDO_SENZA_DDT_E_EM: 4,
    FATTURATO_SPADA_SENZA_EM: 5,
    ODA_APERTO_IN_ATTESA: 6,
    USCITO_DDT_DA_SALDARE: 7,
    COMPLETO_USCITO_E_SALDATO: 8,
    SCORTA_MAGAZZINO: 9
  };
  filtered.sort((a, b) =>
    (rankCat[a.categoria] ?? 99) - (rankCat[b.categoria] ?? 99) ||
    String(b.last_date || '').localeCompare(String(a.last_date || ''))
  );
  proposteAssociazione.sort((a, b) => String(b.data_doc || '').localeCompare(String(a.data_doc || '')));

  const byCat = (cat) => filtered.filter(r => r.categoria === cat);
  const inMagazzino = byCat('IN_MAGAZZINO_DA_CONSEGNARE');
  const anomalieSaldoNoDdt = filtered.filter(r =>
    r.categoria === 'ANOMALIA_SALDO_PAGATO_NO_DDT' ||
    r.categoria === 'ANOMALIA_SALDO_EMESSO_NO_DDT' ||
    r.categoria === 'ANOMALIA_SALDO_SENZA_DDT_E_EM'
  );
  const fatturatiSenzaEm = byCat('FATTURATO_SPADA_SENZA_EM');
  const odaAperti = byCat('ODA_APERTO_IN_ATTESA');
  const uscitiDaSaldare = byCat('USCITO_DDT_DA_SALDARE');
  const completiSaldati = byCat('COMPLETO_USCITO_E_SALDATO');

  return {
    ok: true,
    min_year: minYear,
    verifica_foglio_data: latestSession?.date || null,
    summary: {
      totale_commesse_battiscopa: filtered.length,
      spada_of_count: spadaOfs.filter(x => x.is_spada).length,
      spada_em_count: spadaEms.filter(x => x.is_spada).length,
      spada_fta_segments_count: ftaSegments.filter(x => x.is_spada).length,
      in_magazzino_da_consegnare: inMagazzino.length,
      in_magazzino_sul_foglio: inMagazzino.filter(r => r.sul_foglio_17_12).length,
      in_magazzino_non_sul_foglio: inMagazzino.filter(r => !r.sul_foglio_17_12).length,
      anomalie_saldo_senza_ddt: anomalieSaldoNoDdt.length,
      fatturati_spada_senza_em: fatturatiSenzaEm.length,
      oda_aperti_in_attesa: odaAperti.length,
      usciti_ddt_da_saldare: uscitiDaSaldare.length,
      completi_usciti_e_saldati: completiSaldati.length,
      proposte_associazione_count: proposteAssociazione.length
    },
    in_magazzino: inMagazzino,
    anomalie_saldo_no_ddt: anomalieSaldoNoDdt,
    fatturati_senza_em: fatturatiSenzaEm,
    oda_aperti: odaAperti,
    usciti_da_saldare: uscitiDaSaldare,
    completi_saldati: completiSaldati,
    proposte_associazione: proposteAssociazione,
    rows: filtered
  };
}

function fmtItDate(d) {
  const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : (d || '-');
}

function fmtEur(n) {
  return `€ ${(Number(n) || 0).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatVerificaBattiscopaMarkdown(r, user = {}) {
  const isAdmin = user?.role === 'ADMIN';
  const esc = (v) => String(v ?? '-').replace(/[\r\n]+/g, ' ').replace(/\|/g, '/').trim() || '-';
  const links = (docs = []) => docs.length
    ? docs.slice(0, 4).map(d => d.giobby_url ? `[${esc(d.number)}](${d.giobby_url})` : esc(d.number)).join(', ')
    : '-';
  const ftaLinks = (docs = []) => docs.length
    ? docs.slice(0, 4).map(d => {
        const lbl = `${esc(d.number)}${d.ddt_spada ? `/DDT ${esc(d.ddt_spada)}` : ''}`;
        return d.giobby_url ? `[${lbl}](${d.giobby_url})` : lbl;
      }).join(', ')
    : '-';
  const s = r.summary || {};

  const parts = [
    `### 🪵 Verifica Battiscopa — Spada e Gardini (ODA → EM → Fatture → DDT → Saldi Clienti)`,
    `*Incrocio completo dal **${r.min_year || '2025'}** tra ordini/entrate/fatture cumulative di **Spada e Gardini** (+ altri fornitori battiscopa), DDT di uscita, Fatture di Saldo clienti (\`INTSAL\` / \`ESTSAL\`) e Verifica Fisica del **${fmtItDate(r.verifica_foglio_data) || '17/12/2026'}** [Giobby + Nuovo Cruscotto + Verifica Magazzino].*`,
    `- **Documenti Spada e Gardini analizzati:** **${s.spada_of_count || 0}** ODA (\`OF\`) · **${s.spada_em_count || 0}** Entrate Merce (\`EM\`) · **${s.spada_fta_segments_count || 0}** righe/DDT in Fatture Acquisto (\`FTA\`)`,
    `- **📦 Battiscopa in magazzino (EM senza DDT né Saldo):** **${s.in_magazzino_da_consegnare || 0}** (✅ **${s.in_magazzino_sul_foglio || 0}** confermati sul foglio · ⚠️ **${s.in_magazzino_non_sul_foglio || 0}** non sul foglio)`,
    `- **🔴 Anomalie senza DDT uscita MA Cliente GIÀ SALDATO (\`INTSAL\`/\`ESTSAL\`):** **${s.anomalie_saldo_senza_ddt || 0}**`,
    `- **🟠 Fatturati da Spada e Gardini senza EM su Giobby:** **${s.fatturati_spada_senza_em || 0}**`,
    `- **⏳ ODA Battiscopa aperti (senza EM):** **${s.oda_aperti_in_attesa || 0}** · **💶 Usciti con DDT da saldare:** **${s.usciti_ddt_da_saldare || 0}** · **✅ Completi (DDT + Saldo pagato):** **${s.completi_usciti_e_saldati || 0}**`,
    `- **🔗 Proposte di associazione codice commessa (documenti senza codice):** **${s.proposte_associazione_count || 0}** · [📥 Scarica Excel Completo (.xlsx)](/api/hub/verifica-battiscopa/export.xlsx)`
  ];

  // 1. Battiscopa in magazzino
  const magSulFoglio = (r.in_magazzino || []).filter(x => x.sul_foglio_17_12);
  const magConCodiceNoFoglio = (r.in_magazzino || []).filter(x => !x.sul_foglio_17_12 && x.commessa !== '-');
  const magShow = [...magSulFoglio, ...magConCodiceNoFoglio, ...(r.in_magazzino || []).filter(x => !x.sul_foglio_17_12 && x.commessa === '-').slice(0, 15)];
  if (magShow.length > 0) {
    const hdr = isAdmin
      ? '| Commessa | Cliente | Fornitore | OF | EM | FTA Spada | Quota FTA | Foglio 17/12 | Stato FTV Cliente |\n|---|---|---|---|---|---|---:|---|---|'
      : '| Commessa | Cliente | Fornitore | OF | EM | FTA Spada | Foglio 17/12 | Stato FTV Cliente |\n|---|---|---|---|---|---|---|---|';
    const body = magShow.map(x => {
      const c = x.commessa !== '-' ? `\`${esc(x.commessa)}\`` : '-';
      const fg = x.sul_foglio_17_12 ? `✅ Sì (${esc(x.voce_foglio)})` : '⚠️ No';
      return isAdmin
        ? `| ${c} | ${esc(x.cliente)} | ${esc(x.fornitori)} | ${links(x.of_docs)} | ${links(x.em_docs)} | ${ftaLinks(x.fta_docs)} | ${x.fta_totale_netto_eur > 0 ? fmtEur(x.fta_totale_netto_eur) : '-'} | ${fg} | ${esc(x.stato_saldo_cliente)} |`
        : `| ${c} | ${esc(x.cliente)} | ${esc(x.fornitori)} | ${links(x.of_docs)} | ${links(x.em_docs)} | ${ftaLinks(x.fta_docs)} | ${fg} | ${esc(x.stato_saldo_cliente)} |`;
    }).join('\n');
    parts.push(`#### 1. 📦 Battiscopa in Magazzino — EM presente senza DDT uscita né Saldo (${r.in_magazzino.length})\n${hdr}\n${body}`);
  }

  // 2. Anomalie: EM/FTA senza DDT di uscita MA Cliente GIÀ CON FATTURA DI SALDO!
  if ((r.anomalie_saldo_no_ddt || []).length > 0) {
    const hdr = '| Commessa | Cliente | Agente | OF | EM | FTA Spada | Foglio 17/12 | Saldo Cliente (FTV) | Esito |\n|---|---|---|---|---|---|---|---|---|';
    const body = r.anomalie_saldo_no_ddt.slice(0, 40).map(x => {
      const c = x.commessa !== '-' ? `\`${esc(x.commessa)}\`` : '-';
      const fg = x.sul_foglio_17_12 ? '⚠️ Sì' : 'No (già uscito)';
      return `| ${c} | ${esc(x.cliente)} | ${esc(x.agente)} | ${links(x.of_docs)} | ${links(x.em_docs)} | ${ftaLinks(x.fta_docs)} | ${fg} | ${esc(x.stato_saldo_cliente)} | ${esc(x.esito)} |`;
    }).join('\n');
    parts.push(`#### 2. 🔴 Anomalie: Battiscopa senza DDT di uscita MA Cliente GIÀ SALDATO (${r.anomalie_saldo_no_ddt.length})\n*Merce consegnata/posata senza emissione o associazione del DDT di uscita su Giobby (nessuna presente sul foglio 17/12 salvo dove indicato):*\n${hdr}\n${body}`);
  }

  // 3. Fatturati da Spada e Gardini senza EM su Giobby
  const ftaNoEm = (r.fatturati_senza_em || []).filter(x => x.cliente !== '-');
  if (ftaNoEm.length > 0) {
    const hdr = isAdmin
      ? '| Commessa | Cliente / Rif. Fattura Spada | FTA / DDT Spada | Quota Netto | DDT Cliente | Stato Saldo Cliente |\n|---|---|---|---:|---|---|'
      : '| Commessa | Cliente / Rif. Fattura Spada | FTA / DDT Spada | DDT Cliente | Stato Saldo Cliente |\n|---|---|---|---|---|';
    const body = ftaNoEm.slice(0, 30).map(x => {
      const c = x.commessa !== '-' ? `\`${esc(x.commessa)}\`` : '-';
      return isAdmin
        ? `| ${c} | ${esc(x.cliente)} | ${ftaLinks(x.fta_docs)} | ${x.fta_totale_netto_eur > 0 ? fmtEur(x.fta_totale_netto_eur) : '-'} | ${links(x.ddt_cliente_docs)} | ${esc(x.stato_saldo_cliente)} |`
        : `| ${c} | ${esc(x.cliente)} | ${ftaLinks(x.fta_docs)} | ${links(x.ddt_cliente_docs)} | ${esc(x.stato_saldo_cliente)} |`;
    }).join('\n');
    parts.push(`#### 3. 🟠 Fatture Spada e Gardini senza Entrata Merce (EM) su Giobby (${ftaNoEm.length})\n${hdr}\n${body}`);
  }

  // 4. ODA Battiscopa aperti su clienti già saldati + ODA recenti in attesa
  const odaConSaldo = (r.oda_aperti || []).filter(x => x.has_saldo_emesso);
  if (odaConSaldo.length > 0) {
    const hdr = '| Commessa | Cliente | Fornitore | ODA (OF) | Data ODA | Saldo Cliente (FTV) |\n|---|---|---|---|---|---|';
    const body = odaConSaldo.map(x => {
      const c = x.commessa !== '-' ? `\`${esc(x.commessa)}\`` : '-';
      return `| ${c} | ${esc(x.cliente)} | ${esc(x.fornitori)} | ${links(x.of_docs)} | ${fmtItDate(x.last_date)} | ${esc(x.stato_saldo_cliente)} |`;
    }).join('\n');
    parts.push(`#### 4. ⚠️ ODA Battiscopa aperti (senza EM) su Clienti GIÀ SALDATI (${odaConSaldo.length})\n*Ordini fornitore rimasti aperti su Giobby per commesse già chiuse e saldate dal cliente:*\n${hdr}\n${body}`);
  }

  // 5. Proposte di associazione codice commessa (documenti Spada e Gardini privi di codice nel reference)
  const propMatched = (r.proposte_associazione || []).filter(p => p.commessa_proposta && p.commessa_proposta !== '-' && SPADA_RX.test(p.fornitore));
  if (propMatched.length > 0) {
    const hdr = '| Tipo | N° Doc. | Data | Riferimento Attuale (senza codice) | Commessa Proposta | Cliente Commessa | Metodo Associazione | Stato Saldo Cliente |\n|---|---|---|---|---|---|---|---|';
    const body = propMatched.slice(0, 40).map(p => {
      const docLink = p.giobby_url ? `[${esc(p.numero_doc)}](${p.giobby_url})` : esc(p.numero_doc);
      return `| ${esc(p.tipo_doc)} | ${docLink} | ${fmtItDate(p.data_doc)} | ${esc(p.riferimento_attuale)} | \`${esc(p.commessa_proposta)}\` | ${esc(p.cliente_commessa)} | ${esc(p.metodo)} | ${esc(p.stato_saldo_cliente)} |`;
    }).join('\n');
    parts.push(`#### 5. 🔗 Proposte di Associazione Codice Commessa per Spada e Gardini (${propMatched.length} trovate — prime 40)\n${hdr}\n${body}`);
  }

  return parts.join('\n\n');
}

export function buildVerificaBattiscopaExcelSheets(r, user = {}) {
  const isAdmin = user?.role === 'ADMIN';
  const joinNums = (docs = []) => docs.map(d => `${d.number}${d.date ? ` (${fmtItDate(d.date)})` : ''}`).join(', ');
  const joinFta = (docs = []) => docs.map(d => `${d.number}${d.ddt_spada ? ` [DDT ${d.ddt_spada}]` : ''}${d.rif ? ` (${d.rif})` : ''}`).join(' | ');

  const catHeaders = [
    'Categoria',
    'Esito Verifica',
    'Commessa',
    'Cliente',
    'Agente',
    'Sede',
    'Fornitori Battiscopa',
    'Sul Foglio 17/12/2026',
    'Voce Foglio',
    'Q.tà (ml)',
    'ODA (OF)',
    'Entrate Merce (EM)',
    'Fatture Acquisto (FTA / DDT Spada)',
    ...(isAdmin ? ['Totale Netto FTA (€)'] : []),
    'DDT Uscita Cliente',
    'N° DDT con Battiscopa',
    'Stato Fattura Saldo Cliente (FTV)',
    'FTV Saldo N°',
    'Data FTV Saldo',
    ...(isAdmin ? ['Importo FTV Saldo (€)'] : []),
    'Metodo Associazione'
  ];

  const catRows = (r.rows || []).map(x => [
    x.categoria,
    x.esito,
    x.commessa,
    x.cliente,
    x.agente,
    x.sede,
    x.fornitori,
    x.sul_foglio_17_12 ? 'SI' : 'NO',
    x.voce_foglio || '',
    x.qty_ml || 0,
    joinNums(x.of_docs),
    joinNums(x.em_docs),
    joinFta(x.fta_docs),
    ...(isAdmin ? [x.fta_totale_netto_eur || 0] : []),
    joinNums(x.ddt_cliente_docs),
    x.ddt_batt_count || 0,
    x.stato_saldo_cliente,
    x.saldo_ftv?.number || '',
    fmtItDate(x.saldo_ftv?.date || ''),
    ...(isAdmin ? [x.saldo_ftv?.amount || 0] : []),
    (x.assoc_methods || []).join(' + ')
  ]);

  const propHeaders = [
    'Tipo Documento',
    'Numero Documento',
    'Data Documento',
    'Fornitore',
    'Riferimento Attuale (senza codice)',
    'Commessa Proposta',
    'Cliente Commessa',
    'Metodo Associazione',
    ...(isAdmin ? ['Quota Netto FTA (€)'] : []),
    'Stato Saldo Cliente'
  ];

  const propRows = (r.proposte_associazione || []).map(p => [
    p.tipo_doc,
    p.numero_doc,
    fmtItDate(p.data_doc),
    p.fornitore,
    p.riferimento_attuale,
    p.commessa_proposta,
    p.cliente_commessa,
    p.metodo,
    ...(isAdmin ? [p.quota_eur ?? ''] : []),
    p.stato_saldo_cliente
  ]);

  const anomList = [
    ...(r.anomalie_saldo_no_ddt || []),
    ...(r.oda_aperti || []).filter(o => o.has_saldo_emesso)
  ];
  const anomRows = anomList.map(x => [
    x.categoria,
    x.esito,
    x.commessa,
    x.cliente,
    x.agente,
    x.sede,
    x.fornitori,
    x.sul_foglio_17_12 ? 'SI' : 'NO',
    x.voce_foglio || '',
    x.qty_ml || 0,
    joinNums(x.of_docs),
    joinNums(x.em_docs),
    joinFta(x.fta_docs),
    ...(isAdmin ? [x.fta_totale_netto_eur || 0] : []),
    joinNums(x.ddt_cliente_docs),
    x.ddt_batt_count || 0,
    x.stato_saldo_cliente,
    x.saldo_ftv?.number || '',
    fmtItDate(x.saldo_ftv?.date || ''),
    ...(isAdmin ? [x.saldo_ftv?.amount || 0] : []),
    (x.assoc_methods || []).join(' + ')
  ]);

  return [
    { sheetName: '1. Catena Battiscopa e Saldi', headers: catHeaders, rows: catRows },
    { sheetName: '2. Proposte Associazioni', headers: propHeaders, rows: propRows },
    { sheetName: '3. Anomalie Saldi vs DDT-ODA', headers: catHeaders, rows: anomRows }
  ];
}
