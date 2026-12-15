import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './env.js';
import { readJsonCached } from './safe-json.js';

const CLIENT_STOP_WORDS = new Set([
  'srl', 'srls', 'snc', 'sas', 'spa', 'scarl', 'coop', 'cooperativa', 'ditta',
  'geom', 'arch', 'ing', 'del', 'della', 'dello', 'dei', 'degli', 'delle',
  'di', 'da', 'per', 'con', 'in', 'su', 'il', 'lo', 'la', 'le', 'gli'
]);

const DOC_TYPE_KEYWORDS = {
  FTV: ['fatt', 'fattura', 'ftv', 'invoice'],
  OC: ['ord', 'ordine', 'oc', 'conferma'],
  OF: ['oda', 'of', 'ordine fornitore'],
  DDT: ['ddt', 'bolla', 'trasporto'],
  EM: ['em', 'entrata', 'ddt']
};

function loadDriveIndexEntries() {
  const idxPath = path.join(APP_ROOT, 'data', 'drive_client_invoices_index.json');
  if (!fs.existsSync(idxPath)) return [];
  try {
    const parsed = readJsonCached(idxPath);
    return Array.isArray(parsed?.entries) ? parsed.entries : [];
  } catch {
    return [];
  }
}

/**
 * Estrae eventuali numeri fattura/documento dal nome di un file su Drive.
 */
export function extractDriveDocNums(fn = '', outSet = new Set()) {
  const str = String(fn || '');
  const mLong = str.match(/(?:^|[^0-9])(2[4567]\d{7})(?=[^0-9]|$)/g) || [];
  for (const n of mLong) outSet.add(n.replace(/[^0-9]/g, '').toLowerCase());
  const mSlash = str.match(/(?:^|[^0-9])(\d{2}-\d{2,4})(?=[^0-9]|$)/g) || [];
  for (const s of mSlash) {
    const clean = s.replace(/[^0-9-]/g, '').toLowerCase();
    outSet.add(clean);
    outSet.add(clean.replace('-', '/'));
  }
  const mFatt = str.match(/fattura[-_\s]+([a-z0-9]+)/i);
  if (mFatt && mFatt[1]) outSet.add(mFatt[1].toLowerCase());
  const mNum = str.match(/(?:^|[^0-9])(\d{3,5})(?=[^0-9]|$)/g) || [];
  for (const n of mNum) {
    const clean = n.replace(/[^0-9]/g, '').toLowerCase();
    if (!/^(2024|2025|2026|2027)$/.test(clean)) outSet.add(clean);
  }
  return outSet;
}

function tokenizeClientName(name = '') {
  const raw = String(name || '')
    .toLowerCase()
    .replace(/\s*-\s*[a-z]{2,6}$/i, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 3 && !CLIENT_STOP_WORDS.has(t));
  return Array.from(new Set(raw));
}

function folderMatchesClient(folderName = '', clientTokens = []) {
  if (!clientTokens.length) return false;
  const fLow = String(folderName || '')
    .toLowerCase()
    .replace(/\s*-\s*[a-z]{2,6}$/i, '')
    .replace(/[^a-z0-9\s]/g, ' ');
  const fWords = new Set(fLow.split(/\s+/).filter(Boolean));
  if (clientTokens.length >= 2) {
    return clientTokens.every(t => fWords.has(t) || (t.length >= 4 && fLow.includes(t)));
  }
  const single = clientTokens[0];
  return single.length >= 4 && (fWords.has(single) || fLow.includes(single));
}

