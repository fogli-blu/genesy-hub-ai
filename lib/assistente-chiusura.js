import { fetchGenesyQuotesRaw } from './connectors/genesy-stats.js';
import { getAppointmentNotesMap } from './appuntamenti-notes.js';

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

function cleanStr(v, fallback = '') {
  const s = String(v ?? '').trim();
  return s || fallback;
}

function classifyStatus(status) {
  const st = String(status || '').trim().toLowerCase();
  if (SOLD_STATUSES.has(st)) return 'chiuso';
  if (LOST_STATUSES.has(st)) return 'perso';
  return 'aperto';
}

function computeQuoteMetrics(q) {
  const items = Array.isArray(q.items_json) ? q.items_json : (Array.isArray(q.items) ? q.items : []);
  let activeSum = 0;
  let countedAny = false;
  let optionalCount = 0;
  let optionalEur = 0;
  let mainDesc = '';

  for (const it of items) {
    if (!it) continue;
    const tot = Number(it.total) || 0;
    if (it.isOptional === true) {
      optionalCount += 1;
      optionalEur += tot;
      continue;
    }
    if (it.includeInStats === false) continue;
    if (!mainDesc && it.description) mainDesc = String(it.description).trim();
    if (Number.isFinite(tot)) {
      activeSum += tot;
      countedAny = true;
    }
  }

  const value = countedAny ? round2(activeSum) : round2(Number(q.total) || 0);
  if (!mainDesc && items[0]?.description) {
    mainDesc = String(items[0].description).trim();
  }

  return {
    value,
    optional_count: optionalCount,
    optional_eur: round2(optionalEur),
    main_description: mainDesc.slice(0, 120)
  };
}

function bumpStat(map, key, isClosed, value) {
  if (!key) return;
  if (!map.has(key)) map.set(key, { total: 0, closed: 0, closedEur: 0 });
  const obj = map.get(key);
  obj.total += 1;
  if (isClosed) {
    obj.closed += 1;
    obj.closedEur += value;
  }
}

function getConvRate(map, key, minSamples = 3) {
  const obj = map.get(key);
  if (!obj || obj.total < minSamples) return null;
  return obj.closed / obj.total;
}

function buildWhatsappDraft({ clientFirst, quoteCode, mainDesc, material, contact, daysOpen, isOptional, value }) {
  const greet = clientFirst ? `Buongiorno ${clientFirst},` : 'Buongiorno,';
  const refPart = quoteCode ? ` (rif. ${quoteCode})` : '';
  const prodLabel = mainDesc
    ? `"${mainDesc.slice(0, 65)}${mainDesc.length > 65 ? '...' : ''}"`
    : (material && material !== 'NON SPECIFICATO' ? material.toLowerCase() : 'il lavoro richiesto');

  if (contact === 'ARK' || contact === 'GEOM' || contact === 'IMPRESA') {
    return `${greet} ti scrivo un rapido aggiornamento sul preventivo${refPart} per ${prodLabel}. Se il cliente desidera rivedere finiture, tempi di posa o una versione snellita della proposta${isOptional ? ' (valutando anche quali optional includere)' : ''}, sono disponibile per un confronto veloce oggi o domani. Come stanno procedendo le valutazioni?`;
  }

  if (daysOpen > 30) {
    return `${greet} riprendo il preventivo${refPart} per ${prodLabel} inviato qualche settimana fa. È ancora un progetto in corso? Se ci sono dubbi sul budget o sui tempi, possiamo rivedere insieme la soluzione migliore${isOptional ? ' o modulare le opzioni incluse' : ''}. Resto a disposizione quando preferisce!`;
  }

  if (value >= 10000) {
    return `${greet} le scrivo riguardo al preventivo${refPart} per ${prodLabel}. Trattandosi di un intervento importante, mi farebbe piacere fare un breve punto telefonico o in showroom per rispondere a eventuali domande e confermare la disponibilità di materiale e posa. Quando le farebbe comodo sentirci 5 minuti?`;
  }

  return `${greet} le scrivo per sapere se ha avuto modo di visionare il preventivo${refPart} per ${prodLabel}. Per qualsiasi dubbio tecnico, campione o per bloccare la finestra di posa, mi faccia sapere: sono a disposizione per sentirci anche solo qualche minuto.`;
}

