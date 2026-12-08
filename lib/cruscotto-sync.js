import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './env.js';
import { fetchGiobbyDocsRaw } from './connectors/giobby-live.js';
import { invalidateCruscottoCache, loadCruscottoStore } from './connectors/cruscotto.js';
import { resetEngineCaches } from './genesy-hub-engine.js';
import { resetPurchasePriceCache } from './connectors/purchase-prices.js';
import { writeJsonAtomic } from './safe-json.js';

const HUB_STORE_PATH = path.join(APP_ROOT, 'data', 'cruscotto_store.json');
const LIVE_CACHE_PATH = path.join(APP_ROOT, 'data', 'live_cruscotto_cache.json');

let syncInFlight = null;

function readBaseCruscotto(config) {
  try {
    const loaded = loadCruscottoStore(config);
    if (Array.isArray(loaded?.commesse) && loaded.commesse.length > 0) {
      return loaded;
    }
  } catch {}
  return { commesse: [], giobbyDocs: [], warehouseValuations: {} };
}

async function fetchAndMergeGenesyOrdersForSede(sede, config, commMap, byQuoteId) {
  const isBo = sede === 'bologna';
  const url = isBo ? config.GENESY_BO_SUPABASE_URL : config.GENESY_SUPABASE_URL;
  const anonKey = isBo ? config.GENESY_BO_SUPABASE_ANON_KEY : config.GENESY_SUPABASE_ANON_KEY;
  const serviceKey = isBo ? config.GENESY_BO_SUPABASE_SERVICE_ROLE_KEY : '';
  const email = config.GENESY_EMAIL || '';
  const password = config.GENESY_PASSWORD || '';

  if (!url || (!anonKey && !serviceKey)) return 0;

  let token = serviceKey;
  if (!token) {
    const authRes = await fetch(`${url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(15000)
    });
    if (!authRes.ok) throw new Error(`Auth Genesy (${sede}) HTTP ${authRes.status}`);
    const auth = await authRes.json();
    token = auth.access_token;
  }

  let mergedCount = 0;
  const pageSize = 500;
  for (let offset = 0; offset < 4000; offset += pageSize) {
    const qUrl = `${url}/rest/v1/quotes?select=id,date,status,number,total,quoted_net_amount,agent,zone,owner_id,items_json,customer_snapshot_json,notes,internal_notes,delivery_date,extra_fields,deleted&order=date.desc&limit=${pageSize}&offset=${offset}`;
    const res = await fetch(qUrl, {
      headers: { apikey: serviceKey || anonKey, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(25000)
    });
    if (!res.ok) break;
    const page = await res.json();
    if (!Array.isArray(page) || page.length === 0) break;
    for (const q of page) {
      if (q.deleted === true) continue;
      const st = String(q.status || '').toLowerCase();
      const existingId = byQuoteId.get(String(q.id)) || q.id;
      const existing = commMap.get(existingId) || null;
      const isOrderLike = /accett|conferm|ordin|appalt|lavor|chius|complet|fattur|sald/i.test(st);
      if (!existing && !isOrderLike) continue;
      const updated = mapQuoteToCommessa({ ...q, _sede: sede }, existing);
      commMap.set(updated.id, updated);
      mergedCount += 1;
    }
    if (page.length < pageSize) break;
  }
  return mergedCount;
}

function normalizeGiobbyDoc(raw, docType, sede = 'romagna') {
  const giobbyId = String(raw.id || raw.idDocument || '').trim();
  if (!giobbyId) return null;
  const actualType = String(raw.docTypeDescShort || docType).trim().toUpperCase();
  const rowsRaw = Array.isArray(raw.rows) ? raw.rows : (Array.isArray(raw.documentRows) ? raw.documentRows : []);
  const rows = rowsRaw.map(r => ({
    code: String(r.materialCode || r.code || r.idMaterial || '').trim(),
    description: String(r.description || r.materialDescription || '').trim(),
    qty: r.quantity != null ? Number(r.quantity) : (r.qty != null ? Number(r.qty) : null),
    um: String(r.um || r.unitOfMeasure || '').trim(),
    unit_price: r.unitPrice != null ? Number(r.unitPrice) : (r.price != null ? Number(r.price) : null),
    total: r.totalAmount != null ? Number(r.totalAmount) : null
  }));
  const intsalRow = rows.find(r => /saldo|acconto|stato avanzamento|contratto d'appalto/i.test(r.description));

  return {
    id: `DOC-${actualType}-${giobbyId}`,
    sede_code: sede,
    doc_type: actualType,
    doc_type_id: raw.idDocumentType ?? null,
    giobby_id: giobbyId,
    doc_number: String(raw.documentNumber || raw.number || '').trim(),
    doc_date: String(raw.documentDate || raw.date || '').slice(0, 10),
    expected_date: raw.expectedDate ? String(raw.expectedDate).slice(0, 10) : null,
    actual_receipt_date: null,
    contact_name: String(raw.contactName || raw.customerName || raw.supplierName || '').trim(),
    reference: String(raw.reference || raw.yourReference || raw.note || '').trim(),
    dest_address: String(raw.destinationAddress || raw.deliveryAddress || '').trim(),
    dest_city: String(raw.destinationCity || raw.deliveryCity || '').trim(),
    dest_company: String(raw.destinationCompany || '').trim(),
    total_net: raw.taxableAmount ?? raw.netAmount ?? null,
    total_amount: Number(raw.totalAmount ?? raw.grossAmount ?? raw.netAmount ?? 0) || 0,
    has_intsal: Boolean(intsalRow),
    intsal_desc: intsalRow ? intsalRow.description : '',
    rows,
    doc_status: String(raw.documentStatus || raw.status || '').trim(),
    evasion_confirmed: false
  };
}

function mapQuoteToCommessa(q, existing = null) {
  const ef = q.extra_fields && typeof q.extra_fields === 'object' ? q.extra_fields : {};
  const cust = q.customer_snapshot_json && typeof q.customer_snapshot_json === 'object' ? q.customer_snapshot_json : {};
  const quoteCode = String(ef.quoteCode || existing?.quote_code || `Q-${q.number || q.id}`).trim();
  const fullName = [cust.name, cust.surname].filter(Boolean).join(' ').trim();
  const clientName = String(fullName || cust.ragione_sociale || cust.company || ef.contact || existing?.client_name || '').trim();
  const siteAddress = String(ef.siteAddress || ef.deliveryAddress || cust.address || existing?.site_address || '').trim();
  const city = String(ef.siteCity || cust.city || existing?.city || '').trim();
  const items = Array.isArray(q.items_json) ? q.items_json : [];

  const materials = existing?.materials?.length
    ? existing.materials
    : items
        .filter(it => it && (it.description || it.name))
        .slice(0, 40)
        .map((it, idx) => ({
          id: `${q.id}-M-${idx + 1}`,
          item_code: String(it.code || it.sku || '').trim(),
          description: String(it.description || it.name || '').trim(),
          qty_oc: Number(it.quantity ?? it.qty ?? 0) || 0,
          qty_of: null,
          qty_em: null,
          uom: String(it.um || it.unit || '').trim(),
          source_type: 'quote',
          receipt_status: 'da_verificare',
          linked_of_id: null,
          linked_em_id: null,
          physical_verified: false,
          is_ready: false,
          is_excluded: false
        }));

  return {
    ...(existing || {}),
    id: existing?.id || q.id,
    sede_code: q._sede || existing?.sede_code || 'romagna',
    quote_code: quoteCode,
    genesy_quote_id: q.id,
    genesy_quote_number: q.number ?? existing?.genesy_quote_number ?? null,
    genesy_reference: String(ef.reference || existing?.genesy_reference || '').trim(),
    agent_name: String(q.agent || existing?.agent_name || '').trim(),
    client_name: clientName,
    client_aliases: existing?.client_aliases || [],
    client_address: String(cust.address || siteAddress || existing?.client_address || '').trim(),
    site_address: siteAddress,
    city,
    zip: String(ef.siteZip || existing?.zip || '').trim(),
    quote_date: String(q.date || existing?.quote_date || '').slice(0, 10),
    deadline_date: String(q.delivery_date || q.date || existing?.deadline_date || '').slice(0, 10),
    operational_status: existing?.operational_status || 'active',
    genesy_status: q.status || existing?.genesy_status || '',
    total_amount: Number(q.total ?? q.quoted_net_amount ?? existing?.total_amount ?? 0) || 0,
    genesy_notes: String(q.notes || existing?.genesy_notes || '').trim(),
    operational_notes: existing?.operational_notes || String(q.internal_notes || '').trim(),
    docs: existing?.docs || [],
    materials,
    workings: existing?.workings || []
  };
}

export async function syncDirectGenesyAndGiobby(config = {}) {
  if (syncInFlight) return syncInFlight;

  syncInFlight = (async () => {
    const startedAt = new Date().toISOString();

    // In locale (quando esiste Nuovo Cruscotto sul Drive): sincronizza prima direttamente Nuovo Cruscotto
    const hasLocalNc = !process.env.RENDER && config.ANTIGRAVITY_ROOT && fs.existsSync(path.join(config.ANTIGRAVITY_ROOT, 'Nuovo Cruscotto'));
    const localSync = hasLocalNc
      ? await import('../scripts/sync_cruscotto_local.mjs').then(m => m.runNuovoCruscottoSync(config)).catch(() => ({ ok: false, skipped: true }))
      : { ok: false, skipped: true };
    if (localSync?.ok) {
      if (fs.existsSync(LIVE_CACHE_PATH)) {
        try { fs.unlinkSync(LIVE_CACHE_PATH); } catch {}
      }
      invalidateCruscottoCache();
      return {
        ok: true,
        mode: 'nuovo_cruscotto_local',
        syncedAt: localSync.syncedAt,
        commesseCount: localSync.commesseCount,
        giobbyDocsCount: localSync.giobbyDocs,
        autoLinked: localSync.autoLinked
      };
    }

    const mbLog = (lbl) => {
      const m = process.memoryUsage();
      console.log(`[sync-mem] ${lbl} rss=${Math.round(m.rss / 1048576)}MB heap=${Math.round(m.heapUsed / 1048576)}/${Math.round(m.heapTotal / 1048576)}MB ext=${Math.round(m.external / 1048576)}MB`);
    };
    const base = readBaseCruscotto(config);
    // Libera le cache di sola lettura (matchingContextCache, _normCache, priceIndexCache) prima dello scarico live
    resetEngineCaches();
    resetPurchasePriceCache();
    mbLog('start');

    // 1. Prepara mappe commesse da base e scarica sequenzialmente Genesy (Romagna, poi Bologna) pagina per pagina
    const commMap = new Map();
    const byQuoteId = new Map();
    for (const c of (base.commesse || [])) {
      if (!c?.id) continue;
      commMap.set(c.id, c);
      if (c.genesy_quote_id) byQuoteId.set(String(c.genesy_quote_id), c.id);
    }

    let liveQuotesMerged = 0;
    liveQuotesMerged += await fetchAndMergeGenesyOrdersForSede('romagna', config, commMap, byQuoteId).catch(() => 0);
    mbLog('after_genesy_ro');
    liveQuotesMerged += await fetchAndMergeGenesyOrdersForSede('bologna', config, commMap, byQuoteId).catch(() => 0);
    mbLog('after_genesy_bo');

    // 2. Scarica e unisce sequenzialmente un tipo documento Giobby alla volta (evita 8 stream concorrenti in RAM)
    const docTypes = ['OC', 'OF', 'EM', 'DDT', 'FTV', 'FTA'];
    const docMap = new Map();
    for (const d of (base.giobbyDocs || [])) {
      if (d?.id) docMap.set(d.id, d);
    }
    let liveDocsLoaded = 0;
    for (const dt of docTypes) {
      const batch = await fetchGiobbyDocsRaw(dt, 'romagna', config, 10000, {
        skipDiskPersist: true,
        skipMemCache: true,
        minDocDate: '2025-01-01'
      }).catch(() => []);
      const rawList = Array.isArray(batch) ? batch : (Array.isArray(batch?.docs) ? batch.docs : (Array.isArray(batch?.items) ? batch.items : []));
      for (const raw of rawList) {
        const norm = normalizeGiobbyDoc(raw, dt, 'romagna');
        if (!norm) continue;
        if (!docMap.has(norm.id) && norm.doc_date && norm.doc_date < '2025-01-01') continue;
        liveDocsLoaded += 1;
        docMap.set(norm.id, { ...(docMap.get(norm.id) || {}), ...norm });
      }
      mbLog(`after_giobby_${dt}_docs=${docMap.size}`);
    }
    const mergedDocs = Array.from(docMap.values());

    // 4. Auto-collega nuovi documenti Giobby alle commesse solo con codice univoco word-boundary e sede coerente
    const codeCounts = new Map();
    const commesseByUniqueCode = new Map();
    for (const c of commMap.values()) {
      const qc = String(c.quote_code || '').toUpperCase().trim();
      if (qc.length < 4) continue;
      codeCounts.set(qc, (codeCounts.get(qc) || 0) + 1);
      if (!commesseByUniqueCode.has(qc)) commesseByUniqueCode.set(qc, c);
    }
    const docsByCommessa = new Map();
    for (const d of mergedDocs) {
      const ref = String(d.reference || '').toUpperCase();
      if (!ref) continue;
      const tokens = ref.match(/\b[A-Z0-9]{4,}\b/g) || [];
      for (const tok of tokens) {
        if (codeCounts.get(tok) !== 1) continue;
        const c = commesseByUniqueCode.get(tok);
        if (!c) continue;
        if (d.sede_code && c.sede_code && String(d.sede_code).toLowerCase() !== String(c.sede_code).toLowerCase()) continue;
        if (!docsByCommessa.has(c.id)) docsByCommessa.set(c.id, []);
        docsByCommessa.get(c.id).push(d.id);
      }
    }
    for (const [cid, docIds] of docsByCommessa.entries()) {
      const c = commMap.get(cid);
      if (!c) continue;
      const existingLinks = new Set((c.docs || []).map(x => String(x.doc_id || x.id || '')));
      for (const did of docIds) {
        if (!existingLinks.has(did)) {
          c.docs = [
            ...(c.docs || []),
            {
              doc_id: did,
              link_source: 'auto_live_sync',
              link_status: 'active',
              match_confidence: 100,
              match_reason: 'Codice commessa univoco (word-boundary)'
            }
          ];
          existingLinks.add(did);
        }
      }
    }

    const mergedStore = {
      ...base,
      commesse: Array.from(commMap.values()),
      giobbyDocs: mergedDocs,
      lastSyncAt: startedAt,
      lastGiobbySyncAt: startedAt,
      directSyncSource: 'Hub AI Live (Genesy Supabase + Giobby API)'
    };

    // Protezione contro sincronizzazioni fallite o incomplete: non sovrascrivere lo store valido
    if (mergedStore.commesse.length === 0 || (Array.isArray(base.giobbyDocs) && base.giobbyDocs.length > 0 && mergedDocs.length === 0)) {
      return {
        ok: false,
        error: 'Sincronizzazione incompleta: store precedente valido preservato.',
        commesseCount: base.commesse?.length || 0,
        giobbyDocsCount: base.giobbyDocs?.length || 0
      };
    }

    writeJsonAtomic(HUB_STORE_PATH, mergedStore, { pretty: false });
    if (fs.existsSync(LIVE_CACHE_PATH)) {
      try { fs.unlinkSync(LIVE_CACHE_PATH); } catch {}
    }
    invalidateCruscottoCache();
    resetEngineCaches();

    return {
      ok: true,
      syncedAt: startedAt,
      commesseCount: mergedStore.commesse.length,
      giobbyDocsCount: mergedStore.giobbyDocs.length,
      liveQuotesMerged,
      liveDocsLoaded
    };
  })().finally(() => {
    syncInFlight = null;
  });

  return syncInFlight;
}
