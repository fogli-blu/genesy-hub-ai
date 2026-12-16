import { fetchGenesyQuotesRaw } from './connectors/genesy-stats.js';
import { buildXlsxBuffer } from './excel-export.js';
import { loadPopolazioneComuni } from './concorrenza-zone.js';

const SOLD_STATUSES = new Set(['chiuso', 'ordine confermato']);
const LOST_STATUSES = new Set(['perso', 'rifiutato']);

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function cleanLabel(val, fallback = 'N/D') {
  const s = String(val ?? '').trim();
  return s || fallback;
}

function normKey(val) {
  return String(val ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ');
}

function titleCity(val) {
  const s = String(val ?? '').trim();
  if (!s) return 'N/D';
  return s.toUpperCase().replace(/\s+/g, ' ');
}

function classifyStatus(status) {
  const st = String(status || '').trim().toLowerCase();
  if (SOLD_STATUSES.has(st)) return 'chiuso';
  if (LOST_STATUSES.has(st)) return 'perso';
  return 'aperto';
}

function computeQuoteValue(q) {
  const items = Array.isArray(q.items_json) ? q.items_json : (Array.isArray(q.items) ? q.items : []);
  if (items.length > 0) {
    let sum = 0;
    let countedAny = false;
    for (const it of items) {
      if (!it || it.includeInStats === false) continue;
      const tot = Number(it.total);
      if (Number.isFinite(tot)) {
        sum += tot;
        countedAny = true;
      }
    }
    if (countedAny) return round2(sum);
  }
  return round2(Number(q.total) || 0);
}

function normalizeQuote(q, sedeLabel = '') {
  const ef = q.extra_fields && typeof q.extra_fields === 'object' ? q.extra_fields : {};
  const cust = q.customer_snapshot_json && typeof q.customer_snapshot_json === 'object' ? q.customer_snapshot_json : {};

  const rawDate = String(q.date || q.created_at || '').slice(0, 10);
  const month = /^\d{4}-\d{2}/.test(rawDate) ? rawDate.slice(0, 7) : 'N/D';
  const year = /^\d{4}/.test(rawDate) ? rawDate.slice(0, 4) : 'N/D';
  const statusRaw = cleanLabel(q.status, 'Aperto');
  const bucket = classifyStatus(statusRaw);

  const agent = cleanLabel(q.agent, 'Non assegnato');
  const zoneRaw = q.zone || ef.siteCity || cust.city || '';
  const zone = titleCity(zoneRaw);
  const material = normKey(ef.material) || 'NON SPECIFICATO';
  const contact = normKey(ef.contact) || 'NON SPECIFICATO';
  const jobType = normKey(ef.jobType) || 'NON SPECIFICATO';

  const value = computeQuoteValue(q);
  const rawTotal = round2(Number(q.total) || 0);
  const quotedNet = round2(Number(q.quoted_net_amount) || value);

  const items = Array.isArray(q.items_json) ? q.items_json : (Array.isArray(q.items) ? q.items : []);
  const categories = new Set();
  for (const it of items) {
    if (!it || it.includeInStats === false) continue;
    const cat = normKey(it.category);
    if (cat) categories.add(cat);
  }
  if (categories.size === 0) categories.add(material);

  const clientName = [cust.name, cust.surname].filter(Boolean).join(' ').trim()
    || cleanLabel(ef.reference, '').split(' - ')[0].trim()
    || 'N/D';

  const isDecking = /decking|esterno|garapa|teak|ipe|bamboo/i.test(
    `${material} ${items.map(i => `${i?.description || ''} ${i?.code || ''} ${i?.category || ''}`).join(' ')}`
  );

  return {
    id: q.id,
    sede: sedeLabel ? normKey(sedeLabel) : 'ROMAGNA',
    number: q.number,
    quote_code: cleanLabel(ef.quoteCode, ''),
    date: rawDate,
    month,
    year,
    execution_year: cleanLabel(ef.executionYear, ''),
    status_raw: statusRaw,
    bucket, // 'chiuso' | 'aperto' | 'perso'
    agent,
    zone,
    material,
    contact,
    job_type: jobType,
    is_decking: isDecking,
    value,
    raw_total: rawTotal,
    quoted_net: quotedNet,
    client_name: clientName,
    categories: Array.from(categories)
  };
}

function makeEmptyAcc(key, label = key) {
  return {
    key,
    label,
    fatti_n: 0,
    fatti_eur: 0,
    chiusi_n: 0,
    chiusi_eur: 0,
    aperti_n: 0,
    aperti_eur: 0,
    persi_n: 0,
    persi_eur: 0
  };
}

function addToAcc(acc, row, overrideValue = null) {
  const v = overrideValue !== null ? overrideValue : row.value;
  acc.fatti_n += 1;
  acc.fatti_eur += v;
  if (row.bucket === 'chiuso') {
    acc.chiusi_n += 1;
    acc.chiusi_eur += v;
  } else if (row.bucket === 'perso') {
    acc.persi_n += 1;
    acc.persi_eur += v;
  } else {
    acc.aperti_n += 1;
    acc.aperti_eur += v;
  }
}

function finalizeAcc(acc, totalChiusiEur = 0) {
  const fattiEur = round2(acc.fatti_eur);
  const chiusiEur = round2(acc.chiusi_eur);
  const apertiEur = round2(acc.aperti_eur);
  const persiEur = round2(acc.persi_eur);
  return {
    key: acc.key,
    label: acc.label,
    fatti_n: acc.fatti_n,
    fatti_eur: fattiEur,
    chiusi_n: acc.chiusi_n,
    chiusi_eur: chiusiEur,
    aperti_n: acc.aperti_n,
    aperti_eur: apertiEur,
    persi_n: acc.persi_n,
    persi_eur: persiEur,
    conv_n_pct: acc.fatti_n > 0 ? round1((acc.chiusi_n / acc.fatti_n) * 100) : 0,
    conv_eur_pct: fattiEur > 0 ? round1((chiusiEur / fattiEur) * 100) : 0,
    quota_chiuso_pct: totalChiusiEur > 0 ? round1((chiusiEur / totalChiusiEur) * 100) : 0,
    ticket_medio_chiuso: acc.chiusi_n > 0 ? round2(chiusiEur / acc.chiusi_n) : 0
  };
}

function getDimValue(r, dim) {
  if (dim === 'agent') return r.agent;
  if (dim === 'zone') return r.zone;
  if (dim === 'material') return r.material;
  if (dim === 'contact') return r.contact;
  if (dim === 'month') return r.month;
  if (dim === 'year') return r.year;
  if (dim === 'sede') return r.sede || 'ROMAGNA';
  if (dim === 'job_type') return r.job_type;
  if (dim === 'status') return r.status_raw;
  if (dim === 'agent_month') return `${r.agent} — ${r.month}`;
  if (dim === 'zone_month') return `${r.zone} — ${r.month}`;
  if (dim === 'material_agent') return `${r.material} — ${r.agent}`;
  if (dim === 'contact_agent') return `${r.contact} — ${r.agent}`;
  return r.agent;
}

function groupRows(rows, dim, sortBy = 'chiusi_eur', dim2 = '') {
  const map = new Map();
  let totalChiusiEur = 0;

  for (const r of rows) {
    if (r.bucket === 'chiuso') totalChiusiEur += r.value;
    const v1 = getDimValue(r, dim);
    const key = dim2 && dim2 !== dim ? `${v1} — ${getDimValue(r, dim2)}` : v1;

    if (!map.has(key)) map.set(key, makeEmptyAcc(key, key));
    addToAcc(map.get(key), r);
  }

  const out = Array.from(map.values()).map(acc => finalizeAcc(acc, totalChiusiEur));

  if (dim === 'month') {
    out.sort((a, b) => b.key.localeCompare(a.key));
  } else if (sortBy === 'label') {
    out.sort((a, b) => a.label.localeCompare(b.label, 'it'));
  } else if (sortBy === 'fatti_eur') {
    out.sort((a, b) => b.fatti_eur - a.fatti_eur);
  } else if (sortBy === 'fatti_n') {
    out.sort((a, b) => b.fatti_n - a.fatti_n);
  } else if (sortBy === 'conv_eur_pct') {
    out.sort((a, b) => b.conv_eur_pct - a.conv_eur_pct);
  } else {
    out.sort((a, b) => b.chiusi_eur - a.chiusi_eur || b.fatti_eur - a.fatti_eur);
  }

  return out;
}

function summarizeRows(rows) {
  const acc = makeEmptyAcc('TOTALE', 'TOTALE');
  for (const r of rows) addToAcc(acc, r);
  return finalizeAcc(acc, acc.chiusi_eur);
}

function uniqSorted(rows, field) {
  return Array.from(new Set(rows.map(r => r[field]).filter(v => v && v !== 'N/D')))
    .sort((a, b) => String(a).localeCompare(String(b), 'it'));
}

function parseMultiSet(val, normalize = true) {
  const s = String(val ?? '').trim();
  if (!s || s.toLowerCase() === 'all') return null;
  const parts = s.split(',').map(p => p.trim()).filter(p => p && p.toLowerCase() !== 'all');
  if (parts.length === 0) return null;
  return new Set(normalize ? parts.map(normKey) : parts);
}

export async function getReportisticaBudget(params = {}, user = {}, config = {}) {
  const sede = String(params.sede || 'romagna').toLowerCase();
  const allowedSedi = user.role === 'ADMIN' ? ['romagna', 'bologna'] : (user.authorizedSedi || ['romagna']);
  const targetSedi = sede === 'all' ? allowedSedi : [sede];
  if (sede !== 'all' && !allowedSedi.includes(sede)) {
    return { ok: false, error: `Sede ${sede} non autorizzata per il tuo profilo.` };
  }

  let all = [];
  for (const s of targetSedi) {
    const rawRes = await fetchGenesyQuotesRaw(s, config);
    if (!rawRes.ok) {
      if (sede === 'all' && all.length > 0) continue;
      return rawRes;
    }
    const normalized = rawRes.quotes
      .filter(q => q && q.deleted !== true && q.extra_fields?.excludeFromStats !== true && q.excludeFromStats !== true)
      .map(q => normalizeQuote(q, s));
    all = all.concat(normalized);
  }

  // Segregazione agente
  if (user.role !== 'ADMIN') {
    const me = String(user.user || '').toLowerCase().trim();
    all = all.filter(r => {
      const ag = String(r.agent || '').toLowerCase().trim();
      return ag && (ag.includes(me) || me.includes(ag));
    });
  }

  // Facets calcolati sul dataset visibile prima dei filtri incrociati (così i menu restano sempre popolati)
  const facets = {
    agents: uniqSorted(all, 'agent'),
    zones: uniqSorted(all, 'zone'),
    materials: uniqSorted(all, 'material'),
    contacts: uniqSorted(all, 'contact'),
    job_types: uniqSorted(all, 'job_type'),
    years: uniqSorted(all, 'year').sort((a, b) => b.localeCompare(a)),
    execution_years: uniqSorted(all, 'execution_year').filter(y => y !== 'N/D').sort((a, b) => b.localeCompare(a))
  };

  const fromDate = String(params.from || '').trim();
  const toDate = String(params.to || '').trim();
  const yearSet = parseMultiSet(params.year, false);
  const execYearSet = parseMultiSet(params.execution_year, false);
  const agentSet = parseMultiSet(params.agent, true);
  const zoneSet = parseMultiSet(params.zone, true);
  const materialSet = parseMultiSet(params.material, true);
  const contactSet = parseMultiSet(params.contact, true);
  const jobTypeSet = parseMultiSet(params.job_type, true);
  const statusSet = parseMultiSet(params.status, true);
  const minEur = params.min_eur !== '' && params.min_eur !== undefined && Number.isFinite(Number(params.min_eur)) ? Number(params.min_eur) : null;
  const maxEur = params.max_eur !== '' && params.max_eur !== undefined && Number.isFinite(Number(params.max_eur)) ? Number(params.max_eur) : null;
  const deckingOnly = String(params.decking_only || '') === '1' || params.decking_only === true;
  const qFilter = String(params.q || '').trim().toLowerCase();
  const qTerms = qFilter ? qFilter.split(/\s+/).filter(Boolean) : [];

  let filtered = all;
  if (yearSet) filtered = filtered.filter(r => yearSet.has(r.year));
  if (execYearSet) filtered = filtered.filter(r => execYearSet.has(r.execution_year));
  if (fromDate) filtered = filtered.filter(r => r.date >= fromDate);
  if (toDate) filtered = filtered.filter(r => r.date <= toDate);
  if (agentSet) filtered = filtered.filter(r => agentSet.has(normKey(r.agent)));
  if (zoneSet) filtered = filtered.filter(r => zoneSet.has(normKey(r.zone)));
  if (materialSet) filtered = filtered.filter(r => materialSet.has(normKey(r.material)));
  if (contactSet) filtered = filtered.filter(r => contactSet.has(normKey(r.contact)));
  if (jobTypeSet) filtered = filtered.filter(r => jobTypeSet.has(normKey(r.job_type)));
  if (statusSet) {
    filtered = filtered.filter(r => {
      const bNorm = normKey(r.bucket);
      const sNorm = normKey(r.status_raw);
      return statusSet.has(bNorm) || statusSet.has(sNorm) || (statusSet.has('SOLD') && r.bucket === 'chiuso') || (statusSet.has('LOST') && r.bucket === 'perso') || (statusSet.has('OPEN') && r.bucket === 'aperto');
    });
  }
  if (minEur !== null) filtered = filtered.filter(r => r.value >= minEur);
  if (maxEur !== null) filtered = filtered.filter(r => r.value <= maxEur);
  if (deckingOnly) filtered = filtered.filter(r => r.is_decking);
  if (qTerms.length > 0) {
    filtered = filtered.filter(r => {
      const hay = [
        r.sede,
        r.client_name,
        r.quote_code,
        r.number,
        r.agent,
        r.zone,
        r.material,
        r.contact,
        r.job_type,
        r.status_raw,
        r.date
      ].filter(Boolean).join(' ').toLowerCase();
      return qTerms.every(t => hay.includes(t));
    });
  }

  const mode = String(params.mode || 'overview').toLowerCase();
  const groupBy = String(params.groupBy || '').toLowerCase();
  const groupBy2 = String(params.groupBy2 || '').toLowerCase();

  let primaryDim = 'agent';
  if (groupBy) {
    primaryDim = groupBy;
  } else if (mode === 'bdgt_zona') {
    primaryDim = zoneSet ? 'month' : 'zone';
  } else if (mode === 'bdgt_prodotto') {
    primaryDim = materialSet ? 'agent' : 'material';
  } else if (mode === 'bdgt_contatto') {
    primaryDim = contactSet ? 'agent' : 'contact';
  } else if (mode === 'bdgt_conversioni') {
    primaryDim = agentSet ? 'month' : 'agent';
  }

  const summary = summarizeRows(filtered);
  const rows = groupRows(filtered, primaryDim, params.sortBy || 'chiusi_eur', groupBy2);

  // Breakdown secondari utili per le viste panoramiche e per drill-down
  const byAgent = groupRows(filtered, 'agent');
  const byMonth = groupRows(filtered, 'month');
  const popMap = loadPopolazioneComuni();
  const attachPop = (list) => list.map(item => {
    const p = popMap[normKey(item.key)];
    if (!p || !p.pop) return item;
    return {
      ...item,
      popolazione: Number(p.pop),
      is_turistico: Boolean(p.turistico),
      chiuso_per_1k_ab: round2((item.chiusi_eur / p.pop) * 1000),
      prev_per_10k_ab: round1((item.fatti_n / p.pop) * 10000)
    };
  });
  const byZone = attachPop(groupRows(filtered, 'zone'));
  const enrichedRows = primaryDim === 'zone' ? attachPop(rows) : rows;
  const byMaterial = groupRows(filtered, 'material');
  const byContact = groupRows(filtered, 'contact');
  const byStatusRaw = groupRows(filtered, 'status', 'fatti_eur');
  const byJobType = groupRows(filtered, 'job_type');

  // Dettaglio ultime quote filtrate (max 150) per verifica puntuale / export
  const quotesDetail = filtered
    .slice()
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 150)
    .map(r => ({
      number: r.number,
      quote_code: r.quote_code,
      date: r.date,
      cliente: r.client_name,
      agent: r.agent,
      zone: r.zone,
      material: r.material,
      contact: r.contact,
      status: r.status_raw,
      bucket: r.bucket,
      value: r.value
    }));

  return {
    ok: true,
    sede,
    mode,
    group_by: primaryDim,
    group_by_2: groupBy2 || '',
    scope: user.role === 'ADMIN' ? 'Tutti gli agenti' : `Agente: ${user.user}`,
    applied_filters: {
      year: String(params.year || 'all'),
      execution_year: String(params.execution_year || 'all'),
      from: fromDate,
      to: toDate,
      agent: String(params.agent || 'all'),
      zone: String(params.zone || 'all'),
      material: String(params.material || 'all'),
      contact: String(params.contact || 'all'),
      job_type: String(params.job_type || 'all'),
      status: String(params.status || 'all'),
      min_eur: minEur,
      max_eur: maxEur,
      decking_only: deckingOnly,
      q: qFilter
    },
    facets,
    summary,
    rows: enrichedRows,
    breakdowns: {
      by_agent: byAgent,
      by_month: byMonth,
      by_zone: byZone,
      by_material: byMaterial,
      by_contact: byContact,
      by_status: byStatusRaw,
      by_job_type: byJobType
    },
    quotes_count: filtered.length,
    quotes_sample: quotesDetail
  };
}

