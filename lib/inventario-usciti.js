import fs from 'node:fs';
import { readJsonCached, readGiobbyLiveSliceCached } from './safe-json.js';
import path from 'node:path';
import { searchGiobbyDocsLocal } from './connectors/cruscotto.js';
import { computeMarginalitaAndCashflow } from './genesy-hub-engine.js';
import { analyzePagamentiIntEstFromMarginalita } from './storico-ai.js';
import { readPillarStore, writePillarStore } from './genesy-hub-store.js';

const GENERIC_CLIENT_WORDS = new Set([
  'srl', 'srls', 'spa', 'sas', 'snc', 'ss', 'soc', 'cooperativa', 'coop',
  'impresa', 'edile', 'edilizia', 'costruzioni', 'studio', 'architettura',
  'arch', 'geom', 'ing', 'dott', 'sig', 'sigra', 'italia', 'romagna',
  'parquet', 'legno', 'wood', 'casa', 'home', 'group', 'gruppo', 'nord',
  'centro', 'sud', 'nuova', 'nuovo', 'service', 'servizi', 'comm', 'commerciale',
  'cliente', 'clienti', 'privato', 'prova', 'test', 'fogli', 'blu',
  'pavimenti', 'pavimento', 'rivestimenti', 'arredo', 'design', 'infissi',
  'falegnameria', 'immobiliare', 'hotel', 'ristorante', 'tecnica', 'impianti',
  'batt', 'battiscopa', 'parq', 'rovere', 'teak', 'garapa', 'colla', 'vernice',
  'olio', 'base', 'spada', 'lacc', 'laccato', 'imp', 'impiallacciato', 'bancale',
  'rivestimento', 'scale', 'scala', 'special', 'basamento', 'regolare', 'nat',
  'naturale', 'naturalizzato', 'bianco', 'nero', 'grigio', 'listelli', 'soglia', 'mielato',
  'spazzolato', 'spazz', 'vern', 'verniciato', 'termo', 'piallato', 'planato',
  'mini', 'plank', 'miniplank', 'large', 'tradizione', 'copernicus', 'copernico',
  'luis', 'grit', 'spc', 'deck', 'decking', 'deking', 'clip', 'clips', 'agg',
  'par1', 'par2', 'parq', 'res', 'reso', 'camp', 'sost', 'rif', 'ita', 'com', 'sede',
  'magazzino'
]);

const COMMON_FIRST_NAMES = new Set([
  'marco', 'luca', 'paolo', 'mario', 'fabio', 'andrea', 'stefano', 'francesco',
  'massimo', 'giovanni', 'filippo', 'enrico', 'alberto', 'silvia', 'elisa', 'maria',
  'anna', 'elena', 'laura', 'chiara', 'lorenzo', 'matteo', 'alessandro', 'davide',
  'simone', 'roberto', 'claudio', 'antonio', 'luigi', 'federico', 'michele', 'giacomo',
  'emanuele', 'dario', 'nicola', 'pietro', 'carlo', 'giorgio', 'valentina', 'stefania',
  'cinzia', 'lorella', 'carlotta', 'ludovica', 'marzia', 'claudia', 'ilaria', 'tiziano',
  'thomas', 'sara', 'emanuela', 'lisa', 'mirko', 'eliseo', 'florio', 'cristina',
  'alessandra', 'riccardo', 'gabriele', 'giulia', 'beatrice', 'francesca', 'federica',
  'marta', 'alice', 'monica', 'giuseppe', 'lia', 'cecilia', 'angela', 'deborah', 'michela',
  'fulvio', 'alexandra', 'gianvito', 'daniela', 'mariapia', 'pier', 'marsiglio', 'alex',
  'annalisa', 'cornelia', 'tiziana'
]);

