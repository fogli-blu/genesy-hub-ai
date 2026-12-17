import fs from 'node:fs';
import { readJsonCached, readGiobbyLiveSliceCached, invalidateJsonCache } from '../safe-json.js';
import path from 'node:path';
import { isCommessaVisibleToUser } from '../auth.js';
import { APP_ROOT } from '../env.js';
import { matchClientNameOrderIndependent, matchCantiereAddress, extractClientNameTokens } from '../genesy-hub-engine.js';
import { getStoricoAiKeys, isInStoricoAi, summarizeBillingStatus, extractFtvBillingCodes, SALDO_CODES } from '../storico-ai.js';
import { readPillarStore } from '../genesy-hub-store.js';
import { buildGiobbyDocUrl, parseRefClientAndCode } from './giobby-live.js';

const _pathMetaCache = new Map();
let _unlinkedCommesseCache = { storeRef: null, liveMtime: -1, unlinkedOc: [], unlinkedFta: [] };
let _storicoAmmKeysCache = { storeRef: null, pillarMtime: -1, keys: null };

export function invalidateCruscottoCache() {
  invalidateJsonCache();
  _pathMetaCache.clear();
  _unlinkedCommesseCache = { storeRef: null, liveMtime: -1, unlinkedOc: [], unlinkedFta: [] };
  _storicoAmmKeysCache = { storeRef: null, pillarMtime: -1, keys: null };
}

export function getStoricoAmministrazioneKeys(config, preloadedStore = null) {
  const store = preloadedStore || loadCruscottoStore(config);
  let pillarMtime = 0;
  try {
    const pPath = path.join(APP_ROOT, 'data', 'genesy_hub_store.json');
    if (fs.existsSync(pPath)) pillarMtime = fs.statSync(pPath).mtimeMs;
  } catch {}
  if (_storicoAmmKeysCache.keys && _storicoAmmKeysCache.storeRef === store && _storicoAmmKeysCache.pillarMtime === pillarMtime) {
    return _storicoAmmKeysCache.keys;
  }

  const keys = getStoricoAiKeys(config, { scope: 'amministrazione' });
  if (store) {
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
    const commessaByDocId = new Map();
    const commessaByCode = new Map();
    const commesseByNameKey = new Map();
    for (const cm of (store.commesse || [])) {
      if (!cm) continue;
      const qc = String(cm.quote_code || '').toLowerCase().trim();
      if (qc && !commessaByCode.has(qc)) commessaByCode.set(qc, cm);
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
    for (const doc of (store.giobbyDocs || [])) {
      if (String(doc?.doc_type || '').toUpperCase() !== 'FTV') continue;
      if (String(doc?.doc_status || '').toUpperCase().trim() !== 'PAID_STATUS') continue;
      const hasSaldoCode = extractFtvBillingCodes(doc).some(c => SALDO_CODES.has(c));
      if (!hasSaldoCode) continue;

      let cm = commessaByDocId.get(String(doc.id || '')) ||
        (doc.giobby_id ? commessaByDocId.get(String(doc.giobby_id)) : null);
      const parsedRef = parseRefClientAndCode(doc.reference || doc.note || '');
      if (!cm && parsedRef.code) {
        cm = commessaByCode.get(String(parsedRef.code).toLowerCase().trim()) || null;
      }
      const docDt = String(doc.doc_date || '').slice(0, 10);
      if (!cm && doc.contact_name) {
        const cands = commesseByNameKey.get(buildPersonKey(doc.contact_name)) || [];
        if (cands.length === 1) {
          cm = cands[0];
        } else if (cands.length > 1) {
          const valid = cands
            .filter(x => !docDt || !x.quote_date || String(x.quote_date).slice(0, 10) <= docDt)
            .sort((a, b) => String(b.quote_date || '').localeCompare(String(a.quote_date || '')));
          cm = valid[0] || cands[0];
        }
      }
      if (parsedRef.code) keys.add(String(parsedRef.code).toLowerCase().trim());
      if (cm) {
        if (cm.quote_code) keys.add(String(cm.quote_code).toLowerCase().trim());
        if (cm.id) keys.add(String(cm.id).toLowerCase().trim());
      }
    }
  }

  _storicoAmmKeysCache = { storeRef: store, pillarMtime, keys };
  return keys;
}

function getCachedUnlinkedCommesse(store) {
  let liveMtime = 0;
  try {
    const cachePath = path.join(APP_ROOT, 'data', 'giobby_live_cache.json');
    if (fs.existsSync(cachePath)) liveMtime = fs.statSync(cachePath).mtimeMs;
  } catch {}
  if (_unlinkedCommesseCache.storeRef === store && _unlinkedCommesseCache.liveMtime === liveMtime) {
    return _unlinkedCommesseCache;
  }
  const unlinkedOc = buildUnlinkedGiobbyOcCommesse(store);
  const unlinkedFta = buildUnlinkedGiobbyFtaCommesse(store, unlinkedOc);
  _unlinkedCommesseCache = { storeRef: store, liveMtime, unlinkedOc, unlinkedFta };
  return _unlinkedCommesseCache;
}

function readCandidateMeta(filePath) {
  try {
    const st = fs.statSync(filePath);
    const hit = _pathMetaCache.get(filePath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      return hit.meta;
    }
    const parsed = readJsonCached(filePath);
    const commCount = Array.isArray(parsed?.commesse) ? parsed.commesse.length : 0;
    const docsCount = Array.isArray(parsed?.giobbyDocs) ? parsed.giobbyDocs.length : 0;
    const syncA = Date.parse(parsed?.lastSyncAt || '') || 0;
    const syncB = Date.parse(parsed?.lastGiobbySyncAt || '') || 0;
    const syncTs = Math.max(syncA, syncB) || st.mtimeMs;
    const meta = {
      valid: commCount > 0 || docsCount > 0,
      syncTs,
      mtimeMs: st.mtimeMs
    };
    _pathMetaCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, meta });
    return meta;
  } catch {
    return { valid: false, syncTs: 0, mtimeMs: 0 };
  }
}

export function resolveCruscottoPath(config) {
  const hubStorePath = path.join(APP_ROOT, 'data', 'cruscotto_store.json');
  const localPath = path.join(config.ANTIGRAVITY_ROOT || '', 'Nuovo Cruscotto', 'data', 'local_cruscotto.json');
  const livePath = path.join(APP_ROOT, 'data', 'live_cruscotto_cache.json');
  const snapPath = path.join(APP_ROOT, 'data', 'cloud_snapshot.json');

  // Ordine canonico deterministico a parità di freschezza (tolleranza 5s tra mirror locale/hub)
  const ordered = [hubStorePath, localPath, livePath, snapPath].filter(p => p && fs.existsSync(p));
  if (ordered.length === 0) return hubStorePath;

  const validList = ordered
    .map((p, idx) => ({ path: p, priority: idx, ...readCandidateMeta(p) }))
    .filter(x => x.valid);

  if (validList.length === 0) return ordered[0];

  let best = validList[0];
  for (let i = 1; i < validList.length; i++) {
    const cur = validList[i];
    if (cur.syncTs > best.syncTs + 5000) {
      best = cur;
    } else if (Math.abs(cur.syncTs - best.syncTs) <= 5000 && cur.priority < best.priority) {
      best = cur;
    }
  }
  // Libera dalla cache JSON i file candidati non selezionati (es. cloud_snapshot.json 10MB) per contenere l'heap V8
  for (const cand of validList) {
    if (cand.path !== best.path) {
      invalidateJsonCache(cand.path);
    }
  }
  return best.path;
}

