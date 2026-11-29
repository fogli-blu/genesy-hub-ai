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

function mapGiobbyDocSummary(d, dt) {
  return {
    id: d.id || d.documentId,
    type: dt,
    number: d.number || d.docNumber || d.documentNumber || d.numDoc,
    date: d.date || d.docDate || d.documentDate || d.dataDoc,
    reference: d.reference || d.yourReference || d.riferimento || '',
    contact: d.contactName || d.customerName || d.supplierName || d.companyName || d.ragioneSociale || '',
    status: d.status || d.state || d.docStatus || '',
    total_net: d.taxableAmount || d.netAmount || d.imponibile || null,
    total: d.totalAmount || d.total || d.totaleDocumento || null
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
export async function findAllGiobbyDocsForCommessa({ codes = [], clientName = '', sede = 'romagna' } = {}, user, config) {
  if (user.role !== 'ADMIN' && !(user.authorizedSedi || ['romagna']).includes(sede.toLowerCase())) {
    return { ok: false, error: `Sede ${sede} non autorizzata.` };
  }

  const cleanCodes = codes.map(c => String(c || '').toLowerCase().trim()).filter(c => c.length >= 3);
  const cleanClient = String(clientName || '').toLowerCase().trim();
  const clientWords = cleanClient.split(/\s+/).filter(w => w.length >= 4);

  const types = ['OC', 'OF', 'EM', 'DDT', 'FTV', 'FTA'];
  const results = {};

  await Promise.all(types.map(async (dt) => {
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