function normWords(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function extractClientTokens(clientName) {
  const words = normWords(clientName).filter(w => w.length >= 4 && !GENERIC_CLIENT_WORDS.has(w) && !/^\d+$/.test(w));
  const surnameTokens = words.filter(w => !COMMON_FIRST_NAMES.has(w));
  const firstNames = words.filter(w => COMMON_FIRST_NAMES.has(w));
  return { surnameTokens, firstNames };
}

function isStrongClientMatch(codeOrDescLower, hayWords, cand) {
  const { surnameTokens, firstNames } = cand;
  if (!surnameTokens || surnameTokens.length === 0) return false;
  const matchedSurnames = surnameTokens.filter(t => hayWords.has(t) || (t.length >= 6 && codeOrDescLower.includes(t)));
  if (matchedSurnames.length === 0) return false;
  // Evita falsi positivi se nel codice c'e' un nome proprio diverso (es. FANTUZZI FILIPPO vs FANTUZZI ANDREA)
  if (firstNames.length > 0) {
    const hayFirstNames = [...hayWords].filter(w => COMMON_FIRST_NAMES.has(w));
    if (hayFirstNames.length > 0 && !hayFirstNames.some(fn => firstNames.includes(fn))) {
      return false;
    }
  }
  return surnameTokens.length >= 2
    ? (matchedSurnames.length >= 2 || (matchedSurnames.length === 1 && matchedSurnames[0].length >= 5 && firstNames.some(fn => hayWords.has(fn))))
    : (matchedSurnames[0].length >= 4);
}

const POSSIBLE_OUT_TTL_MS = 10 * 60 * 1000;
let cachedPossibleOutIndex = null;

function buildPossibleOutIndex(config = {}, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedPossibleOutIndex && (now - cachedPossibleOutIndex.ts) < POSSIBLE_OUT_TTL_MS) {
    return cachedPossibleOutIndex;
  }

  const m = computeMarginalitaAndCashflow({ limit: 2000, includeStoricoAi: true, includeDetailDocs: true }, { role: 'ADMIN' }, config);
  const scan = analyzePagamentiIntEstFromMarginalita(m, { fromYear: 2024, toYear: 2026 }, config);
  const ftvDocs = (searchGiobbyDocsLocal({ docType: 'FTV', limit: 2500 }, { role: 'ADMIN' }, config).documents || []);
  const ddtDocs = (searchGiobbyDocsLocal({ docType: 'DDT', limit: 2500 }, { role: 'ADMIN' }, config).documents || []);

  // Carica anche i documenti live (OC, FTV, DDT 2022-2026) e commesse/cantieri per arricchire i riferimenti con codice
  const liveDocsByType = [];
  const commesseIndex = [];
  try {
    const dataDir = config.dataDir || path.join(process.cwd(), 'data');
    const cachePath = path.join(dataDir, 'giobby_live_cache.json');
    if (fs.existsSync(cachePath)) {
      const live = readGiobbyLiveSliceCached(cachePath);
      for (const [k, v] of Object.entries(live.lists || {})) {
        const docType = k.split(':')[1] || '';
        if (!['OC', 'FTV', 'DDT'].includes(docType)) continue;
        for (const d of (v?.items || [])) {
          liveDocsByType.push({
            doc_type: docType,
            doc_number: d.docNumber,
            doc_date: d.docDate ? new Date(d.docDate).toISOString().slice(0, 10) : '',
            doc_status: d.docStatus || '',
            contact_name: d.companyName || '',
            reference: d.reference || d.note || ''
          });
        }
      }
    }
    const snapPath = path.join(dataDir, 'cloud_snapshot.json');
    if (fs.existsSync(snapPath)) {
      const snap = readJsonCached(snapPath);
      for (const c of (snap.cantieri || [])) {
        const name = String(c.cliente_nome || '').trim();
        const rifText = String(c.riferimento || '').trim();
        const code = String(c.quote_code || c.ordine_cliente || '').trim();
        if ((!name && !rifText) || !code) continue;
        commesseIndex.push({
          name: name || rifText,
          code,
          ordine: c.ordine_cliente || '',
          _tokens: extractClientTokens(`${name} ${rifText}`)
        });
      }
    }
  } catch { /* ignore cache read errors */ }

  for (const r of (scan.rows || [])) {
    if (r.cliente && r.commessa) {
      commesseIndex.push({
        name: r.cliente,
        code: r.commessa,
        ordine: '',
        _tokens: extractClientTokens(r.cliente)
      });
    }
  }

  const refDocsIndex = [
    ...liveDocsByType,
    ...ftvDocs.map(d => ({ ...d, doc_type: 'FTV' })),
    ...ddtDocs.map(d => ({ ...d, doc_type: 'DDT' }))
  ].map(d => {
    const _tokens = extractClientTokens(d.contact_name || '');
    return {
      ...d,
      _tokens,
      _firstNames: _tokens.firstNames
    };
  }).filter(d => d._tokens.surnameTokens.length > 0);

  const candidates = [];
  const seenClients = new Set();

  // 1. Candidati da Storico AI / Fatturazione (Saldi pagati o emessi)
  for (const r of (scan.rows || [])) {
    const st = String(r.stato_chiusura || '');
    if (!['SALDO_PAGATO', 'FTV_DIRETTA_PAGATA', 'SALDO_DA_INCASSARE', 'GIA_IN_STORICO_AI'].includes(st)) continue;
    const cliente = String(r.cliente || '').trim();
    const { surnameTokens, firstNames } = extractClientTokens(cliente);
    if (surnameTokens.length === 0) continue;
    seenClients.add(cliente.toLowerCase());
    const paidSaldo = st !== 'SALDO_DA_INCASSARE';
    candidates.push({
      cliente,
      commessa: r.commessa || '',
      surnameTokens,
      firstNames,
      paidSaldo,
      stato: paidSaldo ? 'Saldo Pagato' : 'Saldo da incassare',
      saldoInfo: r.saldo || '',
      priority: paidSaldo ? 3 : 2
    });
  }

  // 2. Candidati da FTV dirette con dicitura "saldo" (o INTSAL/ESTSAL senza acconto)
  for (const d of ftvDocs) {
    const txt = [d.intsal_desc, d.reference, ...(Array.isArray(d.rows) ? d.rows.map(r => `${r.code || ''} ${r.description || ''}`) : [])]
      .filter(Boolean).join(' ').toLowerCase();
    const isAcconto = /\bacconto\b|intpac|intsacc|intacc/i.test(txt);
    const isSaldo = /\bsaldo\b|saldo finale|a saldo|ultima rata|chiusura lavori|\bintsal\b|\bestsal\b/i.test(txt);
    if (!isSaldo || isAcconto) continue;
    const cliente = String(d.contact_name || '').trim();
    if (!cliente || seenClients.has(cliente.toLowerCase())) continue;
    const { surnameTokens, firstNames } = extractClientTokens(cliente);
    if (surnameTokens.length === 0) continue;
    seenClients.add(cliente.toLowerCase());
    const paidSaldo = String(d.doc_status || '').toUpperCase() === 'PAID_STATUS';
    candidates.push({
      cliente,
      commessa: '',
      surnameTokens,
      firstNames,
      paidSaldo,
      stato: paidSaldo ? 'Saldo Pagato' : 'Saldo da incassare',
      saldoInfo: `FTV ${d.doc_number || '?'} (${d.doc_date || '-'}) €${Number(d.total_amount || 0).toFixed(2)} [${paidSaldo ? 'Pagata' : 'Da incassare'}]`,
      priority: paidSaldo ? 3 : 2
    });
  }

  // 3. Candidati da DDT fatturati (INVOICED) - solo segnalazione UI (non auto-archivia)
  for (const d of ddtDocs) {
    if (String(d.doc_status || '').toUpperCase() !== 'INVOICED') continue;
    const cliente = String(d.contact_name || '').trim();
    if (!cliente || seenClients.has(cliente.toLowerCase())) continue;
    const { surnameTokens, firstNames } = extractClientTokens(cliente);
    if (surnameTokens.length === 0) continue;
    seenClients.add(cliente.toLowerCase());
    candidates.push({
      cliente,
      commessa: d.reference || '',
      surnameTokens,
      firstNames,
      paidSaldo: false,
      stato: 'DDT Fatturato',
      saldoInfo: `DDT ${d.doc_number || '?'} (${d.doc_date || '-'}) [INVOICED]`,
      priority: 1
    });
  }

  candidates.sort((a, b) => b.priority - a.priority || b.surnameTokens.length - a.surnameTokens.length);

  cachedPossibleOutIndex = {
    ts: now,
    candidates,
    refDocsIndex,
    commesseIndex,
    itemMatchCache: new Map()
  };
  return cachedPossibleOutIndex;
}

