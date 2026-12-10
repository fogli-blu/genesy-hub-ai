import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { APP_ROOT } from './env.js';

const execFileAsync = promisify(execFile);
const CONTEGGIO_TEMPLATE_PATH = path.join(APP_ROOT, 'data', 'templates', 'conteggi_XOK2.ods');
const CONTEGGIO_FALLBACK_DOWNLOADS = 'C:\\Users\\Utente\\Downloads\\conteggi XOK2.ods';
const CONTEGGIO_OUT_DIR = path.join(APP_ROOT, 'data', 'conteggi_x');
const PREFILL_SCRIPT_PATH = path.join(APP_ROOT, 'scripts', 'prefill_conteggio_x.py');
import { readJsonRecover, writeJsonAtomic } from './safe-json.js';
import { loadCruscottoStore } from './connectors/cruscotto.js';
import { getCruscottoOperativo } from './cruscotto-operativo.js';
import { computeMarginalitaAndCashflow } from './genesy-hub-engine.js';
import { isCommessaVisibleToUser } from './auth.js';
import { createTicket } from './tickets-store.js';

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
export function parsePagamentiToInvoiceCount(rawPagamenti) {
  if (!rawPagamenti) {
    return { count: 4, raw: '', source: 'default', tranches: [] };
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
    return { count: 4, raw: '', source: 'default', tranches: [] };
  }

  // 1. Cerca percentuali esplicite (es. 30%, 40%, 20%, 10%)
  const pctMatches = raw.match(/\d+(?:[.,]\d+)?\s*%/g);
  if (pctMatches && pctMatches.length >= 1) {
    const parts = raw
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
  const explicitNum = raw.match(/\b([1-8])\s*(?:fattur[ae]|rat[ae]|tranch[es]?|accont[io]\s*\+\s*saldo)\b/i);
  if (explicitNum) {
    const count = Number(explicitNum[1]);
    return { count, raw, source: 'genesy_pagamenti', tranches: [] };
  }

  // 3. Separa per delimitatori comuni (+, ;, |, a capo)
  const splitParts = raw
    .split(/\s*[+;\n|]\s*/)
    .map(s => s.trim())
    .filter(s => s.length >= 3);
  if (splitParts.length >= 2 && splitParts.length <= 8) {
    return { count: splitParts.length, raw, source: 'genesy_pagamenti', tranches: splitParts };
  }

  // 4. Riconoscimento "unica soluzione" / "100%" / "saldo alla consegna"
  if (/unica\s+soluzione|rimessa\s+diretta|bonifico\s+vista\s+fattura|anticipato\s+100/i.test(raw)) {
    return { count: 1, raw, source: 'genesy_pagamenti', tranches: [raw] };
  }

  return { count: 4, raw, source: 'default_fallback', tranches: [] };
}

async function fetchGenesyPagamentiMap(sede = 'romagna', config = {}) {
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

    const qUrl = `${url.replace(/\/$/, '')}/rest/v1/quotes?select=id,number,extra_fields,notes&or=(deleted.is.null,deleted.eq.false)&order=date.desc&limit=1000`;
    const res = await fetch(qUrl, {
      headers: { apikey: serviceKey || anonKey, Authorization: `Bearer ${bearer}` },
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return map;
    const rows = await res.json();
    if (Array.isArray(rows)) {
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
    }
    genesyPaymentsCache.set(s, { fetchedAt: Date.now(), map });
  } catch {
    // Fallback silenzioso su store locale
  }
  return map;
}

function classifyFtvPaid(doc) {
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

function findMatchedFtvDocsForCommessa(commessa, code, giobbyFtvDocs = []) {
  const codeLow = norm(code);
  const clientTokens = norm(commessa?.client_name || '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 3);

  const byCode = [];
  const byClient = [];
  for (const d of giobbyFtvDocs) {
    const hayRef = norm(`${d.reference || ''} ${(d.rows || []).map(r => r.description || '').join(' ')}`);
    if (codeLow && codeLow.length >= 3 && hayRef.includes(codeLow)) {
      byCode.push(d);
      continue;
    }
    if (clientTokens.length >= 2) {
      const contactLow = norm(d.contact_name || '');
      if (clientTokens.every(t => contactLow.includes(t))) {
        byClient.push(d);
      }
    }
  }
  const matched = byCode.length > 0 ? byCode : byClient;
  return matched.sort((a, b) => String(a.doc_date || '').localeCompare(String(b.doc_date || '')));
}

function deriveMerceStatus(regiaRow, commessa, saved = {}) {
  if (saved.merce_override) return saved.merce_override;

  const docs = Array.isArray(commessa?.docs) ? commessa.docs : [];
  const hasDdt = docs.some(d => String(d.doc_type || '').toUpperCase() === 'DDT');
  if (hasDdt) return 'consegnata';

  if (regiaRow) {
    if (Number(regiaRow.lavorazioni_pending || 0) > 0 || Number(regiaRow.lavorazioni_esterne_open || 0) > 0) {
      return 'in_lavorazione';
    }
    if (regiaRow.pipeline_stage === 'in_magazzino_em') return 'a_magazzino';
    if (regiaRow.pipeline_stage === 'da_completare') return 'consegna_parziale';
    if (regiaRow.pipeline_stage === 'of_in_arrivo' || regiaRow.pipeline_stage === 'of_ritardo') return 'in_attesa';
    if (regiaRow.pipeline_stage === 'da_ordinare') return 'ordinata';
  }

  return 'ordinata';
}

function deriveAvanzamentoStatus(regiaRow, commessa, isRipristino, saved = {}) {
  if (saved.avanzamento_override) {
    if (isRipristino && saved.avanzamento_override === 'fine_esecuzione_pavimento') {
      return 'lavori_finiti';
    }
    return saved.avanzamento_override;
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

export async function getGestioneCommesse({ q = '', agente = '', merce = '', avanzamento = '', year = '2026', limit = 200 } = {}, user = {}, config = {}) {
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
  const queryLow = norm(q);
  const agentLow = isAdmin ? norm(agente) : '';
  const commesse = Array.isArray(store?.commesse) ? store.commesse : [];
  const giobbyDocs = Array.isArray(store?.giobbyDocs) ? store.giobbyDocs : [];
  const giobbyFtvDocs = giobbyDocs.filter(d => String(d.doc_type || '').toUpperCase() === 'FTV');
  const docById = new Map(giobbyDocs.map(d => [String(d.id), d]));

  const allAgentiSet = new Set();
  const rows = [];
  for (const c of commesse) {
    if (!c || !isCommessaVisibleToUser(c, user)) continue;
    const st = norm(c.operational_status);
    if (st === 'archived' || st === 'deleted') continue;

    const code = normalizeCode(c.quote_code || c.id);
    if (year && year !== 'all') {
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

    const key = code || String(c.id);
    const saved = manualStore.items[key] || {};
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
    const nFatture = Number(saved.fatturazione_totale_attese) || parsedPag.count;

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
    const hasUnpaidEmessa = fatture.some(f => f.emessa && !f.saldata);

    const merceState = deriveMerceStatus(regiaRow, c, saved);
    if (merce && merce !== 'all' && merceState !== merce) continue;

    const avanzamentoState = deriveAvanzamentoStatus(regiaRow, c, isRipristino, saved);
    if (avanzamento && avanzamento !== 'all' && avanzamentoState !== avanzamento) continue;

    // Consegnabilità: "no" se ci sono fatture emesse non saldate (o nessuna fattura saldata su merce in attesa consegna), salvo override
    const autoConsegnabile = !hasUnpaidEmessa && (emesseCount === 0 || saldateCount === emesseCount);
    const consegnabilita = saved.consegnabilita_override || (autoConsegnabile ? 'si' : 'no');

    rows.push({
      commessa_key: key,
      riferimento: code,
      cliente,
      agente: agentName,
      citta: c.city || '',
      data_posa: regiaRow?.data_posa || '',
      is_ripristino: isRipristino,
      merce: merceState,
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
      sopralluogo_pietro: saved.sopralluogo_pietro_plaud || { status: '', link: '', note: '' },
      avanzamento: avanzamentoState,
      sopralluogo_fine_cantiere: saved.sopralluogo_fine_cantiere || { status: '', data: '', note: '' },
      conteggio_x: saved.conteggio_x || { stato: 'no', compilato_da: '', compilato_at: '', inviato_amm: false, note: '' },
      notifiche_inviate: saved.notifiche_inviate || {}
    });
  }

  rows.sort((a, b) => String(b.riferimento).localeCompare(String(a.riferimento)));
  const sliced = rows.slice(0, Math.max(1, Math.min(500, Number(limit) || 200)));
  const agenti = isAdmin ? Array.from(allAgentiSet).sort() : [];

  return {
    ok: true,
    is_admin: isAdmin,
    current_user: user?.user || '',
    total: rows.length,
    agenti,
    rows: sliced
  };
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

  // 1. Merce -> a_magazzino: notifica Amministrazione per 2° acconto + CC commerciale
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

    const msg = `Il Commerciale ha compilato, salvato e inviato Conteggi X per la commessa ${key} (${clienteRef}). File: ${path.basename(filePath || `Conteggio_X_${key}.ods`)}. Pronto per verifica ed elaborazione in Amministrazione.`;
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

function getSafeConteggioOutPath(key) {
  const safe = String(key || 'COMMESSA').replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(CONTEGGIO_OUT_DIR, `Conteggio_X_${safe}.ods`);
}

export async function openConteggioXInExcel(commessaKey, { forceRefresh = false } = {}, user = {}, config = {}) {
  const key = normalizeCode(commessaKey);
  if (!key) return { ok: false, error: 'Codice commessa mancante.' };

  const templatePath = fs.existsSync(CONTEGGIO_TEMPLATE_PATH)
    ? CONTEGGIO_TEMPLATE_PATH
    : CONTEGGIO_FALLBACK_DOWNLOADS;
  if (!fs.existsSync(templatePath)) {
    return { ok: false, error: 'Modello conteggi XOK2.ods non trovato.' };
  }

  const store = loadCruscottoStore(config);
  const commessa = (store?.commesse || []).find(
    c => normalizeCode(c.quote_code || c.id) === key
  );
  const regiaData = getCruscottoOperativo({ q: key, section: 'regia_pose', year: 'all', limit: 20 }, user, config);
  const regiaRow = (regiaData.regia_pose || []).find(r => normalizeCode(r.commessa) === key) || null;

  if (!fs.existsSync(CONTEGGIO_OUT_DIR)) {
    fs.mkdirSync(CONTEGGIO_OUT_DIR, { recursive: true });
  }

  const outPath = getSafeConteggioOutPath(key);
  if (forceRefresh || !fs.existsSync(outPath)) {
    const items = (Array.isArray(commessa?.materials) ? commessa.materials : [])
      .filter(m => m && !m.is_excluded)
      .slice(0, 18)
      .map(m => ({
        description: String(m.description || m.item_code || '').trim(),
        uom: String(m.uom || '').trim(),
        qty: m.qty_oc ?? ''
      }));

    const payloadJsonPath = path.join(CONTEGGIO_OUT_DIR, `._payload_${key.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
    fs.writeFileSync(payloadJsonPath, JSON.stringify({
      code: key,
      cliente: String(commessa?.client_name || '').trim(),
      agente: String(commessa?.agent_name || '').trim(),
      posatore: String(regiaRow?.posatore || '').trim(),
      items
    }, null, 2), 'utf8');

    try {
      await execFileAsync('python', [PREFILL_SCRIPT_PATH, templatePath, outPath, payloadJsonPath], { timeout: 15000 });
    } finally {
      try { fs.unlinkSync(payloadJsonPath); } catch {}
    }
  }

  const st = fs.statSync(outPath);

  // Apre il file in Excel (su Windows usa il launcher associato o excel.exe)
  let launchedInExcel = false;
  if (process.platform === 'win32') {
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

  const gStore = readGestioneCommesseStore();
  const prev = gStore.items[key] || {};
  const filePath = prev.conteggio_x?.file_path || getSafeConteggioOutPath(key);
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

export function getConteggioXFilePath(commessaKey) {
  const key = normalizeCode(commessaKey);
  const gStore = readGestioneCommesseStore();
  const filePath = gStore.items[key]?.conteggio_x?.file_path || getSafeConteggioOutPath(key);
  return fs.existsSync(filePath) ? filePath : null;
}
