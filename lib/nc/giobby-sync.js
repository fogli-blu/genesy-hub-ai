const GIOBBY_AUTH_URL = 'https://auth.giobby.com/auth/realms/api-server/protocol/openid-connect/token';
const DEFAULT_API_BASE = 'https://app.giobby.com/GiobbyApi00554/v1/';
const LEGAL_SUFFIXES_RX = /\b(s\.?r\.?l\.?|s\.?p\.?a\.?|s\.?n\.?c\.?|s\.?a\.?s\.?|a\.?s\.?d\.?|s\.?r\.?l\.?s\.?|unipersonale)\b/gi;

const COMMON_FIRST_NAMES = new Set([
  'andrea', 'marco', 'francesco', 'alessandro', 'luca', 'davide', 'paolo', 'stefano',
  'matteo', 'chiara', 'elena', 'giulia', 'laura', 'sara', 'alberto', 'fabio',
  'claudio', 'roberto', 'massimo', 'michele', 'simone', 'federico', 'filippo',
  'giuseppe', 'antonio', 'giovanni', 'mario', 'luigi', 'angelo', 'vincenzo',
  'pietro', 'salvatore', 'carlo', 'franco', 'domenico', 'bruno', 'paola', 'maria',
  'anna', 'silvia', 'cristina', 'daniela', 'barbara', 'monica', 'valeria', 'valentina',
  'simona', 'federica', 'alessia', 'francesca', 'elisa', 'martina', 'giorgia', 'ugo',
  'giorgio', 'lorenzo', 'riccardo', 'enrico', 'emanuele', 'daniele', 'nicola', 'giacomo',
  'annarita', 'gianluca', 'giancarlo', 'pierluigi', 'mariangela', 'massimiliano', 'cristian',
  'fabrizio', 'gabriele', 'jacopo', 'manuel', 'tommaso', 'leonardo', 'edoardo'
]);

const STOP_WORDS = new Set([
  'srl', 'srls', 'spa', 'snc', 'sas', 'asd', 'di', 'e', 'de', 'del', 'della', 'delle', 'dei',
  'da', 'in', 'con', 'su', 'per', 'tra', 'fra', 'il', 'lo', 'la', 'i', 'gli', 'le',
  'un', 'uno', 'una', 'parquet', 'romagna', 'bologna', 'studio', 'arch', 'architetto',
  'ing', 'ingegnere', 'geom', 'geometra', 'ditta', 'flli', 'fratelli', 'legnami', 'porte',
  'pavimenti', 'edile', 'edilizia', 'costruzioni', 'srlu', 'unipersonale', 'cliente', 'group',
  'casa', 'residence', 'ristrutturazioni', 'servizi', 'design',
  'provinciale', 'statale', 'nazionale', 'comunale', 'vicinale', 'industriale', 'artigianale'
]);

export function extractClientNameVariants(clientName) {
  const words = String(clientName || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !STOP_WORDS.has(w));

  const firstLast = [];
  const surnames = [];

  if (words.length >= 2) {
    firstLast.push({ phrase: `${words[0]} ${words[1]}`, type: 'Nome+Cognome' });
    firstLast.push({ phrase: `${words[1]} ${words[0]}`, type: 'Cognome+Nome' });
    if (words.length >= 3) {
      firstLast.push({ phrase: `${words[0]} ${words[2]}`, type: 'Nome+Cognome' });
      firstLast.push({ phrase: `${words[2]} ${words[0]}`, type: 'Cognome+Nome' });
      firstLast.push({ phrase: `${words[1]} ${words[2]}`, type: 'Nome+Cognome' });
      firstLast.push({ phrase: `${words[2]} ${words[1]}`, type: 'Cognome+Nome' });
    }
  }

  for (const w of words) {
    if (w.length >= 4 && !COMMON_FIRST_NAMES.has(w)) {
      surnames.push({ word: w, type: 'Solo Cognome' });
    }
  }

  return { firstLast, surnames };
}

export function extractStreetPhrases(c) {
  const addrs = [c.site_address, c.client_address].filter(Boolean);
  const phrases = [];
  const seen = new Set();

  for (const raw of addrs) {
    const cleaned = String(raw).toLowerCase()
      .replace(/\b(via|viale|v\.le|piazza|p\.zza|corso|c\.so|strada|str\.|vicolo|vic\.|frazione|loc\.|localita|localit|provinciale|prov\.|statale|stat\.|nazionale|comunale|vicinale|regione|reg\.|contrada|c\.da|borgo|b\.go|largo|lungomare|circonvallazione|traversa|stradone|fondo|zona|art\.|artigianale|industriale|n\.|numero|snc|scala|interno|int\.)\b/gi, ' ')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const words = cleaned.split(' ').filter(w => w.length >= 3 && isNaN(w));
    // 2-word combinations
    for (let i = 0; i < words.length - 1; i++) {
      const p = `${words[i]} ${words[i + 1]}`;
      if (!seen.has(p)) {
        seen.add(p);
        phrases.push({ phrase: p, type: '2-word' });
      }
    }
    // Single distinctive street word >= 5 chars
    for (const w of words) {
      if (w.length >= 5 && !seen.has(w) && !COMMON_FIRST_NAMES.has(w) && !STOP_WORDS.has(w)) {
        seen.add(w);
        phrases.push({ phrase: w, type: 'single' });
      }
    }
  }
  return phrases;
}

export function matchDocAddress(doc, streetPhrases) {
  if (!streetPhrases || streetPhrases.length === 0) return null;
  const docText = `${doc.dest_address || ''} ${doc.dest_city || ''} ${doc.dest_company || ''} ${doc.reference || ''}`.toLowerCase();
  if (!docText.trim()) return null;

  for (const sp of streetPhrases) {
    if (sp.type === '2-word') {
      if (docText.includes(sp.phrase)) {
        return { matched_word: sp.phrase, match_label: `📍 Indirizzo: ${sp.phrase}` };
      }
    } else {
      const rx = new RegExp(`(^|[^a-z0-9])${sp.phrase}([^a-z0-9]|$)`, 'i');
      if (rx.test(docText)) {
        return { matched_word: sp.phrase, match_label: `📍 Indirizzo: ${sp.phrase}` };
      }
    }
  }
  return null;
}

export function matchDocMaterialQty(doc, materials) {
  if (!materials || materials.length === 0) return null;
  const docRef = (doc.reference || '').toLowerCase();
  const docContact = (doc.contact_name || '').toLowerCase();
  const docDest = (doc.dest_company || '').toLowerCase();
  const docText = `${docRef} ${docContact} ${docDest}`;
  const rows = doc.rows || [];

  const matches = [];
  let hasPreciseQty = false;
  let hasItemCode = false;

  for (const m of materials) {
    if (m.is_excluded) continue;
    let matched = null;

    // 1. Corrispondenza quantità (decimali con elevata precisione o interi >= 15 con unità)
    if (m.qty_oc && m.qty_oc > 0) {
      if (m.qty_oc % 1 !== 0) {
        const strDot = String(m.qty_oc);
        const strComma = strDot.replace('.', ',');
        if (docText.includes(strDot) || docText.includes(strComma)) {
          matched = { match_label: `📐 Q.tà ${m.qty_oc} ${m.uom || ''}`.trim(), matched_word: strDot };
          hasPreciseQty = true;
        } else {
          for (const r of rows) {
            if (r.qty !== null && Math.abs(r.qty - m.qty_oc) < 0.05) {
              matched = { match_label: `📐 Q.tà ${m.qty_oc} ${m.uom || ''}`.trim(), matched_word: `${r.qty}` };
              hasPreciseQty = true;
              break;
            }
          }
        }
      } else if (m.qty_oc >= 15) {
        const uom = (m.uom || 'mq').toLowerCase();
        const rx = new RegExp(`(^|[^0-9])${m.qty_oc}\\s*(${uom}|mq|ml|kg|pz)([^0-9]|$)`, 'i');
        if (rx.test(docText)) {
          matched = { match_label: `📐 Q.tà ${m.qty_oc} ${uom}`, matched_word: `${m.qty_oc} ${uom}` };
        } else {
          for (const r of rows) {
            if (r.qty === m.qty_oc && (r.um || '').toLowerCase() === uom) {
              matched = { match_label: `📐 Q.tà ${m.qty_oc} ${uom}`, matched_word: `${r.qty} ${uom}` };
              break;
            }
          }
        }
      }
    }

    // 2. Corrispondenza codice articolo specifico (se non generico)
    if (!matched && m.item_code && m.item_code.length >= 4 && !m.item_code.startsWith('00000')) {
      const codeNorm = m.item_code.toLowerCase();
      if (docText.includes(codeNorm)) {
        matched = { match_label: `🪵 Codice: ${m.item_code}`, matched_word: m.item_code };
        hasItemCode = true;
      } else {
        for (const r of rows) {
          if ((r.code || '').toLowerCase().includes(codeNorm)) {
            matched = { match_label: `🪵 Codice: ${m.item_code}`, matched_word: m.item_code };
            hasItemCode = true;
            break;
          }
        }
      }
    }

    // 3. Corrispondenza frasi o parole chiave distintive di materiale
    if (!matched) {
      const mDesc = (m.description || '').toLowerCase();
      const distinctivePhrases = [
        'plank 190', 'grit spc', 'decking teak', 'decking garapa', 'decking ipe',
        'spina ungherese', 'spina italiana', 'wpc alveolare', 'wpc massello',
        'colla bicomponente', 'scivolo soglia'
      ];
      for (const dp of distinctivePhrases) {
        if (mDesc.includes(dp)) {
          if (docText.includes(dp)) {
            matched = { match_label: `🪵 Articolo: ${dp}`, matched_word: dp };
            break;
          }
          for (const r of rows) {
            if ((r.description || '').toLowerCase().includes(dp)) {
              matched = { match_label: `🪵 Articolo: ${dp}`, matched_word: dp };
              break;
            }
          }
          if (matched) break;
        }
      }
    }

    if (matched) {
      matches.push(matched);
    }
  }

  if (matches.length === 0) return null;
  const first = matches[0];
  return {
    match_label: matches.length > 1 ? `${first.match_label} (+${matches.length - 1})` : first.match_label,
    matched_word: first.matched_word,
    match_count: matches.length,
    has_precise_qty: hasPreciseQty,
    has_item_code: hasItemCode
  };
}

const QUOTE_DATE_TOLERANCE_DAYS = 60;

export function getCommessaMinDocDate(commessa, docById) {
  if (!commessa) return null;
  let minOcDate = null;
  for (const l of commessa.docs || []) {
    if (l.link_status === 'rejected') continue;
    const d = docById?.get(l.doc_id);
    if (d && d.doc_type === 'OC' && d.doc_date) {
      if (!minOcDate || d.doc_date < minOcDate) {
        minOcDate = d.doc_date;
      }
    }
  }
  // `quote_date` è la data di chiusura/import da Genesy e può essere SUCCESSIVA ai documenti Giobby
  // (OC/OF/EM già emessi prima della chiusura dell'ordine in Genesy): si applica una tolleranza.
  let qDate = commessa.quote_date ? String(commessa.quote_date).slice(0, 10) : null;
  if (qDate) {
    const t = new Date(qDate + 'T00:00:00Z');
    if (!Number.isNaN(t.getTime())) {
      t.setUTCDate(t.getUTCDate() - QUOTE_DATE_TOLERANCE_DAYS);
      qDate = t.toISOString().slice(0, 10);
    }
  }
  if (qDate && minOcDate) return qDate < minOcDate ? qDate : minOcDate;
  return qDate || minOcDate || null;
}

export function isDocDateValid(doc, minDate) {
  if (!minDate || !doc?.doc_date) return true;
  return String(doc.doc_date).slice(0, 10) >= minDate;
}

export function extractDocCommessaCodes(doc, allKnownCodes = null) {
  if (!doc) return [];
  const codes = new Set();
  const searchTexts = [
    doc.reference,
    doc.dest_company,
    doc.dest_address,
    doc.contact_name
  ].filter(Boolean);

  for (const text of searchTexts) {
    const sedeMatches = String(text).matchAll(/\b(?:BO|RM|FC|RN)[-_ ]([A-Z0-9]{4})\b/gi);
    for (const sm of sedeMatches) codes.add(sm[1].toUpperCase());

    const tokens = String(text).toUpperCase().split(/[^A-Z0-9]+/);
    for (const t of tokens) {
      if (!t || t.length !== 4) continue;
      if (allKnownCodes && allKnownCodes.has(t)) {
        codes.add(t);
      } else if (/^(?=.*[0-9])(?=.*[A-Z])[A-Z0-9]{4}$/.test(t)) {
        codes.add(t);
      }
    }
  }

  if (Array.isArray(doc.rows)) {
    for (const r of doc.rows) {
      const rDesc = String(r.description || '').toUpperCase();
      const rTokens = rDesc.split(/[^A-Z0-9]+/);
      for (const t of rTokens) {
        if (!t || t.length !== 4) continue;
        if ((allKnownCodes && allKnownCodes.has(t)) || /^(?=.*[0-9])(?=.*[A-Z])[A-Z0-9]{4}$/.test(t)) {
          codes.add(t);
        }
      }
    }
  }
  return Array.from(codes);
}

export function hasDifferentCommessaCode(commessa, doc, allKnownCodes = null) {
  if (!commessa || !commessa.quote_code || !doc) return false;
  const cCode = String(commessa.quote_code).trim().toUpperCase();
  const docCodes = extractDocCommessaCodes(doc, allKnownCodes);
  if (docCodes.length === 0) return false;
  return !docCodes.includes(cCode);
}

