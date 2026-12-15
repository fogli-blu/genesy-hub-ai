const authCache = new Map();
const quotesCache = new Map();

function getGenesyConfig(sede = 'romagna', config = {}) {
  const s = String(sede || 'romagna').toLowerCase();
  if (s === 'bologna' || s === 'bo') {
    return {
      sede: 'bologna',
      url: config.GENESY_BO_SUPABASE_URL || '',
      anonKey: config.GENESY_BO_SUPABASE_ANON_KEY || '',
      email: config.GENESY_EMAIL || '',
      password: config.GENESY_PASSWORD || '',
      serviceKey: config.GENESY_BO_SUPABASE_SERVICE_ROLE_KEY || ''
    };
  }
  return {
    sede: 'romagna',
    url: config.GENESY_SUPABASE_URL || '',
    anonKey: config.GENESY_SUPABASE_ANON_KEY || '',
    email: config.GENESY_EMAIL || '',
    password: config.GENESY_PASSWORD || '',
    serviceKey: ''
  };
}

async function getAccessToken(gCfg) {
  if (gCfg.serviceKey) return gCfg.serviceKey;
  const cached = authCache.get(gCfg.sede);
  if (cached && cached.token && (Date.now() - cached.obtainedAt) < 45 * 60 * 1000) {
    return cached.token;
  }
  const res = await fetch(`${gCfg.url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: {
      apikey: gCfg.anonKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ email: gCfg.email, password: gCfg.password }),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    throw new Error(`Auth Genesy (${gCfg.sede}) fallita: HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!data.access_token) throw new Error('Token Genesy mancante.');
  authCache.set(gCfg.sede, { token: data.access_token, obtainedAt: Date.now() });
  return data.access_token;
}

async function fetchGenesyQuotes(sede, config) {
  const gCfg = getGenesyConfig(sede, config);
  if (!gCfg.url || !gCfg.anonKey) {
    return { ok: false, error: `Genesy Supabase non configurato per la sede ${gCfg.sede}.` };
  }

  const cached = quotesCache.get(gCfg.sede);
  if (cached && (Date.now() - cached.fetchedAt) < 5 * 60 * 1000) {
    return { ok: true, quotes: cached.quotes };
  }

  const token = await getAccessToken(gCfg);
  const all = [];
  for (let offset = 0; offset < 5000; offset += 1000) {
    const url = `${gCfg.url}/rest/v1/quotes?select=id,date,status,number,total,quoted_net_amount,agent,zone,deleted,extra_fields,items_json,customer_snapshot_json,notes&order=date.desc&limit=1000&offset=${offset}`;
    const res = await fetch(url, {
      headers: {
        apikey: gCfg.serviceKey || gCfg.anonKey,
        Authorization: `Bearer ${token}`
      },
      signal: AbortSignal.timeout(20000)
    });
    if (!res.ok) {
      if (offset === 0) return { ok: false, error: `Errore fetch quotes Genesy: HTTP ${res.status}` };
      break;
    }
    const page = await res.json();
    if (!Array.isArray(page) || page.length === 0) break;
    all.push(...page);
    if (page.length < 1000) break;
  }

  quotesCache.set(gCfg.sede, { fetchedAt: Date.now(), quotes: all });
  return { ok: true, quotes: all };
}

export async function fetchGenesyQuotesRaw(sede, config) {
  return fetchGenesyQuotes(sede, config);
}

