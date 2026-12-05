import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { APP_ROOT } from './env.js';
import { writeJsonAtomic, readJsonRecover } from './safe-json.js';
import { listAvailableAdmins, listAvailableAgents } from './auth.js';
import { isSupabaseTableReady, sbDelete, sbInsert, sbSelect, sbUpdate } from './supabase-genesy-hub.js';

const DATA_DIR = path.join(APP_ROOT, 'data');
const TICKETS_PATH = path.join(DATA_DIR, 'tickets_store.json');

export const MACRO_REPARTI = ['Magazzino', 'Amministrazione', 'Commerciale'];
export const PRIORITA_VALIDE = ['Bassa', 'Normale', 'Alta', 'Urgente'];
export const STATI_VALIDI = ['Aperto', 'In Lavorazione', 'In Attesa', 'Risolto', 'Chiuso'];

function parseNameList(raw, fallback) {
  const items = String(raw || '')
    .split(/[,;]+/)
    .map(s => s.trim())
    .filter(Boolean);
  return items.length ? items : fallback;
}

export function getTicketRepartiConfig(config = {}) {
  const magazzinoNames = parseNameList(config.TICKET_MAGAZZINO_USERS, ['Pietro', 'Bogdan', 'Fulvio']);
  const amministrazioneNames = parseNameList(config.TICKET_AMMINISTRAZIONE_USERS, ['Cinzia', 'Vale']);

  const nonCommercialNames = new Set([
    'magazzino bo',
    'cami',
    ...magazzinoNames.map(n => n.toLowerCase()),
    ...amministrazioneNames.map(n => n.toLowerCase())
  ]);

  const rawUsers = [...listAvailableAdmins(config), ...listAvailableAgents(config)]
    .filter(a => !nonCommercialNames.has(a.trim().toLowerCase()));
  const firstNames = new Set(
    rawUsers
      .map(a => {
        const parts = a.trim().split(/\s+/);
        return parts.length > 1 ? parts[parts.length - 1] : parts[0];
      })
      .filter(n => !nonCommercialNames.has(n.toLowerCase()))
  );
  firstNames.add('Giacomo');
  firstNames.add('Marco');
  const commercialNames = [...firstNames].sort((a, b) => a.localeCompare(b, 'it'));

  const magazzino = magazzinoNames.map(n => ({
    value: `Magazzino - ${n}`,
    label: n,
    short: n,
    macro: 'Magazzino'
  }));
  const amministrazione = amministrazioneNames.map(n => ({
    value: `Amministrazione - ${n}`,
    label: n,
    short: n,
    macro: 'Amministrazione'
  }));
  const commerciali = commercialNames.map(n => ({
    value: `Commerciale - ${n}`,
    label: n,
    short: n,
    macro: 'Commerciale'
  }));

  return {
    gruppi: [
      { macro: 'Magazzino', icon: '📦', membri: magazzino },
      { macro: 'Amministrazione', icon: '💶', membri: amministrazione },
      { macro: 'Commerciale', icon: '💼', membri: commerciali }
    ],
    allValues: [...magazzino, ...amministrazione, ...commerciali].map(m => m.value)
  };
}

let sbTicketsCheckedAt = 0;
let sbTicketsReady = false;

async function checkSupabaseTickets(config) {
  if (Date.now() - sbTicketsCheckedAt < 60 * 1000) {
    return sbTicketsReady;
  }
  sbTicketsReady = await isSupabaseTableReady('gh_tickets', config);
  sbTicketsCheckedAt = Date.now();
  return sbTicketsReady;
}

// ---- Coda di sincronizzazione verso Supabase -------------------------------
// Se Supabase non e' raggiungibile le operazioni restano in `pending` (file locale)
// e vengono reinviate in ordine appena il database torna disponibile.
let flushing = false;
let lastWarnAt = 0;

function warnLocalFallback(reason, pendingCount) {
  if (Date.now() - lastWarnAt < 60 * 1000) return;
  lastWarnAt = Date.now();
  console.warn(`[TICKETS] ATTENZIONE: Supabase non disponibile (${reason}). Ticket salvati SOLO in locale (${pendingCount} operazioni in attesa di sincronizzazione). Su Render il file locale va perso al riavvio: verifica variabili GENESY_SUPABASE_* e stato del progetto.`);
}

async function execOp(op, config) {
  try {
    if (op.op === 'insert') return await sbInsert(op.table, op.row, config, { ignoreDuplicates: true });
    if (op.op === 'update') return await sbUpdate(op.table, op.id, op.patch, config);
    if (op.op === 'delete') return await sbDelete(op.table, op.id, config);
  } catch {
    return false;
  }
  return true;
}