export async function exportReportisticaBudgetXlsx(params = {}, user = {}, config = {}) {
  const data = await getReportisticaBudget(params, user, config);
  if (!data.ok) return data;

  const modeLabels = {
    overview: 'Riepilogo Genesy',
    bdgt_zona: 'Bdgt per Zona',
    bdgt_prodotto: 'Bdgt per Prodotto',
    bdgt_contatto: 'Bdgt per Contatto',
    bdgt_conversioni: 'Bdgt Conversioni'
  };
  const sheetName = modeLabels[data.mode] || 'Reportistica Budget';
  const dimLabel = data.group_by_2 && data.group_by_2 !== data.group_by
    ? `${data.group_by.toUpperCase()} × ${data.group_by_2.toUpperCase()}`
    : data.group_by.toUpperCase();

  const headers = [
    dimLabel,
    'Preventivi (n)',
    'Preventivato (€)',
    'Chiusi (n)',
    'Chiuso (€)',
    'Aperti (n)',
    'Aperto (€)',
    'Persi (n)',
    'Perso (€)',
    'Conv. % (n)',
    'Conv. % (€)',
    'Quota Chiuso %',
    'Ticket Medio (€)'
  ];

  const rows = (data.rows || []).map(r => [
    r.label,
    r.fatti_n,
    r.fatti_eur,
    r.chiusi_n,
    r.chiusi_eur,
    r.aperti_n,
    r.aperti_eur,
    r.persi_n,
    r.persi_eur,
    r.conv_n_pct,
    r.conv_eur_pct,
    r.quota_chiuso_pct,
    r.ticket_medio_chiuso
  ]);

  if (data.summary) {
    const s = data.summary;
    rows.push([
      'TOTALE',
      s.fatti_n,
      s.fatti_eur,
      s.chiusi_n,
      s.chiusi_eur,
      s.aperti_n,
      s.aperti_eur,
      s.persi_n,
      s.persi_eur,
      s.conv_n_pct,
      s.conv_eur_pct,
      100,
      s.ticket_medio_chiuso
    ]);
  }

  const buffer = buildXlsxBuffer({ sheetName, headers, rows });
  const safeMode = String(data.mode || 'report').replace(/[^a-z0-9_-]/gi, '_');
  const filename = `nexus_${safeMode}_${data.sede}_${new Date().toISOString().slice(0, 10)}.xlsx`;
  return { ok: true, filename, buffer };
}