export async function getGenesyStatistiche({ sede = 'romagna', fromDate = '', toDate = '' } = {}, user, config) {
  if (user.role !== 'ADMIN' && !(user.authorizedSedi || ['romagna']).includes(sede.toLowerCase())) {
    return { ok: false, error: `Sede ${sede} non autorizzata per il tuo profilo.` };
  }

  const res = await fetchGenesyQuotes(sede, config);
  if (!res.ok) return res;

  let quotes = res.quotes.filter(q => q.deleted !== true && q.extra_fields?.excludeFromStats !== true);

  // Segregazione agente
  if (user.role !== 'ADMIN') {
    const me = String(user.user || '').toLowerCase().trim();
    quotes = quotes.filter(q => {
      const ag = String(q.agent || '').toLowerCase().trim();
      return ag && (ag.includes(me) || me.includes(ag));
    });
  }

  if (fromDate) {
    quotes = quotes.filter(q => String(q.date || '') >= fromDate);
  }
  if (toDate) {
    quotes = quotes.filter(q => String(q.date || '') <= toDate);
  }

  const byStatus = {};
  const byAgent = new Map();
  const byZone = new Map();
  const byMonth = new Map();

  let totValore = 0;
  let totNetto = 0;
  let chiusiCount = 0;
  let chiusiValore = 0;
  let chiusiNetto = 0;

  for (const q of quotes) {
    const st = String(q.status || 'Sconosciuto').trim();
    const val = Number(q.total) || 0;
    const net = Number(q.quoted_net_amount) || val;
    const isChiuso = st.toLowerCase() === 'chiuso';

    totValore += val;
    totNetto += net;
    if (isChiuso) {
      chiusiCount++;
      chiusiValore += val;
      chiusiNetto += net;
    }

    if (!byStatus[st]) byStatus[st] = { count: 0, total: 0 };
    byStatus[st].count++;
    byStatus[st].total += val;

    const ag = String(q.agent || 'Non assegnato').trim();
    if (!byAgent.has(ag)) byAgent.set(ag, { agent: ag, preventivi: 0, chiusi: 0, valore_totale: 0, valore_chiuso: 0 });
    const aObj = byAgent.get(ag);
    aObj.preventivi++;
    aObj.valore_totale += val;
    if (isChiuso) {
      aObj.chiusi++;
      aObj.valore_chiuso += val;
    }

    const zn = String(q.zone || 'N/D').trim();
    if (!byZone.has(zn)) byZone.set(zn, { zone: zn, preventivi: 0, chiusi: 0, valore_chiuso: 0 });
    const zObj = byZone.get(zn);
    zObj.preventivi++;
    if (isChiuso) {
      zObj.chiusi++;
      zObj.valore_chiuso += val;
    }

    const month = String(q.date || '').slice(0, 7) || 'N/D';
    if (!byMonth.has(month)) byMonth.set(month, { month, preventivi: 0, chiusi: 0, valore_totale: 0, valore_chiuso: 0 });
    const mObj = byMonth.get(month);
    mObj.preventivi++;
    mObj.valore_totale += val;
    if (isChiuso) {
      mObj.chiusi++;
      mObj.valore_chiuso += val;
    }
  }

  const conversionRate = quotes.length > 0 ? Math.round((chiusiCount / quotes.length) * 1000) / 10 : 0;
  const ticketMedioChiuso = chiusiCount > 0 ? Math.round((chiusiValore / chiusiCount) * 100) / 100 : 0;

  return {
    ok: true,
    sede,
    scope: user.role === 'ADMIN' ? 'Tutti gli agenti' : `Agente: ${user.user}`,
    summary: {
      totale_preventivi: quotes.length,
      valore_preventivato: Math.round(totValore * 100) / 100,
      ordini_chiusi: chiusiCount,
      valore_chiuso: Math.round(chiusiValore * 100) / 100,
      valore_chiuso_netto: Math.round(chiusiNetto * 100) / 100,
      tasso_conversione_pct: conversionRate,
      ticket_medio_chiuso: ticketMedioChiuso
    },
    by_status: byStatus,
    by_agent: Array.from(byAgent.values())
      .map(a => ({
        ...a,
        valore_totale: Math.round(a.valore_totale * 100) / 100,
        valore_chiuso: Math.round(a.valore_chiuso * 100) / 100,
        conversione_pct: a.preventivi > 0 ? Math.round((a.chiusi / a.preventivi) * 1000) / 10 : 0
      }))
      .sort((a, b) => b.valore_chiuso - a.valore_chiuso),
    by_zone: Array.from(byZone.values())
      .map(z => ({ ...z, valore_chiuso: Math.round(z.valore_chiuso * 100) / 100 }))
      .sort((a, b) => b.valore_chiuso - a.valore_chiuso)
      .slice(0, 20),
    by_month: Array.from(byMonth.values())
      .map(m => ({
        ...m,
        valore_totale: Math.round(m.valore_totale * 100) / 100,
        valore_chiuso: Math.round(m.valore_chiuso * 100) / 100
      }))
      .sort((a, b) => b.month.localeCompare(a.month))
      .slice(0, 12)
  };
}