export function loadCruscottoStore(config) {
  const filePath = resolveCruscottoPath(config);
  if (!fs.existsSync(filePath)) return null;
  return readJsonCached(filePath);
}

export function getCruscottoStatus(config) {
  const filePath = resolveCruscottoPath(config);
  if (!fs.existsSync(filePath)) {
    return { connected: false, reason: 'local_cruscotto.json non trovato' };
  }
  const data = loadCruscottoStore(config);
  return {
    connected: true,
    commesseCount: (data?.commesse || []).length,
    giobbyDocsCount: (data?.giobbyDocs || []).length,
    lastSyncAt: data?.lastSyncAt || null,
    lastGiobbySyncAt: data?.lastGiobbySyncAt || null
  };
}

function getCommessaFtvDocs(commessa, allFtvDocs) {
  const linkedIds = new Set(
    (commessa.docs || [])
      .filter(d => d.link_status !== 'rejected')
      .flatMap(d => [d.doc_id, d.id, d.giobby_id].filter(Boolean).map(String))
  );
  const code = String(commessa.quote_code || '').toLowerCase().trim();
  const codeRx = code
    ? new RegExp(`(^|[^a-z0-9])${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i')
    : null;

  return (allFtvDocs || []).filter(f => {
    if (linkedIds.has(String(f.id)) || (f.giobby_id && linkedIds.has(String(f.giobby_id)))) return true;
    return Boolean(codeRx && codeRx.test(String(f.reference || '')));
  });
}

function summarizeCommessa(c, { isAdmin = false, allFtvDocs = [], storicoKeys = null } = {}) {
  const mats = Array.isArray(c.materials) ? c.materials : [];
  const statusCounts = {};
  const daOrdinareList = [];
  const prontiList = [];
  for (const m of mats) {
    const st = m.receipt_status || 'sconosciuto';
    statusCounts[st] = (statusCounts[st] || 0) + 1;
    if (st === 'da_ordinare') {
      daOrdinareList.push({
        item_code: m.item_code || '',
        description: m.description || '',
        qty: m.qty_required ?? m.qty_oc ?? null,
        uom: m.uom || ''
      });
    } else if (st === 'pronto') {
      prontiList.push({
        item_code: m.item_code || '',
        description: m.description || '',
        qty: m.qty_received_doc ?? m.qty_of ?? m.qty_required ?? null,
        uom: m.uom || ''
      });
    }
  }
  const summary = {
    id: c.id,
    sede_code: c.sede_code,
    quote_code: c.quote_code ? String(c.quote_code).toUpperCase() : c.quote_code,
    genesy_quote_number: c.genesy_quote_number,
    genesy_reference: c.genesy_reference,
    client_name: c.client_name ? String(c.client_name).toUpperCase() : c.client_name,
    agent_name: c.agent_name,
    site_address: c.site_address,
    city: c.city,
    quote_date: c.quote_date,
    deadline_date: c.deadline_date,
    is_new: Boolean(c.is_new),
    operational_status: c.operational_status,
    association_status: c.association_status,
    queue_reason: c.queue_reason,
    materials_count: mats.length,
    materials_by_status: statusCounts,
    materials_da_ordinare: daOrdinareList,
    materials_pronti: prontiList,
    docs_count: (c.docs || []).length,
    workings_count: (c.workings || []).length,
    reminders_count: (c.reminders || []).length,
    has_notes: Boolean(c.operational_notes || c.genesy_notes)
  };
  if (isAdmin) {
    summary.stato_fatturazione = summarizeBillingStatus(getCommessaFtvDocs(c, allFtvDocs), {
      isArchived: isInStoricoAi(storicoKeys, c.quote_code, c.id)
    });
  }
  return summary;
}

/**
 * Commesse esistenti dello stesso cliente (codice diverso): un nuovo OC con nuovo codice e
 * stesso cliente e' spesso il completamento di una commessa precedente -> proposta di associazione.
 */
function findStessoClienteCommesse(commesse = [], clientName = '', excludeCode = '', docReference = '', storicoKeys = null) {
  const name = String(clientName || '').trim();
  if (!name) return [];
  // Nome troppo generico (es. "TRADING SRL"): servono almeno 2 parole distintive
  if (extractClientNameTokens(name).length < 2) return [];
  const ex = String(excludeCode || '').toUpperCase().trim();
  // Se il riferimento dell'OC contiene gia' il codice di una commessa nota, non e' un "codice nuovo":
  // e' gestito dall'abbinamento per codice e non va proposto come completamento.
  const refTokens = String(docReference || '').toUpperCase().split(/[^A-Z0-9]+/).filter(t => t.length >= 4);
  const known = new Set(commesse.map(c => String(c?.quote_code || '').toUpperCase().trim()).filter(Boolean));
  if (refTokens.some(t => known.has(t))) return [];
  return commesse
    .filter(c => String(c?.operational_status || '').toLowerCase() !== 'history')
    .filter(c => !(storicoKeys && storicoKeys.size > 0 && isInStoricoAi(storicoKeys, c.quote_code, c.id)))
    .filter(c => c && c.quote_code && String(c.quote_code).toUpperCase().trim() !== ex)
    .filter(c => matchClientNameOrderIndependent(c.client_name, { contact_name: name }))
    .sort((a, b) => String(b.quote_date || b.deadline_date || '').localeCompare(String(a.quote_date || a.deadline_date || '')))
    .slice(0, 5)
    .map(c => ({
      quote_code: c.quote_code,
      client_name: c.client_name,
      operational_status: c.operational_status || '',
      quote_date: c.quote_date || c.deadline_date || '',
      motivo: 'stesso cliente, codice commessa diverso (possibile completamento)'
    }));
}

function buildUnlinkedGiobbyOcCommesse(store) {
  const commesse = store?.commesse || [];
  const docs = store?.giobbyDocs || [];
  const linkedDocIds = new Set();
  const linkedGiobbyIds = new Set();
  const knownQuoteCodes = [];
  const paidSaldoClients = new Set();

  for (const d of docs) {
    if (String(d.doc_type || '').toUpperCase() !== 'FTV') continue;
    if (String(d.doc_status || '').toUpperCase() !== 'PAID_STATUS') continue;
    const txt = [d.intsal_desc, d.reference, ...(Array.isArray(d.rows) ? d.rows.map(r => r.description) : [])]
      .filter(Boolean).join(' ').toLowerCase();
    if (/\bsaldo\b|saldo finale|a saldo|intsal|estsal|ultima rata|chiusura lavori/i.test(txt)) {
      const cname = String(d.contact_name || '').toLowerCase().trim();
      if (cname) paidSaldoClients.add(cname);
    }
  }

  for (const c of commesse) {
    if (c.genesy_giobby_doc_id) linkedGiobbyIds.add(String(c.genesy_giobby_doc_id));
    const qc = String(c.quote_code || '').toUpperCase().trim();
    if (qc.length >= 4) knownQuoteCodes.push(qc);
    for (const d of (c.docs || [])) {
      if (d.link_status === 'rejected') continue;
      if (d.doc_id) linkedDocIds.add(String(d.doc_id));
      if (d.id) linkedDocIds.add(String(d.id));
      if (d.giobby_id) linkedGiobbyIds.add(String(d.giobby_id));
    }
  }

  const out = [];
  for (const d of docs) {
    if (String(d.doc_type || '').toUpperCase() !== 'OC') continue;
    const docDate = String(d.doc_date || '').slice(0, 10);
    if (!docDate || docDate <= '2026-01-01') continue;
    if (linkedDocIds.has(String(d.id)) || (d.giobby_id && linkedGiobbyIds.has(String(d.giobby_id)))) continue;

    const refUpper = String(d.reference || '').toUpperCase();
    if (refUpper && knownQuoteCodes.some(qc => refUpper.includes(qc))) continue;

    // Esclude refusi di ordini vecchi con fattura di saldo già pagata per lo stesso cliente
    const ocClientLow = String(d.contact_name || d.dest_company || '').toLowerCase().trim();
    if (ocClientLow && paidSaldoClients.has(ocClientLow)) continue;

    const ocNum = String(d.doc_number || d.giobby_id || '').trim();
    const propCompl = findStessoClienteCommesse(commesse, d.contact_name || d.dest_company, '', d.reference);
    out.push({
      id: `GIOBBY-OC-${d.giobby_id || d.id}`,
      sede_code: d.sede_code || 'romagna',
      quote_code: `OC-${ocNum}`,
      genesy_quote_id: null,
      genesy_quote_number: null,
      genesy_reference: d.reference || '',
      genesy_giobby_doc_id: d.giobby_id ? String(d.giobby_id) : '',
      agent_name: 'Giobby OC',
      client_name: d.contact_name || d.dest_company || `OC ${ocNum}`,
      client_aliases: [],
      client_address: d.dest_address || '',
      site_address: d.dest_address || '',
      city: d.dest_city || '',
      quote_date: docDate,
      deadline_date: d.expected_date || docDate,
      operational_status: 'giobby_oc',
      association_status: 'unlinked_oc',
      queue_reason: propCompl.length
        ? `OC Giobby non collegato a Genesy — possibile completamento di ${propCompl.map(p => p.quote_code).join(', ')} (stesso cliente, codice diverso): verificare e associare`
        : 'OC Giobby non collegato a Genesy',
      completamento_proposto: propCompl,
      genesy_notes: `OC ${ocNum} del ${docDate} (Giobby)`,
      operational_notes: '',
      docs: [{
        id: d.id,
        doc_id: d.id,
        giobby_id: d.giobby_id,
        doc_type: 'OC',
        doc_number: d.doc_number,
        doc_date: docDate,
        reference: d.reference,
        contact_name: d.contact_name,
        doc_status: d.doc_status,
        link_source: 'giobby_oc_unlinked',
        link_status: 'active'
      }],
      materials: (Array.isArray(d.rows) ? d.rows : [])
        .filter(r => r && (r.description || r.code))
        .map((r, idx) => ({
          id: `GIOBBY-OC-${d.giobby_id || d.id}-M-${idx + 1}`,
          item_code: r.code || '',
          description: r.description || '',
          qty_oc: r.qty ?? null,
          qty_of: null,
          qty_em: null,
          uom: r.um || '',
          receipt_status: 'giobby_oc'
        })),
      workings: [],
      reminders: []
    });
  }
  return out;
}

function hasFtvSaldoForRef(giobbyDocs = [], quoteCode = '', clientName = '') {
  const codeLow = String(quoteCode || '').toLowerCase().trim();
  const clientLow = String(clientName || '').toLowerCase().trim();
  for (const d of giobbyDocs) {
    if (d.doc_type !== 'FTV') continue;
    const hay = `${d.reference || ''} ${d.contact_name || ''}`.toLowerCase();
    const matched = (codeLow && codeLow.length >= 3 && hay.includes(codeLow)) ||
      (clientLow && clientLow.length >= 4 && matchClientNameOrderIndependent(clientLow, d.reference || d.contact_name || ''));
    if (!matched) continue;
    const codes = extractFtvBillingCodes(d);
    if (codes.some(c => SALDO_CODES.has(c))) return true;
  }
  return false;
}

export function buildUnlinkedGiobbyFtaCommesse(store, existingCommesse = []) {
  const existingCodes = new Set();
  const existingIds = new Set();
  const existingClients = [];
  for (const c of [...(store?.commesse || []), ...existingCommesse]) {
    const qc = String(c.quote_code || '').toLowerCase().trim();
    const id = String(c.id || '').toLowerCase().trim();
    if (qc) existingCodes.add(qc);
    if (id) existingIds.add(id);
    if (c.client_name) existingClients.push(c.client_name);
  }

  const out = [];
  const seenKeys = new Set();
  const giobbyDocs = store?.giobbyDocs || [];

  const registerVirtualFta = ({ key, quoteCode, clientName, docNumber, docDate, supplier, total, giobbyId, source }) => {
    const kLow = String(key || '').toLowerCase().trim();
    const qcLow = String(quoteCode || '').toLowerCase().trim();
    if (!kLow || seenKeys.has(kLow)) return;
    if (qcLow && existingCodes.has(qcLow)) return;
    if (existingIds.has(kLow)) return;
    if (clientName && existingClients.some(ec => matchClientNameOrderIndependent(clientName, ec))) return;
    if (hasFtvSaldoForRef(giobbyDocs, quoteCode, clientName)) return;

    seenKeys.add(kLow);
    const id = giobbyId ? `GIOBBY-FTA-${giobbyId}` : `GIOBBY-FTA-${kLow.replace(/[^a-z0-9_-]/g, '')}`;
    out.push({
      id,
      sede_code: 'romagna',
      quote_code: quoteCode || `FTA-${docNumber}`,
      genesy_quote_id: null,
      genesy_quote_number: null,
      genesy_reference: clientName || quoteCode || '',
      genesy_giobby_doc_id: giobbyId ? String(giobbyId) : '',
      agent_name: 'Giobby FTA',
      client_name: clientName || quoteCode || `FTA ${docNumber}`,
      client_aliases: [],
      client_address: '',
      site_address: '',
      city: '',
      quote_date: docDate || '',
      deadline_date: docDate || '',
      operational_status: 'giobby_fta',
      association_status: 'unlinked_fta',
      queue_reason: 'Fattura acquisto Giobby senza fattura di saldo al cliente',
      genesy_notes: `FTA ${docNumber} del ${docDate || '-'} (${supplier || 'Fornitore'}, €${Number(total || 0).toFixed(2)}) [${source}]`,
      operational_notes: '',
      docs: [{
        id: id,
        doc_id: id,
        giobby_id: giobbyId || null,
        doc_type: 'FTA',
        doc_number: docNumber,
        doc_date: docDate || '',
        reference: clientName || quoteCode || '',
        contact_name: supplier || '',
        total_amount: Number(total) || 0,
        doc_status: 'FTA',
        link_source: source,
        link_status: 'active',
        giobby_url: giobbyId ? buildGiobbyDocUrl('FTA', giobbyId) : ''
      }],
      materials: [],
      workings: [],
      reminders: []
    });
  };

  // 1. Da warehouseValuations (fatture fornitore riconciliate)
  for (const v of Object.values(store?.warehouseValuations || {})) {
    if (!v || !v.invoice_number) continue;
    const qc = String(v.quote_code || '').trim();
    const cid = String(v.commessa_id || '').trim();
    const key = qc || cid || `wv-${v.invoice_number}`;
    registerVirtualFta({
      key,
      quoteCode: qc,
      clientName: v.description ? `${qc || ''} - ${v.supplier_name || ''}`.trim() : qc,
      docNumber: v.invoice_number,
      docDate: String(v.invoice_date || '').slice(0, 10),
      supplier: v.supplier_name || '',
      total: v.total_price || 0,
      giobbyId: '',
      source: 'giobby_fta_valuation'
    });
  }

  // 2. Da giobby_live_cache.json (FTA con reference / note)
  try {
    const cachePath = path.join(APP_ROOT, 'data', 'giobby_live_cache.json');
    if (fs.existsSync(cachePath)) {
      const cache = readGiobbyLiveSliceCached(cachePath);
      for (const [k, v] of Object.entries(cache?.lists || {})) {
        if (!k.endsWith(':FTA') || !Array.isArray(v?.items)) continue;
        for (const f of v.items) {
          const refRaw = String(f.reference || f.note || f.internalNote || '').trim();
          if (!refRaw) continue;
          const codeMatch = refRaw.match(/\b((?=[A-Z0-9]*\d)[A-Z0-9]{4}|OC-\d+|OF-\d+)\b/i);
          const quoteCode = codeMatch ? codeMatch[1].toUpperCase() : '';
          const clientName = refRaw.replace(quoteCode, '').replace(/^[\s|/-]+|[\s|/-]+$/g, '').trim() || refRaw;
          const dt = typeof f.docDate === 'number'
            ? new Date(f.docDate).toISOString().slice(0, 10)
            : String(f.docDate || f.date || '').slice(0, 10);
          registerVirtualFta({
            key: quoteCode || `fta-${f.id}`,
            quoteCode,
            clientName,
            docNumber: f.docNumber || f.number || String(f.id || ''),
            docDate: dt,
            supplier: f.contactName || f.supplierName || f.companyName || '',
            total: f.totalAmount ?? f.taxableAmount ?? f.total ?? 0,
            giobbyId: f.id,
            source: 'giobby_fta_live'
          });
        }
      }
    }
  } catch {}

  return out;
}

export function searchCommesse({ query = '', status = '', sede = '', limit = 15, includeStoricoAi = false } = {}, user, config) {
  const store = loadCruscottoStore(config);
  if (!store) return { ok: false, error: 'Archivio Nuovo Cruscotto non disponibile.' };

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const max = Math.min(Math.max(Number(limit) || 15, 1), 50);

  const { unlinkedOc, unlinkedFta } = getCachedUnlinkedCommesse(store);
  const pillar = readPillarStore(config);
  const rimanenzeCommesse = Array.isArray(pillar.rimanenze_commesse_ai) ? pillar.rimanenze_commesse_ai : [];
  const allCommesse = [...(store.commesse || []), ...unlinkedOc, ...unlinkedFta, ...rimanenzeCommesse];
  let results = allCommesse.filter(c => isCommessaVisibleToUser(c, user));
  if (!includeStoricoAi) {
    const storicoKeys = getStoricoAmministrazioneKeys(config, store);
    if (storicoKeys.size > 0) {
      results = results.filter(c => !isInStoricoAi(storicoKeys, c.quote_code, c.id));
    }
    const archivio = Array.isArray(pillar.rimanenze_resi_archivio) ? pillar.rimanenze_resi_archivio : [];
    if (archivio.length > 0) {
      const archKeys = new Set();
      for (const ar of archivio) {
        if (ar?.source_type === 'inventario') continue;
        const origId = String(ar?.commessa_origine_id || '').toLowerCase().trim();
        const origCode = String(ar?.commessa_origine || '').toLowerCase().trim();
        if (origId) archKeys.add(origId);
        if (origCode) archKeys.add(origCode);
      }
      if (archKeys.size > 0) {
        results = results.filter(c => {
          const cid = String(c.id || '').toLowerCase().trim();
          const cqc = String(c.quote_code || '').toLowerCase().trim();
          return !(cid && archKeys.has(cid)) && !(cqc && archKeys.has(cqc));
        });
      }
    }
  }

  if (status) {
    const st = String(status).toLowerCase().trim();
    results = results.filter(c =>
      String(c.operational_status || '').toLowerCase() === st ||
      (c.materials || []).some(m => String(m.receipt_status || '').toLowerCase() === st)
    );
  }

  if (sede) {
    const sd = String(sede).toLowerCase().trim();
    results = results.filter(c => String(c.sede_code || '').toLowerCase() === sd);
  }

  if (terms.length > 0) {
    results = results.filter(c => {
      const baseHay = [
        c.id,
        c.quote_code,
        c.genesy_quote_number,
        c.genesy_reference,
        c.client_name,
        ...(c.client_aliases || []),
        c.agent_name,
        c.site_address,
        c.client_address,
        c.city,
        c.operational_notes,
        c.genesy_notes
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (terms.every(t => baseHay.includes(t))) return true;

      const matText = (c.materials || []).map(m => `${m.item_code || ''} ${m.description || ''}`).join(' ');
      const docText = (c.docs || []).map(d => {
        const rowsTxt = (d.rows || []).map(r => `${r.item_code || ''} ${r.description || ''}`).join(' ');
        return `${d.doc_number || ''} ${d.reference || ''} ${d.doc_type || ''} ${rowsTxt}`;
      }).join(' ');
      const fullHay = `${baseHay} ${matText} ${docText}`.toLowerCase();

      return terms.every(t => fullHay.includes(t));
    });
  }

  if (terms.length > 0) {
    const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const scoreCommessa = (c) => {
      const code = String(c.quote_code || '').toLowerCase().trim();
      const qNum = String(c.genesy_quote_number || '').toLowerCase().trim();
      const cid = String(c.id || '').toLowerCase().trim();
      const fullQ = terms.join(' ');
      if (code === fullQ || qNum === fullQ || cid === fullQ) return 1000;
      const nameStr = [c.client_name, ...(c.client_aliases || []), c.genesy_reference].filter(Boolean).join(' ').toLowerCase();
      let score = 0;
      for (const t of terms) {
        const wordRx = new RegExp(`(^|[^a-z0-9])${escapeRx(t)}([^a-z0-9]|$)`, 'i');
        if (code === t || qNum === t) score += 400;
        else if (wordRx.test(nameStr)) score += 200;
        else if (nameStr.includes(t)) score += 80;
        else score += 1;
      }
      return score;
    };
    const scored = results.map(c => ({ c, s: scoreCommessa(c) }));
    const maxScore = scored.reduce((m, x) => Math.max(m, x.s), 0);
    const filteredScored = maxScore >= 80 ? scored.filter(x => x.s >= 80) : scored;
    filteredScored.sort((a, b) => (b.s - a.s) || String(b.c.quote_date || '').localeCompare(String(a.c.quote_date || '')));
    results = filteredScored.map(x => x.c);
  } else {
    results.sort((a, b) => String(b.quote_date || '').localeCompare(String(a.quote_date || '')));
  }
  const isAdmin = user?.role === 'ADMIN';
  const allFtvDocs = isAdmin ? (store.giobbyDocs || []).filter(d => d.doc_type === 'FTV') : [];
  const storicoKeys = isAdmin ? getStoricoAiKeys(config) : null;
  return {
    ok: true,
    total_matched: results.length,
    returned: Math.min(results.length, max),
    commesse: results.slice(0, max).map(c => summarizeCommessa(c, { isAdmin, allFtvDocs, storicoKeys }))
  };
}

export function getCommessaDetail(idOrCode, user, config) {
  const store = loadCruscottoStore(config);
  if (!store) return { ok: false, error: 'Archivio Nuovo Cruscotto non disponibile.' };

  const target = String(idOrCode || '').toLowerCase().trim();
  if (!target) return { ok: false, error: 'Codice o ID commessa mancante.' };

  const allCommesse = [...(store.commesse || []), ...getCachedUnlinkedCommesse(store).unlinkedOc];
  const visible = allCommesse.filter(c => isCommessaVisibleToUser(c, user));
  const found = visible.find(c =>
    String(c.id || '').toLowerCase() === target ||
    String(c.quote_code || '').toLowerCase() === target ||
    String(c.genesy_quote_number || '').toLowerCase() === target
  ) || visible.find(c =>
    String(c.quote_code || '').toLowerCase().includes(target) ||
    String(c.client_name || '').toLowerCase().includes(target)
  );

  if (!found) {
    return { ok: false, error: `Nessuna commessa visibile trovata per "${idOrCode}".` };
  }

  const isAdmin = user?.role === 'ADMIN';
  const allFtvDocs = isAdmin ? (store.giobbyDocs || []).filter(d => d.doc_type === 'FTV') : [];
  const storicoKeys = isAdmin ? getStoricoAiKeys(config) : null;

  return {
    ok: true,
    commessa: {
      ...summarizeCommessa(found, { isAdmin, allFtvDocs, storicoKeys }),
      client_address: found.client_address,
      zip: found.zip,
      purchase_type: found.purchase_type,
      genesy_notes: found.genesy_notes,
      operational_notes: found.operational_notes,
      reminders: found.reminders || [],
      workings: found.workings || [],
      docs: (found.docs || []).map(d => ({
        id: d.id,
        doc_type: d.doc_type,
        doc_number: d.doc_number,
        doc_date: d.doc_date,
        giobby_url: buildGiobbyDocUrl(d.doc_type, d.giobby_id || d.doc_id || d.id),
        reference: d.reference,
        contact_name: d.contact_name,
        doc_status: d.doc_status,
        expected_date: d.expected_date
      })),
      materials: (found.materials || []).map(m => ({
        item_code: m.item_code,
        description: m.description,
        uom: m.uom,
        qty_required: m.qty_required ?? m.qty_genesy ?? null,
        qty_ordered: m.qty_ordered ?? m.qty_of ?? m.qty_oc ?? null,
        qty_oc: m.qty_oc ?? null,
        qty_of: m.qty_of ?? null,
        qty_received_doc: m.qty_received_doc ?? m.qty_em ?? null,
        qty_shipped: m.qty_shipped ?? null,
        receipt_status: m.receipt_status,
        physical_verified: m.physical_verified,
        is_ready: m.is_ready
      }))
    }
  };
}

function getLinkedGiobbyDocIds(store) {
  const linked = new Set();
  for (const c of (store.commesse || [])) {
    for (const d of (c.docs || [])) {
      if (d.link_status === 'rejected') continue;
      const id = d.doc_id || d.id;
      if (id) linked.add(id);
      if (d.giobby_id) linked.add(String(d.giobby_id));
    }
  }
  return linked;
}

function getAllowedGiobbyDocIds(store, user) {
  if (user.role === 'ADMIN') return null;
  const allowedDocIds = new Set();
  for (const c of (store.commesse || [])) {
    if (isCommessaVisibleToUser(c, user)) {
      for (const d of (c.docs || [])) {
        if (d.link_status === 'rejected') continue;
        const id = d.doc_id || d.id;
        if (id) allowedDocIds.add(id);
        if (d.giobby_id) allowedDocIds.add(String(d.giobby_id));
      }
    }
  }
  return allowedDocIds;
}

export function searchGiobbyDocsLocal({ query = '', docType = '', docStatus = '', onlyUnassociated = false, limit = 20 } = {}, user, config) {
  const store = loadCruscottoStore(config);
  if (!store) return { ok: false, error: 'Archivio Giobby locale non disponibile.' };

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const max = Math.min(Math.max(Number(limit) || 20, 1), 5000);

  const allowedDocIds = getAllowedGiobbyDocIds(store, user);
  const linkedDocIds = onlyUnassociated ? getLinkedGiobbyDocIds(store) : null;

  let docs = store.giobbyDocs || [];
  if (allowedDocIds) {
    docs = docs.filter(d => allowedDocIds.has(d.id) || allowedDocIds.has(String(d.giobby_id)));
  }
  if (linkedDocIds) {
    docs = docs.filter(d => !linkedDocIds.has(d.id) && !linkedDocIds.has(String(d.giobby_id)));
  }

  if (docType) {
    const dt = String(docType).toUpperCase().trim();
    docs = docs.filter(d => String(d.doc_type || '').toUpperCase() === dt);
  }

  if (docStatus) {
    const ds = String(docStatus).toUpperCase().trim();
    docs = docs.filter(d => String(d.doc_status || '').toUpperCase() === ds);
  }

  if (terms.length > 0) {
    docs = docs.filter(d => {
      const rowText = (d.rows || []).map(r => `${r.item_code || ''} ${r.description || ''}`).join(' ');
      const haystack = [
        d.doc_number,
        d.doc_type,
        d.doc_status,
        d.reference,
        d.contact_name,
        d.dest_company,
        d.dest_address,
        d.dest_city,
        rowText
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return terms.every(t => haystack.includes(t));
    });
  }

  docs.sort((a, b) => String(b.doc_date || '').localeCompare(String(a.doc_date || '')));

  // Commessa dedotta: un documento non collegato con lo stesso riferimento (es. "PINI PAOLA W497")
  // di documenti gia' collegati a UNA sola commessa viene proposto per quella commessa.
  const normRef = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const isUsefulRef = (r) => r.length >= 6 && !/^(ftv|fta|ddt|oc|of|em)\b.*\bdel\b/.test(r);
  const refIndex = new Map();
  const docById = new Map();
  for (const d of (store.giobbyDocs || [])) {
    docById.set(d.id, d);
    if (d.giobby_id) docById.set(String(d.giobby_id), d);
  }
  for (const c of (store.commesse || [])) {
    for (const ld of (c.docs || [])) {
      if (ld.link_status === 'rejected') continue;
      const gd = docById.get(ld.doc_id || ld.id);
      const r = normRef(gd?.reference);
      if (!gd || !isUsefulRef(r)) continue;
      if (!refIndex.has(r)) refIndex.set(r, new Map());
      refIndex.get(r).set(c.quote_code, c);
    }
  }
  const allLinked = getLinkedGiobbyDocIds(store);
  const storicoKeysForProposals = getStoricoAiKeys(config);
  const inferCommessa = (d) => {
    if (allLinked.has(d.id) || allLinked.has(String(d.giobby_id))) return null;
    const hit = refIndex.get(normRef(d.reference));
    if (!hit || hit.size !== 1) return null;
    const c = [...hit.values()][0];
    return { quote_code: c.quote_code, client_name: c.client_name, motivo: `stesso riferimento "${d.reference}" di documenti gia' collegati a questa commessa` };
  };

  return {
    ok: true,
    total_matched: docs.length,
    documents: docs.slice(0, max).map(d => ({
      id: d.id,
      giobby_url: buildGiobbyDocUrl(d.doc_type, d.giobby_id || d.id),
      sede_code: d.sede_code,
      doc_type: d.doc_type,
      doc_number: d.doc_number,
      doc_date: d.doc_date,
      reference: d.reference,
      contact_name: d.contact_name,
      cliente: d.contact_name,
      commessa_dedotta: inferCommessa(d),
      possibile_completamento_di: String(d.doc_type || '').toUpperCase() === 'OC' && !allLinked.has(d.id) && !allLinked.has(String(d.giobby_id))
        ? findStessoClienteCommesse(store.commesse || [], d.contact_name || d.dest_company, '', d.reference, storicoKeysForProposals)
        : undefined,
      dest_city: d.dest_city,
      doc_status: d.doc_status,
      expected_date: d.expected_date,
      total_amount: d.total_amount || d.total || null,
      rows_count: (d.rows || []).length,
      rows_preview: (d.rows || []).slice(0, 8).map(r => ({
        item_code: r.item_code || r.code || '',
        description: r.description,
        qty: r.qty,
        uom: r.uom || r.um || '',
        price: r.price ?? r.unit_price ?? null,
        total: r.total ?? r.net_amount ?? null
      }))
    }))
  };
}

