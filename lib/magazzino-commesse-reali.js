/**
 * Commesse FISICAMENTE in magazzino (affidabile, allineato alla verifica fisica).
 *
 * NON riguarda i magazzini articoli G26 / MB / CCIW.
 *
 * Regole corrette (17/12/2026, concordate con l'utente):
 *  1. Solo commesse con codice (Nuovo Cruscotto) e con almeno una EM negli ultimi N mesi (default 12).
 *     Le EM senza codice/vecchie finiscono in "Da verificare (storico dati)" e non nel conteggio.
 *  2. Consegna PARZIALE (DDT che non copre tutti i materiali) = la commessa resta in magazzino.
 *     Una EM arrivata DOPO l'ultimo DDT = merce nuova in magazzino.
 *  3. Si esclude solo per uscita fisica (DDT completo o spostamento manuale in Storico Magazzino),
 *     MAI per saldo pagato (Storico Amministrazione) o stato "history".
 *  4. Gli acquisti a scorta (Chimiver, Mapei, ecc.) non sono commesse.
 *  5. L'ultima VERIFICA FISICA salvata è la fonte di verità per tutta la merce entrata fino a quella data;
 *     dopo la verifica valgono le nuove EM/DDT.
 *  6. Battiscopa: OF/EM/DDT con riferimento BATT/BT/BATTISCOPA vengono elencati a parte per verifica,
 *     perché spesso hanno riferimenti diversi dalla commessa.
 */
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './env.js';
import { readJsonCached } from './safe-json.js';
import { isCommessaVisibleToUser } from './auth.js';
import { readPillarStore, writePillarStore } from './genesy-hub-store.js';
import { loadCruscottoStore } from './connectors/cruscotto.js';
import { buildGiobbyDocUrl } from './connectors/giobby-live.js';
import { isNonMaterialRow } from './connectors/purchase-prices.js';
import { buildMerceAssociations } from './merce-commesse.js';
import { getStoricoAiList } from './storico-ai.js';

