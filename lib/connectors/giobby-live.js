import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from '../env.js';
import { readJsonCached, invalidateJsonCache, writeJsonAtomic } from '../safe-json.js';
import { buildPurchasePriceIndex, estimateRowPurchaseCost, resetPurchasePriceCache } from './purchase-prices.js';
import { readMasterConciliazioneMap, resolveEffectiveUnitPrice, roundPrice4 } from '../price-source.js';
import { readPillarStore, writePillarStore } from '../genesy-hub-store.js';
import { parseCourtesyInvoicePdf, parseFatturaPaXml } from '../nc/invoice-pdf-parser.js';

const GIOBBY_AUTH_URL = 'https://auth.giobby.com/auth/realms/api-server/protocol/openid-connect/token';
const GIOBBY_ENDPOINT_URL = 'https://app.giobby.com/GiobbyApiLogin/v1/endpoint';
const DEFAULT_API_BASE = 'https://app.giobby.com/GiobbyApi00554/v1/';
const DISK_CACHE_PATH = path.join(APP_ROOT, 'data', 'giobby_live_cache.json');

const sessions = new Map();
const listCache = new Map();
const pendingDiskLists = new Map();
const LIST_CACHE_TTL_MS = 1 * 60 * 60 * 1000;
let diskCacheLoaded = false;
let diskCacheLoadPromise = null;
let diskPersistTimer = null;
let diskPersistInFlight = Promise.resolve();
const INVENTORY_REFRESH_INFLIGHT = new Map();

async function ensureDiskCacheLoaded() {
  if (diskCacheLoaded) return;
  if (diskCacheLoadPromise) return diskCacheLoadPromise;
  diskCacheLoadPromise = (async () => {
    try {
      const content = await fs.promises.readFile(DISK_CACHE_PATH, 'utf8');
      const raw = JSON.parse(content);
      if (raw?.inventory && typeof raw.inventory === 'object') {
        for (const [k, v] of Object.entries(raw.inventory)) {
          if (v && Array.isArray(v.items) && !INVENTORY_CACHE.has(k)) INVENTORY_CACHE.set(k, v);
        }
      }
    } catch {
      // ignore missing or corrupt cache
    } finally {
      diskCacheLoaded = true;
    }
  })();
  return diskCacheLoadPromise;
}

async function readDiskListEntry(key) {
  try {
    const content = await fs.promises.readFile(DISK_CACHE_PATH, 'utf8');
    const raw = JSON.parse(content);
    const v = raw?.lists?.[key];
    return v && Array.isArray(v.items) ? v : null;
  } catch {
    return null;
  }
}

function persistDiskCache() {
  if (diskPersistTimer) clearTimeout(diskPersistTimer);
  diskPersistTimer = setTimeout(() => {
    diskPersistTimer = null;
    diskPersistInFlight = diskPersistInFlight.then(async () => {
      try {
        const dir = path.dirname(DISK_CACHE_PATH);
        await fs.promises.mkdir(dir, { recursive: true });
        let prevLists = {};
        try {
          const prevRaw = JSON.parse(await fs.promises.readFile(DISK_CACHE_PATH, 'utf8'));
          if (prevRaw?.lists && typeof prevRaw.lists === 'object') prevLists = prevRaw.lists;
        } catch {}
        for (const [k, v] of pendingDiskLists.entries()) prevLists[k] = v;
        pendingDiskLists.clear();
        for (const [k, v] of listCache.entries()) prevLists[k] = v;
        const out = {
          updatedAt: new Date().toISOString(),
          lists: prevLists,
          inventory: Object.fromEntries(INVENTORY_CACHE.entries())
        };
        await fs.promises.writeFile(DISK_CACHE_PATH, JSON.stringify(out), 'utf8');
        invalidateJsonCache(DISK_CACHE_PATH);
      } catch {
        // non-fatal
      }
    });
  }, 500);
}

function getSedeCredentials(sede = 'romagna', config = {}) {
  const s = String(sede || 'romagna').toLowerCase();
  if (s === 'bologna' || s === 'bo') {
    return {
      sede: 'bologna',
      cid: config.GIOBBY_BO_CID || '',
      clientId: config.GIOBBY_BO_CLIENT_ID || '',
      username: config.GIOBBY_BO_USER || '',
      password: config.GIOBBY_BO_PASSWORD || ''
    };
  }
  return {
    sede: 'romagna',
    cid: config.GIOBBY_CID || config.GIOBBY_RO_CID || '',
    clientId: config.GIOBBY_CLIENT_ID || config.GIOBBY_RO_CLIENT_ID || '',
    username: config.GIOBBY_USER || config.GIOBBY_RO_USERNAME || '',
    password: config.GIOBBY_PASSWORD || config.GIOBBY_RO_PASSWORD || ''
  };
}

export function getGiobbyLiveStatus(config = {}) {
  const ro = getSedeCredentials('romagna', config);
  const bo = getSedeCredentials('bologna', config);
  return {
    romagnaConfigured: Boolean(ro.clientId && ro.username && ro.password && ro.cid),
    bolognaConfigured: Boolean(bo.clientId && bo.username && bo.password && bo.cid)
  };
}

function decodeJwtPayload(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

async function requestGiobbyToken(formParams) {
  const authRes = await fetch(GIOBBY_AUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(formParams).toString(),
    signal: AbortSignal.timeout(20000)
  });
  if (!authRes.ok) {
    const errTxt = await authRes.text().catch(() => '');
    return { ok: false, status: authRes.status, errTxt };
  }
  const authData = await authRes.json();
  return { ok: true, data: authData };
}

async function authenticateGiobby(sede, config) {
  const creds = getSedeCredentials(sede, config);
  if (!creds.clientId || !creds.username || !creds.password || !creds.cid) {
    throw new Error(`Credenziali Giobby non configurate per la sede ${creds.sede}.`);
  }

  const cached = sessions.get(creds.sede);
  if (cached && cached.token && Date.now() < (cached.expiresAt || 0)) {
    return cached;
  }

  let authResult = null;
  if (cached && cached.refreshToken) {
    authResult = await requestGiobbyToken({
      grant_type: 'refresh_token',
      refresh_token: cached.refreshToken,
      client_id: creds.clientId
    });
  }

  if (!authResult || !authResult.ok) {
    authResult = await requestGiobbyToken({
      grant_type: 'password',
      client_id: creds.clientId,
      username: creds.username,
      password: creds.password,
      cid: creds.cid
    });
  }

  if (!authResult.ok) {
    throw new Error(`Autenticazione Giobby (${creds.sede}) fallita: HTTP ${authResult.status} ${authResult.errTxt.slice(0, 120)}`);
  }

  const authData = authResult.data;
  const token = authData.access_token;
  if (!token) throw new Error('Token Giobby mancante nella risposta OAuth.');

  const jwtPayload = decodeJwtPayload(token);
  const idCompany = jwtPayload?.idCompany || creds.cid;

  let apiBase = DEFAULT_API_BASE;
  try {
    const epRes = await fetch(`${GIOBBY_ENDPOINT_URL}?idCompany=${encodeURIComponent(idCompany)}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Giobby-Realm': 'api-server'
      },
      signal: AbortSignal.timeout(15000)
    });
    if (epRes.ok) {
      const epData = await epRes.json();
      const discovered = epData.GiobbyApiURL || epData.endpoint || epData.apiUrl || epData.url;
      if (discovered) {
        apiBase = discovered.endsWith('/') ? discovered : `${discovered}/`;
      }
    }
  } catch {
    // fallback to DEFAULT_API_BASE
  }

  const expiresInSec = Number(authData.expires_in) || 300;
  const expiresAt = Date.now() + Math.max(expiresInSec - 30, 30) * 1000;
  const session = {
    token,
    refreshToken: authData.refresh_token || '',
    apiBase,
    idCompany,
    obtainedAt: Date.now(),
    expiresAt
  };
  sessions.set(creds.sede, session);
  return session;
}

export async function fetchGiobbySwaggerCatalog(sede = 'romagna', config = {}) {
  const session = await authenticateGiobby(sede, config);
  const urls = [
    'https://app.giobby.com/GiobbyApi00554/swagger/swagger.json',
    `${session.apiBase}swagger.json`
  ];
  let lastStatus = 0;
  for (const url of urls) {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${session.token}`,
        'X-Giobby-Realm': 'api-server'
      },
      signal: AbortSignal.timeout(25000)
    });
    if (res.ok) return await res.json();
    lastStatus = res.status;
  }
  throw new Error(`Impossibile scaricare swagger.json da Giobby: HTTP ${lastStatus}`);
}

const DOC_TYPE_ENDPOINTS = {
  OC: 'sales/orders',
  OF: 'purchases/orders',
  EM: 'purchases/goodsreceipt',
  DDT: 'sales/goodsissue',
  FTV: 'sales/invoices',
  FTA: 'purchases/invoices',
  NCA: 'purchases/invoices',
  'PARC-FORN': 'purchases/invoices'
};

const DOC_DETAIL_PATH = {
  OC: (id) => `sales/${id}/orders`,
  OF: (id) => `purchases/${id}/orders`,
  EM: (id) => `purchases/${id}/goodsreceipt`,
  DDT: (id) => `sales/${id}/goodsissue`,
  FTV: (id) => `sales/${id}/invoices`,
  FTA: (id) => `purchases/${id}/invoices`,
  NCA: (id) => `purchases/${id}/invoices`,
  'PARC-FORN': (id) => `purchases/${id}/invoices`
};
const docDetailCache = new Map();

function unwrapList(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const key of ['documentsHeaders', 'documents', 'productsGroups', 'products', 'contacts', 'rows', 'items', 'data', 'results']) {
    if (Array.isArray(data[key])) return data[key];
  }
  return [];
}

export async function fetchGiobbyListCached(dt, sede, config, maxDocs = 10000, { skipDiskPersist = false, skipMemCache = false, minDocDate = '' } = {}) {
  if (!skipMemCache) await ensureDiskCacheLoaded();
  const endpoint = DOC_TYPE_ENDPOINTS[dt] || 'purchases/orders';
  const key = `${sede}:${dt}`;
  let cached = !skipMemCache ? listCache.get(key) : null;
  if (!cached && !skipMemCache) {
    const fromDisk = await readDiskListEntry(key);
    if (fromDisk && (Date.now() - fromDisk.ts) < LIST_CACHE_TTL_MS) {
      cached = fromDisk;
    }
  }
  if (cached && (Date.now() - cached.ts) < LIST_CACHE_TTL_MS && ((cached.maxDocs || 600) >= maxDocs || cached.items.length < 600)) {
    return { endpoint, items: cached.items };
  }

  const session = await authenticateGiobby(sede, config);
  const items = [];
  const seenIds = new Set();
  for (let offset = 0; offset < maxDocs; offset += 100) {
    const url = `${session.apiBase}${endpoint}?offset=${offset}&maxResults=100`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${session.token}`,
        'X-Giobby-Realm': 'api-server',
        Accept: 'application/json',
        ...(skipMemCache ? { Connection: 'close' } : {})
      },
      signal: AbortSignal.timeout(25000)
    });

    if (!res.ok) {
      if (offset === 0) {
        throw new Error(`Errore API Giobby (${endpoint}): HTTP ${res.status}`);
      }
      break;
    }

    const raw = await res.json();
    const page = unwrapList(raw);
    for (const row of page) {
      const rid = row?.id ?? row?.documentId;
      if (rid != null) {
        const sk = String(rid);
        if (seenIds.has(sk)) continue;
        seenIds.add(sk);
      }
      if (minDocDate) {
        const rawDt = row?.docDate ?? row?.documentDate ?? row?.date;
        const dtStr = typeof rawDt === 'number'
          ? new Date(rawDt).toISOString().slice(0, 10)
          : String(rawDt || '').slice(0, 10);
        if (dtStr && dtStr < minDocDate) continue;
      }
      items.push(row);
    }
    if (page.length < 100) break;
  }

  const entry = { ts: Date.now(), maxDocs, items };
  if (!skipMemCache) {
    if (listCache.size >= 1) listCache.clear();
    listCache.set(key, entry);
  }
  if (!skipDiskPersist) {
    pendingDiskLists.set(key, entry);
    persistDiskCache();
  }
  return { endpoint, items };
}

export async function fetchGiobbyDocsRaw(dt, sede = 'romagna', config, maxDocs = 10000, opts = {}) {
  return fetchGiobbyListCached(String(dt || 'FTA').toUpperCase(), sede, config, maxDocs, opts);
}

export async function fetchGiobbyDocDetail(docType, giobbyId, sede = 'romagna', config = {}) {
  const dt = String(docType || '').toUpperCase().trim();
  const idMatch = String(giobbyId || '').trim().match(/(\d+)$/);
  if (!idMatch || !DOC_DETAIL_PATH[dt]) return null;
  const rawId = idMatch[1];
  const cacheKey = `${sede}:${dt}:${rawId}`;
  const cached = docDetailCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < LIST_CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    const session = await authenticateGiobby(sede, config);
    const url = `${session.apiBase}${DOC_DETAIL_PATH[dt](rawId)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${session.token}`,
        'X-Giobby-Realm': 'api-server',
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) return null;
    const j = await res.json();
    const doc = j?.document || j;
    const rows = Array.isArray(doc?.rows) ? doc.rows : (Array.isArray(doc?.documentRows) ? doc.documentRows : []);
    const rowSum = rows.reduce((sum, r) => {
      const rt = Number(r?.totalAmount ?? r?.total ?? r?.netAmount ?? r?.amount ?? 0);
      if (rt > 0) return sum + rt;
      const q = Number(r?.quantity ?? r?.qty ?? 0);
      const p = Number(r?.price ?? r?.unitPrice ?? r?.netPrice ?? 0);
      return sum + (q > 0 && p > 0 ? q * p : 0);
    }, 0);
    const headerTotal = Number(doc?.totalAmount ?? doc?.grossAmount ?? doc?.total ?? doc?.totaleDocumento ?? doc?.netAmount ?? doc?.taxableAmount ?? 0) || 0;
    const total = round2(headerTotal > 0 ? headerTotal : rowSum);
    const netTotal = round2(Number(doc?.taxableAmount ?? doc?.netAmount ?? doc?.imponibile ?? rowSum) || 0);
    const out = {
      id: rawId,
      type: dt,
      total,
      total_net: netTotal > 0 ? netTotal : null,
      rows: rows.map(r => ({
        code: r?.itemCode || r?.code || r?.articleCode || '',
        description: r?.description || '',
        qty: r?.quantity ?? r?.qty ?? null,
        um: r?.um || r?.unitOfMeasure || '',
        price: Number(r?.price ?? r?.unitPrice ?? r?.netPrice ?? 0) || 0,
        total: Number(r?.totalAmount ?? r?.total ?? r?.netAmount ?? 0) || 0
      }))
    };
    docDetailCache.set(cacheKey, { ts: Date.now(), data: out });
    return out;
  } catch {
    return null;
  }
}

export async function enrichDocsWithGiobbyDetailTotals(docs = [], sede = 'romagna', config = {}, maxFetch = 10, { refreshOrderRows = false } = {}) {
  const candidates = (docs || []).filter(d => {
    const t = String(d.type || d.doc_type || '').toUpperCase();
    const tot = Number(d.total ?? d.total_amount ?? 0);
    const gid = d.giobby_id || d.id;
    if (!gid) return false;
    if (refreshOrderRows && (t === 'OC' || t === 'OF')) return true;
    return ['OC', 'OF', 'EM', 'DDT'].includes(t) && tot === 0;
  }).slice(0, maxFetch);

  if (candidates.length === 0) return docs;

  await Promise.all(candidates.map(async (d) => {
    const dt = String(d.type || d.doc_type || '').toUpperCase();
    const detail = await fetchGiobbyDocDetail(dt, d.giobby_id || d.id, sede, config);
    if (!detail) return;
    if (detail.total > 0) {
      d.total = detail.total;
      if (d.total_amount !== undefined) d.total_amount = detail.total;
    }
    if (detail.total_net != null) d.total_net = detail.total_net;
    if (Array.isArray(detail.rows) && detail.rows.length > 0 && (refreshOrderRows || !d.rows || d.rows.length === 0 || d.rows.every(r => !r.price && !r.total))) {
      d.rows = detail.rows.slice(0, 25);
    }
  }));

  return docs;
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function formatGiobbyDate(val) {
  if (val == null || val === '') return null;
  if (typeof val === 'number' && Number.isFinite(val)) {
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  const s = String(val).trim();
  if (/^\d{10,13}$/.test(s)) {
    const d = new Date(Number(s));
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  return s.slice(0, 10);
}

export function buildGiobbyDocUrl(docType, rawId, docTypeId = null) {
  const baseUrl = 'https://app.giobby.com';
  const idMatch = String(rawId || '').trim().match(/(\d+)$/);
  if (!idMatch) return '';
  const gid = encodeURIComponent(idMatch[1]);
  const ftvType = docTypeId || 10;
  const ftaType = docTypeId || 8;
  const templates = {
    OC: `${baseUrl}/Giobby00554/company/Order.xhtml?id=${gid}&ftrID=odv_v`,
    OF: `${baseUrl}/Giobby00554/company/Order.xhtml?id=${gid}&ftrID=oda_v`,
    EM: `${baseUrl}/Giobby00554/company/GoodsReceiptIssue.xhtml?iddocumenttype=&id=${gid}&ftrID=g_receipt_v`,
    DDT: `${baseUrl}/Giobby00554/company/GoodsReceiptIssue.xhtml?iddocumenttype=&id=${gid}&ftrID=g_issue_v`,
    FTV: `${baseUrl}/Giobby00554/company/Invoice.xhtml?iddocumenttype=${ftvType}&id=${gid}&ftrID=c_inv_2_v`,
    FTA: `${baseUrl}/Giobby00554/company/Invoice.xhtml?iddocumenttype=${ftaType}&id=${gid}&ftrID=v_inv_2_v`
  };
  return templates[String(docType || '').toUpperCase()] || '';
}

function loadFtaRefsCacheMap() {
  try {
    const cachePath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
    if (!fs.existsSync(cachePath)) return {};
    return readJsonCached(cachePath) || {};
  } catch {
    return {};
  }
}

export function parseFtaRowSegments(entry = {}) {
  const details = Array.isArray(entry.rowDetails) ? entry.rowDetails : null;
  const rows = details
    ? details.map(r => {
        const q = r.q ?? r.qty ?? null;
        const p = r.p ?? r.price ?? null;
        const computedT = (q != null && p != null && Number(q) !== 0 && Number(p) !== 0)
          ? round2(Number(q) * Number(p))
          : null;
        return {
          description: String(r.d || r.description || '').trim(),
          qty: q,
          price: p,
          total: r.t ?? r.total ?? computedT,
          uom: String(r.u || r.uom || '').trim()
        };
      })
    : String(entry.rowText || '')
        .split('|')
        .map(s => ({ description: s.trim(), qty: null, price: null, total: null, uom: '' }))
        .filter(r => r.description);

  const segments = [];
  let cur = { ddt_number: '', ddt_date: '', rif: '', products: [] };
  const flush = () => {
    if (cur.ddt_number || cur.rif || cur.products.length > 0) {
      segments.push(cur);
    }
    cur = { ddt_number: '', ddt_date: '', rif: '', products: [] };
  };

  for (const r of rows) {
    const desc = r.description;
    if (!desc) continue;
    const ddtMatch = desc.match(/(?:d\.?d\.?t\.?|bolla)\s*(?:n\.?|nr\.?)?\s*(\d{1,6})(?:\s+(?:del\s+)?(\d{2}[./-]\d{2}[./-]\d{2,4}))?/i);
    if (ddtMatch && (Number(r.qty) || 0) === 0 && (Number(r.total) || 0) === 0) {
      if (cur.products.length > 0 || cur.rif || cur.ddt_number) flush();
      cur.ddt_number = ddtMatch[1];
      cur.ddt_date = ddtMatch[2] || '';
      continue;
    }
    const rifMatch = desc.match(/^rif\.?\s*[:\-]?\s*(.+)$/i);
    if (rifMatch && (Number(r.qty) || 0) === 0 && (Number(r.total) || 0) === 0) {
      if (cur.products.length > 0 || cur.rif) {
        const keepDdt = cur.ddt_number;
        const keepDate = cur.ddt_date;
        flush();
        cur.ddt_number = keepDdt;
        cur.ddt_date = keepDate;
      }
      cur.rif = rifMatch[1].trim();
      continue;
    }
    if (/^(spese bancarie|contributo ambientale|contributo piccole|bollo)/i.test(desc)) continue;
    cur.products.push({
      description: desc,
      qty: r.qty,
      price: r.price,
      total: r.total,
      uom: r.uom
    });
  }
  flush();
  return segments;
}

export function matchFtaSegmentsForQuery(entry = {}, terms = []) {
  const segments = parseFtaRowSegments(entry);
  if (!terms || terms.length === 0) return segments.slice(0, 8);
  return segments.filter(seg => {
    const segTxt = [
      seg.ddt_number,
      seg.ddt_date,
      seg.rif,
      ...seg.products.map(p => p.description)
    ].filter(Boolean).join(' ').toLowerCase();
    return terms.some(t => segTxt.includes(String(t).toLowerCase()));
  });
}

export function findFtaForEmDocs(emDocs = []) {
  const ftaMap = loadFtaRefsCacheMap();
  const entries = Object.values(ftaMap);
  if (entries.length === 0 || !Array.isArray(emDocs) || emDocs.length === 0) return [];

  const matches = [];
  const seen = new Set();
  for (const em of emDocs) {
    const num = String(em.num || em.doc_number || em.number || '').trim();
    const sup = String(em.contact || em.contact_name || '').toLowerCase().trim();
    const supWords = sup.split(/\s+/).filter(w => w.length >= 4 && !/^(s\.?r\.?l\.?|s\.?n\.?c\.?|s\.?p\.?a\.?|s\.?a\.?s\.?)$/i.test(w));
    if (!num) continue;

    for (const f of entries) {
      const fSup = String(f.supplier || '').toLowerCase();
      if (supWords.length > 0 && !supWords.some(w => fSup.includes(w))) continue;
      const segs = parseFtaRowSegments(f);
      const matchedSegs = segs.filter(s => String(s.ddt_number || '').trim() === num);
      if (matchedSegs.length === 0) continue;
      const key = `${f.id}::${num}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({
        em_number: num,
        fta_id: f.id,
        fta_number: f.docNumber,
        fta_date: f.docDate,
        supplier: f.supplier,
        fta_total: f.total,
        giobby_url: buildGiobbyDocUrl('FTA', f.id, f.idDocumentType || null),
        matched_segments: matchedSegs
      });
    }
  }
  return matches;
}

