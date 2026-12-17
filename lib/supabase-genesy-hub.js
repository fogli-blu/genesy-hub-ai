let cachedToken = { token: '', obtainedAt: 0 };
let tableAvailable = null; // null = non verificato, true/false
let tableCheckedAt = 0;
const TABLE_CHECK_TTL_MS = 60 * 1000;

function getSupabaseCreds(config = {}) {
  return {
    url: (config.GENESY_SUPABASE_URL || '').replace(/\/+$/, ''),
    anonKey: config.GENESY_SUPABASE_ANON_KEY || '',
    email: config.GENESY_EMAIL || '',
    password: config.GENESY_PASSWORD || '',
    serviceKey: config.SUPABASE_SERVICE_ROLE_KEY || ''
  };
}

async function getToken(creds) {
  if (creds.serviceKey) return creds.serviceKey;
  if (cachedToken.token && (Date.now() - cachedToken.obtainedAt) < 40 * 60 * 1000) {
    return cachedToken.token;
  }
  const res = await fetch(`${creds.url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: creds.anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: creds.email, password: creds.password }),
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) return null;
  const d = await res.json();
  if (!d.access_token) return null;
  cachedToken = { token: d.access_token, obtainedAt: Date.now() };
  return d.access_token;
}

export async function isSupabasePillarReady(config) {
  if (tableAvailable !== null && (Date.now() - tableCheckedAt) < TABLE_CHECK_TTL_MS) {
    return tableAvailable;
  }
  const creds = getSupabaseCreds(config);
  if (!creds.url || !creds.anonKey) {
    tableAvailable = false;
    tableCheckedAt = Date.now();
    return false;
  }
  try {
    const token = await getToken(creds);
    if (!token) {
      tableAvailable = false;
      tableCheckedAt = Date.now();
      return false;
    }
    const res = await fetch(`${creds.url}/rest/v1/gh_rapportini_posa?select=id&limit=1`, {
      headers: { apikey: creds.serviceKey || creds.anonKey, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(6000)
    });
    tableAvailable = res.ok;
    tableCheckedAt = Date.now();
    return tableAvailable;
  } catch {
    tableAvailable = false;
    tableCheckedAt = Date.now();
    return false;
  }
}

export async function sbSelect(table, orderCol, config) {
  const creds = getSupabaseCreds(config);
  const token = await getToken(creds);
  if (!token) return null;
  const url = `${creds.url}/rest/v1/${table}?select=*${orderCol ? `&order=${orderCol}.desc` : ''}&limit=500`;
  const res = await fetch(url, {
    headers: { apikey: creds.serviceKey || creds.anonKey, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) return null;
  return res.json();
}

export async function sbInsert(table, row, config, opts = {}) {
  const creds = getSupabaseCreds(config);
  const token = await getToken(creds);
  if (!token) return false;
  const res = await fetch(`${creds.url}/rest/v1/${table}${opts.ignoreDuplicates ? '?on_conflict=id' : ''}`, {
    method: 'POST',
    headers: {
      apikey: creds.serviceKey || creds.anonKey,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Prefer: opts.ignoreDuplicates ? 'resolution=ignore-duplicates,return=minimal' : 'return=minimal'
    },
    body: JSON.stringify(row),
    signal: AbortSignal.timeout(10000)
  });
  return res.ok;
}

export async function sbDelete(table, id, config) {
  const creds = getSupabaseCreds(config);
  const token = await getToken(creds);
  if (!token) return false;
  const res = await fetch(`${creds.url}/rest/v1/${table}?id=eq.${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { apikey: creds.serviceKey || creds.anonKey, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10000)
  });
  return res.ok;
}

export async function sbUpdate(table, id, patch, config) {
  const creds = getSupabaseCreds(config);
  const token = await getToken(creds);
  if (!token) return false;
  const res = await fetch(`${creds.url}/rest/v1/${table}?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: {
      apikey: creds.serviceKey || creds.anonKey,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal'
    },
    body: JSON.stringify(patch),
    signal: AbortSignal.timeout(10000)
  });
  return res.ok;
}

export async function isSupabaseTableReady(table, config) {
  const creds = getSupabaseCreds(config);
  if (!creds.url || !creds.anonKey) return false;
  try {
    const token = await getToken(creds);
    if (!token) return false;
    const res = await fetch(`${creds.url}/rest/v1/${table}?select=id&limit=1`, {
      headers: { apikey: creds.serviceKey || creds.anonKey, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000)
    });
    return res.ok;
  } catch {
    return false;
  }
}
