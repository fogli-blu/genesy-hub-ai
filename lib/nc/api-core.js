import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fetchClosedQuotesReadOnly, mergeGenesysIntoLocalStore } from './genesy-importer.js';
import {
  fetchAllGiobbyDocsReadOnly,
  matchGiobbyDocsToCommesse,
  fetchDocRows,
  authenticateGiobby,
  fetchGiobbyPurchaseInvoices,
  fetchGiobbyPurchaseInvoiceByNumber,
  matchGiobbyPurchaseInvoicesToWarehouse
} from './giobby-sync.js';
import { extractWarehouseArticles } from './print.js';
import {
  parseCourtesyInvoicePdf,
  matchInvoiceToWarehouseArticles,
  isLikelyCourtesyInvoicePdf
} from './invoice-pdf-parser.js';

const _downloadScanCache = new Map();

export const DEFAULT_ADMIN_PIN = '1234';
export const DEFAULT_AGENT_PINS =
  '1111:Fagioli Daniel,2222:Russo Edoardo,3333:Russo Francesco,4444:Mondello Filippo,5555:Lolla Beatrice';

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? String(v[0] || '') : String(v || '');
  }
  return '';
}

export function resolvePinAuth(pin, env = {}) {
  const cleanPin = String(pin ?? '').trim();
  if (!cleanPin) {
    return { ok: false, error: 'Inserisci il codice PIN.' };
  }

  const rawAdmins = String(env.CRUSCOTTO_ADMIN_PINS || '');
  for (const entry of rawAdmins.split(/[,;]+/)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const entryPin = trimmed.slice(0, colon).trim();
    const adminName = trimmed.slice(colon + 1).trim();
    if (entryPin && cleanPin === entryPin) {
      return {
        ok: true,
        role: 'ADMIN',
        user: adminName || 'ADMIN',
        label: adminName ? `Amministratore: ${adminName}` : 'Admin / Operatore (Tutti)'
      };
    }
  }

  const adminPin = String(env.CRUSCOTTO_PIN_ADMIN || DEFAULT_ADMIN_PIN).trim();
  if (adminPin && cleanPin === adminPin) {
    return {
      ok: true,
      role: 'ADMIN',
      user: 'ADMIN',
      label: 'Admin / Operatore (Tutti)'
    };
  }

  const rawAgents = String(
    env.CRUSCOTTO_AGENT_PINS !== undefined && env.CRUSCOTTO_AGENT_PINS !== ''
      ? env.CRUSCOTTO_AGENT_PINS
      : DEFAULT_AGENT_PINS
  );

  for (const entry of rawAgents.split(/[,;]+/)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const entryPin = trimmed.slice(0, colonIdx).trim();
    const agentName = trimmed.slice(colonIdx + 1).trim();
    if (entryPin && agentName && cleanPin === entryPin) {
      return {
        ok: true,
        role: 'AGENT',
        user: agentName,
        label: `Agente: ${agentName}`
      };
    }
  }

  return { ok: false, error: 'Codice PIN non valido.' };
}

export function mergeSeedStoreWithCloudStore(seedStore, cloudStore) {
  const hasCloud = Boolean(cloudStore && Array.isArray(cloudStore.commesse) && cloudStore.commesse.length > 0);
  const hasSeed = Boolean(seedStore && Array.isArray(seedStore.commesse) && seedStore.commesse.length > 0);
  if (!hasCloud) return seedStore || cloudStore || null;
  if (!hasSeed) return cloudStore;

  const mergedCommesseMap = new Map();
  for (const cc of cloudStore.commesse) {
    if (cc && cc.id) mergedCommesseMap.set(cc.id, cc);
  }
  for (const sc of seedStore.commesse) {
    if (!sc || !sc.id) continue;
    const cc = mergedCommesseMap.get(sc.id);
    if (!cc) {
      mergedCommesseMap.set(sc.id, sc);
    } else if ((Number(sc.version) || 1) > (Number(cc.version) || 1)) {
      mergedCommesseMap.set(sc.id, sc);
    } else if ((Number(sc.version) || 1) === (Number(cc.version) || 1)) {
      const scDocsCount = Array.isArray(sc.docs) ? sc.docs.length : 0;
      const ccDocsCount = Array.isArray(cc.docs) ? cc.docs.length : 0;
      const seedIsNewerSync =
        seedStore.lastGiobbySyncAt && (!cloudStore.lastGiobbySyncAt || seedStore.lastGiobbySyncAt > cloudStore.lastGiobbySyncAt);
      if (scDocsCount > ccDocsCount || seedIsNewerSync) {
        mergedCommesseMap.set(sc.id, sc);
      }
    }
  }

  const mergedDocsMap = new Map();
  for (const cd of cloudStore.giobbyDocs || []) {
    if (cd && cd.id) mergedDocsMap.set(cd.id, cd);
  }
  for (const sd of seedStore.giobbyDocs || []) {
    if (!sd || !sd.id) continue;
    const cd = mergedDocsMap.get(sd.id);
    if (!cd) {
      mergedDocsMap.set(sd.id, sd);
    } else {
      const mergedDoc = { ...cd };
      if ((!Array.isArray(cd.rows) || cd.rows.length === 0) && Array.isArray(sd.rows) && sd.rows.length > 0) {
        mergedDoc.rows = sd.rows;
      }
      if (sd.doc_status === 'GOOD_RECEIVED' && cd.doc_status !== 'GOOD_RECEIVED') {
        mergedDoc.doc_status = sd.doc_status;
      }
      if (sd.actual_receipt_date && !cd.actual_receipt_date) {
        mergedDoc.actual_receipt_date = sd.actual_receipt_date;
      }
      mergedDocsMap.set(sd.id, mergedDoc);
    }
  }

  const lastSyncAt =
    cloudStore.lastSyncAt && seedStore.lastSyncAt
      ? cloudStore.lastSyncAt >= seedStore.lastSyncAt
        ? cloudStore.lastSyncAt
        : seedStore.lastSyncAt
      : cloudStore.lastSyncAt || seedStore.lastSyncAt || null;

  const lastGiobbySyncAt =
    cloudStore.lastGiobbySyncAt && seedStore.lastGiobbySyncAt
      ? cloudStore.lastGiobbySyncAt >= seedStore.lastGiobbySyncAt
        ? cloudStore.lastGiobbySyncAt
        : seedStore.lastGiobbySyncAt
      : cloudStore.lastGiobbySyncAt || seedStore.lastGiobbySyncAt || null;

  return {
    ...seedStore,
    ...cloudStore,
    commesse: Array.from(mergedCommesseMap.values()),
    giobbyDocs: Array.from(mergedDocsMap.values()),
    memos: Array.isArray(cloudStore.memos) && cloudStore.memos.length > 0 ? cloudStore.memos : seedStore.memos || [],
    auditLog:
      Array.isArray(cloudStore.auditLog) && cloudStore.auditLog.length > 0
        ? cloudStore.auditLog
        : seedStore.auditLog || [],
    warehouseValuations: {
      ...(seedStore.warehouseValuations || {}),
      ...(cloudStore.warehouseValuations || {})
    },
    processedDownloadInvoices: {
      ...(seedStore.processedDownloadInvoices || {}),
      ...(cloudStore.processedDownloadInvoices || {})
    },
    lastSyncAt,
    lastGiobbySyncAt
  };
}

let _isSyncingGenesy = false;
let _isSyncingGiobby = false;

export async function runGenesySyncJob(env, readStore, writeStore) {
  if (_isSyncingGenesy || _isSyncingGiobby) return null;
  const hasCreds = Boolean(
    (env.GENESY_SUPABASE_URL && (env.GENESY_SUPABASE_SERVICE_ROLE_KEY || (env.GENESY_SUPABASE_ANON_KEY && env.GENESY_EMAIL && env.GENESY_PASSWORD))) ||
    (env.GENESY_BO_SUPABASE_URL && (env.GENESY_BO_SUPABASE_SERVICE_ROLE_KEY || env.GENESY_BO_SUPABASE_ANON_KEY))
  );
  if (!hasCreds) return null;

  _isSyncingGenesy = true;
  try {
    const prevStore = (await readStore()) || { commesse: [], memos: [], auditLog: [] };

    // 1. Sync Romagna (include preventivi chiusi PR ed eventuali ordini BO con prefisso BO-)
    let commesseAfterRo = prevStore.commesse || [];
    let statsRo = { total_closed_genesy: 0, created: 0, updated: 0, duplicate_codes: 0 };
    if (env.GENESY_SUPABASE_URL && (env.GENESY_SUPABASE_SERVICE_ROLE_KEY || (env.GENESY_SUPABASE_ANON_KEY && env.GENESY_EMAIL && env.GENESY_PASSWORD))) {
      const rawQuotes = await fetchClosedQuotesReadOnly(env, 'romagna');
      const roRes = mergeGenesysIntoLocalStore(rawQuotes, commesseAfterRo, 'romagna');
      commesseAfterRo = roRes.commesse;
      statsRo = roRes.stats;
    }

    // 2. Sync Bologna (da database dedicato BO se raggiungibile)
    let statsBo = { total_closed_genesy: 0, created: 0, updated: 0, duplicate_codes: 0 };
    let finalCommesse = commesseAfterRo;
    if (env.GENESY_BO_SUPABASE_URL && (env.GENESY_BO_SUPABASE_SERVICE_ROLE_KEY || env.GENESY_BO_SUPABASE_ANON_KEY)) {
      try {
        const rawQuotesBo = await fetchClosedQuotesReadOnly(env, 'bologna');
        const boRes = mergeGenesysIntoLocalStore(rawQuotesBo, commesseAfterRo, 'bologna');
        finalCommesse = boRes.commesse;
        statsBo = boRes.stats;
      } catch (boErr) {
        console.warn(`[GENESY-BO] Database Supabase Bologna non raggiungibile (${boErr.message}). Mantengo commesse locali.`);
      }
    }

    const totalCreated = statsRo.created + statsBo.created;
    const totalUpdated = statsRo.updated + statsBo.updated;
    const totalQuotes = statsRo.total_closed_genesy + statsBo.total_closed_genesy;

    const nowIso = new Date().toISOString();
    const nextStore = {
      ...prevStore,
      commesse: finalCommesse,
      memos: prevStore.memos || [],
      giobbyDocs: prevStore.giobbyDocs || [],
      auditLog: [
        {
          at: nowIso.slice(11, 16),
          user: 'Sync Automatica Genesy (Sola Lettura)',
          action: `Importati ${totalQuotes} preventivi chiusi (${totalCreated} nuovi, ${totalUpdated} aggiornati) · Sedi: Romagna & Bologna distinte`
        },
        ...(prevStore.auditLog || [])
      ].slice(0, 100),
      lastSyncAt: nowIso,
      stats: {
        total_closed_genesy: totalQuotes,
        created: totalCreated,
        updated: totalUpdated,
        duplicate_codes: statsRo.duplicate_codes + statsBo.duplicate_codes,
        romagna: statsRo,
        bologna: statsBo
      }
    };
    await writeStore(nextStore);
    return { stats: nextStore.stats, commesse: finalCommesse, lastSyncAt: nowIso };
  } finally {
    _isSyncingGenesy = false;
  }
}

