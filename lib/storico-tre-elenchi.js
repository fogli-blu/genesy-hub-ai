import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './env.js';
import { readJsonCached } from './safe-json.js';
import { isCommessaVisibleToUser, isCantiereVisibleToUser } from './auth.js';
import { readPillarStore } from './genesy-hub-store.js';
import { loadCruscottoStore, resolveCruscottoPath } from './connectors/cruscotto.js';
import { loadCantieriStore, resolveCantieriPath } from './connectors/cantieri.js';
import { buildGiobbyDocUrl, parseRefClientAndCode } from './connectors/giobby-live.js';
import { isNonMaterialRow } from './connectors/purchase-prices.js';
import { buildMerceAssociations } from './merce-commesse.js';
import {
  SALDO_CODES,
  extractFtvBillingCodes,
  normalizeFtvPaymentState,
  getStoricoAiList
} from './storico-ai.js';

const yieldLoop = () => new Promise(resolve => setImmediate(resolve));

function normKey(v) {
  return String(v || '').toLowerCase().trim();
}

function normCodeUp(v) {
  return String(v || '').toUpperCase().trim();
}

function toIsoDate(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const it = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (it) return `${it[3]}-${it[2]}-${it[1]}`;
  return '';
}

function safeMtime(filePath) {
  try {
    return filePath && fs.existsSync(filePath) ? fs.statSync(filePath).mtimeMs : 0;
  } catch {
    return 0;
  }
}

const _treElenchiCache = new Map();
const _treElenchiInFlight = new Map();

function buildVersionKey(user, config) {
  const userScope = user?.role === 'ADMIN' ? 'ADMIN' : `${user?.role || ''}:${user?.user || ''}`;
  const dataDir = path.join(APP_ROOT, 'data');
  return [
    userScope,
    safeMtime(resolveCruscottoPath(config)),
    safeMtime(resolveCantieriPath(config)),
    safeMtime(path.join(dataDir, 'genesy_hub_store.json')),
    safeMtime(path.join(dataDir, 'gestione_commesse_store.json'))
  ].join('|');
}

const CANTIERE_FINITO_RX = /^(storico|finit[oaie]?|lavori?_finit[oaie]?|completat[oaie]?|chius[oaie]?|conclus[oaie]?)$/i;

