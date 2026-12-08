/**
 * Client dedicato ed isolato per la persistenza ufficiale delle associazioni manuali Hub AI
 * su progetto Supabase Free dedicato (`HUB_SUPABASE_URL`), completamente separato da Genesy.
 */

function getHubSupabaseCreds(config = {}) {
  const url = String(config.HUB_SUPABASE_URL || process.env.HUB_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const anonKey = String(config.HUB_SUPABASE_ANON_KEY || process.env.HUB_SUPABASE_ANON_KEY || '').trim();
  const secret = String(config.HUB_ASSOC_SECRET || process.env.HUB_ASSOC_SECRET || '').trim();
  return { url, anonKey, secret };
}

export function isHubSupabaseConfigured(config = {}) {
  const c = getHubSupabaseCreds(config);
  return Boolean(c.url && c.anonKey && c.secret);
}

async function callHubRpc(rpcName, payload, config = {}) {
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
      const msg = parsed?.message || parsed?.error || txt || `HTTP ${res.status}`;
      const isBusinessErr = /OVER_ATTRIBUTION|INVALID_PARAMS|NOT_FOUND/i.test(msg);
      return {
        ok: false,
        unavailable: !isBusinessErr && res.status >= 500,
        status: isBusinessErr ? 400 : (res.status >= 500 ? 503 : res.status),
        error: msg
      };
    }
    return { ok: true, data: parsed };
  } catch (err) {
    return { ok: false, unavailable: true, status: 503, error: `Database Supabase Hub AI non raggiungibile: ${err.message}` };
  }
}

export async function fetchHubAssociationsFromDb(config = {}) {
  const { secret } = getHubSupabaseCreds(config);
  if (!secret) return { ok: false, unavailable: true, error: 'HUB_ASSOC_SECRET mancante.' };
  const out = await callHubRpc('rpc_list_hub_doc_associations', { p_hub_secret: secret }, config);
  if (!out.ok) return out;
  return { ok: true, rows: Array.isArray(out.data) ? out.data : [] };
}

export async function saveHubAssociationToDb(entry, existingExternalTotal = 0, config = {}) {
  const { secret } = getHubSupabaseCreds(config);
  if (!secret) return { ok: false, unavailable: true, status: 503, error: 'HUB_ASSOC_SECRET mancante.' };
  const out = await callHubRpc('rpc_save_hub_doc_association', {
    p_hub_secret: secret,
    p_id: entry.id,
    p_cantiere_id: entry.cantiere_id,
    p_doc_id: entry.doc_id || '',
    p_giobby_id: entry.giobby_id || '',
    p_doc_type: entry.doc_type || '',
    p_doc_number: entry.doc_number || '',
    p_doc_date: entry.doc_date || '',
    p_partner: entry.partner || '',
    p_reference: entry.reference || '',
    p_sede_code: entry.sede_code || 'romagna',
    p_taxable_amount: entry.taxable_amount ?? null,
    p_total_amount: Number(entry.total_amount || 0),
    p_attributed_amount: Number(entry.attributed_amount || 0),
    p_status: entry.status || 'active',
    p_source: entry.source || 'manual_hub',
    p_reason: entry.reason || '',
    p_author: entry.author || 'ADMIN',
    p_external_attributed: Number(existingExternalTotal || 0)
  }, config);
  if (!out.ok) return out;
  return { ok: true, row: out.data };
}

export async function revokeHubAssociationInDb(assocId, reason, actor, config = {}) {
  const { secret } = getHubSupabaseCreds(config);
  if (!secret) return { ok: false, unavailable: true, status: 503, error: 'HUB_ASSOC_SECRET mancante.' };
  const out = await callHubRpc('rpc_revoke_hub_doc_association', {
    p_hub_secret: secret,
    p_assoc_id: assocId,
    p_reason: reason,
    p_actor: actor || 'ADMIN'
  }, config);
  if (!out.ok) return out;
  return { ok: true, row: out.data };
}