const yieldLoop = () => new Promise(resolve => setImmediate(resolve));
const up = v => String(v || '').toUpperCase().trim();
const low = v => String(v || '').toLowerCase().trim();
const isoDay = v => {
  const s = String(v || '').trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const it = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (it) return `${it[3]}-${it[2]}-${it[1]}`;
  return '';
};
const addDays = (isoDate, days) => {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const maxDate = list => list.filter(Boolean).sort().slice(-1)[0] || '';

const BATT_RX = /\b(batt\w*|bt|battiscop\w*|zoccolin\w*|coprifil\w*)\b/i;
const SCORTA_RX = /\b(scorta|magazzino|stock|conto\s*vendita|chimiver|mapei|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre|gennaio|febbraio|marzo|aprile)\b/i;

function safeMtime(p) {
  try { return p && fs.existsSync(p) ? fs.statSync(p).mtimeMs : 0; } catch { return 0; }
}

let _merceCache = { key: '', map: null };
function getMerceMap(store, pillar) {
  const dataDir = path.join(APP_ROOT, 'data');
  const key = [
    (store?.commesse || []).length,
    (store?.giobbyDocs || []).length,
    store?.lastGiobbySyncAt || store?.lastSyncAt || '',
    safeMtime(path.join(dataDir, 'genesy_hub_store.json')),
    safeMtime(path.join(dataDir, 'gestione_commesse_store.json'))
  ].join('|');
  if (_merceCache.map && _merceCache.key === key) return _merceCache.map;
  const gcPath = path.join(dataDir, 'gestione_commesse_store.json');
  const gc = fs.existsSync(gcPath) ? (readJsonCached(gcPath) || {}) : {};
  const manualMerceLinks = {};
  for (const [k, item] of Object.entries(gc.items || {})) {
    if (Array.isArray(item?.manual_merce_links) && item.manual_merce_links.length > 0) {
      manualMerceLinks[k] = item.manual_merce_links;
    }
  }
  const map = buildMerceAssociations(
    store?.commesse || [],
    store?.giobbyDocs || [],
    pillar,
    desc => isNonMaterialRow(desc),
    { manualMerceLinks }
  );
  _merceCache = { key, map };
  return map;
}

export function getVerificheMagazzino(config = {}) {
  const pillar = readPillarStore(config);
  const v = pillar.verifiche_magazzino_fisico || {};
  return {
    sessions: Array.isArray(v.sessions) ? v.sessions : [],
    overrides: v.overrides && typeof v.overrides === 'object' ? v.overrides : {}
  };
}

/** Salva una nuova sessione di verifica fisica (sostituisce quella con la stessa data). */
export function saveVerificaMagazzino({ date, note = '', items = [] } = {}, user = {}, config = {}) {
  const d = isoDay(date) || new Date().toISOString().slice(0, 10);
  const cleanItems = (Array.isArray(items) ? items : []).map(it => ({
    voce: String(it.voce || '').trim(),
    tipo: ['commessa', 'materiale', 'rif_interno', 'restante'].includes(it.tipo) ? it.tipo : 'commessa',
    codici: (Array.isArray(it.codici) ? it.codici : String(it.codici || '').split(/[\/,;\s]+/))
      .map(up).filter(Boolean),
    cliente: String(it.cliente || '').trim(),
    note: String(it.note || '').trim()
  })).filter(it => it.voce);
  if (cleanItems.length === 0) return { ok: false, error: 'Nessuna voce da salvare.' };

  const pillar = readPillarStore(config);
  const v = pillar.verifiche_magazzino_fisico && typeof pillar.verifiche_magazzino_fisico === 'object'
    ? pillar.verifiche_magazzino_fisico
    : { sessions: [], overrides: {} };
  if (!Array.isArray(v.sessions)) v.sessions = [];
  v.sessions = v.sessions.filter(s => s.date !== d);
  v.sessions.push({
    id: `ver-${d}`,
    date: d,
    note: String(note || '').trim(),
    saved_by: user?.user || user?.label || 'admin',
    saved_at: new Date().toISOString(),
    items: cleanItems
  });
  v.sessions.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  pillar.verifiche_magazzino_fisico = v;
  writePillarStore(pillar, config);
  return { ok: true, date: d, items_count: cleanItems.length };
}

/** Correzione puntuale su una commessa: 'presente' (forza in elenco) o 'uscita' (forza fuori). */
export function setOverrideMagazzino(code, stato, note = '', user = {}, config = {}) {
  const c = up(code);
  if (!c) return { ok: false, error: 'Codice commessa mancante.' };
  const pillar = readPillarStore(config);
  const v = pillar.verifiche_magazzino_fisico && typeof pillar.verifiche_magazzino_fisico === 'object'
    ? pillar.verifiche_magazzino_fisico
    : { sessions: [], overrides: {} };
  if (!v.overrides || typeof v.overrides !== 'object') v.overrides = {};
  if (stato === 'reset') delete v.overrides[c];
  else v.overrides[c] = {
    stato: stato === 'uscita' ? 'uscita' : 'presente',
    note: String(note || '').trim(),
    date: new Date().toISOString().slice(0, 10),
    by: user?.user || 'admin'
  };
  pillar.verifiche_magazzino_fisico = v;
  writePillarStore(pillar, config);
  return { ok: true, code: c, stato };
}

export async function getCommesseInMagazzinoReali(
  { sede = '', months = 12, query = '', includeBattiscopa = true } = {},
  user = {},
  config = {}
) {
  const today = new Date().toISOString().slice(0, 10);
  const windowStart = addDays(today, -Math.round(Math.max(1, Number(months) || 12) * 30.5));
  const recentHistWindow = addDays(today, -45);
  const store = loadCruscottoStore(config) || { commesse: [], giobbyDocs: [] };
  const pillar = readPillarStore(config);
  const verifiche = getVerificheMagazzino(config);
  const session = verifiche.sessions.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)))[0] || null;
  const sessionDate = session?.date || '';
  const overrides = verifiche.overrides || {};
  const sedeLow = low(sede);

  // Spostamenti manuali in Storico Magazzino (uscita fisica dichiarata)
  const storMagManual = new Map();
  for (const st of getStoricoAiList(config)) {
    if (low(st?.storico_scope) !== 'magazzino') continue;
    const k = up(st.quote_code || st.commessa_key);
    if (k) storMagManual.set(k, isoDay(st.archived_at) || today);
  }

  // Voci della verifica fisica indicizzate per codice
  const verifiedByCode = new Map();
  const materialByCode = new Map();
  const verifiedItems = session?.items || [];
  for (const it of verifiedItems) {
    if (it.tipo === 'materiale' || it.tipo === 'rif_interno') {
      for (const c of (it.codici || [])) materialByCode.set(up(c), it);
      continue;
    }
    for (const c of (it.codici || [])) verifiedByCode.set(up(c), it);
  }

  await yieldLoop();
  const merceMap = getMerceMap(store, pillar);
  await yieldLoop();

  const docToCommessa = new Map();
  const perVoce = new Map();
  const autoRows = [];
  const nonTrovate = [];
  const uscitaDopoVerifica = [];
  let idx = 0;

  for (const [cm, info] of merceMap.entries()) {
    if (++idx % 80 === 0) await yieldLoop();
    if (!cm || !isCommessaVisibleToUser(cm, user)) continue;
    const code = up(cm.quote_code);
    for (const d of info.documents || []) {
      if (d.id) docToCommessa.set(`${d.type}:${d.id}`, cm);
      if (d.number) docToCommessa.set(`${d.type}:N:${d.number}`, cm);
    }
    if (!code) continue;
    if (sedeLow && low(cm.sede_code || 'romagna') !== sedeLow) continue;

    const ofs = info.documents.filter(d => d.type === 'OF');
    const ems = info.documents.filter(d => d.type === 'EM');
    const ddts = info.documents.filter(d => d.type === 'DDT');
    const lastEm = maxDate(ems.map(d => isoDay(d.date)));
    const lastDdt = maxDate(ddts.map(d => isoDay(d.date)));
    const isHist = ['history', 'archived'].includes(low(cm.operational_status));
    const partial = ddts.length > 0 && info.delivery !== 'complete';
    const emAfterDdt = Boolean(lastEm) && (!lastDdt || lastEm > lastDdt);
    const storMagDate = storMagManual.get(code);

    const mapDoc = d => ({
      number: String(d.number || '-'),
      date: isoDay(d.date),
      supplier: d.supplier || '',
      giobby_url: d.id ? buildGiobbyDocUrl(d.type, d.id) : ''
    });
    const base = {
      commessa: code,
      cliente: String(cm.client_name || '-').trim().toUpperCase(),
      agente: String(cm.agent_name || '-').trim(),
      sede: up(cm.sede_code || 'romagna'),
      stato_operativo: cm.operational_status || '',
      of_docs: ofs.map(mapDoc),
      em_docs: ems.map(mapDoc),
      ddt_docs: ddts.map(mapDoc),
      ultima_em: lastEm,
      ultimo_ddt: lastDdt,
      consegna: ddts.length === 0 ? 'Nessun DDT' : (info.delivery === 'complete' ? 'DDT completo' : 'DDT parziale')
    };

    // ---- Regole automatiche (corrette) ----
    let autoIn = false;
    let autoMotivo = '';
    if (ems.length > 0 && lastEm >= windowStart) {
      if (storMagDate && storMagDate >= lastEm) {
        autoMotivo = 'Spostata in Storico Magazzino';
      } else if (ddts.length === 0) {
        if (!isHist || lastEm >= recentHistWindow) { autoIn = true; autoMotivo = 'EM senza DDT di uscita'; }
        else autoMotivo = 'Chiusa in Nuovo Cruscotto senza DDT (probabile uscita non registrata)';
      } else if (emAfterDdt) {
        autoIn = true; autoMotivo = 'Nuova EM dopo l\'ultimo DDT';
      } else if (partial && !isHist) {
        autoIn = true; autoMotivo = 'Consegna parziale (DDT non copre tutto)';
      } else {
        autoMotivo = partial ? 'DDT parziale su commessa chiusa' : 'Uscita con DDT completo';
      }
    }

    // ---- Correzioni manuali e verifica fisica ----
    const ov = overrides[code];
    const verified = verifiedByCode.get(code);
    let inMag = autoIn;
    let verifica = '';
    let motivo = autoMotivo;

    if (ov) {
      inMag = ov.stato === 'presente';
      verifica = inMag ? '✏️ Correzione manuale: presente' : '✏️ Correzione manuale: uscita';
      motivo = ov.note || motivo;
    } else if (session && (!lastEm || lastEm <= sessionDate)) {
      if (verified) {
        const ddtAfterComplete = lastDdt && lastDdt > sessionDate && info.delivery === 'complete';
        if (ddtAfterComplete) {
          inMag = false;
          uscitaDopoVerifica.push({ ...base, voce: verified.voce, motivo: `DDT completo del ${lastDdt} dopo la verifica` });
          continue;
        }
        inMag = true;
        verifica = `✅ Confermata verifica fisica ${sessionDate}`;
        motivo = verified.note || autoMotivo || 'Presente alla verifica';
      } else if (autoIn) {
        inMag = false;
        if (materialByCode.has(code)) continue;
        nonTrovate.push({ ...base, motivo: autoMotivo, verifica: `❌ Non trovata alla verifica fisica ${sessionDate}` });
        continue;
      }
    } else if (session && lastEm > sessionDate) {
      verifica = autoIn ? `🆕 Entrata dopo la verifica del ${sessionDate}` : '';
      if (verified && !autoIn && !(lastDdt > sessionDate && info.delivery === 'complete')) {
        inMag = true;
        verifica = `✅ Confermata verifica fisica ${sessionDate}`;
      }
    }

    if (!inMag) continue;
    const row = { ...base, motivo, verifica: verifica || '⚙️ Regola automatica', voce_verifica: verified?.voce || '' };
    if (verified) {
      // Una sola riga per voce del foglio (voci con più codici)
      const prev = perVoce.get(verified.voce);
      if (!prev || String(row.ultima_em) > String(prev.ultima_em)) perVoce.set(verified.voce, row);
    } else {
      autoRows.push(row);
    }
  }

  // Voci verificate presenti ma senza documenti EM/codice nel gestionale
  const senzaDocumenti = [];
  for (const it of verifiedItems) {
    if (it.tipo === 'materiale' || it.tipo === 'rif_interno') continue;
    if (perVoce.has(it.voce)) continue;
    if (uscitaDopoVerifica.some(u => u.voce === it.voce)) continue;
    const codes = (it.codici || []).map(up);
    const cm = codes.length ? (store.commesse || []).find(c => codes.includes(up(c.quote_code))) : null;
    if (cm && sedeLow && low(cm.sede_code || 'romagna') !== sedeLow) continue;
    senzaDocumenti.push({
      commessa: codes.join(' / ') || '-',
      cliente: String(cm?.client_name || it.cliente || it.voce).toUpperCase(),
      agente: String(cm?.agent_name || '-'),
      sede: up(cm?.sede_code || 'romagna'),
      of_docs: [], em_docs: [], ddt_docs: [],
      ultima_em: '', ultimo_ddt: '', consegna: '-',
      motivo: codes.length ? 'EM non registrata su Giobby / documenti non collegati' : 'Non presente nel gestionale (codice mancante)',
      verifica: `✅ Confermata verifica fisica ${sessionDate}`,
      voce_verifica: it.voce
    });
  }

  let commesse = [...perVoce.values(), ...senzaDocumenti, ...autoRows];
  const materiali = verifiedItems
    .filter(it => it.tipo === 'materiale' || it.tipo === 'rif_interno')
    .map(it => ({ voce: it.voce, tipo: it.tipo, codici: (it.codici || []).join(' / '), cliente: it.cliente, note: it.note }));

  // ---- Battiscopa: OF / EM / DDT da verificare ----
  const battiscopa = [];
  if (includeBattiscopa) {
    let bIdx = 0;
    for (const d of store.giobbyDocs || []) {
      if (++bIdx % 400 === 0) await yieldLoop();
      const dt = up(d.doc_type);
      if (!['OF', 'EM', 'DDT'].includes(dt)) continue;
      const dDate = isoDay(d.doc_date);
      if (!dDate || dDate < windowStart) continue;
      if (sedeLow && low(d.sede_code || 'romagna') !== sedeLow) continue;
      const rowsTxt = (d.rows || []).map(r => r.description || '').join(' ');
      const refBatt = BATT_RX.test(d.reference || '');
      const allRowsBatt = (d.rows || []).length > 0 && (d.rows || [])
        .filter(r => !isNonMaterialRow(r.description || ''))
        .every(r => BATT_RX.test(r.description || ''));
      if (!refBatt && !(allRowsBatt && BATT_RX.test(rowsTxt))) continue;
      const gid = d.giobby_id || d.id;
      const cm = docToCommessa.get(`${dt}:${gid}`) || docToCommessa.get(`${dt}:N:${d.doc_number}`) || null;
      let stato;
      if (!cm) stato = SCORTA_RX.test(d.reference || '') ? 'Scorta / acquisto magazzino' : '⚠️ Non collegato a nessuna commessa';
      else {
        const info = merceMap.get(cm);
        const hasEm = info?.documents?.some(x => x.type === 'EM');
        const hasDdt = info?.documents?.some(x => x.type === 'DDT');
        if (dt === 'OF') stato = hasEm ? 'OF con EM' : 'OF senza EM (non ancora arrivato)';
        else if (dt === 'EM') stato = hasDdt ? 'EM con DDT commessa' : 'EM senza DDT (in magazzino)';
        else stato = 'DDT uscita';
      }
      if (stato === 'OF con EM' || stato === 'EM con DDT commessa' || stato === 'DDT uscita' || stato === 'Scorta / acquisto magazzino') continue;
      battiscopa.push({
        tipo: dt,
        numero: String(d.doc_number || '-'),
        data: dDate,
        fornitore_cliente: String(d.contact_name || '-'),
        riferimento: String(d.reference || '-'),
        commessa: cm ? up(cm.quote_code) : '-',
        cliente_commessa: cm ? String(cm.client_name || '').toUpperCase() : '-',
        stato,
        giobby_url: buildGiobbyDocUrl(dt, gid)
      });
    }
    battiscopa.sort((a, b) => String(b.data).localeCompare(String(a.data)));
  }

  const q = low(query);
  if (q) {
    const terms = q.split(/\s+/).filter(Boolean);
    const m = r => terms.every(t => `${r.commessa} ${r.cliente} ${r.agente} ${r.motivo} ${r.voce_verifica || ''}`.toLowerCase().includes(t));
    commesse = commesse.filter(m);
  }
  commesse.sort((a, b) => String(b.ultima_em || '').localeCompare(String(a.ultima_em || '')));

  return {
    ok: true,
    verifica_data: sessionDate || null,
    regole: [
      `Solo commesse con codice ed EM degli ultimi ${months} mesi`,
      'Consegna parziale o EM dopo l\'ultimo DDT = ancora in magazzino',
      'Esclusione solo per uscita fisica (DDT completo / Storico Magazzino), mai per saldo pagato',
      'Scorte e acquisti a magazzino esclusi dalle commesse',
      sessionDate ? `Verifica fisica del ${sessionDate} = fonte di verità per la merce entrata fino a quella data` : 'Nessuna verifica fisica salvata'
    ],
    counts: {
      commesse_in_magazzino: commesse.length,
      confermate_verifica: commesse.filter(r => String(r.verifica).startsWith('✅')).length,
      nuove_dopo_verifica: commesse.filter(r => String(r.verifica).startsWith('🆕')).length,
      automatiche: commesse.filter(r => String(r.verifica).startsWith('⚙️')).length,
      non_trovate_verifica: nonTrovate.length,
      uscite_dopo_verifica: uscitaDopoVerifica.length,
      materiali_verifica: materiali.length,
      battiscopa_docs: battiscopa.length
    },
    commesse,
    materiali,
    non_trovate: nonTrovate,
    uscite_dopo_verifica: uscitaDopoVerifica,
    battiscopa
  };
}