export function evaluatePairConfidence(commessa, doc, codeCounts, nameCounts, streetCounts, options = {}) {
  if (options.minDate && !isDocDateValid(doc, options.minDate)) {
    return null;
  }
  // Se il documento riporta un codice commessa diverso, non associare e non proporre
  if (hasDifferentCommessaCode(commessa, doc, options.allKnownCodes)) {
    return null;
  }
  const code = String(commessa.quote_code || '').trim().toLowerCase();
  const rawRef = `${doc.reference || ''} ${doc.contact_name || ''} ${doc.dest_company || ''}`.toLowerCase();
  const destAddr = `${doc.dest_address || ''} ${doc.dest_city || ''}`.toLowerCase();
  const docFull = `${rawRef} ${destAddr}`;

  const { firstLast, surnames } = extractClientNameVariants(commessa.client_name);
  const streetPhrases = extractStreetPhrases(commessa);

  const codeMatch = Boolean(code && code.length >= 3 && (new RegExp(`(^|[^a-z0-9])${code}([^a-z0-9]|$)`, 'i')).test(rawRef));
  const docClean = docFull.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 2 && !STOP_WORDS.has(w)).join(' ');
  const fullMatch = firstLast.find(f => docFull.includes(f.phrase) || (docClean && docClean.includes(f.phrase)));
  const surMatch = !fullMatch ? surnames.find(s => (new RegExp(`(^|[^a-z0-9])${s.word}([^a-z0-9]|$)`, 'i')).test(rawRef) || (new RegExp(`(^|[^a-z0-9])${s.word}([^a-z0-9]|$)`, 'i')).test(docClean)) : null;
  const addrMatch = matchDocAddress(doc, streetPhrases);

  if (!codeMatch && !fullMatch && !surMatch && !addrMatch) {
    return null;
  }

  let score = 0;
  let match_type = 'surname';
  let match_label = '';
  let matched_word = '';

  if (codeMatch && (fullMatch || addrMatch)) {
    score = 100;
    match_type = 'full';
    match_label = fullMatch ? fullMatch.type : addrMatch.match_label;
    matched_word = commessa.quote_code;
  } else if (codeMatch && (codeCounts.get(commessa.quote_code.toUpperCase()) || 0) === 1) {
    score = 95;
    match_type = 'full';
    match_label = `Codice ${commessa.quote_code}`;
    matched_word = commessa.quote_code;
  } else if (fullMatch && addrMatch) {
    score = 95;
    match_type = 'address';
    match_label = `${fullMatch.type} + Indirizzo`;
    matched_word = fullMatch.phrase;
  } else if (fullMatch && (nameCounts.get(fullMatch.phrase) || 0) <= 1) {
    score = 90;
    match_type = 'full';
    match_label = fullMatch.type;
    matched_word = fullMatch.phrase;
  } else if (addrMatch && (streetCounts.get(addrMatch.matched_word) || 0) <= 1) {
    score = 85;
    match_type = 'address';
    match_label = addrMatch.match_label;
    matched_word = addrMatch.matched_word;
  } else if (fullMatch) {
    score = 80;
    match_type = 'full';
    match_label = fullMatch.type;
    matched_word = fullMatch.phrase;
  } else if (surMatch && addrMatch) {
    score = 80;
    match_type = 'address';
    match_label = `Cognome + ${addrMatch.match_label}`;
    matched_word = surMatch.word;
  } else if (addrMatch) {
    score = 70;
    match_type = 'address';
    match_label = addrMatch.match_label;
    matched_word = addrMatch.matched_word;
  } else if (surMatch) {
    score = 55;
    match_type = 'surname';
    match_label = 'Solo Cognome';
    matched_word = surMatch.word;
  } else {
    score = 50;
    match_type = 'surname';
    match_label = 'Corrispondenza parziale';
    matched_word = '';
  }

  return {
    score,
    match_type,
    match_label,
    matched_word
  };
}

function toIsoDate(val) {
  if (!val) return null;
  if (typeof val === 'number' || /^\d{10,13}$/.test(String(val))) {
    const ms = String(val).length === 10 ? Number(val) * 1000 : Number(val);
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Rome' }).format(d);
  }
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return null;
}

function extractExpectedDate(item) {
  const candidates = [
    item.expectedDeliveryDate,
    item.exactDeliveryDate,
    item.deliveryDate,
    item.promisedDate,
    item.deliveryDateExpected,
    item.dueDate,
    item.validity,
    item.t664
  ];
  for (const c of candidates) {
    const iso = toIsoDate(c);
    if (iso) return iso;
  }
  return null;
}

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .replace(LEGAL_SUFFIXES_RX, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasToken(haystack, token) {
  if (!haystack || !token || token.length < 3) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(haystack);
}

export async function authenticateGiobby(env, _sedeCode = 'romagna') {
  const user = (env.GIOBBY_USER || env.GIOBBY_RO_USER || '').trim();
  const password = (env.GIOBBY_PASSWORD || env.GIOBBY_RO_PASSWORD || '').trim();
  const cid = (env.GIOBBY_CID || env.GIOBBY_RO_CID || 'parquetromagna').trim();
  const clientId = (env.GIOBBY_CLIENT_ID || env.GIOBBY_RO_CLIENT_ID || 'ZX720PTM-parquetromagna').trim();

  if (!user || !password) {
    throw new Error('Configura GIOBBY_USER e GIOBBY_PASSWORD in ".env.local" (sola lettura).');
  }

  const body = new URLSearchParams({
    grant_type: 'password',
    client_id: clientId,
    username: user,
    password,
    cid
  });

  const tokenRes = await fetch(GIOBBY_AUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });
  if (!tokenRes.ok) {
    const txt = await tokenRes.text();
    throw new Error(`Autenticazione Giobby Romagna fallita (${tokenRes.status}): ${txt.slice(0, 160)}`);
  }
  const tokenJson = await tokenRes.json();
  const accessToken = tokenJson.access_token;
  if (!accessToken) throw new Error('Token Giobby Romagna mancante nella risposta OAuth.');

  let apiUrl = DEFAULT_API_BASE;
  try {
    const discRes = await fetch(
      `https://app.giobby.com/GiobbyApiLogin/v1/endpoint?idCompany=${encodeURIComponent(cid)}`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'X-Giobby-Realm': 'api-server'
        }
      }
    );
    if (discRes.ok) {
      const disc = await discRes.json();
      const rawUrl = String(disc.GiobbyApiURL || disc.giobbyApiURL || '').replace(/"/g, '').trim();
      if (rawUrl) apiUrl = rawUrl.endsWith('/') ? rawUrl : rawUrl + '/';
    }
  } catch (_) {}

  return { accessToken, apiUrl, sedeCode: 'romagna', env, stats: { errors: 0, retries: 0, httpFailures: 0, truncated: [] } };
}

// --- Richieste Giobby con limite di concorrenza globale, retry/backoff e rinnovo token ---
const MAX_CONCURRENT_REQUESTS = 10;
let _activeRequests = 0;
const _waitQueue = [];
async function acquireSlot() {
  if (_activeRequests >= MAX_CONCURRENT_REQUESTS) {
    await new Promise(resolve => _waitQueue.push(resolve));
  }
  _activeRequests++;
}
function releaseSlot() {
  _activeRequests--;
  const next = _waitQueue.shift();
  if (next) next();
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function giobbyFetch(auth, path, maxAttempts = 4) {
  const url = `${auth.apiUrl}${path}`;
  let lastRes = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await acquireSlot();
    try {
      lastRes = await fetch(url, {
        headers: { Authorization: `Bearer ${auth.accessToken}`, 'X-Giobby-Realm': 'api-server' }
      });
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      auth.stats.retries++;
      await sleep(400 * 2 ** (attempt - 1));
      continue;
    } finally {
      releaseSlot();
    }
    if (lastRes.ok) return lastRes;
    if (lastRes.status === 401 && auth.env && attempt < maxAttempts) {
      try {
        if (!auth._reauth) {
          auth._reauth = authenticateGiobby(auth.env, auth.sedeCode).finally(() => { auth._reauth = null; });
        }
        const fresh = await auth._reauth;
        auth.accessToken = fresh.accessToken;
        auth.stats.retries++;
        continue;
      } catch (_) { break; }
    }
    if ((lastRes.status === 429 || lastRes.status >= 500) && attempt < maxAttempts) {
      const ra = Number(lastRes.headers.get('retry-after'));
      auth.stats.retries++;
      await sleep(ra > 0 ? Math.min(ra * 1000, 10000) : 500 * 2 ** (attempt - 1));
      continue;
    }
    break;
  }
  auth.stats.httpFailures++;
  return lastRes;
}

// La cache righe è valida solo se stato, data e importo del documento non sono cambiati
function isCacheFresh(existing, item) {
  if (!existing) return false;
  if (item.docStatus !== undefined && String(existing.doc_status || '') !== String(item.docStatus || '')) return false;
  if (item.docDate !== undefined && existing.doc_date && existing.doc_date !== toIsoDate(item.docDate)) return false;
  if (item.totalAmount !== undefined && existing.total_amount !== undefined && Number(existing.total_amount) !== Number(item.totalAmount)) return false;
  return true;
}

async function fetchGiobbyList(auth, endpoint, sinceIso, maxPages = 60) {
  const sinceMs = sinceIso ? new Date(sinceIso + 'T00:00:00Z').getTime() : 0;
  const maxResults = 50;
  const all = [];
  const seen = new Set();
  let consecutiveOldPages = 0;

  for (let page = 0; page < maxPages; page++) {
    const offset = page * maxResults;
    const divider = endpoint.includes('?') ? '&' : '?';
    const res = await giobbyFetch(auth, `${endpoint}${divider}offset=${offset}&maxResults=${maxResults}`);
    if (!res.ok) throw new Error(`Giobby GET ${endpoint} -> HTTP ${res.status}`);
    const data = await res.json();

    let arr = [];
    if (Array.isArray(data)) arr = data;
    else {
      for (const k of ['documentsHeaders', 'documents', 'objects', 'rows', 'items', 'data', 'results']) {
        if (Array.isArray(data[k])) {
          arr = data[k];
          break;
        }
      }
    }

    if (arr.length === 0) break;
    let added = 0;
    let dups = 0;
    let oldCount = 0;
    for (const item of arr) {
      const id = String(item.id || '');
      if (id && seen.has(id)) { dups++; continue; }
      if (id) seen.add(id);
      const docIso = toIsoDate(item.docDate);
      if (sinceMs && docIso && new Date(docIso + 'T00:00:00Z').getTime() < sinceMs) {
        oldCount++;
        continue;
      }
      all.push(item);
      added++;
    }
    if (oldCount === arr.length && arr.length > 0) {
      consecutiveOldPages++;
    } else {
      consecutiveOldPages = 0;
    }
    // Stop a pagina corta, pagina di soli duplicati, oppure 3 pagine consecutive interamente anteriori a sinceIso
    if (arr.length < maxResults || dups === arr.length || consecutiveOldPages >= 3) break;
    if (page === maxPages - 1) auth.stats.truncated.push(`${endpoint} (limite ${maxPages} pagine)`);
  }
  return all;
}

async function enrichOfDeliveryDates(auth, ofRaw, existingDocs = []) {
  const existingOfMap = new Map();
  for (const d of existingDocs) {
    if (d && d.doc_type === 'OF') {
      existingOfMap.set(String(d.giobby_id), d);
    }
  }

  const toFetch = [];
  for (const item of ofRaw) {
    const id = String(item.id);
    const existing = existingOfMap.get(id);
    if (existing && isCacheFresh(existing, item) && Array.isArray(existing.rows) && existing.rows.length > 0) {
      item._expectedDate = existing.expected_date ?? null;
      item._rows = existing.rows;
      item._destAddress = existing.dest_address;
      item._destCity = existing.dest_city;
    } else {
      toFetch.push(item);
    }
  }

  const chunkSize = 15;
  for (let i = 0; i < toFetch.length; i += chunkSize) {
    const chunk = toFetch.slice(i, i + chunkSize);
    await Promise.all(
      chunk.map(async item => {
        try {
          const res = await giobbyFetch(auth, `purchases/${item.id}/orders`);
          if (res.ok) {
            const json = await res.json();
            const doc = json.document;
            const rows = doc?.rows || [];
            item._rows = rows.map(r => ({
              code: String(r.idMaterial || '').trim(),
              description: String(r.description || '').trim(),
              qty: r.quantity !== undefined && r.quantity !== null ? Number(r.quantity) : null,
              um: String(r.um || '').trim()
            }));
            const dates = rows.map(r => r.deliveryDate).filter(Boolean);
            if (dates.length > 0) {
              item._expectedDate = toIsoDate(Math.max(...dates));
            } else if (doc?.deliveryData?.deliveryDate) {
              item._expectedDate = toIsoDate(doc.deliveryData.deliveryDate);
            }
            if (doc?.deliveryData?.address || doc?.deliveryData?.destAddress) {
              item._destAddress = doc.deliveryData.address || doc.deliveryData.destAddress;
            }
            if (doc?.deliveryData?.city || doc?.deliveryData?.destCity) {
              item._destCity = doc.deliveryData.city || doc.deliveryData.destCity;
            }
          }
        } catch (_) { auth.stats.errors++; }
      })
    );
  }
}