export function searchStock({ query = '', limit = 20 } = {}, config) {
  const store = loadCruscottoStore(config);
  if (!store) return { ok: false, error: 'Archivio giacenze non disponibile.' };

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const max = Math.min(Math.max(Number(limit) || 20, 1), 50);

  const items = [];
  const collect = (sourceObj, sourceName) => {
    if (!sourceObj) return;
    const arr = Array.isArray(sourceObj) ? sourceObj : Object.entries(sourceObj).map(([k, v]) => ({ code: k, ...(typeof v === 'object' ? v : { qty: v }) }));
    for (const item of arr) {
      items.push({ source: sourceName, ...item });
    }
  };
  collect(store.giacenza26Stock, 'Giacenza26');
  collect(store.italwoodStock, 'Italwood');

  let filtered = items;
  if (terms.length > 0) {
    filtered = items.filter(it => JSON.stringify(it).toLowerCase().includes(terms[0]) && terms.every(t => JSON.stringify(it).toLowerCase().includes(t)));
  }

  return {
    ok: true,
    total_matched: filtered.length,
    items: filtered.slice(0, max)
  };
}

export function getCruscottoKpis(user, config) {
  const store = loadCruscottoStore(config);
  if (!store) return { ok: false, error: 'Archivio Nuovo Cruscotto non disponibile.' };

  const storicoAmmKeys = getStoricoAmministrazioneKeys(config, store);
  const commesse = (store.commesse || []).filter(c =>
    isCommessaVisibleToUser(c, user) && !isInStoricoAi(storicoAmmKeys, c.quote_code, c.id)
  );
  const byStatus = {};
  const bySede = {};
  let lateMaterials = 0;
  let toOrderMaterials = 0;
  let openReminders = 0;

  for (const c of commesse) {
    const st = c.operational_status || 'active';
    byStatus[st] = (byStatus[st] || 0) + 1;
    const sd = c.sede_code || 'romagna';
    bySede[sd] = (bySede[sd] || 0) + 1;
    if (st === 'active') {
      for (const m of (c.materials || [])) {
        if (m.receipt_status === 'in_ritardo') lateMaterials++;
        if (m.receipt_status === 'da_ordinare') toOrderMaterials++;
      }
      openReminders += (c.reminders || []).filter(r => !r.done).length;
    }
  }

  return {
    ok: true,
    scope: user.role === 'ADMIN' ? 'Tutte le commesse' : `Solo agente ${user.user}`,
    total_commesse: commesse.length,
    by_operational_status: byStatus,
    by_sede: bySede,
    active_materials_in_ritardo: lateMaterials,
    active_materials_da_ordinare: toOrderMaterials,
    open_reminders: openReminders,
    last_sync_at: store.lastSyncAt || null,
    last_giobby_sync_at: store.lastGiobbySyncAt || null
  };
}