export function annotatePossibleOutItems(items = [], config = {}, { autoArchivePaidSaldo = true, forceRefresh = false } = {}) {
  if (!Array.isArray(items) || items.length === 0) return { items, count: 0, autoArchived: 0 };

  const idx = buildPossibleOutIndex(config, forceRefresh);
  const { candidates, refDocsIndex, commesseIndex, itemMatchCache } = idx;

  function matchForRef(codeLower, codeWords, tokObj) {
    if (isStrongClientMatch(codeLower, codeWords, tokObj)) return true;
    const hit = tokObj.surnameTokens.filter(t => codeWords.has(t) && t.length >= 6);
    if (hit.length === 0) return false;
    if (tokObj.firstNames.length > 0) {
      const hayFn = [...codeWords].filter(w => COMMON_FIRST_NAMES.has(w));
      if (hayFn.length > 0 && !hayFn.some(fn => tokObj.firstNames.includes(fn))) return false;
    }
    return true;
  }

  function buildGiobbyRef(codice) {
    const codeLower = String(codice || '').toLowerCase();
    const codeWords = new Set(normWords(codeLower));
    const matched = [];
    for (const d of refDocsIndex) {
      if (matchForRef(codeLower, codeWords, d._tokens)) {
        matched.push(d);
      }
    }
    const commCodes = [];
    for (const c of commesseIndex) {
      if (c._tokens.surnameTokens.length > 0 && matchForRef(codeLower, codeWords, c._tokens)) {
        const label = c.ordine && c.ordine !== c.code ? `${c.code} (${c.ordine})` : c.code;
        if (!commCodes.includes(label)) commCodes.push(label);
      }
    }
    if (matched.length === 0 && commCodes.length === 0) return '';
    // Prendi il più recente per tipo (OC, DDT, FTV) + eventuale reference testuale
    const byType = new Map();
    let bestRef = '';
    matched.sort((a, b) => String(b.doc_date || '').localeCompare(String(a.doc_date || '')));
    for (const d of matched) {
      if (!byType.has(d.doc_type)) byType.set(d.doc_type, d);
      if (!bestRef && d.reference && !/^(FTV|DDT-UM|Riferimento)/i.test(d.reference)) {
        bestRef = String(d.reference).trim();
      }
    }
    const parts = [];
    if (commCodes.length > 0) parts.push(`Commessa ${commCodes.slice(0, 2).join(', ')}`);
    for (const t of ['OC', 'DDT', 'FTV']) {
      const d = byType.get(t);
      if (d) parts.push(`${t} ${d.doc_number || '?'} (${d.doc_date || '-'}) [${d.doc_status || '-'}]`);
    }
    if (bestRef) parts.push(bestRef.slice(0, 45));
    return parts.join(' · ');
  }

  const store = readPillarStore(config);
  const rettifiche = store.inventario_rettifiche || {};
  const noAuto = store.inventario_no_auto_archive || {};
  let storeDirty = false;
  let possibleOutCount = 0;
  let autoArchivedCount = 0;

  const enriched = items.map(it => {
    const codeKey = String(it.codice || '').toLowerCase();
    let cachedMatch = itemMatchCache.get(codeKey);
    if (!cachedMatch) {
      const hayWords = new Set(normWords(codeKey));
      let bestMatch = null;
      for (const cand of candidates) {
        if (isStrongClientMatch(codeKey, hayWords, cand)) {
          bestMatch = {
            cliente: cand.cliente,
            commessa: cand.commessa,
            stato: cand.stato,
            paid_saldo: cand.paidSaldo,
            saldo_info: cand.saldoInfo,
            priority: cand.priority
          };
          break;
        }
      }
      cachedMatch = { bestMatch, giobbyRif: buildGiobbyRef(it.codice) };
      itemMatchCache.set(codeKey, cachedMatch);
    }
    const { bestMatch, giobbyRif } = cachedMatch;

    if (bestMatch) possibleOutCount += 1;

    // Auto-sposta in Storico Inventario quando la fattura di saldo risulta PAGATA
    if (autoArchivePaidSaldo && bestMatch?.paid_saldo && !it.escluso && !it.rettificato) {
      const key = it.rettifica_key || `${it.magazzino_cod}::${it.codice}`;
      if (!rettifiche[key] && !noAuto[key]) {
        rettifiche[key] = {
          key,
          magazzino_cod: it.magazzino_cod,
          codice: it.codice,
          giacenza: it.giacenza,
          prezzo_unitario: it.prezzo_unitario,
          exclude: true,
          note: `Auto-Storico (Saldo pagato): ${bestMatch.cliente}${bestMatch.commessa ? ' · ' + bestMatch.commessa : ''}${bestMatch.saldo_info ? ' · ' + bestMatch.saldo_info : ''}`,
          updated_at: new Date().toISOString(),
          updated_by: 'Auto-Sync Saldo'
        };
        storeDirty = true;
        autoArchivedCount += 1;
        return {
          ...it,
          rettifica_key: key,
          valore_totale: 0,
          fonte_prezzo: 'Escluso (Saldo Pagato)',
          senza_prezzo: false,
          rettificato: true,
          escluso: true,
          rettifica_note: rettifiche[key].note,
          possibile_uscito: bestMatch,
          giobby_rif: giobbyRif
        };
      }
    }

    return {
      ...it,
      possibile_uscito: bestMatch,
      giobby_rif: giobbyRif
    };
  });

  if (storeDirty) {
    store.inventario_rettifiche = rettifiche;
    writePillarStore(store);
  }

  return { items: enriched, count: possibleOutCount, autoArchived: autoArchivedCount };
}