export async function getAssistenteChiusura(params = {}, user = {}, config = {}) {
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
      const metrics = computeQuoteMetrics(q);
      const rawDate = String(q.date || q.created_at || '').slice(0, 10);
      const bucket = classifyStatus(q.status);
      const agent = cleanStr(q.agent, 'Non assegnato');
      const zone = normKey(q.zone || ef.siteCity || cust.city || '') || 'N/D';
      const material = normKey(ef.material) || 'NON SPECIFICATO';
      const contact = normKey(ef.contact) || 'NON SPECIFICATO';
      const clientFirst = cleanStr(cust.name, '').split(/\s+/)[0] || '';
      const clientName = [cust.name, cust.surname].filter(Boolean).join(' ').trim()
        || cleanStr(ef.reference, '').split(' - ')[0].trim()
        || 'N/D';
      return {
        id: q.id,
        number: q.number,
        quote_code: cleanStr(ef.quoteCode, ''),
        date: rawDate,
        status: cleanStr(q.status, 'Aperto'),
        bucket,
        agent,
        zone,
        material,
        contact,
        client_name: clientName,
        client_first: clientFirst,
        client_phone: cleanStr(cust.mobile || cust.phone || cust.phone_office, ''),
        value: metrics.value,
        optional_count: metrics.optional_count,
        optional_eur: metrics.optional_eur,
        main_description: metrics.main_description
      };
    });

  // Segregazione agente
  if (user.role !== 'ADMIN') {
    const me = String(user.user || '').toLowerCase().trim();
    all = all.filter(r => {
      const ag = r.agent.toLowerCase().trim();
      return ag && (ag.includes(me) || me.includes(ag));
    });
  }

  // Costruzione benchmark storici SOLO sui preventivi già definiti (Chiusi + Persi)
  const settled = all.filter(r => r.bucket === 'chiuso' || r.bucket === 'perso');
  const teamTotal = settled.length;
  const teamClosed = settled.filter(r => r.bucket === 'chiuso').length;
  const teamRate = teamTotal > 0 ? teamClosed / teamTotal : 0.5;

  const byAgent = new Map();
  const byAgentContact = new Map();
  const byAgentMaterial = new Map();
  const byAgentZone = new Map();
  const byMaterial = new Map();

  for (const r of settled) {
    const isC = r.bucket === 'chiuso';
    bumpStat(byAgent, normKey(r.agent), isC, r.value);
    bumpStat(byAgentContact, `${normKey(r.agent)}|${r.contact}`, isC, r.value);
    bumpStat(byAgentMaterial, `${normKey(r.agent)}|${r.material}`, isC, r.value);
    bumpStat(byAgentZone, `${normKey(r.agent)}|${r.zone}`, isC, r.value);
    bumpStat(byMaterial, r.material, isC, r.value);
  }

  const nowMs = Date.now();
  const agentFilter = cleanStr(params.agent, 'all');
  const materialFilter = cleanStr(params.material, 'all');
  const contactFilter = cleanStr(params.contact, 'all');
  const zoneFilter = cleanStr(params.zone, 'all');
  const minValue = Number(params.min_value || 0) || 0;
  const qFilter = cleanStr(params.q, '').toLowerCase();
  const qTerms = qFilter ? qFilter.split(/\s+/).filter(Boolean) : [];
  const limit = Math.min(Math.max(Number(params.limit || 50) || 50, 1), 200);

  let opens = all.filter(r => r.bucket === 'aperto');
  if (agentFilter && agentFilter !== 'all') {
    const aNorm = normKey(agentFilter);
    opens = opens.filter(r => normKey(r.agent) === aNorm);
  }
  if (materialFilter && materialFilter !== 'all') {
    const mNorm = normKey(materialFilter);
    opens = opens.filter(r => r.material === mNorm);
  }
  if (contactFilter && contactFilter !== 'all') {
    const cNorm = normKey(contactFilter);
    opens = opens.filter(r => r.contact === cNorm);
  }
  if (zoneFilter && zoneFilter !== 'all') {
    const zNorm = normKey(zoneFilter);
    opens = opens.filter(r => r.zone === zNorm);
  }
  if (minValue > 0) {
    opens = opens.filter(r => r.value >= minValue);
  }
  if (qTerms.length > 0) {
    opens = opens.filter(r => {
      const hay = `${r.client_name} ${r.quote_code} ${r.number} ${r.agent} ${r.zone} ${r.material} ${r.contact} ${r.main_description}`.toLowerCase();
      return qTerms.every(t => hay.includes(t));
    });
  }

  const notesMap = getAppointmentNotesMap();

  const enriched = opens.map(r => {
    const dMs = r.date ? Date.parse(`${r.date}T00:00:00Z`) : nowMs;
    const daysOpen = Math.max(0, Math.floor((nowMs - dMs) / 86400000));

    const aKey = normKey(r.agent);
    const rAgent = getConvRate(byAgent, aKey, 3);
    const rContact = getConvRate(byAgentContact, `${aKey}|${r.contact}`, 3);
    const rMat = getConvRate(byAgentMaterial, `${aKey}|${r.material}`, 3);
    const rZone = getConvRate(byAgentZone, `${aKey}|${r.zone}`, 3);

    const weights = [];
    if (rContact !== null) weights.push([rContact, 0.35]);
    if (rMat !== null) weights.push([rMat, 0.25]);
    if (rZone !== null) weights.push([rZone, 0.2]);
    if (rAgent !== null) weights.push([rAgent, 0.2]);

    let estProb = teamRate;
    if (weights.length > 0) {
      const wSum = weights.reduce((s, [, w]) => s + w, 0);
      estProb = weights.reduce((s, [val, w]) => s + val * w, 0) / wSum;
    }
    const estProbPct = round1(estProb * 100);

    const agentStat = byAgent.get(aKey);
    const avgClosed = agentStat && agentStat.closed > 0
      ? round2(agentStat.closedEur / agentStat.closed)
      : 5000;
    const ticketRatio = avgClosed > 0 ? round1(r.value / avgClosed) : 1;

    // Scoring priorità 0-100: valore atteso (val * prob) + freschezza
    const expectedValue = r.value * estProb;
    const valScore = Math.min(50, Math.round((expectedValue / 10000) * 50));
    const probScore = Math.round(estProb * 30);
    let recencyScore = 10;
    if (daysOpen >= 3 && daysOpen <= 30) recencyScore = 20;
    else if (daysOpen >= 31 && daysOpen <= 60) recencyScore = 14;
    else if (daysOpen > 60) recencyScore = 6;
    const priorityScore = Math.min(100, Math.max(5, valScore + probScore + recencyScore));
    const priorityLevel = priorityScore >= 60 ? 'ALTA' : (priorityScore >= 38 ? 'MEDIA' : 'BASSA');

    // Consigli operativi personalizzati
    const advice = [];
    if (daysOpen >= 30) {
      advice.push(`Fermo da ${daysOpen} giorni: ricontatta oggi per verificare se il progetto è ancora attivo.`);
    } else if (daysOpen >= 5 && daysOpen <= 21) {
      advice.push(`Finestra ideale di follow-up (${daysOpen} gg): buona reattività per chiudere.`);
    }
    if (ticketRatio >= 1.6 && r.value >= 7000) {
      advice.push(`Ticket ${ticketRatio}× sopra la media chiusa del venditore (€ ${Math.round(avgClosed)}): valuta affiancamento o opzione modulare.`);
    }
    if (r.optional_count > 0) {
      advice.push(`Contiene ${r.optional_count} voci opzionali (€ ${Math.round(r.optional_eur)}): usale come leva per rientrare nel budget.`);
    }
    if (rContact !== null && rContact < 0.4) {
      advice.push(`Canale ${r.contact} con resa storica bassa (${round1(rContact * 100)}%): verifica subito budget e tempi prima di rilavorare il preventivo.`);
    } else if (rContact !== null && rContact >= 0.6) {
      advice.push(`Canale ${r.contact} ad alta resa storica (${round1(rContact * 100)}%): priorità alta.`);
    }
    if (r.material === 'PARQUET' && r.value >= 8000) {
      advice.push('Se l’obiezione è il prezzo, proponi una finitura intermedia o alternativa SPC.');
    }
    if (advice.length === 0) {
      advice.push('Proponi un breve punto telefonico per fissare sopralluogo/campione e data posa.');
    }

    // Margine di manovra scontistica prudenziale (stima commerciale)
    let suggestedDiscount = '0–3%';
    if (priorityLevel === 'ALTA' && ticketRatio >= 1.5) suggestedDiscount = '3–5% (verificare margine reale)';
    else if (daysOpen > 30) suggestedDiscount = '0–5% o omaggio accessorio';

    const qNotes = [
      ...(notesMap.get(normKey(r.quote_code)) || []),
      ...(notesMap.get(normKey(r.id)) || [])
    ].filter((n, idx, arr) => arr.findIndex(x => x.id === n.id) === idx);
    const latestNote = qNotes[0] || null;
    if (latestNote) {
      if (latestNote.blocchi?.length) {
        advice.unshift(`Appuntamento — Blocchi: ${latestNote.blocchi.join('; ')}`);
      }
      if (latestNote.consigli_chiusura?.length) {
        advice.push(`Appuntamento — Consiglio: ${latestNote.consigli_chiusura[0]}`);
      }
      if (latestNote.concorrente_citato) {
        advice.push(`Concorrente citato in appuntamento: ${latestNote.concorrente_citato}.`);
      }
    }

    const whatsappDraft = (latestNote && latestNote.whatsapp_suggerito)
      ? latestNote.whatsapp_suggerito
      : buildWhatsappDraft({
      clientFirst: r.client_first,
      quoteCode: r.quote_code || (r.number ? `#${r.number}` : ''),
      mainDesc: r.main_description,
      material: r.material,
      contact: r.contact,
      daysOpen,
      isOptional: r.optional_count > 0,
      value: r.value
    });

    return {
      id: r.id,
      number: r.number,
      quote_code: r.quote_code,
      date: r.date,
      days_open: daysOpen,
      cliente: r.client_name,
      telefono: r.client_phone,
      agent: r.agent,
      zone: r.zone,
      material: r.material,
      contact: r.contact,
      value: r.value,
      expected_value: round2(expectedValue),
      optional_count: r.optional_count,
      optional_eur: r.optional_eur,
      estimated_conv_pct: estProbPct,
      agent_avg_closed: avgClosed,
      ticket_ratio: ticketRatio,
      priority_score: priorityScore,
      priority_level: priorityLevel,
      suggested_discount: suggestedDiscount,
      main_description: r.main_description,
      advice,
      whatsapp_draft: whatsappDraft,
      appointment_notes: qNotes.slice(0, 3)
    };
  });

  enriched.sort((a, b) => b.priority_score - a.priority_score || b.expected_value - a.expected_value);

  const totalOpenEur = round2(enriched.reduce((s, r) => s + r.value, 0));
  const totalExpectedEur = round2(enriched.reduce((s, r) => s + r.expected_value, 0));
  const highCount = enriched.filter(r => r.priority_level === 'ALTA').length;
  const staleCount = enriched.filter(r => r.days_open > 30).length;

  return {
    ok: true,
    sede,
    scope: user.role === 'ADMIN' ? 'Tutti gli agenti' : `Agente: ${user.user}`,
    summary: {
      aperti_n: enriched.length,
      aperti_eur: totalOpenEur,
      valore_atteso_eur: totalExpectedEur,
      priorita_alta_n: highCount,
      fermi_oltre_30gg_n: staleCount
    },
    items: enriched.slice(0, limit)
  };
}
