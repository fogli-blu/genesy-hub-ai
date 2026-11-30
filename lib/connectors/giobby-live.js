const GIOBBY_AUTH_URL = 'https://auth.giobby.com/auth/realms/api-server/protocol/openid-connect/token';
const GIOBBY_ENDPOINT_URL = 'https://app.giobby.com/GiobbyApiLogin/v1/endpoint';
const DEFAULT_API_BASE = 'https://app.giobby.com/GiobbyApi00554/v1/';

const sessions = new Map();
const listCache = new Map();
const LIST_CACHE_TTL_MS = 5 * 60 * 1000;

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

async function authenticateGiobby(sede, config) {
  const creds = getSedeCredentials(sede, config);
  if (!creds.clientId || !creds.username || !creds.password || !creds.cid) {
    throw new Error(`Credenziali Giobby non configurate per la sede ${creds.sede}.`);
  }

  const cached = sessions.get(creds.sede);
  if (cached && cached.token && (Date.now() - cached.obtainedAt) < 6 * 60 * 60 * 1000) {
    return cached;
  }

  const form = new URLSearchParams({
    grant_type: 'password',
    client_id: creds.clientId,
    username: creds.username,
    password: creds.password,
    cid: creds.cid
  });

  const authRes = await fetch(GIOBBY_AUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(20000)
  });

  if (!authRes.ok) {
    const errTxt = await authRes.text().catch(() => '');
    throw new Error(`Autenticazione Giobby (${creds.sede}) fallita: HTTP ${authRes.status} ${errTxt.slice(0, 120)}`);
  }
  const authData = await authRes.json();
  const token = authData.access_token;
  if (!token) throw new Error('Token Giobby mancante nella risposta OAuth.');

  let apiBase = DEFAULT_API_BASE;
  try {
    const epRes = await fetch(`${GIOBBY_ENDPOINT_URL}?idCompany=${encodeURIComponent(creds.cid)}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Giobby-Realm': 'api-server'
      },
      signal: AbortSignal.timeout(15000)
    });
    if (epRes.ok) {
      const epData = await epRes.json();
      const discovered = epData.endpoint || epData.apiUrl || epData.url;
      if (discovered) {
        apiBase = discovered.endsWith('/') ? discovered : `${discovered}/`;
      }
    }
  } catch {
    // fallback to DEFAULT_API_BASE
  }

  const session = { token, apiBase, obtainedAt: Date.now() };
  sessions.set(creds.sede, session);
  return session;
}

const DOC_TYPE_ENDPOINTS = {
  OC: 'sales/orders',
  OF: 'purchases/orders',
  EM: 'purchases/goodsreceipt',
  DDT: 'sales/goodsissue',
  FTV: 'sales/invoices',
  FTA: 'purchases/invoices'
};

function unwrapList(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const key of ['documentsHeaders', 'documents', 'rows', 'items', 'data', 'results']) {
    if (Array.isArray(data[key])) return data[key];
  }
  return [];
}

async function fetchGiobbyListCached(dt, sede, config, maxDocs = 600) {
  const endpoint = DOC_TYPE_ENDPOINTS[dt] || 'purchases/orders';
  const key = `${sede}:${dt}`;
  const cached = listCache.get(key);
  if (cached && (Date.now() - cached.ts) < LIST_CACHE_TTL_MS) {
    return { endpoint, items: cached.items };
  }

  const session = await authenticateGiobby(sede, config);
  const items = [];
  for (let offset = 0; offset < maxDocs; offset += 100) {
    const url = `${session.apiBase}${endpoint}?offset=${offset}&maxResults=100`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${session.token}`,
        'X-Giobby-Realm': 'api-server',
        Accept: 'application/json'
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
    items.push(...page);
    if (page.length < 100) break;
  }

  listCache.set(key, { ts: Date.now(), items });
  return { endpoint, items };
}

export async function fetchGiobbyDocsRaw(dt, sede = 'romagna', config, maxDocs = 1500) {
  return fetchGiobbyListCached(String(dt || 'FTA').toUpperCase(), sede, config, maxDocs);
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function formatGiobbyDate(val) {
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

function mapGiobbyDocSummary(d, dt) {
  const total = d.totalAmount ?? d.total ?? d.totaleDocumento ?? null;
  const paymentTotal = d.paymentTotal != null ? round2(d.paymentTotal) : null;
  const remaining = (total != null && paymentTotal != null)
    ? round2(Math.max(0, Number(total) - Number(paymentTotal)))
    : null;
  return {
    id: d.id || d.documentId,
    type: dt,
    number: d.number || d.docNumber || d.documentNumber || d.numDoc,
    date: formatGiobbyDate(d.date || d.docDate || d.documentDate || d.dataDoc),
    reference: d.reference || d.yourReference || d.riferimento || '',
    contact: d.contactName || d.customerName || d.supplierName || d.companyName || d.ragioneSociale || '',
    status: d.status || d.state || d.docStatus || '',
    status_desc: d.docStatusDesc || '',
    total_net: d.taxableAmount || d.netAmount || d.imponibile || null,
    total: total != null ? round2(total) : null,
    payment_total: paymentTotal,
    remaining_amount: remaining,
    payment_date: formatGiobbyDate(d.paymentDate),
    payment_term: d.idPaymentTermDesc || ''
  };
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
  const { endpoint, items: rawItems } = await fetchGiobbyListCached(dt, sede, config, 600);
  let items = rawItems;

  if (user.role !== 'ADMIN') {
    const agent = String(user.user || '').toLowerCase();
    items = items.filter(doc => JSON.stringify(doc).toLowerCase().includes(agent));
  }

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  if (terms.length > 0) {
    items = items.filter(doc => {
      const txt = JSON.stringify(doc).toLowerCase();
      return terms.every(t => txt.includes(t));
    });
  }

  const max = Math.min(Math.max(Number(limit) || 15, 1), 40);
  return {
    ok: true,
    source: `Giobby Live API (${sede} / ${endpoint})`,
    doc_type: dt,
    total_matched: items.length,
    documents: items.slice(0, max).map(d => mapGiobbyDocSummary(d, dt))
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
  const results = {};

  await Promise.all(docTypes.map(async (dt) => {
    try {
      const { items } = await fetchGiobbyListCached(dt, sede, config, 600);
      const matched = items.filter(doc => {
        const txt = JSON.stringify(doc).toLowerCase();
        if (user.role !== 'ADMIN') {
          const agent = String(user.user || '').toLowerCase();
          if (!txt.includes(agent) && !cleanCodes.some(c => txt.includes(c))) return false;
        }
        if (cleanCodes.some(c => txt.includes(c))) return true;
        if (clientWords.length >= 2 && clientWords.every(w => txt.includes(w))) return true;
        if (clientWords.length === 1 && txt.includes(clientWords[0])) return true;
        return false;
      });
      results[dt] = matched.slice(0, 15).map(d => mapGiobbyDocSummary(d, dt));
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
