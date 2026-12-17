import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { APP_ROOT } from './env.js';

const execFileAsync = promisify(execFile);
const CONTEGGIO_TEMPLATE_PATH = path.join(APP_ROOT, 'data', 'templates', 'conteggi_XOK2.ods');
const CONTEGGIO_AGENT_TEMPLATE_PATH = path.join(APP_ROOT, 'data', 'templates', 'conteggi_X_AGENTI.ods');
const CONTEGGIO_FALLBACK_DOWNLOADS = 'C:\\Users\\Utente\\Downloads\\conteggi XOK2.ods';
const CONTEGGIO_OUT_DIR = path.join(APP_ROOT, 'data', 'conteggi_x');
const PLAUD_PDF_DIR = path.join(APP_ROOT, 'data', 'plaud_pdfs');
const PREFILL_SCRIPT_PATH = path.join(APP_ROOT, 'scripts', 'prefill_conteggio_x.py');
import { readJsonRecover, writeJsonAtomic } from './safe-json.js';
import { loadCruscottoStore, resolveCruscottoPath, invalidateCruscottoCache } from './connectors/cruscotto.js';
import { buildGiobbyDocUrl, enrichDocsWithGiobbyDetailTotals } from './connectors/giobby-live.js';
import {
  buildPurchasePriceIndex,
  estimateRowPurchaseCost,
  isNonMaterialRow,
  searchInvoicesForProduct,
  searchWarehouseCatalog,
  searchPurchasePriceCandidates
} from './connectors/purchase-prices.js';
import { getCruscottoOperativo } from './cruscotto-operativo.js';
import { computeMarginalitaAndCashflow } from './genesy-hub-engine.js';
import { readPillarStore } from './genesy-hub-store.js';
import { isPureServiceOrNoteLine } from './nc/giobby-sync.js';
import { buildMerceAssociations } from './merce-commesse.js';
import { isCommessaVisibleToUser } from './auth.js';
import { getMagazzinoListiniOverview, readConciliazioneGiobbySync } from './magazzino-listini.js';
import { readMasterConciliazioneMap, buildMasterPriceIndexFromItems, matchMasterPrice, roundPrice4 } from './price-source.js';
import { createTicket } from './tickets-store.js';
import { archiveToStoricoAi, getStoricoAiKeys, isInStoricoAi, extractFtvBillingCodes, SALDO_CODES } from './storico-ai.js';

const STORE_PATH = path.join(APP_ROOT, 'data', 'gestione_commesse_store.json');
const genesyPaymentsCache = new Map();

function norm(v) {
  return String(v || '').toLowerCase().trim();
}

function normalizeCode(v) {
  return String(v || '').toUpperCase().trim();
}

export function readGestioneCommesseStore() {
  const dataDir = path.dirname(STORE_PATH);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  if (!fs.existsSync(STORE_PATH)) {
    return { items: {}, updatedAt: null };
  }
  const parsed = readJsonRecover(STORE_PATH);
  return {
    items: parsed && typeof parsed.items === 'object' && !Array.isArray(parsed.items) ? parsed.items : {},
    updatedAt: parsed?.updatedAt || null
  };
}

function writeGestioneCommesseStore(store) {
  const dataDir = path.dirname(STORE_PATH);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  writeJsonAtomic(STORE_PATH, {
    items: store.items || {},
    updatedAt: new Date().toISOString()
  });
}

/**
 * Ricava il numero di fatture da emettere dal campo "pagamenti" della conferma ordine Genesy.
 * Supporta formati testuali come:
 * - "30% acconto + 40% magazzino + 20% fine posa + 10% saldo"
 * - "50% ordine - 50% fine lavori"
 * - "4 rate" / "3 fatture" / array JSON di scadenze
 */
const GENESY_STANDARD_PAGAMENTI =
  '40% a titolo di acconto alla conferma del preventivo; 40% secondo acconto al momento dell\'avviso di merce pronta; 15% ad avvenuto completamento della posa del pavimento o rivestimento; saldo al termine dei lavori.';
const GENESY_STANDARD_TRANCHES = [
  '40% acconto conferma preventivo',
  '40% secondo acconto merce pronta',
  '15% fine posa pavimento/rivestimento',
  'Saldo al termine dei lavori'
];