async function enrichOcRows(auth, ocRaw, existingDocs = []) {
  const existingOcMap = new Map();
  for (const d of existingDocs) {
    if (d && d.doc_type === 'OC') {
      existingOcMap.set(String(d.giobby_id), d);
    }
  }

  const toFetch = [];
  for (const item of ocRaw) {
    const existing = existingOcMap.get(String(item.id));
    if (existing && isCacheFresh(existing, item) && Array.isArray(existing.rows) && existing.rows.length > 0) {
      item._rows = existing.rows;
      if (existing.dest_address) item._destAddress = existing.dest_address;
      if (existing.dest_city) item._destCity = existing.dest_city;
    } else {
      toFetch.push(item);
    }
  }

  const chunkSize = 15;
  for (let i = 0; i < toFetch.length; i += chunkSize) {
    const chunk = toFetch.slice(i, i + chunkSize);
    await Promise.all(
      chunk.map(async item => {
        try {
          const res = await giobbyFetch(auth, `sales/${item.id}/orders`);
          if (res.ok) {
            const json = await res.json();
            const doc = json.document;
            const rows = doc?.rows || [];
            item._rows = rows.map(r => ({
              code: String(r.idMaterial || '').trim(),
              description: String(r.description || '').trim(),
              qty: r.quantity !== undefined && r.quantity !== null ? Number(r.quantity) : null,
              um: String(r.um || '').trim()
            }));
            if (doc?.deliveryData?.address || doc?.deliveryData?.destAddress) {
              item._destAddress = doc.deliveryData.address || doc.deliveryData.destAddress;
            }
            if (doc?.deliveryData?.city || doc?.deliveryData?.destCity) {
              item._destCity = doc.deliveryData.city || doc.deliveryData.destCity;
            }
          }
        } catch (_) { auth.stats.errors++; }
      })
    );
  }
}

export async function fetchDocRows(auth, doc) {
  if (!doc || !doc.giobby_id || !doc.doc_type) return [];
  let endpoint = '';
  if (doc.doc_type === 'OC') endpoint = `sales/${doc.giobby_id}/orders`;
  else if (doc.doc_type === 'OF') endpoint = `purchases/${doc.giobby_id}/orders`;
  else if (doc.doc_type === 'EM') endpoint = `purchases/${doc.giobby_id}/goodsreceipt`;
  else if (doc.doc_type === 'DDT') endpoint = `sales/${doc.giobby_id}/goodsissue`;
  else if (doc.doc_type === 'FTV') endpoint = `sales/${doc.giobby_id}/invoices`;
  else return [];

  const res = await fetch(`${auth.apiUrl}${endpoint}`, {
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      'X-Giobby-Realm': 'api-server'
    }
  });
  if (!res.ok) return [];
  const json = await res.json();
  const rawRows = json?.document?.rows || [];
  return rawRows.map(r => ({
    code: String(r.idMaterial || '').trim(),
    description: String(r.description || '').trim(),
    qty: r.quantity !== undefined && r.quantity !== null ? Number(r.quantity) : null,
    price: r.netPrice !== undefined && r.netPrice !== null ? Number(r.netPrice) : null,
    um: String(r.um || '').trim()
  }));
}

async function enrichFtvRows(auth, ftvRaw, existingDocs = [], rowsSinceDate = '2026-01-01') {
  const existingFtvMap = new Map();
  for (const d of existingDocs) {
    if (d && d.doc_type === 'FTV') {
      existingFtvMap.set(String(d.giobby_id), d);
    }
  }

  const toFetch = [];
  for (const item of ftvRaw) {
    const docIso = toIsoDate(item.docDate);
    // Le commesse del Cruscotto sono del 2026: evita di scaricare le righe delle vecchie fatture 2025
    if (docIso && docIso < rowsSinceDate) continue;

    const existing = existingFtvMap.get(String(item.id));
    if (existing && isCacheFresh(existing, item) && Array.isArray(existing.rows) && existing.rows.length > 0) {
      item._rows = existing.rows;
      item._hasIntsal = existing.has_intsal !== undefined ? existing.has_intsal : existing.rows.some(r => String(r.code || '').trim().toUpperCase() === 'INTSAL');
      item._intsalDesc = existing.intsal_desc || (existing.rows.find(r => String(r.code || '').trim().toUpperCase() === 'INTSAL')?.description || '');
      if (existing.dest_address) item._destAddress = existing.dest_address;
      if (existing.dest_city) item._destCity = existing.dest_city;
    } else {
      toFetch.push(item);
    }
  }

  const chunkSize = 15;
  for (let i = 0; i < toFetch.length; i += chunkSize) {
    const chunk = toFetch.slice(i, i + chunkSize);
    await Promise.all(
      chunk.map(async item => {
        try {
          const res = await giobbyFetch(auth, `sales/${item.id}/invoices`);
          if (res.ok) {
            const json = await res.json();
            const doc = json.document;
            const rows = doc?.rows || [];
            item._rows = rows.map(r => ({
              code: String(r.idMaterial || '').trim(),
              description: String(r.description || '').trim(),
              qty: r.quantity !== undefined && r.quantity !== null ? Number(r.quantity) : null,
              price: r.netPrice !== undefined && r.netPrice !== null ? Number(r.netPrice) : null,
              um: String(r.um || '').trim()
            }));

            const intsalRow = item._rows.find(r => String(r.code || '').trim().toUpperCase() === 'INTSAL');
            item._hasIntsal = Boolean(intsalRow);
            item._intsalDesc = intsalRow ? intsalRow.description : '';

            if (doc?.deliveryData?.address || doc?.deliveryData?.destAddress) {
              item._destAddress = doc.deliveryData.address || doc.deliveryData.destAddress;
            }
            if (doc?.deliveryData?.city || doc?.deliveryData?.destCity) {
              item._destCity = doc.deliveryData.city || doc.deliveryData.destCity;
            }
          }
        } catch (_) { auth.stats.errors++; }
      })
    );
  }
}

async function enrichEmRows(auth, emRaw, existingDocs = [], rowsSinceDate = '2026-01-01') {
  const existingEmMap = new Map();
  for (const d of existingDocs) {
    if (d && d.doc_type === 'EM') {
      existingEmMap.set(String(d.giobby_id), d);
    }
  }

  const toFetch = [];
  for (const item of emRaw) {
    const docIso = toIsoDate(item.docDate);
    if (docIso && docIso < rowsSinceDate) continue;

    const existing = existingEmMap.get(String(item.id));
    if (existing && isCacheFresh(existing, item) && Array.isArray(existing.rows) && existing.rows.length > 0) {
      item._rows = existing.rows;
      if (existing.dest_address) item._destAddress = existing.dest_address;
      if (existing.dest_city) item._destCity = existing.dest_city;
    } else {
      toFetch.push(item);
    }
  }

  const chunkSize = 15;
  for (let i = 0; i < toFetch.length; i += chunkSize) {
    const chunk = toFetch.slice(i, i + chunkSize);
    await Promise.all(
      chunk.map(async item => {
        try {
          const res = await giobbyFetch(auth, `purchases/${item.id}/goodsreceipt`);
          if (res.ok) {
            const json = await res.json();
            const doc = json.document;
            const rows = doc?.rows || [];
            item._rows = rows.map(r => ({
              code: String(r.idMaterial || '').trim(),
              description: String(r.description || '').trim(),
              qty: r.quantity !== undefined && r.quantity !== null ? Number(r.quantity) : null,
              price: r.netPrice !== undefined && r.netPrice !== null ? Number(r.netPrice) : null,
              um: String(r.um || '').trim()
            }));
            if (doc?.deliveryData?.address || doc?.deliveryData?.destAddress) {
              item._destAddress = doc.deliveryData.address || doc.deliveryData.destAddress;
            }
            if (doc?.deliveryData?.city || doc?.deliveryData?.destCity) {
              item._destCity = doc.deliveryData.city || doc.deliveryData.destCity;
            }
          }
        } catch (_) { auth.stats.errors++; }
      })
    );
  }
}

async function enrichDdtRows(auth, ddtRaw, existingDocs = [], rowsSinceDate = '2026-01-01') {
  const existingMap = new Map();
  for (const d of existingDocs) {
    if (d && d.doc_type === 'DDT') existingMap.set(String(d.giobby_id), d);
  }
  const toFetch = [];
  for (const item of ddtRaw) {
    const docIso = toIsoDate(item.docDate);
    if (docIso && docIso < rowsSinceDate) continue;
    const existing = existingMap.get(String(item.id));
    if (existing && isCacheFresh(existing, item) && Array.isArray(existing.rows) && existing.rows.length > 0) {
      item._rows = existing.rows;
      if (existing.dest_address) item._destAddress = existing.dest_address;
      if (existing.dest_city) item._destCity = existing.dest_city;
    } else {
      toFetch.push(item);
    }
  }
  const chunkSize = 15;
  for (let i = 0; i < toFetch.length; i += chunkSize) {
    const chunk = toFetch.slice(i, i + chunkSize);
    await Promise.all(chunk.map(async item => {
      try {
        const res = await giobbyFetch(auth, `sales/${item.id}/goodsissue`);
        if (res.ok) {
          const json = await res.json();
          const doc = json.document;
          item._rows = (doc?.rows || []).map(r => ({
            code: String(r.idMaterial || '').trim(),
            description: String(r.description || '').trim(),
            qty: r.quantity !== undefined && r.quantity !== null ? Number(r.quantity) : null,
            price: r.netPrice !== undefined && r.netPrice !== null ? Number(r.netPrice) : null,
            um: String(r.um || '').trim()
          }));
          if (doc?.deliveryData?.address || doc?.deliveryData?.destAddress) {
            item._destAddress = doc.deliveryData.address || doc.deliveryData.destAddress;
          }
          if (doc?.deliveryData?.city || doc?.deliveryData?.destCity) {
            item._destCity = doc.deliveryData.city || doc.deliveryData.destCity;
          }
        }
      } catch (_) { auth.stats.errors++; }
    }));
  }
}

export async function fetchSedeGiobbyDocsReadOnly(env, existingDocs = [], sedeCode = 'romagna', report = {}, onProgress = null) {
  const emit = (pct, label) => { if (typeof onProgress === 'function') onProgress({ pct, label }); };
  emit(5, 'Autenticazione su Giobby...');
  const auth = await authenticateGiobby(env, sedeCode);
  report[sedeCode] = auth.stats;
  const sinceIso = env.GIOBBY_SINCE_DATE || '2025-01-01';
  const rowsSinceDate = env.GIOBBY_ROWS_SINCE_DATE || '2026-01-01';

  emit(12, 'Scaricamento elenchi (OC, OF, EM, DDT, FTV)...');
  let listsDone = 0;
  const trackList = (label, promise) => promise.then(res => {
    listsDone++;
    emit(12 + Math.round((listsDone / 5) * 43), `Scaricati elenchi: ${listsDone}/5 (${label})`);
    return res;
  });

  const [ocRaw, ofRaw, emRaw, ddtRaw, ftvRaw] = await Promise.all([
    trackList('OC', fetchGiobbyList(auth, 'sales/orders', sinceIso, 100)),
    trackList('OF', fetchGiobbyList(auth, 'purchases/orders', sinceIso, 80)),
    trackList('EM', fetchGiobbyList(auth, 'purchases/goodsreceipt', sinceIso, 80)),
    trackList('DDT', fetchGiobbyList(auth, 'sales/goodsissue', sinceIso, 100)),
    trackList('FTV', fetchGiobbyList(auth, 'sales/invoices', sinceIso, 200))
  ]);

  emit(58, 'Scaricamento dettaglio righe documenti...');
  let enrichDone = 0;
  const trackEnrich = (label, promise) => promise.then(res => {
    enrichDone++;
    emit(58 + Math.round((enrichDone / 5) * 27), `Dettaglio righe: ${enrichDone}/5 (${label})`);
    return res;
  });

  await Promise.all([
    trackEnrich('OC', enrichOcRows(auth, ocRaw, existingDocs)),
    trackEnrich('OF', enrichOfDeliveryDates(auth, ofRaw, existingDocs)),
    trackEnrich('EM', enrichEmRows(auth, emRaw, existingDocs, rowsSinceDate)),
    trackEnrich('DDT', enrichDdtRows(auth, ddtRaw, existingDocs, rowsSinceDate)),
    trackEnrich('FTV', enrichFtvRows(auth, ftvRaw, existingDocs, rowsSinceDate))
  ]);

  const existingDocsMap = new Map();
  for (const d of existingDocs) {
    if (d && d.giobby_id && d.doc_type) {
      existingDocsMap.set(`${d.doc_type}:${d.giobby_id}`, d);
    }
  }

  const isBo = sedeCode === 'bologna';
  const mapDoc = (item, doc_type) => {
    const existing = existingDocsMap.get(`${doc_type}:${item.id}`);
    const rows = (item._rows && item._rows.length > 0)
      ? item._rows
      : (item.rows && item.rows.length > 0)
        ? item.rows
        : (existing && Array.isArray(existing.rows) && existing.rows.length > 0)
          ? existing.rows
          : [];

    const hasIntsal = item._hasIntsal !== undefined
      ? item._hasIntsal
      : (existing?.has_intsal !== undefined ? existing.has_intsal : rows.some(r => String(r.code || '').trim().toUpperCase() === 'INTSAL'));

    const intsalDesc = item._intsalDesc || existing?.intsal_desc || (rows.find(r => String(r.code || '').trim().toUpperCase() === 'INTSAL')?.description || '');

    const docId = existing?.id || (isBo ? `DOC-${doc_type}-BO-${item.id}` : `DOC-${doc_type}-${item.id}`);

    return {
      id: docId,
      sede_code: sedeCode,
      doc_type,
      giobby_id: String(item.id),
      doc_number: String(item.docNumber || item.number || item.id),
      doc_date: toIsoDate(item.docDate),
      expected_date: doc_type === 'OF' ? (item._expectedDate || extractExpectedDate(item) || existing?.expected_date) : null,
      actual_receipt_date: doc_type === 'OF' && item.docStatus === 'GOOD_RECEIVED' ? toIsoDate(item.docDate) : null,
      contact_name: String(item.companyName || item.customerName || item.supplierName || '—').trim(),
      reference: String(item.reference || item.note || item.docDescription || '').trim(),
      dest_address: String(item.destAddress || item.customerData?.address || item.vendorData?.address || item._destAddress || '').trim(),
      dest_city: String(item.destCity || item.customerData?.city || item.vendorData?.city || item._destCity || '').trim(),
      dest_company: String(item.destCompanyName || '').trim(),
      total_amount: item.totalAmount !== undefined ? item.totalAmount : (existing?.total_amount || 0),
      has_intsal: hasIntsal,
      intsal_desc: intsalDesc,
      rows,
      doc_status: String(item.docStatus || '').trim(),
      evasion_confirmed: doc_type === 'OC' && ['PROCESSED', 'CLOSED', 'COMPLETED', 'GOOD_DELIVERY', 'COMPLETED_ORDER', 'INVOICED'].includes(String(item.docStatus || '').toUpperCase())
    };
  };

  return [
    ...ocRaw.filter(x => x.docStatus !== 'CANCELLED').map(x => mapDoc(x, 'OC')),
    ...ofRaw.filter(x => x.docStatus !== 'CANCELLED').map(x => mapDoc(x, 'OF')),
    ...emRaw.filter(x => x.docStatus !== 'CANCELLED').map(x => mapDoc(x, 'EM')),
    ...ddtRaw.filter(x => x.docStatus !== 'CANCELLED').map(x => mapDoc(x, 'DDT')),
    ...ftvRaw.filter(x => x.docStatus !== 'CANCELLED').map(x => mapDoc(x, 'FTV'))
  ];
}