async function computeBaseTreElenchi(user = {}, config = {}) {
  const crusStore = loadCruscottoStore(config) || { commesse: [], giobbyDocs: [] };
  const cantStore = loadCantieriStore(config) || { cantieri: [], deleted_cantieri_ids: [] };
  const pillar = readPillarStore(config) || {};
  const gcPath = path.join(APP_ROOT, 'data', 'gestione_commesse_store.json');
  const gcStore = fs.existsSync(gcPath) ? (readJsonCached(gcPath) || {}) : {};
  const storicoList = getStoricoAiList(config);

  const commesse = Array.isArray(crusStore.commesse) ? crusStore.commesse : [];
  const giobbyDocs = Array.isArray(crusStore.giobbyDocs) ? crusStore.giobbyDocs : [];

  const commessaByCode = new Map();
  const commessaById = new Map();
  const commessaByDocId = new Map();
  const commesseByNameKey = new Map();
  const NAME_STOP = new Set(['srl', 'srls', 'snc', 'sas', 'spa', 'di', 'de', 'del', 'della', 'da', 'la', 'le', 'ditta', 'impresa']);
  const buildPersonKey = (s) => String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 2 && !NAME_STOP.has(t))
    .sort()
    .join(' ');

  for (const cm of commesse) {
    if (!cm) continue;
    const qc = normKey(cm.quote_code);
    const cid = normKey(cm.id);
    if (qc && !commessaByCode.has(qc)) commessaByCode.set(qc, cm);
    if (cid && !commessaById.has(cid)) commessaById.set(cid, cm);
    const nk = buildPersonKey(cm.client_name);
    if (nk && nk.includes(' ')) {
      if (!commesseByNameKey.has(nk)) commesseByNameKey.set(nk, []);
      commesseByNameKey.get(nk).push(cm);
    }
    for (const d of (cm.docs || [])) {
      if (d?.link_status === 'rejected') continue;
      for (const rawId of [d?.id, d?.doc_id, d?.giobby_id]) {
        if (rawId) commessaByDocId.set(String(rawId), cm);
      }
    }
  }

  const storicoByKey = new Map();
  for (const st of storicoList) {
    const k1 = normKey(st?.quote_code);
    const k2 = normKey(st?.commessa_key);
    if (k1) storicoByKey.set(k1, st);
    if (k2) storicoByKey.set(k2, st);
  }

  await yieldLoop();

  // =========================================================
  // 1. STORICO AMMINISTRAZIONE (INTSAL / ESTSAL pagato)
  // =========================================================
  const ammMap = new Map();

  for (const doc of giobbyDocs) {
    if (String(doc?.doc_type || '').toUpperCase() !== 'FTV') continue;
    if (normalizeFtvPaymentState(doc.doc_status) !== 'pagata') continue;
    const saldoCodes = extractFtvBillingCodes(doc).filter(c => SALDO_CODES.has(c));
    if (saldoCodes.length === 0) continue;

    let cm = commessaByDocId.get(String(doc.id || '')) ||
      (doc.giobby_id ? commessaByDocId.get(String(doc.giobby_id)) : null);
    const parsedRef = parseRefClientAndCode(doc.reference || doc.note || '');
    if (!cm && parsedRef.code) {
      cm = commessaByCode.get(normKey(parsedRef.code)) || null;
    }
    const ftvDate = toIsoDate(doc.doc_date);
    if (!cm && doc.contact_name) {
      const cands = commesseByNameKey.get(buildPersonKey(doc.contact_name)) || [];
      if (cands.length === 1) {
        cm = cands[0];
      } else if (cands.length > 1) {
        const valid = cands
          .filter(x => !ftvDate || !x.quote_date || toIsoDate(x.quote_date) <= ftvDate)
          .sort((a, b) => toIsoDate(b.quote_date).localeCompare(toIsoDate(a.quote_date)));
        cm = valid[0] || cands[0];
      }
    }
    if (cm && !isCommessaVisibleToUser(cm, user)) continue;
    if (!cm && user?.role !== 'ADMIN') continue;

    const codeUp = normCodeUp(cm?.quote_code || parsedRef.code || `FTV-${doc.doc_number || doc.id}`);
    const mapKey = normKey(codeUp);
    if (!mapKey) continue;

    const stArch = storicoByKey.get(mapKey) || (cm?.id ? storicoByKey.get(normKey(cm.id)) : null);
    const prev = ammMap.get(mapKey);
    if (prev && prev.ftv_date && ftvDate && prev.ftv_date > ftvDate) continue;

    const cleanRefClient = parsedRef.client && !/^ftv\s+n\./i.test(parsedRef.client) ? parsedRef.client : '';
    ammMap.set(mapKey, {
      commessa: codeUp,
      commessa_key: stArch?.commessa_key || mapKey,
      cliente: String(cm?.client_name || doc.contact_name || cleanRefClient || '-').trim(),
      agente: String(cm?.agent_name || '-').trim(),
      sede: normCodeUp(cm?.sede_code || doc.sede_code || 'romagna'),
      saldo_code: saldoCodes.join(' + '),
      ftv_number: String(doc.doc_number || '-'),
      ftv_date: ftvDate,
      ftv_amount: Math.round((Number(doc.total_amount) || 0) * 100) / 100,
      giobby_url: doc.giobby_url || buildGiobbyDocUrl('FTV', doc.giobby_id || doc.id),
      condizione: `${saldoCodes.join('/')} Pagato`,
      archived_at: stArch?.archived_at ? String(stArch.archived_at).slice(0, 10) : ftvDate,
      can_restore: Boolean(stArch)
    });
  }

  for (const st of storicoList) {
    const scope = normKey(st?.storico_scope);
    const saldoCode = normCodeUp(st?.saldo_code);
    const docStatus = normCodeUp(st?.doc_status);
    const isPaidSaldo = SALDO_CODES.has(saldoCode) && docStatus === 'PAID_STATUS';
    const isManualAmm = scope === 'amministrazione' || scope === 'admin';
    if (!isPaidSaldo && !isManualAmm) continue;

    const codeUp = normCodeUp(st.quote_code || st.commessa_key);
    const mapKey = normKey(codeUp);
    if (!mapKey || ammMap.has(mapKey)) continue;

    const cm = commessaByCode.get(mapKey) || commessaById.get(normKey(st.commessa_key));
    if (cm && !isCommessaVisibleToUser(cm, user)) continue;
    if (!cm && user?.role !== 'ADMIN') continue;

    ammMap.set(mapKey, {
      commessa: codeUp,
      commessa_key: st.commessa_key || mapKey,
      cliente: String(st.cliente || cm?.client_name || '-').trim(),
      agente: String(cm?.agent_name || '-').trim(),
      sede: normCodeUp(st.zona || cm?.sede_code || 'romagna'),
      saldo_code: saldoCode || '-',
      ftv_number: String(st.ftv_number || '-'),
      ftv_date: toIsoDate(st.ftv_date),
      ftv_amount: Math.round((Number(st.ftv_amount) || 0) * 100) / 100,
      giobby_url: String(st.giobby_url || ''),
      condizione: isPaidSaldo ? `${saldoCode} Pagato` : 'Archiviata Manuale Amm.',
      archived_at: toIsoDate(st.archived_at) || toIsoDate(st.ftv_date),
      can_restore: true
    });
  }

  const amministrazione = [...ammMap.values()].sort((a, b) =>
    String(b.ftv_date || b.archived_at || '').localeCompare(String(a.ftv_date || a.archived_at || ''))
  );

  await yieldLoop();

  // =========================================================
  // 2. STORICO MAGAZZINO (Tutti gli OF + EM con DDT uscita)
  // =========================================================
  const manualMerceLinks = {};
  for (const [k, item] of Object.entries(gcStore.items || {})) {
    if (Array.isArray(item?.manual_merce_links) && item.manual_merce_links.length > 0) {
      manualMerceLinks[k] = item.manual_merce_links;
    }
  }
  const merceMap = buildMerceAssociations(
    commesse,
    giobbyDocs,
    pillar,
    (desc) => isNonMaterialRow(desc),
    { manualMerceLinks }
  );

  await yieldLoop();

  const magMap = new Map();
  let _mIdx = 0;
  for (const [cm, info] of merceMap.entries()) {
    if (++_mIdx % 80 === 0) await yieldLoop();
    if (!cm || !isCommessaVisibleToUser(cm, user)) continue;

    const ofs = info.documents.filter(d => d.type === 'OF');
    const ems = info.documents.filter(d => d.type === 'EM');
    const ddts = info.documents.filter(d => d.type === 'DDT');

    const isOpHist = normKey(cm.operational_status) === 'history';
    const allOfInEm = ofs.length > 0 && ems.length > 0 && (info.receipt === 'complete' || (info.receipt === 'unknown' && isOpHist));
    const allExitedDdt = ddts.length > 0 && (info.delivery === 'complete' || isOpHist);
    if (!allOfInEm || !allExitedDdt) continue;

    const codeUp = normCodeUp(cm.quote_code || cm.id);
    const mapKey = normKey(codeUp);
    if (!mapKey) continue;

    const mapDocLink = (d) => ({
      number: String(d.number || d.id || '-'),
      date: toIsoDate(d.date),
      supplier: d.supplier || '',
      giobby_url: d.id ? buildGiobbyDocUrl(d.type, d.id) : ''
    });

    const ddtList = ddts.map(mapDocLink);
    const ultimoDdt = ddtList.map(d => d.date).filter(Boolean).sort().slice(-1)[0] || '';
    const stArch = storicoByKey.get(mapKey);

    magMap.set(mapKey, {
      commessa: codeUp,
      commessa_key: stArch?.commessa_key || mapKey,
      cliente: String(cm.client_name || '-').trim(),
      agente: String(cm.agent_name || '-').trim(),
      sede: normCodeUp(cm.sede_code || 'romagna'),
      of_count: ofs.length,
      of_docs: ofs.slice(0, 6).map(mapDocLink),
      em_count: ems.length,
      em_docs: ems.slice(0, 6).map(mapDocLink),
      ddt_count: ddts.length,
      ddt_docs: ddtList.slice(0, 6),
      ultimo_ddt: ultimoDdt,
      condizione: 'Tutti gli OF + EM usciti con DDT',
      can_restore: Boolean(stArch && normKey(stArch.storico_scope) === 'magazzino')
    });
  }

  for (const st of storicoList) {
    if (normKey(st?.storico_scope) !== 'magazzino') continue;
    const codeUp = normCodeUp(st.quote_code || st.commessa_key);
    const mapKey = normKey(codeUp);
    if (!mapKey || magMap.has(mapKey)) continue;
    const cm = commessaByCode.get(mapKey) || commessaById.get(normKey(st.commessa_key));
    if (cm && !isCommessaVisibleToUser(cm, user)) continue;
    if (!cm && user?.role !== 'ADMIN') continue;

    magMap.set(mapKey, {
      commessa: codeUp,
      commessa_key: st.commessa_key || mapKey,
      cliente: String(st.cliente || cm?.client_name || '-').trim(),
      agente: String(cm?.agent_name || '-').trim(),
      sede: normCodeUp(st.zona || cm?.sede_code || 'romagna'),
      of_count: 0,
      of_docs: [],
      em_count: 0,
      em_docs: [],
      ddt_count: 0,
      ddt_docs: [],
      ultimo_ddt: toIsoDate(st.archived_at),
      condizione: 'Archiviata Manuale Magazzino',
      can_restore: true
    });
  }

  const magazzino = [...magMap.values()].sort((a, b) =>
    String(b.ultimo_ddt || '').localeCompare(String(a.ultimo_ddt || ''))
  );

  await yieldLoop();

  // =========================================================
  // 3. STORICO CANTIERE (Cantiere finito)
  // =========================================================
  const cantMap = new Map();
  const deletedCantIds = new Set((cantStore.deleted_cantieri_ids || []).map(String));
  const gcItems = gcStore.items || {};

  for (const c of (cantStore.cantieri || [])) {
    if (!c || deletedCantIds.has(String(c.id))) continue;
    if (!isCantiereVisibleToUser(c, user)) continue;

    const codeRaw = String(c.quote_code || c.codice || c.ordine_cliente || '').trim();
    const codeUp = normCodeUp(codeRaw);
    const statoRaw = String(c.stato_sal || c.stato || c.status || '').trim();
    const gcEntry = codeUp ? gcItems[codeUp] : null;
    const gcAvanz = normKey(gcEntry?.avanzamento_override);
    const isFinito = CANTIERE_FINITO_RX.test(statoRaw) ||
      gcAvanz === 'lavori_finiti' ||
      gcAvanz === 'fine_esecuzione_pavimento';
    if (!isFinito) continue;

    const cm = codeUp ? commessaByCode.get(normKey(codeUp)) : null;
    const mapKey = codeUp ? normKey(codeUp) : `cant:${normKey(c.id)}`;
    const dataFine = toIsoDate(c.data_posa_fine || c.data_posa_inizio || c.data_creazione || cm?.quote_date);
    const stArch = codeUp ? storicoByKey.get(normKey(codeUp)) : storicoByKey.get(normKey(c.id));

    cantMap.set(mapKey, {
      commessa: codeUp || String(c.id || '-'),
      commessa_key: stArch?.commessa_key || (codeUp ? normKey(codeUp) : normKey(c.id)),
      cantiere_id: String(c.id || ''),
      cliente: String(c.cliente_nome || c.cliente || c.titolo || cm?.client_name || '-').trim(),
      indirizzo: [c.indirizzo, c.citta].filter(Boolean).join(', ') || String(cm?.site_address || '-'),
      posatore: String(c.posatore_assegnato || c.posatore || '-').trim(),
      agente: String(c.commerciale_responsabile || c.agente || cm?.agent_name || '-').trim(),
      sede: normCodeUp(cm?.sede_code || c.sede || 'romagna'),
      data_fine: dataFine,
      stato_cantiere: gcAvanz === 'fine_esecuzione_pavimento' || gcAvanz === 'lavori_finiti'
        ? 'Lavori Finiti'
        : (statoRaw.toUpperCase() || 'FINITO'),
      condizione: 'Cantiere Finito',
      can_restore: Boolean(stArch && (normKey(stArch.storico_scope) === 'cantiere' || normKey(stArch.closure_source) === 'lavoro_finito'))
    });
  }

  for (const [k, item] of Object.entries(gcItems)) {
    const av = normKey(item?.avanzamento_override);
    if (av !== 'lavori_finiti' && av !== 'fine_esecuzione_pavimento') continue;
    const codeUp = normCodeUp(k);
    const mapKey = normKey(codeUp);
    if (!mapKey || cantMap.has(mapKey)) continue;
    const cm = commessaByCode.get(mapKey) || commessaById.get(mapKey);
    if (cm && !isCommessaVisibleToUser(cm, user)) continue;
    if (!cm && user?.role !== 'ADMIN') continue;

    cantMap.set(mapKey, {
      commessa: codeUp,
      commessa_key: mapKey,
      cantiere_id: '',
      cliente: String(cm?.client_name || '-').trim(),
      indirizzo: [cm?.site_address, cm?.city].filter(Boolean).join(', ') || '-',
      posatore: '-',
      agente: String(cm?.agent_name || '-').trim(),
      sede: normCodeUp(cm?.sede_code || 'romagna'),
      data_fine: toIsoDate(item?.updatedAt || cm?.quote_date),
      stato_cantiere: 'Lavori Finiti',
      condizione: 'Fine Esecuzione / Lavori Finiti',
      can_restore: false
    });
  }

  for (const st of storicoList) {
    const sc = normKey(st?.storico_scope);
    const src = normKey(st?.closure_source);
    if (sc !== 'cantiere' && src !== 'lavoro_finito') continue;
    const codeUp = normCodeUp(st.quote_code || st.commessa_key);
    const mapKey = normKey(codeUp);
    if (!mapKey || cantMap.has(mapKey)) continue;
    const cm = commessaByCode.get(mapKey) || commessaById.get(normKey(st.commessa_key));
    if (cm && !isCommessaVisibleToUser(cm, user)) continue;
    if (!cm && user?.role !== 'ADMIN') continue;

    cantMap.set(mapKey, {
      commessa: codeUp,
      commessa_key: st.commessa_key || mapKey,
      cantiere_id: '',
      cliente: String(st.cliente || cm?.client_name || '-').trim(),
      indirizzo: [cm?.site_address, cm?.city].filter(Boolean).join(', ') || '-',
      posatore: '-',
      agente: String(cm?.agent_name || '-').trim(),
      sede: normCodeUp(st.zona || cm?.sede_code || 'romagna'),
      data_fine: toIsoDate(st.archived_at),
      stato_cantiere: 'FINITO',
      condizione: 'Archiviato Cantiere Finito',
      can_restore: true
    });
  }

  const cantiere = [...cantMap.values()].sort((a, b) =>
    String(b.data_fine || '').localeCompare(String(a.data_fine || ''))
  );

  const keySets = {
    amministrazione: new Set(amministrazione.flatMap(x => [normKey(x.commessa), normKey(x.commessa_key)].filter(Boolean))),
    magazzino: new Set(magazzino.flatMap(x => [normKey(x.commessa), normKey(x.commessa_key)].filter(Boolean))),
    cantiere: new Set(cantiere.flatMap(x => [normKey(x.commessa), normKey(x.commessa_key), normKey(x.cantiere_id)].filter(Boolean)))
  };

  return { amministrazione, magazzino, cantiere, keySets };
}