function mapGiobbyDocSummary(d, dt, ftaCacheEntry = null, matchTerms = []) {
  const total = d.totalAmount ?? d.total ?? d.totaleDocumento ?? null;
  const paymentTotal = d.paymentTotal != null ? round2(d.paymentTotal) : null;
  const remaining = (total != null && paymentTotal != null)
    ? round2(Math.max(0, Number(total) - Number(paymentTotal)))
    : null;
  const rawId = d.id || d.documentId;
  const origType = String(d.docTypeDescShort || dt).trim().toUpperCase();
  const base = {
    id: rawId,
    type: origType,
    doc_type_short: origType,
    id_document_type: d.idDocumentType ?? null,
    giobby_url: buildGiobbyDocUrl(dt, rawId, d.idDocumentType || null),
    number: d.number || d.docNumber || d.documentNumber || d.numDoc,
    date: formatGiobbyDate(d.date || d.docDate || d.documentDate || d.dataDoc),
    reference: d.reference || d.yourReference || d.riferimento || ftaCacheEntry?.reference || '',
    contact: d.contactName || d.customerName || d.supplierName || d.companyName || d.ragioneSociale || ftaCacheEntry?.supplier || '',
    status: d.status || d.state || d.docStatus || '',
    status_desc: d.docStatusDesc || '',
    total_net: d.taxableAmount || d.netAmount || d.imponibile || null,
    total: total != null ? round2(total) : null,
    payment_total: paymentTotal,
    remaining_amount: remaining,
    payment_date: formatGiobbyDate(d.paymentDate),
    payment_term: d.idPaymentTermDesc || ''
  };
  if (dt === 'FTA' && ftaCacheEntry) {
    const matchedSegs = matchFtaSegmentsForQuery(ftaCacheEntry, matchTerms);
    if (matchedSegs.length > 0) {
      base.matched_segments = matchedSegs;
    }
  }
  return base;
}

/**
 * Esegue una query in sola lettura (GET) sulle API live di Giobby.
 * Supporta: OC, OF, EM, DDT, FTV (fatture vendita), FTA (fatture acquisto).
 */
export async function queryGiobbyLive({ docType = 'OF', query = '', sede = 'romagna', limit = 15 } = {}, user, config) {
  if (user.role !== 'ADMIN' && !(user.authorizedSedi || ['romagna']).includes(sede.toLowerCase())) {
    return { ok: false, error: `Sede ${sede} non autorizzata per il tuo profilo.` };
  }

  const dt = String(docType || 'OF').toUpperCase();
  const { endpoint, items: rawItems } = await fetchGiobbyListCached(dt, sede, config, 10000);
  let items = rawItems;
  if (dt === 'NCA' || dt === 'PARC-FORN') {
    items = items.filter(doc => String(doc.docTypeDescShort || '').trim().toUpperCase() === dt);
  }

  if (user.role !== 'ADMIN') {
    const agent = String(user.user || '').toLowerCase();
    items = items.filter(doc => JSON.stringify(doc).toLowerCase().includes(agent));
  }

  const ftaRefsMap = dt === 'FTA' ? loadFtaRefsCacheMap() : {};
  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  if (terms.length > 0) {
    items = items.filter(doc => {
      const ftaExtra = dt === 'FTA' ? ftaRefsMap[String(doc.id || doc.documentId)] : null;
      const headerTxt = [
        doc.number, doc.docNumber, doc.documentNumber, doc.numDoc,
        doc.reference, doc.yourReference, doc.riferimento,
        doc.contactName, doc.customerName, doc.supplierName, doc.companyName, doc.ragioneSociale,
        doc.note, doc.notes
      ].filter(Boolean).join(' ');
      const txt = `${headerTxt} ${ftaExtra ? `${ftaExtra.reference || ''} ${ftaExtra.note || ''} ${ftaExtra.rowText || ''}` : ''}`.toLowerCase();
      return terms.every(t => txt.includes(t));
    });
  }

  const max = Math.min(Math.max(Number(limit) || 50, 1), 200);
  return {
    ok: true,
    source: `Giobby Live API (${sede} / ${endpoint})`,
    doc_type: dt,
    total_matched: items.length,
    documents: items.slice(0, max).map(d => {
      const ftaExtra = dt === 'FTA' ? ftaRefsMap[String(d.id || d.documentId)] : null;
      return mapGiobbyDocSummary(d, dt, ftaExtra, terms);
    })
  };
}

const GIOBBY_AGENT_NAMES = {
  1: 'Fagioli Daniel',
  7: 'Russo Francesco',
  8: 'Lolla Beatrice',
  12: 'Monti Giacomo',
  14: 'Russo Edoardo',
  15: 'Gallon Marco',
  16: 'Fagioli Daniel',
  19: 'Mondello Filippo'
};

const CLOSED_OF_STATUSES = new Set([
  'GOOD_RECEIVED',
  'GOOD_PARTIAL_RECEIVED',
  'COMPLETED_ORDER',
  'INVOICED',
  'GOOD_RETURN',
  'PARTIAL_GOOD_RETURN',
  'CLOSED_STATUS',
  'EVADED_STATUS'
]);