export async function fetchAllGiobbyDocsReadOnly(env, existingDocs = [], report = {}, onProgress = null) {
  report.failedSedi = [];
  const prev = existingDocs.filter(d => (d.sede_code || 'romagna') === 'romagna');
  if (!env.GIOBBY_USER || !env.GIOBBY_PASSWORD) return prev;
  try {
    return await fetchSedeGiobbyDocsReadOnly(env, prev, 'romagna', report, onProgress);
  } catch (err) {
    console.warn(`[GIOBBY-ROMAGNA] Errore sync docs: ${err.message}`);
    report.failedSedi.push(`romagna: ${err.message}`);
    return prev;
  }
}

const MATERIAL_STOP_WORDS = new Set([
  'di','a','da','in','con','su','per','tra','fra','il','lo','la','i','gli','le','un','uno','una','e','o',
  'del','della','dello','dei','degli','delle','al','allo','alla','ai','agli','alle','dal','dallo','dalla',
  'dai','dagli','dalle','nel','nello','nella','nei','negli','nelle','sul','sullo','sulla','sui','sugli','sulle',
  'col','coi','mt','ml','mq','nr','pz','cm','mm','kg','cod','n','no','rif','riferimento','odv','oda','del','spett','mod'
]);

const DOMAIN_GROUPS_FOR_MATCH = {
  toro: ['toro', 'gradino', 'pedata', 'sottogrado'],
  profilo: ['profilo', 'angolare', 'scivolo', 'prof', 'giunto', 'soglia', 'paraspigolo', 'terminale', 'bandini'],
  battiscopa: ['battiscopa', 'batt', 'btsm', 'battisc', 'zoccolino'],
  spc: ['spc', 'grit', 'lvt', 'materassino'],
  parquet: ['parquet', 'parq', 'plank', 'miniplank', 'rovere', 'teak', 'garapa', 'ipe', 'spina', 'doussie', 'iroko', 'noce', 'larice', 'faggio', 'olmo'],
  colla: ['colla', 'adesivo', 'adesivi', 'bicomponente', 'silanica'],
  primer: ['primer', 'promotore', 'barriera', 'nylon', 'polietilene', 'rasafuga']
};

export function getPrimaryMaterialCategory(text) {
  const t = String(text || '').toLowerCase().replace(/[^a-z0-9]/g, ' ');
  if (DOMAIN_GROUPS_FOR_MATCH.toro.some(w => t.includes(w))) return 'toro';
  if (DOMAIN_GROUPS_FOR_MATCH.profilo.some(w => t.includes(w))) return 'profilo';
  if (DOMAIN_GROUPS_FOR_MATCH.battiscopa.some(w => t.includes(w))) return 'battiscopa';
  if (DOMAIN_GROUPS_FOR_MATCH.colla.some(w => t.includes(w))) return 'colla';
  if (DOMAIN_GROUPS_FOR_MATCH.primer.some(w => t.includes(w))) return 'primer';
  if (DOMAIN_GROUPS_FOR_MATCH.spc.some(w => t.includes(w))) return 'spc';
  if (DOMAIN_GROUPS_FOR_MATCH.parquet.some(w => t.includes(w))) return 'parquet';
  return 'other';
}