export async function getStoricoTreElenchiAsync({ query = '', section = 'all' } = {}, user = {}, config = {}) {
  const versionKey = buildVersionKey(user, config);
  let base = _treElenchiCache.get(versionKey);
  if (!base) {
    let inflight = _treElenchiInFlight.get(versionKey);
    if (!inflight) {
      inflight = computeBaseTreElenchi(user, config);
      _treElenchiInFlight.set(versionKey, inflight);
    }
    try {
      base = await inflight;
      if (_treElenchiCache.size >= 2) {
        const oldest = _treElenchiCache.keys().next().value;
        if (oldest) _treElenchiCache.delete(oldest);
      }
      _treElenchiCache.set(versionKey, base);
    } finally {
      if (_treElenchiInFlight.get(versionKey) === inflight) {
        _treElenchiInFlight.delete(versionKey);
      }
    }
  }

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const matchRow = (fields) => {
    if (terms.length === 0) return true;
    const hay = fields.filter(Boolean).join(' ').toLowerCase();
    return terms.every(t => hay.includes(t));
  };

  const ammFiltered = base.amministrazione.filter(r =>
    matchRow([r.commessa, r.cliente, r.agente, r.sede, r.saldo_code, r.ftv_number, r.condizione])
  );
  const magFiltered = base.magazzino.filter(r =>
    matchRow([
      r.commessa,
      r.cliente,
      r.agente,
      r.sede,
      ...r.of_docs.map(d => `${d.number} ${d.supplier}`),
      ...r.em_docs.map(d => `${d.number} ${d.supplier}`),
      ...r.ddt_docs.map(d => d.number)
    ])
  );
  const cantFiltered = base.cantiere.filter(r =>
    matchRow([r.commessa, r.cliente, r.indirizzo, r.posatore, r.agente, r.sede, r.stato_cantiere])
  );

  const sec = normKey(section) || 'all';
  return {
    ok: true,
    section: sec,
    counts: {
      amministrazione_total: base.amministrazione.length,
      magazzino_total: base.magazzino.length,
      cantiere_total: base.cantiere.length,
      amministrazione: ammFiltered.length,
      magazzino: magFiltered.length,
      cantiere: cantFiltered.length
    },
    amministrazione: (sec === 'all' || sec === 'amministrazione') ? ammFiltered : [],
    magazzino: (sec === 'all' || sec === 'magazzino') ? magFiltered : [],
    cantiere: (sec === 'all' || sec === 'cantiere') ? cantFiltered : [],
    keySets: base.keySets
  };
}