function classifyFtvPaymentStatus(docStatus) {
  const raw = String(docStatus || '').toUpperCase().trim();
  if (raw === 'PAID_STATUS') return 'pagata';
  if (raw === 'PARTIAL_PAID_STATUS') return 'parziale';
  return 'non_pagata';
}

function normalizePaymentFilter(paymentStatus) {
  const s = String(paymentStatus || '').toLowerCase().trim();
  if (!s) return '';
  if (s === 'pagata' || s === 'pagate' || s === 'paid' || s === 'paid_status') return 'pagata';
  if (s === 'parziale' || s === 'parziali' || s === 'partial' || s === 'partial_paid_status') return 'parziale';
  if (s === 'non_pagata' || s === 'non_pagate' || s === 'unpaid' || s === 'created' || s === 'da_pagare') return 'non_pagata';
  return '';
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Aggrega tutte le fatture di vendita (FTV) per cliente con stato di pagamento.
 */
export function analyzeFattureClienti(
  { query = '', paymentStatus = '', sede = '', fromDate = '', toDate = '', onlyUnpaid = false, limit = 50, includeStoricoAi = false } = {},
  user,
  config
) {
  const store = loadCruscottoStore(config);
  if (!store) return { ok: false, error: 'Archivio Giobby locale non disponibile.' };

  const allowedDocIds = getAllowedGiobbyDocIds(store, user);
  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const sedeNorm = String(sede || '').toLowerCase().trim();
  const payFilter = normalizePaymentFilter(paymentStatus);
  const max = Math.min(Math.max(Number(limit) || 50, 1), 200);

  let docs = (store.giobbyDocs || []).filter(d => String(d.doc_type || '').toUpperCase() === 'FTV');
  if (!includeStoricoAi) {
    const storicoKeys = getStoricoAiKeys(config);
    if (storicoKeys.size > 0) {
      docs = docs.filter(d => {
        const refCodes = String(d.reference || '').toLowerCase().match(/\b[a-z0-9]{3,12}\b/g) || [];
        return !refCodes.some(rc => storicoKeys.has(rc));
      });
    }
  }
  if (allowedDocIds) {
    docs = docs.filter(d => allowedDocIds.has(d.id) || allowedDocIds.has(String(d.giobby_id)));
  }
  if (sedeNorm) {
    docs = docs.filter(d => String(d.sede_code || '').toLowerCase() === sedeNorm);
  }
  if (fromDate) {
    docs = docs.filter(d => String(d.doc_date || '') >= fromDate);
  }
  if (toDate) {
    docs = docs.filter(d => String(d.doc_date || '') <= toDate);
  }
  if (terms.length > 0) {
    docs = docs.filter(d => {
      const hay = [d.contact_name, d.dest_company, d.doc_number, d.reference, d.dest_city]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return terms.every(t => hay.includes(t));
    });
  }
  if (payFilter) {
    docs = docs.filter(d => classifyFtvPaymentStatus(d.doc_status) === payFilter);
  }
  if (onlyUnpaid) {
    docs = docs.filter(d => classifyFtvPaymentStatus(d.doc_status) !== 'pagata');
  }

  const byClient = new Map();
  let totPagate = 0;
  let totParziali = 0;
  let totNonPagate = 0;
  let impTotale = 0;
  let impPagato = 0;
  let impParziale = 0;
  let impNonPagato = 0;

  for (const d of docs) {
    const clientLabel = String(d.contact_name || d.dest_company || 'Cliente sconosciuto').trim();
    const clientKey = clientLabel.toLowerCase();
    const amount = Number(d.total_amount ?? d.total ?? 0) || 0;
    const payState = classifyFtvPaymentStatus(d.doc_status);

    impTotale += amount;
    if (!byClient.has(clientKey)) {
      byClient.set(clientKey, {
        cliente: clientLabel,
        fatture_totali: 0,
        fatture_pagate: 0,
        fatture_parziali: 0,
        fatture_non_pagate: 0,
        importo_totale: 0,
        importo_pagato: 0,
        importo_parziale: 0,
        importo_non_pagato: 0,
        ultima_fattura_data: '',
        fatture_non_pagate_dettaglio: []
      });
    }

    const entry = byClient.get(clientKey);
    entry.fatture_totali += 1;
    entry.importo_totale += amount;
    const docDate = String(d.doc_date || '');
    if (docDate > entry.ultima_fattura_data) entry.ultima_fattura_data = docDate;

    if (payState === 'pagata') {
      totPagate += 1;
      impPagato += amount;
      entry.fatture_pagate += 1;
      entry.importo_pagato += amount;
    } else if (payState === 'parziale') {
      totParziali += 1;
      impParziale += amount;
      entry.fatture_parziali += 1;
      entry.importo_parziale += amount;
      entry.fatture_non_pagate_dettaglio.push({
        doc_number: d.doc_number,
        doc_date: d.doc_date,
        total_amount: round2(amount),
        doc_status: d.doc_status,
        reference: d.reference || ''
      });
    } else {
      totNonPagate += 1;
      impNonPagato += amount;
      entry.fatture_non_pagate += 1;
      entry.importo_non_pagato += amount;
      entry.fatture_non_pagate_dettaglio.push({
        doc_number: d.doc_number,
        doc_date: d.doc_date,
        total_amount: round2(amount),
        doc_status: d.doc_status,
        reference: d.reference || ''
      });
    }
  }

  const clienti = Array.from(byClient.values()).map(c => ({
    ...c,
    importo_totale: round2(c.importo_totale),
    importo_pagato: round2(c.importo_pagato),
    importo_parziale: round2(c.importo_parziale),
    importo_non_pagato: round2(c.importo_non_pagato),
    fatture_non_pagate_dettaglio: c.fatture_non_pagate_dettaglio
      .sort((a, b) => String(b.doc_date || '').localeCompare(String(a.doc_date || '')))
      .slice(0, 5)
  }));

  const prioritizeUnpaid = Boolean(onlyUnpaid || payFilter === 'non_pagata' || payFilter === 'parziale');
  clienti.sort((a, b) => {
    if (prioritizeUnpaid) {
      const diff = (b.importo_non_pagato + b.importo_parziale) - (a.importo_non_pagato + a.importo_parziale);
      if (diff !== 0) return diff;
    }
    return b.importo_totale - a.importo_totale;
  });

  return {
    ok: true,
    scope: user.role === 'ADMIN' ? 'Tutte le fatture FTV' : `Solo commesse agente ${user.user}`,
    summary: {
      totale_clienti: clienti.length,
      totale_fatture_ftv: docs.length,
      fatture_pagate: totPagate,
      fatture_parziali: totParziali,
      fatture_non_pagate: totNonPagate,
      importo_totale: round2(impTotale),
      importo_pagato: round2(impPagato),
      importo_parziale: round2(impParziale),
      importo_non_pagato: round2(impNonPagato),
      last_giobby_sync_at: store.lastGiobbySyncAt || null
    },
    clienti_mostrati: Math.min(clienti.length, max),
    clienti: clienti.slice(0, max)
  };
}

/**
 * Incrocia SOLO le commesse senza associazione Giobby con i SOLO documenti Giobby non ancora associati.
 */
export function matchUnassociatedGiobby(
  { query = '', operationalStatus = '', sede = '', docType = '', limit = 25 } = {},
  user,
  config
) {
  const store = loadCruscottoStore(config);
  if (!store) return { ok: false, error: 'Archivio Giobby locale non disponibile.' };

  const linkedDocIds = getLinkedGiobbyDocIds(store);
  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const opFilter = String(operationalStatus || '').toLowerCase().trim();
  const sedeNorm = String(sede || '').toLowerCase().trim();
  const dtNorm = String(docType || '').toUpperCase().trim();
  const max = Math.min(Math.max(Number(limit) || 25, 1), 60);

  // 1. Solo commesse visibili e senza associazione attiva (o missing/ambiguous)
  let commesse = (store.commesse || []).filter(c => isCommessaVisibleToUser(c, user)).filter(c => {
    const activeDocs = (c.docs || []).filter(d => d.link_status !== 'rejected');
    return activeDocs.length === 0 || c.association_status === 'missing_giobby' || c.association_status === 'ambiguous';
  });

  if (opFilter) {
    commesse = commesse.filter(c => String(c.operational_status || '').toLowerCase() === opFilter);
  }
  if (sedeNorm) {
    commesse = commesse.filter(c => String(c.sede_code || '').toLowerCase() === sedeNorm);
  }
  if (terms.length > 0) {
    commesse = commesse.filter(c => {
      const hay = [c.quote_code, c.genesy_quote_number, c.client_name, c.genesy_reference, c.city]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return terms.every(t => hay.includes(t));
    });
  }

  // 2. Solo documenti Giobby NON ancora associati a nessuna commessa
  let freeDocs = (store.giobbyDocs || []).filter(d => !linkedDocIds.has(d.id) && !linkedDocIds.has(String(d.giobby_id)));
  if (sedeNorm) {
    freeDocs = freeDocs.filter(d => String(d.sede_code || '').toLowerCase() === sedeNorm);
  }
  if (dtNorm) {
    freeDocs = freeDocs.filter(d => String(d.doc_type || '').toUpperCase() === dtNorm);
  }

  // Indicizza i documenti liberi con testo normalizzato per lookup veloce
  const preparedDocs = freeDocs.map(d => ({
    doc: d,
    ref: String(d.reference || '').toLowerCase(),
    contact: String(d.contact_name || '').toLowerCase(),
    dest: String(d.dest_company || '').toLowerCase(),
    num: String(d.doc_number || '').toLowerCase()
  }));

  const matches = [];
  let commesseConCandidati = 0;
  const docHitCount = new Map();

  for (const c of commesse) {
    const code = String(c.quote_code || '').toLowerCase().trim();
    const qNum = String(c.genesy_quote_number || '').toLowerCase().trim();
    const addressList = [];
    if (c.site_address || c.city) addressList.push({ address: c.site_address || '', city: c.city || '' });
    if (c.client_address || c.city) addressList.push({ address: c.client_address || '', city: c.city || '' });

    const candidates = [];
    for (const item of preparedDocs) {
      const d = item.doc;
      let reason = '';
      if (code && code.length >= 3 && (item.ref.includes(code) || item.num.includes(code))) {
        reason = 'codice_commessa';
      } else if (qNum && qNum.length >= 3 && item.ref.includes(qNum)) {
        reason = 'numero_preventivo';
      } else {
        const nameMatch = matchClientNameOrderIndependent(c.client_name, d);
        const addrMatch = matchCantiereAddress(addressList, d);
        if (nameMatch && addrMatch) {
          reason = 'nome_e_indirizzo_ddt';
        } else if (nameMatch) {
          reason = 'nome_cognome';
        } else if (addrMatch) {
          reason = 'indirizzo_ddt';
        }
      }

      if (reason) {
        docHitCount.set(d.id, (docHitCount.get(d.id) || 0) + 1);
        candidates.push({
          id: d.id,
          doc_type: d.doc_type,
          doc_number: d.doc_number,
          doc_date: d.doc_date,
          contact_name: d.contact_name,
          dest_address: d.dest_address || '',
          dest_city: d.dest_city || '',
          reference: d.reference,
          total_amount: d.total_amount ?? d.total ?? null,
          doc_status: d.doc_status || '',
          match_reason: reason
        });
      }
    }

    if (candidates.length > 0) {
      commesseConCandidati++;
      candidates.sort((a, b) => {
        const score = (r) => (
          r === 'codice_commessa' ? 5
            : r === 'numero_preventivo' ? 4
              : r === 'nome_e_indirizzo_ddt' ? 3
                : r === 'nome_cognome' ? 2
                  : 1
        );
        return score(b.match_reason) - score(a.match_reason) || String(b.doc_date || '').localeCompare(String(a.doc_date || ''));
      });
    }

    if (matches.length < max && (candidates.length > 0 || commesse.length <= max)) {
      matches.push({
        quote_code: c.quote_code,
        client_name: c.client_name,
        operational_status: c.operational_status,
        association_status: c.association_status,
        sede_code: c.sede_code,
        candidati_count: candidates.length,
        candidati_giobby: candidates.slice(0, 6)
      });
    }
  }

  for (const m of matches) {
    for (const cand of m.candidati_giobby) {
      const hits = docHitCount.get(cand.id) || 1;
      cand.is_dubbio = (cand.match_reason === 'indirizzo_ddt') || (hits > 1 && cand.match_reason !== 'codice_commessa' && cand.match_reason !== 'numero_preventivo');
      if (cand.is_dubbio) {
        cand.motivo_dubbio = cand.match_reason === 'indirizzo_ddt'
          ? 'Match solo su indirizzo DDT senza codice commessa'
          : `Documento candidato per ${hits} commesse senza codice commessa`;
      }
    }
  }

  return {
    ok: true,
    scope: user.role === 'ADMIN' ? 'Tutte le commesse senza associazione' : `Commesse senza associazione agente ${user.user}`,
    summary: {
      commesse_senza_associazione: commesse.length,
      commesse_con_candidati_trovati: commesseConCandidati,
      documenti_giobby_non_associati: freeDocs.length
    },
    matches
  };
}

/**
 * Calcola i 4 stati distinti del ciclo di vita unificato di una commessa
 * (Commerciale, Logistica/Magazzino, Cantiere/Posa, Contabile/Amministrativo),
 * evitando l'ambiguità di un singolo campo "storico".
 */
export function computeUnifiedCommessaLifecycle(commessa = {}, { cantiereInfo = null, isStoricoAi = false, hasSaldoFtv = false } = {}) {
  const gs = String(commessa.genesy_status || '').toLowerCase().trim();
  const isClosedOrder = !gs || /chius|accett|conferm|ordin|appalt|lavor|complet|fattur|sald/i.test(gs);
  const commerciale = isClosedOrder ? 'ordine_chiuso' : 'preventivo_aperto';

  const opSt = String(commessa.operational_status || '').toLowerCase().trim();
  let logistica = 'in_corso';
  if (opSt === 'history' || opSt === 'archived' || opSt === 'ddt_completed') {
    logistica = 'consegnata_ddt';
  } else if (opSt === 'ready' || opSt === 'pronta') {
    logistica = 'pronta';
  }

  const sal = String(cantiereInfo?.stato_sal || '').toLowerCase().trim();
  let cantiere = 'da_pianificare';
  if (commessa.ripristino_closed || /finit|complet|collaud|chius|storico/i.test(sal)) {
    cantiere = 'posata_collaudata';
  } else if (cantiereInfo?.data_posa || cantiereInfo?.posatore || /corso|posa|pianific/i.test(sal)) {
    cantiere = 'in_posa';
  }

  let contabile = 'da_fatturare';
  if (isStoricoAi || hasSaldoFtv) {
    contabile = 'saldata_archiviata';
  } else if (/fattur|accont/i.test(sal)) {
    contabile = 'fatturata_aperta';
  }

  return { commerciale, logistica, cantiere, contabile };
}