function buildDocNumberVariants(docNumber = '') {
  const raw = String(docNumber || '').trim().toLowerCase();
  if (!raw) return [];
  const variants = new Set();
  const add = (v) => {
    if (v && !/^(2024|2025|2026|2027)$/.test(v)) variants.add(v);
  };
  add(raw);
  add(raw.replace(/\//g, '-'));
  add(raw.replace(/\//g, '_'));
  // Es. "01/166" -> "166", "166/2026" -> "166"
  const parts = raw.split(/[\/\-_]+/).filter(Boolean);
  for (const p of parts) {
    if (p.length >= 2 && !/^(01|02|2024|2025|2026|2027)$/.test(p)) {
      add(p);
      add(p.replace(/^0+/, ''));
    }
  }
  return Array.from(variants).filter(v => v.length >= 2);
}

function filenameContainsToken(fileLow, token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rx = new RegExp(`(?:^|[^a-z0-9])${escaped}(?=[^a-z0-9]|$)`, 'i');
  return rx.test(fileLow);
}

/**
 * Trova tutti i file su Drive (_Client) per un cliente.
 */
export function findDriveClientFilesForClient(clientName = '') {
  const tokens = tokenizeClientName(clientName);
  if (!tokens.length) return [];
  const entries = loadDriveIndexEntries();
  const files = [];
  for (const e of entries) {
    if (!folderMatchesClient(e.folder, tokens)) continue;
    for (const name of (e.files || [])) {
      files.push({ year: e.year, folder: e.folder, name });
    }
  }
  return files;
}

/**
 * Abbina un documento Giobby (OC, OF, EM, DDT, FTV) al PDF originale su Drive (_Client).
 */
export function matchGiobbyDocToDrive(doc, { commessaCode = '', clientName = '' } = {}) {
  if (!doc) return null;
  const candidateClient = clientName || doc.cliente || doc.counterparty_name || doc.reference || '';
  const clientTokens = tokenizeClientName(candidateClient);
  if (!clientTokens.length) return null;

  const entries = loadDriveIndexEntries();
  const docType = String(doc.doc_type || '').toUpperCase().trim();
  const numVariants = buildDocNumberVariants(doc.doc_number);
  const docYear = String(doc.doc_date || '').slice(0, 4);
  const codeLow = String(commessaCode || '').trim().toLowerCase();
  const typeKeywords = DOC_TYPE_KEYWORDS[docType] || [];

  let best = null;

  for (const e of entries) {
    if (!folderMatchesClient(e.folder, clientTokens)) continue;
    for (const fileName of (e.files || [])) {
      const fLow = String(fileName || '').toLowerCase();
      let score = 0;

      // 1. Numero documento nel nome file
      let matchedNum = false;
      for (const nv of numVariants) {
        if (filenameContainsToken(fLow, nv)) {
          matchedNum = true;
          score += nv.length >= 4 ? 60 : 45;
          break;
        }
      }

      // 2. Codice commessa nel nome file (es. A2B8)
      if (codeLow.length >= 3 && filenameContainsToken(fLow, codeLow)) {
        score += 25;
      }

      // 3. Parola chiave tipo documento (es. "fattura" per FTV, "ord" per OC)
      const hasTypeHint = typeKeywords.some(kw => filenameContainsToken(fLow, kw));
      if (hasTypeHint) {
        score += 20;
      }

      // 4. Anno coerente
      if (docYear && String(e.year) === docYear) {
        score += 10;
      }

      // Richiede almeno il match sul numero documento (oppure codice commessa + tipo)
      if (!matchedNum && !(codeLow.length >= 3 && filenameContainsToken(fLow, codeLow) && hasTypeHint)) {
        continue;
      }

      // Penalizza leggermente se il file sembra di un tipo opposto (es. "fattura" quando cerchiamo OC)
      if (docType === 'OC' && filenameContainsToken(fLow, 'fattura')) score -= 35;
      if (docType === 'FTV' && (filenameContainsToken(fLow, 'ord') || filenameContainsToken(fLow, 'ddt'))) score -= 25;

      if (score >= 45 && (!best || score > best.score)) {
        best = {
          year: e.year,
          folder: e.folder,
          name: fileName,
          score
        };
      }
    }
  }

  return best;
}