async function flushPending(config) {
  if (flushing) return;
  const store = readLocalTickets();
  if (!store.pending.length) return;
  flushing = true;
  try {
    let done = 0;
    for (const op of store.pending) {
      if (!(await execOp(op, config))) break;
      done++;
    }
    if (done > 0) {
      const fresh = readLocalTickets();
      fresh.pending = fresh.pending.slice(done);
      writeLocalTickets(fresh);
      console.log(`[TICKETS] Sincronizzate su Supabase ${done} operazioni in attesa.`);
    }
  } finally {
    flushing = false;
  }
}

async function pushRemote(op, config) {
  if (await checkSupabaseTickets(config)) {
    await flushPending(config);
    if (readLocalTickets().pending.length === 0 && (await execOp(op, config))) return true;
  }
  const store = readLocalTickets();
  store.pending.push(op);
  writeLocalTickets(store);
  warnLocalFallback('scrittura non riuscita', store.pending.length);
  return false;
}

export async function getTicketsStorageStatus(config = {}) {
  const ready = await checkSupabaseTickets(config);
  if (ready) await flushPending(config);
  const pending = readLocalTickets().pending.length;
  if (!ready) warnLocalFallback('non raggiungibile', pending);
  return { mode: ready ? 'supabase' : 'locale', pending, durable: ready && pending === 0 };
}

function readLocalTickets() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(TICKETS_PATH)) {
    const initial = { tickets: [], messaggi: [], pending: [] };
    writeJsonAtomic(TICKETS_PATH, initial);
    return initial;
  }
  try {
    const parsed = readJsonRecover(TICKETS_PATH);
    return {
      tickets: Array.isArray(parsed?.tickets) ? parsed.tickets : [],
      messaggi: Array.isArray(parsed?.messaggi) ? parsed.messaggi : [],
      pending: Array.isArray(parsed?.pending) ? parsed.pending : []
    };
  } catch {
    return { tickets: [], messaggi: [], pending: [] };
  }
}

function writeLocalTickets(store) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  writeJsonAtomic(TICKETS_PATH, store);
}

function normalizeChoice(value, allowed, fallback) {
  const clean = String(value || '').trim().toLowerCase();
  const match = allowed.find(item => item.toLowerCase() === clean);
  return match || fallback;
}

function normalizeReparto(value, config, fallback = 'Magazzino - Pietro') {
  const repCfg = getTicketRepartiConfig(config);
  const all = repCfg.gruppi.flatMap(g => g.membri);
  const clean = String(value || '').trim().toLowerCase();
  if (!clean) return fallback;

  const exact = all.find(m => m.value.toLowerCase() === clean);
  if (exact) return exact.value;

  const byShort = all.find(m => m.short.toLowerCase() === clean || m.value.toLowerCase().includes(clean));
  if (byShort) return byShort.value;

  const byMacro = repCfg.gruppi.find(g => g.macro.toLowerCase() === clean);
  if (byMacro && byMacro.membri.length) return byMacro.membri[0].value;

  return fallback;
}

function matchesRepartoFilter(ticketReparto, filterValue) {
  const rep = String(ticketReparto || '').toLowerCase();
  const flt = String(filterValue || '').toLowerCase();
  if (!flt || flt === 'tutti') return true;
  if (MACRO_REPARTI.some(m => m.toLowerCase() === flt)) {
    return rep.startsWith(flt);
  }
  return rep === flt;
}

function attachMessages(tickets, messaggi) {
  const byTicket = new Map();
  for (const msg of messaggi) {
    const list = byTicket.get(msg.ticket_id) || [];
    list.push(msg);
    byTicket.set(msg.ticket_id, list);
  }
  return tickets
    .map(t => {
      const msgs = (byTicket.get(t.id) || []).slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      return {
        ...t,
        messaggi: msgs,
        messaggi_count: msgs.length,
        ultimo_messaggio: msgs.length ? msgs[msgs.length - 1] : null
      };
    })
    .sort((a, b) => String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at)));
}

async function loadAllRaw(config) {
  if (await checkSupabaseTickets(config)) {
    await flushPending(config);
    const [tickets, messaggi] = await Promise.all([
      sbSelect('gh_tickets', 'updated_at', config),
      sbSelect('gh_ticket_messaggi', 'created_at', config)
    ]);
    if (Array.isArray(tickets) && Array.isArray(messaggi)) {
      return { tickets, messaggi };
    }
  }
  return readLocalTickets();
}

