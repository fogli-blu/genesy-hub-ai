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

function normalizeQuote(q) {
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

function groupRows(rows, dim, sortBy = 'chiusi_eur') {
  const map = new Map();
  let totalChiusiEur = 0;

  for (const r of rows) {
    if (r.bucket === 'chiuso') totalChiusiEur += r.value;
    let key;
    if (dim === 'agent') key = r.agent;
    else if (dim === 'zone') key = r.zone;
    else if (dim === 'material') key = r.material;
    else if (dim === 'contact') key = r.contact;
    else if (dim === 'month') key = r.month;
    else if (dim === 'job_type') key = r.job_type;
    else if (dim === 'status') key = r.status_raw;
    else if (dim === 'agent_month') key = `${r.agent} — ${r.month}`;
    else if (dim === 'zone_month') key = `${r.zone} — ${r.month}`;
    else if (dim === 'material_agent') key = `${r.material} — ${r.agent}`;
    else if (dim === 'contact_agent') key = `${r.contact} — ${r.agent}`;
    else key = r.agent;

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

export async function getReportisticaBudget(params = {}, user = {}, config = {}) {
  const sede = String(params.sede || 'romagna').toLowerCase();
  if (user.role !== 'ADMIN' && !(user.authorizedSedi || ['romagna']).includes(sede)) {
    return { ok: false, error: `Sede ${sede} non autorizzata per il tuo profilo.` };
  }

  const rawRes = await fetchGenesyQuotesRaw(sede, config);
  if (!rawRes.ok) return rawRes;

  let all = rawRes.quotes
    .filter(q => q && q.deleted !== true && q.extra_fields?.excludeFromStats !== true && q.excludeFromStats !== true)
    .map(normalizeQuote);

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
  const yearFilter = String(params.year || '').trim();
  const execYearFilter = String(params.execution_year || '').trim();
  const agentFilter = String(params.agent || '').trim();
  const zoneFilter = String(params.zone || '').trim();
  const materialFilter = String(params.material || '').trim();
  const contactFilter = String(params.contact || '').trim();
  const jobTypeFilter = String(params.job_type || '').trim();
  const statusFilter = String(params.status || '').trim().toLowerCase();
  const deckingOnly = String(params.decking_only || '') === '1' || params.decking_only === true;
  const qFilter = String(params.q || '').trim().toLowerCase();
  const qTerms = qFilter ? qFilter.split(/\s+/).filter(Boolean) : [];

  let filtered = all;
  if (yearFilter && yearFilter !== 'all') {
    filtered = filtered.filter(r => r.year === yearFilter);
  }
  if (execYearFilter && execYearFilter !== 'all') {
    filtered = filtered.filter(r => r.execution_year === execYearFilter);
  }
  if (fromDate) {
    filtered = filtered.filter(r => r.date >= fromDate);
  }
  if (toDate) {
    filtered = filtered.filter(r => r.date <= toDate);
  }
  if (agentFilter && agentFilter !== 'all') {
    const aNorm = normKey(agentFilter);
    filtered = filtered.filter(r => normKey(r.agent) === aNorm);
  }
  if (zoneFilter && zoneFilter !== 'all') {
    const zNorm = normKey(zoneFilter);
    filtered = filtered.filter(r => normKey(r.zone) === zNorm);
  }
  if (materialFilter && materialFilter !== 'all') {
    const mNorm = normKey(materialFilter);
    filtered = filtered.filter(r => normKey(r.material) === mNorm);
  }
  if (contactFilter && contactFilter !== 'all') {
    const cNorm = normKey(contactFilter);
    filtered = filtered.filter(r => normKey(r.contact) === cNorm);
  }
  if (jobTypeFilter && jobTypeFilter !== 'all') {
    const jNorm = normKey(jobTypeFilter);
    filtered = filtered.filter(r => normKey(r.job_type) === jNorm);
  }
  if (statusFilter && statusFilter !== 'all') {
    if (statusFilter === 'chiuso' || statusFilter === 'sold') {
      filtered = filtered.filter(r => r.bucket === 'chiuso');
    } else if (statusFilter === 'perso' || statusFilter === 'lost') {
      filtered = filtered.filter(r => r.bucket === 'perso');
    } else if (statusFilter === 'aperto' || statusFilter === 'open') {
      filtered = filtered.filter(r => r.bucket === 'aperto');
    }
  }
  if (deckingOnly) {
    filtered = filtered.filter(r => r.is_decking);
  }
  if (qTerms.length > 0) {
    filtered = filtered.filter(r => {
      const hay = [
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

  let primaryDim = 'agent';
  if (groupBy) {
    primaryDim = groupBy;
  } else if (mode === 'bdgt_zona') {
    primaryDim = zoneFilter && zoneFilter !== 'all' ? 'month' : 'zone';
  } else if (mode === 'bdgt_prodotto') {
    primaryDim = materialFilter && materialFilter !== 'all' ? 'agent' : 'material';
  } else if (mode === 'bdgt_contatto') {
    primaryDim = contactFilter && contactFilter !== 'all' ? 'agent' : 'contact';
  } else if (mode === 'bdgt_conversioni') {
    primaryDim = agentFilter && agentFilter !== 'all' ? 'month' : 'agent';
  }

  const summary = summarizeRows(filtered);
  const rows = groupRows(filtered, primaryDim, params.sortBy || 'chiusi_eur');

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
    scope: user.role === 'ADMIN' ? 'Tutti gli agenti' : `Agente: ${user.user}`,
    applied_filters: {
      year: yearFilter || 'all',
      execution_year: execYearFilter || 'all',
      from: fromDate,
      to: toDate,
      agent: agentFilter || 'all',
      zone: zoneFilter || 'all',
      material: materialFilter || 'all',
      contact: contactFilter || 'all',
      job_type: jobTypeFilter || 'all',
      status: statusFilter || 'all',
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
  const dimLabel = data.group_by.toUpperCase();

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