export function isPureServiceOrNoteLine(desc, code, qty) {
  const d = String(desc || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').trim();
  if (!d) return true;
  if (qty === null || qty === undefined || qty <= 0) return true;
  if (/^(sconto|extrasconto|storno|acconto|caparra|nota|riferimento|cila|saldo)\b/i.test(d)) return true;
  if (/^(posa|installazione|montaggio|smontaggio|demolizione|ripristino|levigatura|lamatura|verniciatura|oliatura|pulizia|graffiatura|rifilo|trasporto|facchinaggio|mano d opera|manodopera|taglio|scarico|sopralluogo)\b/i.test(d)) {
    if (!d.includes('fornitura')) return true;
  }
  return false;
}

export function extractMaterialKeywords(text) {
  return String(text || '').toLowerCase()
    .replace(/[^a-z0-9]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(w => w.length >= 3 && !MATERIAL_STOP_WORDS.has(w) && isNaN(w));
}

export function isRowForeignToCommessa(r, c, allCommesse) {
  if (!r || !c) return false;
  const rowText = `${r.code || r.item_code || ''} ${r.description || ''}`.trim().toLowerCase();
  if (!rowText) return false;

  const cCode = String(c.quote_code || '').trim().toUpperCase();
  const cTokens = (c.client_name || '').toLowerCase().split(/\s+/).filter(t => t.length > 2);
  const cAliases = (c.client_aliases || []).map(a => String(a).toLowerCase());

  const matchesCurrentClient = cTokens.some(t => rowText.includes(t)) || cAliases.some(a => rowText.includes(a));
  const matchesCurrentCode = Boolean(cCode && cCode.length === 4 && rowText.includes(cCode.toLowerCase()));

  if (matchesCurrentClient || matchesCurrentCode) return false;

  if (Array.isArray(allCommesse)) {
    for (const other of allCommesse) {
      if (!other || other.id === c.id) continue;
      const oCode = String(other.quote_code || '').trim().toUpperCase();
      const oTokens = (other.client_name || '').toLowerCase().split(/\s+/).filter(t => t.length > 2);

      if (oCode && oCode.length === 4 && rowText.includes(oCode.toLowerCase())) {
        return { foreignCode: oCode, foreignClient: other.client_name };
      }
      if (oTokens.length >= 2 && oTokens.every(t => rowText.includes(t))) {
        return { foreignCode: oCode, foreignClient: other.client_name };
      }
      if (oTokens.length === 1 && oTokens[0].length >= 5 && rowText.includes(oTokens[0])) {
        return { foreignCode: oCode, foreignClient: other.client_name };
      }
    }
  }

  return false;
}

export function matchMaterialToDocRow(mat, row) {
  if (!row) return null;
  const rowDesc = String(row.description || '');
  const rowCode = String(row.code || row.item_code || '');
  if (!rowDesc && !rowCode) return null;

  if (/^riferimento a od[va]/i.test(rowDesc.trim())) return null;

  const matDesc = String(mat.description || '');
  const matCode = String(mat.item_code || '').trim().toUpperCase();
  const rCode = rowCode.trim().toUpperCase();

  if (isPureServiceOrNoteLine(matDesc, matCode, mat.qty_oc)) {
    return null;
  }

  // 1. Corrispondenza codice articolo esatto
  if (matCode && rCode && matCode === rCode && !matCode.startsWith('00000000')) {
    return { score: 100, reason: 'code_exact', row };
  }

  // 2. Corrispondenza codice articolo come sottostringa (min 5 caratteri)
  if (matCode && matCode.length >= 5 && !matCode.startsWith('00000000')) {
    if (rCode.includes(matCode) || rowDesc.toUpperCase().includes(matCode)) {
      return { score: 90, reason: 'code_substring', row };
    }
  }

  const matCat = getPrimaryMaterialCategory(`${matDesc} ${matCode}`);
  const rowCat = getPrimaryMaterialCategory(`${rowDesc} ${rowCode}`);

  // Categorie merceologiche incompatibili
  if (matCat !== 'other' && rowCat !== 'other' && matCat !== rowCat) {
    return null;
  }

  const matKw = extractMaterialKeywords(`${matDesc} ${matCode}`);
  const rowKw = extractMaterialKeywords(`${rowDesc} ${rowCode}`);
  if (matKw.length === 0 || rowKw.length === 0) return null;

  const rowKwSet = new Set(rowKw);
  const common = matKw.filter(k => rowKwSet.has(k));

  let qtyMatch = false;
  if (mat.qty_oc && row.qty) {
    const ratio = Math.max(mat.qty_oc, row.qty) / (Math.min(mat.qty_oc, row.qty) || 1);
    if (ratio <= 1.4) {
      qtyMatch = true;
    }
  }

  if (matCat !== 'other' && matCat === rowCat) {
    return { score: 85, reason: `category_${matCat}`, common, row };
  }

  if (common.length >= 2) {
    return { score: 80, reason: 'common_keywords_2plus', common, row };
  }

  if (common.length === 1 && common[0].length >= 5 && qtyMatch) {
    return { score: 70, reason: 'common_keyword_with_qty', common, row };
  }

  return null;
}

function syncMaterialsWithCommessaDocs(c, docById, allCommesse = []) {
  if (!Array.isArray(c.materials) || c.materials.length === 0) return;
  const activeLinks = (c.docs || []).filter(l => l.link_status !== 'rejected');
  const ocDocs = activeLinks.map(l => docById.get(l.doc_id)).filter(d => d && d.doc_type === 'OC');
  const ofDocs = activeLinks.map(l => docById.get(l.doc_id)).filter(d => d && d.doc_type === 'OF');
  const emDocs = activeLinks.map(l => docById.get(l.doc_id)).filter(d => d && d.doc_type === 'EM');

  // 1. Allinea le quantità vendute con l'Ordine Cliente (OC) di Giobby (quantità reale comprensiva di sfrido, colla e arrotondamenti)
  if (ocDocs.length > 0) {
    for (const m of c.materials) {
      if (m.is_excluded) continue;
      let bestOcRow = null;
      let bestScore = 0;
      for (const o of ocDocs) {
        for (const r of o.rows || []) {
          if (!r.qty || Number(r.qty) <= 0) continue;
          if (isPureServiceOrNoteLine(r.description, r.code, r.qty)) continue;
          const match = matchMaterialToDocRow(m, r);
          if (match) {
            let score = match.score;
            const commonCount = (match.common || []).length;
            score += commonCount * 25;
            const mUom = (m.uom || '').toLowerCase();
            const rUm = (r.um || '').toLowerCase();
            if (mUom && rUm && mUom === rUm) score += 30;
            if (score > bestScore) {
              bestScore = score;
              bestOcRow = r;
            }
          }
        }
      }
      if (bestOcRow && Number(bestOcRow.qty) > 0) {
        if (!m.qty_genesy && m.qty_oc && m.qty_oc !== Number(bestOcRow.qty)) {
          m.qty_genesy = m.qty_oc;
        }
        m.qty_oc = Number(bestOcRow.qty);
        if (bestOcRow.um) m.uom = String(bestOcRow.um).trim().toUpperCase();
        if (bestOcRow.code && !m.item_code) m.item_code = bestOcRow.code;
      }
    }
  }

  const activeOfSet = new Set(ofDocs.map(d => d.id));
  const activeEmSet = new Set(emDocs.map(d => d.id));

  // Pulisci subito materiali con OF o EM non più attivi
  for (const m of c.materials) {
    if (m.linked_of_id && !activeOfSet.has(m.linked_of_id)) {
      m.linked_of_id = null;
      m.qty_of = null;
      m.receipt_status = m.source_type === 'warehouse' ? 'pronto' : 'da_ordinare';
    }
    if (m.linked_em_id && !activeEmSet.has(m.linked_em_id)) {
      m.linked_em_id = null;
      m.qty_em = null;
      m.is_ready = false;
    }
  }

  if (c.no_of_needed && ofDocs.length === 0) return;
  if (ofDocs.length === 0 && emDocs.length === 0) return;

  const todayIso = new Date().toISOString().slice(0, 10);

  for (const m of c.materials) {
    if (m.is_excluded) continue;
    if (m.source_type === 'warehouse') continue;

    // Cerca se esiste un OF con una riga corrispondente a questo materiale (o usa l'OF associato manualmente)
    let matchedOf = null;
    let matchedOfRow = null;

    if (m.manual_linked_of_id && activeOfSet.has(m.manual_linked_of_id)) {
      matchedOf = ofDocs.find(o => o.id === m.manual_linked_of_id) || null;
      if (matchedOf && Array.isArray(matchedOf.rows)) {
        for (const r of matchedOf.rows) {
          const match = matchMaterialToDocRow(m, r);
          if (match) {
            matchedOfRow = r;
            break;
          }
        }
      }
    } else {
      for (const o of ofDocs) {
        if (Array.isArray(o.rows) && o.rows.length > 0) {
          for (const r of o.rows) {
            const match = matchMaterialToDocRow(m, r);
            if (match) {
              matchedOf = o;
              matchedOfRow = r;
              break;
            }
          }
        }
        if (matchedOf) break;
      }
    }

    // Se nessun OF ha una riga corrispondente, l'articolo non è ordinato
    if (!matchedOf) {
      m.linked_of_id = null;
      m.qty_of = null;
      m.linked_em_id = null;
      m.qty_em = null;
      m.is_ready = false;
      m.physical_verified = false;
      m.source_type = 'to_order';
      m.receipt_status = 'da_ordinare';
      continue;
    }

    // Materiale effettivamente ordinato nell'OF trovato
    m.source_type = 'purchase';
    m.linked_of_id = matchedOf.id;
    m.qty_of = (matchedOfRow && matchedOfRow.qty) ? Number(matchedOfRow.qty) : (m.qty_oc || null);

    // Cerca se esiste un'EM corrispondente per questo specifico materiale
    let matchedEm = null;
    let matchedEmRow = null;

    for (const e of emDocs) {
      if (Array.isArray(e.rows) && e.rows.length > 0) {
        for (const er of e.rows) {
          if (isRowForeignToCommessa(er, c, allCommesse)) continue;
          const match = matchMaterialToDocRow(m, er);
          if (match) {
            matchedEm = e;
            matchedEmRow = er;
            break;
          }
        }
      } else {
        // EM senza righe di dettaglio: valida solo se proviene dallo stesso fornitore dell'OF associato
        const ofSupp = (matchedOf.contact_name || '').toLowerCase();
        const emSupp = (e.contact_name || '').toLowerCase();
        if (ofSupp && emSupp && (ofSupp === emSupp || ofSupp.includes(emSupp) || emSupp.includes(ofSupp))) {
          matchedEm = e;
        }
      }
      if (matchedEm) break;
    }

    const ofIsGoodReceived = matchedOf.doc_status === 'GOOD_RECEIVED' || Boolean(matchedOf.actual_receipt_date);

    if (matchedEm || ofIsGoodReceived) {
      m.linked_em_id = matchedEm ? matchedEm.id : null;
      m.qty_em = (matchedEmRow && matchedEmRow.qty) ? Number(matchedEmRow.qty) : (m.qty_of ?? m.qty_oc);
      m.is_ready = true;
      m.physical_verified = true;
      m.receipt_status = 'pronto';
    } else {
      m.linked_em_id = null;
      m.qty_em = null;
      const isDelayed = matchedOf.expected_date && String(matchedOf.expected_date).slice(0, 10) < todayIso;
      m.receipt_status = isDelayed ? 'in_ritardo' : 'in_attesa';
      m.is_ready = false;
    }
  }
}

export function matchGiobbyDocsToCommesse(commesse, giobbyDocs) {
  // Mappe frequenze per calcolo univocità
  const codeCounts = new Map();
  const nameCounts = new Map();
  const streetCounts = new Map();
  const allKnownCodes = new Set();

  for (const c of commesse) {
    const code = String(c.quote_code || '').trim().toUpperCase();
    if (code) {
      codeCounts.set(code, (codeCounts.get(code) || 0) + 1);
      allKnownCodes.add(code);
    }

    const { firstLast } = extractClientNameVariants(c.client_name);
    for (const f of firstLast) {
      nameCounts.set(f.phrase, (nameCounts.get(f.phrase) || 0) + 1);
    }
    const streets = extractStreetPhrases(c);
    for (const s of streets) {
      streetCounts.set(s.phrase, (streetCounts.get(s.phrase) || 0) + 1);
    }
  }

  const docById = new Map(giobbyDocs.map(d => [d.id, d]));
  const ocByGiobbyId = new Map(giobbyDocs.filter(d => d.doc_type === 'OC').map(d => [`${d.sede_code || 'romagna'}:${d.giobby_id}`, d]));

  // Resetta i collegamenti calcolati automaticamente per ri-valutarli con le regole aggiornate,
  // preservando RIGOROSAMENTE i collegamenti manuali dell'utente e i documenti rifiutati.
  // ELIMINA tassativamente qualsiasi collegamento cross-sede (es. documento Romagna su commessa Bologna o viceversa).
  for (const c of commesse) {
    const cSede = c.sede_code || 'romagna';
    if (Array.isArray(c.docs)) {
      c.docs = c.docs.filter(l => {
        if (!l) return false;
        const linkedDoc = docById.get(l.doc_id);
        if (linkedDoc && (linkedDoc.sede_code || 'romagna') !== cSede) {
          return false; // Isolamento ferreo sedi
        }
        return l.link_source === 'manual' || l.link_status === 'rejected';
      });
    }
  }

  // Mappa documenti già attivamente associati (manuali) e rifiutati
  const activeDocToCommessa = new Map();
  const rejectedPairs = new Set();
  for (const c of commesse) {
    for (const l of c.docs || []) {
      if (l.link_status === 'rejected') {
        rejectedPairs.add(`${c.id}::${l.doc_id}`);
      } else if (l.link_source === 'manual') {
        activeDocToCommessa.set(l.doc_id, c.id);
      }
    }
    for (const rId of c.rejected_doc_ids || []) {
      rejectedPairs.add(`${c.id}::${rId}`);
    }
    for (const dId of c.dismissed_suggested_doc_ids || []) {
      rejectedPairs.add(`${c.id}::${dId}`);
    }
  }

  let autoLinked = 0;
  let ambiguousBlocked = 0;
  const isHistory = c => c?.operational_status === 'history' || c?.manual_operational_status === 'history';
  const isSedeCompatible = (c, doc) => {
    const cSede = c?.sede_code || 'romagna';
    const dSede = doc?.sede_code || 'romagna';
    if (cSede === dSede) return true;
    // Le commesse con prefisso BO- gestite su Giobby Romagna vanno trattate come Parquet Romagna
    return dSede === 'romagna' && /\bBO-/i.test(String(doc?.reference || ''));
  };

  // 1. Priorità 1: OC via genesy_giobby_doc_id (con validazione di coerenza per prevenire dati errati in Genesy)
  for (const c of commesse) {
    if (isHistory(c)) continue;
    if (!c.genesy_giobby_doc_id) continue;
    const commessaSede = c.sede_code || 'romagna';
    const oc =
      ocByGiobbyId.get(`${commessaSede}:${String(c.genesy_giobby_doc_id)}`) ||
      ocByGiobbyId.get(`romagna:${String(c.genesy_giobby_doc_id)}`);
    if (!oc) continue;
    if (!isSedeCompatible(c, oc)) continue;
    if (activeDocToCommessa.has(oc.id) || rejectedPairs.has(`${c.id}::${oc.id}`)) continue;
    if (hasDifferentCommessaCode(c, oc, allKnownCodes)) continue;

    // Controllo di coerenza: verifica che l'OC corrisponda effettivamente a questa commessa
    const ocRefNorm = normalizeText(`${oc.reference || ''} ${oc.contact_name || ''}`);
    const code = String(c.quote_code || '').trim().toLowerCase();
    const codeMatches = Boolean(code && hasToken(ocRefNorm, code));
    const aliases = (c.client_aliases && c.client_aliases.length ? c.client_aliases : [c.client_name])
      .map(normalizeText)
      .filter(a => a && a.length >= 3);
    const nameMatches = aliases.some(a => ocRefNorm.includes(a));

    if (!codeMatches && !nameMatches) {
      continue;
    }

    if (!Array.isArray(c.docs)) c.docs = [];
    c.docs.push({ doc_id: oc.id, link_source: 'auto_giobby_id', link_status: 'active', match_confidence: 100 });
    activeDocToCommessa.set(oc.id, c.id);
    autoLinked++;
  }

  // 2. Priorità 2: matching tramite Riferimento con codice preventivo Genesy
  for (const doc of giobbyDocs) {
    if (activeDocToCommessa.has(doc.id)) continue;
    const docSede = doc.sede_code || 'romagna';
    // FTV check relaxed for 100% match
    const refRaw = `${doc.reference || ''} ${doc.contact_name || ''}`;
    const refNorm = normalizeText(refRaw);
    if (!refNorm) continue;

    const candidates = [];
    for (const c of commesse) {
      if (isHistory(c)) continue;
      if (!isSedeCompatible(c, doc)) continue;
      if (rejectedPairs.has(`${c.id}::${doc.id}`)) continue;
      if (!isDocDateValid(doc, getCommessaMinDocDate(c, docById))) continue;
      if (hasDifferentCommessaCode(c, doc, allKnownCodes)) continue;
      const code = String(c.quote_code || '').trim().toLowerCase();
      if (!code || !hasToken(refNorm, code)) continue;

      const isCodeUnique = (codeCounts.get(code.toUpperCase()) || 0) === 1;
      const refClean = c.genesy_reference ? c.genesy_reference.replace(new RegExp(code, 'gi'), '').trim() : '';
      const aliases = [
        ...(c.client_aliases && c.client_aliases.length ? c.client_aliases : [c.client_name]),
        refClean
      ]
        .map(normalizeText)
        .filter(a => a && a.length >= 3);

      const nameMatches = aliases.some(a => refNorm.includes(a));
      if (nameMatches) {
        candidates.push({ c, confidence: 100 });
      } else if (isCodeUnique) {
        candidates.push({ c, confidence: 95 });
      }
    }

    const docCodes = extractDocCommessaCodes(doc, allKnownCodes);
    const areDistinctExplicitCodes = candidates.length > 1 &&
      candidates.every(cand => {
        const cCode = String(cand.c.quote_code || '').trim().toUpperCase();
        return cCode && docCodes.includes(cCode);
      }) &&
      new Set(candidates.map(cand => String(cand.c.quote_code).toUpperCase())).size === candidates.length;

    if (candidates.length === 1 || areDistinctExplicitCodes) {
      for (const cand of candidates) {
        const target = cand.c;
        if (!Array.isArray(target.docs)) target.docs = [];
        if (!target.docs.some(d => d.doc_id === doc.id)) {
          target.docs.push({ doc_id: doc.id, link_source: 'auto_ref', link_status: 'active', match_confidence: cand.confidence });
          autoLinked++;
        }
      }
      activeDocToCommessa.set(doc.id, candidates[0].c.id);
    } else if (candidates.length > 1) {
      // Se c'è solo un candidato attivo/aperto mentre gli altri sono già chiusi in storico con i loro documenti, assegna a quello aperto
      const activeCandidates = candidates.filter(cand => cand.c.operational_status !== 'history');
      if (activeCandidates.length === 1) {
        const target = activeCandidates[0].c;
        if (!Array.isArray(target.docs)) target.docs = [];
        if (!target.docs.some(d => d.doc_id === doc.id)) {
          target.docs.push({ doc_id: doc.id, link_source: 'auto_ref', link_status: 'active', match_confidence: activeCandidates[0].confidence });
          autoLinked++;
        }
        activeDocToCommessa.set(doc.id, target.id);
      } else {
        ambiguousBlocked++;
      }
    }
  }

  // 2.2 Priorità dedicata per Entrate Merci (EM) collegate agli Ordini Fornitore (OF / ODA):
  // In Giobby, un'Entrata Merci generata da un OF riporta nelle righe 'Riferimento a ODA N. <numero>'.
  // Se quell'OF appartiene a una commessa, colleghiamo l'EM alla commessa corrispondente.
  const ofMap = new Map();
  for (const c of commesse) {
    for (const l of c.docs || []) {
      const doc = docById.get(l.doc_id);
      if (doc && doc.doc_type === 'OF') {
        const num = String(doc.doc_number || '').trim();
        const supp = normalizeText(doc.contact_name);
        const cSede = c.sede_code || 'romagna';
        const key = `${cSede}::${num}::${supp}`;
        if (!ofMap.has(key)) ofMap.set(key, []);
        ofMap.get(key).push({ c, doc });
      }
    }
  }

  for (const doc of giobbyDocs) {
    if (doc.doc_type !== 'EM') continue;
    if (activeDocToCommessa.has(doc.id)) continue;
    const docSede = doc.sede_code || 'romagna';
    const supp = normalizeText(doc.contact_name);
    const odaNumbers = new Set();
    for (const r of doc.rows || []) {
      const m = (r.description || '').match(/ODA\s+N?\.?\s*(\d+)/i);
      if (m) odaNumbers.add(m[1]);
    }
    if (odaNumbers.size === 0) continue;

    for (const odaNum of odaNumbers) {
      let rawMatches = ofMap.get(`${docSede}::${odaNum}::${supp}`) || [];
      if (rawMatches.length === 0) {
        const prefix = `${docSede}::${odaNum}::`;
        for (const [k, v] of ofMap.entries()) {
          if (k.startsWith(prefix)) {
            for (const item of v) {
              const itemSupp = normalizeText(item.doc.contact_name);
              const suppMatches = !supp || !itemSupp || supp.includes(itemSupp) || itemSupp.includes(supp);
              if (suppMatches) rawMatches.push(item);
            }
          }
        }
      }

      // Valida coerenza temporale: l'EM deve essere successiva all'OF e non oltre 180 giorni
      // (impedisce il falso abbinamento tra ODA con lo stesso numero ma di anni diversi, es. 2025 vs 2026)
      const validMatches = rawMatches.filter(item => {
        if (!item.doc.doc_date || !doc.doc_date) return true;
        if (doc.doc_date < item.doc.doc_date) return false;
        const diffMs = new Date(doc.doc_date) - new Date(item.doc.doc_date);
        const diffDays = diffMs / (1000 * 60 * 60 * 24);
        return diffDays >= 0 && diffDays <= 180;
      });

      const matches = validMatches.length === 1 ? validMatches : [];

      for (const m of matches) {
        if (isHistory(m.c)) continue;
        if (rejectedPairs.has(`${m.c.id}::${doc.id}`)) continue;
        if (hasDifferentCommessaCode(m.c, doc, allKnownCodes)) continue;
        if (!Array.isArray(m.c.docs)) m.c.docs = [];
        if (!m.c.docs.some(d => d.doc_id === doc.id)) {
          m.c.docs.push({
            doc_id: doc.id,
            link_source: 'auto_of_oda',
            link_status: 'active',
            match_confidence: 100,
            match_reason: `Entrata Merci per ODA N. ${odaNum}`
          });
          autoLinked++;
        }
        activeDocToCommessa.set(doc.id, m.c.id);
      }
    }
  }

  // 2.5 Priorità dedicata per Fatture di Saldo Giobby (FTV con voce INTSAL):
  // Se una fattura di saldo non ha codici commessa in conflitto e corrisponde univocamente al cliente/ragione sociale,
  // associala direttamente così da consentire l'archiviazione automatica in Storico.
  for (const doc of giobbyDocs) {
    if (activeDocToCommessa.has(doc.id)) continue;
    if (doc.doc_type !== 'FTV' || !doc.has_intsal) continue;
    const docSede = doc.sede_code || 'romagna';

    const candidates = [];
    const normDocContact = normalizeText(doc.contact_name);
    for (const c of commesse) {
      if (isHistory(c)) continue;
      if (!isSedeCompatible(c, doc)) continue;
      if (rejectedPairs.has(`${c.id}::${doc.id}`)) continue;
      if (!isDocDateValid(doc, getCommessaMinDocDate(c, docById))) continue;
      if (hasDifferentCommessaCode(c, doc, allKnownCodes)) continue;

      const normClient = normalizeText(c.client_name);
      if (!normDocContact || !normClient) continue;

      if (normDocContact === normClient ||
          (normDocContact.length >= 6 && normClient === normDocContact) ||
          (normDocContact.length >= 8 && normClient.includes(normDocContact)) ||
          (normClient.length >= 8 && normDocContact.includes(normClient))) {
        candidates.push(c);
      }
    }

    if (candidates.length === 1) {
      const target = candidates[0];
      if (!Array.isArray(target.docs)) target.docs = [];
      target.docs.push({
        doc_id: doc.id,
        link_source: 'auto_ftv_intsal',
        link_status: 'active',
        match_confidence: 95,
        match_reason: 'Fattura Saldo INTSAL'
      });
      activeDocToCommessa.set(doc.id, target.id);
      autoLinked++;
    }
  }

  // 3. Priorità 3: Associazione automatica per Indirizzo Cantiere / Nome / Articolo+Q.tà ad alta affidabilità (score >= 80% univoco)
  for (const doc of giobbyDocs) {
    if (activeDocToCommessa.has(doc.id)) continue;
    const docSede = doc.sede_code || 'romagna';
    // FTV check relaxed for 100% match

    const candidates = [];
    for (const c of commesse) {
      if (isHistory(c)) continue;
      if (!isSedeCompatible(c, doc)) continue;
      if (rejectedPairs.has(`${c.id}::${doc.id}`)) continue;
      const minDate = getCommessaMinDocDate(c, docById);
      const res = evaluatePairConfidence(c, doc, codeCounts, nameCounts, streetCounts, { minDate, allKnownCodes });
      if (res && res.score >= 80) {
        candidates.push({ c, ...res });
      }
    }

    candidates.sort((a, b) => b.score - a.score);

    if (candidates.length > 0) {
      const top = candidates[0];
      const isUnambiguous = candidates.length === 1 || (candidates[1] && (top.score - candidates[1].score >= 10));

      // Auto-collegamento consentito SOLO se c'è riscontro nominale (Nome+Cognome o Indirizzo+Nome)
      const hasNameVerification = top.match_type === 'full' || (top.match_type === 'address' && top.match_label.includes('Cognome'));
      if (isUnambiguous && hasNameVerification) {
        if (!Array.isArray(top.c.docs)) top.c.docs = [];
        top.c.docs.push({
          doc_id: doc.id,
          link_source: 'auto_score',
          link_status: 'active',
          match_confidence: top.score,
          match_reason: top.match_label
        });
        activeDocToCommessa.set(doc.id, top.c.id);
        autoLinked++;
      } else {
        ambiguousBlocked++;
      }
    }
  }

  // 3.5 Priorità 3.5: Auto-collegamento tassativo per tutti i documenti con 100% di corrispondenza
  for (const doc of giobbyDocs) {
    if (activeDocToCommessa.has(doc.id)) continue;
    const docSede = doc.sede_code || 'romagna';
    const docText = `${doc.reference || ''} ${doc.contact_name || ''} ${doc.dest_company || ''} ${doc.dest_address || ''}`.toLowerCase();
    const candidates = [];
    for (const c of commesse) {
      if (isHistory(c)) continue;
      if (!isSedeCompatible(c, doc)) continue;
      if (rejectedPairs.has(`${c.id}::${doc.id}`)) continue;
      if (!isDocDateValid(doc, getCommessaMinDocDate(c, docById))) continue;
      if (hasDifferentCommessaCode(c, doc, allKnownCodes)) continue;
      const code = String(c.quote_code || '').trim().toLowerCase();
      const clientFirstWord = String(c.client_name || '').trim().split(/\s+/)[0]?.toLowerCase();
      if (code && !docText.includes(code) && clientFirstWord && !docText.includes(clientFirstWord)) {
        continue;
      }
      const minDate = getCommessaMinDocDate(c, docById);
      const res = evaluatePairConfidence(c, doc, codeCounts, nameCounts, streetCounts, { minDate, allKnownCodes });
      if (res && res.score >= 100) {
        candidates.push({ c, ...res });
      }
    }
    if (candidates.length === 1) {
      const target = candidates[0].c;
      if (!Array.isArray(target.docs)) target.docs = [];
      if (!target.docs.some(d => d.doc_id === doc.id)) {
        target.docs.push({
          doc_id: doc.id,
          link_source: 'auto_100',
          link_status: 'active',
          match_confidence: 100,
          match_reason: candidates[0].match_label || 'Corrispondenza 100%'
        });
        autoLinked++;
      }
      activeDocToCommessa.set(doc.id, target.id);
    } else if (candidates.length > 1) {
      const activeCandidates = candidates.filter(cand => cand.c.operational_status !== 'history');
      if (activeCandidates.length === 1) {
        const target = activeCandidates[0].c;
        if (!Array.isArray(target.docs)) target.docs = [];
        if (!target.docs.some(d => d.doc_id === doc.id)) {
          target.docs.push({
            doc_id: doc.id,
            link_source: 'auto_100',
            link_status: 'active',
            match_confidence: 100,
            match_reason: activeCandidates[0].match_label || 'Corrispondenza 100% univoca su commessa aperta'
          });
          autoLinked++;
        }
        activeDocToCommessa.set(doc.id, target.id);
      }
    }
  }

  // 4. Aggiorna stato operativo e materiali sincronizzati con documenti OF/EM/DDT/FTV
  for (const c of commesse) {
    const activeLinks = (c.docs || []).filter(l => l.link_status !== 'rejected');
    const ocDocs = activeLinks.map(l => docById.get(l.doc_id)).filter(d => d && d.doc_type === 'OC');
    const ddtDocs = activeLinks.map(l => docById.get(l.doc_id)).filter(d => d && d.doc_type === 'DDT');
    const isDup = (codeCounts.get(String(c.quote_code || '').toUpperCase()) || 0) > 1;

    // Sincronizza materiali con gli OF ed EM collegati
    syncMaterialsWithCommessaDocs(c, docById, commesse);

    const ftvDocs = (c.docs || []).map(l => docById.get(l.doc_id)).filter(Boolean).filter(d => d.doc_type === 'FTV');
    const hasIntsalFtv = ftvDocs.some(f => f.has_intsal);

    // REGOLA ASSOLUTA: se risulta fattura di saldo INTSAL, la commessa deve essere SEMPRE spostata in Storico
    if (hasIntsalFtv) {
      c.operational_status = 'history';
      c.manual_operational_status = 'history';
      c.association_status = activeLinks.some(l => l.link_source === 'manual') ? 'manual_ok' : 'auto_ok';
      c.queue_reason = null;
      continue;
    }

    // Se la commessa è già in storico (manualmente o da stato pregresso senza INTSAL), preservala sempre
    if (c.manual_operational_status === 'history' || c.operational_status === 'history') {
      c.operational_status = 'history';
      c.manual_operational_status = 'history';
      c.association_status = activeLinks.some(l => l.link_source === 'manual') ? 'manual_ok' : 'auto_ok';
      c.queue_reason = null;
      continue;
    }

    // Se l'utente ha forzato manualmente lo stato della commessa (es. 'active'), preservalo
    if (c.manual_operational_status) {
      c.operational_status = c.manual_operational_status;
      continue;
    }

    // Regola Completamento -> Spostamento in Storico:
    // a) Presenza di Fattura di Saldo Giobby (FTV con voce INTSAL / saldo finale);
    // b) Presenza di DDT con stato INVOICED (DDT già fatturato / consegna conclusa);
    // c) Presenza di OC con consegna/evasione completa (GOOD_DELIVERY, COMPLETED_ORDER, INVOICED, CLOSED);
    // d) Presenza di DDT di uscita con OC che non sia in consegna parziale (GOOD_PARTIAL_DELIVERY).
    const hasCompleteDdt =
      hasIntsalFtv ||
      ddtDocs.some(dt => String(dt.doc_status || '').toUpperCase() === 'INVOICED') ||
      ocDocs.some(oc => ['GOOD_DELIVERY', 'COMPLETED_ORDER', 'INVOICED', 'PROCESSED', 'CLOSED', 'COMPLETED'].includes(String(oc.doc_status || '').toUpperCase())) ||
      (ddtDocs.length > 0 && !ocDocs.some(oc => String(oc.doc_status || '').toUpperCase() === 'GOOD_PARTIAL_DELIVERY'));

    if (hasCompleteDdt) {
      c.operational_status = 'history';
      c.association_status = activeLinks.some(l => l.link_source === 'manual') ? 'manual_ok' : 'auto_ok';
      c.queue_reason = null;
    } else if (ocDocs.length === 0 && ddtDocs.length === 0 && ftvDocs.length === 0) {
      c.operational_status = 'to_verify';
      c.association_status = isDup ? 'ambiguous' : 'missing_giobby';
      if (!c.queue_reason) {
        c.queue_reason = isDup
          ? `Codice ${c.quote_code} duplicato e nessun OC/DDT abbinato con certezza.`
          : `Nessun OC Giobby abbinato per ${c.quote_code}.`;
      }
    } else {
      c.operational_status = 'active';
      c.association_status = activeLinks.some(l => l.link_source === 'manual') ? 'manual_ok' : 'auto_ok';
      c.queue_reason = null;
    }
  }

  // 5. Proposte di associazione con % di corrispondenza per i documenti rimanenti
  const unlinkedDocs = giobbyDocs.filter(d => !activeDocToCommessa.has(d.id));
  let totalProposedCommesse = 0;

  for (const c of commesse) {
    c.suggested_docs = [];
    if (isHistory(c)) continue;

    const linkedDocIds = new Set((c.docs || []).map(l => l.doc_id));
    const minDate = getCommessaMinDocDate(c, docById);
    const suggestions = [];

    for (const doc of unlinkedDocs) {
      if (!isSedeCompatible(c, doc)) continue;
      if (linkedDocIds.has(doc.id)) continue;
      if (rejectedPairs.has(`${c.id}::${doc.id}`)) continue;

      const res = evaluatePairConfidence(c, doc, codeCounts, nameCounts, streetCounts, { minDate, allKnownCodes });
      if (!res) continue;

      suggestions.push({
        doc_id: doc.id,
        doc_number: doc.doc_number,
        doc_type: doc.doc_type,
        doc_date: doc.doc_date,
        contact_name: doc.contact_name,
        reference: doc.reference,
        dest_address: doc.dest_address,
        dest_city: doc.dest_city,
        has_intsal: Boolean(doc.has_intsal),
        intsal_desc: doc.intsal_desc || '',
        match_confidence: res.score,
        match_type: res.match_type,
        match_label: res.match_label,
        matched_word: res.matched_word,
        expected_date: doc.expected_date || null
      });
    }

    // Ordina prima per Fatture di Saldo, poi per % di corrispondenza decrescente, poi per data
    suggestions.sort((a, b) => {
      if (Boolean(b.has_intsal) !== Boolean(a.has_intsal)) {
        return (b.has_intsal ? 1 : 0) - (a.has_intsal ? 1 : 0);
      }
      if ((b.match_confidence || 0) !== (a.match_confidence || 0)) {
        return (b.match_confidence || 0) - (a.match_confidence || 0);
      }
      return (b.doc_date || '').localeCompare(a.doc_date || '');
    });

    c.suggested_docs = suggestions.slice(0, 30);
    if (c.suggested_docs.length > 0) totalProposedCommesse++;
  }

  const byType = { OC: 0, OF: 0, EM: 0, DDT: 0, FTV: 0 };
  for (const d of giobbyDocs) {
    if (d?.doc_type && byType[d.doc_type] !== undefined) byType[d.doc_type]++;
  }

  return {
    auto_linked: autoLinked,
    ambiguous_blocked: ambiguousBlocked,
    total_giobby_docs: giobbyDocs.length,
    total_proposed_commesse: totalProposedCommesse,
    by_type: byType
  };
}

// ============================================================================
// VALORIZZAZIONE AUTOMATICA MAGAZZINO DA FATTURE D'ACQUISTO GIOBBY (FTA)
// ============================================================================

const _purchaseInvoiceDetailCache = new Map();

/**
 * Scarica l'elenco delle fatture di acquisto da Giobby e recupera i dettagli delle righe
 */
export async function fetchGiobbyPurchaseInvoices(env, options = {}) {
  const auth = await authenticateGiobby(env, options.sedeCode || 'romagna');
  const maxInvoices = Number(options.maxInvoices) || 1000;
  const targetSuppliers = options.targetSuppliers ? new Set(Array.from(options.targetSuppliers).map(s => normalizeText(s))) : null;

  const headers = [];
  const pageSize = 100;
  for (let offset = 0; offset < maxInvoices; offset += pageSize) {
    const url = `${auth.apiUrl}purchases/invoices?offset=${offset}&maxResults=${pageSize}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Giobby-Realm': 'api-server'
      }
    });
    if (!res.ok) {
      console.warn(`Giobby purchases/invoices HTTP ${res.status}`);
      break;
    }
    const data = await res.json();
    const batch = Array.isArray(data) ? data : (data.documentsHeaders || data.documents || []);
    if (batch.length === 0) break;
    headers.push(...batch);
    if (batch.length < pageSize) break;
  }

  // Filtra per fornitore se specificato
  const relevantHeaders = headers.filter(h => {
    if (!targetSuppliers || targetSuppliers.size === 0) return true;
    const suppNorm = normalizeText(h.companyName);
    for (const ts of targetSuppliers) {
      if (ts.length >= 4 && (suppNorm.includes(ts) || ts.includes(suppNorm))) return true;
    }
    return false;
  });

  // Fetch dettagli righe a blocchi
  const invoicesWithRows = [];
  const chunkSize = 15;
  for (let i = 0; i < relevantHeaders.length; i += chunkSize) {
    const chunk = relevantHeaders.slice(i, i + chunkSize);
    const details = await Promise.all(
      chunk.map(async h => {
        const id = String(h.id);
        if (_purchaseInvoiceDetailCache.has(id)) {
          return _purchaseInvoiceDetailCache.get(id);
        }
        try {
          const detRes = await fetch(`${auth.apiUrl}purchases/${id}/invoices`, {
            headers: {
              Authorization: `Bearer ${auth.accessToken}`,
              'X-Giobby-Realm': 'api-server'
            }
          });
          if (!detRes.ok) return null;
          const detJson = await detRes.json();
          const doc = detJson.document || detJson;
          if (!doc) return null;

          // Normalizza righe ed estrae sconti progressivi / righe di correzione
          const rawRows = Array.isArray(doc.rows) ? doc.rows : [];
          const parsedRows = [];
          let currentDdtRef = '';
          let currentClientRef = '';
          let currentNotesRef = [];

          for (let rIdx = 0; rIdx < rawRows.length; rIdx++) {
            const r = rawRows[rIdx];
            const desc = String(r.description || '').trim();
            if (!desc) continue;
            // Salta righe tecniche
            if (/^riga di diff|^header disc|^trasporto/i.test(desc)) continue;
            if (/^sconto\/maggiorazione/i.test(desc)) continue;

            const basePrice = r.price !== null && r.price !== undefined ? Number(r.price) : 0;
            const rawQty = r.quantity !== null && r.quantity !== undefined ? Number(r.quantity) : null;

            // Rileva righe di testata/commento raggruppate (tipiche di fatture riepilogative come Spada e Gardini o Ravaioli)
            // Es. "D.d.T. N. 852 15.10.2026", "RIF. ANDREA MONTANARI / Y2K6 / VALE", "RIF. RAFFAELLA PANZAVOLTA"
            const isRefText = /^d\.d\.t\.|^rif\.|^ordine\s+cl|^commessa|^\*|ritiro/i.test(desc);
            if ((basePrice === 0 || Number.isNaN(basePrice)) && (!rawQty || rawQty === 0 || rawQty === 1 || isRefText)) {
              if (/d\.d\.t\./i.test(desc)) {
                currentDdtRef = desc;
                currentClientRef = '';
                currentNotesRef = [];
              } else if (/rif\.|ordine\s+cl/i.test(desc)) {
                currentClientRef = desc;
              } else if (!/^contributo|^spese/i.test(desc)) {
                currentNotesRef.push(desc);
              }
              continue;
            }

            let netPrice = basePrice;
            const dsc1 = Number(r.dsc1) || 0;
            const dsc2 = Number(r.dsc2) || 0;
            if (dsc1) netPrice = netPrice * (1 - dsc1 / 100);
            if (dsc2) netPrice = netPrice * (1 - dsc2 / 100);

            // Verifica se la riga successiva è uno sconto assoluto associato
            const nextR = rawRows[rIdx + 1];
            let absDiscount = 0;
            if (nextR && /^sconto\/maggiorazione/i.test(nextR.description || '')) {
              absDiscount = Number(nextR.price) || 0;
              netPrice += absDiscount; // absDiscount è negativo (es. -74.80)
            }

            const explicitRef = String(r.saleorderref || r.materialmovementref || r.note || '').trim();
            const combinedRef = [explicitRef, currentDdtRef, currentClientRef, currentNotesRef.join(' ')].filter(Boolean).join(' | ');

            parsedRows.push({
              pos: r.idPos || rIdx + 1,
              code: String(r.idMaterial || '').trim(),
              description: desc,
              quantity: rawQty,
              uom: String(r.um || '').trim().toUpperCase(),
              list_price: basePrice,
              discount_pct: dsc1 || (basePrice > 0 && absDiscount < 0 ? Math.round((Math.abs(absDiscount) / basePrice) * 10000) / 100 : 0),
              unit_price: Math.max(0, Math.round(netPrice * 10000) / 10000),
              raw_ref: combinedRef,
              ddt_ref: currentDdtRef,
              client_ref: currentClientRef
            });
          }

          // Se nel documento ci sono riferimenti cliente/DDT globali (es. RIF. RAFFAELLA PANZAVOLTA a fine documento)
          // propagali anche alle righe articolo precedenti che non avevano un riferimento diretto
          const docClientRefs = rawRows
            .filter(r => (Number(r.price) || 0) === 0 && /rif\.|commessa|ordine\s+cl/i.test(r.description || ''))
            .map(r => String(r.description || '').trim())
            .filter(Boolean);
          const docDdtRefs = rawRows
            .filter(r => (Number(r.price) || 0) === 0 && /d\.d\.t\./i.test(r.description || ''))
            .map(r => String(r.description || '').trim())
            .filter(Boolean);

          if (docClientRefs.length > 0 || docDdtRefs.length > 0) {
            const combinedClient = docClientRefs.join(' | ');
            const combinedDdt = docDdtRefs.join(' | ');
            for (const pr of parsedRows) {
              if (!pr.client_ref && combinedClient) {
                pr.client_ref = combinedClient;
                pr.raw_ref = [pr.raw_ref, combinedClient].filter(Boolean).join(' | ');
              }
              if (!pr.ddt_ref && combinedDdt) {
                pr.ddt_ref = combinedDdt;
                pr.raw_ref = [pr.raw_ref, combinedDdt].filter(Boolean).join(' | ');
              }
            }
          }

          const invDateIso = toIsoDate(doc.docDate);
          const combinedDocRef = [
            String(doc.reference || h.reference || '').trim(),
            docClientRefs.join(' '),
            docDdtRefs.join(' ')
          ].filter(Boolean).join(' | ');

          const fullInv = {
            id: String(doc.id || h.id),
            doc_number: String(doc.docNumber || h.docNumber || '').trim(),
            doc_date: invDateIso,
            company_name: String(doc.companyName || h.companyName || '').trim(),
            reference: combinedDocRef,
            note: String(doc.note || h.note || '').trim(),
            doc_description: String(doc.docDescription || h.docDescription || '').trim(),
            total_amount: Number(doc.totalAmount || h.totalAmount) || 0,
            rows: parsedRows
          };
          _purchaseInvoiceDetailCache.set(id, fullInv);
          return fullInv;
        } catch (_) {
          return null;
        }
      })
    );
    for (const d of details) {
      if (d) invoicesWithRows.push(d);
    }
  }

  return invoicesWithRows;
}

/**
 * Recupera una singola fattura di acquisto (con righe e link Giobby) dato numero, data e fornitore.
 */
export async function fetchGiobbyPurchaseInvoiceByNumber(env, { invoiceNumber = '', invoiceDate = '', supplier = '' } = {}) {
  const numTarget = String(invoiceNumber || '').trim().toLowerCase();
  if (!numTarget) return { ok: false, error: 'Numero fattura mancante.' };
  const dateTarget = String(invoiceDate || '').slice(0, 10);
  const suppTarget = normalizeText(supplier);

  const matchesHeader = (docNum, docDate, compName) => {
    const n = String(docNum || '').trim().toLowerCase();
    if (!n || (n !== numTarget && !n.includes(numTarget) && !numTarget.includes(n))) return false;
    if (dateTarget && docDate && String(docDate).slice(0, 10) !== dateTarget) return false;
    if (suppTarget && suppTarget.length >= 4) {
      const sn = normalizeText(compName);
      if (sn && !sn.includes(suppTarget) && !suppTarget.includes(sn)) return false;
    }
    return true;
  };

  for (const cached of _purchaseInvoiceDetailCache.values()) {
    if (matchesHeader(cached.doc_number, cached.doc_date, cached.company_name)) {
      return {
        ok: true,
        giobby_url: `https://app.giobby.com/Giobby00554/company/Invoice.xhtml?iddocumenttype=8&id=${encodeURIComponent(cached.id)}&ftrID=v_inv_2_v`,
        invoice: cached
      };
    }
  }

  const auth = await authenticateGiobby(env, 'romagna');
  const pageSize = 100;
  let matchedHeader = null;
  for (let offset = 0; offset < 1200; offset += pageSize) {
    const url = `${auth.apiUrl}purchases/invoices?offset=${offset}&maxResults=${pageSize}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Giobby-Realm': 'api-server'
      }
    });
    if (!res.ok) break;
    const data = await res.json();
    const batch = Array.isArray(data) ? data : (data.documentsHeaders || data.documents || []);
    if (batch.length === 0) break;

    matchedHeader = batch.find(h => matchesHeader(h.docNumber, toIsoDate(h.docDate), h.companyName))
      || batch.find(h => String(h.docNumber || '').trim().toLowerCase() === numTarget);
    if (matchedHeader) break;
    if (batch.length < pageSize) break;
  }

  if (!matchedHeader) {
    return { ok: false, error: `Fattura di acquisto N. ${invoiceNumber} non trovata su Giobby.` };
  }

  const id = String(matchedHeader.id);
  const detRes = await fetch(`${auth.apiUrl}purchases/${id}/invoices`, {
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      'X-Giobby-Realm': 'api-server'
    }
  });
  if (!detRes.ok) {
    return { ok: false, error: `Impossibile aprire il dettaglio fattura su Giobby (HTTP ${detRes.status}).` };
  }
  const detJson = await detRes.json();
  const doc = detJson.document || detJson;
  const rawRows = Array.isArray(doc?.rows) ? doc.rows : [];
  const rows = rawRows
    .map(r => {
      const desc = String(r.description || '').trim();
      const qty = r.quantity !== null && r.quantity !== undefined ? Number(r.quantity) : null;
      const price = r.price !== null && r.price !== undefined ? Number(r.price) : null;
      const dsc1 = Number(r.dsc1) || 0;
      const dsc2 = Number(r.dsc2) || 0;
      let netPrice = price;
      if (netPrice !== null) {
        if (dsc1) netPrice = netPrice * (1 - dsc1 / 100);
        if (dsc2) netPrice = netPrice * (1 - dsc2 / 100);
        netPrice = Math.round(netPrice * 10000) / 10000;
      }
      const total = netPrice !== null && qty !== null ? Math.round(netPrice * qty * 100) / 100 : null;
      return {
        item_code: String(r.itemCode || r.code || '').trim(),
        description: desc,
        qty,
        uom: String(r.uom || r.um || '').trim(),
        unit_price_list: price,
        dsc1,
        dsc2,
        unit_price_net: netPrice,
        total
      };
    })
    .filter(r => r.description);

  const invoice = {
    id,
    doc_number: String(doc?.docNumber || matchedHeader.docNumber || '').trim(),
    doc_date: toIsoDate(doc?.docDate || matchedHeader.docDate),
    company_name: String(doc?.companyName || matchedHeader.companyName || '').trim(),
    reference: String(doc?.docDescription || matchedHeader.docDescription || doc?.note || '').trim(),
    total_amount: Number(doc?.totalAmount || matchedHeader.totalAmount) || 0,
    rows
  };

  return {
    ok: true,
    giobby_url: `https://app.giobby.com/Giobby00554/company/Invoice.xhtml?iddocumenttype=8&id=${encodeURIComponent(id)}&ftrID=v_inv_2_v`,
    invoice
  };
}