export function parsePagamentiToInvoiceCount(rawPagamenti) {
  if (!rawPagamenti) {
    return {
      count: 4,
      raw: GENESY_STANDARD_PAGAMENTI,
      source: 'genesy_standard',
      tranches: GENESY_STANDARD_TRANCHES
    };
  }

  if (Array.isArray(rawPagamenti)) {
    const clean = rawPagamenti.map(x => String(x || '').trim()).filter(Boolean);
    if (clean.length > 0) {
      return {
        count: Math.min(8, Math.max(1, clean.length)),
        raw: clean.join(' | '),
        source: 'genesy_pagamenti',
        tranches: clean
      };
    }
  }

  const raw = typeof rawPagamenti === 'object'
    ? JSON.stringify(rawPagamenti)
    : String(rawPagamenti || '').trim();

  if (!raw) {
    return {
      count: 4,
      raw: GENESY_STANDARD_PAGAMENTI,
      source: 'genesy_standard',
      tranches: GENESY_STANDARD_TRANCHES
    };
  }

  // Normalizza eventuali <br> HTML, rimuove tag HTML e protegge "+ iva" prima dello split su "+"
  const normalized = raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\+\s*iva\b/gi, 'più IVA')
    .trim();

  // 1. Cerca percentuali esplicite (es. 30%, 40%, 20%, 10%)
  const pctMatches = normalized.match(/\d+(?:[.,]\d+)?\s*%/g);
  if (pctMatches && pctMatches.length >= 1) {
    const parts = normalized
      .split(/\s*[+;\n/|]\s*|\s+-\s+/)
      .map(s => s.trim())
      .filter(Boolean);
    const count = Math.min(8, Math.max(pctMatches.length, parts.length >= pctMatches.length ? parts.length : pctMatches.length));
    return {
      count,
      raw,
      source: 'genesy_pagamenti',
      tranches: parts.length >= pctMatches.length ? parts : pctMatches
    };
  }

  // 2. Cerca indicazioni numeriche esplicite tipo "3 fatture", "4 rate", "2 tranche"
  const explicitNum = normalized.match(/\b([1-8])\s*(?:fattur[ae]|rat[ae]|tranch[es]?|accont[io]\s*\+\s*saldo)\b/i);
  if (explicitNum) {
    const count = Number(explicitNum[1]);
    return { count, raw, source: 'genesy_pagamenti', tranches: [] };
  }

  // 3. Separa per delimitatori comuni (+, ;, |, a capo)
  const splitParts = normalized
    .split(/\s*[+;\n|]\s*/)
    .map(s => s.trim())
    .filter(s => s.length >= 3);
  if (splitParts.length >= 2 && splitParts.length <= 8) {
    return { count: splitParts.length, raw, source: 'genesy_pagamenti', tranches: splitParts };
  }

  // 4. Riconoscimento singola fattura / pagamento unico (es. "saldo a fine lavori", "unica soluzione", "bonifico", ecc.)
  if (
    /saldo\s+(?:a\s+)?(?:fine\s+lavori|consegna|fine\s+posa|all['’]ordine)|unica\s+soluzione|rimessa\s+diretta|bonifico|vista\s+fattura|anticipato\s+100|contanti|assegno|fine\s+lavori/i.test(normalized) ||
    splitParts.length === 1
  ) {
    return { count: 1, raw, source: 'genesy_pagamenti', tranches: [normalized] };
  }

  return { count: 1, raw, source: 'genesy_pagamenti', tranches: [normalized] };
}

export async function fetchGenesyPagamentiMap(sede = 'romagna', config = {}) {
  const s = norm(sede) === 'bologna' ? 'bologna' : 'romagna';
  const cached = genesyPaymentsCache.get(s);
  if (cached && (Date.now() - cached.fetchedAt) < 10 * 60 * 1000) {
    return cached.map;
  }

  const url = s === 'bologna' ? (config.GENESY_BO_SUPABASE_URL || '') : (config.GENESY_SUPABASE_URL || '');
  const anonKey = s === 'bologna' ? (config.GENESY_BO_SUPABASE_ANON_KEY || '') : (config.GENESY_SUPABASE_ANON_KEY || '');
  const serviceKey = s === 'bologna' ? (config.GENESY_BO_SUPABASE_SERVICE_ROLE_KEY || '') : (config.GENESY_SUPABASE_SERVICE_ROLE_KEY || '');
  const email = s === 'bologna' ? (config.GENESY_BO_EMAIL || config.GENESY_EMAIL || '') : (config.GENESY_EMAIL || '');
  const password = s === 'bologna' ? (config.GENESY_BO_PASSWORD || config.GENESY_PASSWORD || '') : (config.GENESY_PASSWORD || '');

  const map = new Map();
  if (!url || (!serviceKey && (!anonKey || !email || !password))) {
    return map;
  }

  try {
    let bearer = serviceKey;
    if (!bearer) {
      const authRes = await fetch(`${url.replace(/\/$/, '')}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: { apikey: anonKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
        signal: AbortSignal.timeout(8000)
      });
      if (!authRes.ok) return map;
      const authJson = await authRes.json();
      bearer = authJson.access_token || '';
    }
    if (!bearer) return map;

    for (let offset = 0; offset < 3000; offset += 1000) {
      const qUrl = `${url.replace(/\/$/, '')}/rest/v1/quotes?select=id,number,extra_fields,notes&or=(deleted.is.null,deleted.eq.false)&order=date.desc&limit=1000&offset=${offset}`;
      const res = await fetch(qUrl, {
        headers: { apikey: serviceKey || anonKey, Authorization: `Bearer ${bearer}` },
        signal: AbortSignal.timeout(10000)
      });
      if (!res.ok) break;
      const rows = await res.json();
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const q of rows) {
        const ef = q.extra_fields && typeof q.extra_fields === 'object' ? q.extra_fields : {};
        const pag =
          ef.pagamenti ??
          ef.pagamento ??
          ef.payments ??
          ef.paymentTerms ??
          ef.payment_terms ??
          ef.condizioniPagamento ??
          ef.condizioni_pagamento ??
          '';
        const code = normalizeCode(ef.quoteCode || '');
        if (q.id) map.set(String(q.id), pag);
        if (code) map.set(code, pag);
      }
      if (rows.length < 1000) break;
    }
    genesyPaymentsCache.set(s, { fetchedAt: Date.now(), map });
  } catch {
    // Fallback silenzioso su store locale
  }
  return map;
}

import { classifyFtvPaid } from './utils.js';
export { classifyFtvPaid };

function findMatchedFtvDocsForCommessa(commessa, code, giobbyFtvDocs = []) {
  const codeLow = norm(code);
  const quoteDate = String(commessa?.quote_date || '').slice(0, 10);
  const clientTokens = norm(commessa?.client_name || '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 3);

  const byId = new Map();
  for (const d of giobbyFtvDocs) {
    const hayRef = norm(`${d.reference || ''} ${(d.rows || []).map(r => r.description || '').join(' ')}`);
    if (codeLow && codeLow.length >= 3 && hayRef.includes(codeLow)) {
      byId.set(String(d.id), d);
      continue;
    }
    if (clientTokens.length >= 2) {
      const contactLow = norm(d.contact_name || '');
      if (clientTokens.every(t => contactLow.includes(t))) {
        // Se il documento cita esplicitamente un altro codice commessa alfanumerico di 4 caratteri, escludilo
        const otherCodes = (String(d.reference || '').match(/\b(?=[A-Z0-9]*\d)[A-Z0-9]{4}\b/gi) || []).map(x => norm(x));
        if (otherCodes.length > 0 && !otherCodes.includes(codeLow)) continue;
        // Evita fatture molto antecedenti alla data ordine
        const dDate = String(d.doc_date || '').slice(0, 10);
        if (quoteDate && dDate && dDate < quoteDate) continue;
        byId.set(String(d.id), d);
      }
    }
  }
  return Array.from(byId.values()).sort((a, b) => String(a.doc_date || '').localeCompare(String(b.doc_date || '')));
}

const MERCE_FLOW_RANK = {
  documenti_non_associati: 0,
  da_verificare: 0,
  ripristino: 0,
  in_attesa: 1,
  in_lavorazione: 1,
  ordinata: 2,
  entrata_parziale: 3,
  entrata_da_verificare: 3,
  a_magazzino: 3,
  consegna_parziale: 4,
  consegna_da_verificare: 4,
  consegnata: 4
};

const RIPRISTINO_NON_MATERIAL_LINE = /^(?:riferimento\s+a\b|rif\.?\s+|odv\b|oda\b|pdv\b|sconto\b|extra\s*sconto\b|arrotondamento\b|trasporto\b|pulizia\b|smaltimento\b|note\b|luogo\s+lavoro\b|totale\s+area\b|da\s+verificare\b|cila\b|scia\b|intervento\b)/i;
const RIPRISTINO_MATERIAL_KEYWORDS = /\b(?:battiscopa|zoccolino|parquet|liston[ei]|listell[oi]|planci[ae]|tavol[ae]|spina|spc|laminat[oi]|pvc|wpc|deck(?:ing)?|mdf|rivestiment[oi]|profil[oi]|scivol[oi]|sogli[ae]|magatell[oi]|tubolar[ei]|clip|vit[ei]|coll[ae]|adesiv[oi]|stucco|materassin[oi]|tappetin[oi]|dogh[ei]|gradin[oi]|scalin[oi]|fornitura)\b/i;

function isRipristinoOnlyInOc(info, docById, isNonMaterial) {
  const ocRefs = (info?.documents || []).filter(d => d.type === 'OC');
  if (!ocRefs.length) return false;
  const ocDocs = ocRefs
    .map(ref => docById.get(`DOC-OC-${ref.id}`) || docById.get(String(ref.id)))
    .filter(Boolean);
  if (!ocDocs.length) return false;

  const rows = ocDocs.flatMap(d => Array.isArray(d.rows) ? d.rows : []);
  if (!rows.length) return false;

  let hasRipristino = false;
  for (const row of rows) {
    if (!row || row.is_excluded) continue;
    const desc = String(row.description || '').trim();
    const code = String(row.code || row.item_code || '').trim().toUpperCase();
    if (!desc && !code) continue;

    // La riga di servizio "Ripristino parquet..." contiene la parola parquet ma è il servizio stesso
    if (/ripristin/i.test(desc)) {
      // Escludi righe che abbinano esplicitamente fornitura di altri materiali (es. "ripristino e fornitura battiscopa")
      if (/\b(?:fornitura|battiscopa|zoccolino|profil[oi]|scivol[oi]|sogli[ae]|spc|wpc|mdf|laminat[oi]|rivestiment[oi]|deck(?:ing)?)\b/i.test(desc)) {
        return false;
      }
      hasRipristino = true;
      continue;
    }

    // Qualsiasi codice articolo reale (non fittizio tipo 000000001 / SRV-...) indica un materiale da ordinare
    if (code && !/^0+$/.test(code) && !/^SRV-/i.test(code)) {
      return false;
    }

    // Ignora righe nota, riferimenti PDV/ODV/ODA, sconti, trasporto, pulizia, ecc.
    if (RIPRISTINO_NON_MATERIAL_LINE.test(desc)) continue;

    // Se cita materiali fisici da ordinare -> non è solo ripristino
    if (RIPRISTINO_MATERIAL_KEYWORDS.test(desc)) {
      return false;
    }

    // Altre righe con quantità positiva che non sono servizi/note pure -> non è solo ripristino
    const qty = Number(String(row.qty_oc ?? row.qty ?? row.quantity ?? '').replace(',', '.'));
    if (Number.isFinite(qty) && qty > 0 && !isNonMaterial(desc, code, qty)) {
      return false;
    }
  }
  return hasRipristino;
}

function deriveMerceStatus(regiaRow, info, isRipristinoOnly = false) {
  // Flusso documenti Giobby: OC -> OF/OdA (ordinata) -> EM (in magazzino) -> DDT uscita (consegnata)
  if (info.hasDdt) {
    if (info.delivery === 'complete') return 'consegnata';
    if (info.delivery === 'partial') return 'consegna_parziale';
    return 'consegna_da_verificare';
  }
  if (info.documents.some(doc => doc.type === 'EM')) {
    if (info.receipt === 'complete') return 'a_magazzino';
    if (info.receipt === 'partial') return 'entrata_parziale';
    return 'entrata_da_verificare';
  }
  if (info.allInWarehouse) {
    return 'a_magazzino';
  }
  if (info.documents.some(doc => doc.type === 'OF')) {
    return 'ordinata';
  }
  if (isRipristinoOnly) {
    return 'ripristino';
  }
  if (regiaRow && (Number(regiaRow.lavorazioni_pending || 0) > 0 || Number(regiaRow.lavorazioni_esterne_open || 0) > 0)) {
    return 'in_lavorazione';
  }
  if (info.pending) return 'da_verificare';
  if (info.documents.some(doc => doc.type === 'OC')) return 'in_attesa';
  return 'documenti_non_associati';
}

function resolveMerceState(savedOverride, autoMerce) {
  if (!savedOverride) return { state: autoMerce, manualActive: false, autoAdvanced: false };
  const overrideRank = MERCE_FLOW_RANK[savedOverride] ?? -1;
  const autoRank = MERCE_FLOW_RANK[autoMerce] ?? -1;
  // Se su Giobby viene emesso un nuovo documento più avanti nel flusso (OC -> OF -> EM -> DDT), avanza automaticamente
  if (autoRank > overrideRank) {
    return { state: autoMerce, manualActive: false, autoAdvanced: true };
  }
  return { state: savedOverride, manualActive: true, autoAdvanced: false };
}

function deriveAvanzamentoStatus(regiaRow, commessa, isRipristino, saved = {}, ddtInfo = { hasDdt: false, ddtCoversCommessa: false }) {
  if (saved.avanzamento_override) {
    if (isRipristino && saved.avanzamento_override === 'fine_esecuzione_pavimento') {
      return 'lavori_finiti';
    }
    return saved.avanzamento_override;
  }
  if (ddtInfo.ddtCoversCommessa) {
    return 'lavori_finiti';
  }
  if (regiaRow?.semaforo === 'ROSSO' && Array.isArray(regiaRow.blocchi) && regiaRow.blocchi.length > 0) {
    return 'bloccato';
  }
  if (regiaRow?.data_posa) {
    const today = new Date().toISOString().slice(0, 10);
    if (regiaRow.data_posa <= today) return 'in_esecuzione';
    return 'calendarizzato';
  }
  const st = norm(commessa?.operational_status);
  if (st === 'history' || st === 'archived') return 'lavori_finiti';
  return 'in_attesa';
}

function listPlaudPdfFiles(config = {}) {
  const dirs = [PLAUD_PDF_DIR];
  if (config?.PLAUD_PDF_DIR && fs.existsSync(config.PLAUD_PDF_DIR)) {
    dirs.unshift(config.PLAUD_PDF_DIR);
  }
  const files = [];
  const seen = new Set();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/\.pdf$/i.test(name)) continue;
        const full = path.join(dir, name);
        if (seen.has(name.toLowerCase())) continue;
        try {
          const st = fs.statSync(full);
          if (!st.isFile()) continue;
          seen.add(name.toLowerCase());
          files.push({
            name,
            nameLow: norm(name),
            path: full,
            mtimeMs: st.mtimeMs
          });
        } catch {}
      }
    } catch {}
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

function matchPlaudPdfForCommessa(code, clientName, plaudFiles = []) {
  const codeLow = norm(code);
  if (codeLow && codeLow.length >= 3) {
    const byCode = plaudFiles.find(f => f.nameLow.includes(codeLow));
    if (byCode) return byCode;
  }
  const tokens = norm(clientName)
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 3);
  if (tokens.length >= 2) {
    const byClient = plaudFiles.find(f => tokens.every(t => f.nameLow.includes(t)));
    if (byClient) return byClient;
  }
  return null;
}

export async function getGestioneCommesse({ q = '', agente = '', merce = '', avanzamento = '', year = '2026', limit = 500 } = {}, user = {}, config = {}) {
  if (!fs.existsSync(PLAUD_PDF_DIR)) {
    fs.mkdirSync(PLAUD_PDF_DIR, { recursive: true });
  }
  const plaudFiles = listPlaudPdfFiles(config);
  const store = loadCruscottoStore(config);
  const manualStore = readGestioneCommesseStore();
  const regiaData = getCruscottoOperativo({ q, section: 'regia_pose', year, limit: 500 }, user, config);
  const regiaByCode = new Map((regiaData.regia_pose || []).map(r => [normalizeCode(r.commessa), r]));
  const margData = computeMarginalitaAndCashflow({ limit: 500, includeStoricoAi: true }, user, config);
  const margByCode = new Map((margData.cantieri || []).map(m => [normalizeCode(m.codice || m.id), m]));

  const [pagRomagna, pagBologna] = await Promise.all([
    fetchGenesyPagamentiMap('romagna', config),
    fetchGenesyPagamentiMap('bologna', config)
  ]);

  const isAdmin = user?.role === 'ADMIN';
  const storicoKeys = getStoricoAiKeys(config, { scope: 'magazzino' });
  const saldiEmessiStoricoKeys = getStoricoAiKeys(config, { closureSource: 'saldo_emesso' });
  const queryLow = norm(q);
  const agentLow = isAdmin ? norm(agente) : '';
  const commesse = Array.isArray(store?.commesse) ? store.commesse : [];
  const giobbyDocs = Array.isArray(store?.giobbyDocs) ? store.giobbyDocs : [];
  const giobbyFtvDocs = giobbyDocs.filter(d => String(d.doc_type || '').toUpperCase() === 'FTV');
  const manualMerceLinks = {};
  for (const [k, item] of Object.entries(manualStore.items || {})) {
    if (Array.isArray(item?.manual_merce_links) && item.manual_merce_links.length > 0) {
      manualMerceLinks[k] = item.manual_merce_links;
    }
  }
  const merceByCommessa = buildMerceAssociations(commesse, giobbyDocs, readPillarStore(config), isPureServiceOrNoteLine, { manualMerceLinks });
  const docById = new Map(giobbyDocs.map(d => [String(d.id), d]));

  const allAgentiSet = new Set();
  const rows = [];
  let hiddenUnlinkedCount = 0;
  for (const c of commesse) {
    if (!c || !isCommessaVisibleToUser(c, user)) continue;
    const code = normalizeCode(c.quote_code || c.id);
    const key = code || String(c.id);
    const saved = manualStore.items[key] || {};
    const isForcedVisible = Boolean(saved.force_visible);
    const st = norm(c.operational_status);
    if (!isForcedVisible && (st === 'archived' || st === 'deleted')) continue;
    if (isInStoricoAi(saldiEmessiStoricoKeys, c.quote_code, c.id)) continue;
    if (!isForcedVisible && isInStoricoAi(storicoKeys, c.quote_code, c.id)) continue;

    if (!isForcedVisible && year && year !== 'all') {
      const qDate = String(c.quote_date || '');
      const hasYear = qDate.startsWith(year) || code.includes(year.slice(-2));
      if (!hasYear && !regiaByCode.has(code)) continue;
    }

    const cliente = String(c.client_name || '-').trim();
    const agentName = String(c.agent_name || '-').trim();
    if (isAdmin && agentName && agentName !== '-') allAgentiSet.add(agentName);
    if (agentLow && agentLow !== 'all' && !norm(agentName).includes(agentLow)) continue;
    if (queryLow) {
      const hay = norm(`${code} ${cliente} ${agentName} ${c.city} ${c.genesy_reference}`);
      if (!hay.includes(queryLow)) continue;
    }

    const regiaRow = regiaByCode.get(code) || null;
    const isRipristino = Boolean(regiaRow?.is_ripristino_senza_forniture) || /ripristin|levigat|lamatur|carteggiat/i.test(`${c.genesy_notes || ''} ${c.operational_notes || ''}`);

    // Ricava pagamenti da Genesy (prima mappa live/cache, poi note locali)
    const sedePagMap = norm(c.sede_code) === 'bologna' ? pagBologna : pagRomagna;
    const rawPagamenti =
      sedePagMap.get(String(c.genesy_quote_id || '')) ||
      sedePagMap.get(code) ||
      c.genesy_pagamenti ||
      '';
    const parsedPag = parsePagamentiToInvoiceCount(rawPagamenti);
    // Documenti FTV collegati alla commessa (prima da c.docs, poi da match Giobby FTV + Marginalità)
    const linkedDocs = (Array.isArray(c.docs) ? c.docs : [])
      .map(d => docById.get(String(d.id)) || d)
      .filter(Boolean);
    const directFtv = linkedDocs
      .filter(d => String(d.doc_type || '').toUpperCase() === 'FTV')
      .sort((a, b) => String(a.doc_date || '').localeCompare(String(b.doc_date || '')));
    const ftvDocs = directFtv.length > 0 ? directFtv : findMatchedFtvDocsForCommessa(c, code, giobbyFtvDocs);
    const margInfo = margByCode.get(code) || null;
    const sf = margInfo?.stato_fatturazione || null;
    const autoEmesseCount = ftvDocs.length > 0 ? ftvDocs.length : Number(sf?.ftv_count || 0);
    const autoAllPaid = sf && Number(sf.totale_fatturato || 0) > 0 && Number(sf.totale_da_incassare || 0) <= 1;

    // Non usare un default fittizio a 4: se Genesy non specifica pagamenti, mostra solo le FTV effettivamente emesse (o 0)
    const nFatture = Number(saved.fatturazione_totale_attese) || (parsedPag.count > 0 ? parsedPag.count : autoEmesseCount);

    const savedTranches = Array.isArray(saved.fatture_dettaglio) ? saved.fatture_dettaglio : [];
    const fatture = [];
    for (let i = 0; i < nFatture; i++) {
      const doc = ftvDocs[i] || null;
      const ovTr = savedTranches[i] || {};
      const autoEmessa = Boolean(doc) || i < autoEmesseCount;
      const autoSaldata = doc ? classifyFtvPaid(doc) : (autoEmessa && autoAllPaid);
      const emessa = typeof ovTr.emessa === 'boolean' ? ovTr.emessa : autoEmessa;
      const saldata = typeof ovTr.saldata === 'boolean' ? ovTr.saldata : autoSaldata;
      fatture.push({
        numero: i + 1,
        totale: nFatture,
        label: parsedPag.tranches[i] || `${i + 1}/${nFatture}`,
        emessa,
        saldata,
        doc_number: doc?.doc_number || ovTr.doc_number || '',
        doc_date: doc?.doc_date || '',
        amount: doc?.total_amount ?? null
      });
    }

    const emesseCount = fatture.filter(f => f.emessa).length;
    const saldateCount = fatture.filter(f => f.saldata).length;

    // In questa vista il passaggio in storico avviene SOLO quando INTSAL / ESTSAL risulta pagato (o tutte le fatture risultano saldate)
    const hasPaidSaldoDoc = ftvDocs.some(d => {
      const fCodes = extractFtvBillingCodes(d);
      return fCodes.some(fc => SALDO_CODES.has(fc)) && classifyFtvPaid(d);
    });
    const hasAllInvoicesPaid = nFatture > 0 && saldateCount >= nFatture && emesseCount >= nFatture && !ftvDocs.some(d => !classifyFtvPaid(d));
    if (!isForcedVisible && (hasPaidSaldoDoc || hasAllInvoicesPaid)) continue;

    const hasUnpaidEmessa = fatture.some(f => f.emessa && !f.saldata);

    const ddtInfo = merceByCommessa.get(c);
    const isRipristinoOnly = isRipristinoOnlyInOc(ddtInfo, docById, isPureServiceOrNoteLine);
    const autoMerce = deriveMerceStatus(regiaRow, ddtInfo, isRipristinoOnly);
    const { state: merceState, manualActive: merceManual, autoAdvanced: merceAutoAdvanced } = resolveMerceState(saved.merce_override, autoMerce);
    const hasAnyGiobbyLink = ddtInfo.documents.length > 0 || ddtInfo.pending > 0 || ddtInfo.allInWarehouse || isRipristinoOnly || (Array.isArray(saved.manual_merce_links) && saved.manual_merce_links.length > 0);
    // Nasconde di default le commesse senza alcuna associazione Giobby finché non vengono associate (o se l'utente filtra esplicitamente per "documenti_non_associati")
    if (!isForcedVisible && (!merce || merce === 'all') && merceState === 'documenti_non_associati' && !merceManual && !hasAnyGiobbyLink) {
      hiddenUnlinkedCount++;
      continue;
    }
    const merceFromWarehouse = Boolean(ddtInfo.allInWarehouse && !ddtInfo.documents.some(d => d.type === 'EM'));
    if (merce === 'a_magazzino_nc') {
      if (!(merceState === 'a_magazzino' && merceFromWarehouse)) continue;
    } else if (merce && merce !== 'all' && merceState !== merce) {
      continue;
    }

    const avanzamentoState = deriveAvanzamentoStatus(regiaRow, c, isRipristino, saved, ddtInfo);
    if (avanzamento && avanzamento !== 'all' && avanzamentoState !== avanzamento) continue;

    // Consegnabilità: "si" dopo che almeno la 2ª fattura risulta pagata (o la 1ª se nFatture === 1); se non specificata su Genesy, resta in attesa
    const requiredPaidForDelivery = nFatture > 0 ? Math.min(2, nFatture) : 0;
    const firstRequiredPaid = requiredPaidForDelivery > 0 && fatture.slice(0, requiredPaidForDelivery).every(f => f.saldata);
    const autoConsegnabile = requiredPaidForDelivery > 0 && saldateCount >= requiredPaidForDelivery && firstRequiredPaid;
    const consegnabilita = saved.consegnabilita_override || (autoConsegnabile ? 'si' : 'no');

    const autoPlaud = matchPlaudPdfForCommessa(code, cliente, plaudFiles);
    const savedPlaud = saved.sopralluogo_pietro_plaud || { status: '', link: '', note: '' };
    const plaudFileName = savedPlaud.pdf_file || autoPlaud?.name || '';
    const plaudObj = {
      ...savedPlaud,
      status: savedPlaud.status || (plaudFileName ? 'eseguito' : ''),
      pdf_file: plaudFileName,
      pdf_url: plaudFileName ? `/api/commerciale/gestione-commesse/${encodeURIComponent(key)}/plaud-pdf` : ''
    };

    const inNcHistory = st === 'history';
    const keepActive = Boolean(saved.keep_active_from_history);

    rows.push({
      commessa_key: key,
      riferimento: code,
      cliente,
      agente: agentName,
      citta: c.city || '',
      data_posa: regiaRow?.data_posa || '',
      in_nc_history: inNcHistory,
      keep_active: keepActive,
      is_ripristino: isRipristino,
      merce: merceState,
      merce_auto: autoMerce,
      merce_manual: merceManual,
      merce_auto_advanced: merceAutoAdvanced,
      merce_from_warehouse: merceFromWarehouse,
      merce_lavorazioni: Array.isArray(regiaRow?.lavorazioni)
        ? regiaRow.lavorazioni
            .filter(l => !/^(?:RIENTRATO|COMPLETAT[AO]|FATT[AO]|CHIUSA)$/i.test(String(l?.stato || '')))
            .map(l => ({
              descrizione: String(l?.descrizione || '').trim(),
              origine: String(l?.origine || '').trim(),
              fornitore: String(l?.fornitore_lavorante || '').trim(),
              stato: String(l?.stato || '').trim(),
              manca_campione: Boolean(l?.richiede_campione && !l?.campione_inviato),
              nota: String(l?.nota || '').trim()
            }))
        : [],
      merce_fornitori: Array.isArray(ddtInfo.suppliers) ? ddtInfo.suppliers : [],
      merce_manual_links: Array.isArray(saved.manual_merce_links) ? saved.manual_merce_links : [],
      merce_da_verificare: ddtInfo.pending,
      merce_candidati: isAdmin ? ddtInfo.candidates : [],
      merce_documenti: ddtInfo.documents.map(doc => ({
        ...doc,
        url: doc.sede === 'ROMAGNA' ? buildGiobbyDocUrl(doc.type, doc.id) : ''
      })),
      contratto: saved.contratto || '',
      fatturazione: {
        totale_da_emettere: nFatture,
        emesse_count: emesseCount,
        saldate_count: saldateCount,
        raw_pagamenti: parsedPag.raw,
        source: parsedPag.source,
        items: fatture
      },
      consegnabilita,
      consegnabilita_auto: autoConsegnabile ? 'si' : 'no',
      sopralluogo_pietro: plaudObj,
      avanzamento: avanzamentoState,
      awaiting_final_verification: Boolean(ddtInfo.ddtCoversCommessa && saved.conteggio_x?.stato !== 'si'),
      sopralluogo_fine_cantiere: saved.sopralluogo_fine_cantiere || { status: '', data: '', note: '' },
      conteggio_x: saved.conteggio_x || { stato: 'no', compilato_da: '', compilato_at: '', inviato_amm: false, note: '' },
      notifiche_inviate: saved.notifiche_inviate || {}
    });
  }

  rows.sort((a, b) => String(b.riferimento).localeCompare(String(a.riferimento)));
  const sliced = rows.slice(0, Math.max(1, Math.min(1000, Number(limit) || 500)));
  const activeRows = sliced.filter(r => !r.in_nc_history || r.keep_active);
  const historyReviewRows = sliced.filter(r => r.in_nc_history && !r.keep_active);
  const agenti = isAdmin ? Array.from(allAgentiSet).sort() : [];

  return {
    ok: true,
    is_admin: isAdmin,
    current_user: user?.user || '',
    total: rows.length,
    active_count: activeRows.length,
    history_review_count: historyReviewRows.length,
    hidden_unlinked_count: hiddenUnlinkedCount,
    agenti,
    rows: sliced,
    active_rows: activeRows,
    history_review_rows: historyReviewRows
  };
}

function syncCommessaToCruscottoStore(commessaKey, mutator, config = {}) {
  const key = normalizeCode(commessaKey);
  if (!key || typeof mutator !== 'function') return { ok: false, updated: false };
  const targetPath = resolveCruscottoPath(config);
  if (!targetPath || !fs.existsSync(targetPath)) return { ok: false, updated: false };
  const raw = readJsonRecover(targetPath, null);
  if (!raw || !Array.isArray(raw.commesse)) return { ok: false, updated: false };
  const commessa = raw.commesse.find(c => normalizeCode(c.quote_code || c.id) === key);
  if (!commessa) return { ok: false, updated: false };
  const changed = mutator(commessa, raw);
  if (!changed) return { ok: true, updated: false };
  writeJsonAtomic(targetPath, raw);
  invalidateCruscottoCache();
  return { ok: true, updated: true, path: targetPath };
}

export async function updateGestioneCommessa(commessaKey, payload = {}, user = {}, config = {}) {
  const key = normalizeCode(commessaKey);
  if (!key) {
    return { ok: false, error: 'Codice commessa mancante.' };
  }

  const store = readGestioneCommesseStore();
  const prev = store.items[key] || {};
  const next = {
    ...prev,
    ...(payload.merce_override !== undefined ? { merce_override: String(payload.merce_override || '') } : {}),
    ...(payload.keep_active_from_history !== undefined ? { keep_active_from_history: Boolean(payload.keep_active_from_history) } : {}),
    ...(payload.contratto !== undefined ? { contratto: String(payload.contratto || '') } : {}),
    ...(payload.fatturazione_totale_attese !== undefined ? { fatturazione_totale_attese: Number(payload.fatturazione_totale_attese) || 4 } : {}),
    ...(Array.isArray(payload.fatture_dettaglio) ? { fatture_dettaglio: payload.fatture_dettaglio } : {}),
    ...(payload.consegnabilita_override !== undefined ? { consegnabilita_override: String(payload.consegnabilita_override || '') } : {}),
    ...(payload.sopralluogo_pietro_plaud ? { sopralluogo_pietro_plaud: { ...(prev.sopralluogo_pietro_plaud || {}), ...payload.sopralluogo_pietro_plaud } } : {}),
    ...(payload.avanzamento_override !== undefined ? { avanzamento_override: String(payload.avanzamento_override || '') } : {}),
    ...(payload.sopralluogo_fine_cantiere ? { sopralluogo_fine_cantiere: { ...(prev.sopralluogo_fine_cantiere || {}), ...payload.sopralluogo_fine_cantiere } } : {}),
    ...(payload.conteggio_x ? { conteggio_x: { ...(prev.conteggio_x || {}), ...payload.conteggio_x } } : {}),
    notifiche_inviate: { ...(prev.notifiche_inviate || {}) },
    updatedBy: user?.user || 'system',
    updatedAt: new Date().toISOString()
  };

  const popups = [];
  const notificationsTriggered = [];
  const agenteRef = String(payload.agente || '').trim();
  const clienteRef = String(payload.cliente || key).trim();
  const ccCommerciale = agenteRef ? ` (CC Commerciale: ${agenteRef})` : ' (CC Commerciale di riferimento)';

  // 1. Merce -> a_magazzino: aggiorna anche Nuovo Cruscotto (warehouse/pronto) + notifica Amministrazione per 2° acconto
  if (payload.merce_override === 'a_magazzino') {
    syncCommessaToCruscottoStore(key, commessa => {
      let changed = false;
      if (commessa.purchase_type !== 'warehouse') {
        commessa.purchase_type = 'warehouse';
        changed = true;
      }
      if (Array.isArray(commessa.materials)) {
        for (const m of commessa.materials) {
          if (!m || m.is_excluded) continue;
          if (isPureServiceOrNoteLine(m.description, m.code || m.item_code, m.qty_oc ?? m.qty)) continue;
          if (m.source_type !== 'warehouse' || m.receipt_status !== 'pronto') {
            m.source_type = 'warehouse';
            m.receipt_status = 'pronto';
            changed = true;
          }
        }
      }
      return changed;
    }, config);
  }
  if (next.merce_override === 'a_magazzino' && !next.notifiche_inviate.magazzino_2_acconto) {
    const msg = `Merce entrata a magazzino per commessa ${key} (${clienteRef}). È possibile emettere il secondo acconto.${ccCommerciale}`;
    await createTicket({
      titolo: `[${key}] Merce a magazzino → 2° acconto`,
      descrizione: msg,
      reparto_destinatario: 'Amministrazione',
      commessa_codice: key,
      priorita: 'media'
    }, user, config).catch(() => null);
    next.notifiche_inviate.magazzino_2_acconto = new Date().toISOString();
    notificationsTriggered.push('magazzino_2_acconto');
    popups.push({ type: 'info', title: 'Notifica inviata ad Amministrazione', message: msg });
  }

  // 2. Consegnabilità = no: avviso a Pietro (Magazzino) che non si può consegnare
  if (payload.consegnabilita_effettiva === 'no' && !next.notifiche_inviate.pietro_blocco_consegna) {
    const msg = `ATTENZIONE Pietro: per la commessa ${key} (${clienteRef}) le fatture non risultano saldate. NON si può andare in consegna.`;
    await createTicket({
      titolo: `[${key}] Blocco consegna: fatture non saldate`,
      descrizione: msg,
      reparto_destinatario: 'Magazzino - Pietro',
      commessa_codice: key,
      priorita: 'alta'
    }, user, config).catch(() => null);
    next.notifiche_inviate.pietro_blocco_consegna = new Date().toISOString();
    notificationsTriggered.push('pietro_blocco_consegna');
    popups.push({ type: 'warning', title: 'Avviso inviato a Pietro (Magazzino)', message: msg });
  }

  // 3. Avanzamento -> fine_esecuzione_pavimento (solo non ripristino): notifica Amministrazione per 3ª fattura + CC commerciale
  if (next.avanzamento_override === 'fine_esecuzione_pavimento' && !payload.is_ripristino && !next.notifiche_inviate.fine_pavimento_3_fattura) {
    const msg = `Fine esecuzione pavimento per commessa ${key} (${clienteRef}). L'Amministrazione può emettere la 3ª fattura.${ccCommerciale}`;
    await createTicket({
      titolo: `[${key}] Fine pavimento → 3ª fattura`,
      descrizione: msg,
      reparto_destinatario: 'Amministrazione',
      commessa_codice: key,
      priorita: 'media'
    }, user, config).catch(() => null);
    next.notifiche_inviate.fine_pavimento_3_fattura = new Date().toISOString();
    notificationsTriggered.push('fine_pavimento_3_fattura');
    popups.push({ type: 'info', title: 'Notifica 3ª fattura inviata', message: msg });
  }

  // 4. Avanzamento -> lavori_finiti: pop-up al Commerciale per generare/compilare Conteggi X
  if (next.avanzamento_override === 'lavori_finiti' && !next.notifiche_inviate.fine_lavori_conteggio_x) {
    next.notifiche_inviate.fine_lavori_conteggio_x = new Date().toISOString();
    notificationsTriggered.push('fine_lavori_conteggio_x');
    popups.push({
      type: 'conteggio_x',
      commessa_key: key,
      cliente: clienteRef,
      title: `Fine lavori su ${key} — Genera Conteggi X`,
      message: `Pietro ha segnalato "Lavori finiti" per ${key} (${clienteRef}). Compila Conteggi X e invialo ad Amministrazione per la verifica.`
    });
  }

  // 5. Invio Conteggio X compilato ad Amministrazione (solo se aperto e salvato prima!)
  if (payload.conteggio_x?.inviato_amm && !prev.conteggio_x?.inviato_amm) {
    const filePath = next.conteggio_x?.file_path || prev.conteggio_x?.file_path || '';
    let fileModifiedAfterOpen = false;
    if (filePath && fs.existsSync(filePath)) {
      const st = fs.statSync(filePath);
      const initMtime = Number(next.conteggio_x?.initial_mtime || prev.conteggio_x?.initial_mtime || 0);
      fileModifiedAfterOpen = initMtime > 0 && st.mtimeMs > initMtime + 500;
    }
    const isSaved = Boolean(next.conteggio_x?.saved_confirmed || prev.conteggio_x?.saved_confirmed || fileModifiedAfterOpen);
    if (!isSaved) {
      return {
        ok: false,
        error: 'Devi prima aprire il file Conteggio X in Excel e salvarlo prima di poterlo inviare ad Amministrazione.'
      };
    }

    const msg = `Il Commerciale ha compilato, salvato e inviato Conteggi X per la commessa ${key} (${clienteRef}). File completo pronto per verifica ed elaborazione in Amministrazione.`;
    if (user?.role !== 'ADMIN') {
      // Genera/aggiorna subito il file completo Admin fondendo le modifiche dell'agente con costi e marginalità
      await openConteggioXInExcel(key, { forceRefresh: true, skipLaunch: true }, { role: 'ADMIN', user: user?.user || 'system' }, config).catch(() => null);
    }
    await createTicket({
      titolo: `[${key}] Conteggi X compilato → Verifica Amministrazione`,
      descrizione: msg,
      reparto_destinatario: 'Amministrazione',
      commessa_codice: key,
      priorita: 'media'
    }, user, config).catch(() => null);
    notificationsTriggered.push('conteggio_x_inviato_amm');
    popups.push({ type: 'success', title: 'Conteggi X inviato ad Amministrazione', message: msg });
  }

  store.items[key] = next;
  writeGestioneCommesseStore(store);

  return {
    ok: true,
    commessa_key: key,
    saved: next,
    popups,
    notifications_triggered: notificationsTriggered
  };
}

function getSafeConteggioOutPath(key, isAdmin = true) {
  const safe = String(key || 'COMMESSA').replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(CONTEGGIO_OUT_DIR, isAdmin ? `Conteggio_X_${safe}.ods` : `Conteggio_X_${safe}_AGENTE.ods`);
}

function isConteggioHeaderOrNoteRow(desc = '', qty = 1) {
  const s = String(desc || '').trim();
  if (!s) return true;
  if (/^(cantiere\b|riferimento\s+a\b|rif\.|ns\.?\s*doc|vs\.?\s*doc|vs\.?\s*ordine|ordine\s+n|ddt\s+n|acconto\b|saldo\b|sconto\b|extrasconto\b|contributo\s+cliente)/i.test(s)) {
    return true;
  }
  if (/\b(posa|posator|manodopera|mano d'opera)\b/i.test(s)) return true;
  if (/\bper quanto riguarda\b/i.test(s)) return true;
  if ((s.includes('\n') || s.length > 140) && Number(qty || 0) <= 0) return true;
  return false;
}

function findFtaRowsReferencingCommessa(codeOrCodes, clientName) {
  const ftaCachePath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
  if (!fs.existsSync(ftaCachePath)) return [];
  const codeList = (Array.isArray(codeOrCodes) ? codeOrCodes : [codeOrCodes])
    .map(c => norm(c))
    .filter(c => c.length >= 3);
  const clientTokens = norm(clientName)
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 3);
  const clientCompact = norm(clientName).replace(/[^a-z0-9]/g, '');

  try {
    const ftaCache = readJsonRecover(ftaCachePath) || {};
    const matchedRows = [];
    for (const f of Object.values(ftaCache)) {
      if (!f) continue;
      const hay = norm(`${f.reference || ''} ${f.rowText || ''} ${JSON.stringify(f.rowDetails || [])}`);
      const hayCompact = hay.replace(/[^a-z0-9]/g, '');
      const hasCode = codeList.some(c => hay.includes(c));
      const hasClient = (clientTokens.length >= 2 && clientTokens.every(t => hay.includes(t))) ||
        (clientCompact.length >= 6 && hayCompact.includes(clientCompact));
      if (!hasCode && !hasClient) continue;

      for (const r of (Array.isArray(f.rowDetails) ? f.rowDetails : [])) {
        const price = Number(r?.p) || 0;
        const desc = String(r?.d || '').trim();
        const qty = Number(r?.q) || 0;
        if (price <= 0 || !desc) continue;
        if (isConteggioHeaderOrNoteRow(desc, qty || 1)) continue;
        matchedRows.push({
          supplier: String(f.supplier || '-').trim(),
          doc_number: String(f.docNumber || '').trim(),
          doc_date: String(f.docDate || '').slice(0, 10),
          code: String(r?.c || '').trim(),
          description: desc,
          qty: qty > 0 ? qty : 1,
          price
        });
      }
    }
    return matchedRows;
  } catch {
    return [];
  }
}

function matchCommessaFtaRowForMaterial(matRow, commessaFtaRows = []) {
  if (!commessaFtaRows.length) return null;
  const descLow = norm(matRow.description || '');
  const codeLow = norm(matRow.code || '');
  const qty = Number(matRow.qty || 0);
  const tokens = descLow
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 4 && !/^\d+$/.test(t));

  let best = null;
  let bestScore = 0;
  const isMatMini = /\bmini\s*plank\b/.test(descLow);
  const isMatLarge = /\blarge\b/.test(descLow) && !isMatMini;
  for (const fr of commessaFtaRows) {
    const fDesc = norm(fr.description);
    const fCode = norm(fr.code);
    const isFtaMini = /\bmini\s*plank\b/.test(fDesc);
    const isFtaLarge = /\blarge\b/.test(fDesc) && !isFtaMini;
    if ((isMatMini && isFtaLarge) || (isMatLarge && isFtaMini)) continue;
    let score = 0;
    if (codeLow && fCode && codeLow === fCode) score += 100;
    const overlap = tokens.filter(t => fDesc.includes(t)).length;
    score += overlap * 10;
    if (qty > 0 && fr.qty > 0 && Math.abs(qty - fr.qty) < 0.5) score += 15;
    if (overlap >= 2 && score > bestScore) {
      bestScore = score;
      best = fr;
    }
  }
  return best;
}

async function fetchGenesyQuoteItems(commessa, key, config = {}) {
  const s = norm(commessa?.sede_code) === 'bologna' ? 'bologna' : 'romagna';
  const url = s === 'bologna' ? (config.GENESY_BO_SUPABASE_URL || '') : (config.GENESY_SUPABASE_URL || '');
  const anonKey = s === 'bologna' ? (config.GENESY_BO_SUPABASE_ANON_KEY || '') : (config.GENESY_SUPABASE_ANON_KEY || '');
  const serviceKey = s === 'bologna' ? (config.GENESY_BO_SUPABASE_SERVICE_ROLE_KEY || '') : (config.GENESY_SUPABASE_SERVICE_ROLE_KEY || '');
  const email = s === 'bologna' ? (config.GENESY_BO_EMAIL || config.GENESY_EMAIL || '') : (config.GENESY_EMAIL || '');
  const password = s === 'bologna' ? (config.GENESY_BO_PASSWORD || config.GENESY_PASSWORD || '') : (config.GENESY_PASSWORD || '');

  if (!url || (!serviceKey && (!anonKey || !email || !password))) return [];

  try {
    let bearer = serviceKey;
    if (!bearer) {
      const authRes = await fetch(`${url.replace(/\/$/, '')}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: { apikey: anonKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
        signal: AbortSignal.timeout(8000)
      });
      if (!authRes.ok) return [];
      const authJson = await authRes.json();
      bearer = authJson.access_token || '';
    }
    if (!bearer) return [];

    const rawId = String(commessa?.genesy_quote_id || '').replace(/^GEN-/i, '').trim();
    const base = url.replace(/\/$/, '');
    const headers = { apikey: serviceKey || anonKey, Authorization: `Bearer ${bearer}` };

    let quote = null;
    if (rawId) {
      const r1 = await fetch(`${base}/rest/v1/quotes?id=eq.${encodeURIComponent(rawId)}&select=id,items_json,extra_fields&limit=1`, {
        headers,
        signal: AbortSignal.timeout(8000)
      });
      if (r1.ok) {
        const arr = await r1.json();
        if (Array.isArray(arr) && arr[0]) quote = arr[0];
      }
    }
    if (!quote && key) {
      const r2 = await fetch(`${base}/rest/v1/quotes?extra_fields->>quoteCode=eq.${encodeURIComponent(key)}&or=(deleted.is.null,deleted.eq.false)&select=id,items_json,extra_fields&limit=1`, {
        headers,
        signal: AbortSignal.timeout(8000)
      });
      if (r2.ok) {
        const arr = await r2.json();
        if (Array.isArray(arr) && arr[0]) quote = arr[0];
      }
    }

    const items = Array.isArray(quote?.items_json) ? quote.items_json : [];
    return items
      .filter(it => it && (it.description || it.code))
      .map(it => ({
        code: String(it.code || '').trim(),
        description: String(it.description || it.code || '').trim(),
        uom: String(it.uom || it.um || it.unit || '').trim(),
        qty: it.quantity ?? it.qty ?? '',
        unit_price: it.unitPrice ?? it.unit_price ?? it.price ?? (it.quantity && it.total ? Number((Number(it.total) / Number(it.quantity)).toFixed(2)) : '')
      }));
  } catch {
    return [];
  }
}

async function buildConteggioXDataForCommessa(key, user = {}, config = {}) {
  const store = loadCruscottoStore(config);
  const allCommesse = Array.isArray(store?.commesse) ? store.commesse : [];
  const commessa = allCommesse.find(
    c => normalizeCode(c.quote_code) === key || normalizeCode(c.id) === key
  );
  const resolvedKey = normalizeCode(commessa?.quote_code) || key;
  const regiaData = getCruscottoOperativo({ q: resolvedKey, section: 'regia_pose', year: 'all', limit: 20 }, user, config);
  const regiaRow = (regiaData.regia_pose || []).find(r => normalizeCode(r.commessa) === resolvedKey) || null;

  // Includi eventuali commesse accorpate (pillarStore.commesse_accorpamenti)
  const pillar = readPillarStore(config);
  const accorpamenti = pillar?.commesse_accorpamenti || {};
  const groupCommesse = [];
  if (commessa) {
    const cid = String(commessa.id);
    let primaryId = cid;
    if (!accorpamenti[primaryId]) {
      const parentEntry = Object.entries(accorpamenti).find(([, children]) => Array.isArray(children) && children.map(String).includes(cid));
      if (parentEntry) primaryId = parentEntry[0];
    }
    const childIds = Array.isArray(accorpamenti[primaryId]) ? accorpamenti[primaryId].map(String) : [];
    const groupIdSet = new Set([primaryId, ...childIds, cid]);
    for (const c of allCommesse) {
      if (groupIdSet.has(String(c.id))) groupCommesse.push(c);
    }
  }
  const groupKeys = new Set([key, resolvedKey]);
  const linkedIds = new Set();
  for (const gc of groupCommesse) {
    if (gc.quote_code) groupKeys.add(normalizeCode(gc.quote_code));
    if (gc.id) groupKeys.add(normalizeCode(gc.id));
    for (const d of (Array.isArray(gc.docs) ? gc.docs : [])) {
      linkedIds.add(String(d.id));
    }
  }

  const giobbyDocs = Array.isArray(store?.giobbyDocs) ? store.giobbyDocs : [];
  const linkedDocs = giobbyDocs.filter(g => {
    if (linkedIds.has(String(g.id))) return true;
    const refUp = String(g.reference || '').toUpperCase();
    for (const gk of groupKeys) {
      if (gk.length >= 3 && refUp.includes(gk)) return true;
    }
    return false;
  });

  const ocDocsRaw = linkedDocs.filter(d => String(d.doc_type || '').toUpperCase() === 'OC');
  const ocDocs = ocDocsRaw.map(d => ({ ...d, type: d.doc_type || 'OC', rows: Array.isArray(d.rows) ? [...d.rows] : [] }));
  if (ocDocs.length > 0) {
    const sede = norm(commessa?.sede_code) === 'bologna' ? 'bologna' : 'romagna';
    await enrichDocsWithGiobbyDetailTotals(ocDocs, sede, config, 5, { refreshOrderRows: true }).catch(() => null);
  }

  const gStore = readGestioneCommesseStore();
  const savedCx = gStore.items[key]?.conteggio_x || gStore.items[resolvedKey]?.conteggio_x || {};
  const priceOverrides = savedCx.price_overrides || {};
  const costOverrides = savedCx.cost_overrides || {};
  const conflictChoices = savedCx.conflict_choices || {};
  const excludedOcSet = new Set(Array.isArray(savedCx.excluded_oc_rows) ? savedCx.excluded_oc_rows : []);

  const ocRowsAll = ocDocs.flatMap(d => {
    const docNum = String(d.doc_number || '').trim();
    const docDate = String(d.doc_date || '').trim();
    const docUrl = d.giobby_url || buildGiobbyDocUrl('OC', d.giobby_id || d.id);
    const refCode = String(d.reference || resolvedKey).trim();
    return (Array.isArray(d.rows) ? d.rows : [])
      .filter(r => r && r.description && !/^cantiere\b|^riferimento\s+a\b/i.test(String(r.description).trim()))
      .map((r, idx) => {
        const desc = String(r.description || r.code || '').trim();
        const rowKey = `${docNum || d.id || 'OC'}::${idx}::${norm(desc).slice(0, 60)}`;
        const unitPrice = r.price ?? r.unit_price ?? (r.qty && r.total ? Number((Number(r.total) / Number(r.qty)).toFixed(2)) : '');
        const qtyNum = Number(r.qty || 0);
        const total = r.total ?? (unitPrice !== '' && qtyNum ? Number((qtyNum * Number(unitPrice)).toFixed(2)) : '');
        return {
          ...r,
          row_key: rowKey,
          oc_number: docNum,
          oc_date: docDate,
          oc_giobby_url: docUrl,
          commessa_code: refCode,
          code: String(r.code || '').trim(),
          description: desc,
          uom: String(r.um || r.uom || '').trim(),
          qty: r.qty ?? '',
          unit_price: unitPrice,
          total,
          excluded: excludedOcSet.has(rowKey)
        };
      });
  });

  const ocRows = ocRowsAll.filter(r => !r.excluded);

  // Priorità 1: Ordine di vendita Genesy (items_json con quantità, uom e unitPrice)
  const genesyItems = await fetchGenesyQuoteItems(commessa, key, config);

  const items = (genesyItems.length > 0
    ? genesyItems.slice(0, 18)
    : (ocRows.length > 0
        ? ocRows.slice(0, 18).map(r => ({
            code: String(r.code || '').trim(),
            description: String(r.description || r.code || '').trim(),
            uom: String(r.um || '').trim(),
            qty: r.qty ?? '',
            unit_price: r.price ?? r.unit_price ?? (r.qty && r.total ? Number((Number(r.total) / Number(r.qty)).toFixed(2)) : '')
          }))
        : (Array.isArray(commessa?.materials) ? commessa.materials : [])
            .filter(m => m && !m.is_excluded && !/^cantiere\b/i.test(String(m.description || '').trim()))
            .slice(0, 18)
            .map(m => ({
              code: String(m.item_code || '').trim(),
              description: String(m.description || m.item_code || '').trim(),
              uom: String(m.uom || '').trim(),
              qty: m.qty_oc ?? '',
              unit_price: ''
            }))
      )
  ).map(it => {
    const ov = priceOverrides[it.description];
    return ov !== undefined && ov !== '' ? { ...it, unit_price: Number(ov), manual_override: true } : it;
  });

  const priceIndex = buildPurchasePriceIndex(config, store);
  const clienteStr = String(commessa?.client_name || '').trim();
  const commessaFtaRows = findFtaRowsReferencingCommessa([...groupKeys], clienteStr);

  // Integra eventuali FTA presenti direttamente tra i linkedDocs di giobbyDocs
  const linkedFtaSeen = new Set(commessaFtaRows.map(fr => `${norm(fr.doc_number)}::${norm(fr.description)}`));
  for (const d of linkedDocs) {
    if (String(d.doc_type || '').toUpperCase() !== 'FTA') continue;
    const docNum = String(d.doc_number || '').trim();
    const docDate = String(d.doc_date || '').slice(0, 10);
    const supplier = String(d.contact_name || '-').trim();
    for (const r of (Array.isArray(d.rows) ? d.rows : [])) {
      const desc = String(r?.description || r?.code || '').trim();
      const qtyNum = Number(r?.qty || 0);
      const unitP = Number(r?.price ?? r?.unit_price ?? (qtyNum > 0 && r?.total ? Number(r.total) / qtyNum : 0)) || 0;
      if (unitP <= 0 || !desc || isConteggioHeaderOrNoteRow(desc, qtyNum || 1)) continue;
      const lk = `${norm(docNum)}::${norm(desc)}`;
      if (linkedFtaSeen.has(lk)) continue;
      linkedFtaSeen.add(lk);
      commessaFtaRows.push({
        supplier,
        doc_number: docNum,
        doc_date: docDate,
        code: String(r?.code || '').trim(),
        description: desc,
        qty: qtyNum > 0 ? qtyNum : 1,
        price: unitP
      });
    }
  }

  // 1. Materiali, prodotti e lavorazioni da DDT di uscita associati alla commessa / codice cliente
  const clientTokens = norm(clienteStr).replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length >= 3);
  const ddtDocs = giobbyDocs.filter(g => {
    if (String(g.doc_type || '').toUpperCase() !== 'DDT') return false;
    if (linkedIds.has(String(g.id))) return true;
    const hay = norm(`${g.reference || ''} ${(g.rows || []).map(r => r.description || '').join(' ')}`);
    for (const gk of groupKeys) {
      if (gk.length >= 3 && hay.includes(norm(gk))) return true;
    }
    if (clientTokens.length >= 2) {
      const cLow = norm(g.contact_name || '');
      return clientTokens.every(t => cLow.includes(t));
    }
    return false;
  }).sort((a, b) => {
    const da = String(a.doc_date || '');
    const db = String(b.doc_date || '');
    if (da && db && da !== db) return da.localeCompare(db);
    const na = parseInt(String(a.doc_number || '').replace(/\D+/g, ''), 10) || 0;
    const nb = parseInt(String(b.doc_number || '').replace(/\D+/g, ''), 10) || 0;
    if (na !== nb) return na - nb;
    return String(a.doc_number || '').localeCompare(String(b.doc_number || ''));
  });

  const ddtMaterialRows = ddtDocs
    .flatMap(d => (Array.isArray(d.rows) ? d.rows : []).map((r, idx) => ({ ...r, _ddtNum: d.doc_number, _ddtDate: d.doc_date, _ddtRowIdx: idx })))
    .filter(r => r && r.description && Number(r.qty || 0) > 0 && !isConteggioHeaderOrNoteRow(r.description, r.qty));

  // 2. Materiali da OF (usati solo come fallback se mancano sia DDT sia FTA)
  const ofDocs = linkedDocs.filter(d => String(d.doc_type || '').toUpperCase() === 'OF');
  const ofMaterialRows = ofDocs
    .flatMap(d => (Array.isArray(d.rows) ? d.rows : []).map(r => ({ ...r, _ofNum: d.doc_number })))
    .filter(r => r && r.description && Number(r.qty || 0) > 0 && !isConteggioHeaderOrNoteRow(r.description, r.qty) && !isNonMaterialRow(r.description));

  // 3. Eventuali altri materiali da OC (usati solo come fallback se mancano sia DDT sia FTA)
  const ocMaterialRows = ocRows
    .filter(r => r && r.description && Number(r.qty || 0) > 0 && !isConteggioHeaderOrNoteRow(r.description, r.qty) && !isNonMaterialRow(r.description))
    .filter(r => !/\b(extrasconto|gradini|graffiatura|consegna)\b/i.test(String(r.description || '')));

  const costCandidates = [];
  const dedupedItems = [];
  const seenCostDesc = new Set();
  const ddtByFamily = new Map();
  const altByFamily = new Map();
  const detectFamily = (desc = '') => {
    const s = norm(desc);
    if (/\b(battiscop|batt\.?)\b/.test(s)) return 'battiscopa';
    if (/\b(colla|prcol|ultrabond|adesiv|primer)\b/.test(s)) return 'colla';
    if (/\b(parquet|rovere|plank|tradizione|maxi|spc|laminat|prefinit|tavol)\b/.test(s)) return 'parquet';
    if (/\b(garapa|teak|ipe|bangkirai|wpc|decking|deking)\b/.test(s) && !/\b(oil|olio|clip|vit[ei]|sottostrutt|tubolar)\b/.test(s)) return 'decking';
    if (/\b(oil|olio|sundeck|ultracoat)\b/.test(s)) return 'olio';
    if (/\b(vit[ei])\b/.test(s)) {
      if (/\b(allumini|autoforan|autoperforan)\b/.test(s)) return 'viti_alluminio';
      if (/\b(legno|truciolar)\b/.test(s)) return 'viti_legno';
      return 'viti';
    }
    if (/\b(clips?)\b/.test(s)) return 'clip';
    if (/\b(laric|tubolar|sottostrutt|travett|allumini)\b/.test(s)) return 'sottostruttura';
    if (/\b(battiscop|batt\.?)\b/.test(s)) return 'battiscopa';
    if (/\b(colla|prcol|ultrabond|adesiv|primer)\b/.test(s)) return 'colla';
    return '';
  };

  // Aggrega consegne parziali multi-DDT sullo stesso codice o descrizione normalizzata (mai duplicare righe)
  const ddtByKey = new Map();
  const ddtSeen = new Set();
  for (const r of ddtMaterialRows) {
    const dLow = norm(r.description || '');
    const codeKey = norm(r.code || '');
    const aggKey = codeKey || dLow;
    if (!aggKey) continue;
    const ddtLabel = r._ddtNum ? `DDT ${r._ddtNum}` : 'DDT';
    if (ddtByKey.has(aggKey)) {
      const existing = ddtByKey.get(aggKey);
      existing.qty = Math.round(((Number(existing.qty) || 0) + (Number(r.qty) || 0)) * 1000) / 1000;
      if (!existing._docLabels.includes(ddtLabel)) existing._docLabels.push(ddtLabel);
      existing._docLabel = existing._docLabels.join(' + ');
      dedupedItems.push({
        description: r.description,
        qty: r.qty,
        source: ddtLabel,
        reason: `Unita consegna parziale su ${existing._docLabel}`
      });
      continue;
    }
    ddtSeen.add(dLow);
    const fam = detectFamily(dLow);
    const item = { ...r, _originKind: 'DDT', _docLabels: [ddtLabel], _docLabel: ddtLabel };
    ddtByKey.set(aggKey, item);
    if (fam) {
      if (!ddtByFamily.has(fam)) ddtByFamily.set(fam, []);
      ddtByFamily.get(fam).push(item);
    } else {
      seenCostDesc.add(dLow);
      costCandidates.push(item);
    }
  }

  // 2. Se non ci sono DDT, usa le righe di Fatture (FTA) della commessa; se ci sono DDT, i prodotti sono quelli dei DDT valorizzati da FTA/Listino
  const ddtItemsAll = Array.from(ddtByKey.values());
  const ftaSeen = new Set();
  if (ddtMaterialRows.length === 0) {
    for (const fr of commessaFtaRows) {
      const dLow = norm(fr.description || '');
      const codeKey = norm(fr.code || '');
      if (!dLow) continue;
      const ftaDedupKey = `${norm(fr.doc_number)}::${codeKey || dLow}`;
      if (ftaSeen.has(ftaDedupKey)) continue;
      ftaSeen.add(ftaDedupKey);

      const ftaLabel = fr.doc_number ? `FTA ${fr.doc_number}` : 'FTA';
      seenCostDesc.add(dLow);
      costCandidates.push({
        code: fr.code,
        description: fr.description,
        qty: fr.qty || 1,
        unit_price: fr.price,
        total: fr.qty > 0 ? Number((fr.qty * fr.price).toFixed(2)) : fr.price,
        _originKind: 'Fattura',
        _docLabel: ftaLabel,
        _supplier: fr.supplier
      });
    }
  }

  // Fallback OF / OC solo se la commessa non ha ancora né DDT né FTA collegati
  const hasDdtOrFta = ddtMaterialRows.length > 0 || commessaFtaRows.length > 0;
  const altSeen = new Set();
  if (!hasDdtOrFta) {
    for (const r of ofMaterialRows) {
      const dLow = norm(r.description || '');
      if (!dLow || altSeen.has(dLow)) continue;
      altSeen.add(dLow);
      const fam = detectFamily(dLow);
      const ofLabel = r._ofNum ? `OF ${r._ofNum}` : 'Fattura/OF';
      const item = { ...r, _originKind: 'Fattura/OF', _docLabel: ofLabel };
      if (fam && ddtByFamily.has(fam)) {
        if (!altByFamily.has(fam)) altByFamily.set(fam, []);
        altByFamily.get(fam).push(item);
      } else if (!ddtSeen.has(dLow)) {
        seenCostDesc.add(dLow);
        costCandidates.push(item);
      } else {
        dedupedItems.push({
          description: r.description,
          qty: r.qty,
          source: ofLabel,
          reason: 'Già coperto da DDT di consegna'
        });
      }
    }
  }

  const costConflicts = [];
  for (const [fam, ddtList] of ddtByFamily.entries()) {
    const altList = altByFamily.get(fam) || [];
    const choice = conflictChoices[fam] || 'ddt';
    if (altList.length > 0) {
      costConflicts.push({
        family: fam,
        choice,
        ddt_items: ddtList.map(x => ({ description: x.description, qty: x.qty, doc_label: x._docLabel })),
        alt_items: altList.map(x => ({ description: x.description, qty: x.qty, doc_label: x._docLabel }))
      });
    }
    if (choice === 'alt' && altList.length > 0) {
      altList.forEach(x => costCandidates.push(x));
      ddtList.forEach(x => dedupedItems.push({ description: x.description, qty: x.qty, source: x._docLabel, reason: `Sostituito da scelta manuale (${fam}: Fattura/OF)` }));
    } else if (choice === 'both' && altList.length > 0) {
      ddtList.forEach(x => costCandidates.push(x));
      altList.forEach(x => costCandidates.push(x));
    } else {
      ddtList.forEach(x => costCandidates.push(x));
      altList.forEach(x => dedupedItems.push({ description: x.description, qty: x.qty, source: x._docLabel, reason: `Già coperto da DDT (${fam})` }));
    }
  }

  if (!hasDdtOrFta) {
    ocMaterialRows.forEach(r => {
      const dLow = norm(r.description || '');
      if (!dLow) return;
      if (seenCostDesc.has(dLow) || ddtSeen.has(dLow)) {
        dedupedItems.push({ description: r.description, qty: r.qty, source: 'OC', reason: 'Già coperto da DDT/Fattura' });
        return;
      }
      const fam = detectFamily(dLow);
      if (fam && ddtByFamily.has(fam)) {
        dedupedItems.push({ description: r.description, qty: r.qty, source: 'OC', reason: `Già coperto da DDT (famiglia: ${fam})` });
        return;
      }
      if (!/parquet/i.test(dLow) || costCandidates.length === 0) {
        seenCostDesc.add(dLow);
        costCandidates.push({ ...r, _originKind: 'Ordine', _docLabel: 'OC' });
      }
    });
  }

async function loadInventoryListinoEntries(config, user) {
  const byCode = new Map();
  const entries = [];
  const register = (raw) => {
    const code = String(raw.code || '').trim();
    const desc = String(raw.desc || '').trim();
    const price = Number(raw.price);
    if (!Number.isFinite(price) || price <= 0) return;
    const key = code.toLowerCase();
    if (key && byCode.has(key)) {
      const existing = byCode.get(key);
      // Se la riga da Giobby ha descrizione mancante o uguale al codice (es. "89", "9130"), usa la descrizione di Conciliazione
      if ((!existing.desc || existing.desc.toLowerCase() === key) && desc && desc.toLowerCase() !== key) {
        existing.desc = desc;
      }
      return;
    }
    const item = {
      code,
      desc,
      price,
      source: raw.source || 'Listino Magazzino',
      uom: String(raw.uom || '').trim().toUpperCase(),
      origin_kind: raw.origin_kind || 'Listino Magazzino'
    };
    if (key) byCode.set(key, item);
    entries.push(item);
  };

  try {
    const ov = await getMagazzinoListiniOverview({ storage: 'G26,CCIW', limit: 5000 }, user, config);
    if (ov?.ok && Array.isArray(ov.items)) {
      for (const it of ov.items) {
        const pConc = Number(it.prezzo_conciliato) || 0;
        const pGiobby = Number(it.prezzo_giobby) || 0;
        const bestPrice = pConc > 0 ? pConc : pGiobby;
        if (bestPrice <= 0) continue;
        const kindLabel = pConc > 0 ? 'Prezzo Conciliato' : 'Prezzo Giobby';
        register({
          code: it.codice,
          desc: it.descrizione,
          price: bestPrice,
          uom: it.um,
          source: `Listino Magazzino ${it.codice ? `(${it.codice} · ${kindLabel})` : `(${kindLabel})`}`
        });
      }
    }
  } catch {}

  try {
    const concItems = readConciliazioneGiobbySync(config) || [];
    for (const it of concItems) {
      const p = Number(it.purchasePrice) || 0;
      if (p <= 0) continue;
      register({
        code: it.code,
        desc: it.desc,
        price: p,
        uom: '',
        source: `Listino Magazzino ${it.code ? `(${it.code} · Conciliato)` : '(Conciliato)'}`
      });
    }
  } catch {}

  return { byCode, entries };
}

function normListinoTokens(str = '') {
  const stop = new Set(['di', 'da', 'per', 'con', 'del', 'della', 'in', 'su', 'mm', 'cm', 'mq', 'ml', 'kg', 'lt', 'pz', 'nr', 'cf', 'conf', 'sez', 'fresato', 'doppia', 'femmina', 'sottostruttura']);
  return norm(str)
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .map(t => {
      if (t === 'viti') return 'vite';
      if (t === 'clips') return 'clip';
      if (t === 'tubolare' || t === 'tubolari') return 'barra';
      if (t === 'autoforante' || t === 'autoforanti' || t === 'autoperforanti') return 'autoperforante';
      return t;
    })
    .filter(t => t.length >= 3 && !stop.has(t) && !/^\d+$/.test(t));
}

function extractDimPairs(str = '') {
  const out = [];
  const matches = String(str || '').toLowerCase().match(/\d+(?:[.,]\d+)?(?:\s*[x×]\s*\d+(?:[.,]\d+)?)+/g) || [];
  for (const m of matches) {
    const nums = m.split(/[x×]/).map(s => Number(s.trim().replace(',', '.'))).filter(n => Number.isFinite(n) && n > 0);
    if (nums.length >= 2) out.push(nums);
  }
  return out;
}

function listinoDimsCompatible(descA, descB) {
  const da = extractDimPairs(descA);
  const db = extractDimPairs(descB);
  if (da.length === 0 || db.length === 0) return true;
  const flatA = new Set(da.flat().map(n => (n < 10 ? n * 10 : n)));
  const flatB = new Set(db.flat().map(n => (n < 10 ? n * 10 : n)));
  // Se entrambi hanno sezioni (es. 40x60 vs 4,2x4,5), almeno 2 misure devono coincidere
  let shared = 0;
  for (const n of flatA) {
    if (flatB.has(n)) shared++;
  }
  return shared >= 2;
}

function matchInventoryListino(row, listinoIndex) {
  if (!listinoIndex) return null;
  const codeKey = String(row.code || '').trim().toLowerCase();
  if (codeKey && listinoIndex.byCode.has(codeKey)) {
    return listinoIndex.byCode.get(codeKey);
  }
  const desc = String(row.description || '').trim();
  const descLow = desc.toLowerCase();
  const wantsWood = /\b(legno|truciolar)/.test(descLow);
  const wantsMetal = /\b(allumini|autoforan|autoperforan|ferro|acciaio)/.test(descLow);
  const rowTokens = normListinoTokens(desc);
  if (rowTokens.length === 0) return null;

  let best = null;
  let bestScore = 0;
  for (const it of listinoIndex.entries) {
    if (!listinoDimsCompatible(desc, it.desc)) continue;
    const itTokens = normListinoTokens(it.desc);
    if (itTokens.length === 0) continue;
    let overlap = 0;
    for (const t of rowTokens) {
      if (itTokens.includes(t)) overlap++;
    }
    if (overlap === 0) continue;
    const itLow = String(it.desc || '').toLowerCase();
    const isWoodItem = /\b(legno|truciolar)/.test(itLow);
    const isMetalItem = /\b(allumini|autoforan|autoperforan)/.test(itLow);
    // Affinamento viti: evita di abbinare vite autoperforante/alluminio su legno e viceversa
    if (rowTokens.includes('vite')) {
      if (wantsWood && isMetalItem && !isWoodItem) continue;
      if (wantsMetal && isWoodItem && !isMetalItem) continue;
    }
    let bonus = 0;
    if (wantsWood && isWoodItem) bonus += 0.2;
    if (wantsMetal && isMetalItem) bonus += 0.2;
    // Per match affidabile: almeno 2 token in comune con score base >= 0.5
    const baseScore = overlap / Math.min(rowTokens.length, itTokens.length);
    const score = baseScore + bonus;
    if (overlap >= 2 && baseScore >= 0.5 && score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return best;
}

function buildAlternativesForMaterial(row, listinoIndex, commessaFtaRows = [], cacheProducts = []) {
  const desc = String(row.description || '').trim();
  const rowTokens = normListinoTokens(desc).filter(t => !['acciaio', 'inox', 'legno', 'alluminio', 'fresato', 'doppia', 'femmina'].includes(t));
  const rawMain = norm(desc).replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length >= 4);
  const keyTokens = Array.from(new Set([...rowTokens, ...rawMain])).slice(0, 4);
  if (keyTokens.length === 0) return [];

  const alts = [];
  const seen = new Set();
  const pushAlt = (a) => {
    const k = `${String(a.code || '').toLowerCase()}|${String(a.description || '').toLowerCase().slice(0, 40)}|${Number(a.price || 0)}`;
    if (seen.has(k)) return;
    seen.add(k);
    alts.push(a);
  };

  // 1. Alternative dal Listino Magazzino (priorità alla parola chiave principale, es. garapa / larice / clip)
  const listinoCandidates = [];
  for (const it of (listinoIndex?.entries || [])) {
    const hay = `${it.code} ${it.desc}`.toLowerCase();
    const isScrew = /\bvite\b|\bviti\b/.test(hay);
    const wantsClipOnly = /\bclip\b/i.test(desc) && !/\bviti?\b/i.test(desc);
    if (wantsClipOnly && isScrew) continue;
    const primaryHit = keyTokens[0] && (hay.includes(keyTokens[0]) || (keyTokens[0] === 'clip' && /clips?/.test(hay)));
    if (primaryHit) listinoCandidates.push(it);
  }
  for (const it of listinoCandidates.slice(0, 3)) {
    pushAlt({
      code: it.code || '',
      description: it.desc || it.code || '',
      price: Number(it.price) || 0,
      source: it.source || 'Listino Magazzino',
      kind: 'listino'
    });
  }

  // 2. Alternative da Fatture acquisto dirette della commessa (FTA)
  const ftaHit = matchCommessaFtaRowForMaterial({ code: row.code, description: desc, qty: row.qty }, commessaFtaRows);
  if (ftaHit) {
    pushAlt({
      code: '',
      description: ftaHit.description || desc,
      price: Number(ftaHit.price) || 0,
      source: `Fatt. ${ftaHit.doc_number} (${ftaHit.supplier})`,
      kind: 'fta'
    });
  }

  // 3. Fallback catalogo cache_products.json (es. lotti GARAPA FRESATO su MPR con prezzo 0 €)
  if (alts.length < 3 && Array.isArray(cacheProducts) && cacheProducts.length > 0) {
    for (const r of cacheProducts) {
      const code = String(r['Codice Prodotto'] || '').trim();
      const d = String(r['Descrizione Prodotto'] || '').trim();
      const hay = `${code} ${d}`.toLowerCase();
      const isScrew = /\bvite\b|\bviti\b/.test(hay);
      const wantsClipOnly = /\bclip\b/i.test(desc) && !/\bviti?\b/i.test(desc);
      if (wantsClipOnly && isScrew) continue;
      if (keyTokens[0] && hay.includes(keyTokens[0])) {
        pushAlt({
          code,
          description: d || code,
          price: Number(r['Prezzo di Acquisto']) || 0,
          source: `Catalogo ${r.defaultStorage || 'MPR'} (obsoleto — solo fallback)`,
          kind: 'catalogo_mpr'
        });
        if (alts.length >= 4) break;
      }
    }
  }

  return alts.slice(0, 4);
}

  const masterConcMap = readMasterConciliazioneMap(config);
  const mlOv = await getMagazzinoListiniOverview({ storage: 'G26,CCIW', limit: 5000 }, user, config).catch(() => null);
  const listinoIndex = buildMasterPriceIndexFromItems(mlOv?.ok ? mlOv.items : [], masterConcMap);
  let cacheProductsRaw = [];
  try {
    const cpPath = path.join(config.ANTIGRAVITY_ROOT, 'Prezzi prodotti', 'cache_products.json');
    if (fs.existsSync(cpPath)) {
      const cp = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
      if (Array.isArray(cp?.dataRaw)) cacheProductsRaw = cp.dataRaw;
    }
  } catch {}

  const resolveMaterialRowCost = (r) => {
    const desc = String(r.description || r.code || '').trim();
    const qtyNum = Number(r.qty || 0);
    const originKind = r._originKind || 'Fattura/OF';
    const docLabel = r._docLabel || originKind;
    const ov = costOverrides[desc];
    if (ov !== undefined && ov !== '') {
      const uCost = Number(ov);
      return {
        code: String(r.code || '').trim(),
        description: desc,
        qty: r.qty ?? 1,
        unit_cost: uCost,
        total_cost: qtyNum > 0 ? Number((qtyNum * uCost).toFixed(2)) : uCost,
        origin_kind: originKind,
        ddt_label: r._ddtNum ? `DDT ${r._ddtNum}` : (docLabel || ''),
        ddt_date: r._ddtDate ? String(r._ddtDate).slice(0, 10) : '',
        source: `Selezione manuale [${docLabel}]`,
        manual_override: true
      };
    }
    // 1. Fattura di acquisto (FTA) collegata direttamente a questa commessa
    const ftaHit = matchCommessaFtaRowForMaterial({ code: r.code, description: desc, qty: r.qty }, commessaFtaRows);
    if (ftaHit) {
      const uCost4 = roundPrice4(ftaHit.price);
      return {
        code: ftaHit.code || String(r.code || '').trim(),
        description: desc,
        qty: r.qty ?? 1,
        unit_cost: uCost4,
        total_cost: qtyNum > 0 ? Number((qtyNum * uCost4).toFixed(2)) : uCost4,
        origin_kind: originKind,
        ddt_label: r._ddtNum ? `DDT ${r._ddtNum}` : (docLabel || ''),
        ddt_date: r._ddtDate ? String(r._ddtDate).slice(0, 10) : '',
        source: `Fatt. ${ftaHit.doc_number} (${ftaHit.supplier}) [${docLabel}]`
      };
    }
    // 2. Listino acquisti (Magazzino & Listini) per i materiali da magazzino
    const listinoHit = matchMasterPrice({ code: r.code, description: desc }, listinoIndex);
    if (listinoHit) {
      const uCost4 = roundPrice4(listinoHit.price);
      return {
        code: listinoHit.code || String(r.code || '').trim(),
        description: desc,
        qty: r.qty ?? 1,
        unit_cost: uCost4,
        total_cost: qtyNum > 0 ? Number((qtyNum * uCost4).toFixed(2)) : uCost4,
        origin_kind: originKind,
        ddt_label: r._ddtNum ? `DDT ${r._ddtNum}` : (docLabel || ''),
        ddt_date: r._ddtDate ? String(r._ddtDate).slice(0, 10) : '',
        source: `${listinoHit.source} [${docLabel}]`
      };
    }
    // 3. Fallback: prezzo diretto della riga (es. da FTA non in DDT) o indice prezzi acquisto
    let fallbackUnit = r.unit_price ?? (qtyNum > 0 && r.total ? Number((Number(r.total) / qtyNum).toFixed(2)) : '');
    let fallbackSource = fallbackUnit !== '' ? (r._supplier ? `Fatt. ${docLabel} (${r._supplier})` : `[${docLabel}]`) : '';
    if (fallbackUnit === '' || Number(fallbackUnit) <= 0) {
      const est = estimateRowPurchaseCost({ code: r.code, description: desc }, priceIndex);
      if (est && Number(est.unit_cost) > 0) {
        fallbackUnit = roundPrice4(Number(est.unit_cost));
        fallbackSource = `${est.source || 'Storico Acquisti'} [${docLabel}]`;
      }
    }
    const totalCost = fallbackUnit !== '' && qtyNum > 0 ? Number((qtyNum * Number(fallbackUnit)).toFixed(2)) : (fallbackUnit !== '' ? Number(fallbackUnit) : '');
    const alternatives = fallbackUnit === ''
      ? buildAlternativesForMaterial({ code: r.code, description: desc, qty: r.qty }, listinoIndex, commessaFtaRows, cacheProductsRaw)
      : [];
    return {
      code: String(r.code || '').trim(),
      description: desc,
      qty: r.qty ?? 1,
      unit_cost: fallbackUnit,
      total_cost: totalCost,
      origin_kind: originKind,
      ddt_label: r._ddtNum ? `DDT ${r._ddtNum}` : (docLabel || ''),
      ddt_date: r._ddtDate ? String(r._ddtDate).slice(0, 10) : '',
      source: fallbackUnit !== '' ? fallbackSource : `Non trovato in Listino Magazzino [${docLabel}]`,
      alternatives
    };
  };

  costCandidates.sort((a, b) => {
    const da = String(a._ddtDate || '');
    const db = String(b._ddtDate || '');
    if (da && db && da !== db) return da.localeCompare(db);
    const na = parseInt(String(a._ddtNum || '').replace(/\D+/g, ''), 10) || 0;
    const nb = parseInt(String(b._ddtNum || '').replace(/\D+/g, ''), 10) || 0;
    if (na !== nb) return na - nb;
    const cmp = String(a._ddtNum || '').localeCompare(String(b._ddtNum || ''));
    if (cmp !== 0) return cmp;
    return (a._ddtRowIdx ?? 0) - (b._ddtRowIdx ?? 0);
  });

  const resolvedAllCosts = costCandidates.map(resolveMaterialRowCost);
  const materialCosts = resolvedAllCosts.slice(0, 16);

  const ocDocsSummary = ocDocs.map(d => ({
    id: String(d.id || ''),
    doc_number: String(d.doc_number || '').trim(),
    doc_date: String(d.doc_date || '').trim(),
    reference: String(d.reference || '').trim(),
    giobby_url: d.giobby_url || buildGiobbyDocUrl('OC', d.giobby_id || d.id)
  }));

  const ocRowsOut = ocRowsAll.length > 0
    ? ocRowsAll.map(r => ({
        row_key: r.row_key,
        oc_number: r.oc_number,
        oc_date: r.oc_date,
        oc_giobby_url: r.oc_giobby_url,
        commessa_code: r.commessa_code,
        code: r.code,
        description: r.description,
        uom: r.uom,
        qty: r.qty,
        unit_price: r.unit_price,
        total: r.total,
        excluded: r.excluded
      }))
    : items.map((it, idx) => {
        const rk = `GENESY::${idx}::${norm(it.description).slice(0, 60)}`;
        const qn = Number(it.qty || 0);
        const up = it.unit_price !== '' && it.unit_price != null ? Number(it.unit_price) : '';
        return {
          row_key: rk,
          oc_number: resolvedKey,
          oc_date: '',
          oc_giobby_url: '',
          commessa_code: resolvedKey,
          code: it.code || '',
          description: it.description,
          uom: it.uom || '',
          qty: it.qty ?? '',
          unit_price: up,
          total: up !== '' && qn ? Number((qn * up).toFixed(2)) : '',
          excluded: excludedOcSet.has(rk)
        };
      });

  const ddtDocsOut = ddtDocs.map(d => {
    const docNum = String(d.doc_number || '').trim();
    const docLabel = docNum ? `DDT ${docNum}` : 'DDT';
    const rows = (Array.isArray(d.rows) ? d.rows : [])
      .filter(r => r && r.description && Number(r.qty || 0) > 0 && !isNonMaterialRow(r.description))
      .filter(r => !/\b(posa|posator|manodopera|mano d'opera|cantiere|riferimento\s+a)\b/i.test(String(r.description || '')))
      .map(r => ({
        ...resolveMaterialRowCost({ ...r, _originKind: 'DDT', _docLabel: docLabel }),
        uom: String(r.um || r.uom || '').trim()
      }));
    return {
      id: String(d.id || ''),
      doc_number: docNum,
      doc_date: String(d.doc_date || '').trim(),
      contact_name: String(d.contact_name || '').trim(),
      reference: String(d.reference || '').trim(),
      giobby_url: d.giobby_url || buildGiobbyDocUrl('DDT', d.giobby_id || d.id),
      rows
    };
  });

  return {
    code: resolvedKey,
    cliente: String(commessa?.client_name || '').trim(),
    agente: String(commessa?.agent_name || '').trim(),
    posatore: String(regiaRow?.posatore || '').trim(),
    items,
    oc_docs: ocDocsSummary,
    oc_rows: ocRowsOut,
    ddt_docs: ddtDocsOut,
    material_costs: materialCosts,
    cost_conflicts: costConflicts,
    deduped_items: dedupedItems
  };
}

export async function getConteggioXPreview(commessaKey, user = {}, config = {}) {
  const key = normalizeCode(commessaKey);
  if (!key) return { ok: false, error: 'Codice commessa mancante.' };
  const isAdmin = user?.role === 'ADMIN';
  const data = await buildConteggioXDataForCommessa(key, user, config);
  if (!isAdmin) {
    return {
      ok: true,
      is_admin: false,
      code: data.code,
      cliente: data.cliente,
      agente: data.agente,
      posatore: data.posatore,
      items: data.items,
      material_costs: [],
      cost_conflicts: [],
      deduped_items: [],
      suppliers: []
    };
  }
  const store = loadCruscottoStore(config);
  const priceIndex = buildPurchasePriceIndex(config, store);
  const suppliers = listKnownSuppliers(priceIndex);
  return { ok: true, is_admin: true, ...data, suppliers };
}

function listKnownSuppliers(priceIndex) {
  const set = new Set();
  for (const entry of (priceIndex?.entries || [])) {
    const s = String(entry?.supplier || '').trim();
    if (s && s !== '-') set.add(s);
  }
  const ftaCachePath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
  if (fs.existsSync(ftaCachePath)) {
    try {
      const ftaCache = readJsonRecover(ftaCachePath) || {};
      for (const f of Object.values(ftaCache)) {
        const s = String(f?.supplier || '').trim();
        if (s && s !== '-') set.add(s);
      }
    } catch {}
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

const DOMAIN_SEARCH_HINTS = [
  {
    rx: /\b(clips?|fissagg|distanziator|guarnizion)/i,
    category: 'FERRAMENTA DECKING',
    reason: 'Accessori per fissare e posare le doghe del decking',
    terms: ['ferramenta decking', 'clip', 'clips', 'guarnizione']
  },
  {
    rx: /\b(vit[ei]|autoforan|autoperforan|truciolar)/i,
    category: 'FERRAMENTA DECKING',
    reason: 'Viteria di fissaggio per decking e sottostrutture',
    terms: ['ferramenta decking', 'vite', 'truciolare', 'autoperforante']
  },
  {
    rx: /\b(garapa|teak|ipe|bangkirai|wpc|dogh|decking)/i,
    category: 'DECKING',
    reason: 'Doghe e pavimentazioni per esterni',
    terms: ['decking', 'garapa', 'teak', 'wpc']
  },
  {
    rx: /\b(sottostrutt|tubolar|allumini|laric|travett|moral|barra)/i,
    category: 'SOTTOSTRUTTURA DECKING',
    reason: 'Elementi portanti per sottostruttura da esterno',
    terms: ['sottostruttura', 'alluminio', 'barra', 'larice']
  },
  {
    rx: /\b(oil|olio|impregnan|vernic|sundeck|ultracoat|deck\s*oil)/i,
    category: 'OLIO DECKING',
    reason: 'Oli e finiture protettive per decking e parquet',
    terms: ['oil', 'deck oil', 'sundeck', 'ultracoat', 'olio']
  },
  {
    rx: /\b(coll[ae]|adesiv|primer|ultrabond)/i,
    category: 'COLLE E PRIMER',
    reason: 'Adesivi e fondi di preparazione per posa',
    terms: ['colla', 'adesivo', 'primer']
  },
  {
    rx: /\b(battiscop|zoccolin|profil[oi]|angolar|terminal)/i,
    category: 'BATTISCOPA / PROFILI',
    reason: 'Profili di finitura, bordi e angolari',
    terms: ['battiscopa', 'profilo', 'angolare']
  }
];

function detectDomainSearchHints(query = '') {
  const q = String(query || '').trim();
  if (!q) return [];
  const out = [];
  const seen = new Set();
  for (const h of DOMAIN_SEARCH_HINTS) {
    if (h.rx.test(q) && !seen.has(h.category)) {
      seen.add(h.category);
      out.push({ category: h.category, reason: h.reason, terms: h.terms });
    }
  }
  return out;
}

export function searchPricesForConteggioX({ query = '', code = '', supplier = '', source = 'all', limit = 25 } = {}, config = {}) {
  const store = loadCruscottoStore(config);
  const priceIndex = buildPurchasePriceIndex(config, store);
  const suppliers = listKnownSuppliers(priceIndex);
  const suggestedCategories = detectDomainSearchHints(query);
  const results = [];
  const seen = new Set();

  const pushUnique = (item) => {
    const k = item.doc_type === 'LISTINO'
      ? `LISTINO|${norm(item.code)}|${norm(item.description).slice(0, 45)}|${item.price}`
      : `${norm(item.source)}|${norm(item.doc_number)}|${norm(item.supplier)}|${norm(item.description).slice(0, 45)}|${item.price}`;
    if (seen.has(k)) return;
    seen.add(k);
    results.push(item);
  };

  const runSearchPass = (qStr, cStr) => {
    if (source === 'all' || source === 'fatture') {
      const inv = searchInvoicesForProduct({ query: qStr, code: cStr, supplier, limit: Math.max(limit, 40) }, config, store) || [];
      for (const r of inv) {
        pushUnique({
          supplier: r.supplier || '-',
          doc_type: r.doc_type || 'FTA',
          doc_number: r.doc_number || '',
          doc_date: r.doc_date || '',
          code: r.code || '',
          description: r.description || '-',
          uom: r.uom || '',
          price: Number(r.price) || 0,
          source: r.source || 'Fattura Giobby',
          giobby_url: r.giobby_url || ''
        });
      }
    }

    if (source === 'all' || source === 'listino') {
      const wh = searchWarehouseCatalog({ query: qStr || cStr, limit: Math.max(limit, 40) }, config, store) || [];
      const supLow = norm(supplier);
      for (const r of wh) {
        const rSup = r.supplier_name || r.supplier || '';
        if (supLow && !norm(rSup).includes(supLow)) continue;
        pushUnique({
          supplier: rSup || 'Magazzino / Listino',
          doc_type: 'LISTINO',
          doc_number: r.warehouse || '',
          doc_date: r.price_date || '',
          code: r.code || '',
          description: r.description || '-',
          uom: r.uom || '',
          price: Number(r.unit_price_net ?? r.unitPrice ?? r.price ?? 0) || 0,
          source: r.price_origin || r.source || 'Listino Inventario'
        });
      }
    }

    if (source === 'all' || source === 'indice') {
      const idxRes = searchPurchasePriceCandidates({ query: qStr || cStr, supplier, limit: Math.max(limit, 40) }, priceIndex) || [];
      for (const r of idxRes) {
        pushUnique({
          supplier: r.supplier || '-',
          doc_type: r.origin_type || 'ACQ',
          doc_number: r.doc_number || '',
          doc_date: r.doc_date || '',
          code: r.origin_code || r.code || '',
          description: r.origin_desc || r.description || '-',
          uom: r.uom || '',
          price: Number(r.unitPrice ?? r.price ?? 0) || 0,
          source: r.source || 'Indice Acquisti',
          giobby_url: r.giobby_url || ''
        });
      }
    }
  };

  runSearchPass(query, code);

  // Se la query completa non trova alcun prezzo > 0, rilassa progressivamente ai token significativi (3 -> 2 -> 1)
  if (!results.some(r => r.price > 0) && query) {
    const tokens = String(query).replace(/[^a-zA-Z0-9\s]/g, ' ').trim().split(/\s+/).filter(t => t.length >= 4);
    if (tokens.length > 2) {
      runSearchPass(tokens.slice(0, 2).join(' '), '');
    }
    if (!results.some(r => r.price > 0) && tokens.length >= 1) {
      runSearchPass(tokens[0], '');
    }
  }

  // Espansione semantica per categoria (es. "clip" -> cerca anche in FERRAMENTA DECKING)
  if (suggestedCategories.length > 0 && results.filter(r => r.price > 0).length < 5) {
    for (const hint of suggestedCategories) {
      for (const term of hint.terms.slice(0, 2)) {
        runSearchPass(term, '');
      }
    }
  }

  // Ordina dando priorità a: (1) pertinenza testuale alla query, (2) righe con tutti i termini, (3) data più recente tra fatture reali e righe con prezzo
  const qWords = norm(query).replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 3);
  const relevance = (item) => {
    const descN = norm(item.description || '');
    const codeN = norm(item.code || '');
    const hay = `${codeN} ${descN}`;
    let hits = 0;
    for (const w of qWords) {
      if (hay.includes(w) || (w === 'clip' && /clips?/.test(hay))) hits++;
    }
    return hits;
  };
  results.sort((a, b) => {
    const ra = relevance(a);
    const rb = relevance(b);
    const strongA = qWords.length >= 2 && ra >= qWords.length ? 1 : 0;
    const strongB = qWords.length >= 2 && rb >= qWords.length ? 1 : 0;
    if (strongA !== strongB) return strongB - strongA;
    // Tra i match forti (es. tutte le parole chiave presenti), mostra prima i più recenti anche se la FTA non ha ancora il prezzo di riga estratto
    const dateA = String(a.doc_date || '');
    const dateB = String(b.doc_date || '');
    if (strongA === 1 && strongB === 1 && dateA !== dateB) {
      return dateB.localeCompare(dateA);
    }
    const pa = a.price > 0 ? 1 : 0;
    const pb = b.price > 0 ? 1 : 0;
    if (pa !== pb) return pb - pa;
    if (ra !== rb) return rb - ra;
    return dateB.localeCompare(dateA);
  });

  return {
    ok: true,
    suppliers,
    suggested_categories: suggestedCategories,
    results: results.slice(0, Math.max(1, Math.min(60, Number(limit) || 25)))
  };
}

export function setConteggioXConflictChoice(commessaKey, { family = '', choice = 'ddt' } = {}, user = {}) {
  const key = normalizeCode(commessaKey);
  const fam = norm(family);
  const ch = ['ddt', 'alt', 'both'].includes(choice) ? choice : 'ddt';
  if (!key || !fam) return { ok: false, error: 'Commessa o famiglia mancante.' };

  const gStore = readGestioneCommesseStore();
  const prev = gStore.items[key] || {};
  const prevCx = prev.conteggio_x || {};
  gStore.items[key] = {
    ...prev,
    conteggio_x: {
      ...prevCx,
      conflict_choices: {
        ...(prevCx.conflict_choices || {}),
        [fam]: ch
      }
    },
    updatedBy: user?.user || 'system',
    updatedAt: new Date().toISOString()
  };
  writeGestioneCommesseStore(gStore);
  return { ok: true, family: fam, choice: ch };
}

export function toggleConteggioXExcludedOcRow(commessaKey, { row_key = '', excluded = true } = {}, user = {}) {
  const key = normalizeCode(commessaKey);
  const rk = String(row_key || '').trim();
  if (!key || !rk) return { ok: false, error: 'Commessa o riga mancante.' };

  const gStore = readGestioneCommesseStore();
  const prev = gStore.items[key] || {};
  const prevCx = prev.conteggio_x || {};
  const prevList = Array.isArray(prevCx.excluded_oc_rows) ? prevCx.excluded_oc_rows : [];
  const nextSet = new Set(prevList);
  if (excluded) nextSet.add(rk);
  else nextSet.delete(rk);

  gStore.items[key] = {
    ...prev,
    conteggio_x: {
      ...prevCx,
      excluded_oc_rows: Array.from(nextSet)
    },
    updatedBy: user?.user || 'system',
    updatedAt: new Date().toISOString()
  };
  writeGestioneCommesseStore(gStore);
  return { ok: true, excluded_oc_rows: Array.from(nextSet) };
}

export function setConteggioXRowPriceOverride(commessaKey, { kind = 'cost', description = '', price = 0 } = {}, user = {}) {
  const key = normalizeCode(commessaKey);
  const desc = String(description || '').trim();
  if (!key || !desc) return { ok: false, error: 'Commessa o descrizione mancante.' };

  const gStore = readGestioneCommesseStore();
  const prev = gStore.items[key] || {};
  const prevCx = prev.conteggio_x || {};
  const field = kind === 'sale' ? 'price_overrides' : 'cost_overrides';
  gStore.items[key] = {
    ...prev,
    conteggio_x: {
      ...prevCx,
      [field]: {
        ...(prevCx[field] || {}),
        [desc]: Number(price) || 0
      }
    },
    updatedBy: user?.user || 'system',
    updatedAt: new Date().toISOString()
  };
  writeGestioneCommesseStore(gStore);
  return { ok: true };
}

export async function openConteggioXInExcel(commessaKey, { forceRefresh = false, skipLaunch = false } = {}, user = {}, config = {}) {
  const rawKey = normalizeCode(commessaKey);
  if (!rawKey) return { ok: false, error: 'Codice commessa mancante.' };
  const storeForKey = loadCruscottoStore(config);
  const matchedCommessa = (storeForKey?.commesse || []).find(
    c => normalizeCode(c.quote_code) === rawKey || normalizeCode(c.id) === rawKey
  );
  const key = normalizeCode(matchedCommessa?.quote_code) || rawKey;

  const isAdmin = user?.role === 'ADMIN';
  const templatePath = isAdmin
    ? (fs.existsSync(CONTEGGIO_TEMPLATE_PATH) ? CONTEGGIO_TEMPLATE_PATH : CONTEGGIO_FALLBACK_DOWNLOADS)
    : CONTEGGIO_AGENT_TEMPLATE_PATH;
  if (!fs.existsSync(templatePath)) {
    return { ok: false, error: `Modello ${path.basename(templatePath)} non trovato.` };
  }

  if (!fs.existsSync(CONTEGGIO_OUT_DIR)) {
    fs.mkdirSync(CONTEGGIO_OUT_DIR, { recursive: true });
  }

  const outPath = getSafeConteggioOutPath(key, isAdmin);
  const agentOutPath = getSafeConteggioOutPath(key, false);
  if (forceRefresh || !fs.existsSync(outPath)) {
    const payloadData = await buildConteggioXDataForCommessa(key, user, config);
    const finalPayload = isAdmin
      ? {
          ...payloadData,
          skip_costs: false,
          agent_ods_path: fs.existsSync(agentOutPath) ? agentOutPath : ''
        }
      : {
          code: payloadData.code,
          cliente: payloadData.cliente,
          agente: payloadData.agente,
          posatore: payloadData.posatore,
          items: payloadData.items,
          material_costs: [],
          skip_costs: true
        };
    const payloadJsonPath = path.join(CONTEGGIO_OUT_DIR, `._payload_${key.replace(/[^A-Za-z0-9_-]/g, '_')}_${isAdmin ? 'adm' : 'ag'}.json`);
    fs.writeFileSync(payloadJsonPath, JSON.stringify(finalPayload, null, 2), 'utf8');

    try {
      await execFileAsync('python', [PREFILL_SCRIPT_PATH, templatePath, outPath, payloadJsonPath], { timeout: 15000 });
    } finally {
      try { fs.unlinkSync(payloadJsonPath); } catch {}
    }
  }

  const st = fs.statSync(outPath);

  // Apre il file in Excel (su Windows usa il launcher associato)
  let launchedInExcel = false;
  if (!skipLaunch && process.platform === 'win32') {
    try {
      const child = spawn('cmd.exe', ['/c', 'start', '', outPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref();
      launchedInExcel = true;
    } catch {
      launchedInExcel = false;
    }
  }

  const gStore = readGestioneCommesseStore();
  const prev = gStore.items[key] || {};
  gStore.items[key] = {
    ...prev,
    conteggio_x: {
      ...(prev.conteggio_x || { stato: 'no', inviato_amm: false }),
      file_path: outPath,
      file_name: path.basename(outPath),
      opened_at: new Date().toISOString(),
      initial_mtime: st.mtimeMs,
      saved_confirmed: false
    },
    updatedBy: user?.user || 'system',
    updatedAt: new Date().toISOString()
  };
  writeGestioneCommesseStore(gStore);

  return {
    ok: true,
    is_admin: isAdmin,
    commessa_key: key,
    file_name: path.basename(outPath),
    file_path: outPath,
    launched_in_excel: launchedInExcel,
    download_url: `/api/commerciale/gestione-commesse/${encodeURIComponent(key)}/conteggio-x/download`
  };
}

export function confirmConteggioXSaved(commessaKey, { manualConfirm = true } = {}, user = {}) {
  const key = normalizeCode(commessaKey);
  if (!key) return { ok: false, error: 'Codice commessa mancante.' };

  const isAdmin = user?.role === 'ADMIN';
  const gStore = readGestioneCommesseStore();
  const prev = gStore.items[key] || {};
  const roleDefaultPath = getSafeConteggioOutPath(key, isAdmin);
  const filePath = fs.existsSync(roleDefaultPath) ? roleDefaultPath : (prev.conteggio_x?.file_path || roleDefaultPath);
  if (!fs.existsSync(filePath)) {
    return { ok: false, error: 'File Conteggio X non trovato. Apri prima il file in Excel.' };
  }

  const st = fs.statSync(filePath);
  const initMtime = Number(prev.conteggio_x?.initial_mtime || 0);
  const modifiedOnDisk = initMtime > 0 && st.mtimeMs > initMtime + 500;

  if (!modifiedOnDisk && !manualConfirm) {
    return {
      ok: false,
      saved: false,
      error: 'Il file non risulta ancora salvato dopo l’apertura in Excel.'
    };
  }

  gStore.items[key] = {
    ...prev,
    conteggio_x: {
      ...(prev.conteggio_x || {}),
      stato: 'si',
      file_path: filePath,
      file_name: path.basename(filePath),
      saved_confirmed: true,
      modified_on_disk: modifiedOnDisk,
      saved_at: new Date().toISOString(),
      compilato_da: user?.user || 'commerciale',
      compilato_at: new Date().toISOString()
    }
  };
  writeGestioneCommesseStore(gStore);

  return {
    ok: true,
    saved: true,
    modified_on_disk: modifiedOnDisk,
    file_name: path.basename(filePath)
  };
}

export function getConteggioXFilePath(commessaKey, user = {}) {
  const key = normalizeCode(commessaKey);
  const isAdmin = user?.role === 'ADMIN';
  const rolePath = getSafeConteggioOutPath(key, isAdmin);
  if (fs.existsSync(rolePath)) return rolePath;
  if (!isAdmin) return null;
  const gStore = readGestioneCommesseStore();
  const filePath = gStore.items[key]?.conteggio_x?.file_path || rolePath;
  return fs.existsSync(filePath) ? filePath : null;
}

export function savePlaudPdfForCommessa(commessaKey, { filename = '', base64 = '' } = {}, user = {}) {
  const key = normalizeCode(commessaKey);
  if (!key) return { ok: false, error: 'Codice commessa mancante.' };
  if (!base64) return { ok: false, error: 'Contenuto PDF mancante.' };

  const rawB64 = String(base64).replace(/^data:application\/pdf;base64,/i, '');
  const pdfBuf = Buffer.from(rawB64, 'base64');
  if (pdfBuf.length < 5 || pdfBuf.subarray(0, 5).toString('ascii') !== '%PDF-') {
    return { ok: false, error: 'Il file caricato non è un PDF valido.' };
  }

  if (!fs.existsSync(PLAUD_PDF_DIR)) {
    fs.mkdirSync(PLAUD_PDF_DIR, { recursive: true });
  }
  const cleanBase = String(filename || `${key}_plaud.pdf`).replace(/[^A-Za-z0-9._-]/g, '_');
  const finalName = cleanBase.toLowerCase().startsWith(key.toLowerCase()) ? cleanBase : `${key}_${cleanBase}`;
  const outPath = path.join(PLAUD_PDF_DIR, finalName.endsWith('.pdf') ? finalName : `${finalName}.pdf`);
  fs.writeFileSync(outPath, pdfBuf);

  const gStore = readGestioneCommesseStore();
  const prev = gStore.items[key] || {};
  gStore.items[key] = {
    ...prev,
    sopralluogo_pietro_plaud: {
      ...(prev.sopralluogo_pietro_plaud || {}),
      status: 'eseguito',
      pdf_file: path.basename(outPath),
      uploaded_by: user?.user || 'system',
      uploaded_at: new Date().toISOString()
    }
  };
  writeGestioneCommesseStore(gStore);
  return {
    ok: true,
    file_name: path.basename(outPath),
    pdf_url: `/api/commerciale/gestione-commesse/${encodeURIComponent(key)}/plaud-pdf`
  };
}

export function getPlaudPdfFilePath(commessaKey, config = {}) {
  const key = normalizeCode(commessaKey);
  const gStore = readGestioneCommesseStore();
  const savedName = gStore.items[key]?.sopralluogo_pietro_plaud?.pdf_file || '';
  const files = listPlaudPdfFiles(config);
  if (savedName) {
    const exact = files.find(f => f.name === savedName);
    if (exact) return exact.path;
  }
  const store = loadCruscottoStore(config);
  const commessa = (store?.commesse || []).find(c => normalizeCode(c.quote_code || c.id) === key);
  const matched = matchPlaudPdfForCommessa(key, commessa?.client_name || '', files);
  return matched ? matched.path : null;
}

const MERCE_SEARCH_TYPES = new Set(['OC', 'OF', 'EM', 'DDT']);
const MERCE_EXCLUDED_DOC_STATUS = /RETURN|WRITE_OFF|CANCEL|ANNULL|DELET|BOZZA|DRAFT/i;

function normalizeMerceDocType(rawType) {
  const name = String(rawType || '').normalize('NFD').replace(/\p{M}/gu, '').toUpperCase().replace(/[^A-Z]/g, '');
  if (name === 'ODA' || name === 'ORDINEFORNITORE') return 'OF';
  if (name === 'DDTUSCITA') return 'DDT';
  return name;
}

export function searchMerceDocsForCommessa({ q = '', docType = '', commessaKey = '', limit = 30 } = {}, user = {}, config = {}) {
  const store = loadCruscottoStore(config);
  const docs = Array.isArray(store?.giobbyDocs) ? store.giobbyDocs : [];
  const wantedType = normalizeMerceDocType(docType);
  const queryTerms = norm(q).split(/\s+/).filter(Boolean);
  const key = normalizeCode(commessaKey);
  const commessa = key ? (store?.commesse || []).find(c => normalizeCode(c.quote_code || c.id) === key) : null;
  const commessaSede = commessa ? norm(commessa.sede_code || 'romagna') : '';
  const maxItems = Math.max(1, Math.min(80, Number(limit) || 30));

  const results = [];
  for (const d of docs) {
    const dt = normalizeMerceDocType(d?.doc_type);
    if (!MERCE_SEARCH_TYPES.has(dt)) continue;
    if (wantedType && wantedType !== 'ALL' && dt !== wantedType) continue;
    if (MERCE_EXCLUDED_DOC_STATUS.test(d.doc_status || '')) continue;
    if (dt === 'DDT' && /INBOUND|ENTRATA|INGRESSO/i.test(d.direction || d.movement_type || '')) continue;
    const dSede = norm(d.sede_code || 'romagna');
    if (commessaSede && dSede && dSede !== commessaSede) continue;

    if (queryTerms.length > 0) {
      const rowText = (d.rows || []).slice(0, 12).map(r => `${r.code || ''} ${r.description || ''}`).join(' ');
      const hay = norm(`${dt} ${d.doc_number || ''} ${d.doc_date || ''} ${d.contact_name || ''} ${d.reference || ''} ${d.dest_company || ''} ${d.dest_city || ''} ${rowText}`);
      if (!queryTerms.every(t => hay.includes(t))) continue;
    }

    const gid = String(d.giobby_id || '').trim();
    results.push({
      id: gid,
      doc_id: String(d.id || '').trim(),
      giobby_id: gid,
      type: dt,
      number: String(d.doc_number || '').trim(),
      date: String(d.doc_date || '').slice(0, 10),
      supplier: String(d.contact_name || '').trim(),
      reference: String(d.reference || '').trim(),
      sede: String(d.sede_code || 'romagna').toUpperCase(),
      url: dSede === 'romagna' ? buildGiobbyDocUrl(dt, gid) : ''
    });
  }

  results.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(b.number || '').localeCompare(String(a.number || '')));
  return { ok: true, total: results.length, items: results.slice(0, maxItems) };
}

export function setManualMerceDocLink(commessaKey, payload = {}, user = {}, config = {}) {
  const key = normalizeCode(commessaKey);
  if (!key) return { ok: false, error: 'Codice commessa mancante.' };
  const action = String(payload.action || 'add').toLowerCase();
  const docType = normalizeMerceDocType(payload.type || payload.doc_type);
  const giobbyId = String(payload.giobby_id || payload.id || '').trim();
  const docId = String(payload.doc_id || '').trim();
  if (!giobbyId && !docId) return { ok: false, error: 'Identificativo documento mancante.' };
  if (action !== 'remove' && !MERCE_SEARCH_TYPES.has(docType)) {
    return { ok: false, error: 'Tipo documento non valido (usa OC, OF, EM o DDT).' };
  }

  const gStore = readGestioneCommesseStore();
  const prev = gStore.items[key] || {};
  const list = Array.isArray(prev.manual_merce_links) ? [...prev.manual_merce_links] : [];
  const sameDoc = item =>
    (docType && normalizeMerceDocType(item.doc_type) === docType) &&
    ((giobbyId && String(item.giobby_id || '') === giobbyId) || (docId && String(item.doc_id || '') === docId));

  let nextList;
  if (action === 'remove') {
    nextList = list.filter(item => !sameDoc(item) && String(item.id || '') !== String(payload.link_id || ''));
  } else {
    const status = payload.status === 'rejected' ? 'rejected' : 'active';
    const entry = {
      id: `ml-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      doc_id: docId,
      giobby_id: giobbyId,
      doc_type: docType,
      doc_number: String(payload.number || payload.doc_number || '').trim(),
      doc_date: String(payload.date || payload.doc_date || '').slice(0, 10),
      supplier: String(payload.supplier || payload.partner || '').trim(),
      reference: String(payload.reference || '').trim(),
      sede_code: String(payload.sede || payload.sede_code || 'ROMAGNA').toUpperCase(),
      status,
      reason: String(payload.reason || (status === 'rejected' ? 'Escluso manualmente' : 'Associato manualmente')).trim(),
      author: String(user?.user || user?.role || 'ADMIN').trim(),
      created_at: new Date().toISOString()
    };
    nextList = list.filter(item => !sameDoc(item));
    nextList.push(entry);
  }

  gStore.items[key] = {
    ...prev,
    manual_merce_links: nextList,
    updated_at: new Date().toISOString(),
    updated_by: String(user?.user || user?.role || 'ADMIN').trim()
  };
  writeGestioneCommesseStore(gStore);

  // Sincronizza l'associazione/esclusione manuale anche nello store di Nuovo Cruscotto (commessa.docs)
  syncCommessaToCruscottoStore(key, commessa => {
    if (!Array.isArray(commessa.docs)) commessa.docs = [];
    const matchesDoc = d =>
      normalizeMerceDocType(d?.doc_type) === docType &&
      ((giobbyId && String(d?.giobby_id || '') === giobbyId) || (docId && String(d?.id || '') === docId));
    if (action === 'remove') {
      const before = commessa.docs.length;
      commessa.docs = commessa.docs.filter(d => !matchesDoc(d));
      return commessa.docs.length !== before;
    }
    const status = payload.status === 'rejected' ? 'rejected' : 'confirmed';
    const existingIdx = commessa.docs.findIndex(matchesDoc);
    const updatedDoc = {
      ...(existingIdx >= 0 ? commessa.docs[existingIdx] : {}),
      id: docId || (giobbyId ? `DOC-${docType}-${giobbyId}` : ''),
      giobby_id: giobbyId,
      doc_type: docType,
      doc_number: String(payload.number || payload.doc_number || '').trim(),
      doc_date: String(payload.date || payload.doc_date || '').slice(0, 10),
      contact_name: String(payload.supplier || payload.partner || '').trim(),
      reference: String(payload.reference || '').trim(),
      link_source: 'manual',
      link_status: status
    };
    if (existingIdx >= 0) commessa.docs[existingIdx] = updatedDoc;
    else commessa.docs.push(updatedDoc);
    return true;
  }, config);

  return { ok: true, commessa_key: key, manual_merce_links: nextList };
}

export function archiveGestioneCommessaToStorico(commessaKey, payload = {}, user = {}, config = {}) {
  const key = normalizeCode(commessaKey);
  if (!key) return { ok: false, error: 'Codice commessa mancante.' };
  const store = loadCruscottoStore(config);
  const commessa = (store?.commesse || []).find(c => normalizeCode(c.quote_code || c.id) === key);
  const cliente = String(payload.cliente || commessa?.client_name || '').trim();
  const zona = String(payload.sede_code || commessa?.sede_code || 'romagna').toUpperCase();
  const note = String(payload.note || '').trim();

  const archived = archiveToStoricoAi([{
    commessa_key: key,
    quote_code: String(commessa?.quote_code || key).trim(),
    cliente,
    zona,
    doc_status: 'ARCHIVED_MANUAL',
    storico_scope: 'magazzino',
    closure_source: 'manuale_gestione_commesse',
    evidence: note ? [note] : ['Archiviata manualmente da Gestione Commesse (associazione documenti incerta/chiusa)']
  }], user, config);

  // Rimuove eventuale force_visible così esce dalla vista attiva
  const gStore = readGestioneCommesseStore();
  if (gStore.items[key]?.force_visible) {
    gStore.items[key] = {
      ...gStore.items[key],
      force_visible: false,
      updated_at: new Date().toISOString(),
      updated_by: String(user?.user || user?.role || 'ADMIN').trim()
    };
    writeGestioneCommesseStore(gStore);
  }
  return { ...archived, commessa_key: key };
}
