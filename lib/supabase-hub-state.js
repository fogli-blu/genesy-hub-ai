import { isHubSupabaseConfigured } from './supabase-hub-assoc.js';

function getHubSupabaseCreds(config = {}) {
  const url = String(config.HUB_SUPABASE_URL || process.env.HUB_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const anonKey = String(config.HUB_SUPABASE_ANON_KEY || process.env.HUB_SUPABASE_ANON_KEY || '').trim();
  const secret = String(config.HUB_ASSOC_SECRET || process.env.HUB_ASSOC_SECRET || '').trim();
  return { url, anonKey, secret };
}

async function callHubStateRpc(rpcName, payload, config = {}) {
  const { url, anonKey } = getHubSupabaseCreds(config);
  if (!url || !anonKey) {
    return { ok: false, unavailable: true, error: 'Supabase Hub AI non configurato.' };
  }
  try {
    const res = await fetch(`${url}/rest/v1/rpc/${rpcName}`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${anonKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12000)
    });
    const txt = await res.text();
    let parsed = null;
    try { parsed = txt ? JSON.parse(txt) : null; } catch {}
    if (!res.ok) {
      return { ok: false, status: res.status, error: parsed?.message || parsed?.error || txt || `HTTP ${res.status}` };
    }
    return { ok: true, data: parsed };
  } catch (err) {
    return { ok: false, unavailable: true, error: err.message };
  }
}

export async function fetchStoricoAiFromDb(config = {}) {
  if (!isHubSupabaseConfigured(config)) return { ok: false, skipped: true };
  const { secret } = getHubSupabaseCreds(config);
  const res = await callHubStateRpc('rpc_list_storico_ai', { p_hub_secret: secret }, config);
  if (!res.ok) return res;
  const rows = Array.isArray(res.data) ? res.data : [];
  return {
    ok: true,
    items: rows.map(r => (r?.payload && typeof r.payload === 'object' ? r.payload : r)).filter(Boolean)
  };
}

export async function upsertStoricoAiToDb(items = [], config = {}) {
  if (!isHubSupabaseConfigured(config) || !Array.isArray(items) || items.length === 0) {
    return { ok: false, skipped: true };
  }
  const { secret } = getHubSupabaseCreds(config);
  return callHubStateRpc('rpc_upsert_storico_ai', { p_hub_secret: secret, p_items: items }, config);
}

export async function deleteStoricoAiFromDb(commessaKey, config = {}) {
  if (!isHubSupabaseConfigured(config) || !commessaKey) {
    return { ok: false, skipped: true };
  }
  const { secret } = getHubSupabaseCreds(config);
  return callHubStateRpc('rpc_delete_storico_ai', { p_hub_secret: secret, p_commessa_key: String(commessaKey) }, config);
}

export async function fetchHubStateSectionsFromDb(config = {}) {
  if (!isHubSupabaseConfigured(config)) return { ok: false, skipped: true };
  const { secret } = getHubSupabaseCreds(config);
  const res = await callHubStateRpc('rpc_list_hub_state', { p_hub_secret: secret }, config);
  if (!res.ok) return res;
  const rows = Array.isArray(res.data) ? res.data : [];
  const map = new Map();
  for (const r of rows) {
    if (r?.section_key) map.set(String(r.section_key), r.payload);
  }
  return { ok: true, sections: map };
}

export async function saveHubStateSectionToDb(sectionKey, payload, updatedBy = 'system', config = {}) {
  if (!isHubSupabaseConfigured(config) || !sectionKey) return { ok: false, skipped: true };
  const { secret } = getHubSupabaseCreds(config);
  return callHubStateRpc(
    'rpc_save_hub_state',
    {
      p_hub_secret: secret,
      p_section_key: String(sectionKey),
      p_payload: payload ?? null,
      p_updated_by: String(updatedBy || 'system')
    },
    config
  );
}