export async function searchGenesyQuotes(
  { query = '', status = 'Aperto', sede = 'romagna', executionYear = '', limit = 0, includeItems = null } = {},
  user = {},
  config = {}
) {
  if (user.role && user.role !== 'ADMIN' && !(user.authorizedSedi || ['romagna']).includes(String(sede).toLowerCase())) {
    return { ok: false, error: `Sede ${sede} non autorizzata per il tuo profilo.` };
  }
  const res = await fetchGenesyQuotes(sede, config);
  if (!res.ok) return res;

  let quotes = res.quotes.filter(q => q.deleted !== true);
  if (user.role && user.role !== 'ADMIN') {
    const me = String(user.user || '').toLowerCase().trim();
    quotes = quotes.filter(q => {
      const ag = String(q.agent || '').toLowerCase().trim();
      return ag && (ag.includes(me) || me.includes(ag));
    });
  }

  const stFilter = String(status || '').toLowerCase().trim();
  if (stFilter && stFilter !== 'all' && stFilter !== 'tutti') {
    quotes = quotes.filter(q => String(q.status || '').toLowerCase().includes(stFilter));
  }

  const execYearFilter = String(executionYear || '').trim();
  if (execYearFilter && execYearFilter.toLowerCase() !== 'all' && execYearFilter.toLowerCase() !== 'tutti') {
    quotes = quotes.filter(q => String(q.extra_fields?.executionYear || '').trim() === execYearFilter);
  }

  const terms = String(query || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (terms.length > 0) {
    quotes = quotes.filter(q => {
      const ef = q.extra_fields || {};
      const cust = q.customer_snapshot_json || {};
      const itemsText = Array.isArray(q.items_json)
        ? q.items_json.map(it => `${it?.code || ''} ${it?.sku || ''} ${it?.description || ''} ${it?.name || ''} ${it?.category || ''}`).join(' ')
        : '';
      const hay = [
        q.number,
        ef.quoteCode,
        ef.reference,
        ef.jobType,
        ef.material,
        cust.name,
        cust.surname,
        cust.ragione_sociale,
        cust.company,
        q.agent,
        q.notes,
        itemsText
      ].filter(Boolean).join(' ').toLowerCase();
      return terms.every(t => hay.includes(t));
    });
  }

  const defaultLimit = execYearFilter ? 200 : 30;
  const max = Math.min(Math.max(Number(limit) || defaultLimit, 1), 200);
  const withItems = includeItems !== null ? Boolean(includeItems) : (max <= 30 || terms.length > 0);
  const mapped = quotes.slice(0, max).map(q => {
    const ef = q.extra_fields || {};
    const cust = q.customer_snapshot_json || {};
    const items = withItems && Array.isArray(q.items_json)
      ? q.items_json
          .filter(it => it && (it.description || it.name))
          .map(it => ({
            code: String(it.code || it.sku || '').trim(),
            description: String(it.description || it.name || '').trim(),
            qty: Number(it.quantity ?? it.qty ?? 0) || 0,
            um: String(it.um || it.unit || '').trim(),
            unit_price: Number(it.price ?? it.unitPrice ?? 0) || 0
          }))
      : [];
    return {
      id: q.id,
      quote_number: q.number,
      quote_code: ef.quoteCode || '',
      date: q.date,
      status: q.status,
      client_name: [cust.name, cust.surname].filter(Boolean).join(' ').trim() || cust.ragione_sociale || cust.company || ef.contact || '-',
      agent: q.agent || '-',
      job_type: ef.jobType || '',
      material: ef.material || '',
      execution_year: String(ef.executionYear || '').trim(),
      timeline: String(ef.timeline || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim(),
      total: Number(q.total ?? q.quoted_net_amount ?? 0) || 0,
      items_count: items.length,
      items: items.slice(0, 25)
    };
  });

  return {
    ok: true,
    source: 'Genesy Supabase (quotes)',
    status_filter: status,
    execution_year_filter: execYearFilter || null,
    total_matched: quotes.length,
    returned: mapped.length,
    quotes: mapped
  };
}
