import zlib from 'node:zlib';

/**
 * Estrae voci da un archivio ZIP in puro Node.js
 */
export function readZipEntries(buffer) {
  const entries = {};
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= 0; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error('ZIP non valido: EOCD non trovato');

  const cdEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  let cur = cdOffset;
  for (let e = 0; e < cdEntries; e++) {
    if (buffer.readUInt32LE(cur) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(cur + 10);
    const compSize = buffer.readUInt32LE(cur + 20);
    const nameLen = buffer.readUInt16LE(cur + 28);
    const extraLen = buffer.readUInt16LE(cur + 30);
    const commLen = buffer.readUInt16LE(cur + 32);
    const localHeaderOffset = buffer.readUInt32LE(cur + 42);

    const name = buffer.toString('utf8', cur + 46, cur + 46 + nameLen);
    cur += 46 + nameLen + extraLen + commLen;

    const locNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const locExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + locNameLen + locExtraLen;
    const rawData = buffer.subarray(dataOffset, dataOffset + compSize);

    let uncompressed;
    if (method === 0) {
      uncompressed = rawData;
    } else if (method === 8) {
      uncompressed = zlib.inflateRawSync(rawData);
    } else {
      continue;
    }
    entries[name] = uncompressed;
  }
  return entries;
}

/**
 * Normalizza stringa per matching robusto dei nomi clienti
 */
export function normalizeName(s) {
  if (!s) return '';
  s = String(s).toUpperCase().trim();
  const noise = ['S.R.L.', 'SRL', 'S.N.C.', 'SNC', 'S.P.A.', 'SPA', 'S.A.S.', 'SAS', 'DITTA INDIVIDUALE'];
  for (const n of noise) {
    s = s.replace(new RegExp(`\\b${n.replace(/\./g, '\\.')}\\b`, 'g'), '');
  }
  s = s.replace(/[^A-Z0-9\s]/g, ' ');
  return s.split(/\s+/).filter(Boolean).join(' ');
}

/**
 * Legge e raggruppa le righe delle fatture FTV da un file Excel (Righe Documenti di vendita Giobby)
 */
export function parseSalesInvoicesExcel(buffer) {
  const zip = readZipEntries(buffer);
  const sharedStringsXml = zip['xl/sharedStrings.xml']?.toString('utf8') || '';
  const sheet1Xml = zip['xl/worksheets/sheet1.xml']?.toString('utf8') || '';

  const sharedStrings = [];
  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let siMatch;
  while ((siMatch = siRegex.exec(sharedStringsXml)) !== null) {
    const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tMatch;
    let str = '';
    while ((tMatch = tRegex.exec(siMatch[1])) !== null) {
      str += tMatch[1]
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
    }
    sharedStrings.push(str);
  }

  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rowMatch;
  let rowIndex = 0;
  const colMap = {};
  const dataRows = [];

  while ((rowMatch = rowRegex.exec(sheet1Xml)) !== null) {
    const cRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let cMatch;
    const rowObj = {};

    while ((cMatch = cRegex.exec(rowMatch[1])) !== null) {
      const attrs = cMatch[1];
      const inner = cMatch[2];
      const rMatch = attrs.match(/r="([A-Z]+)\d+"/);
      if (!rMatch) continue;
      const colLetter = rMatch[1];
      const isString = /t="s"/.test(attrs);

      const vMatch = inner.match(/<v>([\s\S]*?)<\/v>/);
      let val = vMatch ? vMatch[1] : '';
      if (isString && /^\d+$/.test(val)) {
        val = sharedStrings[parseInt(val, 10)] || '';
      }
      rowObj[colLetter] = val;
    }

    if (rowIndex === 0) {
      for (const [col, val] of Object.entries(rowObj)) {
        colMap[val.trim()] = col;
      }
    } else {
      dataRows.push(rowObj);
    }
    rowIndex++;
  }

  const docCol = colMap['Documento'] || 'A';
  const clientCol = colMap['Ragione Sociale'] || 'B';
  const descCol = colMap['Descrizione'] || 'F';
  const amountCol = colMap['Importo'] || 'Q';
  const agentCol = colMap['Agente 1'] || 'AD';
  const storeCol = colMap['Punto Vendita'] || 'Z';

  const docsMap = new Map();
  for (const r of dataRows) {
    const doc = String(r[docCol] || '').trim();
    if (!doc) continue;
    const client = String(r[clientCol] || '').trim();
    const desc = String(r[descCol] || '').trim();
    const amountNum = parseFloat(r[amountCol]) || 0;
    const agent = String(r[agentCol] || '').trim();
    const store = String(r[storeCol] || '').trim();

    const m = desc.match(/CONTRATTO.*?(\d{2}\/\d{2}\/\d{2,4})/i);
    const contractDate = m ? m[1] : '';

    if (!docsMap.has(doc)) {
      docsMap.set(doc, {
        doc,
        client,
        contractDate,
        agent,
        store,
        totalAmount: 0,
        itemsCount: 0
      });
    }
    const d = docsMap.get(doc);
    d.totalAmount += amountNum;
    d.itemsCount += 1;
  }

  return Array.from(docsMap.values());
}

/**
 * Abbina l'elenco fatture con le commesse del Cruscotto
 */
export function matchSalesInvoicesWithCommesse(invoices, commesse) {
  // Reset previo array su tutte le commesse
  for (const c of commesse) {
    c.sales_invoices = [];
  }

  let matchedInvoicesCount = 0;
  const commesseMatchedIds = new Set();

  for (const inv of invoices) {
    const invNorm = normalizeName(inv.client);
    const invWords = new Set(invNorm.split(' '));

    let matched = false;
    for (const c of commesse) {
      const names = [c.client_name, ...(c.client_aliases || [])];
      const normNames = names.map(n => normalizeName(n)).filter(Boolean);

      let isMatch = false;
      if (normNames.includes(invNorm)) {
        isMatch = true;
      } else {
        for (const nn of normNames) {
          const wset = new Set(nn.split(' '));
          if (wset.size >= 2 && invWords.size === wset.size && [...wset].every(w => invWords.has(w))) {
            isMatch = true;
            break;
          } else if (invWords.size >= 2 && [...invWords].every(w => wset.has(w))) {
            isMatch = true;
            break;
          } else if (wset.size >= 2 && [...wset].every(w => invWords.has(w))) {
            isMatch = true;
            break;
          }
        }
      }

      if (isMatch) {
        if (!c.sales_invoices) c.sales_invoices = [];
        if (!c.sales_invoices.some(si => si.doc === inv.doc)) {
          c.sales_invoices.push({
            doc: inv.doc,
            amount: inv.totalAmount,
            contract_date: inv.contractDate,
            client_excel: inv.client,
            agent: inv.agent
          });
        }
        matched = true;
        commesseMatchedIds.add(c.id);
      }
    }

    if (matched) matchedInvoicesCount++;
  }

  const activeWithFtv = commesse.filter(c => c.operational_status === 'active' && (c.sales_invoices || []).length > 0);

  return {
    totalInvoices: invoices.length,
    matchedInvoicesCount,
    unmatchedInvoicesCount: invoices.length - matchedInvoicesCount,
    commesseMatchedCount: commesseMatchedIds.size,
    activeCommesseWithFtvCount: activeWithFtv.length
  };
}
