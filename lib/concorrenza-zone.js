import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './env.js';
import { fetchGenesyQuotesRaw } from './connectors/genesy-stats.js';

const COMPETITORS_FILE = path.join(APP_ROOT, 'data', 'concorrenti_zone.json');
const POP_FILE = path.join(APP_ROOT, 'data', 'popolazione_comuni.json');

export function loadPopolazioneComuni() {
  try {
    if (!fs.existsSync(POP_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(POP_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function loadConcorrentiZone() {
  try {
    if (!fs.existsSync(COMPETITORS_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(COMPETITORS_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveConcorrentiZone(list) {
  const dir = path.dirname(COMPETITORS_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(COMPETITORS_FILE, JSON.stringify(list, null, 2), 'utf8');
}

export function addConcorrenteZone(payload = {}) {
  const name = String(payload.name || '').trim();
  const zone = normKey(payload.zone || '');
  if (!name || !zone) return { ok: false, error: 'Nome concorrente e zona sono obbligatori.' };

  const areasRaw = Array.isArray(payload.areas)
    ? payload.areas
    : String(payload.areas || '').split(',');
  const areas = Array.from(new Set([zone, ...areasRaw.map(normKey).filter(Boolean)]));

  const specRaw = Array.isArray(payload.specialties)
    ? payload.specialties
    : String(payload.specialties || '').split(',');
  const specialties = Array.from(new Set(specRaw.map(normKey).filter(Boolean)));

  const list = loadConcorrentiZone();
  const item = {
    id: `comp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    zone,
    areas,
    name,
    specialties,
    url: String(payload.url || '').trim(),
    notes: String(payload.notes || '').trim()
  };
  list.push(item);
  saveConcorrentiZone(list);
  return { ok: true, item, total: list.length };
}

export function deleteConcorrenteZone(id) {
  const list = loadConcorrentiZone();
  const next = list.filter(c => String(c.id) !== String(id));
  if (next.length === list.length) return { ok: false, error: 'Concorrente non trovato.' };
  saveConcorrentiZone(next);
  return { ok: true, total: next.length };
}

const SOLD_STATUSES = new Set(['chiuso', 'ordine confermato']);
const LOST_STATUSES = new Set(['perso', 'rifiutato']);

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function normKey(v) {
  return String(v ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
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
    let any = false;
    for (const it of items) {
      if (!it || it.includeInStats === false) continue;
      const tot = Number(it.total);
      if (Number.isFinite(tot)) {
        sum += tot;
        any = true;
      }
    }
    if (any) return round2(sum);
  }
  return round2(Number(q.total) || 0);
}

function topEntry(map) {
  let bestKey = '';
  let bestVal = 0;
  for (const [k, v] of map.entries()) {
    if (v > bestVal) {
      bestKey = k;
      bestVal = v;
    }
  }
  return bestKey ? { label: bestKey, value: round2(bestVal) } : null;
}

export async function getConcorrenzaZone(params = {}, user = {}, config = {}) {
  const sede = String(params.sede || 'romagna').toLowerCase();
  if (user.role !== 'ADMIN' && !(user.authorizedSedi || ['romagna']).includes(sede)) {
    return { ok: false, error: `Sede ${sede} non autorizzata per il tuo profilo.` };
  }

  const rawRes = await fetchGenesyQuotesRaw(sede, config);
  if (!rawRes.ok) return rawRes;

  let all = rawRes.quotes
    .filter(q => q && q.deleted !== true && q.extra_fields?.excludeFromStats !== true && q.excludeFromStats !== true)
    .map(q => {
      const ef = q.extra_fields && typeof q.extra_fields === 'object' ? q.extra_fields : {};
      const cust = q.customer_snapshot_json && typeof q.customer_snapshot_json === 'object' ? q.customer_snapshot_json : {};
      const rawDate = String(q.date || q.created_at || '').slice(0, 10);
      const clientName = [cust.name, cust.surname].filter(Boolean).join(' ').trim() || String(ef.reference || '').split(' - ')[0].trim();
      return {
        date: rawDate,
        year: /^\d{4}/.test(rawDate) ? rawDate.slice(0, 4) : '',
        client_name: clientName,
        quote_code: String(ef.quoteCode || '').trim(),
        agent: String(q.agent || 'Non assegnato').trim(),
        zone: normKey(q.zone || ef.siteCity || cust.city || '') || 'N/D',
        material: normKey(ef.material) || 'NON SPECIFICATO',
        contact: normKey(ef.contact) || 'NON SPECIFICATO',
        bucket: classifyStatus(q.status),
        value: computeQuoteValue(q),
        loss_reason: String(ef.lossReason || '').trim(),
        competitor: String(ef.competitor || '').trim()
      };
    });

  if (user.role !== 'ADMIN') {
    const me = String(user.user || '').toLowerCase().trim();
    all = all.filter(r => {
      const ag = r.agent.toLowerCase().trim();
      return ag && (ag.includes(me) || me.includes(ag));
    });
  }

  const agentFilter = String(params.agent || 'all').trim();
  const zoneFilter = String(params.zone || 'all').trim();
  const materialFilter = String(params.material || 'all').trim();
  const contactFilter = String(params.contact || 'all').trim();
  const yearFilter = String(params.year || 'all').trim();
  const fromDate = String(params.from || '').trim();
  const toDate = String(params.to || '').trim();
  const qFilter = String(params.q || '').trim().toLowerCase();
  const qTerms = qFilter ? qFilter.split(/\s+/).filter(Boolean) : [];
  const minQuotes = Math.max(1, Number(params.min_quotes || (zoneFilter !== 'all' ? 1 : 3)) || 3);

  if (yearFilter && yearFilter !== 'all') {
    all = all.filter(r => r.year === yearFilter);
  }
  if (fromDate) all = all.filter(r => r.date >= fromDate);
  if (toDate) all = all.filter(r => r.date <= toDate);
  if (agentFilter && agentFilter !== 'all') {
    const aNorm = normKey(agentFilter);
    all = all.filter(r => normKey(r.agent) === aNorm);
  }
  if (zoneFilter && zoneFilter !== 'all') {
    const zNorm = normKey(zoneFilter);
    all = all.filter(r => r.zone === zNorm);
  }
  if (materialFilter && materialFilter !== 'all') {
    const mNorm = normKey(materialFilter);
    all = all.filter(r => r.material === mNorm);
  }
  if (contactFilter && contactFilter !== 'all') {
    const cNorm = normKey(contactFilter);
    all = all.filter(r => r.contact === cNorm);
  }
  if (qTerms.length > 0) {
    all = all.filter(r => {
      const hay = `${r.client_name} ${r.quote_code} ${r.agent} ${r.zone} ${r.material} ${r.contact} ${r.competitor} ${r.loss_reason}`.toLowerCase();
      return qTerms.every(t => hay.includes(t));
    });
  }

  // Solo preventivi definiti (Chiusi + Persi) per tasso di perdita realistico
  const settled = all.filter(r => r.bucket === 'chiuso' || r.bucket === 'perso');
  const sedeTotalN = settled.length;
  const sedeLostN = settled.filter(r => r.bucket === 'perso').length;
  const sedeTotalEur = settled.reduce((s, r) => s + r.value, 0);
  const sedeLostEur = settled.filter(r => r.bucket === 'perso').reduce((s, r) => s + r.value, 0);
  const sedeAvgLossN = sedeTotalN > 0 ? (sedeLostN / sedeTotalN) * 100 : 0;
  const sedeAvgLossEur = sedeTotalEur > 0 ? (sedeLostEur / sedeTotalEur) * 100 : 0;

  const zoneMap = new Map();
  const reasonMap = new Map();
  const competitorMap = new Map();
  const mappedAll = loadConcorrentiZone();
  const popMap = loadPopolazioneComuni();

  for (const r of settled) {
    if (!zoneMap.has(r.zone)) {
      zoneMap.set(r.zone, {
        zone: r.zone,
        chiusi_n: 0,
        chiusi_eur: 0,
        persi_n: 0,
        persi_eur: 0,
        lost_by_mat: new Map(),
        lost_by_contact: new Map(),
        competitors: new Map(),
        reasons: new Map()
      });
    }
    const z = zoneMap.get(r.zone);
    if (r.bucket === 'chiuso') {
      z.chiusi_n += 1;
      z.chiusi_eur += r.value;
    } else {
      z.persi_n += 1;
      z.persi_eur += r.value;
      z.lost_by_mat.set(r.material, (z.lost_by_mat.get(r.material) || 0) + r.value);
      z.lost_by_contact.set(r.contact, (z.lost_by_contact.get(r.contact) || 0) + r.value);
      if (r.loss_reason) {
        const rk = r.loss_reason;
        z.reasons.set(rk, (z.reasons.get(rk) || 0) + 1);
        reasonMap.set(rk, (reasonMap.get(rk) || 0) + 1);
      }
      if (r.competitor) {
        const ck = normKey(r.competitor);
        z.competitors.set(ck, (z.competitors.get(ck) || 0) + r.value);
        competitorMap.set(ck, (competitorMap.get(ck) || 0) + r.value);
      }
    }
  }

  const zones = Array.from(zoneMap.values())
    .map(z => {
      const defN = z.chiusi_n + z.persi_n;
      const defEur = z.chiusi_eur + z.persi_eur;
      const lossRateN = defN > 0 ? (z.persi_n / defN) * 100 : 0;
      const lossRateEur = defEur > 0 ? (z.persi_eur / defEur) * 100 : 0;
      const avgClosed = z.chiusi_n > 0 ? z.chiusi_eur / z.chiusi_n : 0;
      const avgLost = z.persi_n > 0 ? z.persi_eur / z.persi_n : 0;
      const pricePressureRatio = avgClosed > 0 && avgLost > 0 ? avgLost / avgClosed : 0;

      // Indice pressione competitiva 0-100
      const score = Math.min(100, Math.round(
        lossRateEur * 0.65 +
        (pricePressureRatio > 1 ? Math.min(25, (pricePressureRatio - 1) * 20) : 0) +
        Math.min(10, z.persi_eur / 20000)
      ));
      const pressureLevel = score >= 58 ? 'ALTA' : (score >= 38 ? 'MEDIA' : 'BASSA');

      const topMat = topEntry(z.lost_by_mat);
      const topContact = topEntry(z.lost_by_contact);
      const topComp = topEntry(z.competitors);
      const topReason = topEntry(z.reasons);

      const zoneNorm = normKey(z.zone);
      const popEntry = popMap[zoneNorm] || null;
      const popolazione = popEntry ? Number(popEntry.pop) || 0 : 0;
      const isTuristico = popEntry ? Boolean(popEntry.turistico) : false;
      const chiusoPer1kAb = popolazione > 0 ? round2((z.chiusi_eur / popolazione) * 1000) : null;
      const defPer10kAb = popolazione > 0 ? round1((defN / popolazione) * 10000) : null;
      const topMatNorm = topMat ? normKey(topMat.label) : '';
      const mappedHere = mappedAll.filter(mc => {
        const mcZone = normKey(mc.zone);
        const mcAreas = (Array.isArray(mc.areas) ? mc.areas : []).map(normKey);
        return mcZone === zoneNorm || mcAreas.includes(zoneNorm);
      });
      const matchingMat = mappedHere.filter(mc =>
        topMatNorm && (Array.isArray(mc.specialties) ? mc.specialties : []).map(normKey).includes(topMatNorm)
      );

      return {
        zone: z.zone,
        popolazione: popolazione || null,
        is_turistico: isTuristico,
        chiuso_per_1k_ab: chiusoPer1kAb,
        definiti_per_10k_ab: defPer10kAb,
        definiti_n: defN,
        chiusi_n: z.chiusi_n,
        chiusi_eur: round2(z.chiusi_eur),
        persi_n: z.persi_n,
        persi_eur: round2(z.persi_eur),
        loss_rate_n_pct: round1(lossRateN),
        loss_rate_eur_pct: round1(lossRateEur),
        conv_n_pct: round1(100 - lossRateN),
        conv_eur_pct: round1(100 - lossRateEur),
        avg_closed_eur: round2(avgClosed),
        avg_lost_eur: round2(avgLost),
        price_pressure_ratio: round1(pricePressureRatio),
        pressure_score: score,
        pressure_level: pressureLevel,
        top_lost_material: topMat ? topMat.label : '—',
        top_lost_contact: topContact ? topContact.label : '—',
        top_competitor: topComp ? `${topComp.label} (€ ${Math.round(topComp.value)})` : '—',
        top_reason: topReason ? topReason.label : '—',
        mapped_competitors: mappedHere.map(mc => ({
          id: mc.id,
          name: mc.name,
          zone: mc.zone,
          specialties: mc.specialties || [],
          url: mc.url || '',
          notes: mc.notes || '',
          matches_top_lost_material: topMatNorm ? (mc.specialties || []).map(normKey).includes(topMatNorm) : false
        })),
        matching_material_competitors: matchingMat.map(mc => mc.name)
      };
    })
    .filter(z => z.zone !== 'N/D' && z.definiti_n >= minQuotes)
    .sort((a, b) => b.persi_eur - a.persi_eur || b.pressure_score - a.pressure_score);

  const trackedReasons = Array.from(reasonMap.entries())
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count);

  const trackedCompetitors = Array.from(competitorMap.entries())
    .map(([competitor, lost_eur]) => ({ competitor, lost_eur: round2(lost_eur) }))
    .sort((a, b) => b.lost_eur - a.lost_eur);

  return {
    ok: true,
    sede,
    scope: user.role === 'ADMIN' ? 'Tutti gli agenti' : `Agente: ${user.user}`,
    summary: {
      definiti_n: sedeTotalN,
      persi_n: sedeLostN,
      persi_eur: round2(sedeLostEur),
      media_perdita_n_pct: round1(sedeAvgLossN),
      media_perdita_eur_pct: round1(sedeAvgLossEur),
      zone_analizzate: zones.length,
      zone_alta_pressione: zones.filter(z => z.pressure_level === 'ALTA').length,
      concorrenti_tracciati_n: trackedCompetitors.length,
      concorrenti_mappati_n: mappedAll.length
    },
    zones,
    tracked_reasons: trackedReasons,
    tracked_competitors: trackedCompetitors,
    mapped_competitors_all: mappedAll
  };
}