function normalizeTextKey(val) {
  return String(val || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function parseRefClientAndCode(reference = '') {
  const ref = String(reference || '').trim();
  if (!ref) return { client: '', code: '' };
  const dashMatch = ref.match(/^(.*?)\s*-\s*([A-Z0-9]{4})\s*$/i);
  if (dashMatch) {
    return { client: dashMatch[1].trim(), code: dashMatch[2].toUpperCase() };
  }
  const codeMatch = ref.match(/\b([A-Z0-9]{4})\b/i);
  if (codeMatch && /[A-Z]/i.test(codeMatch[1]) && /\d/.test(codeMatch[1])) {
    const code = codeMatch[1].toUpperCase();
    const client = ref.replace(codeMatch[0], '').replace(/^[\s-]+|[\s-]+$/g, '').trim();
    return { client, code };
  }
  return { client: ref, code: '' };
}

function hasStoricoKey(storicoKeys, ...candidates) {
  if (!storicoKeys) return false;
  const isSet = typeof storicoKeys.has === 'function';
  for (const raw of candidates) {
    const k = String(raw || '').toLowerCase().trim();
    if (!k || k === '-') continue;
    if (isSet) {
      if (storicoKeys.has(k)) return true;
    } else if (storicoKeys.codes?.has(k) || storicoKeys.ids?.has(k)) {
      return true;
    }
  }
  return false;
}

/**
 * Restituisce gli Ordini a Fornitore (OF / ODA) attivi che NON hanno ancora una relativa Entrata Merci (EM),
 * arricchendoli con Fornitore, Commessa, Cliente e Agente che ha compilato l'OC della commessa.
 */
export async function listOpenOfWithoutEm(
  { sede = '', query = '', destinazione = '', includeStorico = false, storicoKeys = null, saldoCodes = null, limit = 100, cruscottoStore = null } = {},
  user = {},
  config = {}
) {
  const allowedSedi = user.role === 'ADMIN'
    ? ['romagna', 'bologna']
    : (Array.isArray(user.authorizedSedi) && user.authorizedSedi.length > 0 ? user.authorizedSedi.map(s => String(s).toLowerCase()) : ['romagna']);

  const reqSede = String(sede || '').toLowerCase().trim();
  if (reqSede) {
    if (!allowedSedi.includes(reqSede)) {
      return { ok: false, error: `Sede ${reqSede} non autorizzata per il tuo profilo.` };
    }
  }
  const targetSedi = reqSede ? [reqSede] : allowedSedi;

  const commessaByCode = new Map();
  const commessaByClient = new Map();
  const commessaByOfKey = new Map();
  const storeEmEvadedNums = new Set();
  const storeEmByRef = new Map();
  const storeOfById = new Map();
  const storeOfByNum = new Map();

  if (cruscottoStore) {
    for (const cm of (cruscottoStore.commesse || [])) {
      const code = String(cm.quote_code || '').toUpperCase().trim();
      if (code) commessaByCode.set(code, cm);
      const clientKey = normalizeTextKey(cm.client_name);
      if (clientKey && !commessaByClient.has(clientKey)) commessaByClient.set(clientKey, cm);
      const sortedClientKey = buildOrderIndependentClientKey(cm.client_name);
      if (sortedClientKey && !commessaByClient.has(sortedClientKey)) commessaByClient.set(sortedClientKey, cm);
      for (const al of (cm.client_aliases || [])) {
        const ak = buildOrderIndependentClientKey(al);
        if (ak && !commessaByClient.has(ak)) commessaByClient.set(ak, cm);
      }
      for (const d of (cm.docs || [])) {
        if (String(d.doc_type || '').toUpperCase() === 'OF') {
          if (d.doc_number) commessaByOfKey.set(`NUM:${String(d.doc_number).trim()}`, cm);
          if (d.id) commessaByOfKey.set(`ID:${String(d.id)}`, cm);
        }
      }
    }
    for (const d of (cruscottoStore.giobbyDocs || [])) {
      const dtUpper = String(d.doc_type || '').toUpperCase();
      if (dtUpper === 'OF') {
        if (d.id) storeOfById.set(String(d.id), d);
        if (d.doc_number) storeOfByNum.set(`${String(d.sede_code || '').toLowerCase()}::${String(d.doc_number).trim()}`, d);
        continue;
      }
      if (dtUpper !== 'EM') continue;
      const eRef = normalizeTextKey(d.reference);
      const eSup = normalizeTextKey(d.contact_name);
      const eMs = d.doc_date ? new Date(d.doc_date).getTime() : 0;
      if (eRef.length >= 5) {
        if (!storeEmByRef.has(eRef)) storeEmByRef.set(eRef, []);
        storeEmByRef.get(eRef).push({ supplier: eSup, dateMs: Number.isNaN(eMs) ? 0 : eMs });
      }
      for (const r of (d.rows || [])) {
        const desc = String(r.description || '');
        const m = desc.match(/(?:oda|of)\s*(?:n\.|nr\.?|#)?\s*(\d+)/i);
        if (m) storeEmEvadedNums.add(m[1]);
      }
    }
  }

  const results = [];
  const sedeSources = [];

  for (const s of targetSedi) {
    let ofItems = [];
    let emItems = [];
    let ocItems = [];
    try {
      const ofRes = await fetchGiobbyListCached('OF', s, config, 10000);
      ofItems = ofRes.items || [];
      sedeSources.push(`${s}: ${ofRes.endpoint}`);
    } catch {
      continue;
    }
    try {
      const emRes = await fetchGiobbyListCached('EM', s, config, 10000);
      emItems = emRes.items || [];
    } catch {}
    try {
      const ocRes = await fetchGiobbyListCached('OC', s, config, 10000);
      ocItems = ocRes.items || [];
    } catch {}

    const liveEmEvadedNums = new Set();
    const emsByCommKey = new Map();
    const emPoolByCommSup = new Map();
    for (const em of emItems) {
      const emTxt = [em.reference, em.note, em.internalNote, em.docDescription].filter(Boolean).join(' ');
      const m = emTxt.match(/(?:oda|of)\s*(?:n\.|nr\.?|#)?\s*(\d+)/i);
      if (m) liveEmEvadedNums.add(m[1]);
      const parsedEm = parseRefClientAndCode(em.reference || em.note || '');
      const eRef = normalizeTextKey(em.reference);
      const commKey = parsedEm.code ? `CODE:${parsedEm.code.toUpperCase()}` : (eRef.length >= 5 ? `REF:${eRef}` : '');
      const eSup = normalizeTextKey(em.companyName || em.supplierName);
      const eMs = Number(em.docDate) || 0;
      const emRawId = em.id || em.documentId;
      const emSummary = {
        id: emRawId,
        number: String(em.docNumber || em.number || '-').trim(),
        date: formatGiobbyDate(em.docDate),
        date_ms: eMs,
        fornitore: String(em.companyName || em.supplierName || '-').trim(),
        sup_norm: eSup,
        giobby_url: buildGiobbyDocUrl('EM', emRawId, em.idDocumentType || null),
        consumed: false
      };
      if (commKey) {
        if (!emsByCommKey.has(commKey)) emsByCommKey.set(commKey, []);
        emsByCommKey.get(commKey).push(emSummary);
        if (eSup) {
          const poolKey = `${commKey}::${eSup}`;
          if (!emPoolByCommSup.has(poolKey)) emPoolByCommSup.set(poolKey, []);
          emPoolByCommSup.get(poolKey).push(emSummary);
        }
      }
    }

    const ocByCode = new Map();
    const ocByClient = new Map();
    for (const oc of ocItems) {
      const parsed = parseRefClientAndCode(oc.reference);
      if (parsed.code && !ocByCode.has(parsed.code)) ocByCode.set(parsed.code, oc);
      const ocNumKey = oc.docNumber ? `OC-${String(oc.docNumber).trim()}` : '';
      if (ocNumKey && !ocByCode.has(ocNumKey)) ocByCode.set(ocNumKey, oc);
      const cNorm = normalizeTextKey(oc.companyName || oc.customerName || parsed.client);
      if (cNorm && !ocByClient.has(cNorm)) ocByClient.set(cNorm, oc);
    }

    // Indicizza tutti gli OF per commessa per gestire commesse multi-OF e consumo 1-a-1 delle EM
    const allOfsByCommKey = new Map();
    const parsedOfEntries = ofItems.map(d => {
      const status = String(d.docStatus || '').toUpperCase().trim();
      const docNum = String(d.docNumber || d.number || '').trim();
      const parsedRef = parseRefClientAndCode(d.reference || d.note || d.internalNote || '');
      const rawId = d.id || d.documentId;
      const cm =
        commessaByOfKey.get(`ID:${String(rawId)}`) ||
        (docNum ? commessaByOfKey.get(`NUM:${docNum}`) : null) ||
        (parsedRef.code ? commessaByCode.get(parsedRef.code) : null) ||
        (parsedRef.client ? commessaByClient.get(normalizeTextKey(parsedRef.client)) : null) ||
        null;
      const commessaCode = cm?.quote_code || parsedRef.code || '-';
      const refNorm = normalizeTextKey(d.reference);
      const commKey = commessaCode !== '-'
        ? `CODE:${commessaCode.toUpperCase()}`
        : (refNorm.length >= 5 ? `REF:${refNorm}` : '');
      const supNorm = normalizeTextKey(d.companyName || d.supplierName);
      const ofMs = Number(d.docDate) || 0;
      const isClosedOrExplicit =
        CLOSED_OF_STATUSES.has(status) ||
        (docNum && (liveEmEvadedNums.has(docNum) || storeEmEvadedNums.has(docNum)));
      const entry = { d, status, docNum, parsedRef, rawId, cm, commessaCode, refNorm, commKey, supNorm, ofMs, isClosedOrExplicit };
      if (commKey) {
        if (!allOfsByCommKey.has(commKey)) allOfsByCommKey.set(commKey, []);
        allOfsByCommKey.get(commKey).push({
          number: docNum || '-',
          status,
          status_desc: String(d.docStatusDesc || d.docStatus || '-').trim(),
          fornitore: String(d.companyName || d.supplierName || '-').trim(),
          has_em: isClosedOrExplicit
        });
      }
      return entry;
    });

    // Passata 1: gli OF già chiusi/ricevuti o citati esplicitamente consumano 1 EM ciascuno
    for (const entry of parsedOfEntries) {
      if (!entry.isClosedOrExplicit || !entry.commKey || !entry.supNorm) continue;
      const pool = emPoolByCommSup.get(`${entry.commKey}::${entry.supNorm}`) || [];
      const matchEm = pool.find(e => !e.consumed && (!entry.ofMs || !e.date_ms || e.date_ms >= entry.ofMs));
      if (matchEm) matchEm.consumed = true;
    }

    // Passata 2: verifica gli OF aperti residui; consuma un'eventuale EM non ancora abbinata
    for (const entry of parsedOfEntries) {
      if (entry.isClosedOrExplicit) continue;
      const { d, status, docNum, parsedRef, rawId, cm, commessaCode, refNorm, commKey, supNorm, ofMs } = entry;

      if (!includeStorico) {
        const cmStatus = String(cm?.operational_status || '').toLowerCase().trim();
        const isHistory = cmStatus === 'history' || cmStatus === 'archived';
        const codeLow = commessaCode !== '-' ? commessaCode.toLowerCase().trim() : '';
        const idLow = cm?.id ? String(cm.id).toLowerCase().trim() : '';
        const docKeyOda = docNum ? `oda-${docNum.toLowerCase()}` : '';
        const docKeyOf = docNum ? `of-${docNum.toLowerCase()}` : '';
        const inStoricoAi = hasStoricoKey(storicoKeys, codeLow, idLow, docKeyOda, docKeyOf);
        const hasSaldoFtv = Boolean(codeLow && saldoCodes?.has(codeLow));
        if (isHistory || inStoricoAi || hasSaldoFtv) continue;
      }

      if (commKey && supNorm) {
        const pool = emPoolByCommSup.get(`${commKey}::${supNorm}`) || [];
        const unconsumedEm = pool.find(e => !e.consumed && (!ofMs || !e.date_ms || e.date_ms >= ofMs));
        if (unconsumedEm) {
          unconsumedEm.consumed = true;
          continue;
        }
      }
      if (refNorm.length >= 5 && supNorm && !(commKey && allOfsByCommKey.get(commKey)?.length > 1)) {
        const storeEms = storeEmByRef.get(refNorm) || [];
        if (storeEms.some(em => (!em.supplier || em.supplier === supNorm) && (!ofMs || !em.dateMs || em.dateMs >= ofMs))) {
          continue;
        }
      }

      const cliente = cm?.client_name || parsedRef.client || '-';

      const oc =
        (commessaCode !== '-' ? ocByCode.get(commessaCode.toUpperCase()) : null) ||
        (parsedRef.code ? ocByCode.get(parsedRef.code) : null) ||
        (cliente !== '-' ? ocByClient.get(normalizeTextKey(cliente)) : null) ||
        null;

      const ocAgent = oc?.idUserAgent1 != null
        ? (GIOBBY_AGENT_NAMES[Number(oc.idUserAgent1)] || `Agente #${oc.idUserAgent1}`)
        : '';
      const commAgent = cm?.agent_name && cm.agent_name !== 'Pre-Genesy' ? cm.agent_name : '';
      const agente = commAgent || ocAgent || cm?.agent_name || '-';

      if (user.role !== 'ADMIN') {
        const me = String(user.user || '').toLowerCase().trim();
        const agLow = agente.toLowerCase();
        const rawLow = JSON.stringify(d).toLowerCase();
        if (!me || (!agLow.includes(me) && !me.includes(agLow) && !rawLow.includes(me))) continue;
      }

      const fornitore = String(d.companyName || d.supplierName || '-').trim();
      const statusDesc = String(d.docStatusDesc || d.docStatus || '-').trim();
      const total = d.totalAmount ?? d.taxableAmount ?? 0;
      const commAllOfs = commKey ? (allOfsByCommKey.get(commKey) || []) : [];
      const commEms = commKey ? (emsByCommKey.get(commKey) || []) : [];

      const refAndNote = `${d.reference || ''} ${d.note || ''} ${d.internalNote || ''}`;
      const isExplicitMag = /\b(magazzino|scorta|stock|conto\s*vendita|fornitore\/marca\s+etichetta)\b/i.test(refAndNote);
      const storeOfDoc = storeOfById.get(`DOC-OF-${rawId}`) || storeOfById.get(String(rawId)) || (docNum ? storeOfByNum.get(`${s}::${docNum}`) : null);
      const hasCommessaRowHint = (storeOfDoc?.rows || []).some(r =>
        /riferimento\s+a\s+odv|bancale/i.test(`${r.code || ''} ${r.description || ''}`)
      );
      const destLabel = isExplicitMag
        ? 'Magazzino'
        : (cm || commessaCode !== '-' || (cliente !== '-' && !isExplicitMag) || hasCommessaRowHint)
          ? 'Commessa'
          : 'Magazzino';

      results.push({
        id: rawId,
        sede: s.toUpperCase(),
        destinazione: destLabel,
        commessa: String(commessaCode || '-').toUpperCase(),
        cliente: String(cliente || '-').toUpperCase(),
        agente,
        type: String(d.docTypeDescShort || 'ODA').trim().toUpperCase(),
        number: docNum || '-',
        date: formatGiobbyDate(d.docDate),
        date_ms: ofMs,
        status,
        status_desc: statusDesc,
        total: round2(Number(total) || 0),
        fornitore,
        reference: d.reference || '',
        giobby_url: buildGiobbyDocUrl('OF', rawId, d.idDocumentType || null),
        commessa_of_count: commAllOfs.length || 1,
        commessa_all_ofs: commAllOfs,
        commessa_ems: commEms.map(e => ({
          number: e.number,
          date: e.date,
          fornitore: e.fornitore,
          giobby_url: e.giobby_url
        }))
      });
    }
  }

  const destFilter = String(destinazione || '').toLowerCase().trim();
  const destFiltered = destFilter === 'commessa' || destFilter === 'commesse'
    ? results.filter(r => r.destinazione === 'Commessa')
    : destFilter === 'magazzino'
      ? results.filter(r => r.destinazione === 'Magazzino')
      : results;

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const filtered = terms.length > 0
    ? destFiltered.filter(r => {
        const hay = `${r.destinazione} ${r.commessa} ${r.cliente} ${r.agente} ${r.fornitore} ${r.number} ${r.reference} ${r.status_desc} ${r.sede}`.toLowerCase();
        return terms.every(t => hay.includes(t));
      })
    : destFiltered;

  filtered.sort((a, b) => (b.date_ms || 0) - (a.date_ms || 0));

  const max = Math.min(Math.max(Number(limit) || 100, 1), 1000);
  const bySupplier = {};
  const byAgent = {};
  const byDestinazione = { Commessa: 0, Magazzino: 0 };
  for (const r of filtered) {
    bySupplier[r.fornitore] = (bySupplier[r.fornitore] || 0) + 1;
    byAgent[r.agente] = (byAgent[r.agente] || 0) + 1;
    byDestinazione[r.destinazione] = (byDestinazione[r.destinazione] || 0) + 1;
  }

  return {
    ok: true,
    source: `Giobby Live API (${sedeSources.join(', ') || 'cache'})`,
    total_matched: filtered.length,
    shown: Math.min(filtered.length, max),
    by_destinazione: byDestinazione,
    by_supplier: bySupplier,
    by_agent: byAgent,
    items: filtered.slice(0, max)
  };
}

function isNearCodeMatch(a = '', b = '') {
  const ca = String(a || '').toUpperCase().trim();
  const cb = String(b || '').toUpperCase().trim();
  if (ca.length !== 4 || cb.length !== 4 || ca === cb) return false;
  const diffs = [];
  for (let i = 0; i < 4; i++) {
    if (ca[i] !== cb[i]) diffs.push(i);
  }
  if (diffs.length === 1) return true;
  if (diffs.length === 2 && diffs[1] === diffs[0] + 1 && ca[diffs[0]] === cb[diffs[1]] && ca[diffs[1]] === cb[diffs[0]]) {
    return true;
  }
  return false;
}

function sameClientLoose(a = '', b = '') {
  const na = normalizeTextKey(a).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const nb = normalizeTextKey(b).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const ta = new Set(na.split(' ').filter(w => w.length >= 3));
  const tb = new Set(nb.split(' ').filter(w => w.length >= 3));
  if (ta.size === 0 || tb.size === 0) return false;
  let common = 0;
  for (const w of ta) if (tb.has(w)) common++;
  return common >= Math.min(ta.size, tb.size);
}

/**
 * Confronta gli ODV (OC) di Giobby Live con le commesse/ODV di Genesy (cruscottoStore)
 * individuando: ODV solo su Genesy, ODV solo su Giobby e discrepanze di cliente/agente/ID.
 */
export async function compareOdvGiobbyVsGenesy(
  { sede = '', tipo = '', includeStorico = false, storicoKeys = null, saldoCodes = null, query = '', limit = 150, cruscottoStore = null } = {},
  user = {},
  config = {}
) {
  const allowedSedi = user.role === 'ADMIN'
    ? ['romagna', 'bologna']
    : (Array.isArray(user.authorizedSedi) && user.authorizedSedi.length > 0 ? user.authorizedSedi.map(s => String(s).toLowerCase()) : ['romagna']);

  const reqSede = String(sede || '').toLowerCase().trim();
  if (reqSede && !allowedSedi.includes(reqSede)) {
    return { ok: false, error: `Sede ${reqSede} non autorizzata per il tuo profilo.` };
  }
  const targetSedi = reqSede ? [reqSede] : allowedSedi;

  const allCommesse = (cruscottoStore?.commesse || []).filter(c => !c.is_pre_genesy);
  const genesyDates = allCommesse.map(c => String(c.quote_date || '').slice(0, 10)).filter(Boolean).sort();
  const minGenesyDate = genesyDates[0] || '2026-01-01';
  const minGenesyMs = new Date(minGenesyDate).getTime() || 0;

  const discrepancies = [];
  const sedeSources = [];

  for (const s of targetSedi) {
    let ocItems = [];
    try {
      const ocRes = await fetchGiobbyListCached('OC', s, config, 10000);
      ocItems = ocRes.items || [];
      sedeSources.push(`${s}: ${ocRes.endpoint}`);
    } catch {
      continue;
    }

    const sedeCommesse = allCommesse.filter(c => {
      const cSede = String(c.sede_code || 'romagna').toLowerCase();
      if (cSede === s) return true;
      // Commesse BO- gestite su Giobby Romagna vanno trattate come Parquet Romagna
      return s === 'romagna' && cSede === 'bologna';
    });
    const ocById = new Map();
    const ocByCode = new Map();
    for (const oc of ocItems) {
      const idStr = String(oc.id || oc.documentId || '');
      if (idStr) ocById.set(idStr, oc);
      const parsed = parseRefClientAndCode(oc.reference || '');
      if (parsed.code && !ocByCode.has(parsed.code)) ocByCode.set(parsed.code, oc);
    }

    const matchedOcIds = new Set();

    for (const cm of sedeCommesse) {
      const code = String(cm.quote_code || '').toUpperCase().trim();
      const docId = cm.genesy_giobby_doc_id != null ? String(cm.genesy_giobby_doc_id).trim() : '';
      const oc = (docId ? ocById.get(docId) : null) || (code ? ocByCode.get(code) : null) || null;
      const cmNativeSede = String(cm.sede_code || 'romagna').toLowerCase();
      if (cmNativeSede !== s && (!oc || !/\bBO-/i.test(String(oc.reference || '')))) continue;

      const cmStatus = String(cm.operational_status || '').toLowerCase().trim();
      const codeLow = code.toLowerCase();
      const idLow = cm.id ? String(cm.id).toLowerCase().trim() : '';
      const isStorico =
        cmStatus === 'history' ||
        cmStatus === 'archived' ||
        Boolean(codeLow && saldoCodes?.has(codeLow)) ||
        hasStoricoKey(storicoKeys, codeLow, idLow);

      if (!includeStorico && isStorico) {
        if (oc) {
          const ocIdStr = String(oc.id || oc.documentId || '');
          if (ocIdStr) matchedOcIds.add(ocIdStr);
        }
        continue;
      }

      const cmAgent = String(cm.agent_name || '-').trim();
      const cmClient = String(cm.client_name || '-').trim();
      const cmDate = String(cm.quote_date || '').slice(0, 10);

      if (user.role !== 'ADMIN') {
        const me = String(user.user || '').toLowerCase().trim();
        const ocAgentTmp = oc?.idUserAgent1 != null ? (GIOBBY_AGENT_NAMES[Number(oc.idUserAgent1)] || '') : '';
        if (!me || (!cmAgent.toLowerCase().includes(me) && !ocAgentTmp.toLowerCase().includes(me))) continue;
      }

      if (!oc) {
        if (/^test\b/i.test(cmClient)) continue;
        discrepancies.push({
          tipo_discrepanza: 'SOLO_GENESY',
          tipo_label: 'Manca ODV su Giobby',
          sede: s.toUpperCase(),
          commessa: String(code || '-').toUpperCase(),
          genesy_cliente: String(cmClient || '-').toUpperCase(),
          genesy_agente: cmAgent,
          genesy_data: cmDate || '-',
          giobby_oc_num: '-',
          giobby_cliente: '-',
          giobby_agente: '-',
          giobby_importo: null,
          giobby_stato: '-',
          giobby_url: '',
          dettaglio: docId ? `ID Giobby ${docId} non trovato in OC` : 'Nessun ODV collegato su Giobby'
        });
        continue;
      }

      const ocIdStr = String(oc.id || oc.documentId || '');
      matchedOcIds.add(ocIdStr);

      const ocClient = String(oc.companyName || oc.customerName || '-').trim();
      const ocAgent = oc.idUserAgent1 != null
        ? (GIOBBY_AGENT_NAMES[Number(oc.idUserAgent1)] || `Agente #${oc.idUserAgent1}`)
        : '-';
      const ocNum = String(oc.docNumber || oc.number || '-').trim();
      const ocTotal = oc.totalAmount ?? oc.taxableAmount ?? 0;
      const ocStatus = String(oc.docStatusDesc || oc.docStatus || '-').trim();
      const ocUrl = buildGiobbyDocUrl('OC', ocIdStr, oc.idDocumentType || null);

      const diffs = [];
      if (cmClient !== '-' && ocClient !== '-' && !sameClientLoose(cmClient, ocClient)) {
        diffs.push(`Cliente diverso (Genesy: "${cmClient}" vs Giobby: "${ocClient}")`);
      }
      if (cmAgent !== '-' && ocAgent !== '-' && normalizeTextKey(cmAgent) !== normalizeTextKey(ocAgent)) {
        diffs.push(`Agente diverso (Genesy: "${cmAgent}" vs Giobby: "${ocAgent}")`);
      }

      if (diffs.length > 0) {
        discrepancies.push({
          tipo_discrepanza: 'DATI_DIVERSI',
          tipo_label: 'Dati disallineati',
          sede: s.toUpperCase(),
          commessa: String(code || '-').toUpperCase(),
          genesy_cliente: String(cmClient || '-').toUpperCase(),
          genesy_agente: cmAgent,
          genesy_data: cmDate || '-',
          giobby_oc_num: ocNum,
          giobby_cliente: String(ocClient || '-').toUpperCase(),
          giobby_agente: ocAgent,
          giobby_importo: round2(Number(ocTotal) || 0),
          giobby_stato: ocStatus,
          giobby_url: ocUrl,
          dettaglio: diffs.join(' · ')
        });
      }
    }

    for (const oc of ocItems) {
      const ocIdStr = String(oc.id || oc.documentId || '');
      if (!ocIdStr || matchedOcIds.has(ocIdStr)) continue;
      const ocMs = Number(oc.docDate) || 0;
      if (minGenesyMs && ocMs && ocMs < minGenesyMs) continue;

      const parsed = parseRefClientAndCode(oc.reference || '');
      const ocNumTmp = String(oc.docNumber || oc.number || '').trim().toLowerCase();
      if (!includeStorico) {
        if (parsed.code && (hasStoricoKey(storicoKeys, parsed.code) || saldoCodes?.has(parsed.code.toLowerCase()))) continue;
        if (ocNumTmp && hasStoricoKey(storicoKeys, `odv-${ocNumTmp}`)) continue;
      }
      const ocClient = String(oc.companyName || oc.customerName || parsed.client || '-').trim();
      const ocAgent = oc.idUserAgent1 != null
        ? (GIOBBY_AGENT_NAMES[Number(oc.idUserAgent1)] || `Agente #${oc.idUserAgent1}`)
        : '-';
      const ocNum = String(oc.docNumber || oc.number || '-').trim();
      const ocDate = formatGiobbyDate(oc.docDate);
      const ocTotal = oc.totalAmount ?? oc.taxableAmount ?? 0;
      const ocStatus = String(oc.docStatusDesc || oc.docStatus || '-').trim();

      if (user.role !== 'ADMIN') {
        const me = String(user.user || '').toLowerCase().trim();
        if (!me || !ocAgent.toLowerCase().includes(me)) continue;
      }

      discrepancies.push({
        tipo_discrepanza: 'SOLO_GIOBBY',
        tipo_label: 'Manca su Genesy',
        sede: s.toUpperCase(),
        commessa: String(parsed.code || '-').toUpperCase(),
        genesy_cliente: '-',
        genesy_agente: '-',
        genesy_data: ocDate || '-',
        giobby_oc_num: ocNum,
        giobby_cliente: String(ocClient || '-').toUpperCase(),
        giobby_agente: ocAgent,
        giobby_importo: round2(Number(ocTotal) || 0),
        giobby_stato: ocStatus,
        giobby_url: buildGiobbyDocUrl('OC', ocIdStr, oc.idDocumentType || null),
        dettaglio: parsed.code ? `Codice ${parsed.code} non trovato in Genesy` : 'Nessun codice commessa Genesy nel riferimento'
      });
    }

    // Rileva codici Giobby quasi uguali a una commessa Genesy con lo stesso nome cliente (es. E6DT vs E6TD)
    const activeSedeCommesse = sedeCommesse.filter(cm => {
      const code = String(cm.quote_code || '').toUpperCase().trim();
      if (code.length !== 4) return false;
      const cmStatus = String(cm.operational_status || '').toLowerCase().trim();
      const codeLow = code.toLowerCase();
      const idLow = cm.id ? String(cm.id).toLowerCase().trim() : '';
      const isStorico =
        cmStatus === 'history' ||
        cmStatus === 'archived' ||
        Boolean(codeLow && saldoCodes?.has(codeLow)) ||
        hasStoricoKey(storicoKeys, codeLow, idLow);
      return includeStorico || !isStorico;
    });
    const validCodesSet = new Set(sedeCommesse.map(c => String(c.quote_code || '').toUpperCase().trim()).filter(Boolean));
    for (const dtCheck of ['OC', 'OF', 'EM', 'DDT']) {
      let dtItems = dtCheck === 'OC' ? ocItems : [];
      if (dtCheck !== 'OC') {
        try {
          const dtRes = await fetchGiobbyListCached(dtCheck, s, config, 10000);
          dtItems = dtRes.items || [];
        } catch {
          dtItems = [];
        }
      }
      for (const doc of dtItems) {
        const ref = String(doc.reference || '').trim();
        const m = ref.match(/\b([A-Z0-9]{4})\b/i);
        if (!m) continue;
        const wrongCode = m[1].toUpperCase();
        if (!/[A-Z]/.test(wrongCode) || !/\d/.test(wrongCode) || validCodesSet.has(wrongCode)) continue;
        const clientPart = ref.replace(m[0], '').replace(/[-–]+/g, ' ').trim();
        const docClient = clientPart || String(doc.companyName || doc.customerName || '').trim();
        const rawDocId = String(doc.id || doc.documentId || '');
        const fullDocKey = `DOC-${dtCheck}-${rawDocId}`;

        for (const cm of activeSedeCommesse) {
          const rightCode = String(cm.quote_code || '').toUpperCase().trim();
          if (!isNearCodeMatch(wrongCode, rightCode)) continue;
          if (!sameClientLoose(docClient, cm.client_name)) continue;
          const alreadyLinked = (cm.docs || []).some(ld => ld.link_status !== 'rejected' && (ld.doc_id === fullDocKey || ld.id === fullDocKey));
          if (alreadyLinked) continue;

          if (user.role !== 'ADMIN') {
            const me = String(user.user || '').toLowerCase().trim();
            if (!me || !String(cm.agent_name || '').toLowerCase().includes(me)) continue;
          }

          const docNum = String(doc.docNumber || doc.number || '-').trim();
          const docDate = formatGiobbyDate(doc.docDate);
          const docTotal = doc.totalAmount ?? doc.taxableAmount ?? 0;
          const docStatus = String(doc.docStatusDesc || doc.docStatus || '-').trim();
          discrepancies.push({
            tipo_discrepanza: 'CODICE_SIMILE',
            tipo_label: 'Codice errato (Giobby)',
            sede: s.toUpperCase(),
            commessa: String(rightCode || '-').toUpperCase(),
            wrong_code: wrongCode,
            fix_doc_type: dtCheck,
            fix_doc_id: rawDocId,
            genesy_cliente: String(cm.client_name || '-').toUpperCase(),
            genesy_agente: String(cm.agent_name || '-').trim(),
            genesy_data: docDate || String(cm.quote_date || '').slice(0, 10) || '-',
            giobby_oc_num: `${dtCheck} ${docNum}`,
            giobby_cliente: String(doc.companyName || docClient || '-').toUpperCase(),
            giobby_agente: '-',
            giobby_importo: round2(Number(docTotal) || 0),
            giobby_stato: docStatus,
            giobby_url: buildGiobbyDocUrl(dtCheck, rawDocId, doc.idDocumentType || null),
            dettaglio: `Codice "${wrongCode}" su Giobby ${dtCheck} #${docNum} simile a "${rightCode}" (stesso cliente)`
          });
          break;
        }
      }
    }
  }

  const tipoFilter = String(tipo || '').toUpperCase().trim();
  const byTipoFilter = tipoFilter
    ? discrepancies.filter(d => d.tipo_discrepanza === tipoFilter)
    : discrepancies;

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const filtered = terms.length > 0
    ? byTipoFilter.filter(d => {
        const hay = `${d.tipo_label} ${d.commessa} ${d.genesy_cliente} ${d.giobby_cliente} ${d.genesy_agente} ${d.giobby_agente} ${d.giobby_oc_num} ${d.dettaglio}`.toLowerCase();
        return terms.every(t => hay.includes(t));
      })
    : byTipoFilter;

  filtered.sort((a, b) => String(b.genesy_data || '').localeCompare(String(a.genesy_data || '')));

  const counts = { SOLO_GENESY: 0, SOLO_GIOBBY: 0, DATI_DIVERSI: 0, CODICE_SIMILE: 0 };
  for (const d of filtered) counts[d.tipo_discrepanza] = (counts[d.tipo_discrepanza] || 0) + 1;

  const max = Math.min(Math.max(Number(limit) || 150, 1), 1000);
  return {
    ok: true,
    source: `Giobby Live OC vs Genesy (${sedeSources.join(', ') || 'cache'})`,
    min_genesy_date: minGenesyDate,
    total_matched: filtered.length,
    shown: Math.min(filtered.length, max),
    counts,
    items: filtered.slice(0, max)
  };
}

/**
 * Analizza le giacenze delle commesse in magazzino incrociando EM (entrate) e DDT (uscite)
 * e suddividendo EM e DDT tra "Commessa" e "Magazzino" con lo stesso criterio di listOpenOfWithoutEm.
 */
const CLIENT_KEY_STOP = new Set(['rif', 'riferimento', 'srl', 'srls', 'snc', 'sas', 'spa', 'scarl', 'di', 'de', 'del', 'della', 'da', 'per', 'con', 'ditta', 'impresa', 'sig']);
function buildOrderIndependentClientKey(raw) {
  const toks = normalizeTextKey(raw)
    .split(/\s+/)
    .filter(t => t.length >= 2 && !CLIENT_KEY_STOP.has(t));
  if (toks.length === 0) return '';
  return [...new Set(toks)].sort().join(' ');
}

export async function analyzeGiacenzeCommesseMagazzino(
  { sede = '', destinazione = '', soloInGiacenza = true, includeStorico = false, storicoKeys = null, storicoMagazzinoKeys = null, saldoCodes = null, query = '', limit = 150, cruscottoStore = null } = {},
  user = {},
  config = {}
) {
  const allowedSedi = user.role === 'ADMIN'
    ? ['romagna', 'bologna']
    : (Array.isArray(user.authorizedSedi) && user.authorizedSedi.length > 0 ? user.authorizedSedi.map(s => String(s).toLowerCase()) : ['romagna']);

  const reqSede = String(sede || '').toLowerCase().trim();
  if (reqSede && !allowedSedi.includes(reqSede)) {
    return { ok: false, error: `Sede ${reqSede} non autorizzata per il tuo profilo.` };
  }
  const targetSedi = reqSede ? [reqSede] : allowedSedi;

  const commessaByCode = new Map();
  const commessaByClient = new Map();
  const commessaByDocKey = new Map();
  const storeDocById = new Map();
  const storeDocByNum = new Map();

  if (cruscottoStore) {
    for (const cm of (cruscottoStore.commesse || [])) {
      const code = String(cm.quote_code || '').toUpperCase().trim();
      if (code) commessaByCode.set(code, cm);
      const clientKey = normalizeTextKey(cm.client_name);
      if (clientKey && !commessaByClient.has(clientKey)) commessaByClient.set(clientKey, cm);
      const sortedClientKey = buildOrderIndependentClientKey(cm.client_name);
      if (sortedClientKey && !commessaByClient.has(sortedClientKey)) commessaByClient.set(sortedClientKey, cm);
      for (const al of (cm.client_aliases || [])) {
        const ak = buildOrderIndependentClientKey(al);
        if (ak && !commessaByClient.has(ak)) commessaByClient.set(ak, cm);
      }
      for (const d of (cm.docs || [])) {
        const dt = String(d.doc_type || '').toUpperCase();
        if (dt === 'OF' || dt === 'EM' || dt === 'DDT') {
          if (d.doc_number) commessaByDocKey.set(`${dt}:NUM:${String(d.doc_number).trim()}`, cm);
          if (d.id) commessaByDocKey.set(`${dt}:ID:${String(d.id)}`, cm);
        }
      }
    }
    for (const d of (cruscottoStore.giobbyDocs || [])) {
      const dt = String(d.doc_type || '').toUpperCase();
      if (dt === 'OF' || dt === 'EM' || dt === 'DDT') {
        if (d.id) storeDocById.set(String(d.id), d);
        if (d.doc_number) storeDocByNum.set(`${dt}:${String(d.sede_code || '').toLowerCase()}:${String(d.doc_number).trim()}`, d);
      }
    }
  }

  const summary = {
    em_totale: 0,
    em_commessa: 0,
    em_magazzino: 0,
    ddt_totale: 0,
    ddt_commessa: 0,
    ddt_magazzino: 0
  };

  const commesseMap = new Map();
  const magazzinoDocs = [];
  const sedeSources = [];

  for (const s of targetSedi) {
    let ofItems = [];
    let emItems = [];
    let ddtItems = [];
    let ocItems = [];
    try {
      const ofRes = await fetchGiobbyListCached('OF', s, config, 10000);
      ofItems = ofRes.items || [];
    } catch {}
    try {
      const emRes = await fetchGiobbyListCached('EM', s, config, 10000);
      emItems = emRes.items || [];
      sedeSources.push(`${s}: ${emRes.endpoint}`);
    } catch {}
    try {
      const ddtRes = await fetchGiobbyListCached('DDT', s, config, 10000);
      ddtItems = ddtRes.items || [];
    } catch {}
    try {
      const ocRes = await fetchGiobbyListCached('OC', s, config, 10000);
      ocItems = ocRes.items || [];
    } catch {}

    const ocByCode = new Map();
    for (const oc of ocItems) {
      const parsed = parseRefClientAndCode(oc.reference || '');
      if (parsed.code && !ocByCode.has(parsed.code)) ocByCode.set(parsed.code, oc);
    }

    const classifyDoc = (d, dt) => {
      const rawId = d.id || d.documentId;
      const docNum = String(d.docNumber || d.number || '').trim();
      const parsedRef = parseRefClientAndCode(d.reference || d.note || d.internalNote || '');
      const candidateClientRaw = parsedRef.client || (dt === 'DDT' ? String(d.companyName || '').trim() : '');
      const cm =
        commessaByDocKey.get(`${dt}:ID:${String(rawId)}`) ||
        (docNum ? commessaByDocKey.get(`${dt}:NUM:${docNum}`) : null) ||
        (parsedRef.code ? commessaByCode.get(parsedRef.code) : null) ||
        (parsedRef.client ? (commessaByClient.get(normalizeTextKey(parsedRef.client)) || commessaByClient.get(buildOrderIndependentClientKey(parsedRef.client))) : null) ||
        (candidateClientRaw ? commessaByClient.get(buildOrderIndependentClientKey(candidateClientRaw)) : null) ||
        null;

      const commessaCode = cm?.quote_code || parsedRef.code || '-';
      const cliente = cm?.client_name || parsedRef.client || (dt === 'DDT' ? String(d.companyName || '').trim() : '') || '-';
      const refAndNote = `${d.reference || ''} ${d.note || ''} ${d.internalNote || ''}`;
      const isExplicitMag = /\b(magazzino|scorta|stock|conto\s*vendita|fornitore\/marca\s+etichetta)\b/i.test(refAndNote);
      const storeDoc = storeDocById.get(`DOC-${dt}-${rawId}`) || storeDocById.get(String(rawId)) || (docNum ? storeDocByNum.get(`${dt}:${s}:${docNum}`) : null);
      const hasCommessaRowHint = (storeDoc?.rows || []).some(r =>
        /riferimento\s+a\s+odv|bancale/i.test(`${r.code || ''} ${r.description || ''}`)
      );

      const destLabel = isExplicitMag
        ? 'Magazzino'
        : (cm || commessaCode !== '-' || (parsedRef.client && parsedRef.client !== '-' && !isExplicitMag) || hasCommessaRowHint)
          ? 'Commessa'
          : 'Magazzino';

      const oc = commessaCode !== '-' ? ocByCode.get(commessaCode.toUpperCase()) : null;
      const ocAgent = oc?.idUserAgent1 != null ? (GIOBBY_AGENT_NAMES[Number(oc.idUserAgent1)] || `Agente #${oc.idUserAgent1}`) : '';
      const commAgent = cm?.agent_name && cm.agent_name !== 'Pre-Genesy' ? cm.agent_name : '';
      const agente = commAgent || ocAgent || cm?.agent_name || '-';

      return {
        dt,
        rawId,
        docNum: docNum || '-',
        date: formatGiobbyDate(d.docDate),
        date_ms: Number(d.docDate) || 0,
        contact: String(d.companyName || d.supplierName || d.customerName || '-').trim(),
        commessa: String(commessaCode || '-').toUpperCase(),
        cliente: String(cliente || '-').toUpperCase(),
        agente,
        cm,
        destinazione: destLabel,
        giobby_url: buildGiobbyDocUrl(dt, rawId, d.idDocumentType || null)
      };
    };

    const processDocs = (items, dt) => {
      for (const d of items) {
        const info = classifyDoc(d, dt);
        if (dt === 'EM') {
          summary.em_totale++;
          if (info.destinazione === 'Commessa') summary.em_commessa++;
          else summary.em_magazzino++;
        } else if (dt === 'DDT') {
          summary.ddt_totale++;
          if (info.destinazione === 'Commessa') summary.ddt_commessa++;
          else summary.ddt_magazzino++;
        }

        if (user.role !== 'ADMIN') {
          const me = String(user.user || '').toLowerCase().trim();
          const agLow = info.agente.toLowerCase();
          if (!me || (!agLow.includes(me) && !me.includes(agLow))) continue;
        }

        if (info.destinazione === 'Magazzino') {
          if (dt === 'OF') continue;
          magazzinoDocs.push({
            destinazione: 'Magazzino',
            commessa: '-',
            cliente: info.contact,
            agente: '-',
            sede: s.toUpperCase(),
            stato_commessa: 'Scorta',
            of_count: 0,
            of_links: [],
            em_count: dt === 'EM' ? 1 : 0,
            ultima_em: dt === 'EM' ? info.date : '-',
            fornitori_em: dt === 'EM' ? info.contact : '-',
            em_links: dt === 'EM' ? [{ number: info.docNum, date: info.date, url: info.giobby_url }] : [],
            ddt_count: dt === 'DDT' ? 1 : 0,
            ultimo_ddt: dt === 'DDT' ? info.date : '-',
            ddt_links: dt === 'DDT' ? [{ number: info.docNum, date: info.date, url: info.giobby_url }] : [],
            stato_giacenza: dt === 'EM' ? 'EM Magazzino (Entrata)' : 'DDT Magazzino (Uscita)',
            last_ms: info.date_ms
          });
          continue;
        }

        const sortedCli = buildOrderIndependentClientKey(info.cliente);
        const cKey = info.commessa !== '-'
          ? `${s}:CODE:${info.commessa.toUpperCase()}`
          : `${s}:CLIENT:${sortedCli || normalizeTextKey(info.cliente)}`;
        if (!commesseMap.has(cKey)) {
          commesseMap.set(cKey, {
            destinazione: 'Commessa',
            commessa: info.commessa,
            commessa_id: info.cm?.id || '',
            cliente: info.cliente,
            agente: info.agente,
            sede: s.toUpperCase(),
            stato_commessa: info.cm?.operational_status || 'active',
            of_count: 0,
            of_links: [],
            em_count: 0,
            ultima_em: '-',
            ultima_em_ms: 0,
            fornitori_set: new Set(),
            em_links: [],
            ddt_count: 0,
            ultimo_ddt: '-',
            ultimo_ddt_ms: 0,
            ddt_links: [],
            last_ms: 0
          });
        }
        const entry = commesseMap.get(cKey);
        if (entry.agente === '-' && info.agente !== '-') entry.agente = info.agente;
        if (info.date_ms > entry.last_ms) entry.last_ms = info.date_ms;
        if (dt === 'OF') {
          entry.of_count++;
          entry.of_links.push({ number: info.docNum, date: info.date, url: info.giobby_url });
        } else if (dt === 'EM') {
          entry.em_count++;
          entry.fornitori_set.add(info.contact);
          entry.em_links.push({ number: info.docNum, date: info.date, url: info.giobby_url });
          if (info.date_ms >= entry.ultima_em_ms) {
            entry.ultima_em_ms = info.date_ms;
            entry.ultima_em = info.date;
          }
        } else {
          entry.ddt_count++;
          entry.ddt_links.push({ number: info.docNum, date: info.date, url: info.giobby_url });
          if (info.date_ms >= entry.ultimo_ddt_ms) {
            entry.ultimo_ddt_ms = info.date_ms;
            entry.ultimo_ddt = info.date;
          }
        }
      }
    };

    processDocs(ofItems, 'OF');
    processDocs(emItems, 'EM');
    processDocs(ddtItems, 'DDT');
  }

  const commStoricoMap = readPillarStore(config)?.commercialista_rimanenze_storico || {};
  const commesseRows = [];
  for (const c of commesseMap.values()) {
    const codeLow = c.commessa && c.commessa !== '-' ? String(c.commessa).toLowerCase().trim() : '';
    const codeUp = c.commessa && c.commessa !== '-' ? String(c.commessa).toUpperCase().trim() : '';
    const idLow = c.commessa_id ? String(c.commessa_id).toLowerCase().trim() : '';
    const cliKeyLow = buildOrderIndependentClientKey(c.cliente);
    const inStoricoAi =
      hasStoricoKey(storicoKeys, codeLow, idLow, cliKeyLow) ||
      hasStoricoKey(storicoMagazzinoKeys, codeLow, idLow, cliKeyLow) ||
      Boolean(codeUp && commStoricoMap[codeUp]);
    const hasSaldoFtv = Boolean(codeLow && saldoCodes?.has(codeLow));
    const isClosed = ['history', 'archived'].includes(String(c.stato_commessa || '').toLowerCase()) || inStoricoAi || hasSaldoFtv;
    if (!includeStorico && isClosed) continue;
    const hasCommessaRef = c.of_count > 0 || Boolean(c.commessa && c.commessa !== '-');
    const inGiacenza = hasCommessaRef && c.em_count > 0 && c.ddt_count === 0 && !isClosed;
    const statoGiacenza = inGiacenza
      ? (c.of_count > 0 ? 'In magazzino (OF + EM senza DDT)' : 'In magazzino (EM senza OF / senza DDT)')
      : (c.em_count > 0 && c.ddt_count > 0
          ? 'Consegnata / Parz. uscita (OF/EM + DDT)'
          : (c.ddt_count > 0 ? 'Solo DDT (senza EM)' : 'Solo OF (senza EM)'));

    if (soloInGiacenza && !inGiacenza) continue;

    commesseRows.push({
      destinazione: 'Commessa',
      commessa: String(c.commessa || '-').toUpperCase(),
      cliente: String(c.cliente || '-').toUpperCase(),
      agente: c.agente,
      sede: c.sede,
      stato_commessa: c.stato_commessa,
      of_count: c.of_count,
      of_links: c.of_links.slice(0, 5),
      em_count: c.em_count,
      ultima_em: c.ultima_em,
      fornitori_em: [...c.fornitori_set].join(', ') || '-',
      em_links: c.em_links.slice(0, 5),
      ddt_count: c.ddt_count,
      ultimo_ddt: c.ultimo_ddt,
      ddt_links: c.ddt_links.slice(0, 5),
      stato_giacenza: statoGiacenza,
      last_ms: c.last_ms
    });
  }

  const destFilter = String(destinazione || '').toLowerCase().trim();
  let combined = [];
  if (destFilter === 'magazzino') {
    combined = magazzinoDocs;
  } else if (destFilter === 'commessa' || destFilter === 'commesse' || soloInGiacenza) {
    combined = commesseRows;
  } else {
    combined = [...commesseRows, ...magazzinoDocs];
  }

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const filtered = terms.length > 0
    ? combined.filter(r => {
        const hay = `${r.destinazione} ${r.commessa} ${r.cliente} ${r.agente} ${r.fornitori_em} ${r.stato_giacenza} ${r.sede}`.toLowerCase();
        return terms.every(t => hay.includes(t));
      })
    : combined;

  filtered.sort((a, b) => (b.last_ms || 0) - (a.last_ms || 0));

  const max = Math.min(Math.max(Number(limit) || 150, 1), 1000);
  return {
    ok: true,
    source: `Giobby Live EM/DDT (${sedeSources.join(', ') || 'cache'})`,
    summary,
    commesse_in_giacenza_count: commesseRows.filter(r => r.em_count > 0 && r.ddt_count === 0).length,
    total_matched: filtered.length,
    shown: Math.min(filtered.length, max),
    items: filtered.slice(0, max)
  };
}

/**
 * Trova TUTTI i documenti Giobby (OC, OF, EM, DDT, FTV, FTA) collegati a un codice commessa o cliente.
 */
export async function findAllGiobbyDocsForCommessa({ codes = [], clientName = '', sede = 'romagna', types = ['FTV', 'FTA'] } = {}, user, config) {
  if (user.role !== 'ADMIN' && !(user.authorizedSedi || ['romagna']).includes(sede.toLowerCase())) {
    return { ok: false, error: `Sede ${sede} non autorizzata.` };
  }

  const cleanCodes = codes.map(c => String(c || '').toLowerCase().trim()).filter(c => c.length >= 3);
  const cleanClient = String(clientName || '').toLowerCase().trim();
  const clientWords = cleanClient.split(/\s+/).filter(w => w.length >= 4);

  const docTypes = Array.isArray(types) && types.length > 0 ? types : ['FTV', 'FTA'];
  const ftaRefsMap = docTypes.includes('FTA') ? loadFtaRefsCacheMap() : {};
  const results = {};

  await Promise.all(docTypes.map(async (dt) => {
    try {
      const { items } = await fetchGiobbyListCached(dt, sede, config, 600);
      const matched = items.filter(doc => {
        const ftaExtra = dt === 'FTA' ? ftaRefsMap[String(doc.id || doc.documentId)] : null;
        const txt = (JSON.stringify(doc) + (ftaExtra ? ` ${ftaExtra.reference || ''} ${ftaExtra.note || ''} ${ftaExtra.rowText || ''}` : '')).toLowerCase();
        if (user.role !== 'ADMIN') {
          const agent = String(user.user || '').toLowerCase();
          if (!txt.includes(agent) && !cleanCodes.some(c => txt.includes(c))) return false;
        }
        if (cleanCodes.some(c => txt.includes(c))) return true;
        if (clientWords.length >= 2 && clientWords.every(w => txt.includes(w))) return true;
        if (clientWords.length === 1 && txt.includes(clientWords[0])) return true;
        return false;
      });
      const matchTerms = [...cleanCodes, ...clientWords];
      results[dt] = matched.slice(0, 15).map(d => {
        const ftaExtra = dt === 'FTA' ? ftaRefsMap[String(d.id || d.documentId)] : null;
        return mapGiobbyDocSummary(d, dt, ftaExtra, matchTerms);
      });
    } catch (err) {
      results[dt] = { error: err.message };
    }
  }));

  return { ok: true, sede, documents_by_type: results };
}

/**
 * Interroga direttamente Giobby Live (sales/invoices) per ottenere per ogni cliente
 * lo stato dei pagamenti, acconti/pagato, residuo e date di invio e incasso.
 */
export async function getPagamentiGiobbyLive(
  { query = '', sede = 'romagna', onlyUnpaid = false, fromDate = '', toDate = '', limit = 25 } = {},
  user,
  config
) {
  if (user.role !== 'ADMIN' && !(user.authorizedSedi || ['romagna']).includes(sede.toLowerCase())) {
    return { ok: false, error: `Sede ${sede} non autorizzata per il tuo profilo.` };
  }

  const { endpoint, items: rawItems } = await fetchGiobbyListCached('FTV', sede, config, 2000);
  let items = rawItems;

  if (user.role !== 'ADMIN') {
    const agent = String(user.user || '').toLowerCase();
    items = items.filter(doc => JSON.stringify(doc).toLowerCase().includes(agent));
  }

  let docs = items.map(d => mapGiobbyDocSummary(d, 'FTV'));

  if (fromDate) {
    docs = docs.filter(d => String(d.date || '') >= fromDate);
  }
  if (toDate) {
    docs = docs.filter(d => String(d.date || '') <= toDate);
  }

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  if (terms.length > 0) {
    docs = docs.filter(d => {
      const hay = [d.contact, d.number, d.reference, d.status, d.status_desc].filter(Boolean).join(' ').toLowerCase();
      return terms.every(t => hay.includes(t));
    });
  }

  if (onlyUnpaid) {
    docs = docs.filter(d => String(d.status || '').toUpperCase() !== 'PAID_STATUS');
  }

  const byClient = new Map();
  let totFatturato = 0;
  let totPagato = 0;
  let totResiduo = 0;

  for (const d of docs) {
    const label = String(d.contact || 'Cliente sconosciuto').trim();
    const key = label.toLowerCase();
    const tot = Number(d.total) || 0;
    const paid = Number(d.payment_total) || 0;
    const rem = d.remaining_amount != null ? Number(d.remaining_amount) : Math.max(0, tot - paid);

    totFatturato += tot;
    totPagato += paid;
    totResiduo += rem;

    if (!byClient.has(key)) {
      byClient.set(key, {
        cliente: label,
        fatture_count: 0,
        totale_fatturato: 0,
        totale_pagato: 0,
        totale_residuo: 0,
        fatture: []
      });
    }

    const entry = byClient.get(key);
    entry.fatture_count += 1;
    entry.totale_fatturato += tot;
    entry.totale_pagato += paid;
    entry.totale_residuo += rem;
    entry.fatture.push({
      numero: d.number,
      data_invio: d.date,
      riferimento: d.reference,
      importo: round2(tot),
      pagato: round2(paid),
      residuo: round2(rem),
      data_pagamento: d.payment_date,
      stato: d.status_desc || d.status,
      modalita: d.payment_term
    });
  }

  const max = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const perClientDocCap = terms.length > 0 ? 30 : 8;

  const clienti = Array.from(byClient.values()).map(c => ({
    cliente: c.cliente,
    fatture_count: c.fatture_count,
    totale_fatturato: round2(c.totale_fatturato),
    totale_pagato: round2(c.totale_pagato),
    totale_residuo: round2(c.totale_residuo),
    fatture: c.fatture
      .sort((a, b) => String(b.data_invio || '').localeCompare(String(a.data_invio || '')))
      .slice(0, perClientDocCap)
  }));

  clienti.sort((a, b) => {
    if (onlyUnpaid) {
      const diff = b.totale_residuo - a.totale_residuo;
      if (diff !== 0) return diff;
    }
    return b.totale_fatturato - a.totale_fatturato;
  });

  return {
    ok: true,
    source: `Giobby Live API (${sede} / ${endpoint})`,
    summary: {
      totale_clienti: clienti.length,
      totale_fatture: docs.length,
      totale_fatturato: round2(totFatturato),
      totale_pagato: round2(totPagato),
      totale_residuo: round2(totResiduo)
    },
    clienti_mostrati: Math.min(clienti.length, max),
    clienti: clienti.slice(0, max)
  };
}

const INVENTORY_CACHE = new Map();
const INVENTORY_TTL_MS = 12 * 60 * 60 * 1000;
const BILANCIO_STORAGES = new Set(['G26', 'MB']);
const SUPPORTED_INVENTORY_STORAGES = new Set(['G26', 'MB', 'CCIW']);

async function fetchGiobbyPaginated(session, relPath, arrayKey, pageSize = 500, maxItems = 10000) {
  const all = [];
  let offset = 0;
  while (all.length < maxItems) {
    const sep = relPath.includes('?') ? '&' : '?';
    const url = `${session.apiBase}${relPath}${sep}limit=${pageSize}&offset=${offset}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${session.token}`,
        'X-Giobby-Realm': 'api-server'
      },
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) {
      throw new Error(`Errore Giobby ${relPath}: HTTP ${res.status}`);
    }
    const data = await res.json();
    const batch = Array.isArray(data?.[arrayKey]) ? data[arrayKey] : unwrapList(data);
    if (batch.length === 0) break;
    all.push(...batch);
    if (batch.length < pageSize) break;
    offset += batch.length;
  }
  return all;
}

export function saveInventarioRettifica(payload = {}, user = {}, config = {}) {
  const mag = String(payload.magazzino_cod || '').toUpperCase().trim();
  const cod = String(payload.codice || '').trim();
  if (!mag || !cod) return { ok: false, error: 'Magazzino o codice articolo mancante.' };

  const key = `${mag}::${cod}`;
  const store = readPillarStore(config);
  if (!store.inventario_rettifiche || typeof store.inventario_rettifiche !== 'object') {
    store.inventario_rettifiche = {};
  }

  store.inventario_rettifiche[key] = {
    key,
    magazzino_cod: mag,
    codice: cod,
    giacenza: payload.giacenza !== '' && payload.giacenza != null ? Number(payload.giacenza) : null,
    prezzo_unitario: payload.prezzo_unitario !== '' && payload.prezzo_unitario != null ? Number(payload.prezzo_unitario) : null,
    exclude: Boolean(payload.exclude),
    note: String(payload.note || '').trim(),
    updated_at: new Date().toISOString(),
    updated_by: user.label || user.user || 'admin'
  };
  if (payload.exclude && store.inventario_no_auto_archive?.[key]) {
    delete store.inventario_no_auto_archive[key];
  }
  writePillarStore(store);
  return { ok: true, key, rettifica: store.inventario_rettifiche[key] };
}

export function deleteInventarioRettifica(key, config = {}) {
  const target = String(key || '').trim();
  if (!target) return { ok: false, error: 'Chiave rettifica mancante.' };
  const store = readPillarStore(config);
  if (!store.inventario_rettifiche || !store.inventario_rettifiche[target]) {
    return { ok: false, error: 'Rettifica non trovata.' };
  }
  delete store.inventario_rettifiche[target];
  if (!store.inventario_no_auto_archive || typeof store.inventario_no_auto_archive !== 'object') {
    store.inventario_no_auto_archive = {};
  }
  store.inventario_no_auto_archive[target] = true;
  writePillarStore(store);
  return { ok: true, deleted_key: target };
}

/**
 * Inventario valorizzato ai fini del bilancio da Giobby Live,
 * limitato esclusivamente a G26 (GIACENZA 26) e MB (MAGAZZINO BASE PR).
 */
const FTA_PRICE_CACHE = new Map();
const FTA_PRICE_TTL_MS = 60 * 60 * 1000;
const FTA_STOP_WORDS = new Set(['batt', 'battiscopa', 'parq', 'parquet', 'rovere', 'teak', 'ipe', 'garapa', 'colla', 'vernice', 'olio', 'base', 'spada', 'lacc', 'laccato', 'imp', 'impiallacciato', 'conf', 'riferimento', 'ddt', 'odv', 'trasporto']);

function ftaTokens(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !FTA_STOP_WORDS.has(w) && !/^\d+$/.test(w));
}

async function buildLiveFtaPriceIndex(session, sede = 'romagna', forceRefresh = false) {
  const cached = !forceRefresh ? FTA_PRICE_CACHE.get(sede) : null;
  if (cached && (Date.now() - cached.ts) < FTA_PRICE_TTL_MS) return cached.index;

  const byCode = new Map();
  const entries = [];
  try {
    const headers = await fetchGiobbyPaginated(session, 'purchases/invoices', 'documentsHeaders', 100, 150);
    const chunkSize = 15;
    for (let i = 0; i < headers.length; i += chunkSize) {
      const chunk = headers.slice(i, i + chunkSize);
      const details = await Promise.all(chunk.map(async h => {
        try {
          const r = await fetch(`${session.apiBase}purchases/${h.id}/invoices`, {
            headers: {
              Authorization: `Bearer ${session.token}`,
              'X-Giobby-Realm': 'api-server'
            },
            signal: AbortSignal.timeout(12000)
          });
          if (!r.ok) return null;
          const j = await r.json();
          return { header: h, doc: j.document || j };
        } catch {
          return null;
        }
      }));

      for (const item of details) {
        if (!item?.doc || !Array.isArray(item.doc.rows)) continue;
        const docNumber = String(item.header?.docNumber || '').trim();
        // Raccogli prima eventuali sconti/maggiorazioni in valore assoluto per prodotto (es. fatture Italwood)
        const absAdjustByDesc = new Map();
        for (const r of item.doc.rows) {
          const desc = String(r.description || '').trim();
          const m = desc.match(/^Sconto\/Maggiorazione in valore assoluto sul prodotto:\s*(.+)$/i);
          if (m) {
            const key = m[1].trim().toLowerCase();
            absAdjustByDesc.set(key, (absAdjustByDesc.get(key) || 0) + (Number(r.price) || 0));
          }
        }
        let currentClientRef = '';
        for (const r of item.doc.rows) {
          const desc = String(r.description || '').trim();
          if (!desc) continue;
          if (/^riga di diff|^header disc|^trasporto|^sconto\/maggiorazione/i.test(desc)) continue;
          const basePrice = Number(r.price) || 0;
          if (basePrice <= 0 && /^d\.d\.t\.|^rif\.|^ordine\s+cl/i.test(desc)) {
            if (/^rif\.|^ordine\s+cl/i.test(desc)) currentClientRef = desc;
            continue;
          }
          if (basePrice <= 0) continue;
          let netPrice = basePrice;
          const dsc1 = Number(r.dsc1) || 0;
          const dsc2 = Number(r.dsc2) || 0;
          if (dsc1) netPrice *= (1 - dsc1 / 100);
          if (dsc2) netPrice *= (1 - dsc2 / 100);
          const absAdj = absAdjustByDesc.get(desc.toLowerCase()) || 0;
          if (absAdj !== 0 && (netPrice + absAdj) > 0) {
            netPrice = Number((netPrice + absAdj).toFixed(2));
          }
          if (!Number.isFinite(netPrice) || netPrice <= 0 || netPrice > 5000) continue;

          const code = String(r.materialCode || r.code || r.idMaterial || '').toLowerCase().trim();
          if (code && !byCode.has(code)) {
            byCode.set(code, { price: netPrice, docNumber, desc });
          }
          const tokens = ftaTokens(`${desc} ${currentClientRef}`);
          if (tokens.length >= 2) {
            entries.push({ tokens, price: netPrice, docNumber, desc });
          }
        }
      }
    }
  } catch {
    // non-fatal
  }

  const index = { byCode, entries };
  FTA_PRICE_CACHE.set(sede, { ts: Date.now(), index });
  return index;
}

function matchLiveFtaPrice(code, desc, ftaIndex) {
  if (!ftaIndex) return null;
  const c = String(code || '').toLowerCase().trim();
  if (c && ftaIndex.byCode.has(c)) return ftaIndex.byCode.get(c);
  const qTokens = ftaTokens(`${code} ${desc}`);
  if (qTokens.length < 2) return null;
  let best = null;
  let bestScore = 0;
  for (const e of ftaIndex.entries) {
    let hits = 0;
    for (const qt of qTokens) {
      if (e.tokens.includes(qt)) hits += 1;
    }
    if (hits >= 2) {
      const score = hits / Math.max(qTokens.length, e.tokens.length);
      if (score > bestScore && score >= 0.35) {
        bestScore = score;
        best = e;
      }
    }
  }
  return best;
}

const PRICELIST_CACHE = new Map();

async function buildLiveGiobbyPricelistIndex(session, sede = 'romagna', forceRefresh = false) {
  const cached = !forceRefresh ? PRICELIST_CACHE.get(sede) : null;
  if (cached && (Date.now() - cached.ts) < FTA_PRICE_TTL_MS) return cached.index;

  const byCode = new Map();
  try {
    const hdrs = {
      Authorization: `Bearer ${session.token}`,
      'X-Giobby-Realm': 'api-server'
    };
    const plRes = await fetch(`${session.apiBase}pricelists`, { headers: hdrs, signal: AbortSignal.timeout(12000) });
    if (plRes.ok) {
      const plJson = await plRes.json();
      const targetLists = (plJson.pricelists || []).filter(p => p.type === '102' || p.type === '103');
      const details = await Promise.all(targetLists.map(async p => {
        try {
          const r = await fetch(`${session.apiBase}pricelists/${p.id}`, { headers: hdrs, signal: AbortSignal.timeout(12000) });
          if (!r.ok) return null;
          const j = await r.json();
          return j.pricelist || null;
        } catch {
          return null;
        }
      }));
      for (const pl of details) {
        if (!pl || !Array.isArray(pl.rows)) continue;
        const plName = String(pl.description || `Listino ${pl.id}`).trim();
        for (const row of pl.rows) {
          const code = String(row.id || '').toLowerCase().trim();
          let price = Number(row.salesPrice ?? row.price ?? 0) || 0;
          if (!code || price <= 0) continue;
          for (const dKey of ['dsc1', 'dsc2', 'dsc3', 'dsc4']) {
            const dsc = Number(row[dKey]) || 0;
            if (dsc) price *= (1 - dsc / 100);
          }
          if (price > 0 && !byCode.has(code)) {
            byCode.set(code, { price, pricelistName: plName });
          }
        }
      }
    }
  } catch {
    // non-fatal
  }
  PRICELIST_CACHE.set(sede, { ts: Date.now(), index: byCode });
  return byCode;
}

export async function getGiobbyBilancioInventario(
  { storage = 'all', query = '', sede = 'romagna', onlyNoPrice = false, includeExcluded = false, includeZero = false, refresh = false, limit = 1000 } = {},
  user = {},
  config = {}
) {
  if (user.role && user.role !== 'ADMIN' && !(user.authorizedSedi || ['romagna']).includes(sede.toLowerCase())) {
    return { ok: false, error: `Sede ${sede} non autorizzata per il tuo profilo.` };
  }

  await ensureDiskCacheLoaded();
  const stFilterPre = String(storage || 'all').toUpperCase().trim();
  const cacheKey = `inv:${sede}`;
  let baseData = !refresh ? INVENTORY_CACHE.get(cacheKey) : null;
  const needsCciwRefresh = stFilterPre.includes('CCIW')
    && baseData && Array.isArray(baseData.items) && !baseData.items.some(x => x.magazzino_cod === 'CCIW');
  const needsZeroRefresh = Boolean(includeZero) && baseData && !baseData.includesZero;
  if (!baseData || needsCciwRefresh || needsZeroRefresh || (Date.now() - baseData.ts) >= INVENTORY_TTL_MS) {
    let inflight = INVENTORY_REFRESH_INFLIGHT.get(cacheKey);
    if (!inflight) {
      inflight = (async () => {
        const session = await authenticateGiobby(sede, config);
        const stockRows = await fetchGiobbyPaginated(session, 'stocks/avaibility/report?storageDetail=true', 'stockReports', 500, 5000);
        const neededCodes = new Set();
        for (const s of stockRows) {
          const idStorage = String(s.idStorage || '').toUpperCase().trim();
          if (!SUPPORTED_INVENTORY_STORAGES.has(idStorage)) continue;
          const code = String(s.idMaterial || '').trim().toLowerCase();
          if (code) neededCodes.add(code);
        }

        const productMap = new Map();
        if (neededCodes.size > 0) {
          const allProds = await fetchGiobbyPaginated(session, 'products', 'products', 200, 10000);
          for (const p of allProds) {
            const id = String(p?.id || '').trim().toLowerCase();
            if (id && neededCodes.has(id)) productMap.set(id, p);
          }
        }

        const priceIndex = buildPurchasePriceIndex(config);
        const ftaIndex = await buildLiveFtaPriceIndex(session, sede, refresh);
        const pricelistIndex = await buildLiveGiobbyPricelistIndex(session, sede, refresh);
        const merged = [];
        let processed = 0;
        for (const s of stockRows) {
          if (++processed % 150 === 0) {
            await new Promise(resolve => setImmediate(resolve));
          }
          const idStorage = String(s.idStorage || '').toUpperCase().trim();
          if (!SUPPORTED_INVENTORY_STORAGES.has(idStorage)) continue;
          const qty = Number(s.quantity) || 0;

          const code = String(s.idMaterial || '').trim();
          const prod = productMap.get(code.toLowerCase()) || null;
          const desc = String(prod?.description || prod?.description_IT || code).trim();
          const uom = String(prod?.um || '').trim();
          const category = String(prod?.materialGroupDesc || '').trim();
          const manufacturer = String(prod?.manufacturer || '').trim();

          let unitPrice = Number(prod?.purchasePrice) || 0;
          let priceSource = unitPrice > 0 ? 'Giobby (Prezzo Acquisto)' : '';

          if (unitPrice <= 0 && priceIndex) {
            const est = estimateRowPurchaseCost({ item_code: code, description: desc, qty: 1 }, priceIndex);
            if (est && Number(est.unitPrice ?? est.unit_price) > 0) {
              unitPrice = Number(est.unitPrice ?? est.unit_price);
              priceSource = `Listino / FTA (${est.source || 'stima'})`;
            }
          }

          if (unitPrice <= 0 && ftaIndex) {
            const ftaMatch = matchLiveFtaPrice(code, desc, ftaIndex);
            if (ftaMatch && Number(ftaMatch.price) > 0) {
              unitPrice = Number(ftaMatch.price);
              priceSource = `Giobby FTA Live (${ftaMatch.docNumber || 'FTA'})`;
            }
          }

          if (unitPrice <= 0 && pricelistIndex) {
            const plMatch = pricelistIndex.get(code.toLowerCase());
            if (plMatch && Number(plMatch.price) > 0) {
              unitPrice = Number(plMatch.price);
              priceSource = `Listino Giobby (${plMatch.pricelistName})`;
            }
          }

          if (unitPrice <= 0) {
            unitPrice = 0;
            priceSource = 'Senza prezzo';
          }

          merged.push({
            magazzino_cod: idStorage,
            magazzino: s.storageDesc || (idStorage === 'G26' ? 'GIACENZA 26' : (idStorage === 'CCIW' ? 'CV ITALWOOD NUOVO' : 'MAGAZZINO BASE PR')),
            codice: code,
            descrizione: desc,
            categoria: category || '-',
            fornitore: manufacturer || '-',
            um: uom || '-',
            giacenza: round2(qty),
            disponibile: round2(Number(s.availableQty) ?? qty),
            impegnata: round2(Number(s.reservedByOrdersQty) || 0),
            prezzo_unitario: roundPrice4(unitPrice),
            prezzo_vendita: round2(Number(prod?.salesPrice) || 0),
            valore_totale: round2(qty * roundPrice4(unitPrice)),
            fonte_prezzo: priceSource,
            senza_prezzo: unitPrice <= 0
          });
        }

        merged.sort((a, b) => b.valore_totale - a.valore_totale || a.descrizione.localeCompare(b.descrizione));
        const refreshed = { ts: Date.now(), includesZero: true, items: merged };
        INVENTORY_CACHE.set(cacheKey, refreshed);
        persistDiskCache();
        return refreshed;
      })().finally(() => {
        if (INVENTORY_REFRESH_INFLIGHT.get(cacheKey) === inflight) {
          INVENTORY_REFRESH_INFLIGHT.delete(cacheKey);
        }
      });
      INVENTORY_REFRESH_INFLIGHT.set(cacheKey, inflight);
    }
    if (!refresh && baseData && Array.isArray(baseData.items) && !needsCciwRefresh && !needsZeroRefresh) {
      inflight.catch(() => {});
    } else {
      baseData = await inflight;
    }
  }

  const store = readPillarStore(config);
  const rettifiche = store.inventario_rettifiche || {};
  const masterConcMap = readMasterConciliazioneMap(config);

  const stFilter = String(storage || 'all').toUpperCase().trim();
  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];

  let items = baseData.items.map(raw => {
    const key = `${raw.magazzino_cod}::${raw.codice}`;
    const ov = rettifiche[key];
    const resolved = resolveEffectiveUnitPrice({ code: raw.codice, giobbyPrice: raw.prezzo_unitario }, masterConcMap);
    const enrichedDesc = (!raw.descrizione || raw.descrizione.toLowerCase() === String(raw.codice || '').toLowerCase())
      && resolved.desc ? resolved.desc : raw.descrizione;
    const baseUnit = roundPrice4(resolved.price || raw.prezzo_unitario);
    const baseSource = resolved.is_conciliato ? `${resolved.origin} (Magazzino & Listini)` : raw.fonte_prezzo;
    if (!ov) {
      return {
        ...raw,
        descrizione: enrichedDesc,
        prezzo_giobby: roundPrice4(raw.prezzo_unitario),
        prezzo_unitario: baseUnit,
        valore_totale: round2(raw.giacenza * baseUnit),
        fonte_prezzo: baseSource,
        senza_prezzo: baseUnit <= 0,
        rettifica_key: key,
        rettificato: false,
        escluso: false,
        rettifica_note: ''
      };
    }

    const qty = ov.giacenza != null && !Number.isNaN(ov.giacenza) ? ov.giacenza : raw.giacenza;
    const unit = ov.prezzo_unitario != null && !Number.isNaN(ov.prezzo_unitario) ? roundPrice4(ov.prezzo_unitario) : baseUnit;
    const excl = Boolean(ov.exclude);
    return {
      ...raw,
      descrizione: enrichedDesc,
      rettifica_key: key,
      giacenza_giobby: raw.giacenza,
      prezzo_giobby: roundPrice4(raw.prezzo_unitario),
      giacenza: round2(qty),
      prezzo_unitario: unit,
      valore_totale: excl ? 0 : round2(qty * unit),
      fonte_prezzo: excl
        ? 'Escluso (Rettifica)'
        : (ov.prezzo_unitario != null ? 'Rettifica manuale' : baseSource),
      senza_prezzo: !excl && unit <= 0,
      rettificato: true,
      escluso: excl,
      rettifica_note: ov.note || ''
    };
  });

  if (!includeExcluded) {
    items = items.filter(x => !x.escluso);
  }
  if (!includeZero) {
    items = items.filter(x => (Number(x.giacenza) || 0) !== 0);
  }
  if (stFilter === 'G26,CCIW,MB' || stFilter === 'G26+CCIW+MB') {
    items = items.filter(x => SUPPORTED_INVENTORY_STORAGES.has(x.magazzino_cod));
  } else if (stFilter === 'G26,CCIW' || stFilter === 'G26+CCIW') {
    items = items.filter(x => x.magazzino_cod === 'G26' || x.magazzino_cod === 'CCIW');
  } else if (stFilter === 'G26' || stFilter === 'MB' || stFilter === 'CCIW') {
    items = items.filter(x => x.magazzino_cod === stFilter);
  } else {
    // Default 'all' per Bilancio: limitato esclusivamente a G26 e MB
    items = items.filter(x => BILANCIO_STORAGES.has(x.magazzino_cod));
  }
  if (onlyNoPrice) {
    items = items.filter(x => x.senza_prezzo);
  }
  if (terms.length > 0) {
    items = items.filter(x => {
      const hay = `${x.codice} ${x.descrizione} ${x.categoria} ${x.fornitore} ${x.magazzino}`.toLowerCase();
      return terms.every(t => hay.includes(t));
    });
  }

  items.sort((a, b) => b.valore_totale - a.valore_totale || a.descrizione.localeCompare(b.descrizione));

  let g26Count = 0;
  let g26Val = 0;
  let mbCount = 0;
  let mbVal = 0;
  let noPriceCount = 0;

  for (const x of items) {
    if (x.escluso) continue;
    if (x.magazzino_cod === 'G26') {
      g26Count += 1;
      g26Val += x.valore_totale;
    } else if (x.magazzino_cod === 'MB') {
      mbCount += 1;
      mbVal += x.valore_totale;
    }
    if (x.senza_prezzo) noPriceCount += 1;
  }

  const max = Math.min(Math.max(Number(limit) || 1000, 1), 2000);
  return {
    ok: true,
    source: 'Giobby Live (/stocks/avaibility/report + /products)',
    summary: {
      totale_articoli: items.length,
      g26_articoli: g26Count,
      g26_valore: round2(g26Val),
      mb_articoli: mbCount,
      mb_valore: round2(mbVal),
      valore_totale_bilancio: round2(g26Val + mbVal),
      articoli_senza_prezzo: noPriceCount
    },
    items: items.slice(0, max)
  };
}

function normalizeDimensionsText(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/(\d)\s*[x×*]\s*(?=\d)/g, '$1x');
}

function matchesProductTerm(hayNorm, t) {
  if (t === 'naturale') {
    return /\bnaturale\b/.test(hayNorm) ? 1 : 0;
  }
  if (/^naturalizzat[oaie]?$/.test(t)) {
    return /\bnaturalizzat[oaie]?\b/.test(hayNorm) ? 1 : 0;
  }
  if (hayNorm.includes(t)) return 1;
  const dim2 = t.match(/^(\d+(?:[.,]\d+)?)x(\d+(?:[.,]\d+)?)$/);
  if (dim2) {
    const swapped = `${dim2[2]}x${dim2[1]}`;
    if (hayNorm.includes(swapped)) return 1;
  }
  if (!/\d/.test(t) && t.length >= 5 && hayNorm.includes(t.slice(1))) return 0.6;
  return 0;
}

/**
 * Ricerca rapida prezzi (acquisto e vendita) esclusivamente sui magazzini
 * G26 (GIACENZA 26) e MB (MAGAZZINO BASE PR) già caricati in AI (incluse eventuali rettifiche).
 */
export async function searchGiobbyProductsPrice(
  { query = '', sede = 'romagna', limit = 15 } = {},
  user = {},
  config = {}
) {
  const q = normalizeDimensionsText(query).trim();
  if (!q) return { ok: false, error: 'Inserisci un codice o descrizione prodotto.' };

  const inv = await getGiobbyBilancioInventario({ storage: 'G26,CCIW,MB', sede, includeZero: true, limit: 2000 }, user, config);
  if (!inv.ok) return inv;

  const stopWords = new Set(['prezzo', 'prezzi', 'costo', 'quanto', 'costa', 'di', 'del', 'della', 'il', 'la', 'un', 'una']);
  const terms = q
    .split(/\s+/)
    .map(t => t.replace(/[^\w./-]/g, ''))
    .filter(t => t.length >= 2 && !stopWords.has(t));

  const numericTerms = terms.filter(t => /\d/.test(t));
  const wantsNaturale = terms.includes('naturale');
  const wantsNaturalizzato = terms.some(t => /^naturalizzat[oaie]?$/.test(t));
  const scored = [];
  for (const it of (inv.items || [])) {
    const catUpper = String(it.categoria || '').toUpperCase();
    const extraAliases = (catUpper.includes('BANCALE IW') || /\bIW\b/.test(catUpper)) ? ' italwood' : '';
    const hay = normalizeDimensionsText(`${it.codice} ${it.descrizione} ${it.categoria} ${it.fornitore} ${it.magazzino}${extraAliases}`);
    if (wantsNaturale && !wantsNaturalizzato && !/\bnaturale\b/.test(hay)) continue;
    if (wantsNaturalizzato && !wantsNaturale && !/\bnaturalizzat[oaie]?\b/.test(hay)) continue;

    let hits = 0;
    let numericHits = 0;
    for (const t of terms) {
      const m = matchesProductTerm(hay, t);
      if (m > 0) {
        const hasDigit = /\d/.test(t);
        hits += hasDigit ? 2 * m : m;
        if (hasDigit) numericHits += 1;
      }
    }
    if (terms.length > 0 && hits < Math.min(terms.length, 2) && hits / terms.length < 0.5) continue;

    scored.push({
      score: hits + (it.prezzo_unitario > 0 || it.prezzo_vendita > 0 ? 0.1 : 0),
      numericHits,
      magazzino: `${it.magazzino_cod} (${it.magazzino})`,
      codice: it.codice,
      descrizione: it.descrizione,
      categoria: it.categoria,
      fornitore: it.fornitore,
      um: it.um,
      giacenza: it.giacenza,
      prezzo_acquisto: it.prezzo_unitario,
      prezzo_vendita: it.prezzo_vendita || 0,
      fonte: it.fonte_prezzo
    });
  }

  // Se la query contiene dimensioni/codici numerici (es. 50x10, 9010) e esistono corrispondenze esatte su tutti, tieni solo quelle
  const exactNumericMatches = numericTerms.length > 0
    ? scored.filter(x => x.numericHits === numericTerms.length)
    : [];
  const finalResults = exactNumericMatches.length > 0 ? exactNumericMatches : scored;

  finalResults.sort((a, b) => b.score - a.score || b.prezzo_acquisto - a.prezzo_acquisto);
  const max = Math.min(Math.max(Number(limit) || 50, 1), 200);
  return {
    ok: true,
    scope: 'Solo magazzini G26 (GIACENZA 26), CCIW (CV ITALWOOD) e MB (MAGAZZINO BASE PR)',
    query_terms: terms,
    total_matched: finalResults.length,
    products: finalResults.slice(0, max)
  };
}

export async function warmGiobbyCache(config = {}) {
  const status = getGiobbyLiveStatus(config);
  if (!status.romagnaConfigured) return { ok: false, skipped: true };
  await ensureDiskCacheLoaded();
  const invCached = INVENTORY_CACHE.get('inv:romagna');
  if (!invCached || (Date.now() - invCached.ts) >= INVENTORY_TTL_MS) {
    await getGiobbyBilancioInventario({ storage: 'all', sede: 'romagna', limit: 2000 }, { role: 'ADMIN' }, config);
  }
  return { ok: true };
}

/**
 * Scarica e salva su disco (`data/giobby_fta_refs_cache.json`) le descrizioni delle righe
 * delle Fatture di Acquisto (FTA) Giobby, dove spesso i fornitori indicano commessa/cliente.
 */
export async function syncGiobbyFtaRowRefs({ sede = 'romagna', maxDocs = 10000, force = false } = {}, config = {}) {
  const cachePath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
  let existing = {};
  if (!force && fs.existsSync(cachePath)) {
    try {
      existing = JSON.parse(fs.readFileSync(cachePath, 'utf8')) || {};
    } catch {
      existing = {};
    }
  }

  const session = await authenticateGiobby(sede, config);
  const headers = await fetchGiobbyPaginated(session, 'purchases/invoices', 'documentsHeaders', 100, maxDocs);

  const toFetch = headers.filter(h => {
    if (!h?.id) return false;
    const prev = existing[String(h.id)];
    if (force || !prev) return true;
    if (!Array.isArray(prev.rowDetails) && /(?:d\.?d\.?t\.?|\brif\.?)/i.test(prev.rowText || '')) {
      return true;
    }
    return false;
  });
  const chunkSize = 15;
  let fetched = 0;

  for (let i = 0; i < toFetch.length; i += chunkSize) {
    const chunk = toFetch.slice(i, i + chunkSize);
    const details = await Promise.all(chunk.map(async h => {
      try {
        const r = await fetch(`${session.apiBase}purchases/${h.id}/invoices`, {
          headers: {
            Authorization: `Bearer ${session.token}`,
            'X-Giobby-Realm': 'api-server'
          },
          signal: AbortSignal.timeout(12000)
        });
        if (!r.ok) return null;
        const j = await r.json();
        return { header: h, doc: j.document || j };
      } catch {
        return null;
      }
    }));

    for (const item of details) {
      if (!item?.header?.id) continue;
      const h = item.header;
      const rows = Array.isArray(item.doc?.rows) ? item.doc.rows : [];
      const rowDescs = rows
        .map(r => String(r?.description || '').trim())
        .filter(d => d && !/^riga di diff|^header disc/i.test(d));
      const rowDetails = rows
        .filter(r => {
          const d = String(r?.description || '').trim();
          return d && !/^riga di diff|^header disc/i.test(d);
        })
        .map(r => ({
          d: String(r.description || '').trim(),
          q: r.quantity ?? r.qty ?? null,
          p: r.price ?? r.unitPrice ?? null,
          t: r.netAmount ?? r.totalAmount ?? r.total ?? null,
          u: String(r.um || r.uom || r.unitOfMeasure || '').trim()
        }));
      const dt = formatGiobbyDate(h.docDate || h.date) || '';
      existing[String(h.id)] = {
        id: h.id,
        idDocumentType: h.idDocumentType ?? item.doc?.idDocumentType ?? null,
        docNumber: h.docNumber || h.number || String(h.id),
        docDate: dt,
        supplier: h.contactName || h.supplierName || h.companyName || '-',
        reference: String(h.reference || item.doc?.reference || '').trim(),
        note: String(h.note || item.doc?.note || '').trim(),
        netTotal: round2(Number(h.taxableAmount ?? h.netAmount ?? 0) || 0),
        total: round2(Number(h.totalAmount ?? h.taxableAmount ?? h.total) || 0),
        rowText: rowDescs.join(' | '),
        rowDetails
      };
      fetched++;
    }
  }

  writeJsonAtomic(cachePath, existing, { pretty: false });
  return {
    ok: true,
    total_headers: headers.length,
    newly_indexed: fetched,
    total_cached: Object.keys(existing).length
  };
}

export async function hydrateGiobbyFtaRowDetails(ftaIds = [], config = {}) {
  const ids = [...new Set((ftaIds || []).map(x => String(x || '').trim()).filter(Boolean))].slice(0, 15);
  const out = new Map();
  if (ids.length === 0) return out;

  const cachePath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
  let existing = {};
  if (fs.existsSync(cachePath)) {
    try { existing = JSON.parse(fs.readFileSync(cachePath, 'utf8')) || {}; } catch { existing = {}; }
  }

  const session = await authenticateGiobby('romagna', config);
  let changed = false;
  await Promise.all(ids.map(async (idStr) => {
    try {
      const r = await fetch(`${session.apiBase}purchases/${idStr}/invoices`, {
        headers: {
          Authorization: `Bearer ${session.token}`,
          'X-Giobby-Realm': 'api-server'
        },
        signal: AbortSignal.timeout(10000)
      });
      if (!r.ok) return;
      const j = await r.json();
      const doc = j.document || j;
      const rows = Array.isArray(doc?.rows) ? doc.rows : [];
      const rowDetails = rows
        .filter(row => {
          const d = String(row?.description || '').trim();
          return d && !/^riga di diff|^header disc/i.test(d);
        })
        .map(row => ({
          d: String(row.description || '').trim(),
          q: row.quantity ?? row.qty ?? null,
          p: row.price ?? row.unitPrice ?? null,
          t: row.netAmount ?? row.totalAmount ?? row.total ?? null,
          u: String(row.um || row.uom || row.unitOfMeasure || '').trim()
        }));
      out.set(idStr, rowDetails);
      const rowsNetSum = round2(rowDetails.reduce((s, rd) => {
        const t = rd.t != null ? Number(rd.t) : 0;
        return s + (Number.isFinite(t) ? t : 0);
      }, 0));
      const docNet = round2(Number(doc?.taxableAmount ?? doc?.netAmount ?? 0) || 0);
      const effectiveNet = docNet > 0 ? docNet : rowsNetSum;
      const docTot = round2(Number(doc?.totalAmount ?? doc?.total ?? 0) || 0);
      if (existing[idStr]) {
        existing[idStr].rowDetails = rowDetails;
        if (effectiveNet > 0) existing[idStr].netTotal = effectiveNet;
        if (docTot > 0) existing[idStr].total = docTot;
        if (!existing[idStr].rowText) {
          existing[idStr].rowText = rowDetails.map(x => x.d).join(' | ');
        }
        changed = true;
      }
    } catch {}
  }));

  if (changed) {
    try {
      fs.writeFileSync(cachePath, JSON.stringify(existing), 'utf8');
      invalidateJsonCache(cachePath);
    } catch {}
  }
  return out;
}

/**
 * Aggiorna i prezzi di acquisto e vendita di un prodotto direttamente su Giobby (PUT /products/product).
 */
export async function updateGiobbyProductPrices(code, purchasePrice, salesPrice, config = {}, sede = 'romagna') {
  const id = String(code || '').trim();
  if (!id) throw new Error('Codice prodotto mancante.');

  const buy = Number(purchasePrice);
  const sell = Number(salesPrice);
  if ((!Number.isFinite(buy) || buy <= 0) && (!Number.isFinite(sell) || sell <= 0)) {
    throw new Error('Almeno uno tra prezzo di acquisto o vendita deve essere > 0.');
  }

  const session = await authenticateGiobby(sede, config);
  const headers = {
    Authorization: `Bearer ${session.token}`,
    'X-Giobby-Realm': 'api-server',
    Accept: 'application/json'
  };

  let prod = null;
  if (!id.includes('/')) {
    try {
      const getRes = await fetch(`${session.apiBase}products/${encodeURIComponent(id)}`, {
        headers,
        signal: AbortSignal.timeout(15000)
      });
      if (getRes.ok) {
        const getData = await getRes.json();
        const candidate = getData.product || (Array.isArray(getData.products) ? getData.products[0] : getData);
        if (candidate && candidate.id) prod = candidate;
      }
    } catch {}
  }

  if (!prod) {
    const allProds = await fetchGiobbyPaginated(session, 'products', 'products', 200, 5000);
    prod = allProds.find(p => String(p.id || '').trim().toLowerCase() === id.toLowerCase()) || null;
  }

  if (!prod || !prod.id) {
    throw new Error(`Prodotto "${id}" non trovato su Giobby.`);
  }

  const patch = {};
  if (Number.isFinite(buy) && buy > 0) {
    patch.purchasePrice = Math.round(buy * 10000) / 10000;
  }
  if (Number.isFinite(sell) && sell > 0) {
    const roundedSell = Math.round(sell * 100) / 100;
    patch.salesPrice = roundedSell;
    const vatCoeff = Number(prod.vatCoeff) || 0;
    if (vatCoeff > 0) {
      patch.salesPriceIncludeVat = Math.round(roundedSell * (1 + vatCoeff / 100) * 10000) / 10000;
    }
  }

  const putRes = await fetch(`${session.apiBase}products/product`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...prod, ...patch }),
    signal: AbortSignal.timeout(15000)
  });

  const putData = await putRes.json().catch(() => ({}));
  if (!putRes.ok || (putData.responseCode && putData.responseCode !== 200)) {
    throw new Error(putData.userMessage || putData.developerMessage || `Errore aggiornamento Giobby (HTTP ${putRes.status})`);
  }

  INVENTORY_CACHE.clear();
  persistDiskCache();
  return {
    ok: true,
    id: prod.id,
    purchasePrice: patch.purchasePrice ?? prod.purchasePrice ?? 0,
    salesPrice: patch.salesPrice ?? prod.salesPrice ?? 0
  };
}

