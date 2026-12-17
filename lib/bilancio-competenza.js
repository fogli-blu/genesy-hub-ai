import fs from 'node:fs';
import { readJsonCached, readGiobbyLiveSliceCached } from './safe-json.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { APP_ROOT } from './env.js';
import { computeMarginalitaAndCashflow, computeMarginalitaAndCashflowAsync } from './genesy-hub-engine.js';
import { readPillarStore, writePillarStore } from './genesy-hub-store.js';
import { loadCruscottoStore } from './connectors/cruscotto.js';
import { buildGiobbyDocUrl, parseFtaRowSegments } from './connectors/giobby-live.js';
import { resolveCruscottoPath } from './connectors/cruscotto.js';
import { resolveCantieriPath } from './connectors/cantieri.js';
import {
  BILLING_CODE_META,
  SALDO_CODES,
  extractFtvBillingCodes,
  normalizeFtvPaymentState,
  getStoricoAiKeys,
  isInStoricoAi
} from './storico-ai.js';

export const VOCI_BILANCIO = {
  COMPETENZA_OK: { code: 'COMPETENZA_OK', label: 'Competenza OK (Saldata)', section: 'CE' },
  LAVORI_IN_CORSO: { code: 'LAVORI_IN_CORSO', label: 'Lavori in Corso / Rimanenza', section: 'SP_ATTIVO' },
  FATTURE_DA_EMETTERE: { code: 'FATTURE_DA_EMETTERE', label: 'Fattura da Emettere', section: 'SP_ATTIVO' },
  ACCONTI_DA_CLIENTI: { code: 'ACCONTI_DA_CLIENTI', label: 'Acconti da Clienti', section: 'SP_PASSIVO' },
  FATTURE_DA_RICEVERE: { code: 'FATTURE_DA_RICEVERE', label: 'Fattura da Ricevere', section: 'SP_PASSIVO' },
  DA_RENDERE: { code: 'DA_RENDERE', label: 'Materiale Da Rendere', section: 'SP_ATTIVO' },
  DA_RIVENDERE: { code: 'DA_RIVENDERE', label: 'Materiale Da Rivendere', section: 'SP_ATTIVO' },
  ANTICIPO_FORNITORE: { code: 'ANTICIPO_FORNITORE', label: 'Anticipo a Fornitore', section: 'SP_ATTIVO' },
  DA_VERIFICARE: { code: 'DA_VERIFICARE', label: 'Da Verificare', section: 'ALTRO' },
  ESCLUDI: { code: 'ESCLUDI', label: 'Esclusa dal Bilancio', section: 'ALTRO' }
};

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normalizeKey(v) {
  return String(v || '').toLowerCase().trim();
}

function docDateStr(d) {
  return String(d?.doc_date || d?.date || '').slice(0, 10);
}

function isWithinCutoff(dateStr, cutoffDate) {
  if (!cutoffDate) return true;
  if (!dateStr) return true;
  return dateStr <= cutoffDate;
}

function sumDocTotal(d) {
  const direct = Number(d?.total_amount);
  if (direct !== 0 && Number.isFinite(direct)) return Math.abs(direct);
  return Math.abs((d?.rows || []).reduce((s, r) => s + (Number(r.total_price ?? r.total) || 0), 0));
}

function fmtEpochOrStrDate(v) {
  if (!v) return '';
  if (typeof v === 'number' && Number.isFinite(v)) {
    return new Date(v).toISOString().slice(0, 10);
  }
  return String(v).slice(0, 10);
}

const _cachedFtaStore = { key: '', data: null };
function loadCachedGiobbyFta() {
  try {
    const refsPath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
    const cachePath = path.join(APP_ROOT, 'data', 'giobby_live_cache.json');
    const refsMtime = fs.existsSync(refsPath) ? fs.statSync(refsPath).mtimeMs : 0;
    const liveMtime = fs.existsSync(cachePath) ? fs.statSync(cachePath).mtimeMs : 0;
    const cacheKey = `${refsMtime}|${liveMtime}`;
    if (_cachedFtaStore.data && _cachedFtaStore.key === cacheKey) {
      return _cachedFtaStore.data;
    }

    let refsMap = {};
    if (refsMtime > 0) {
      try {
        refsMap = readJsonCached(refsPath) || {};
      } catch {
        refsMap = {};
      }
    }

    const byId = new Map();
    if (liveMtime > 0) {
      const cache = readGiobbyLiveSliceCached(cachePath);
      for (const [k, v] of Object.entries(cache?.lists || {})) {
        if (!k.endsWith(':FTA') || !Array.isArray(v?.items)) continue;
        for (const f of v.items) {
          const det = refsMap[String(f.id)] || {};
          const refText = `${f.reference || ''} ${f.note || ''} ${f.internalNote || ''} ${det.reference || ''} ${det.note || ''} ${det.rowText || ''}`.toLowerCase();
          const docType = String(f.docTypeDescShort || 'FTA').trim().toUpperCase();
          const segs = det.rowDetails ? parseFtaRowSegments(det) : [];
          const rif = f.reference || det.reference || '';
          const explicitCodes = (String(rif).toUpperCase().match(/\b[A-Z0-9]{4}\b/g) || [])
            .filter(tok => /[A-Z]/.test(tok) && /[0-9]/.test(tok));
          byId.set(String(f.id), {
            id: f.id,
            sede_code: 'romagna',
            doc_type: docType,
            stable_key: `romagna:${docType}:${f.id}`,
            numero: f.docNumber || f.number || String(f.id || ''),
            data: fmtEpochOrStrDate(f.docDate || f.date),
            fornitore: f.contactName || f.supplierName || f.companyName || det.supplier || '-',
            riferimento: rif,
            totale: round2(Number(f.totalAmount ?? f.taxableAmount ?? f.total) || 0),
            giobby_url: buildGiobbyDocUrl('FTA', f.id),
            _segs: segs,
            _refLower: refText,
            _explicitCodes: explicitCodes
          });
        }
      }
    }

    for (const [idStr, det] of Object.entries(refsMap)) {
      if (byId.has(idStr)) continue;
      const refText = `${det.reference || ''} ${det.note || ''} ${det.rowText || ''}`.toLowerCase();
      const segs = det.rowDetails ? parseFtaRowSegments(det) : [];
      const rif = det.reference || '';
      const explicitCodes = (String(rif).toUpperCase().match(/\b[A-Z0-9]{4}\b/g) || [])
        .filter(tok => /[A-Z]/.test(tok) && /[0-9]/.test(tok));
      byId.set(idStr, {
        id: det.id || Number(idStr) || idStr,
        sede_code: 'romagna',
        doc_type: 'FTA',
        stable_key: `romagna:FTA:${det.id || idStr}`,
        numero: det.docNumber || idStr,
        data: det.docDate || '',
        fornitore: det.supplier || '-',
        riferimento: rif,
        totale: round2(Number(det.total) || 0),
        giobby_url: buildGiobbyDocUrl('FTA', det.id || idStr),
        _segs: segs,
        _refLower: refText,
        _explicitCodes: explicitCodes
      });
    }

    const list = [...byId.values()];
    const wordIndex = new Map();
    const alnumIndex = new Map();
    const addIdx = (map, key, item) => {
      if (!key) return;
      let s = map.get(key);
      if (!s) {
        s = new Set();
        map.set(key, s);
      }
      s.add(item);
    };
    for (const f of list) {
      if (!f._refLower) continue;
      const tokens = f._refLower.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/);
      for (const tok of tokens) {
        if (tok.length >= 3) {
          addIdx(wordIndex, tok, f);
          addIdx(alnumIndex, tok, f);
        }
      }
    }
    const result = { list, wordIndex, alnumIndex };
    _cachedFtaStore.key = cacheKey;
    _cachedFtaStore.data = result;
    return result;
  } catch {
    return { list: [], wordIndex: new Map(), alnumIndex: new Map() };
  }
}