/**
 * Ricerca fatture di acquisto Giobby per il modale di riconciliazione in Marginalità.
 */
export async function searchGiobbyPurchaseInvoicesForModal(env, { query = '', maxInvoices = 400 } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const auth = await authenticateGiobby(env, 'romagna');

  const headers = [];
  const pageSize = 100;
  for (let offset = 0; offset < maxInvoices; offset += pageSize) {
    const url = `${auth.apiUrl}purchases/invoices?offset=${offset}&maxResults=${pageSize}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Giobby-Realm': 'api-server'
      }
    });
    if (!res.ok) break;
    const data = await res.json();
    const batch = Array.isArray(data) ? data : (data.documentsHeaders || data.documents || []);
    if (batch.length === 0) break;
    headers.push(...batch);
    if (batch.length < pageSize) break;
  }

  let matchedHeaders = headers.filter(h => {
    if (terms.length === 0) return true;
    const hay = [h.docNumber, h.companyName, h.docDescription, h.note, h.reference].filter(Boolean).join(' ').toLowerCase();
    return terms.every(t => hay.includes(t));
  });

  // Se la query non ha trovato abbastanza testate (es. ricerca per cliente/articolo in fattura cumulativa), controlla anche la cache righe
  const results = [];
  const seenIds = new Set();
  if (terms.length > 0 && matchedHeaders.length < 6) {
    for (const cached of _purchaseInvoiceDetailCache.values()) {
      const hay = [
        cached.doc_number,
        cached.company_name,
        cached.reference,
        cached.note,
        ...(cached.rows || []).map(r => `${r.item_code || ''} ${r.description || ''} ${r.raw_ref || ''}`)
      ].filter(Boolean).join(' ').toLowerCase();
      if (terms.every(t => hay.includes(t))) {
        seenIds.add(String(cached.id));
        results.push({
          ...cached,
          giobby_url: `https://app.giobby.com/Giobby00554/company/Invoice.xhtml?iddocumenttype=8&id=${encodeURIComponent(cached.id)}&ftrID=v_inv_2_v`
        });
      }
    }
  }

  const toFetch = matchedHeaders.filter(h => !seenIds.has(String(h.id))).slice(0, 8);
  const fetched = await Promise.all(
    toFetch.map(async h => {
      const id = String(h.id);
      if (_purchaseInvoiceDetailCache.has(id)) {
        const cached = _purchaseInvoiceDetailCache.get(id);
        return {
          ...cached,
          giobby_url: `https://app.giobby.com/Giobby00554/company/Invoice.xhtml?iddocumenttype=8&id=${encodeURIComponent(id)}&ftrID=v_inv_2_v`
        };
      }
      try {
        const res = await fetchGiobbyPurchaseInvoiceByNumber(env, {
          invoiceNumber: h.docNumber,
          invoiceDate: toIsoDate(h.docDate),
          supplier: h.companyName
        });
        if (!res?.ok || !res.invoice) return null;
        return {
          ...res.invoice,
          giobby_url: res.giobby_url
        };
      } catch (_) {
        return null;
      }
    })
  );

  for (const inv of fetched) {
    if (inv && !seenIds.has(String(inv.id))) {
      seenIds.add(String(inv.id));
      results.push(inv);
    }
  }

  results.sort((a, b) => String(b.doc_date || '').localeCompare(String(a.doc_date || '')));
  return { ok: true, total: results.length, invoices: results.slice(0, 10) };
}