async function extractDdtOrInvoiceWithGeminiVision({ mimeType, base64Data, fileName = '' }, config = {}) {
  const apiKey = String(config.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY non configurata: impossibile leggere scansioni/immagini DDT.');
  }
  const prompt = [
    'Analizza questa scansione o PDF di un DDT fornitore o Fattura di acquisto italiana.',
    'Restituisci ESCLUSIVAMENTE un oggetto JSON valido (senza markdown o testo extra) con questa struttura:',
    '{',
    '  "doc_kind": "DDT" | "FATTURA",',
    '  "supplier_name": "Ragione sociale fornitore",',
    '  "doc_number": "Numero documento",',
    '  "doc_date": "YYYY-MM-DD",',
    '  "of_number": "Eventuale numero ordine fornitore / ODA citato (o stringa vuota)",',
    '  "reference": "Eventuale riferimento commessa / cantiere / cliente (o stringa vuota)",',
    '  "rows": [',
    '    { "code": "Codice articolo fornitore o vuoto", "description": "Descrizione articolo", "qty": 1, "uom": "PZ/MQ/ML/NR", "price": 0 }',
    '  ]',
    '}',
    'Escludi righe di solo trasporto/imballo/note generiche se non sono articoli, oppure includile solo se rilevanti. Usa numeri decimali con il punto.'
  ].join('\n');

  const model = String(config.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{
        role: 'user',
        parts: [
          { text: prompt },
          { inlineData: { mimeType: mimeType || 'image/jpeg', data: base64Data } }
        ]
      }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
      }
    }),
    signal: AbortSignal.timeout(45000)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json?.error?.message || `Errore Gemini Vision (HTTP ${res.status})`);
  }
  const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const cleanJson = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  const parsed = JSON.parse(cleanJson || '{}');
  return {
    doc_kind: String(parsed.doc_kind || 'DDT').toUpperCase(),
    supplier_name: String(parsed.supplier_name || '').trim(),
    doc_number: String(parsed.doc_number || '').trim(),
    doc_date: String(parsed.doc_date || new Date().toISOString().slice(0, 10)).slice(0, 10),
    of_number: String(parsed.of_number || '').trim(),
    reference: String(parsed.reference || '').trim(),
    rows: Array.isArray(parsed.rows)
      ? parsed.rows.map(r => ({
          code: String(r?.code || '').trim(),
          description: String(r?.description || '').trim(),
          qty: Number(r?.qty) > 0 ? Number(r.qty) : 1,
          uom: String(r?.uom || 'PZ').trim().toUpperCase(),
          price: Number(r?.price) > 0 ? Number(r.price) : 0
        })).filter(r => r.description || r.code)
      : [],
    parser: `gemini-vision (${fileName || 'scan'})`
  };
}