function normalizeInvNum(v) {
  return String(v || '').split('/')[0].replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function buildFtaIndexByNumber(ftaList) {
  const byNum = new Map();
  for (const f of ftaList) {
    const raw = String(f.numero || '').trim().toLowerCase();
    const norm = normalizeInvNum(f.numero);
    if (raw && !byNum.has(raw)) byNum.set(raw, f);
    if (norm && !byNum.has(norm)) byNum.set(norm, f);
  }
  return byNum;
}

function buildValuationsByCommessa(cruscottoStore, ftaByNum, cutoffDate) {
  const byKey = new Map();
  const vals = Object.values(cruscottoStore?.warehouseValuations || {});
  for (const v of vals) {
    if (!v || !v.invoice_number) continue;
    const dt = String(v.invoice_date || '').slice(0, 10);
    if (!isWithinCutoff(dt, cutoffDate)) continue;
    const invNumRaw = String(v.invoice_number).trim();
    const invNumPart = invNumRaw.split('/')[0].trim().toLowerCase();
    const invNorm = normalizeInvNum(invNumRaw);
    const ftaMatch = ftaByNum.get(invNumRaw.toLowerCase()) || ftaByNum.get(invNumPart) || ftaByNum.get(invNorm) || null;

    const entry = {
      id: ftaMatch?.id || null,
      stable_key: ftaMatch?.stable_key || (ftaMatch?.id ? `romagna:FTA:${ftaMatch.id}` : `${normalizeInvNum(invNumRaw)}|${normalizeKey(v.supplier_name || ftaMatch?.fornitore || '-')}`),
      from_valuation: true,
      numero: invNumRaw,
      data: dt || ftaMatch?.data || '',
      fornitore: v.supplier_name || ftaMatch?.fornitore || '-',
      totale: round2(Number(v.total_price) || 0),
      giobby_url: ftaMatch?.giobby_url || ''
    };

    for (const k of [normalizeKey(v.quote_code), normalizeKey(v.commessa_id)]) {
      if (!k) continue;
      if (!byKey.has(k)) byKey.set(k, new Map());
      const invMap = byKey.get(k);
      const dedupKey = `${normalizeInvNum(entry.numero)}|${normalizeKey(entry.fornitore)}`;
      if (!invMap.has(dedupKey)) {
        invMap.set(dedupKey, { ...entry });
      } else {
        invMap.get(dedupKey).totale = round2(invMap.get(dedupKey).totale + entry.totale);
      }
    }
  }
  return byKey;
}

const FTA_CLIENT_STOP_TOKENS = new Set([
  'srl', 'srls', 'snc', 'sas', 'spa', 'scarl', 'coop', 'cooperativa', 'ditta', 'geom', 'arch', 'ing',
  'del', 'della', 'dello', 'dei', 'degli', 'delle', 'di', 'da', 'per', 'con', 'integrazione', 'battiscopa', 'parquet',
  'centro', 'servizi', 'service', 'storico', 'immobiliare', 'edilizia', 'edile', 'costruzioni', 'generali', 'generale',
  'commerciale', 'tecnica', 'tecnico', 'impianti', 'gestione', 'lavori', 'opere', 'soluzioni', 'sistemi',
  'progetti', 'progetto', 'gruppo', 'group', 'studio', 'impresa', 'azienda', 'societa', 'italia', 'casa',
  'bologna', 'romagna', 'milano', 'roma'
]);

function matchFtaForCommessa(ftaStore, valuationsMap, codice, cantiereId, cliente, cutoffDate) {
  const ftaList = Array.isArray(ftaStore) ? ftaStore : (ftaStore?.list || []);
  const merged = new Map();
  const addFta = (f) => {
    const k = f.stable_key || (f.id ? `romagna:FTA:${f.id}` : `${normalizeInvNum(f.numero)}|${normalizeKey(f.fornitore)}`);
    if (!merged.has(k)) merged.set(k, f);
  };

  for (const k of [normalizeKey(codice), normalizeKey(cantiereId)]) {
    if (k && valuationsMap.has(k)) {
      for (const f of valuationsMap.get(k).values()) addFta(f);
    }
  }

  const codeClean = String(codice || '').trim();
  const codeLow = normalizeKey(codeClean);
  const codeRx = codeLow && codeLow.length >= 3 && !codeLow.startsWith('cnt-')
    ? new RegExp(`(^|[^a-z0-9])${codeLow.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i')
    : null;
  const clientTokens = String(cliente || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 3 && !FTA_CLIENT_STOP_TOKENS.has(t));
  const hasMeaningfulClient = clientTokens.length >= 2 || (clientTokens.length === 1 && clientTokens[0].length >= 5);

  let candidates = ftaList;
  if (ftaStore && !Array.isArray(ftaStore) && ftaStore.wordIndex) {
    const candSet = new Set();
    let fallbackFull = false;
    if (codeRx) {
      const codeParts = codeLow.split(/[^a-z0-9]+/).filter(p => p.length >= 3);
      if (codeParts.length === 0) {
        fallbackFull = true;
      } else {
        const s = ftaStore.alnumIndex.get(codeParts[0]);
        if (s) for (const f of s) candSet.add(f);
      }
    }
    if (!fallbackFull && hasMeaningfulClient) {
      let bestSet = null;
      for (const t of clientTokens) {
        const s = ftaStore.wordIndex.get(t);
        if (!s) {
          bestSet = null;
          break;
        }
        if (!bestSet || s.size < bestSet.size) bestSet = s;
      }
      if (bestSet) for (const f of bestSet) candSet.add(f);
    }
    if (!fallbackFull) candidates = [...candSet];
  }

  for (const f of candidates) {
    if (!isWithinCutoff(f.data, cutoffDate)) continue;
    if (!f._refLower) continue;
    const byCode = Boolean(codeRx && codeRx.test(f._refLower));
    // Se il riferimento dell'FTA esplicita un codice commessa (es. DENTAL TREY - Z99T), non abbinare per solo nome ad altre commesse
    const refExplicitCodes = f._explicitCodes || [];
    const hasForeignExplicitCode = refExplicitCodes.length > 0 && (!codeClean || !refExplicitCodes.includes(codeClean.toUpperCase()));
    // Con 1 solo token cliente, evita falsi positivi nelle righe descrittive: cerca solo in riferimento/note intestazione
    const clientHay = clientTokens.length === 1
      ? `${f.riferimento || ''} ${f.note || ''}`.toLowerCase()
      : f._refLower;
    const byClient = !hasForeignExplicitCode && hasMeaningfulClient && clientTokens.every(t => clientHay.includes(t));

    if (!byCode && !byClient) continue;

    const segs = Array.isArray(f._segs) ? f._segs : [];
    if (segs.length > 1) {
      const matchedSegs = segs.filter(s => {
        const segTxt = [s.rif, s.ddt_number, ...(s.products || []).map(p => p.description)].filter(Boolean).join(' ').toLowerCase();
        if (codeRx && codeRx.test(segTxt)) return true;
        return hasMeaningfulClient && clientTokens.every(t => segTxt.includes(t));
      });
      if (matchedSegs.length === 0) continue;
      if (matchedSegs.length < segs.length) {
        const segNet = matchedSegs.reduce((acc, s) =>
          acc + (s.products || []).reduce((pa, p) => pa + (Number(p.total) || (Number(p.qty || 0) * Number(p.price || 0))), 0), 0);
        if (!(segNet > 0)) continue;
        addFta({
          id: f.id,
          stable_key: f.stable_key,
          is_segment_split: true,
          orig_totale: f.totale,
          numero: f.numero,
          data: f.data,
          fornitore: f.fornitore,
          totale: round2(segNet),
          giobby_url: f.giobby_url
        });
        continue;
      }
    }

    addFta({
      id: f.id,
      stable_key: f.stable_key,
      is_segment_split: false,
      orig_totale: f.totale,
      numero: f.numero,
      data: f.data,
      fornitore: f.fornitore,
      totale: f.totale,
      giobby_url: f.giobby_url
    });
  }
  return [...merged.values()];
}

function fmtDateIt(v) {
  const s = String(v || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : (s || '-');
}

function fmtEurIt(v) {
  return (Number(v) || 0).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function classifyFtvDocs(ftvDocs = [], cutoffDate = '') {
  const filtered = ftvDocs.filter(d => isWithinCutoff(docDateStr(d), cutoffDate));
  const seenIds = new Set();
  let totaleFatturato = 0;
  let totaleIncassato = 0;
  let totaleAcconti = 0;
  let totaleAccontiIncassati = 0;
  let totaleSaldo = 0;
  let totaleFattureOrdinarie = 0;
  let totaleNoteCredito = 0;
  let hasSaldoCode = false;
  const labels = [];

  for (const f of filtered) {
    const dk = String(f.id || f.giobby_id || '');
    if (dk && seenIds.has(dk)) continue;
    if (dk) seenIds.add(dk);

    const docType = String(f.doc_type || f.doc_type_short || 'FTV').trim().toUpperCase();
    const refStr = String(f.reference || f.note || '').trim();
    const isCreditNote = docType === 'NCV' || docType === 'NCA' || ((docType === 'FTV' || !docType) && /^NCV\b/i.test(refStr));
    const displayType = isCreditNote && docType === 'FTV' ? 'NCV' : docType;
    const sign = isCreditNote ? -1 : 1;
    const rawAmount = sumDocTotal(f);
    const amount = round2(Math.abs(rawAmount) * sign);
    const payState = normalizeFtvPaymentState(f.doc_status);
    totaleFatturato += amount;
    if (payState === 'pagata') totaleIncassato += amount;

    if (isCreditNote) {
      totaleNoteCredito += amount;
    }

    const codes = extractFtvBillingCodes(f);
    if (codes.length === 0) {
      if (!isCreditNote) totaleFattureOrdinarie += amount;
      labels.push(`${displayType} ${f.doc_number || '?'} (${fmtDateIt(docDateStr(f))}) € ${fmtEurIt(amount)}`);
      continue;
    }

    let docIsSaldo = false;
    let docIsAcconto = false;
    for (const code of codes) {
      const meta = BILLING_CODE_META[code];
      if (!meta) continue;
      if (SALDO_CODES.has(code)) docIsSaldo = true;
      else if (meta.phase === 'acconto_1' || meta.phase === 'acconto_2') docIsAcconto = true;
      labels.push(`${meta.label}: ${displayType} ${f.doc_number || '?'} (${fmtDateIt(docDateStr(f))}) € ${fmtEurIt(amount)}`);
    }
    if (docIsSaldo) {
      hasSaldoCode = true;
      totaleSaldo += amount;
    } else if (docIsAcconto) {
      totaleAcconti += amount;
      if (payState === 'pagata') totaleAccontiIncassati += amount;
    } else if (!isCreditNote) {
      totaleFattureOrdinarie += amount;
    }
  }

  return {
    count: filtered.length,
    hasSaldoCode,
    totaleFatturato: round2(totaleFatturato),
    totaleIncassato: round2(totaleIncassato),
    totaleAcconti: round2(totaleAcconti),
    totaleAccontiIncassati: round2(totaleAccontiIncassati),
    totaleAccontiDaIncassare: round2(Math.max(0, totaleAcconti - totaleAccontiIncassati)),
    totaleSaldo: round2(totaleSaldo),
    totaleFattureOrdinarie: round2(totaleFattureOrdinarie),
    totaleNoteCredito: round2(totaleNoteCredito),
    dettaglio: labels.join(' | ') || '-'
  };
}

function classifyCommessaRow({
  ricavo,
  costiTotali,
  costiMateriali,
  costiPosa,
  ofCount,
  ddtCount,
  statoSal,
  ftvInfo,
  inStoricoAi,
  isUnlinkedGiobby,
  override
}) {
  const anomalie = [];
  const hasSaldo = ftvInfo.hasSaldoCode || (ricavo > 0 && ftvInfo.totaleFatturato >= ricavo * 0.98);
  const statoUp = String(statoSal || '').toUpperCase().trim();
  const isCompletedWork = ddtCount > 0 || ['ULTIMATO', 'CHIUSO', 'COMPLETATO', 'POSATO'].includes(statoUp);

  if (costiTotali > 0 && !hasSaldo) anomalie.push('COSTI_SENZA_SALDO');
  if (inStoricoAi && !hasSaldo) anomalie.push('STORICO_AI_SENZA_SALDO');
  if (ddtCount > 0 && !hasSaldo) anomalie.push('CONSEGNATO_NON_SALDATO');
  if (isUnlinkedGiobby) anomalie.push('SOLO_GIOBBY_NON_COLLEGATA');

  let autoVoce = 'DA_VERIFICARE';
  let autoValore = 0;

  if (hasSaldo) {
    autoVoce = 'COMPETENZA_OK';
    autoValore = 0;
  } else if (costiTotali > 0) {
    if (isCompletedWork && ricavo > ftvInfo.totaleFatturato) {
      autoVoce = 'FATTURE_DA_EMETTERE';
      autoValore = round2(Math.max(0, ricavo - ftvInfo.totaleFatturato));
    } else {
      autoVoce = 'LAVORI_IN_CORSO';
      autoValore = round2(costiTotali);
    }
  } else if (!isUnlinkedGiobby && ftvInfo.totaleAcconti > 0) {
    autoVoce = 'ACCONTI_DA_CLIENTI';
    autoValore = round2(ftvInfo.totaleAcconti);
  } else if (ftvInfo.totaleFatturato > 0) {
    autoVoce = 'DA_VERIFICARE';
    autoValore = round2(ftvInfo.totaleFatturato);
  } else if (ofCount > 0) {
    autoVoce = 'FATTURE_DA_RICEVERE';
    autoValore = round2(ricavo > 0 ? ricavo * 0.5 : 0);
  }

  const voce = (override?.forza_voce && VOCI_BILANCIO[override.forza_voce]) ? override.forza_voce : autoVoce;
  const valoreBilancio = override?.valore_rettificato != null && override.valore_rettificato !== ''
    ? round2(Number(override.valore_rettificato))
    : autoValore;

  const costoPosaAtteso = override?.costo_posa_atteso != null && override.costo_posa_atteso !== ''
    ? round2(Number(override.costo_posa_atteso))
    : 0;

  // Solo gli acconti effettivamente classificati (INTACC/ESTACC) su commesse non saldate vanno in Acconti da Clienti;
  // i documenti solo-Giobby non associati e le FTV ordinarie senza codice restano separati in DA_VERIFICARE.
  const accontiDaClienti = (!isUnlinkedGiobby && !hasSaldo && ftvInfo.totaleAcconti > 0 && voce !== 'COMPETENZA_OK' && voce !== 'ESCLUDI')
    ? round2(ftvInfo.totaleAcconti)
    : 0;

  return {
    voce_bilancio: voce,
    voce_label: VOCI_BILANCIO[voce]?.label || voce,
    voce_auto: autoVoce,
    valore_bilancio: valoreBilancio,
    acconti_da_clienti: accontiDaClienti,
    costo_posa_atteso: costoPosaAtteso,
    has_saldo: hasSaldo,
    anomalie
  };
}

const _bilancioBaseCache = new Map();
const _bilancioInFlight = new Map();
const _yieldBilancio = () => new Promise(resolve => setImmediate(resolve));
function _runBilGenSync(gen) {
  let step = gen.next();
  while (!step.done) step = gen.next();
  return step.value;
}
async function _runBilGenAsync(gen) {
  let step = gen.next();
  while (!step.done) {
    await _yieldBilancio();
    step = gen.next();
  }
  return step.value;
}
function getBilancioDataVersionKey(config = {}) {
  const safeMtime = (p) => {
    try { return p && fs.existsSync(p) ? fs.statSync(p).mtimeMs : 0; } catch { return 0; }
  };
  const dataDir = path.join(APP_ROOT, 'data');
  return [
    safeMtime(resolveCantieriPath(config)),
    safeMtime(resolveCruscottoPath(config)),
    safeMtime(path.join(dataDir, 'genesy_hub_store.json')),
    safeMtime(path.join(dataDir, 'giobby_live_cache.json')),
    safeMtime(path.join(dataDir, 'giobby_fta_refs_cache.json')),
    safeMtime(path.join(dataDir, 'storico_ai.json'))
  ].join('|');
}

/**
 * Calcola in tempo reale il prospetto Bilancio & Competenza su tutte le commesse
 * (attive, history, Storico AI e documenti Giobby non collegati) alla data di taglio.
 */
function* buildBilancioBaseEntryGen(effCutoff, year, baseCacheKey, user = {}, config = {}, preloadedMarginalita = null) {
    const marginalita = preloadedMarginalita || computeMarginalitaAndCashflow(
      { limit: 5000, includeStoricoAi: true, includeDetailDocs: true },
      user,
      config
    );
    if (!marginalita?.ok) {
      return { ok: false, error: marginalita?.error || 'Impossibile calcolare i dati commesse.' };
    }

    const pillar = readPillarStore(config);
    const overrides = pillar.bilancio_overrides || {};
    const anticipiFornitori = Array.isArray(pillar.bilancio_anticipi_fornitori)
      ? pillar.bilancio_anticipi_fornitori
      : [];
    const storicoKeys = getStoricoAiKeys(config, { scope: 'admin' });
    const cruscottoStore = loadCruscottoStore(config);
    const cachedFtaStore = loadCachedGiobbyFta();
    const ftaByNum = buildFtaIndexByNumber(cachedFtaStore.list);
    const valuationsByCommessa = buildValuationsByCommessa(cruscottoStore, ftaByNum, effCutoff);
    yield;

  const rows = [];
  const linkedDocIds = new Set();
  const romagnaCruscottoIds = new Set(
    (cruscottoStore?.commesse || [])
      .filter(cm => normalizeKey(cm?.sede_code || 'romagna') === 'romagna')
      .map(cm => String(cm.id))
  );
  const commessaSuppliersMap = new Map();
  for (const cm of (cruscottoStore?.commesse || [])) {
    const sups = [...new Set((cm.materials || []).map(m => String(m?.supplier_name || '').trim()).filter(Boolean))];
    if (sups.length === 0) continue;
    for (const k of [normalizeKey(cm.quote_code), normalizeKey(cm.id)]) {
      if (k) commessaSuppliersMap.set(k, sups);
    }
  }

  let _bilCantIdx = 0;
  for (const c of (marginalita.cantieri || [])) {
    if (++_bilCantIdx % 50 === 0) yield;
    const det = c._detail_docs || {};
    for (const arr of [det.of, det.oc, det.ftv, det.ddt]) {
      for (const d of (arr || [])) {
        if (d?.id) linkedDocIds.add(String(d.id));
        if (d?.giobby_id) linkedDocIds.add(String(d.giobby_id));
      }
    }

    const ofDocs = (det.of || []).filter(d => isWithinCutoff(docDateStr(d), effCutoff));
    const ddtDocs = (det.ddt || []).filter(d => isWithinCutoff(docDateStr(d), effCutoff));
    const ftvInfo = classifyFtvDocs(det.ftv || [], effCutoff);

    // Se la commessa non ha alcun documento/movimento entro la data di taglio, e' futura rispetto al cut-off
    const allDates = [...(det.of || []), ...(det.ftv || []), ...(det.ddt || []), ...(det.oc || [])]
      .map(docDateStr)
      .filter(Boolean);
    if (allDates.length > 0 && allDates.every(dt => dt > effCutoff)) continue;

    const commessaKey = normalizeKey(c.codice || c.id);
    const override = overrides[commessaKey] || overrides[normalizeKey(c.id)] || null;
    const inStoricoAi = isInStoricoAi(storicoKeys, c.codice, c.id);

    // C1 (INT-01A-ROM): perimetro esclusivo Parquet Romagna 2026 (preserva Bologna e pre-2026 invariati)
    const isRomagnaOrigin = normalizeKey(c.sede) === 'romagna' || (
      !c.sede && (
        String(c.id || '').startsWith('RIM-2026-') ||
        String(c.id || '').startsWith('GIOBBY-FTA-') ||
        romagnaCruscottoIds.has(String(c.id))
      )
    );
    const isExercise2026 = effCutoff >= '2026-01-01' && (!year || String(year) === '2026') && (
      String(c.data_creazione || '').startsWith('2026') ||
      allDates.some(dt => dt.startsWith('2026'))
    );

    let costiMat;
    let costiPosa;
    if (isRomagnaOrigin && isExercise2026) {
      costiPosa = round2(
        (Number(c.costo_posa_interno) || 0) +
        (Number(c.costo_posa_artigiani) || 0) +
        (Number(c.costo_manuale) || 0)
      );
      const margCostoTot = Number(c.costo_totale) || 0;
      costiMat = margCostoTot > 0
        ? round2(Math.max(0, margCostoTot - costiPosa))
        : ((Number(c.costo_materiali_of) || 0) > 0
            ? round2(Number(c.costo_materiali_of))
            : round2(Number(c.costo_materiali_ddt) || 0));
    } else {
      // Comportamento esistente invariato per Bologna e esercizi precedenti al 2026
      costiMat = (Number(c.costo_materiali) || 0) > 0
        ? Number(c.costo_materiali)
        : (Number(c.costo_materiali_ddt) || 0);
      costiPosa = (Number(c.costo_posa_totale) || 0) + (Number(c.costi_manuali) || 0);
    }
    const costiTotali = round2(costiMat + costiPosa);
    const ricavo = round2(Number(c.ricavo_previsto) || 0);

    const cls = classifyCommessaRow({
      ricavo,
      costiTotali,
      costiMateriali: round2(costiMat),
      costiPosa: round2(costiPosa),
      ofCount: ofDocs.length,
      ddtCount: ddtDocs.length,
      statoSal: c.stato_sal,
      ftvInfo,
      inStoricoAi,
      isUnlinkedGiobby: false,
      override
    });

    const fattureAcquisto = matchFtaForCommessa(
      cachedFtaStore,
      valuationsByCommessa,
      c.codice || c.id,
      c.id,
      c.cliente || c.titolo,
      effCutoff
    );
    const ordiniFornitore = ofDocs.map(d => ({
      numero: d.doc_number || String(d.id || ''),
      data: docDateStr(d),
      fornitore: String(d.contact_name || d.supplier_name || '').trim(),
      totale: round2(sumDocTotal(d)),
      giobby_url: d.giobby_url || buildGiobbyDocUrl('OF', d.giobby_id || d.id)
    }));

    const supplierSet = new Set();
    for (const f of fattureAcquisto) {
      if (f.fornitore && f.fornitore !== '-') supplierSet.add(f.fornitore);
    }
    for (const o of ordiniFornitore) {
      if (o.fornitore && o.fornitore !== '-') supplierSet.add(o.fornitore);
    }
    for (const s of (commessaSuppliersMap.get(commessaKey) || commessaSuppliersMap.get(normalizeKey(c.id)) || [])) {
      supplierSet.add(s);
    }
    const fornitoreLabel = [...supplierSet].join(', ') || '-';

    rows.push({
      commessa_key: commessaKey,
      cantiere_id: c.id,
      codice: c.codice || c.id,
      cliente: c.cliente || c.titolo || '-',
      fornitore: fornitoreLabel,
      titolo: c.titolo || '',
      agente: c.agente || '-',
      stato_operativo: c.stato_sal || '-',
      in_storico_ai: inStoricoAi,
      is_unlinked_giobby: false,
      ricavo_previsto: ricavo,
      costi_materiali: round2(costiMat),
      costi_posa: round2(costiPosa),
      costi_totali: costiTotali,
      fatturato_cliente: ftvInfo.totaleFatturato,
      incassato_cliente: ftvInfo.totaleIncassato,
      acconti_fatturati: ftvInfo.totaleAcconti,
      acconti_incassati: ftvInfo.totaleAccontiIncassati,
      acconti_da_incassare: ftvInfo.totaleAccontiDaIncassare,
      fatture_ordinarie: ftvInfo.totaleFattureOrdinarie,
      note_credito_clienti: ftvInfo.totaleNoteCredito,
      saldo_fatturato: ftvInfo.totaleSaldo,
      ftv_dettaglio: ftvInfo.dettaglio,
      fatture_acquisto: fattureAcquisto,
      ordini_fornitore: ordiniFornitore,
      of_count: ofDocs.length,
      ddt_count: ddtDocs.length,
      override: override || null,
      ...cls
    });
  }

  // Aggiunge eventuali documenti Giobby (OC/OF/FTV/DDT) non collegati a nessun cantiere
  const unlinkedGroups = new Map();
  for (const d of (cruscottoStore?.giobbyDocs || [])) {
    const idStr = String(d?.id || '');
    const gidStr = String(d?.giobby_id || '');
    if ((idStr && linkedDocIds.has(idStr)) || (gidStr && linkedDocIds.has(gidStr))) continue;
    const dt = docDateStr(d);
    if (!isWithinCutoff(dt, effCutoff)) continue;
    if (year && dt && !dt.startsWith(String(year))) continue;

    const ref = String(d.reference || d.client_name || '').trim();
    if (!ref) continue;
    const key = `giobby:${normalizeKey(ref)}`;
    if (!unlinkedGroups.has(key)) {
      unlinkedGroups.set(key, { key, ref, docs: [] });
    }
    unlinkedGroups.get(key).docs.push(d);
  }

  let _bilUnlinkedIdx = 0;
  for (const g of unlinkedGroups.values()) {
    if (++_bilUnlinkedIdx % 100 === 0) yield;
    const ofDocs = g.docs.filter(d => d.doc_type === 'OF');
    const ddtDocs = g.docs.filter(d => d.doc_type === 'DDT');
    const ocDocs = g.docs.filter(d => d.doc_type === 'OC');
    const ftvDocs = g.docs.filter(d => d.doc_type === 'FTV' || d.doc_type === 'NCV');
    // Ignora gruppi con solo EM/DDT isolati senza importi né OF/OC/FTV
    if (ofDocs.length === 0 && ocDocs.length === 0 && ftvDocs.length === 0) continue;

    const ftvInfo = classifyFtvDocs(ftvDocs, effCutoff);
    const costiMat = round2(ofDocs.reduce((s, d) => s + sumDocTotal(d), 0));
    const ricavo = round2(ocDocs.reduce((s, d) => s + sumDocTotal(d), 0));
    const override = overrides[g.key] || null;

    const cls = classifyCommessaRow({
      ricavo,
      costiTotali: costiMat,
      costiMateriali: costiMat,
      costiPosa: 0,
      ofCount: ofDocs.length,
      ddtCount: ddtDocs.length,
      statoSal: 'SOLO_GIOBBY',
      ftvInfo,
      inStoricoAi: false,
      isUnlinkedGiobby: true,
      override
    });

    const firstDoc = ocDocs[0] || ofDocs[0] || ftvDocs[0];
    const fattureAcquisto = matchFtaForCommessa(cachedFtaStore, valuationsByCommessa, '', '', g.ref, effCutoff);
    const ordiniFornitore = ofDocs.map(d => ({
      numero: d.doc_number || String(d.id || ''),
      data: docDateStr(d),
      fornitore: String(d.contact_name || d.supplier_name || '').trim(),
      totale: round2(sumDocTotal(d)),
      giobby_url: d.giobby_url || buildGiobbyDocUrl('OF', d.giobby_id || d.id)
    }));

    const supplierSet = new Set();
    for (const f of fattureAcquisto) {
      if (f.fornitore && f.fornitore !== '-') supplierSet.add(f.fornitore);
    }
    for (const o of ordiniFornitore) {
      if (o.fornitore && o.fornitore !== '-') supplierSet.add(o.fornitore);
    }
    const fornitoreLabel = [...supplierSet].join(', ') || '-';

    rows.push({
      commessa_key: g.key,
      cantiere_id: '',
      codice: firstDoc ? `${firstDoc.doc_type}-${firstDoc.doc_number}` : 'GIOBBY',
      cliente: g.ref,
      fornitore: fornitoreLabel,
      titolo: `Documenti Giobby non collegati (${g.docs.length})`,
      agente: '-',
      stato_operativo: 'SOLO_GIOBBY',
      in_storico_ai: false,
      is_unlinked_giobby: true,
      giobby_url: firstDoc ? buildGiobbyDocUrl(firstDoc.doc_type, firstDoc.giobby_id || firstDoc.id) : '',
      ricavo_previsto: ricavo,
      costi_materiali: costiMat,
      costi_posa: 0,
      costi_totali: costiMat,
      fatturato_cliente: ftvInfo.totaleFatturato,
      incassato_cliente: ftvInfo.totaleIncassato,
      acconti_fatturati: ftvInfo.totaleAcconti,
      acconti_incassati: ftvInfo.totaleAccontiIncassati,
      acconti_da_incassare: ftvInfo.totaleAccontiDaIncassare,
      fatture_ordinarie: ftvInfo.totaleFattureOrdinarie,
      note_credito_clienti: ftvInfo.totaleNoteCredito,
      saldo_fatturato: ftvInfo.totaleSaldo,
      ftv_dettaglio: ftvInfo.dettaglio,
      fatture_acquisto: fattureAcquisto,
      ordini_fornitore: ordiniFornitore,
      of_count: ofDocs.length,
      ddt_count: ddtDocs.length,
      override: override || null,
      ...cls
    });
  }

  // Calcola totali globali prima dei filtri tabella
  const summary = {
    cutoff_date: effCutoff,
    totale_commesse: rows.length,
    lavori_in_corso_count: 0,
    lavori_in_corso_eur: 0,
    fatture_da_emettere_count: 0,
    fatture_da_emettere_eur: 0,
    acconti_da_clienti_eur: 0,
    fatture_da_ricevere_count: 0,
    fatture_da_ricevere_eur: 0,
    da_rendere_rivendere_eur: 0,
    anticipi_fornitori_eur: 0,
    competenza_ok_count: 0,
    anomalie_count: 0
  };

  for (const r of rows) {
    if (r.voce_bilancio === 'COMPETENZA_OK') summary.competenza_ok_count++;
    else if (r.voce_bilancio === 'LAVORI_IN_CORSO') {
      summary.lavori_in_corso_count++;
      summary.lavori_in_corso_eur += r.valore_bilancio;
    } else if (r.voce_bilancio === 'FATTURE_DA_EMETTERE') {
      summary.fatture_da_emettere_count++;
      summary.fatture_da_emettere_eur += r.valore_bilancio;
    } else if (r.voce_bilancio === 'FATTURE_DA_RICEVERE') {
      summary.fatture_da_ricevere_count++;
      summary.fatture_da_ricevere_eur += r.valore_bilancio;
    } else if (r.voce_bilancio === 'DA_RENDERE' || r.voce_bilancio === 'DA_RIVENDERE') {
      summary.da_rendere_rivendere_eur += r.valore_bilancio;
    } else if (r.voce_bilancio === 'ANTICIPO_FORNITORE') {
      summary.anticipi_fornitori_eur += r.valore_bilancio;
    }

    if (r.acconti_da_clienti > 0) summary.acconti_da_clienti_eur += r.acconti_da_clienti;
    if (r.costo_posa_atteso > 0) {
      summary.fatture_da_ricevere_count++;
      summary.fatture_da_ricevere_eur += r.costo_posa_atteso;
    }
    if (r.anomalie.length > 0) summary.anomalie_count++;
  }

  for (const ant of anticipiFornitori) {
    if (isWithinCutoff(ant.data, effCutoff)) {
      summary.anticipi_fornitori_eur += Number(ant.importo) || 0;
    }
  }

  for (const k of Object.keys(summary)) {
    if (k.endsWith('_eur')) summary[k] = round2(summary[k]);
  }

  // Applica filtri per la vista tabellare
  // INT-04: Deduplica globale e isolamento FTA ambigue (nessuna doppia attribuzione economica > importo originale)
  const ftaOccurrences = new Map();
  for (const r of rows) {
    for (const f of (r.fatture_acquisto || [])) {
      const k = f.stable_key || (f.id ? `romagna:FTA:${f.id}` : `${normalizeInvNum(f.numero)}|${normalizeKey(f.fornitore)}`);
      if (!ftaOccurrences.has(k)) ftaOccurrences.set(k, []);
      ftaOccurrences.get(k).push({ row: r, f });
    }
  }
  const documentiAmbiguiFta = [];
  for (const [k, occs] of ftaOccurrences.entries()) {
    if (occs.length <= 1) continue;
    const hasValuation = occs.some(o => o.f.from_valuation);
    const allSegSplit = occs.every(o => o.f.is_segment_split);
    if (allSegSplit) {
      const maxOrig = Math.max(...occs.map(o => Number(o.f.orig_totale ?? o.f.totale) || 0));
      let running = 0;
      for (const o of occs) {
        const val = Number(o.f.totale) || 0;
        const allowed = Math.max(0, round2(Math.min(val, maxOrig - running)));
        o.f.totale = allowed;
        running = round2(running + allowed);
      }
      continue;
    }
    if (hasValuation) {
      let claimed = false;
      for (const o of occs) {
        if (o.f.from_valuation && !claimed) {
          claimed = true;
        } else {
          o.row.fatture_acquisto = (o.row.fatture_acquisto || []).filter(x => x !== o.f);
        }
      }
      continue;
    }
    // Documento ambiguo su >= 2 commesse senza ripartizione per segmento: non assegnare arbitrariamente
    documentiAmbiguiFta.push({
      key: k,
      numero: occs[0].f.numero,
      fornitore: occs[0].f.fornitore,
      totale: occs[0].f.orig_totale ?? occs[0].f.totale,
      commesse_candidate: occs.map(o => o.row.codice || o.row.commessa_key)
    });
    for (const o of occs) {
      o.row.fatture_acquisto = (o.row.fatture_acquisto || []).filter(x => x !== o.f);
    }
  }

    const baseEntry = {
      rows,
      summary,
      anticipi_fornitori: anticipiFornitori.filter(a => isWithinCutoff(a.data, effCutoff)),
      documenti_ambigui_fta: documentiAmbiguiFta
    };
    if (_bilancioBaseCache.size >= 2) {
      const oldestKey = _bilancioBaseCache.keys().next().value;
      if (oldestKey) _bilancioBaseCache.delete(oldestKey);
    }
    _bilancioBaseCache.set(baseCacheKey, baseEntry);
    return { ok: true, baseEntry };
}

function filterAndFormatBilancioResult(baseEntry, { query = '', voce = '', onlyAnomalies = false, onlyNoSaldo = false, onlyFtaNoSaldo = false } = {}) {
  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const voceFilter = String(voce || '').toUpperCase().trim();

  let filteredRows = baseEntry.rows;
  if (terms.length > 0) {
    filteredRows = filteredRows.filter(r => {
      const hay = [r.codice, r.cliente, r.fornitore, r.titolo, r.agente, r.voce_label, r.override?.nota].filter(Boolean).join(' ').toLowerCase();
      return terms.every(t => hay.includes(t));
    });
  }
  if (voceFilter) {
    filteredRows = filteredRows.filter(r => r.voce_bilancio === voceFilter);
  } else {
    filteredRows = filteredRows.filter(r => r.voce_bilancio !== 'ESCLUDI');
  }
  if (onlyAnomalies) {
    filteredRows = filteredRows.filter(r => r.anomalie.length > 0);
  }
  if (onlyNoSaldo) {
    filteredRows = filteredRows.filter(r => !r.has_saldo && r.voce_bilancio !== 'ESCLUDI');
  }
  if (onlyFtaNoSaldo) {
    filteredRows = filteredRows.filter(r =>
      !r.has_saldo &&
      r.voce_bilancio !== 'ESCLUDI' &&
      (r.fatture_acquisto || []).length > 0
    );
  }

  // Ordina mettendo prima le voci con impatto bilancio / anomalie
  const priority = {
    LAVORI_IN_CORSO: 1,
    FATTURE_DA_EMETTERE: 2,
    FATTURE_DA_RICEVERE: 3,
    ACCONTI_DA_CLIENTI: 4,
    DA_RENDERE: 5,
    DA_RIVENDERE: 5,
    ANTICIPO_FORNITORE: 6,
    DA_VERIFICARE: 7,
    COMPETENZA_OK: 8,
    ESCLUDI: 9
  };
  filteredRows.sort((a, b) => {
    const pa = priority[a.voce_bilancio] ?? 99;
    const pb = priority[b.voce_bilancio] ?? 99;
    if (pa !== pb) return pa - pb;
    return (b.valore_bilancio + b.costi_totali) - (a.valore_bilancio + a.costi_totali);
  });

  return {
    ok: true,
    summary: baseEntry.summary,
    voci: Object.values(VOCI_BILANCIO),
    anticipi_fornitori: baseEntry.anticipi_fornitori,
    documenti_ambigui_fta: baseEntry.documenti_ambigui_fta,
    total_filtered: filteredRows.length,
    rows: filteredRows
  };
}

export function getBilancioCompetenza(opts = {}, user = {}, config = {}) {
  const { cutoffDate = '', year = '' } = opts;
  const today = new Date().toISOString().slice(0, 10);
  const effCutoff = String(cutoffDate || (year ? `${year}-12-31` : today)).slice(0, 10);
  const userCacheScope = user?.role === 'ADMIN' ? 'ADMIN' : `${user?.role || ''}|${user?.user || ''}`;
  const baseCacheKey = `${effCutoff}|${year}|${userCacheScope}|${getBilancioDataVersionKey(config)}`;
  let baseEntry = _bilancioBaseCache.get(baseCacheKey);
  if (!baseEntry) {
    const built = _runBilGenSync(buildBilancioBaseEntryGen(effCutoff, year, baseCacheKey, user, config, null));
    if (!built?.ok) return built;
    baseEntry = built.baseEntry;
  }
  return filterAndFormatBilancioResult(baseEntry, opts);
}

export async function getBilancioCompetenzaAsync(opts = {}, user = {}, config = {}) {
  const { cutoffDate = '', year = '' } = opts;
  const today = new Date().toISOString().slice(0, 10);
  const effCutoff = String(cutoffDate || (year ? `${year}-12-31` : today)).slice(0, 10);
  const userCacheScope = user?.role === 'ADMIN' ? 'ADMIN' : `${user?.role || ''}|${user?.user || ''}`;
  const baseCacheKey = `${effCutoff}|${year}|${userCacheScope}|${getBilancioDataVersionKey(config)}`;
  let baseEntry = _bilancioBaseCache.get(baseCacheKey);
  if (!baseEntry) {
    let inflight = _bilancioInFlight.get(baseCacheKey);
    if (!inflight) {
      inflight = (async () => {
        const marginalita = await computeMarginalitaAndCashflowAsync(
          { limit: 5000, includeStoricoAi: true, includeDetailDocs: true },
          user,
          config
        );
        if (!marginalita?.ok) {
          return { ok: false, error: marginalita?.error || 'Impossibile calcolare i dati commesse.' };
        }
        await _yieldBilancio();
        return _runBilGenAsync(buildBilancioBaseEntryGen(effCutoff, year, baseCacheKey, user, config, marginalita));
      })();
      _bilancioInFlight.set(baseCacheKey, inflight);
    }
    let built;
    try {
      built = await inflight;
    } finally {
      if (_bilancioInFlight.get(baseCacheKey) === inflight) {
        _bilancioInFlight.delete(baseCacheKey);
      }
    }
    if (!built?.ok) return built;
    baseEntry = built.baseEntry;
  }
  return filterAndFormatBilancioResult(baseEntry, opts);
}

export function saveBilancioOverride(commessaKey, payload = {}, user = {}, config = {}) {
  const key = normalizeKey(commessaKey);
  if (!key) return { ok: false, error: 'commessa_key obbligatoria' };

  const store = readPillarStore(config);
  if (!store.bilancio_overrides || typeof store.bilancio_overrides !== 'object') {
    store.bilancio_overrides = {};
  }

  store.bilancio_overrides[key] = {
    forza_voce: payload.forza_voce ? String(payload.forza_voce).toUpperCase().trim() : '',
    valore_rettificato: payload.valore_rettificato !== '' && payload.valore_rettificato != null
      ? round2(Number(payload.valore_rettificato))
      : null,
    costo_posa_atteso: payload.costo_posa_atteso !== '' && payload.costo_posa_atteso != null
      ? round2(Number(payload.costo_posa_atteso))
      : null,
    nota: String(payload.nota || '').trim(),
    updated_by: user?.user || user?.role || 'ADMIN',
    updated_at: new Date().toISOString()
  };

  writePillarStore(store, config);
  return { ok: true, commessa_key: key, override: store.bilancio_overrides[key] };
}

export function deleteBilancioOverride(commessaKey, config = {}) {
  const key = normalizeKey(commessaKey);
  const store = readPillarStore(config);
  if (store.bilancio_overrides && store.bilancio_overrides[key]) {
    delete store.bilancio_overrides[key];
    writePillarStore(store, config);
    return { ok: true };
  }
  return { ok: false, error: 'Override non trovato' };
}

export function addAnticipoFornitore(payload = {}, user = {}, config = {}) {
  const fornitore = String(payload.fornitore || '').trim();
  const importo = round2(Number(payload.importo) || 0);
  if (!fornitore || importo <= 0) {
    return { ok: false, error: 'Fornitore e importo > 0 sono obbligatori' };
  }
  const store = readPillarStore(config);
  if (!Array.isArray(store.bilancio_anticipi_fornitori)) {
    store.bilancio_anticipi_fornitori = [];
  }
  const item = {
    id: `ant-${crypto.randomUUID().slice(0, 8)}`,
    fornitore,
    documento: String(payload.documento || '').trim(),
    data: String(payload.data || new Date().toISOString().slice(0, 10)).slice(0, 10),
    importo,
    nota: String(payload.nota || '').trim(),
    created_by: user?.user || user?.role || 'ADMIN',
    created_at: new Date().toISOString()
  };
  store.bilancio_anticipi_fornitori.push(item);
  writePillarStore(store, config);
  return { ok: true, item };
}

export function deleteAnticipoFornitore(id, config = {}) {
  const store = readPillarStore(config);
  const before = (store.bilancio_anticipi_fornitori || []).length;
  store.bilancio_anticipi_fornitori = (store.bilancio_anticipi_fornitori || []).filter(x => x.id !== id);
  if (store.bilancio_anticipi_fornitori.length === before) {
    return { ok: false, error: 'Anticipo non trovato' };
  }
  writePillarStore(store, config);
  return { ok: true };
}