let _giobbySyncProgress = { active: false, pct: 0, label: '', updatedAt: null };

export async function runGiobbySyncJob(env, readStore, writeStore) {
  if (_isSyncingGiobby || _isSyncingGenesy) return null;
  const hasRo = Boolean(env.GIOBBY_USER && env.GIOBBY_PASSWORD);
  if (!hasRo) return null;

  const prevStore = await readStore();
  if (!prevStore || !Array.isArray(prevStore.commesse) || prevStore.commesse.length === 0) {
    throw new Error('Importa prima gli ordini chiusi da Genesy.');
  }

  _isSyncingGiobby = true;
  const setProgress = (pct, label) => {
    _giobbySyncProgress = { active: true, pct, label, updatedAt: new Date().toISOString() };
  };
  setProgress(2, 'Avvio sincronizzazione Giobby...');
  try {
    const report = {};
    const giobbyDocs = await fetchAllGiobbyDocsReadOnly(env, prevStore.giobbyDocs || [], report, p => {
      if (p) setProgress(p.pct, p.label);
    });

    // Rilegge lo store dopo la fase di rete (lunga) per non sovrascrivere modifiche utente concorrenti
    setProgress(88, 'Abbinamento documenti alle commesse...');
    const freshStore = (await readStore()) || prevStore;
    const commesse = Array.isArray(freshStore.commesse) && freshStore.commesse.length ? freshStore.commesse : prevStore.commesse;
    const matchStats = matchGiobbyDocsToCommesse(commesse, giobbyDocs);
    const nowIso = new Date().toISOString();

    const warnings = [];
    for (const f of report.failedSedi || []) warnings.push(`sede in errore (${f})`);
    for (const [sede, st] of Object.entries(report)) {
      if (!st || typeof st !== 'object' || Array.isArray(st)) continue;
      if (st.errors || st.httpFailures) warnings.push(`${sede}: ${st.errors} errori rete, ${st.httpFailures} richieste fallite (${st.retries} retry)`);
      if (st.truncated?.length) warnings.push(`${sede}: elenco troncato ${st.truncated.join(', ')}`);
    }
    const syncWarnings = warnings;
    setProgress(96, 'Salvataggio archivio...');
    const nextStore = {
      ...freshStore,
      commesse,
      giobbyDocs,
      auditLog: [
        {
          at: nowIso.slice(11, 16),
          user: 'Sync Giobby (Sola Lettura)',
          action: `Scaricati ${matchStats.total_giobby_docs} doc. Giobby (Parquet Romagna) · Abbinati ${matchStats.auto_linked} · Bloccati ambigui: ${matchStats.ambiguous_blocked}` +
            (warnings.length ? ` · ⚠ ${warnings.join(' | ')}` : '')
        },
        ...(freshStore.auditLog || [])
      ].slice(0, 100),
      lastGiobbySyncAt: (report.failedSedi || []).length ? (freshStore.lastGiobbySyncAt || null) : nowIso
    };
    await writeStore(nextStore);
    setProgress(100, 'Sincronizzazione completata');
    return { matchStats, giobbyDocs, commesse, lastGiobbySyncAt: nextStore.lastGiobbySyncAt, syncWarnings };
  } finally {
    _isSyncingGiobby = false;
    _giobbySyncProgress = { active: false, pct: 100, label: _giobbySyncProgress.label || '', updatedAt: new Date().toISOString() };
  }
}