const CONTACTS_CACHE = new Map();
const CONTACTS_CACHE_TTL_MS = 15 * 60 * 1000;

async function getGiobbySupplierContactsList(session) {
  const cacheKey = `contacts:${session?.sede || 'default'}`;
  const cached = CONTACTS_CACHE.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < CONTACTS_CACHE_TTL_MS) {
    return cached.items;
  }
  const contacts = await fetchGiobbyPaginated(session, 'contacts', 'contacts', 200, 5000);
  const byId = new Map();
  for (const c of contacts) {
    const id = Number(c?.id || c?.idContact || 0);
    const name = String(
      c?.companyName || c?.businessName || c?.ragioneSociale || c?.name || `${c?.firstName || ''} ${c?.lastName || ''}`
    ).trim();
    if (!id || !name || c?.vendorDeleted) continue;
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        name,
        idVendor: String(c?.idVendor || '').trim(),
        isSupplier: Boolean(c?.idVendor || c?.isSupplier || c?.supplier)
      });
    }
  }
  const items = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'it'));
  CONTACTS_CACHE.set(cacheKey, { ts: Date.now(), items });
  return items;
}

function matchSupplierInList(suppliers = [], supplierName = '') {
  const target = String(supplierName || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').trim();
  if (!target || !Array.isArray(suppliers) || suppliers.length === 0) return null;
  const tokens = target.split(/\s+/).filter(t => t.length >= 3 && !['srl', 'spa', 'snc', 'sas', 'srls'].includes(t));
  if (tokens.length === 0) return null;
  let best = null;
  let bestScore = 0;
  for (const c of suppliers) {
    const nameLow = String(c.name || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').trim();
    if (!nameLow) continue;
    const hits = tokens.filter(t => nameLow.includes(t)).length;
    if (hits === 0) continue;
    const exactBonus = nameLow === target ? 10 : (nameLow.includes(target) || target.includes(nameLow) ? 3 : 0);
    const supBonus = c.idVendor ? 4 : (c.isSupplier ? 1 : 0);
    const score = hits * 2 + exactBonus + supBonus;
    if (score > bestScore || (score === bestScore && best && c.id < best.id)) {
      bestScore = score;
      best = { id: c.id, name: c.name, idVendor: c.idVendor || '' };
    }
  }
  return best;
}

async function lookupGiobbySupplierContact(session, supplierName = '') {
  try {
    const list = await getGiobbySupplierContactsList(session);
    return matchSupplierInList(list, supplierName);
  } catch {
    return null;
  }
}

export async function parseDdtOrInvoiceForEm(
  { fileName = '', mimeType = '', base64Data = '', sede = 'romagna' } = {},
  config = {}
) {
  const b64 = String(base64Data || '').replace(/^data:[^;]+;base64,/i, '').trim();
  if (!b64) return { ok: false, error: 'File vuoto o mancante.' };

  const lowerName = String(fileName || '').toLowerCase();
  const mime = String(mimeType || '').toLowerCase();
  const buf = Buffer.from(b64, 'base64');

  let extracted = null;
  if (lowerName.endsWith('.xml') || mime.includes('xml')) {
    const xmlStr = buf.toString('utf8');
    const p = parseFatturaPaXml(xmlStr, fileName);
    extracted = {
      doc_kind: 'FATTURA',
      supplier_name: p.supplier_name || p.supplierName || '',
      doc_number: p.invoice_number || p.invoiceNumber || '',
      doc_date: String(p.invoice_date || p.invoiceDate || new Date().toISOString().slice(0, 10)).slice(0, 10),
      of_number: '',
      reference: (p.ddt_ref || p.ddtRef) ? `Rif. DDT ${p.ddt_ref || p.ddtRef}` : '',
      rows: (p.items || []).map(it => ({
        code: String(it.supplier_item_code || '').trim(),
        description: String(it.description || '').trim(),
        qty: Number(it.qty) > 0 ? Number(it.qty) : 1,
        uom: String(it.uom || 'PZ').trim().toUpperCase(),
        price: Number(it.unit_price ?? it.net_price ?? it.unit_price_list ?? it.list_price) > 0
          ? Number(it.unit_price ?? it.net_price ?? it.unit_price_list ?? it.list_price)
          : 0
      })),
      parser: 'fatturapa-xml'
    };
  } else if (lowerName.endsWith('.pdf') || mime === 'application/pdf') {
    let textParsed = null;
    try {
      textParsed = parseCourtesyInvoicePdf(buf, fileName);
    } catch {
      textParsed = null;
    }
    if (textParsed && Array.isArray(textParsed.items) && textParsed.items.length > 0) {
      extracted = {
        doc_kind: 'FATTURA/DDT',
        supplier_name: textParsed.supplier_name || textParsed.supplierName || '',
        doc_number: textParsed.invoice_number || textParsed.invoiceNumber || '',
        doc_date: String(textParsed.invoice_date || textParsed.invoiceDate || new Date().toISOString().slice(0, 10)).slice(0, 10),
        of_number: '',
        reference: (textParsed.ddt_ref || textParsed.ddtRef) ? `Rif. DDT ${textParsed.ddt_ref || textParsed.ddtRef}` : '',
        rows: textParsed.items.map(it => ({
          code: String(it.supplier_item_code || '').trim(),
          description: String(it.description || '').trim(),
          qty: Number(it.qty) > 0 ? Number(it.qty) : 1,
          uom: String(it.uom || 'PZ').trim().toUpperCase(),
          price: Number(it.unit_price ?? it.net_price ?? it.unit_price_list ?? it.list_price) > 0
            ? Number(it.unit_price ?? it.net_price ?? it.unit_price_list ?? it.list_price)
            : 0
        })),
        parser: 'pdf-text'
      };
    } else {
      extracted = await extractDdtOrInvoiceWithGeminiVision({ mimeType: 'application/pdf', base64Data: b64, fileName }, config);
    }
  } else {
    extracted = await extractDdtOrInvoiceWithGeminiVision({ mimeType: mime || 'image/jpeg', base64Data: b64, fileName }, config);
  }

  let matchedSupplier = null;
  let availableSuppliers = [];
  let giobbyCategories = [];
  try {
    const session = await authenticateGiobby(sede, config);
    const [supRes, grpRes] = await Promise.all([
      getGiobbySupplierContactsList(session),
      fetchGiobbyProductGroups(session)
    ]);
    availableSuppliers = supRes;
    matchedSupplier = matchSupplierInList(availableSuppliers, extracted.supplier_name);
    giobbyCategories = (grpRes || []).map(g => String(g?.description || g?.name || '').trim()).filter(c => c && c !== '-');
  } catch {
    matchedSupplier = null;
  }

  // Match righe con codici articolo Giobby in cache (G26 / CCIW / MB) + verifica prezzi di acquisto + verifica EM esistente
  await ensureDiskCacheLoaded();
  const invItems = INVENTORY_CACHE.get(`inv:${sede}`)?.items || [];
  const existingCodes = new Set(invItems.map(x => String(x.codice || '').trim().toUpperCase()).filter(Boolean));
  const availableCategories = [...new Set([
    ...giobbyCategories,
    ...invItems.map(x => String(x.categoria || '').trim()).filter(c => c && c !== '-')
  ])].sort((a, b) => a.localeCompare(b, 'it'));

  let crusData = null;
  try {
    const { loadCruscottoStore } = await import('./cruscotto.js');
    crusData = loadCruscottoStore(config);
  } catch {
    crusData = null;
  }
  const priceIndex = buildPurchasePriceIndex(config, crusData);

  // Cerca Ordini a Fornitore (OF) collegati al DDT (es. "rif. ordine n. 321 Margo Antonini-E6DT") per recuperare il codice interno articolo (es. "MARGO ANTONINI PAR")
  const supNameForOf = matchedSupplier?.name || extracted.supplier_name || '';
  const supTokensOf = String(supNameForOf).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length >= 3 && !['srl', 'spa', 'snc', 'sas', 'srls'].includes(t));
  const scanRefAll = `${extracted.of_number || ''} ${extracted.reference || ''}`.trim();
  const ofNumMatch = String(extracted.of_number || '').trim() || (scanRefAll.match(/(?:ord(?:ine)?|oda|of)\s*(?:n\.?|nr\.?|#)?\s*(\d{1,6})/i)?.[1] || '');
  const scanCommOf = [...new Set((scanRefAll.toUpperCase().match(/\b[A-Z][0-9][A-Z0-9]{2,4}\b/g) || []))];
  const scanRefTokOf = scanRefAll.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 4);

  const matchedOfDocs = (crusData?.giobbyDocs || [])
    .filter(d => String(d?.doc_type || '').toUpperCase() === 'OF')
    .map(d => {
      const dSup = String(d.contact_name || '').toLowerCase();
      const supOk = supTokensOf.length > 0 && supTokensOf.some(t => dSup.includes(t));
      const dNum = String(d.doc_number || '').trim();
      const numOk = Boolean(ofNumMatch && dNum && dNum.replace(/^0+/, '') === ofNumMatch.replace(/^0+/, ''));
      const dRef = String(d.reference || '').trim();
      const dRefLow = dRef.toLowerCase();
      const dComm = [...new Set((dRef.toUpperCase().match(/\b[A-Z][0-9][A-Z0-9]{2,4}\b/g) || []))];
      const commOk = scanCommOf.length > 0 && scanCommOf.some(c => dComm.includes(c));
      const refTokOk = scanRefTokOf.length > 0 && scanRefTokOf.some(t => dRefLow.includes(t));
      const score = (numOk ? 5 : 0) + (commOk ? 4 : 0) + (supOk ? 2 : 0) + (refTokOk ? 1 : 0);
      return { doc: d, score, numOk, commOk, supOk };
    })
    .filter(x => (x.numOk && x.supOk) || (x.commOk && x.supOk) || x.score >= 6)
    .sort((a, b) => b.score - a.score);

  const enrichedRows = (extracted.rows || []).map(r => {
    const cLow = String(r.code || '').trim().toLowerCase();
    const dTokens = String(r.description || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 3);
    const rQty = Number(r.qty) || 0;

    // 1. Cerca prima il codice interno nell'Ordine a Fornitore (OF) abbinato
    let matchedOfCode = '';
    let matchedOfNumber = '';
    let matchedOfId = '';
    let matchedOfUm = '';
    for (const cand of matchedOfDocs) {
      const ofProdRows = (cand.doc.rows || []).filter(er => String(er?.code || '').trim());
      if (ofProdRows.length === 0) continue;
      let bestEr = null;
      let bestErScore = 0;
      for (const er of ofProdRows) {
        const erDescLow = String(er.description || '').toLowerCase();
        const tokHits = dTokens.filter(t => erDescLow.includes(t)).length;
        const erQty = Number(er.qty) || 0;
        const qtyOk = rQty > 0 && erQty > 0 && Math.abs(rQty - erQty) <= Math.max(0.05, rQty * 0.01);
        const erScore = tokHits * 2 + (qtyOk ? 3 : 0) + (ofProdRows.length === 1 && cand.numOk ? 2 : 0);
        if (erScore > bestErScore) {
          bestErScore = erScore;
          bestEr = er;
        }
      }
      if (bestEr && bestErScore >= 4) {
        matchedOfCode = String(bestEr.code).trim();
        matchedOfNumber = String(cand.doc.doc_number || '').trim();
        matchedOfId = String(cand.doc.giobby_id || String(cand.doc.id || '').replace(/^DOC-OF-/i, '')).trim();
        matchedOfUm = String(bestEr.um || '').trim().toUpperCase();
        break;
      }
    }

    let matchedProd = matchedOfCode
      ? invItems.find(x => String(x.codice || '').trim().toLowerCase() === matchedOfCode.toLowerCase())
      : null;
    if (!matchedProd && cLow) {
      matchedProd = invItems.find(x => String(x.codice || '').trim().toLowerCase() === cLow) || null;
    }
    if (!matchedProd && dTokens.length >= 2) {
      const longTokens = dTokens.filter(w => w.length >= 4);
      if (longTokens.length >= 2) {
        matchedProd = invItems.find(x => {
          const hay = `${x.codice} ${x.descrizione}`.toLowerCase();
          return longTokens.slice(0, 2).every(t => hay.includes(t));
        });
      }
    }

    const est = priceIndex
      ? estimateRowPurchaseCost({ item_code: matchedProd?.codice || matchedOfCode || r.code, description: r.description, qty: r.qty || 1, uom: r.uom }, priceIndex)
      : null;
    const giobbyBuy = Number(matchedProd?.prezzo_unitario) || 0;
    const estBuy = Number(est?.unit_price) || 0;
    const expectedPrice = giobbyBuy > 0 ? giobbyBuy : (estBuy > 0 ? estBuy : 0);
    const expectedSource = giobbyBuy > 0
      ? `Giobby (${matchedProd.fonte_prezzo || matchedProd.magazzino_cod})`
      : (estBuy > 0 ? (est.source || 'Storico Acquisti') : '');

    const docPrice = Number(r.price) || 0;
    let priceDiff = null;
    let priceDiffPct = null;
    let priceStatus = 'no_ref_price';
    if (docPrice <= 0) {
      priceStatus = 'no_doc_price';
    } else if (expectedPrice > 0) {
      priceDiff = Math.round((docPrice - expectedPrice) * 10000) / 10000;
      priceDiffPct = Math.round(((docPrice - expectedPrice) / expectedPrice) * 1000) / 10;
      if (priceDiffPct >= 1) priceStatus = 'higher';
      else if (priceDiffPct <= -1) priceStatus = 'lower';
      else priceStatus = 'ok';
    }

    const autoCode = matchedOfCode
      ? matchedOfCode
      : (matchedProd
        ? String(matchedProd.codice)
        : (r.code ? String(r.code).trim().toUpperCase() : generateAutoProductCode(extracted.supplier_name, r.description, existingCodes)));

    return {
      ...r,
      idMaterial: autoCode,
      matched_of_number: matchedOfNumber,
      matched_of_id: matchedOfId,
      is_new_product: !matchedProd && !matchedOfCode,
      product_type: r.code || '',
      secondary_code: '',
      category: matchedProd?.categoria && matchedProd.categoria !== '-' ? matchedProd.categoria : '',
      uom: (matchedProd?.um && matchedProd.um !== '-') ? matchedProd.um : ((matchedOfUm && matchedOfUm !== '-') ? matchedOfUm : (r.uom || 'PZ')),
      matched_catalog_desc: matchedProd ? matchedProd.descrizione : '',
      expected_price: expectedPrice > 0 ? Math.round(expectedPrice * 10000) / 10000 : 0,
      expected_price_source: expectedSource,
      price_diff: priceDiff,
      price_diff_pct: priceDiffPct,
      price_status: priceStatus
    };
  });

  const existingEmMatches = findExistingEmMatches(
    {
      supplierName: matchedSupplier?.name || extracted.supplier_name,
      docNumber: extracted.doc_number,
      docDate: extracted.doc_date,
      reference: [extracted.reference, extracted.of_number].filter(Boolean).join(' '),
      rows: enrichedRows
    },
    crusData
  );

  const priceCheckSummary = {
    total_rows: enrichedRows.length,
    with_doc_price: enrichedRows.filter(x => (Number(x.price) || 0) > 0).length,
    alerts_higher: enrichedRows.filter(x => x.price_status === 'higher').length,
    savings_lower: enrichedRows.filter(x => x.price_status === 'lower').length,
    matches_ok: enrichedRows.filter(x => x.price_status === 'ok').length
  };

  return {
    ok: true,
    ...extracted,
    rows: enrichedRows,
    matched_supplier: matchedSupplier,
    matched_of_id: enrichedRows.find(r => r.matched_of_id)?.matched_of_id || '',
    matched_of_number: enrichedRows.find(r => r.matched_of_number)?.matched_of_number || '',
    available_suppliers: availableSuppliers,
    em_already_exists: existingEmMatches.some(m => m.score >= 2),
    existing_em_matches: existingEmMatches,
    price_check_summary: priceCheckSummary,
    available_categories: availableCategories,
    available_storages: [
      { id: 'G26', label: 'G26 — GIACENZA 26' },
      { id: 'CCIW', label: 'CCIW — CV ITALWOOD' },
      { id: 'MB', label: 'MB — MAGAZZINO BASE PR' }
    ]
  };
}

function generateAutoProductCode(supplierName = '', description = '', existingCodes = new Set()) {
  const supPrefix = String(supplierName || 'PRO')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 3) || 'PRO';
  const words = String(description || 'ART')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2 && !['DA', 'DI', 'PER', 'CON', 'IN', 'LT', 'ML', 'MQ', 'PZ', 'KG'].includes(w))
    .slice(0, 2)
    .map(w => w.slice(0, 4));
  const base = `${supPrefix}-${words.join('-') || 'ART'}`.slice(0, 16);
  let candidate = base;
  let n = 1;
  while (existingCodes.has(candidate)) {
    n += 1;
    candidate = `${base.slice(0, 13)}-${n}`;
  }
  existingCodes.add(candidate);
  return candidate;
}

async function createGiobbySupplierContact(session, supplierName = '') {
  const name = String(supplierName || '').trim();
  if (!name) throw new Error('Nome fornitore obbligatorio per crearlo su Giobby.');
  const res = await fetch(`${session.apiBase}contacts`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.token}`,
      'X-Giobby-Realm': 'api-server',
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ type: 'COMPANY', name }),
    signal: AbortSignal.timeout(15000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || (data.responseCode && data.responseCode >= 400)) {
    throw new Error(data.userMessage || data.developerMessage || `Errore creazione fornitore su Giobby (HTTP ${res.status})`);
  }
  const id = Number(data?.id || data?.contact?.id || data?.document?.id || 0);
  if (!id) throw new Error('Giobby ha creato il fornitore ma non ha restituito l ID contatto.');
  return { id, name };
}

async function fetchGiobbyProductGroups(session) {
  try {
    const res = await fetch(`${session.apiBase}productsgroups`, {
      headers: {
        Authorization: `Bearer ${session.token}`,
        'X-Giobby-Realm': 'api-server',
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) return [];
    const json = await res.json().catch(() => ({}));
    return Array.isArray(json) ? json : (Array.isArray(json?.productsGroups) ? json.productsGroups : unwrapList(json));
  } catch {
    return [];
  }
}

function sanitizeGiobbyProductId(rawCode = '') {
  const cleaned = String(rawCode || '')
    .trim()
    .toUpperCase()
    .replace(/[\/\\]+/g, '-')
    .replace(/[^A-Z0-9._\-\s]/g, '');
  return cleaned.slice(0, 25).trim();
}

async function upsertGiobbyProduct(session, row, { supplierName = '', targetStorage = 'G26', createIfMissing = true, updatePricelist = true, productGroups = [] } = {}) {
  const rawCode = String(row.idMaterial || '').trim();
  if (!rawCode) return { skipped: true };
  const headers = {
    Authorization: `Bearer ${session.token}`,
    'X-Giobby-Realm': 'api-server',
    Accept: 'application/json'
  };

  const fetchExistingById = async (candidateId) => {
    if (!candidateId || /[\/\\]/.test(candidateId)) return null;
    try {
      const getRes = await fetch(`${session.apiBase}products/${encodeURIComponent(candidateId)}`, {
        headers,
        signal: AbortSignal.timeout(12000)
      });
      if (getRes.ok) {
        const getJson = await getRes.json().catch(() => ({}));
        if (getJson?.product?.id) return getJson.product;
      }
    } catch {}
    return null;
  };

  let code = rawCode;
  let existing = await fetchExistingById(code);
  if (!existing) {
    const safeCode = sanitizeGiobbyProductId(rawCode);
    if (safeCode && safeCode !== code) {
      const existingSafe = await fetchExistingById(safeCode);
      if (existingSafe) {
        existing = existingSafe;
        code = existingSafe.id;
      } else {
        code = safeCode;
      }
    }
  }

  const buyPrice = Number(row.price) > 0 ? Math.round(Number(row.price) * 10000) / 10000 : 0;
  const sellPrice = buyPrice > 0 ? Math.round(buyPrice * 1.60 * 100) / 100 : 0;
  const catText = String(row.category || '').trim();
  const matchedGroup = catText
    ? productGroups.find(g => String(g?.description || g?.name || '').trim().toLowerCase() === catText.toLowerCase())
    : null;

  if (!existing && createIfMissing) {
    const payload = {
      id: code,
      basicCode: String(row.secondary_code || '').trim(),
      barcode: String(row.barcode || '').trim(),
      ...(row.product_type ? { typeDesc: String(row.product_type).trim() } : {}),
      description: String(row.description || code).trim(),
      description_IT: String(row.description || code).trim(),
      ...(matchedGroup?.id ? { idMaterialGroup: matchedGroup.id } : {}),
      ...(catText ? { materialGroupDesc: catText } : {}),
      um: String(row.uom || 'PZ').trim().toUpperCase(),
      manufacturer: String(supplierName || '').trim(),
      defaultStorage: targetStorage,
      stockEnabled: true,
      salesEnabled: true,
      pricelistEnabled: true,
      purchasePrice: buyPrice,
      salesPrice: updatePricelist ? sellPrice : 0,
      idVat: '22',
      vatCoeff: 22,
      purchaseVat: '22',
      purchaseVatCoeff: 22
    };
    const postRes = await fetch(`${session.apiBase}products/product`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
    const postData = await postRes.json().catch(() => ({}));
    if (!postRes.ok || (postData.responseCode && postData.responseCode >= 400)) {
      const details = [postData.userMessage, postData.developerMessage, postData.message, Array.isArray(postData.errors) ? postData.errors.map(e => e?.message || JSON.stringify(e)).join('; ') : '']
        .filter(Boolean)
        .filter((v, i, a) => a.indexOf(v) === i)
        .join(' — ');
      // Se il prodotto esiste già su Giobby (es. codice già assegnato), prosegui usando il prodotto esistente
      if (/gi[àa]\s*(assegnato|esistente|presente)|already\s*exists/i.test(details)) {
        return { existing: true, code };
      }
      throw new Error(details || `Errore creazione prodotto ${code} (HTTP ${postRes.status})`);
    }
    return { created: true, code };
  }

  const barcodeVal = String(row.barcode || '').trim();
  if (existing && updatePricelist && (buyPrice > 0 || barcodeVal || row.secondary_code || catText || (row.uom && existing.um === '-'))) {
    const patch = {
      ...existing,
      ...(barcodeVal ? { barcode: barcodeVal } : {}),
      ...(row.secondary_code ? { basicCode: String(row.secondary_code).trim() } : {}),
      ...(matchedGroup?.id ? { idMaterialGroup: matchedGroup.id } : {}),
      ...(catText ? { materialGroupDesc: catText } : {}),
      ...(row.uom ? { um: String(row.uom).trim().toUpperCase() } : {}),
      ...(buyPrice > 0 ? { purchasePrice: buyPrice } : {}),
      ...(sellPrice > 0 && !(Number(existing.salesPrice) > 0) ? { salesPrice: sellPrice } : {})
    };
    const putRes = await fetch(`${session.apiBase}products/product`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(15000)
    });
    if (putRes.ok) {
      const putJson = await putRes.json().catch(() => ({}));
      if (!putJson.responseCode || putJson.responseCode < 400) {
        return { updated: true, code, product: { ...existing, ...patch } };
      }
    }
  }
  return { existing: true, code, product: existing };
}

function findExistingEmMatches({ supplierName = '', docNumber = '', reference = '', rows = [] } = {}, crusData = null) {
  const emDocs = (crusData?.giobbyDocs || []).filter(d => String(d?.doc_type || '').toUpperCase() === 'EM');
  if (emDocs.length === 0) return [];

  const supTokens = String(supplierName || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 3 && !['srl', 'spa', 'snc', 'sas', 'srls', 'unipersonale'].includes(t));

  // Rimuovi l'eventuale anno finale (es. "260007173 / 2026" -> "260007173") per evitare falsi match sulla data 2026
  const rawDoc = String(docNumber || '').trim();
  const docCore = rawDoc.replace(/(?:\s*[\/\-]\s*|\s+)20\d{2}$/, '').trim() || rawDoc;
  const docDigitsFull = docCore.replace(/[^0-9]/g, '').replace(/^0+/, '');
  const lastDigits = docDigitsFull.length > 4 ? docDigitsFull.slice(-4) : docDigitsFull;
  const isBareYear = /^20\d{2}$/.test(lastDigits);
  const lastDigitsRx = (lastDigits.length >= 2 && !isBareYear)
    ? new RegExp(`(?:^|\\D)0*${lastDigits.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\D|$)`)
    : null;
  const docCoreLow = docCore.toLowerCase();

  const scanRefStr = String(reference || '').trim();
  const extractCommCodes = (txt) => {
    const m = String(txt || '').toUpperCase().match(/\b[A-Z][0-9][A-Z0-9]{2,4}\b/g);
    return m ? [...new Set(m)] : [];
  };
  const scanCommCodes = extractCommCodes(scanRefStr);
  const scanRefTokens = scanRefStr.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 4);

  const matches = [];
  for (const em of emDocs) {
    const emSup = String(em.contact_name || '').toLowerCase();
    const supplierMatch = supTokens.length > 0 && supTokens.some(t => emSup.includes(t));

    const emDocNum = String(em.doc_number || '').trim();
    const emHay = [
      emDocNum,
      em.reference || '',
      em.note || '',
      ...(em.rows || []).map(r => r.description || '')
    ].join(' ').toLowerCase();

    const docNumMatch = Boolean(
      (docCoreLow.length >= 2 && emHay.includes(docCoreLow)) ||
      (lastDigitsRx && (lastDigitsRx.test(emDocNum.toLowerCase()) || lastDigitsRx.test(emHay)))
    );

    const emRefFull = `${em.reference || ''} ${em.commessa_code || ''}`.trim();
    const emCommCodes = extractCommCodes(emRefFull);
    const emRefLow = emRefFull.toLowerCase();
    const refMatch = Boolean(
      (scanCommCodes.length > 0 && scanCommCodes.some(c => emCommCodes.includes(c))) ||
      (scanRefTokens.length > 0 && scanRefTokens.some(t => emRefLow.includes(t)))
    );

    // Senza match sul N° doc, se entrambi hanno un riferimento/commessa ma non coincidono affatto, non è la stessa EM
    if (!docNumMatch && (scanCommCodes.length > 0 || scanRefTokens.length > 0) && emRefFull && !refMatch) {
      continue;
    }

    const emRows = Array.isArray(em.rows) ? em.rows : [];
    const matchedRows = [];
    let qtyMatchedCount = 0;

    for (const r of (rows || [])) {
      const rCode = String(r.idMaterial || r.code || '').trim().toLowerCase();
      const rTokens = String(r.description || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 4);
      const rQty = Number(r.qty) || 0;

      const hit = emRows.find(er => {
        const erCode = String(er.code || '').trim().toLowerCase();
        const erDesc = String(er.description || '').toLowerCase();
        if (rCode && rCode.length >= 2 && erCode && (erCode === rCode || erCode.includes(rCode) || rCode.includes(erCode))) return true;
        if (rTokens.length >= 2) return rTokens.slice(0, 2).every(t => erDesc.includes(t));
        if (rTokens.length === 1) return erDesc.includes(rTokens[0]);
        return false;
      });
      if (hit) {
        const emQty = Number(hit.qty) || 0;
        const qtyOk = rQty > 0 && emQty > 0 && Math.abs(rQty - emQty) <= Math.max(0.05, rQty * 0.01);
        if (qtyOk) qtyMatchedCount += 1;
        matchedRows.push({
          doc_code: String(r.idMaterial || r.code || '').trim(),
          doc_desc: r.description,
          doc_qty: rQty,
          em_code: String(hit.code || '').trim(),
          em_desc: hit.description,
          em_qty: emQty,
          qty_match: qtyOk
        });
      }
    }

    if (!((supplierMatch && docNumMatch) || (supplierMatch && qtyMatchedCount > 0) || (docNumMatch && matchedRows.length > 0))) {
      continue;
    }

    const reasons = [];
    if (supplierMatch) reasons.push('Fornitore');
    if (docNumMatch) reasons.push(`N° doc (${docCore || lastDigits})`);
    if (refMatch) reasons.push('Riferimento/Commessa');
    if (matchedRows.length > 0) reasons.push(`${matchedRows.length}/${(rows || []).length} prodotti (${qtyMatchedCount} q.tà OK)`);

    let score = (supplierMatch ? 1 : 0) + (docNumMatch ? 2 : 0) + (refMatch ? 2 : 0) + (matchedRows.length > 0 ? 1 : 0) + (qtyMatchedCount > 0 ? 1 : 0);
    const gid = em.giobby_id || String(em.id || '').replace(/^DOC-EM-/i, '');
    matches.push({
      id: gid,
      doc_number: emDocNum || '-',
      doc_date: String(em.doc_date || '').slice(0, 10),
      supplier: em.contact_name || '-',
      reference: String(em.reference || '').trim(),
      note: String(em.note || '').trim(),
      commessa_code: String(em.commessa_code || '').trim(),
      giobby_url: em.giobby_url || (gid ? buildGiobbyDocUrl('EM', gid) : ''),
      match_reasons: reasons,
      matched_rows: matchedRows,
      score
    });
  }

  matches.sort((a, b) => b.score - a.score || String(b.doc_date || '').localeCompare(String(a.doc_date || '')));
  return matches.slice(0, 5);
}

export async function createGiobbyGoodsReceipt(
  {
    sede = 'romagna',
    idContact = null,
    supplierName = '',
    docDate = '',
    docNumber = '',
    reference = '',
    note = '',
    idStorage = 'G26',
    createSupplierIfMissing = true,
    createNewProducts = true,
    updatePricelist = true,
    matchedOfId = '',
    rows = []
  } = {},
  user = {},
  config = {}
) {
  const role = String(user?.role || '').toUpperCase();
  if (role && role !== 'ADMIN' && role !== 'MAGAZZINO') {
    return { ok: false, error: 'Solo Admin o Magazzino possono creare Entrate Merci su Giobby.' };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { ok: false, error: 'Inserisci almeno una riga prodotto per creare l Entrata Merci.' };
  }
  const targetStorage = String(idStorage || 'G26').toUpperCase().trim();
  const session = await authenticateGiobby(sede, config);
  const headers = {
    Authorization: `Bearer ${session.token}`,
    'X-Giobby-Realm': 'api-server',
    Accept: 'application/json',
    'Content-Type': 'application/json'
  };

  let createdSupplierId = null;
  let resolvedContactId = Number(idContact) || 0;
  let resolvedVendorCode = '';
  try {
    const supList = await getGiobbySupplierContactsList(session);
    if (resolvedContactId) {
      resolvedVendorCode = supList.find(s => s.id === resolvedContactId)?.idVendor || '';
    } else if (supplierName) {
      const found = matchSupplierInList(supList, supplierName);
      if (found?.id) {
        resolvedContactId = found.id;
        resolvedVendorCode = found.idVendor || '';
      }
    }
  } catch {}
  if (!resolvedContactId && supplierName) {
    const found = await lookupGiobbySupplierContact(session, supplierName);
    if (found?.id) {
      resolvedContactId = found.id;
      resolvedVendorCode = found.idVendor || '';
    } else if (createSupplierIfMissing) {
      const created = await createGiobbySupplierContact(session, supplierName);
      resolvedContactId = created.id;
      createdSupplierId = created.id;
    }
  }
  if (!resolvedContactId) {
    return { ok: false, error: `Fornitore "${supplierName || '-'}" non trovato su Giobby: indica l ID contatto Giobby.` };
  }

  // Crea eventuali prodotti nuovi su Giobby (generando codice automatico se mancante) e aggiorna listino
  let createdProductsCount = 0;
  let updatedPricelistCount = 0;
  if (createNewProducts || updatePricelist) {
    const existingCodes = new Set((INVENTORY_CACHE.get(`inv:${sede}`)?.items || []).map(x => String(x.codice || '').trim().toUpperCase()).filter(Boolean));
    const productGroups = await fetchGiobbyProductGroups(session);
    for (const r of rows) {
      if (!r.idMaterial && createNewProducts) {
        r.idMaterial = generateAutoProductCode(supplierName, r.description, existingCodes);
      }
      if (r.idMaterial) {
        const resProd = await upsertGiobbyProduct(session, r, {
          supplierName,
          targetStorage: r.idStorage || targetStorage,
          createIfMissing: createNewProducts,
          updatePricelist,
          productGroups
        });
        if (resProd?.code) r.idMaterial = resProd.code;
        if (resProd?.product) {
          if (resProd.product.um && resProd.product.um !== '-') r._giobbyUm = resProd.product.um;
          if (resProd.product.purchaseAccountCode) r._giobbyAcc = resProd.product.purchaseAccountCode;
        }
        if (resProd.created) createdProductsCount += 1;
        if (resProd.created || resProd.updated) updatedPricelistCount += 1;
      }
    }
  }

  if (updatePricelist) {
    const pillar = readPillarStore(config);
    if (!pillar.conciliazione_prezzi || typeof pillar.conciliazione_prezzi !== 'object') {
      pillar.conciliazione_prezzi = {};
    }
    for (const r of rows) {
      const p = Number(r.price) || 0;
      if (p > 0 && r.idMaterial) {
        const k = String(r.idMaterial).toUpperCase().trim();
        pillar.conciliazione_prezzi[k] = {
          codice: k,
          descrizione: String(r.description || '').trim(),
          purchasePrice: Math.round(p * 10000) / 10000,
          salesPrice: Math.round(p * 1.60 * 100) / 100,
          note: docNumber ? `EM ${docNumber} (${supplierName || '-'})` : `EM (${supplierName || '-'})`,
          updatedBy: user?.user || user?.role || 'ADMIN',
          updatedAt: new Date().toISOString()
        };
      }
    }
    writePillarStore(pillar, config);
    resetPurchasePriceCache();
    INVENTORY_CACHE.clear();
  persistDiskCache();
  }

  // Recupera idBu e idNumerator reali da una EM esistente su Giobby
  let idBu = 'U1';
  let idNumerator = 1;
  try {
    const listRes = await fetch(`${session.apiBase}purchases/goodsreceipt?offset=0&maxResults=5`, { headers, signal: AbortSignal.timeout(15000) });
    if (listRes.ok) {
      const listJson = await listRes.json();
      const first = unwrapList(listJson)[0];
      if (first?.id) {
        const detRes = await fetch(`${session.apiBase}purchases/${first.id}/goodsreceipt`, { headers, signal: AbortSignal.timeout(15000) });
        if (detRes.ok) {
          const detJson = await detRes.json();
          const doc = detJson?.document || detJson || {};
          if (doc.idBu) idBu = String(doc.idBu);
          if (doc.idNumerator) idNumerator = Number(doc.idNumerator);
        }
      }
    }
  } catch {
    // usa fallback U1 / 1
  }

  const dateIso = String(docDate || new Date().toISOString().slice(0, 10)).slice(0, 10);

  // Se l'EM deriva da un Ordine a Fornitore (OF) su Giobby, usa l'endpoint nativo /purchases/{id}/orderstogoodsreceipt
  if (matchedOfId) {
    const orderStorage = String(rows[0]?.idStorage || targetStorage || 'G26').toUpperCase().trim();
    const orderBody = {
      idDocumentType: '0',
      idDocumentTypeExt: '0',
      idNumerator: String(idNumerator || 1),
      ...(docNumber ? { docNumber: String(docNumber).trim() } : {}),
      docDate: String(Date.parse(`${dateIso}T12:00:00.000Z`)),
      idContact: String(resolvedContactId),
      destIdStorage: orderStorage,
      destIdLocation: ''
    };
    const ordRes = await fetch(`${session.apiBase}purchases/${encodeURIComponent(String(matchedOfId).trim())}/orderstogoodsreceipt`, {
      method: 'POST',
      headers,
      body: JSON.stringify(orderBody),
      signal: AbortSignal.timeout(25000)
    });
    const ordData = await ordRes.json().catch(() => ({}));
    if (!ordRes.ok || (ordData.responseCode && ordData.responseCode >= 400)) {
      const details = [ordData.userMessage, ordData.developerMessage, ordData.message]
        .map(s => String(s || '').trim())
        .filter(Boolean)
        .filter((v, i, a) => a.indexOf(v) === i)
        .join(' — ');
      const rawDump = JSON.stringify(ordData).slice(0, 400);
      throw new Error(`${details ? details + ' ' : ''}[OF ${matchedOfId} -> EM: ${rawDump}]`);
    }
    const createdDoc = ordData.document || ordData;
    let newId = createdDoc?.id || createdDoc?.idDocument || ordData?.id || ordData?.idDocument || ordData?.documentId || ordData?.generatedId || '';
    let newNum = createdDoc?.docNum || createdDoc?.docNumber || '';
    if (!newId) {
      try {
        const latestRes = await fetch(`${session.apiBase}purchases/goodsreceipt?offset=0&maxResults=5`, { headers, signal: AbortSignal.timeout(10000) });
        if (latestRes.ok) {
          const latestJson = await latestRes.json().catch(() => ({}));
          const latestList = unwrapList(latestJson);
          const matchEm = latestList.find(d => Number(d?.idContact) === resolvedContactId) || latestList[0];
          if (matchEm?.id) {
            newId = matchEm.id;
            if (!newNum) newNum = matchEm.docNumber || matchEm.docNum || '';
          }
        }
      } catch {}
    }
    return {
      ok: true,
      id: newId,
      doc_number: newNum,
      storage: orderStorage,
      from_of_id: matchedOfId,
      created_supplier_id: createdSupplierId,
      created_products_count: createdProductsCount,
      updated_pricelist_count: updatedPricelistCount,
      giobby_url: newId ? buildGiobbyDocUrl('EM', newId) : ''
    };
  }

  const builtRows = rows.map((r, idx) => ({
    idPos: idx + 1,
    idMaterial: r.idMaterial ? String(r.idMaterial).trim() : null,
    materialKindOf: 1,
    barcode: '',
    idAttributeCombination: 0,
    idAccountCenter: '',
    idPosType: 1,
    price: Number(r.price) > 0 ? Number(r.price) : 0,
    salesPrice: 0,
    packages: 0,
    quantity: Number(r.qty ?? r.quantity) > 0 ? Number(r.qty ?? r.quantity) : 1,
    dsc1: 0,
    dsc2: 0,
    dsc3: 0,
    dsc4: 0,
    idVat: '22',
    vatCoeff: 22,
    description: String(r.description || r.idMaterial || 'Articolo').trim(),
    um: ((u) => (u && u !== '-') ? u : 'PZ')(String(r.uom || r._giobbyUm || 'PZ').trim().toUpperCase()),
    manageVariant: false,
    auto: false,
    accountCode: r._giobbyAcc || '52.301',
    idStorage: String(r.idStorage || targetStorage).toUpperCase().trim(),
    idLocation: '',
    docposstatus: 'CREATED',
    agent1commission: 0,
    agent2commission: 0
  }));
  const taxableSum = Math.round(builtRows.reduce((s, r) => s + (r.price * r.quantity), 0) * 100) / 100;
  const vatSum = Math.round(taxableSum * 0.22 * 100) / 100;
  const payload = {
    idDocumentType: 0,
    idDocumentTypeExt: '0',
    idOrderType: '1',
    idContact: String(resolvedContactId),
    idVendor: String(resolvedVendorCode || resolvedContactId),
    docNumber: String(docNumber || `DDT-${dateIso.replace(/-/g, '')}`).trim(),
    docDate: String(Date.parse(`${dateIso}T12:00:00.000Z`)),
    docStatus: 'CREATED',
    docCurrency: 'EUR',
    changeCurr: 1,
    deciamalCurr: 2,
    totalAmount: taxableSum,
    taxableAmount: taxableSum,
    vatAmount: vatSum,
    totalGrossAmount: Math.round((taxableSum + vatSum) * 100) / 100,
    tdsc1: 0,
    tdsc2: 0,
    tdsc3: 0,
    tdsc4: 0,
    idBu,
    idNumerator: String(idNumerator || 1),
    destIdStorage: String(builtRows[0]?.idStorage || targetStorage || 'G26').toUpperCase().trim(),
    destIdLocation: '',
    reference: String(reference || (docNumber ? `DDT ${docNumber}` : '')).trim(),
    note: [docNumber ? `Rif. Doc. ${docNumber} del ${dateIso}` : '', note].filter(Boolean).join(' · ').trim(),
    payments: [],
    rows: builtRows
  };

  const postRes = await fetch(`${session.apiBase}purchases/goodsreceipt`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25000)
  });
  const postData = await postRes.json().catch(() => ({}));
  if (!postRes.ok || (postData.responseCode && postData.responseCode >= 400)) {
    const details = [postData.userMessage, postData.developerMessage, postData.message, Array.isArray(postData.errors) ? postData.errors.map(e => e?.message || JSON.stringify(e)).join('; ') : '']
      .map(s => String(s || '').trim())
      .filter(Boolean)
      .filter((v, i, a) => a.indexOf(v) === i)
      .join(' — ');
    const rawDump = JSON.stringify(postData).slice(0, 400);
    const sentDump = JSON.stringify(payload.rows).slice(0, 400);
    console.error('[GIOBBY EM CREATE ERROR]', postRes.status, rawDump, 'ROWS:', sentDump);
    throw new Error(`${details ? details + ' ' : ''}[JSON: ${rawDump}] [ROWS: ${sentDump}]`);
  }

  const createdDoc = postData.document || postData;
  const newId = createdDoc?.id || postData?.id || '';
  const newNum = createdDoc?.docNum || createdDoc?.docNumber || '';
  return {
    ok: true,
    id: newId,
    doc_number: newNum,
    storage: targetStorage,
    created_supplier_id: createdSupplierId,
    created_products_count: createdProductsCount,
    updated_pricelist_count: updatedPricelistCount,
    giobby_url: newId ? buildGiobbyDocUrl('EM', newId) : ''
  };
}
