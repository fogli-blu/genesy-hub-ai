import fs from 'node:fs';
import crypto from 'node:crypto';
import { loadConfig } from '../lib/env.js';
import { loadCruscottoStore } from '../lib/connectors/cruscotto.js';
import { readPillarStore, writePillarStore } from '../lib/genesy-hub-store.js';
import { getBilancioCompetenza } from '../lib/bilancio-competenza.js';

const config = loadConfig();
const crusStore = loadCruscottoStore(config);
const pillar = readPillarStore(config);

const rimanenzePath = 'C:/Users/Utente/.gemini/antigravity/brain/7ad4ad1e-1394-4eda-bb50-53f16684ab2c/scratch/rimanenze.json';
const matchReportPath = 'C:/Users/Utente/.gemini/antigravity/brain/7ad4ad1e-1394-4eda-bb50-53f16684ab2c/scratch/match_report_v2.json';

const rawRows = JSON.parse(fs.readFileSync(rimanenzePath, 'utf8')).Foglio1;
const matchReport = JSON.parse(fs.readFileSync(matchReportPath, 'utf8')).report;

function parseEuro(val) {
  const s = String(val || '').replace(/[€\s]/g, '').replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

// 1. Parse all rows from RIMANENZE 31 12.ods into per-commessa aggregates + D'ANDREA ACCONTI
let section = 'RIMANENZE';
const odsAgg = new Map();
const accontiDandrea = [];

for (const r of rawRows) {
  if (r.row_idx <= 1) continue;
  const c0 = (r.cells[0] || '').trim();
  const c1 = (r.cells[1] || '').trim();
  const c2 = (r.cells[2] || '').trim();
  const c3 = (r.cells[3] || '').trim();
  const c4 = (r.cells[4] || '').trim();

  if (/^FATTURE DA RICEVERE/i.test(c0)) { section = 'FATTURE_DA_RICEVERE'; continue; }
  if (/^LAVORI IN CORSO/i.test(c0)) { section = 'LAVORI_IN_CORSO'; continue; }
  if (/^RIMANENZE MAGAZZINO/i.test(c0)) continue;

  if (section === 'RIMANENZE' && ['MAGAZZINO', 'MATERIALE X CAMPIONI', 'CAMPIONI RICCIONE'].includes(c0.toUpperCase())) {
    continue;
  }

  if (section === 'LAVORI_IN_CORSO' && !c2 && /D'ANDREA ACCONTI/i.test(c0)) {
    accontiDandrea.push({
      fornitore: c0,
      documento: c1,
      data: '2026-12-03',
      importo: parseEuro(c3),
      nota: 'Importato da RIMANENZE 31 12.ods'
    });
    continue;
  }

  let commessaName = '';
  if (section === 'RIMANENZE') commessaName = c0;
  else if (section === 'FATTURE_DA_RICEVERE') commessaName = c2;
  else if (section === 'LAVORI_IN_CORSO' && c2 && !/^\d+([.,]\d+)?$/.test(c2)) commessaName = c2;

  if (!commessaName) continue;
  const key = commessaName.toUpperCase().replace(/\s+/g, ' ');
  if (!odsAgg.has(key)) {
    odsAgg.set(key, {
      raw: commessaName,
      valRimanenze: 0,
      valFattDaRicevere: 0,
      valLavoriInCorso: 0,
      isDaRendere: false,
      isDaRivendere: false,
      notes: []
    });
  }
  const agg = odsAgg.get(key);
  const amt = parseEuro(c3);
  if (section === 'RIMANENZE') {
    agg.valRimanenze = Math.round((agg.valRimanenze + amt) * 100) / 100;
    if (/da rendere/i.test(c4)) agg.isDaRendere = true;
    if (/da rivendere/i.test(c4)) agg.isDaRivendere = true;
    agg.notes.push(`${c1}${c2 ? ` (${c2})` : ''}: € ${amt.toFixed(2)}${c4 ? ` [${c4}]` : ''}`);
  } else if (section === 'FATTURE_DA_RICEVERE') {
    agg.valFattDaRicevere = Math.round((agg.valFattDaRicevere + amt) * 100) / 100;
    agg.notes.push(`Fatt. da ricevere ${c0 || '-'}: € ${amt.toFixed(2)}`);
  } else if (section === 'LAVORI_IN_CORSO') {
    agg.valLavoriInCorso = Math.round((agg.valLavoriInCorso + amt) * 100) / 100;
    agg.notes.push(`Lavoro in corso ${c0 || '-'} (${c1}): € ${amt.toFixed(2)}`);
  }
}

// 2. Build lookup of current Bilancio rows (including cantieri, cruscotto, giobby)
const allBil = getBilancioCompetenza({ cutoffDate: '2026-12-31' }, { role: 'ADMIN' }, config);
const bilByCode = new Map();
const bilByClient = [];
for (const r of allBil.rows) {
  const qc = String(r.codice || '').toLowerCase().trim();
  if (qc) {
    if (!bilByCode.has(qc)) bilByCode.set(qc, []);
    bilByCode.get(qc).push(r);
  }
  bilByClient.push(r);
}

// Explicit mapping for known variants / typos from ODS -> quote_code or search term
const EXPLICIT_CODE_MAP = {
  'DOI MANGANO SARA': 'Z29F',
  'G&G': 'F73V',
  'CAVAREI CHICCHIAMO': 'B1OE',
  'TECNOLOGICA': '62FB',
  'SANTORELLI': 'R9LF',
  'STRENIA FOGIEL': '90YF',
  'ACQUAS DA AROLDO': 'E04U',
  'CURZI MATTEI MAGA': '44EM',
  'BIGUZZI TIZIANA COMANDINI GABRIO PER MAGAZZINO': '32E9',
  'BIGUZZI TIZIANA COMANDINI GABRIO': '32E9',
  'EDILARREDO CARPI': 'A0II',
  'FRER SOPPALCO': 'J2F6',
  'EDILMAX VITALI': 'G3XT',
  'EDILMAX CIANFRONE': 'G3XT',
  'EDILMAX BORTOLOTTI': 'G3XT',
  "EDILMAX VIA DELL'ANCORA": 'G3XT'
};

function normTokens(s) {
  return String(s || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length >= 2);
}

// Helper to find Giobby docs for a name
function findGiobbyDocsForName(name) {
  const cleanName = name.replace(/DEDERICO/i, 'FEDERICO').replace(/\bAGG\b/i, '').replace(/SALA MOSTRA IMM /i, '');
  const tks = normTokens(cleanName);
  if (tks.length === 0) return [];
  return (crusStore?.giobbyDocs || []).filter(d => {
    const hay = `${d.reference || ''} ${d.contact_name || ''}`.toUpperCase();
    return tks.every(t => hay.includes(t));
  });
}

if (!pillar.bilancio_overrides || typeof pillar.bilancio_overrides !== 'object') {
  pillar.bilancio_overrides = {};
}
if (!Array.isArray(pillar.bilancio_anticipi_fornitori)) {
  pillar.bilancio_anticipi_fornitori = [];
}
const existingRim = new Map((pillar.rimanenze_commesse_ai || []).map(x => [String(x.id), x]));

let linkedExisting = 0;
let createdNewAi = 0;
let markedSaldateNote = 0;

for (const item of matchReport) {
  const keyUp = item.raw.toUpperCase().replace(/\s+/g, ' ');
  const agg = odsAgg.get(keyUp);
  if (!agg) continue;

  let hits = [];
  const expCode = EXPLICIT_CODE_MAP[keyUp];
  if (expCode && bilByCode.has(expCode.toLowerCase())) {
    hits.push(...bilByCode.get(expCode.toLowerCase()));
  }
  if (hits.length === 0) {
    for (const m of (item.matches || [])) {
      if (m.score >= 1.0) {
        const qc = String(m.quote_code || '').toLowerCase().trim();
        if (bilByCode.has(qc)) hits.push(...bilByCode.get(qc));
      }
    }
  }
  if (hits.length === 0) {
    const tks = normTokens(item.raw);
    for (const r of bilByClient) {
      const rTks = new Set(normTokens(`${r.cliente} ${r.codice}`));
      if (tks.length > 0 && tks.every(t => rTks.has(t))) hits.push(r);
    }
  }

  let commessaKey = '';
  let bestHit = null;
  if (hits.length > 0) {
    hits.sort((a, b) => Number(a.has_saldo) - Number(b.has_saldo));
    bestHit = hits[0];
    commessaKey = bestHit.commessa_key;
    linkedExisting++;
  } else {
    // Crea nuova commessa attiva AI collegandola ai documenti Giobby trovati
    const gDocs = findGiobbyDocsForName(item.raw);
    const ocDoc = gDocs.find(d => d.doc_type === 'OC');
    const ofDoc = gDocs.find(d => d.doc_type === 'OF');
    const ddtDoc = gDocs.find(d => d.doc_type === 'DDT');
    const firstDoc = ocDoc || ofDoc || ddtDoc || gDocs[0];
    const slug = normTokens(item.raw).join('-').slice(0, 24) || crypto.randomUUID().slice(0, 8);
    const id = `RIM-2026-${slug}`;
    const quoteCode = firstDoc ? `${firstDoc.doc_type}-${firstDoc.doc_number}` : `RIM-${slug.slice(0, 8).toUpperCase()}`;

    existingRim.set(id, {
      id,
      sede_code: 'romagna',
      quote_code: quoteCode,
      genesy_reference: item.raw,
      agent_name: 'Rimanenze 31/12',
      client_name: item.raw,
      client_aliases: [],
      quote_date: firstDoc?.doc_date ? String(firstDoc.doc_date).slice(0, 10) : '2026-12-03',
      operational_status: 'rimanenza_31_12',
      association_status: gDocs.length > 0 ? 'linked_giobby_rimanenza' : 'manual_rimanenza',
      genesy_notes: `Importato da RIMANENZE 31 12.ods (${gDocs.length} doc Giobby collegati)`,
      docs: gDocs.slice(0, 15).map(d => ({
        id: d.id,
        doc_id: d.id,
        giobby_id: d.giobby_id,
        doc_type: d.doc_type,
        doc_number: d.doc_number,
        doc_date: String(d.doc_date || '').slice(0, 10),
        reference: d.reference,
        contact_name: d.contact_name,
        total_amount: d.total_amount || 0,
        doc_status: d.doc_status || '',
        link_source: 'rimanenze_31_12_import',
        link_status: 'active'
      })),
      materials: [],
      workings: [],
      reminders: []
    });
    commessaKey = quoteCode.toLowerCase().trim();
    createdNewAi++;
  }

  // Salva override iniziale in bilancio_overrides
  const totVal = Math.round((agg.valRimanenze + agg.valLavoriInCorso) * 100) / 100;
  const noteText = `[Rimanenze 31/12] ${agg.notes.slice(0, 3).join(' ; ')}`;

  if (bestHit?.has_saldo) {
    markedSaldateNote++;
    pillar.bilancio_overrides[commessaKey] = {
      forza_voce: '',
      valore_rettificato: null,
      costo_posa_atteso: agg.valFattDaRicevere > 0 ? agg.valFattDaRicevere : null,
      nota: `⚠️ Presente in Rimanenze 31/12 (€ ${totVal.toFixed(2)}) ma SALDO già emesso su Giobby — verificare. ${noteText}`,
      updated_by: 'IMPORT_ODS',
      updated_at: new Date().toISOString()
    };
  } else {
    let forzaVoce = 'LAVORI_IN_CORSO';
    if (agg.isDaRendere) forzaVoce = 'DA_RENDERE';
    else if (agg.isDaRivendere) forzaVoce = 'DA_RIVENDERE';
    else if (totVal === 0 && agg.valFattDaRicevere > 0) forzaVoce = 'FATTURE_DA_RICEVERE';

    pillar.bilancio_overrides[commessaKey] = {
      forza_voce: forzaVoce,
      valore_rettificato: totVal > 0 ? totVal : (agg.valFattDaRicevere > 0 ? agg.valFattDaRicevere : null),
      costo_posa_atteso: agg.valFattDaRicevere > 0 ? agg.valFattDaRicevere : null,
      nota: noteText,
      updated_by: 'IMPORT_ODS',
      updated_at: new Date().toISOString()
    };
  }
}

pillar.rimanenze_commesse_ai = [...existingRim.values()];

// 3. Importa D'ANDREA ACCONTI in bilancio_anticipi_fornitori senza duplicare
const existingAntDocs = new Set(pillar.bilancio_anticipi_fornitori.map(a => `${a.fornitore}|${a.documento}`.toUpperCase()));
let addedAcconti = 0;
for (const ant of accontiDandrea) {
  const k = `${ant.fornitore}|${ant.documento}`.toUpperCase();
  if (existingAntDocs.has(k)) continue;
  existingAntDocs.add(k);
  pillar.bilancio_anticipi_fornitori.push({
    id: `ant-${crypto.randomUUID().slice(0, 8)}`,
    ...ant,
    created_by: 'IMPORT_ODS',
    created_at: new Date().toISOString()
  });
  addedAcconti++;
}

writePillarStore(pillar, config);
console.log('IMPORT COMPLETATO:', {
  linkedExisting,
  createdNewAi,
  markedSaldateNote,
  addedAcconti,
  totRimanenzeCommesseAi: pillar.rimanenze_commesse_ai.length,
  totOverrides: Object.keys(pillar.bilancio_overrides).length
});