/**
 * Algoritmo Multi-Segnale: associa le fatture di acquisto Giobby agli articoli di magazzino
 */
export function matchGiobbyPurchaseInvoicesToWarehouse(invoices, warehouseArticles) {
  const matches = [];

  for (const wh of warehouseArticles || []) {
    // Valuta solo se non ha già un prezzo, oppure se forzato
    const whSuppNorm = normalizeText(wh.supplier);
    const whClientWords = String(wh.client_name || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(w => w.length >= 4 && !STOP_WORDS.has(w) && !COMMON_FIRST_NAMES.has(w));
    const whClientAllWords = String(wh.client_name || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(w => w.length >= 3 && !STOP_WORDS.has(w));

    const whQuoteNorm = String(wh.quote_code || '').trim().toUpperCase();
    const quoteRx = whQuoteNorm && whQuoteNorm.length >= 3
      ? new RegExp(`(^|[^a-zA-Z0-9])${whQuoteNorm}([^a-zA-Z0-9]|$)`, 'i')
      : null;

    const whOfs = String(wh.of_refs || '')
      .split(/[^a-z0-9]+/i)
      .filter(w => w.length >= 2);
    const whOcs = String(wh.oc_refs || '')
      .split(/[^a-z0-9]+/i)
      .filter(w => w.length >= 2);
    const whEmNum = String(wh.em_number || '').trim().replace(/^EM\s*/i, '');

    // Estrae token prodotto chiave (legno, dimensioni, finitura)
    const whDesc = String(wh.description || '').toLowerCase();
    const whItemCode = String(wh.item_code || '').toLowerCase();
    const descTokens = whDesc
      .split(/[^a-z0-9\/\.]+/i)
      .filter(w => w.length >= 3 && !['ch', 'par', 'per', 'con', 'mod'].includes(w));

    let bestMatch = null;
    let maxScore = 0;

    for (const inv of invoices) {
      // 1. Compatibilità Fornitore
      const invSuppNorm = normalizeText(inv.company_name);
      const suppCompatible =
        !whSuppNorm ||
        whSuppNorm === '—' ||
        !invSuppNorm ||
        invSuppNorm.includes(whSuppNorm) ||
        whSuppNorm.includes(invSuppNorm) ||
        whSuppNorm.split(' ').some(w => w.length >= 5 && invSuppNorm.includes(w));

      if (!suppCompatible) continue;

      const invFullText = `${inv.reference} ${inv.note} ${inv.doc_description}`.toLowerCase();

      // Controllo Riferimento Diretto Commessa (es. T5ML, 190Z, BO-T5ML, #T5ML)
      const hasQuoteInHeader = Boolean(quoteRx && quoteRx.test(invFullText));
      
      // Controllo Riferimento Ordine Fornitore (OF), Ordine Cliente (OC) o EM in testata
      const matchedOfInHeader = whOfs.find(ofNum => {
        if (!ofNum || ofNum.length < 2) return false;
        const rx = new RegExp(`(^|[^0-9])${ofNum}([^0-9]|$)`);
        return rx.test(invFullText);
      });
      const matchedOcInHeader = whOcs.find(ocNum => {
        if (!ocNum || ocNum.length < 2) return false;
        const rx = new RegExp(`(^|[^0-9])${ocNum}([^0-9]|$)`);
        return rx.test(invFullText);
      });
      const hasEmInHeader = Boolean(
        whEmNum && whEmNum.length >= 3 && new RegExp(`(^|[^0-9])${whEmNum}([^0-9]|$)`).test(invFullText)
      );

      // Controllo Nome Cliente
      let matchedClientWords = whClientWords.filter(w => invFullText.includes(w));
      let hasClientInHeader = matchedClientWords.length > 0;
      if (!hasClientInHeader && whClientAllWords.length >= 2) {
        const matchedAll = whClientAllWords.filter(w => invFullText.includes(w));
        if (matchedAll.length >= 2) hasClientInHeader = true;
      }

      for (const row of inv.rows) {
        if (!row.unit_price || row.unit_price <= 0) continue;
        const rowDesc = row.description.toLowerCase();
        const rowRef = row.raw_ref.toLowerCase();

        let rowScore = 0;
        const signalReasons = [];
        let isDirectRef = false;

        // 1. Priorità Massima: Presenza Codice Commessa esatto
        const hasQuoteInRow = Boolean(quoteRx && (quoteRx.test(rowDesc) || quoteRx.test(rowRef)));
        if (hasQuoteInRow) {
          rowScore += 65;
          isDirectRef = true;
          signalReasons.push(`🎯 Rif. Commessa ${whQuoteNorm} in riga`);
        } else if (hasQuoteInHeader) {
          rowScore += 60;
          isDirectRef = true;
          signalReasons.push(`🎯 Rif. Commessa ${whQuoteNorm} nel rif. fattura`);
        }

        // 2. Presenza Rif. Ordine Fornitore (OF) o Cliente (OC)
        if (matchedOfInHeader) {
          rowScore += 50;
          isDirectRef = true;
          signalReasons.push(`🎯 Rif. OF ${matchedOfInHeader}`);
        } else if (whOfs.some(ofNum => new RegExp(`(^|[^0-9])${ofNum}([^0-9]|$)`).test(`${rowDesc} ${rowRef}`))) {
          rowScore += 55;
          isDirectRef = true;
          signalReasons.push(`🎯 Rif. OF nella riga`);
        }

        if (matchedOcInHeader) {
          rowScore += 45;
          isDirectRef = true;
          signalReasons.push(`🎯 Rif. OC ${matchedOcInHeader}`);
        }

        // 3. Presenza Rif. Entrata Merce / DDT (EM)
        const cleanEmDigits = String(whEmNum || '').replace(/[^0-9]/g, '');
        const hasEmInRow = Boolean(
          cleanEmDigits &&
            cleanEmDigits.length >= 2 &&
            new RegExp(`(^|[^0-9])${cleanEmDigits}([^0-9]|$)`).test(`${rowRef} ${rowDesc}`)
        );
        if (hasEmInRow) {
          rowScore += 55;
          isDirectRef = true;
          signalReasons.push(`🎯 Rif. DDT/EM ${cleanEmDigits} in riga`);
        } else if (hasEmInHeader) {
          rowScore += 45;
          isDirectRef = true;
          signalReasons.push(`🎯 Rif. DDT/EM ${whEmNum}`);
        }

        // 4. Verifica Nome Cliente
        let clientInRow = whClientWords.filter(w => rowDesc.includes(w) || rowRef.includes(w));
        if (clientInRow.length > 0) {
          rowScore += 40;
          signalReasons.push(`Cliente "${clientInRow.join(' ')}" nella riga`);
        } else if (hasClientInHeader) {
          rowScore += 35;
          signalReasons.push(`Cliente "${matchedClientWords.join(' ')}" nel rif. fattura`);
        }

        // 5. Verifica Quantità (fortissimo per decimali come 53.504, 43.32, 107.008)
        const qtyDiff = Math.abs((row.quantity || 0) - (wh.qty || 0));
        const isDecimalQty = wh.qty !== null && Math.floor(wh.qty) !== wh.qty;

        if (wh.qty && row.quantity) {
          if (qtyDiff < 0.05) {
            if (isDecimalQty) {
              rowScore += 50;
              signalReasons.push(`Quantità esatta ${wh.qty} ${wh.uom || ''}`);
            } else {
              rowScore += 35;
              signalReasons.push(`Quantità esatta ${wh.qty} ${wh.uom || ''}`);
            }
          } else if (qtyDiff < 0.5 && wh.qty > 10) {
            rowScore += 20;
            signalReasons.push(`Quantità quasi coincidente (${row.quantity} vs ${wh.qty})`);
          }
        }

        // 6. Verifica Corrispondenza Descrizione Prodotto
        const matchedTokens = descTokens.filter(tok => rowDesc.includes(tok));
        if (whItemCode && (rowDesc.includes(whItemCode) || (row.code && row.code.toLowerCase().includes(whItemCode)))) {
          rowScore += 40;
          signalReasons.push(`Codice articolo ${wh.item_code}`);
        } else if (matchedTokens.length >= 3) {
          rowScore += 30;
          signalReasons.push(`Descrizione (${matchedTokens.slice(0, 3).join(', ')})`);
        } else if (matchedTokens.length >= 2) {
          rowScore += 20;
          signalReasons.push(`Parole chiave (${matchedTokens.join(', ')})`);
        }

        // Se non c'è riferimento diretto, né cliente, né quantità corrispondente, scarta
        if (!isDirectRef && !hasClientInHeader && clientInRow.length === 0 && qtyDiff >= 0.05) {
          continue;
        }

        // Controllo coerenza temporale quando il matching si basa solo su quantità/descrizione generica
        if (!isDirectRef && !hasClientInHeader && clientInRow.length === 0 && wh.em_date && inv.doc_date) {
          const emTime = new Date(wh.em_date).getTime();
          const invTime = new Date(inv.doc_date).getTime();
          const diffDays = (emTime - invTime) / (24 * 3600 * 1000);
          // Scarta se la fattura precede la consegna di oltre 35 giorni o la segue di oltre 75 giorni
          if (diffDays > 35 || diffDays < -75) {
            continue;
          }
        }

        if (rowScore > maxScore) {
          maxScore = rowScore;
          // Se c'è riferimento diretto commessa o OF/OC, assegna minimo 95%
          const minConf = isDirectRef ? 95 : 50;
          const cappedScore = Math.min(100, Math.max(minConf, rowScore));
          let confLabel = 'Alta';
          let confBadge = '🟢 Alta';
          if (isDirectRef) {
            confLabel = 'Diretta';
            confBadge = '🎯 Diretta';
          } else if (cappedScore < 75) {
            confLabel = 'Media';
            confBadge = '🟡 Media';
          }

          const calculatedTotal = wh.qty ? Math.round(row.unit_price * wh.qty * 100) / 100 : null;

          bestMatch = {
            valuation_key: wh.valuation_key,
            commessa_id: wh.commessa_id,
            quote_code: wh.quote_code,
            client_name: wh.client_name,
            wh_description: wh.description,
            wh_qty: wh.qty,
            wh_uom: wh.uom,
            wh_em_number: wh.em_number,
            wh_em_date: wh.em_date,
            supplier_name: inv.company_name,
            invoice_id: inv.id,
            invoice_number: inv.doc_number,
            invoice_date: inv.doc_date,
            invoice_ref: inv.reference,
            invoice_row_desc: row.description,
            invoice_qty: row.quantity,
            unit_price: row.unit_price,
            unit_price_list: row.list_price,
            discount_pct: row.discount_pct,
            total_price: calculatedTotal,
            confidence_score: cappedScore,
            confidence_label: confLabel,
            confidence_badge: confBadge,
            reasons: signalReasons
          };
        }
      }
    }

    if (bestMatch && bestMatch.confidence_score >= 60) {
      matches.push(bestMatch);
    }
  }

  // Ordina per score decrescente
  matches.sort((a, b) => b.confidence_score - a.confidence_score);
  return matches;
}