export async function listTickets(filters = {}, config = {}) {
  const { tickets, messaggi } = await loadAllRaw(config);
  let enriched = attachMessages(tickets, messaggi);

  const stato = String(filters.stato || '').trim();
  if (stato === 'ATTIVI') {
    enriched = enriched.filter(t => !['Risolto', 'Chiuso'].includes(t.stato));
  } else if (stato && stato !== 'TUTTI') {
    enriched = enriched.filter(t => t.stato.toLowerCase() === stato.toLowerCase());
  }

  const reparto = String(filters.reparto || '').trim();
  if (reparto && reparto !== 'TUTTI') {
    enriched = enriched.filter(
      t => matchesRepartoFilter(t.reparto_destinatario, reparto) || matchesRepartoFilter(t.reparto_mittente, reparto)
    );
  }

  const q = String(filters.q || '').trim().toLowerCase();
  if (q) {
    enriched = enriched.filter(t => {
      const haystack = [
        t.id,
        t.oggetto,
        t.commessa_codice,
        t.cantiere_nome,
        t.reparto_mittente,
        t.reparto_destinatario,
        t.created_by,
        t.assigned_to,
        ...(t.messaggi || []).map(m => m.testo)
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }

  return enriched;
}

export async function getTicketStats(config = {}) {
  const { tickets } = await loadAllRaw(config);
  const attivi = tickets.filter(t => !['Risolto', 'Chiuso'].includes(t.stato));
  const byReparto = {};
  for (const rep of MACRO_REPARTI) {
    byReparto[rep] = attivi.filter(t => matchesRepartoFilter(t.reparto_destinatario, rep)).length;
  }
  return {
    totale: tickets.length,
    attivi: attivi.length,
    urgenti: attivi.filter(t => t.priorita === 'Urgente' || t.priorita === 'Alta').length,
    risolti: tickets.filter(t => ['Risolto', 'Chiuso'].includes(t.stato)).length,
    by_reparto: byReparto
  };
}

export async function createTicket(payload = {}, user = {}, config = {}) {
  const testo = String(payload.messaggio || payload.testo || '').trim();
  const rawOggetto = String(payload.oggetto || '').trim();
  if (!rawOggetto && !testo) {
    throw new Error('Scrivi un messaggio o un oggetto per il ticket.');
  }
  const oggetto = rawOggetto || (testo.length > 65 ? `${testo.slice(0, 62)}...` : testo);

  const now = new Date().toISOString();
  const year = now.slice(0, 4);
  const id = `TCK-${year}-${crypto.randomUUID().slice(0, 5).toUpperCase()}`;
  const autore = String(user?.user || 'ADMIN');
  const defaultMittente = normalizeReparto(user?.user, config, 'Amministrazione - Cinzia');

  const ticket = {
    id,
    oggetto,
    reparto_mittente: normalizeReparto(payload.reparto_mittente, config, defaultMittente),
    reparto_destinatario: normalizeReparto(payload.reparto_destinatario, config, 'Magazzino - Pietro'),
    commessa_codice: String(payload.commessa_codice || '').trim(),
    cantiere_nome: String(payload.cantiere_nome || '').trim(),
    priorita: normalizeChoice(payload.priorita, PRIORITA_VALIDE, 'Normale'),
    stato: 'Aperto',
    created_by: autore,
    assigned_to: String(payload.assigned_to || '').trim(),
    esito: '',
    created_at: now,
    updated_at: now,
    resolved_at: null
  };

  const firstMessage = {
    id: `MSG-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    ticket_id: id,
    autore,
    reparto: ticket.reparto_mittente,
    tipo: 'messaggio',
    testo: testo || oggetto,
    created_at: now
  };

  const store = readLocalTickets();
  store.tickets.unshift(ticket);
  store.messaggi.push(firstMessage);
  writeLocalTickets(store);

  await pushRemote({ op: 'insert', table: 'gh_tickets', row: ticket }, config);
  await pushRemote({ op: 'insert', table: 'gh_ticket_messaggi', row: firstMessage }, config);

  return {
    ...ticket,
    messaggi: [firstMessage],
    messaggi_count: 1,
    ultimo_messaggio: firstMessage
  };
}

export async function addTicketMessage(ticketId, payload = {}, user = {}, config = {}) {
  const testo = String(payload.testo || payload.messaggio || '').trim();
  if (!testo) {
    throw new Error('Il messaggio non può essere vuoto.');
  }

  const { tickets } = await loadAllRaw(config);
  const existing = tickets.find(t => t.id === ticketId);
  if (!existing) {
    return null;
  }

  const now = new Date().toISOString();
  const autore = String(user?.user || 'ADMIN');
  const reparto = normalizeReparto(
    payload.reparto,
    config,
    normalizeReparto(user?.user, config, 'Amministrazione - Cinzia')
  );

  const msg = {
    id: `MSG-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    ticket_id: ticketId,
    autore,
    reparto,
    tipo: payload.tipo === 'sistema' ? 'sistema' : 'messaggio',
    testo,
    created_at: now
  };

  const store = readLocalTickets();
  const idx = store.tickets.findIndex(t => t.id === ticketId);
  if (idx >= 0) {
    store.tickets[idx].updated_at = now;
  }
  store.messaggi.push(msg);
  writeLocalTickets(store);

  await pushRemote({ op: 'insert', table: 'gh_ticket_messaggi', row: msg }, config);
  await pushRemote({ op: 'update', table: 'gh_tickets', id: ticketId, patch: { updated_at: now } }, config);

  return msg;
}

export async function updateTicket(ticketId, patch = {}, user = {}, config = {}) {
  const { tickets } = await loadAllRaw(config);
  const current = tickets.find(t => t.id === ticketId);
  if (!current) return null;

  const now = new Date().toISOString();
  const autore = String(user?.user || 'ADMIN');
  const updates = { updated_at: now };
  const notes = [];

  if (patch.stato !== undefined) {
    const nextStato = normalizeChoice(patch.stato, STATI_VALIDI, current.stato);
    if (nextStato !== current.stato) {
      updates.stato = nextStato;
      notes.push(`Stato aggiornato a "${nextStato}"`);
      if (nextStato === 'Risolto' || nextStato === 'Chiuso') {
        updates.resolved_at = now;
      } else {
        updates.resolved_at = null;
      }
    }
  }

  if (patch.assigned_to !== undefined) {
    const nextAss = String(patch.assigned_to || '').trim();
    if (nextAss !== current.assigned_to) {
      updates.assigned_to = nextAss;
      notes.push(nextAss ? `Preso in carico da ${nextAss}` : 'Assegnazione rimossa');
    }
  }

  if (patch.reparto_destinatario !== undefined) {
    const nextRep = normalizeReparto(patch.reparto_destinatario, config, current.reparto_destinatario);
    if (nextRep !== current.reparto_destinatario) {
      updates.reparto_destinatario = nextRep;
      notes.push(`Riassegnato a ${nextRep}`);
    }
  }

  if (patch.priorita !== undefined) {
    const nextPrio = normalizeChoice(patch.priorita, PRIORITA_VALIDE, current.priorita);
    if (nextPrio !== current.priorita) {
      updates.priorita = nextPrio;
      notes.push(`Priorità impostata a ${nextPrio}`);
    }
  }

  if (patch.esito !== undefined) {
    const nextEsito = String(patch.esito || '').trim();
    if (nextEsito && nextEsito !== current.esito) {
      updates.esito = nextEsito;
      notes.push(`Esito: ${nextEsito}`);
    }
  }

  const store = readLocalTickets();
  const idx = store.tickets.findIndex(t => t.id === ticketId);
  if (idx >= 0) {
    store.tickets[idx] = { ...store.tickets[idx], ...updates };
  }

  let sysMsg = null;
  if (notes.length > 0) {
    sysMsg = {
      id: `MSG-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
      ticket_id: ticketId,
      autore,
      reparto: '',
      tipo: 'sistema',
      testo: notes.join(' · '),
      created_at: now
    };
    store.messaggi.push(sysMsg);
  }
  writeLocalTickets(store);

  await pushRemote({ op: 'update', table: 'gh_tickets', id: ticketId, patch: updates }, config);
  if (sysMsg) {
    await pushRemote({ op: 'insert', table: 'gh_ticket_messaggi', row: sysMsg }, config);
  }

  const all = await listTickets({ stato: 'TUTTI' }, config);
  return all.find(t => t.id === ticketId) || { ...current, ...updates };
}

export async function deleteTicket(ticketId, config = {}) {
  const store = readLocalTickets();
  const before = store.tickets.length;
  store.tickets = store.tickets.filter(t => t.id !== ticketId);
  store.messaggi = store.messaggi.filter(m => m.ticket_id !== ticketId);
  writeLocalTickets(store);

  const okSb = await pushRemote({ op: 'delete', table: 'gh_tickets', id: ticketId }, config);
  return store.tickets.length < before || okSb;
}