export function createCommessaFromGiobbyOc(store, { ocDocId, agentName = '', deadlineDate = '', quoteCode = '', user = 'ADMIN' } = {}) {
  const giobbyDocs = Array.isArray(store.giobbyDocs) ? store.giobbyDocs : [];
  const commesse = Array.isArray(store.commesse) ? store.commesse : [];
  store.commesse = commesse;

  const ocDoc = giobbyDocs.find(d => d && d.id === ocDocId && d.doc_type === 'OC');
  if (!ocDoc) {
    throw new Error(`Ordine Cliente (OC) non trovato in archivio Giobby: ${ocDocId}`);
  }

  const existing = commesse.find(
    c => c.id === `GIOBBY-${ocDoc.id}` || (c.docs || []).some(l => l.doc_id === ocDoc.id && l.link_status !== 'rejected')
  );
  if (existing) {
    return { alreadyExists: true, commessa: existing };
  }

  const linkedElsewhere = new Set();
  for (const c of commesse) {
    for (const l of c.docs || []) {
      if (l.link_status !== 'rejected') linkedElsewhere.add(l.doc_id);
    }
  }

  const sedeCode = ocDoc.sede_code || 'romagna';
  const normContact = String(ocDoc.contact_name || '').trim().toUpperCase();
  const normRef = String(ocDoc.reference || '').trim().toUpperCase();
  const ocNum = String(ocDoc.doc_number || '').trim();
  const ocDateIt = ocDoc.doc_date
    ? `${ocDoc.doc_date.slice(8, 10)}/${ocDoc.doc_date.slice(5, 7)}/${ocDoc.doc_date.slice(2, 4)}`
    : '';
  const odvRegex = ocNum
    ? new RegExp(
        ocDateIt
          ? `Riferimento\\s+a\\s+ODV\\s+N\\.\\s*${ocNum.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+del\\s+${ocDateIt.replace(/\//g, '\\/')}\\b`
          : `Riferimento\\s+a\\s+ODV\\s+N\\.\\s*${ocNum.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
        'i'
      )
    : null;

  const hasRowMatch = (doc, re) =>
    Boolean(re) && (doc.rows || []).some(r => re.test(String(r.description || '')));

  const relatedDocs = [ocDoc];
  const relatedDocIds = new Set([ocDoc.id]);

  // 1. Abbina OF e DDT con riferimento ODV / stesso reference / stesso cliente
  for (const doc of giobbyDocs) {
    if (!doc || relatedDocIds.has(doc.id) || linkedElsewhere.has(doc.id)) continue;
    if ((doc.sede_code || 'romagna') !== sedeCode) continue;
    if (doc.doc_type !== 'OF' && doc.doc_type !== 'DDT') continue;
    if (ocDoc.doc_date && doc.doc_date && doc.doc_date < ocDoc.doc_date) continue;

    const dRef = String(doc.reference || '').trim().toUpperCase();
    const dContact = String(doc.contact_name || '').trim().toUpperCase();
    const matchOdv = hasRowMatch(doc, odvRegex);
    const matchRef = Boolean(normRef && dRef && (dRef === normRef || (normContact.length >= 6 && dRef.includes(normContact))));
    const matchDdtClient = doc.doc_type === 'DDT' && Boolean(normContact && dContact === normContact);
    if (matchOdv || matchRef || matchDdtClient) {
      relatedDocs.push(doc);
      relatedDocIds.add(doc.id);
    }
  }

  // 2. Abbina EM collegate agli OF trovati (ODA N. X) o per reference
  const ofNumbers = relatedDocs
    .filter(d => d.doc_type === 'OF' && d.doc_number)
    .map(d => ({
      num: String(d.doc_number).trim(),
      dateIt: d.doc_date ? `${d.doc_date.slice(8, 10)}/${d.doc_date.slice(5, 7)}/${d.doc_date.slice(2, 4)}` : ''
    }));

  for (const doc of giobbyDocs) {
    if (!doc || relatedDocIds.has(doc.id) || linkedElsewhere.has(doc.id)) continue;
    if ((doc.sede_code || 'romagna') !== sedeCode) continue;
    if (doc.doc_type !== 'EM') continue;
    if (ocDoc.doc_date && doc.doc_date && doc.doc_date < ocDoc.doc_date) continue;

    const dRef = String(doc.reference || '').trim().toUpperCase();
    const matchRef = Boolean(normRef && dRef && (dRef === normRef || (normContact.length >= 6 && dRef.includes(normContact))));
    const matchOda = ofNumbers.some(({ num, dateIt }) => {
      const re = new RegExp(
        dateIt
          ? `Riferimento\\s+a\\s+ODA\\s+N\\.\\s*${num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+del\\s+${dateIt.replace(/\//g, '\\/')}\\b`
          : `Riferimento\\s+a\\s+ODA\\s+N\\.\\s*${num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
        'i'
      );
      return hasRowMatch(doc, re);
    });
    if (matchRef || matchOda) {
      relatedDocs.push(doc);
      relatedDocIds.add(doc.id);
    }
  }

  // 3. Abbina eventuali FTV dello stesso cliente emesse dalla data OC in poi
  for (const doc of giobbyDocs) {
    if (!doc || relatedDocIds.has(doc.id) || linkedElsewhere.has(doc.id)) continue;
    if ((doc.sede_code || 'romagna') !== sedeCode) continue;
    if (doc.doc_type !== 'FTV') continue;

    const dContact = String(doc.contact_name || '').trim().toUpperCase();
    const dRef = String(doc.reference || '').trim().toUpperCase();
    const matchClient = Boolean(normContact && dContact === normContact && (!ocDoc.doc_date || !doc.doc_date || doc.doc_date >= ocDoc.doc_date));
    const matchRef = Boolean(normRef && dRef && dRef === normRef);
    if (matchClient || matchRef) {
      relatedDocs.push(doc);
      relatedDocIds.add(doc.id);
    }
  }

  const refCodeMatch = String(ocDoc.reference || '').trim().match(/-\s*([A-Z0-9]{4})$/i);
  const resolvedQuoteCode = String(quoteCode || (refCodeMatch ? refCodeMatch[1].toUpperCase() : `OC-${ocNum || ocDoc.giobby_id}`)).trim().toUpperCase();
  const commessaId = `GIOBBY-${ocDoc.id}`;

  const rawRows = (ocDoc.rows || []).filter(r => {
    const desc = String(r.description || '').trim();
    if (!desc) return false;
    if (/^Riferimento\s+a\s+/i.test(desc)) return false;
    return true;
  });

  const materials = rawRows.map((r, idx) => {
    const desc = String(r.description || '').trim();
    const code = String(r.code || '').trim();
    const qty = r.qty !== null && r.qty !== undefined && !Number.isNaN(Number(r.qty)) ? Number(r.qty) : null;
    const isServiceOrDiscount = /^(sconto|trasporto|posa|montaggio|consegna|contributo)/i.test(desc);
    return {
      id: `${commessaId}-M-${idx + 1}`,
      item_code: code,
      description: desc,
      qty_oc: qty,
      qty_of: null,
      qty_em: null,
      uom: String(r.um || r.uom || '').trim() || 'NR',
      source_type: isServiceOrDiscount ? 'warehouse' : 'purchase',
      receipt_status: isServiceOrDiscount ? 'pronto' : 'da_ordinare',
      linked_of_id: null,
      linked_em_id: null,
      physical_verified: isServiceOrDiscount,
      is_ready: isServiceOrDiscount,
      is_excluded: false,
      needs_verification: false,
      supplier_name: '',
      manual_linked_of_id: null
    };
  });

  const newCommessa = {
    id: commessaId,
    sede_code: sedeCode,
    quote_code: resolvedQuoteCode,
    genesy_quote_id: null,
    genesy_quote_number: null,
    genesy_reference: ocDoc.reference || '',
    genesy_giobby_doc_id: ocDoc.giobby_id || null,
    genesy_owner_id: '',
    agent_name: String(agentName || '').trim() || 'Pre-Genesy',
    client_name: ocDoc.contact_name || ocDoc.reference || resolvedQuoteCode,
    client_aliases: [],
    client_address: ocDoc.dest_address || '',
    site_address: ocDoc.dest_address || '',
    city: ocDoc.dest_city || '',
    zip: '',
    quote_date: ocDoc.doc_date || null,
    deadline_date: String(deadlineDate || '').trim() || ocDoc.expected_date || ocDoc.doc_date || null,
    purchase_type: materials.some(m => m.source_type === 'warehouse')
      ? (materials.every(m => m.source_type === 'warehouse') ? 'warehouse' : 'mixed')
      : 'external',
    operational_status: 'active',
    association_status: 'manual_ok',
    queue_reason: null,
    materials_verified_none: false,
    is_pre_genesy: true,
    is_new: false,
    reviewed: true,
    genesy_notes: `Importata manualmente da Giobby (${ocDoc.doc_type} ${ocDoc.doc_number} del ${ocDoc.doc_date || '—'})`,
    operational_notes: '',
    reminders: [],
    version: 1,
    docs: relatedDocs.map(d => ({
      doc_id: d.id,
      link_source: 'manual',
      link_status: 'active'
    })),
    materials,
    workings: []
  };

  commesse.unshift(newCommessa);
  matchGiobbyDocsToCommesse(commesse, giobbyDocs);

  const nowIso = new Date().toISOString();
  store.auditLog = store.auditLog || [];
  store.auditLog.unshift({
    at: nowIso.slice(11, 16),
    user: user || 'ADMIN',
    action: `Creata commessa pre-Genesy ${newCommessa.quote_code} (${newCommessa.client_name}) da ${ocDoc.doc_type} ${ocDoc.doc_number} · ${relatedDocs.length} doc collegati`
  });
  store.auditLog = store.auditLog.slice(0, 100);

  return { alreadyExists: false, commessa: newCommessa, linkedDocsCount: relatedDocs.length };
}

export async function handleApiRequest({ method, urlPath, searchParams, headers, body, env, readStore, writeStore }) {
  const m = String(method || 'GET').toUpperCase();

  if (urlPath === '/api/auth/verify-pin' && m === 'POST') {
    const rawPin = body?.pin ?? getHeader(headers, 'x-cruscotto-pin');
    const auth = resolvePinAuth(rawPin, env);
    return { status: auth.ok ? 200 : 401, body: auth };
  }

  const pin = getHeader(headers, 'x-cruscotto-pin');
  const auth = resolvePinAuth(pin, env);
  if (!auth.ok) {
    return { status: 401, body: { ok: false, error: auth.error, authRequired: true } };
  }

  if (urlPath === '/api/commesse' && m === 'GET') {
    const store = await readStore();
    if (!store || !Array.isArray(store.commesse) || store.commesse.length === 0) {
      return { status: 200, body: { mode: 'demo', commesse: null, auth } };
    }
    const visibleCommesse =
      auth.role === 'AGENT' ? store.commesse.filter(c => c.agent_name === auth.user) : store.commesse;

    return {
      status: 200,
      body: {
        mode: 'genesy_live',
        commesse: visibleCommesse,
        giobbyDocs: store.giobbyDocs || [],
        warehouseValuations: store.warehouseValuations || {},
        warehouseExclusions: store.warehouseExclusions || {},
        giacenza26Stock: store.giacenza26Stock || [],
        italwoodStock: store.italwoodStock || [],
        memos: store.memos || [],
        auditLog: store.auditLog || [],
        lastSyncAt: store.lastSyncAt || null,
        lastGiobbySyncAt: store.lastGiobbySyncAt || null,
        stats: store.stats || null,
        auth
      }
    };
  }

  if (urlPath === '/api/sync/genesy' && m === 'POST') {
    try {
      const hasCreds = Boolean(
        env.GENESY_SUPABASE_URL &&
          (env.GENESY_SUPABASE_SERVICE_ROLE_KEY || (env.GENESY_SUPABASE_ANON_KEY && env.GENESY_EMAIL && env.GENESY_PASSWORD))
      );
      if (!hasCreds) {
        return {
          status: 400,
          body: {
            ok: false,
            error: 'Configura ".env.local" (o le variabili Netlify) con GENESY_SUPABASE_URL, GENESY_SUPABASE_ANON_KEY e GENESY_EMAIL/GENESY_PASSWORD.'
          }
        };
      }
      const result = await runGenesySyncJob(env, readStore, writeStore);
      const commesse =
        result && auth.role === 'AGENT' ? result.commesse.filter(c => c.agent_name === auth.user) : result?.commesse;
      return { status: 200, body: { ok: true, mode: 'genesy_live', ...result, commesse } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message } };
    }
  }

  if (urlPath === '/api/sync/giobby/status' && m === 'GET') {
    return { status: 200, body: { ok: true, ..._giobbySyncProgress } };
  }

  if (urlPath === '/api/sync/giobby' && m === 'POST') {
    try {
      const hasRo = Boolean(env.GIOBBY_USER && env.GIOBBY_PASSWORD);
      if (!hasRo) {
        return {
          status: 400,
          body: {
            ok: false,
            error: 'Configura GIOBBY_USER e GIOBBY_PASSWORD in ".env.local" o su Netlify (sola lettura).'
          }
        };
      }
      const result = await runGiobbySyncJob(env, readStore, writeStore);
      if (!result) {
        return {
          status: 409,
          body: { ok: false, error: 'Una sincronizzazione Genesy o Giobby è già in corso. Riprova tra qualche secondo.' }
        };
      }
      const commesse =
        result && auth.role === 'AGENT' ? result.commesse.filter(c => c.agent_name === auth.user) : result?.commesse;
      return { status: 200, body: { ok: true, mode: 'genesy_live', ...result, commesse } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message } };
    }
  }

  if (urlPath === '/api/giobby/doc-rows' && m === 'GET') {
    try {
      const docId = searchParams?.get('docId');
      if (!docId) return { status: 400, body: { ok: false, error: 'docId richiesto' } };
      const store = await readStore();
      const doc = (store?.giobbyDocs || []).find(d => d.id === docId);
      if (!doc) return { status: 404, body: { ok: false, error: 'Documento non trovato' } };

      if (Array.isArray(doc.rows) && doc.rows.length > 0) {
        return { status: 200, body: { ok: true, cached: true, rows: doc.rows } };
      }

      const docSede = doc.sede_code || 'romagna';
      const hasCreds = docSede !== 'bologna' && Boolean(env.GIOBBY_USER && env.GIOBBY_PASSWORD);

      if (hasCreds) {
        const authGiobby = await authenticateGiobby(env, docSede);
        const rows = await fetchDocRows(authGiobby, doc);
        if (rows && rows.length > 0) {
          doc.rows = rows;
          await writeStore(store);
          return { status: 200, body: { ok: true, cached: false, rows } };
        }
      }

      const fallbackRows = [];
      for (const c of store?.commesse || []) {
        for (const mItem of c.materials || []) {
          if (mItem.linked_of_id === doc.id || mItem.linked_em_id === doc.id) {
            fallbackRows.push({
              code: mItem.item_code || '',
              description: mItem.description || '',
              qty: doc.doc_type === 'OF' ? mItem.qty_of : mItem.qty_em,
              um: mItem.uom || ''
            });
          }
        }
      }
      if (fallbackRows.length > 0) {
        return { status: 200, body: { ok: true, cached: true, fallback: true, rows: fallbackRows } };
      }

      return { status: 200, body: { ok: true, rows: [] } };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }

  // Lista Fornitori registrati su Giobby
  if (urlPath === '/api/giobby/vendors' && m === 'GET') {
    try {
      const sede = searchParams?.get('sede') || 'romagna';
      if (sede === 'bologna') {
        return { status: 400, body: { ok: false, error: 'Collegamento Giobby Bologna disabilitato (attivo solo Parquet Romagna).' } };
      }
      const hasCreds = Boolean(env.GIOBBY_USER && env.GIOBBY_PASSWORD);
      if (!hasCreds) {
        return { status: 400, body: { ok: false, error: 'Credenziali Giobby Romagna non configurate' } };
      }
      const authGiobby = await authenticateGiobby(env, sede);
      const res = await fetch(`${authGiobby.apiUrl}vendors?maxResults=200`, {
        headers: {
          Authorization: `Bearer ${authGiobby.accessToken}`,
          'X-Giobby-Realm': 'api-server'
        }
      });
      if (!res.ok) throw new Error(`Errore Giobby vendors: HTTP ${res.status}`);
      const data = await res.json();
      const vendors = (data.vendors || [])
        .map(v => ({
          idVendor: String(v.id || ''),
          idContact: v.contact ? v.contact.id : null,
          name: v.contact ? String(v.contact.name || '').trim() : '',
          address: v.contact ? String(v.contact.address || '').trim() : '',
          city: v.contact ? String(v.contact.city || '').trim() : '',
          vatCode: v.contact ? String(v.contact.vatCode || v.contact.fiscalCode || '').trim() : ''
        }))
        .filter(v => v.name && v.idVendor !== 'FORN_DEFAULT');

      vendors.sort((a, b) => a.name.localeCompare(b.name, 'it', { sensitivity: 'base' }));
      return { status: 200, body: { ok: true, vendors } };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }

  // Creazione Nuovo Ordine Fornitore (OF) direttamente su Giobby API
  if (urlPath === '/api/giobby/create-order' && m === 'POST') {
    try {
      if (!env.GIOBBY_USER || !env.GIOBBY_PASSWORD) {
        return { status: 400, body: { ok: false, error: 'Credenziali Giobby non configurate.' } };
      }
      const {
        commessaId,
        idVendor,
        idContact,
        vendorName,
        reference,
        expectedDate,
        odvRef,
        note,
        rows
      } = body || {};

      if (!idVendor || !idContact) {
        return { status: 400, body: { ok: false, error: 'Seleziona un fornitore Giobby valido.' } };
      }
      if (!Array.isArray(rows) || rows.length === 0) {
        return { status: 400, body: { ok: false, error: 'Inserisci almeno un articolo da ordinare.' } };
      }

      const store = await readStore();
      const commessa = (store?.commesse || []).find(c => c.id === commessaId);
      if (!commessa) {
        return { status: 404, body: { ok: false, error: 'Commessa non trovata nel database locale.' } };
      }

      const giobbyRows = [];
      let pos = 1;

      // Riferimento opzionale all'Ordine Cliente (ODV) come prima riga descrittiva
      if (odvRef && String(odvRef).trim()) {
        giobbyRows.push({
          idPos: pos++,
          idPosType: 5,
          description: String(odvRef).trim(),
          auto: true
        });
      }

      const deliveryTimestamp = expectedDate ? new Date(expectedDate + 'T12:00:00Z').getTime() : null;

      for (const r of rows) {
        giobbyRows.push({
          idPos: pos++,
          idPosType: 1,
          description: String(r.description || '').trim(),
          quantity: r.quantity !== undefined && r.quantity !== null ? Number(r.quantity) : 1,
          price: r.price !== undefined && r.price !== null ? Number(r.price) : 0,
          um: String(r.um || 'MQ').trim().toUpperCase(),
          idVat: '22',
          vatCoeff: 22,
          deliveryDate: deliveryTimestamp,
          idMaterial: r.code ? String(r.code).trim() : null
        });
      }

      const cleanRef = String(reference || `${commessa.client_name} - ${commessa.quote_code}`).trim();
      const giobbyPayload = {
        idDocumentType: 2, // 2 = Ordine di acquisto (OF)
        idOrderType: 1,
        idContact: Number(idContact),
        idVendor: String(idVendor),
        docDate: Date.now(),
        docCurrency: 'EUR',
        idNumerator: 1,
        idBu: 'U1',
        reference: cleanRef,
        note: note ? String(note).trim() : '',
        rows: giobbyRows
      };

      const authGiobby = await authenticateGiobby(env, commessa.sede_code || 'romagna');
      const createRes = await fetch(`${authGiobby.apiUrl}purchases/orders`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authGiobby.accessToken}`,
          'X-Giobby-Realm': 'api-server',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(giobbyPayload)
      });

      if (!createRes.ok) {
        const errTxt = await createRes.text();
        return { status: 400, body: { ok: false, error: `Giobby ha restituito errore (${createRes.status}): ${errTxt.slice(0, 300)}` } };
      }

      const createJson = await createRes.json();
      const newGiobbyId = createJson.idDocument;
      if (!newGiobbyId) {
        return { status: 500, body: { ok: false, error: 'Giobby non ha restituito l\'ID del documento creato.' } };
      }

      // Recupera docNumber progressivo
      let docNumber = String(newGiobbyId);
      let createdDocData = null;
      try {
        const detailRes = await fetch(`${authGiobby.apiUrl}purchases/${newGiobbyId}/orders`, {
          headers: {
            Authorization: `Bearer ${authGiobby.accessToken}`,
            'X-Giobby-Realm': 'api-server'
          }
        });
        if (detailRes.ok) {
          const detailJson = await detailRes.json();
          createdDocData = detailJson.document;
          if (createdDocData?.docNumber) docNumber = String(createdDocData.docNumber);
        }
      } catch (_) {}

      // Crea e registra il documento OF in store.giobbyDocs
      const newDocId = `DOC-OF-${newGiobbyId}`;
      const newOfDoc = {
        id: newDocId,
        sede_code: commessa.sede_code || 'romagna',
        doc_type: 'OF',
        giobby_id: String(newGiobbyId),
        doc_number: docNumber,
        doc_date: new Date().toISOString().slice(0, 10),
        expected_date: expectedDate || null,
        actual_receipt_date: null,
        contact_name: vendorName || createdDocData?.companyName || 'Fornitore',
        reference: cleanRef,
        rows: giobbyRows.filter(r => r.idPosType === 1).map(r => ({
          code: r.idMaterial || '',
          description: r.description,
          qty: r.quantity,
          um: r.um
        })),
        doc_status: 'CREATED',
        evasion_confirmed: false
      };

      store.giobbyDocs = store.giobbyDocs || [];
      const existingDocIdx = store.giobbyDocs.findIndex(d => d.id === newDocId);
      if (existingDocIdx >= 0) store.giobbyDocs[existingDocIdx] = newOfDoc;
      else store.giobbyDocs.unshift(newOfDoc);

      // Collega documento alla commessa
      commessa.docs = commessa.docs || [];
      if (!commessa.docs.some(l => l.doc_id === newDocId)) {
        commessa.docs.push({
          doc_id: newDocId,
          link_source: 'manual',
          link_status: 'active',
          match_confidence: 100,
          match_reason: 'Creato da Cruscotto'
        });
      }

      // Aggiorna stato materiali ordinati
      if (Array.isArray(commessa.materials)) {
        for (const mat of commessa.materials) {
          const matchRow = rows.find(r => r.materialId === mat.id || (r.description && mat.description && r.description.trim().toLowerCase() === mat.description.trim().toLowerCase()));
          if (matchRow) {
            mat.source_type = 'purchase';
            mat.linked_of_id = newDocId;
            mat.qty_of = matchRow.quantity !== undefined ? Number(matchRow.quantity) : mat.qty_oc;
            mat.receipt_status = 'in_attesa';
            mat.is_ready = false;
          }
        }
      }

      // Se battiscopa da ordinare è stato ordinato
      const orderedBatt = rows.some(r => /battiscop|\bbatt\b/i.test(r.description || ''));
      if (orderedBatt && Array.isArray(commessa.workings)) {
        const wBatt = commessa.workings.find(w => w.code === 'battiscopa_ord');
        if (wBatt) wBatt.status = 'in_progress';
      }

      commessa.no_of_needed = false;
      if (commessa.purchase_type === 'warehouse') {
        commessa.purchase_type = 'purchase';
      }

      commessa.version = (commessa.version || 1) + 1;
      await writeStore(store);

      return {
        status: 200,
        body: {
          ok: true,
          message: `Ordine Fornitore OF ${docNumber} creato con successo su Giobby!`,
          ofDoc: newOfDoc,
          commessa
        }
      };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }

async function resolveGiobbyCustomerForCommessa(authGiobby, commessa, store) {
  const linkedDocs = (commessa.docs || [])
    .map(l => (store.giobbyDocs || []).find(d => d.id === l.doc_id))
    .filter(Boolean);

  // 1. Cerca nell'Ordine Cliente (OC) collegato
  const ocDoc = linkedDocs.find(d => d.doc_type === 'OC' && d.giobby_id);
  if (ocDoc) {
    try {
      const ocRes = await fetch(`${authGiobby.apiUrl}sales/${ocDoc.giobby_id}/orders`, {
        headers: {
          Authorization: `Bearer ${authGiobby.accessToken}`,
          'X-Giobby-Realm': 'api-server'
        }
      });
      if (ocRes.ok) {
        const ocJson = await ocRes.json();
        const d = ocJson.document;
        if (d && (d.idContact || d.idCustomer)) {
          return {
            idContact: Number(d.idContact),
            idCustomer: String(d.idCustomer),
            customerName: d.companyName || commessa.client_name,
            destAddress: d.destAddress || commessa.site_address || '',
            destCity: d.destCity || '',
            idUserAgent1: d.idUserAgent1 || null
          };
        }
      }
    } catch (_) {}
  }

  // 2. Cerca in eventuali DDT o FTV reali già esistenti
  const otherDoc = linkedDocs.find(d => (d.doc_type === 'DDT' || d.doc_type === 'FTV') && d.giobby_id && !String(d.id).startsWith('DOC-DDT-525'));
  if (otherDoc) {
    try {
      const ep = otherDoc.doc_type === 'DDT' ? `sales/${otherDoc.giobby_id}/goodsissue` : `sales/${otherDoc.giobby_id}/invoices`;
      const docRes = await fetch(`${authGiobby.apiUrl}${ep}`, {
        headers: {
          Authorization: `Bearer ${authGiobby.accessToken}`,
          'X-Giobby-Realm': 'api-server'
        }
      });
      if (docRes.ok) {
        const docJson = await docRes.json();
        const d = docJson.document;
        if (d && (d.idContact || d.idCustomer)) {
          return {
            idContact: Number(d.idContact),
            idCustomer: String(d.idCustomer),
            customerName: d.companyName || commessa.client_name,
            destAddress: d.destAddress || commessa.site_address || '',
            destCity: d.destCity || '',
            idUserAgent1: d.idUserAgent1 || null
          };
        }
      }
    } catch (_) {}
  }

  // 3. Ricerca su anagrafica clienti Giobby per nome
  const clientName = String(commessa.client_name || '').trim();
  if (clientName) {
    const words = clientName.split(/\s+/).filter(w => w.length > 2);
    const searchQueries = [clientName, ...words];
    for (const q of searchQueries) {
      try {
        const custRes = await fetch(`${authGiobby.apiUrl}customers?name=${encodeURIComponent(q)}`, {
          headers: {
            Authorization: `Bearer ${authGiobby.accessToken}`,
            'X-Giobby-Realm': 'api-server'
          }
        });
        if (custRes.ok) {
          const custJson = await custRes.json();
          const list = custJson.customers || [];
          if (list.length > 0) {
            const exact = list.find(item => {
              const name = String(item.contact?.name || '').toLowerCase();
              return name.includes(clientName.toLowerCase()) || clientName.toLowerCase().includes(name);
            }) || list[0];
            if (exact?.contact?.id && exact.id) {
              return {
                idContact: Number(exact.contact.id),
                idCustomer: String(exact.id),
                customerName: exact.contact.name || commessa.client_name,
                destAddress: exact.contact.address || '',
                destCity: exact.contact.city || '',
                idUserAgent1: exact.idUserAgent1 || null
              };
            }
          }
        }
      } catch (_) {}
    }
  }

  return null;
}

  // Creazione Nuovo DDT di Uscita Merce (UM) su Giobby API (Scarico Giacenza 26)
  if (urlPath === '/api/giobby/create-ddt' && m === 'POST') {
    try {
      const {
        commessaId,
        reference,
        docDate,
        contactName,
        destAddress,
        destCity,
        transportReason,
        carrier,
        notes,
        warehouseId = 'G26',
        warehouseName = 'GIAC 26',
        rows,
        sendToGiobby = true
      } = body || {};

      if (!commessaId) {
        return { status: 400, body: { ok: false, error: 'commessaId richiesto' } };
      }
      if (!Array.isArray(rows) || rows.length === 0) {
        return { status: 400, body: { ok: false, error: 'Seleziona almeno un articolo da inserire nel DDT.' } };
      }

      const store = await readStore();
      const commessa = (store?.commesse || []).find(c => c.id === commessaId);
      if (!commessa) {
        return { status: 404, body: { ok: false, error: 'Commessa non trovata nel database locale.' } };
      }

      const cleanRef = String(reference || `${commessa.client_name} - ${commessa.quote_code}`).trim();
      const cleanDate = docDate || new Date().toISOString().slice(0, 10);
      const deliveryTimestamp = new Date(cleanDate + 'T12:00:00Z').getTime();

      let createdGiobbyId = null;
      let createdDocNumber = null;
      let createdLive = false;

      // Se l'invio su Giobby è richiesto, esegui la chiamata API reale
      if (sendToGiobby) {
        const commessaSede = commessa.sede_code || 'romagna';
        if (commessaSede === 'bologna') {
          return { status: 400, body: { ok: false, error: 'Collegamento Giobby Bologna disabilitato (attivo solo Parquet Romagna).' } };
        }
        const hasCreds = Boolean(env.GIOBBY_USER && env.GIOBBY_PASSWORD);
        if (!hasCreds) {
          return { status: 400, body: { ok: false, error: 'Credenziali Giobby Romagna non configurate nel file .env.local.' } };
        }

        const authGiobby = await authenticateGiobby(env, commessaSede);
        const customer = await resolveGiobbyCustomerForCommessa(authGiobby, commessa, store);
        if (!customer || !customer.idContact || !customer.idCustomer) {
          return {
            status: 400,
            body: {
              ok: false,
              error: `Impossibile identificare l'anagrafica cliente per "${commessa.client_name}" su Giobby. Verifica che il cliente sia presente su Giobby o che la commessa sia collegata al suo Ordine Cliente (OC).`
            }
          };
        }

        const cleanStorage = (val, def = 'G26') => {
          const upper = String(val || '').toUpperCase().trim();
          if (upper === 'MB' || upper.includes('BASE')) return 'MB';
          if (upper === 'CCIW' || upper.includes('ITALWOOD')) return 'CCIW';
          if (upper === 'G26' || upper.includes('26')) return 'G26';
          return def;
        };

        const defaultStorageCode = cleanStorage(warehouseId, 'G26');

        const storagesInRows = new Set(rows.map(r => cleanStorage(r.storageId || r.idStorage || defaultStorageCode, defaultStorageCode)));
        const storageNamesList = [];
        if (storagesInRows.has('MB')) storageNamesList.push('Magazzino Base');
        if (storagesInRows.has('G26')) storageNamesList.push('GIAC 26');
        if (storagesInRows.has('CCIW')) storageNamesList.push('CV ITALWOOD');
        const autoNote = storageNamesList.length > 0 ? `Scarico da ${storageNamesList.join(' / ')}` : `Scarico da Magazzino ${warehouseName || 'GIAC 26'}`;

        const buildGiobbyRows = (excludedCodes = new Set()) => {
          return rows.map((r, idx) => {
            const rawCode = String(r.code || '').trim();
            // I codici interni Genesy (es. PRD-607548) non sono presenti nell'anagrafica prodotti Giobby
            const isGenesyCode = /^PRD-\d+/i.test(rawCode);
            const isExcluded = !rawCode || isGenesyCode || excludedCodes.has(rawCode.toUpperCase());
            const targetStorage = cleanStorage(r.storageId || r.idStorage || defaultStorageCode, defaultStorageCode);
            // Pulisce qualsiasi riferimento o residuo documento/fornitore [EM ...] dalla descrizione
            const cleanDesc = String(r.description || '').replace(/\s*\[EM\s+[^\]]+\]/gi, '').trim();
            return {
              idPos: idx + 1,
              idPosType: 1,
              description: cleanDesc,
              quantity: Number(r.qty) || 1,
              price: 0,
              um: String(r.uom || r.um || 'MQ').trim().toUpperCase(),
              idVat: '22',
              vatCoeff: 22,
              idStorage: targetStorage,
              idMaterial: isExcluded ? null : rawCode
            };
          });
        };

        const makeGiobbyPayload = (excludedCodes = new Set()) => ({
          idDocumentType: 1, // Goods Issue / DDT di vendita
          idOrderType: 1,
          idContact: customer.idContact,
          idCustomer: customer.idCustomer,
          docDate: deliveryTimestamp,
          docCurrency: 'EUR',
          idNumerator: 1,
          idBu: 'U1',
          reference: cleanRef,
          destAddress: String(destAddress || customer.destAddress || '').trim(),
          destCity: String(destCity || customer.destCity || '').trim(),
          transportReason: String(transportReason || 'Vendita con trasporto a nostro carico').trim(),
          carrier: String(carrier || '').trim(),
          note: String(notes || autoNote).trim(),
          idUserAgent1: customer.idUserAgent1 || undefined,
          rows: buildGiobbyRows(excludedCodes)
        });

        // Primo tentativo con i codici articolo validi
        let excludedCodes = new Set();
        let createRes = await fetch(`${authGiobby.apiUrl}sales/goodsissue`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authGiobby.accessToken}`,
            'X-Giobby-Realm': 'api-server',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(makeGiobbyPayload(excludedCodes))
        });

        // Se Giobby rifiuta a causa di codici prodotto non censiti in anagrafica (errore 324 o 328),
        // estrai SOLO i codici non censiti e rimuovili chirurgicamente SOLO da quelle righe senza penalizzare le altre!
        if (!createRes.ok) {
          const errBody = await createRes.text();
          if (errBody.includes('Prodotto/i non presente/i in anagrafica') || errBody.includes('324') || errBody.includes('328')) {
            const regex = /Prodotto\/i non presente\/i in anagrafica:([\s\S]*?)(?:["}]|$)/i;
            const match = errBody.match(regex);
            if (match && match[1]) {
              const parsed = match[1].split(/[\r\n,;]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
              parsed.forEach(c => excludedCodes.add(c));
            }
            // Fallback se nessun codice specifico è stato individuato
            if (excludedCodes.size === 0) {
              rows.forEach(r => { if (r.code) excludedCodes.add(String(r.code).trim().toUpperCase()); });
            }

            console.warn('[CREATE-DDT GIOBBY] Codici articolo non censiti in anagrafica Giobby, ritento escludendo solo:', Array.from(excludedCodes));

            createRes = await fetch(`${authGiobby.apiUrl}sales/goodsissue`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${authGiobby.accessToken}`,
                'X-Giobby-Realm': 'api-server',
                'Content-Type': 'application/json'
              },
              body: JSON.stringify(makeGiobbyPayload(excludedCodes))
            });
          } else {
            return {
              status: 400,
              body: { ok: false, error: `Giobby ha restituito errore (${createRes.status}): ${errBody.slice(0, 300)}` }
            };
          }
        }

        if (!createRes.ok) {
          const finalErr = await createRes.text();
          return {
            status: 400,
            body: { ok: false, error: `Giobby ha restituito errore (${createRes.status}): ${finalErr.slice(0, 300)}` }
          };
        }

        const createJson = await createRes.json();
        createdGiobbyId = createJson.idDocument || createJson.id;
        if (!createdGiobbyId) {
          return { status: 500, body: { ok: false, error: 'Giobby non ha restituito l\'ID del DDT creato.' } };
        }
        createdLive = true;

        try {
          const detailRes = await fetch(`${authGiobby.apiUrl}sales/${createdGiobbyId}/goodsissue`, {
            headers: {
              Authorization: `Bearer ${authGiobby.accessToken}`,
              'X-Giobby-Realm': 'api-server'
            }
          });
          if (detailRes.ok) {
            const detailJson = await detailRes.json();
            const dData = detailJson.document || detailJson;
            if (dData?.docNumber) createdDocNumber = String(dData.docNumber);
          }
        } catch (_) {}
      }

      // Se non creato da API live (modalità Registra DDT Locale esplicita), usa ID chiaramente locale
      // per evitare collisioni con i futuri giobby_id reali di Giobby.
      if (!createdGiobbyId) {
        const ddtDocs = (store.giobbyDocs || []).filter(d => d.doc_type === 'DDT');
        let maxNum = 534;
        for (const d of ddtDocs) {
          const num = parseInt(d.doc_number, 10);
          if (!isNaN(num) && num > maxNum) maxNum = num;
        }
        createdGiobbyId = `LOCAL-${Date.now()}`;
        createdDocNumber = `LOC-${maxNum + 1}`;
      } else if (!createdDocNumber) {
        createdDocNumber = String(createdGiobbyId);
      }

      const newDocId = `DOC-DDT-${createdGiobbyId}`;
      const newDdtDoc = {
        id: newDocId,
        sede_code: commessa.sede_code || 'romagna',
        doc_type: 'DDT',
        giobby_id: String(createdGiobbyId),
        doc_number: String(createdDocNumber),
        doc_date: cleanDate,
        expected_date: null,
        actual_receipt_date: null,
        contact_name: contactName || commessa.client_name,
        reference: cleanRef,
        dest_address: destAddress || '',
        dest_city: destCity || '',
        dest_company: '',
        total_amount: 0,
        has_intsal: false,
        intsal_desc: '',
        warehouse_id: String(warehouseId || '26'),
        warehouse_name: String(warehouseName || 'GIAC 26'),
        transport_reason: transportReason || 'Vendita con trasporto a nostro carico',
        carrier: carrier || '',
        notes: notes || '',
        created_live: createdLive,
        rows: rows.map(r => {
          const isCciw = String(r.storageId || r.idStorage || warehouseId || '').toUpperCase().includes('ITALWOOD') ||
                         String(r.storageId || r.idStorage || warehouseId || '').toUpperCase() === 'CCIW';
          return {
            code: String(r.code || '').trim(),
            description: String(r.description || '').trim(),
            qty: Number(r.qty) || 0,
            price: r.price !== undefined && r.price !== null ? Number(r.price) : null,
            um: String(r.uom || r.um || 'MQ').trim().toUpperCase(),
            manual: Boolean(r.manual),
            idStorage: isCciw ? 'CCIW' : 'G26',
            storage_name: String(r.storageName || (isCciw ? 'CV ITALWOOD NUOVO' : 'GIACENZA 26')),
            em_doc_number: r.em_doc_number || null,
            em_doc_date: r.em_doc_date || null,
            em_supplier: r.em_supplier || null,
            in_giac26: Boolean(r.in_giac26),
            in_italwood: Boolean(r.in_italwood || isCciw)
          };
        }),
        doc_status: 'CREATED',
        evasion_confirmed: false
      };

      store.giobbyDocs = store.giobbyDocs || [];
      const existingIdx = store.giobbyDocs.findIndex(d => d.id === newDocId);
      if (existingIdx >= 0) store.giobbyDocs[existingIdx] = newDdtDoc;
      else store.giobbyDocs.unshift(newDdtDoc);

      // Collega documento alla commessa
      commessa.docs = commessa.docs || [];
      if (!commessa.docs.some(l => l.doc_id === newDocId)) {
        commessa.docs.push({
          doc_id: newDocId,
          link_source: 'manual',
          link_status: 'active',
          match_confidence: 100,
          match_reason: `DDT Uscita creato da Cruscotto (Scarico Magazzino ${warehouseName})`
        });
      }

      // Aggiorna stato materiali della commessa (qty_ddt e linked_ddt_id)
      if (Array.isArray(commessa.materials)) {
        for (const mat of commessa.materials) {
          const matchedRow = rows.find(r =>
            (r.materialId && r.materialId === mat.id) ||
            (r.code && mat.item_code && r.code.trim().toUpperCase() === mat.item_code.trim().toUpperCase()) ||
            (r.description && mat.description && r.description.trim().toLowerCase() === mat.description.trim().toLowerCase())
          );
          if (matchedRow) {
            mat.qty_ddt = (Number(mat.qty_ddt) || 0) + Number(matchedRow.qty);
            mat.linked_ddt_id = newDocId;
          }
        }
      }

      // Registra nell'auditLog
      store.auditLog = store.auditLog || [];
      store.auditLog.unshift({
        timestamp: new Date().toISOString(),
        user: auth.user || 'ADMIN',
        action: 'CREATE_DDT',
        detail: `Creato DDT N. ${createdDocNumber} per commessa ${commessa.quote_code} (${commessa.client_name}) - Scarico Magazzino ${warehouseName} (${rows.length} righe)`
      });

      commessa.version = (commessa.version || 1) + 1;
      await writeStore(store);

      return {
        status: 200,
        body: {
          ok: true,
          message: `DDT N. ${createdDocNumber} generato con successo${createdLive ? ' su Giobby' : ''} (Scarico ${warehouseName})!`,
          ddt: newDdtDoc,
          commessa
        }
      };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }

  if (urlPath === '/api/commesse/set-new' && m === 'POST') {
    try {
      const targetId = String(body?.id || '').trim();
      if (!targetId) return { status: 400, body: { ok: false, error: 'ID commessa mancante.' } };
      const store = await readStore();
      if (!store || !Array.isArray(store.commesse)) {
        return { status: 400, body: { ok: false, error: 'Archivio locale non inizializzato.' } };
      }
      const idx = store.commesse.findIndex(c => c.id === targetId);
      if (idx === -1) return { status: 404, body: { ok: false, error: 'Commessa non trovata.' } };
      const isNew = Boolean(body?.is_new);
      store.commesse[idx].is_new = isNew;
      if (!isNew) {
        store.commesse[idx].reviewed = true;
        store.commesse[idx].reviewed_at = new Date().toISOString();
      }
      await writeStore(store);
      return { status: 200, body: { ok: true, id: targetId, is_new: isNew } };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }

  if (urlPath === '/api/commesse/save' && m === 'POST') {
    try {
      const updated = body || {};
      const store = await readStore();
      if (!store || !Array.isArray(store.commesse)) {
        return { status: 400, body: { ok: false, error: 'Archivio locale non inizializzato.' } };
      }
      const idx = store.commesse.findIndex(c => c.id === updated.id);
      if (idx === -1) return { status: 404, body: { ok: false, error: 'Commessa non trovata.' } };

      const current = store.commesse[idx];
      if (auth.role === 'AGENT' && current.agent_name !== auth.user) {
        return { status: 403, body: { ok: false, error: 'Non autorizzato per questa commessa.' } };
      }

      const nextVersion = Math.max(Number(current.version) || 1, Number(updated.version) || 1) + 1;
      updated.version = nextVersion;

      if (Array.isArray(current.docs) && Array.isArray(updated.docs)) {
        const userDocIds = new Set(updated.docs.map(l => l.doc_id));
        const rejectedIds = new Set([
          ...(Array.isArray(updated.rejected_doc_ids) ? updated.rejected_doc_ids : []),
          ...(Array.isArray(updated.dismissed_suggested_doc_ids) ? updated.dismissed_suggested_doc_ids : [])
        ]);

        for (const cd of current.docs) {
          if (!userDocIds.has(cd.doc_id)) {
            rejectedIds.add(cd.doc_id);
          }
        }
        updated.rejected_doc_ids = Array.from(rejectedIds);

        // Assicura che i collegamenti salvati abbiano sempre link_source manuale e stato attivo
        updated.docs = updated.docs.map(l => ({
          doc_id: l.doc_id || l.id,
          link_source: l.link_source || 'manual',
          link_status: l.link_status || 'active',
          match_confidence: l.match_confidence || 100
        }));

        // Rimuove i documenti appena collegati o scartati dall'elenco delle proposte della commessa
        if (Array.isArray(updated.suggested_docs)) {
          updated.suggested_docs = updated.suggested_docs.filter(s => !userDocIds.has(s.doc_id) && !rejectedIds.has(s.doc_id));
        }
      }

      const activeDocIdSet = new Set((updated.docs || []).map(l => l.doc_id));
      if (Array.isArray(updated.materials)) {
        for (const mItem of updated.materials) {
          if (mItem.linked_of_id && !activeDocIdSet.has(mItem.linked_of_id)) {
            mItem.linked_of_id = null;
            mItem.qty_of = null;
            mItem.receipt_status = mItem.source_type === 'warehouse' ? 'pronto' : 'da_ordinare';
          }
          if (mItem.linked_em_id && !activeDocIdSet.has(mItem.linked_em_id)) {
            mItem.linked_em_id = null;
            mItem.qty_em = null;
            mItem.is_ready = false;
          }
        }
      }

      const docMap = new Map((store.giobbyDocs || []).map(d => [d.id, d]));
      const hasIntsal = (updated.docs || []).some(l => {
        const d = docMap.get(l.doc_id);
        return d && d.doc_type === 'FTV' && d.has_intsal;
      });
      if (hasIntsal || updated.operational_status === 'history' || updated.manual_operational_status === 'history') {
        updated.operational_status = 'history';
        updated.manual_operational_status = 'history';
      } else if (current.manual_operational_status === 'history' && updated.operational_status !== 'active') {
        updated.operational_status = 'history';
        updated.manual_operational_status = 'history';
      }

      store.commesse[idx] = updated;
      await writeStore(store);
      return { status: 200, body: { ok: true, commessa: updated } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message } };
    }
  }

  if (urlPath === '/api/commesse/set-status' && m === 'POST') {
    try {
      const { ids, status } = body || {};
      const store = await readStore();
      if (!store || !Array.isArray(store.commesse)) {
        return { status: 400, body: { ok: false, error: 'Archivio locale non inizializzato.' } };
      }
      const idSet = new Set((Array.isArray(ids) ? ids : [ids]).map(x => String(x).trim()));
      const updatedCommesse = [];
      const docMap = new Map((store.giobbyDocs || []).map(d => [d.id, d]));
      for (const c of store.commesse) {
        const matches = idSet.has(String(c.id).trim()) ||
          (c.genesy_quote_id && idSet.has(String(c.genesy_quote_id).trim())) ||
          (c.quote_code && idSet.has(String(c.quote_code).trim()));
        if (matches) {
          if (auth.role === 'AGENT' && c.agent_name !== auth.user) continue;
          const hasIntsal = (c.docs || []).some(l => {
            const d = docMap.get(l.doc_id);
            return d && d.doc_type === 'FTV' && d.has_intsal;
          });
          if (hasIntsal || status === 'history') {
            c.operational_status = 'history';
            c.manual_operational_status = 'history';
          } else {
            c.operational_status = status;
            c.manual_operational_status = status;
          }
          c.version = (c.version || 1) + 1;
          updatedCommesse.push(c);
        }
      }
      await writeStore(store);
      return { status: 200, body: { ok: true, count: updatedCommesse.length, commesse: updatedCommesse } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message } };
    }
  }

  if (urlPath === '/api/commesse/set-no-of' && m === 'POST') {
    try {
      const { ids, no_of_needed } = body || {};
      const store = await readStore();
      if (!store || !Array.isArray(store.commesse)) {
        return { status: 400, body: { ok: false, error: 'Archivio locale non inizializzato.' } };
      }
      const idSet = new Set(Array.isArray(ids) ? ids : [ids]);
      const isNoOf = Boolean(no_of_needed);
      const updatedCommesse = [];
      const docMap = new Map((store.giobbyDocs || []).map(d => [d.id, d]));
      for (const c of store.commesse) {
        if (idSet.has(c.id)) {
          if (auth.role === 'AGENT' && c.agent_name !== auth.user) continue;
          c.no_of_needed = isNoOf;
          const hasIntsal = (c.docs || []).some(l => {
            const d = docMap.get(l.doc_id);
            return d && d.doc_type === 'FTV' && d.has_intsal;
          });
          if (hasIntsal) {
            c.operational_status = 'history';
            c.manual_operational_status = 'history';
          } else if (isNoOf) {
            if (c.operational_status === 'to_verify') {
              c.operational_status = 'active';
              c.manual_operational_status = 'active';
            }
            if (Array.isArray(c.materials)) {
              for (const mat of c.materials) {
                if (!mat.is_excluded && !mat.linked_of_id) {
                  mat.is_ready = true;
                  mat.receipt_status = 'pronto';
                }
              }
            }
          } else {
            if (Array.isArray(c.materials)) {
              for (const mat of c.materials) {
                if (!mat.is_excluded && !mat.linked_of_id && mat.source_type !== 'warehouse') {
                  mat.is_ready = false;
                  mat.receipt_status = mat.source_type === 'to_order' ? 'da_ordinare' : 'in_attesa';
                }
              }
            }
          }
          c.version = (c.version || 1) + 1;
          updatedCommesse.push(c);
        }
      }
      await writeStore(store);
      return { status: 200, body: { ok: true, count: updatedCommesse.length, commesse: updatedCommesse } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message } };
    }
  }

  if (urlPath === '/api/commesse/set-ripristino-closed' && m === 'POST') {
    try {
      const { ids, closed } = body || {};
      const store = await readStore();
      if (!store || !Array.isArray(store.commesse)) {
        return { status: 400, body: { ok: false, error: 'Archivio locale non inizializzato.' } };
      }
      const idSet = new Set(Array.isArray(ids) ? ids : [ids]);
      const updatedCommesse = [];
      const nowIso = new Date().toISOString();
      for (const c of store.commesse) {
        if (idSet.has(c.id)) {
          if (auth.role === 'AGENT' && c.agent_name !== auth.user) continue;
          c.ripristino_closed = Boolean(closed);
          if (closed) {
            c.ripristino_closed_at = nowIso;
          } else {
            delete c.ripristino_closed_at;
          }
          c.version = (c.version || 1) + 1;
          updatedCommesse.push(c);
        }
      }
      await writeStore(store);
      return { status: 200, body: { ok: true, count: updatedCommesse.length, commesse: updatedCommesse } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message } };
    }
  }

  if (urlPath === '/api/memos/save' && m === 'POST') {
    try {
      const store = await readStore();
      if (store) {
        store.memos = Array.isArray(body?.memos) ? body.memos : [];
        await writeStore(store);
      }
      return { status: 200, body: { ok: true } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message } };
    }
  }

  if (urlPath === '/api/invoices/parse-pdf' && m === 'POST') {
    try {
      const store = await readStore();
      if (!store || !Array.isArray(store.commesse)) {
        return { status: 400, body: { ok: false, error: 'Archivio locale non inizializzato.' } };
      }
      const rawFiles = Array.isArray(body?.files)
        ? body.files
        : body?.base64
          ? [{ name: body.fileName || 'fattura.pdf', base64: body.base64 }]
          : [];
      if (rawFiles.length === 0) {
        return { status: 400, body: { ok: false, error: 'Nessun file PDF ricevuto.' } };
      }

      const visibleCommesse =
        auth.role === 'AGENT' ? store.commesse.filter(c => c.agent_name === auth.user) : store.commesse;

      const results = rawFiles.map(f => {
        const cleanB64 = String(f?.base64 || '').replace(/^data:[^;]+;base64,/i, '');
        const buf = Buffer.from(cleanB64, 'base64');
        const parsed = parseCourtesyInvoicePdf(buf, String(f?.name || 'fattura.pdf'));
        return matchInvoiceToWarehouseArticles(
          parsed,
          visibleCommesse,
          store.giobbyDocs || [],
          store.warehouseValuations || {}
        );
      });

      return { status: 200, body: { ok: true, results } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: `Errore lettura PDF: ${err.message}` } };
    }
  }

  if (urlPath === '/api/invoices/check-downloads' && m === 'GET') {
    try {
      const store = await readStore();
      if (!store || !Array.isArray(store.commesse)) {
        return { status: 200, body: { ok: true, downloadsDir: '', pendingFiles: [] } };
      }
      const downloadsDir = String(env.CRUSCOTTO_DOWNLOADS_DIR || path.join(os.homedir(), 'Downloads')).trim();
      if (!downloadsDir || !fs.existsSync(downloadsDir)) {
        return { status: 200, body: { ok: true, downloadsDir, pendingFiles: [] } };
      }

      const processedMap =
        store.processedDownloadInvoices && typeof store.processedDownloadInvoices === 'object'
          ? store.processedDownloadInvoices
          : {};
      const existingValuedFiles = new Set(
        Object.values(store.warehouseValuations || {})
          .map(v => String(v?.file_name || '').trim())
          .filter(Boolean)
      );

      const cutoffMs = Date.now() - 45 * 24 * 60 * 60 * 1000;
      const entries = fs
        .readdirSync(downloadsDir)
        .filter(name => /\.(?:pdf|xml)$/i.test(name))
        .map(name => {
          try {
            const fullPath = path.join(downloadsDir, name);
            const stat = fs.statSync(fullPath);
            if (!stat.isFile() || stat.size < 500 || stat.size > 20 * 1024 * 1024) return null;
            if (stat.mtimeMs < cutoffMs) return null;
            const fileKey = `${name}::${stat.size}::${Math.floor(stat.mtimeMs)}`;
            return { name, fullPath, size: stat.size, mtimeMs: stat.mtimeMs, fileKey };
          } catch (_) {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 25);

      const visibleCommesse =
        auth.role === 'AGENT' ? store.commesse.filter(c => c.agent_name === auth.user) : store.commesse;

      const pendingFiles = [];
      for (const entry of entries) {
        if (processedMap[entry.fileKey] || processedMap[entry.name] || existingValuedFiles.has(entry.name)) {
          continue;
        }
        let cached = _downloadScanCache.get(entry.fileKey);
        if (!cached) {
          try {
            const buf = fs.readFileSync(entry.fullPath);
            const parsed = parseCourtesyInvoicePdf(buf, entry.name);
            const isInvoice = isLikelyCourtesyInvoicePdf(parsed, entry.name);
            cached = { isInvoice, parsed: isInvoice ? parsed : null };
            _downloadScanCache.set(entry.fileKey, cached);
          } catch (_) {
            continue;
          }
        }
        if (!cached.isInvoice || !cached.parsed) continue;

        const matched = matchInvoiceToWarehouseArticles(
          cached.parsed,
          visibleCommesse,
          store.giobbyDocs || [],
          store.warehouseValuations || {}
        );
        pendingFiles.push({
          ...matched,
          download_file_key: entry.fileKey,
          download_mtime_ms: entry.mtimeMs,
          source_origin: 'downloads_folder'
        });
      }

      return { status: 200, body: { ok: true, downloadsDir, pendingFiles } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: `Errore scansione Download: ${err.message}` } };
    }
  }

  if (urlPath === '/api/invoices/mark-downloads' && m === 'POST') {
    try {
      const store = await readStore();
      if (!store) {
        return { status: 400, body: { ok: false, error: 'Archivio locale non inizializzato.' } };
      }
      if (!store.processedDownloadInvoices || typeof store.processedDownloadInvoices !== 'object') {
        store.processedDownloadInvoices = {};
      }
      const nowIso = new Date().toISOString();
      const items = Array.isArray(body?.keys) ? body.keys : [];
      for (const entry of items) {
        const fileKey = String(entry?.file_key || '').trim();
        const fileName = String(entry?.file_name || '').trim();
        const status = String(entry?.status || 'ignored').trim();
        const record = {
          file_key: fileKey,
          file_name: fileName,
          invoice_number: String(entry?.invoice_number || '').trim(),
          status,
          updated_at: nowIso,
          updated_by: auth.user || 'ADMIN'
        };
        if (fileKey) store.processedDownloadInvoices[fileKey] = record;
        if (fileName) store.processedDownloadInvoices[fileName] = record;
      }
      await writeStore(store);
      return { status: 200, body: { ok: true, processedDownloadInvoices: store.processedDownloadInvoices } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message } };
    }
  }

  if (urlPath === '/api/warehouse/save-valuations' && m === 'POST') {
    try {
      const store = await readStore();
      if (!store) {
        return { status: 400, body: { ok: false, error: 'Archivio locale non inizializzato.' } };
      }
      if (!store.warehouseValuations || typeof store.warehouseValuations !== 'object') {
        store.warehouseValuations = {};
      }
      if (!store.warehouseExclusions || typeof store.warehouseExclusions !== 'object') {
        store.warehouseExclusions = {};
      }
      if (!store.processedDownloadInvoices || typeof store.processedDownloadInvoices !== 'object') {
        store.processedDownloadInvoices = {};
      }
      const nowIso = new Date().toISOString();

      if (body?.excludeKey) {
        const eKey = String(body.excludeKey).trim();
        if (body.unexclude) {
          delete store.warehouseExclusions[eKey];
        } else {
          store.warehouseExclusions[eKey] = {
            excluded: true,
            excluded_at: nowIso,
            excluded_by: auth.user || 'ADMIN',
            reason: String(body.reason || 'manual')
          };
        }
        await writeStore(store);
        return {
          status: 200,
          body: {
            ok: true,
            warehouseValuations: store.warehouseValuations,
            warehouseExclusions: store.warehouseExclusions
          }
        };
      }

      if (body?.deleteKey) {
        delete store.warehouseValuations[String(body.deleteKey)];
      } else {
        const list = Array.isArray(body?.valuations) ? body.valuations : body?.valuation ? [body.valuation] : [];
        for (const v of list) {
          const vKey = String(v?.valuation_key || '').trim();
          if (!vKey) continue;
          const unitPrice = Number(v.unit_price);
          const totalPrice = Number(v.total_price);
          store.warehouseValuations[vKey] = {
            valuation_key: vKey,
            commessa_id: String(v.commessa_id || ''),
            quote_code: String(v.quote_code || ''),
            em_doc_id: String(v.em_doc_id || ''),
            em_number: String(v.em_number || ''),
            description: String(v.description || ''),
            qty: v.qty !== null && v.qty !== undefined && Number.isFinite(Number(v.qty)) ? Number(v.qty) : null,
            uom: String(v.uom || ''),
            unit_price: Number.isFinite(unitPrice) && unitPrice >= 0 ? Math.round(unitPrice * 10000) / 10000 : null,
            unit_price_list:
              v.unit_price_list !== null && v.unit_price_list !== undefined && Number.isFinite(Number(v.unit_price_list))
                ? Math.round(Number(v.unit_price_list) * 10000) / 10000
                : null,
            discount_pct:
              v.discount_pct !== null && v.discount_pct !== undefined && Number.isFinite(Number(v.discount_pct))
                ? Math.round(Number(v.discount_pct) * 100) / 100
                : null,
            total_price: Number.isFinite(totalPrice) && totalPrice >= 0 ? Math.round(totalPrice * 100) / 100 : null,
            invoice_number: String(v.invoice_number || '').trim(),
            invoice_date: String(v.invoice_date || '').trim(),
            supplier_name: String(v.supplier_name || '').trim(),
            ddt_ref: String(v.ddt_ref || '').trim(),
            of_ref: String(v.of_ref || '').trim(),
            file_name: String(v.file_name || '').trim(),
            source: String(v.source || 'pdf_invoice').trim(),
            updated_at: nowIso,
            updated_by: auth.user || 'ADMIN'
          };
        }
      }

      if (Array.isArray(body?.processedDownloadKeys)) {
        for (const entry of body.processedDownloadKeys) {
          const fileKey = String(entry?.file_key || '').trim();
          const fileName = String(entry?.file_name || '').trim();
          const record = {
            file_key: fileKey,
            file_name: fileName,
            invoice_number: String(entry?.invoice_number || '').trim(),
            status: 'imported',
            updated_at: nowIso,
            updated_by: auth.user || 'ADMIN'
          };
          if (fileKey) store.processedDownloadInvoices[fileKey] = record;
          if (fileName) store.processedDownloadInvoices[fileName] = record;
        }
      }

      await writeStore(store);
      return { status: 200, body: { ok: true, warehouseValuations: store.warehouseValuations } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message } };
    }
  }

  // Gestione Giacenze Magazzino Reali da Giobby (GIAC 26 e CV ITALWOOD NUOVO)
  if (urlPath === '/api/warehouse/giacenza26' && m === 'GET') {
    const store = await readStore();
    return {
      status: 200,
      body: {
        ok: true,
        giacenza26Stock: store?.giacenza26Stock || [],
        italwoodStock: store?.italwoodStock || []
      }
    };
  }

  if (urlPath === '/api/warehouse/giacenza26' && m === 'POST') {
    try {
      const store = await readStore();
      if (!store) {
        return { status: 400, body: { ok: false, error: 'Archivio locale non inizializzato.' } };
      }
      let changed = false;
      if (Array.isArray(body?.giacenza26Stock)) {
        store.giacenza26Stock = body.giacenza26Stock;
        changed = true;
      }
      if (Array.isArray(body?.italwoodStock)) {
        store.italwoodStock = body.italwoodStock;
        changed = true;
      }
      if (changed) {
        await writeStore(store);
      }
      return {
        status: 200,
        body: {
          ok: true,
          giacenza26Stock: store.giacenza26Stock || [],
          italwoodStock: store.italwoodStock || []
        }
      };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message } };
    }
  }

  // Valorizzazione automatica giacenza magazzino da Fatture di Acquisto Giobby (FTA)
  if (urlPath === '/api/warehouse/auto-value-from-giobby' && m === 'POST') {
    try {
      const store = await readStore();
      if (!store || !Array.isArray(store.commesse)) {
        return { status: 400, body: { ok: false, error: 'Archivio locale non inizializzato.' } };
      }

      const visibleCommesse =
        auth.role === 'AGENT' ? store.commesse.filter(c => c.agent_name === auth.user) : store.commesse;

      const existingValuations = store.warehouseValuations || {};

      // Estrae articoli di magazzino
      const whArticles = extractWarehouseArticles(visibleCommesse, store.giobbyDocs || [], {
        warehouseValuations: existingValuations
      });

      // Se richiesto di applicare direttamente le valorizzazioni passate
      if (body?.apply === true && Array.isArray(body?.valuations)) {
        if (!store.warehouseValuations || typeof store.warehouseValuations !== 'object') {
          store.warehouseValuations = {};
        }
        const nowIso = new Date().toISOString();
        let appliedCount = 0;
        let totalAppliedEuro = 0;

        for (const v of body.valuations) {
          const vKey = String(v?.valuation_key || '').trim();
          if (!vKey) continue;
          const unitPrice = Number(v.unit_price);
          const totalPrice = Number(v.total_price);
          store.warehouseValuations[vKey] = {
            valuation_key: vKey,
            commessa_id: String(v.commessa_id || ''),
            quote_code: String(v.quote_code || ''),
            em_doc_id: String(v.em_doc_id || ''),
            em_number: String(v.em_number || v.wh_em_number || ''),
            description: String(v.description || v.wh_description || ''),
            qty: v.qty !== null && v.qty !== undefined && Number.isFinite(Number(v.qty)) ? Number(v.qty) : (Number.isFinite(Number(v.wh_qty)) ? Number(v.wh_qty) : null),
            uom: String(v.uom || v.wh_uom || ''),
            unit_price: Number.isFinite(unitPrice) && unitPrice >= 0 ? Math.round(unitPrice * 10000) / 10000 : null,
            unit_price_list:
              v.unit_price_list !== null && v.unit_price_list !== undefined && Number.isFinite(Number(v.unit_price_list))
                ? Math.round(Number(v.unit_price_list) * 10000) / 10000
                : null,
            discount_pct:
              v.discount_pct !== null && v.discount_pct !== undefined && Number.isFinite(Number(v.discount_pct))
                ? Math.round(Number(v.discount_pct) * 100) / 100
                : null,
            total_price: Number.isFinite(totalPrice) && totalPrice >= 0 ? Math.round(totalPrice * 100) / 100 : null,
            invoice_number: String(v.invoice_number || '').trim(),
            invoice_date: String(v.invoice_date || '').trim(),
            supplier_name: String(v.supplier_name || '').trim(),
            source: 'giobby_fta_auto',
            updated_at: nowIso,
            updated_by: auth.user || 'ADMIN'
          };
          appliedCount++;
          if (Number.isFinite(totalPrice)) totalAppliedEuro += totalPrice;
        }

        // Registra nell'auditLog
        store.auditLog = store.auditLog || [];
        store.auditLog.unshift({
          timestamp: nowIso,
          user: auth.user || 'ADMIN',
          action: 'AUTO_VALUE_GIOBBY',
          detail: `Applicate ${appliedCount} valorizzazioni automatiche da Fatture d'Acquisto Giobby per € ${totalAppliedEuro.toFixed(2)}`
        });

        await writeStore(store);
        return {
          status: 200,
          body: {
            ok: true,
            appliedCount,
            totalAppliedEuro: Math.round(totalAppliedEuro * 100) / 100,
            warehouseValuations: store.warehouseValuations
          }
        };
      }

      // Altrimenti: esegue scansione e matching (Dry run / Anteprima)
      const targetSuppliers = new Set(whArticles.map(a => a.supplier).filter(s => s && s !== '—'));
      const invoices = await fetchGiobbyPurchaseInvoices(env, {
        maxInvoices: Number(body?.maxInvoices) || 1000,
        targetSuppliers
      });

      const targetArticles = body?.includeAll ? whArticles : whArticles.filter(a => a.unit_price === null || a.unit_price === undefined);
      const matches = matchGiobbyPurchaseInvoicesToWarehouse(invoices, targetArticles);

      return {
        status: 200,
        body: {
          ok: true,
          totalWhArticles: whArticles.length,
          unvaluedCount: targetArticles.length,
          invoicesEvaluated: invoices.length,
          matchesCount: matches.length,
          matches
        }
      };
    } catch (err) {
      return { status: 500, body: { ok: false, error: `Errore valorizzazione Giobby: ${err.message}` } };
    }
  }

  if (urlPath === '/api/warehouse/invoice-detail' && m === 'GET') {
    if (auth.role === 'AGENT') {
      return { status: 403, body: { ok: false, error: 'Solo Admin / Magazzino può aprire le fatture di acquisto.' } };
    }
    const number = String(urlObj.searchParams.get('number') || '').trim();
    const date = String(urlObj.searchParams.get('date') || '').trim();
    const supplier = String(urlObj.searchParams.get('supplier') || '').trim();
    if (!number) {
      return { status: 400, body: { ok: false, error: 'Parametro number mancante.' } };
    }
    try {
      const result = await fetchGiobbyPurchaseInvoiceByNumber(env, {
        invoiceNumber: number,
        invoiceDate: date,
        supplier
      });
      return { status: result.ok ? 200 : 404, body: result };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }

  if (urlPath === '/api/commesse/from-giobby' && m === 'POST') {
    if (auth.role === 'AGENT') {
      return { status: 403, body: { ok: false, error: 'Solo Admin / Magazzino può importare commesse da Giobby.' } };
    }
    const ocDocId = String(body?.ocDocId || '').trim();
    if (!ocDocId) {
      return { status: 400, body: { ok: false, error: 'Parametro ocDocId mancante.' } };
    }
    const store = await readStore();
    if (!store) {
      return { status: 400, body: { ok: false, error: 'Archivio locale non inizializzato.' } };
    }
    try {
      const result = createCommessaFromGiobbyOc(store, {
        ocDocId,
        agentName: body?.agentName,
        deadlineDate: body?.deadlineDate,
        quoteCode: body?.quoteCode,
        user: auth.user || 'ADMIN'
      });
      await writeStore(store);
      return {
        status: 200,
        body: {
          ok: true,
          alreadyExists: result.alreadyExists,
          commessa: result.commessa,
          linkedDocsCount: result.linkedDocsCount || (result.commessa?.docs || []).length,
          commesse: store.commesse
        }
      };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message } };
    }
  }

  return null;
}
