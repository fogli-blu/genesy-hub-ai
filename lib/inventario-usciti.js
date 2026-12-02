import { searchCommesse, searchGiobbyDocsLocal } from './connectors/cruscotto.js';
import { getStoricoAiList } from './storico-ai.js';

const GENERIC_CLIENT_WORDS = new Set([
  'srl', 'srls', 'spa', 'sas', 'snc', 'ss', 'soc', 'cooperativa', 'coop',
  'impresa', 'edile', 'edilizia', 'costruzioni', 'studio', 'architettura',
  'arch', 'geom', 'ing', 'dott', 'sig', 'sigra', 'italia', 'romagna',
  'parquet', 'legno', 'wood', 'casa', 'home', 'group', 'gruppo', 'nord',
  'centro', 'sud', 'nuova', 'nuovo', 'service', 'servizi', 'comm', 'commerciale',
  'cliente', 'clienti', 'privato', 'prova', 'test', 'fogli', 'blu',
  'pavimenti', 'pavimento', 'rivestimenti', 'arredo', 'design', 'infissi',
  'falegnameria', 'immobiliare', 'hotel', 'ristorante', 'tecnica', 'impianti'
]);

function normWords(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function extractClientMatchTokens(clientName) {
  return normWords(clientName).filter(w => w.length >= 4 && !GENERIC_CLIENT_WORDS.has(w) && !/^\d+$/.test(w));
}

export function annotatePossibleOutItems(items = [], config = {}) {
  if (!Array.isArray(items) || items.length === 0) return { items, count: 0 };

  const commesse = searchCommesse({ limit: 2000, includeStoricoAi: true }, { role: 'ADMIN' }, config).commesse || [];
  const giobbyDocs = searchGiobbyDocsLocal({ limit: 2000 }, { role: 'ADMIN' }, config).documents || [];
  const storicoList = getStoricoAiList(config);

  const storicoByClient = new Map();
  for (const s of storicoList) {
    const k = String(s.cliente || '').toLowerCase().trim();
    if (k) storicoByClient.set(k, s);
  }

  // Indice FTV / DDT per cliente da giobbyDocs
  const docsByClient = new Map();
  for (const d of giobbyDocs) {
    const dt = String(d.doc_type || '').toUpperCase();
    if (dt !== 'FTV' && dt !== 'DDT') continue;
    const cname = String(d.contact_name || d.cliente || '').toLowerCase().trim();
    if (!cname) continue;
    if (!docsByClient.has(cname)) docsByClient.set(cname, { ftv: 0, ddt: 0, paidFtv: 0 });
    const entry = docsByClient.get(cname);
    if (dt === 'FTV') {
      entry.ftv += 1;
      if (String(d.doc_status || '').toUpperCase() === 'PAID_STATUS') entry.paidFtv += 1;
    } else {
      entry.ddt += 1;
    }
  }

  // Costruisce candidati cliente (dalle commesse + storico AI)
  const clientCandidates = [];
  const seenClients = new Set();

  for (const c of commesse) {
    const cliente = String(c.cliente || '').trim();
    if (!cliente) continue;
    const key = cliente.toLowerCase();
    if (seenClients.has(key)) continue;
    seenClients.add(key);

    const tokens = extractClientMatchTokens(cliente);
    if (tokens.length === 0) continue;

    const stor = storicoByClient.get(key);
    const docStats = docsByClient.get(key) || { ftv: 0, ddt: 0, paidFtv: 0 };
    const statoComm = String(c.stato || '').toUpperCase();
    const isClosed = Boolean(stor) || docStats.paidFtv > 0 || docStats.ftv > 0 || /chius|sald|complet|fattur|storic/i.test(statoComm);

    clientCandidates.push({
      cliente,
      commessa: c.code || c.id || stor?.commessa || '',
      tokens,
      inStorico: Boolean(stor),
      ftvCount: docStats.ftv,
      paidFtv: docStats.paidFtv,
      ddtCount: docStats.ddt,
      stato: stor ? 'In Storico AI' : (docStats.paidFtv > 0 ? 'FTV Saldata' : (docStats.ftv > 0 ? 'FTV Emessa' : (c.stato || 'In corso'))),
      priority: stor ? 3 : (docStats.paidFtv > 0 ? 2 : (isClosed ? 1 : 0))
    });
  }

  for (const s of storicoList) {
    const cliente = String(s.cliente || '').trim();
    if (!cliente) continue;
    const key = cliente.toLowerCase();
    if (seenClients.has(key)) continue;
    seenClients.add(key);
    const tokens = extractClientMatchTokens(cliente);
    if (tokens.length === 0) continue;
    clientCandidates.push({
      cliente,
      commessa: s.commessa || s.quote_code || '',
      tokens,
      inStorico: true,
      ftvCount: 1,
      paidFtv: 1,
      ddtCount: 0,
      stato: 'In Storico AI',
      priority: 3
    });
  }

  // Ordina per priorità (Storico AI / FTV saldata prima)
  clientCandidates.sort((a, b) => b.priority - a.priority || b.tokens.length - a.tokens.length);

  let possibleOutCount = 0;
  const enriched = items.map(it => {
    const hay = `${it.codice || ''} ${it.descrizione || ''}`.toLowerCase();
    const hayWords = new Set(normWords(hay));

    let bestMatch = null;
    for (const cand of clientCandidates) {
      const matchedTokens = cand.tokens.filter(t => hayWords.has(t) || (t.length >= 5 && hay.includes(t)));
      const isStrongMatch = cand.tokens.length >= 2
        ? matchedTokens.length >= 2
        : (matchedTokens.length === 1 && matchedTokens[0].length >= 6);

      if (isStrongMatch) {
        bestMatch = {
          cliente: cand.cliente,
          commessa: cand.commessa,
          stato: cand.stato,
          priority: cand.priority,
          matched: matchedTokens.join(', ')
        };
        break;
      }
    }

    if (bestMatch) possibleOutCount += 1;
    return {
      ...it,
      possibile_uscito: bestMatch
    };
  });

  return { items: enriched, count: possibleOutCount };
}
