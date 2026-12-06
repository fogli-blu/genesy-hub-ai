import { SEDI_CONFIG, WORKINGS_CATALOG } from './demo-data.js';
import { computeCompletionPct } from './completion.js';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtDate(iso) {
  if (!iso) return '—';
  const [y, m, d] = String(iso).split('-');
  return d && m && y ? `${d}/${m}/${y}` : iso;
}

function buildDocLookup(giobbyDocs) {
  if (giobbyDocs instanceof Map) return giobbyDocs;
  const map = new Map();
  for (const d of giobbyDocs || []) {
    if (!d) continue;
    if (d.id) map.set(d.id, d);
    if (d.giobby_id !== undefined && d.giobby_id !== null) {
      map.set(String(d.giobby_id), d);
    }
  }
  return map;
}

function resolveCommessaDocs(commessa, docLookup, type = null) {
  return (commessa?.docs || [])
    .filter(l => l.link_status !== 'rejected')
    .map(l => ({ ...l, doc: docLookup.get(l.doc_id) || docLookup.get(String(l.doc_id)) || null }))
    .filter(x => x.doc && (!type || x.doc.doc_type === type));
}

function isReferenceRow(r) {
  if (!r) return true;
  const code = String(r.code || r.item_code || '').trim();
  const desc = String(r.description || '').trim();
  const qtyNum = r.qty !== null && r.qty !== undefined && r.qty !== '' ? Number(r.qty) : 0;
  if (!code && !desc && (!qtyNum || Number.isNaN(qtyNum))) return true;
  if ((!qtyNum || qtyNum === 0) && desc.toLowerCase().startsWith('riferimento a')) return true;
  // Righe di istruzioni di consegna, coordinate o note operative inserite nel corpo del documento
  if (!code && /^(per la consegna|chiamare|contattare|tassativo|avviso|nota:|note:|istruzioni|coordinate)/i.test(desc)) {
    return true;
  }
  // Righe descrittive di soli campioni/campionature senza codice articolo
  if (!code && /^(arriva campion|campione|campionario|solo campion|campionatura senza)/i.test(desc)) {
    return true;
  }
  return false;
}

export function classifyWarehouseProduct(item) {
  const text = `${item?.item_code || ''} ${item?.description || ''}`.trim();
  if (/\b(batt|battiscopa|zoccolin)/i.test(text)) {
    return { key: 'battiscopa', label: '📏 Battiscopa' };
  }
  if (/\b(deck|wpc|teak|teca|ipe|garapa|favignana|procida)/i.test(text)) {
    return { key: 'decking_wpc', label: '🪵 Decking / WPC / Esterni' };
  }
  if (/\b(spc|grit|laminat|prk\s*\d|one\s*plus)/i.test(text)) {
    return { key: 'spc_laminato', label: '🧱 SPC / Laminato' };
  }
  if (/\b(polietilene|barriera|materassino|fonoassorb|wood\s*15)/i.test(text)) {
    return { key: 'materassino_barriera', label: '🛡️ Materassino / Barriera vapore' };
  }
  if (/\b(colla|collante|ultrabond|primer|silanic|vernic|olio|stucco|silicone)/i.test(text)) {
    return { key: 'colle_chimici', label: '🧪 Colle / Primer / Chimici' };
  }
  if (/\b(profil|scivol|clip|piedin|magatell|soglia|camp|campione|gradin|lamell|torell)/i.test(text)) {
    return { key: 'accessori', label: '🔩 Profili / Accessori / Lavorazioni' };
  }
  if (/\b(parquet|plank|miniplank|mini\s*plank|rovere|tradizione|copernicus|ecopremium|noce|iroko|acero|larice|spina|liston)/i.test(text)) {
    return { key: 'parquet', label: '🪵 Parquet / Legno' };
  }
  return { key: 'altri', label: '📦 Altri materiali' };
}

export function summarizeWarehouseTotalsByUom(items) {
  const sums = new Map();
  for (const item of items || []) {
    const qtyNum = Number(item.qty);
    if (item.qty === null || item.qty === undefined || Number.isNaN(qtyNum) || qtyNum === 0) continue;
    const uom = String(item.uom || 'PZ').trim().toUpperCase() || 'PZ';
    sums.set(uom, (sums.get(uom) || 0) + qtyNum);
  }
  const priority = ['MQ', 'ML', 'NR', 'PZ', 'KG', 'MC'];
  return Array.from(sums.entries())
    .sort((a, b) => {
      const ia = priority.indexOf(a[0]);
      const ib = priority.indexOf(b[0]);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a[0].localeCompare(b[0]);
    })
    .map(([uom, total]) => ({
      uom,
      total: Math.round(total * 1000) / 1000
    }));
}

function getLastExitDateForMagazzino(commessa, docLookup, asOfDate = null) {
  const allDdts = resolveCommessaDocs(commessa, docLookup, 'DDT');
  const allFtvs = resolveCommessaDocs(commessa, docLookup, 'FTV');
  let maxDate = '';
  for (const { doc } of allDdts) {
    if (!doc) continue;
    const dt = doc.doc_date || '';
    if (asOfDate && dt && dt > asOfDate) continue;
    if (dt && dt > maxDate) maxDate = dt;
  }
  for (const { doc } of allFtvs) {
    if (!doc || !doc.has_intsal) continue;
    const dt = doc.doc_date || '';
    if (asOfDate && dt && dt > asOfDate) continue;
    if (dt && dt > maxDate) maxDate = dt;
  }
  return maxDate || null;
}

export function isCommessaInMagazzino(commessa, giobbyDocsOrLookup, asOfDateOrOptions = null) {
  if (!commessa) return false;
  if (commessa.ripristino_closed) return false;

  let asOfDate = null;
  let fromDate = null;
  if (asOfDateOrOptions && typeof asOfDateOrOptions === 'object') {
    asOfDate = asOfDateOrOptions.asOfDate || asOfDateOrOptions.toDate || null;
    fromDate = asOfDateOrOptions.fromDate || null;
  } else if (typeof asOfDateOrOptions === 'string') {
    asOfDate = asOfDateOrOptions;
  }

  const docLookup = buildDocLookup(giobbyDocsOrLookup);
  const allEms = resolveCommessaDocs(commessa, docLookup, 'EM');
  const emsUpToDate = asOfDate
    ? allEms.filter(({ doc }) => !doc.doc_date || doc.doc_date <= asOfDate)
    : allEms;

  const lastExitDate = getLastExitDateForMagazzino(commessa, docLookup, asOfDate);
  const hasPostExitEm = Boolean(lastExitDate) && emsUpToDate.some(({ doc }) => doc.doc_date && doc.doc_date > lastExitDate);

  if (commessa.operational_status === 'history' || commessa.manual_operational_status === 'history') {
    return hasPostExitEm;
  }

  const allFtvs = resolveCommessaDocs(commessa, docLookup, 'FTV');
  if (allFtvs.some(({ doc }) => doc && doc.has_intsal)) {
    return hasPostExitEm;
  }
  const allDdts = resolveCommessaDocs(commessa, docLookup, 'DDT');

  // Controllo uscita merci (DDT cliente):
  if (!fromDate) {
    // Modalità puntuale: alla data asOfDate non deve esserci alcun DDT emesso entro tale data (salvo EM di integrazione arrivate dopo il DDT)
    const ddtsUpToDate = asOfDate
      ? allDdts.filter(({ doc }) => !doc.doc_date || doc.doc_date <= asOfDate)
      : allDdts;
    if (ddtsUpToDate.length > 0) return hasPostExitEm;
  } else {
    // Modalità intervallo [fromDate, asOfDate]:
    // La merce deve essere stata presente in magazzino durante l'intervallo.
    // Esce solo se TUTTI i DDT di uscita sono avvenuti PRIMA di fromDate (quindi era già uscita prima dell'inizio dell'intervallo)
    if (allDdts.length > 0 && allDdts.every(({ doc }) => doc.doc_date && doc.doc_date < fromDate)) {
      return hasPostExitEm;
    }
  }

  if (emsUpToDate.length > 0) return true;

  const allOfs = resolveCommessaDocs(commessa, docLookup, 'OF');
  const ofsReceivedUpToDate = allOfs.filter(({ doc }) => {
    const rec = doc.doc_status === 'GOOD_RECEIVED' || Boolean(doc.actual_receipt_date);
    if (!rec) return false;
    if (!asOfDate) return true;
    const recDate = doc.actual_receipt_date || doc.doc_date;
    return !recDate || recDate <= asOfDate;
  });
  if (ofsReceivedUpToDate.length > 0) return true;

  const hasFutureEmOrReceivedOf =
    Boolean(asOfDate) &&
    (allEms.length > 0 || allOfs.some(({ doc }) => doc.doc_status === 'GOOD_RECEIVED' || Boolean(doc.actual_receipt_date)));
  if (hasFutureEmOrReceivedOf) return false;

  return (commessa.materials || []).some(
    m =>
      !m.is_excluded &&
      (Boolean(m.linked_em_id) ||
        m.receipt_status === 'ricevuto_doc' ||
        (m.source_type !== 'warehouse' &&
          m.receipt_status === 'pronto' &&
          m.qty_em !== null &&
          m.qty_em !== undefined &&
          Number(m.qty_em) > 0))
  );
}

function findWarehouseValuation(valuations, key, quoteCode, emNumber, qty, description = '') {
  if (!valuations || typeof valuations !== 'object') return null;
  if (key && valuations[key]) return valuations[key];
  const entries = Object.values(valuations);
  const qNorm = String(quoteCode || '').trim().toUpperCase();
  const emNorm = String(emNumber || '').trim().toUpperCase();
  const qtyNum = qty !== null && qty !== undefined && !Number.isNaN(Number(qty)) ? Number(qty) : null;
  if (qNorm && emNorm && qtyNum !== null) {
    const exact = entries.find(
      v =>
        v &&
        String(v.quote_code || '').trim().toUpperCase() === qNorm &&
        String(v.em_number || '').trim().toUpperCase() === emNorm &&
        v.qty !== null &&
        v.qty !== undefined &&
        Math.abs(Number(v.qty) - qtyNum) < 0.05
    );
    if (exact) return exact;
  }
  // Fallback per commessa: se la commessa corrisponde e la tipologia di articolo (es. battiscopa, parquet) coincide
  if (qNorm) {
    const descUpper = String(description || '').toUpperCase();
    const isTargetBatt = /\b(BATT|BATTISCOPA|ZOCCOLIN)\b/i.test(descUpper);
    const isTargetParq = !isTargetBatt && /\b(PARQ|ROVERE|TRADIZIONE|LAMINAT|SPC|DECK)\b/i.test(descUpper);

    const fuzzy = entries.find(v => {
      if (!v || String(v.quote_code || '').trim().toUpperCase() !== qNorm) return false;
      if (v.unit_price === null || v.unit_price === undefined || Number.isNaN(Number(v.unit_price))) return false;
      const vDesc = String(v.description || '').toUpperCase();
      const isVBatt = /\b(BATT|BATTISCOPA|ZOCCOLIN)\b/i.test(vDesc);
      const isVParq = !isVBatt && /\b(PARQ|ROVERE|TRADIZIONE|LAMINAT|SPC|DECK)\b/i.test(vDesc);
      if (isTargetBatt && isVBatt) return true;
      if (isTargetParq && isVParq) return true;
      return false;
    });
    if (fuzzy) return fuzzy;
  }
  return null;
}

export function summarizeWarehouseValuation(items) {
  let totalValueEur = 0;
  let valuedCount = 0;
  let unvaluedCount = 0;
  for (const item of items || []) {
    const tot =
      item.total_price !== null && item.total_price !== undefined && !Number.isNaN(Number(item.total_price))
        ? Number(item.total_price)
        : item.unit_price !== null &&
            item.unit_price !== undefined &&
            item.qty !== null &&
            item.qty !== undefined &&
            !Number.isNaN(Number(item.unit_price)) &&
            !Number.isNaN(Number(item.qty))
          ? Number(item.unit_price) * Number(item.qty)
          : null;
    if (tot !== null && !Number.isNaN(tot)) {
      totalValueEur += tot;
      valuedCount++;
    } else {
      unvaluedCount++;
    }
  }
  return {
    totalValueEur: Math.round(totalValueEur * 100) / 100,
    valuedCount,
    unvaluedCount,
    totalCount: (items || []).length
  };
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

  // Se la riga corrisponde al cliente o codice di questa commessa, non è estranea
  if (matchesCurrentClient || matchesCurrentCode) return false;

  // Altrimenti, verifichiamo se appartiene esplicitamente a un'altra commessa/cliente noto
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

export function extractWarehouseArticles(commesseList, giobbyDocs, options = {}) {
  const docLookup = buildDocLookup(giobbyDocs);
  const asOfDate = options?.asOfDate || options?.toDate || null;
  const fromDate = options?.fromDate || null;
  const valuations = options?.warehouseValuations || {};
  const exclusions = options?.warehouseExclusions || {};
  const includeExcluded = Boolean(options?.includeExcluded);
  const items = [];

  const pushItem = (base, fields) => {
    const rawSupplier = String(fields.supplier || '—').trim().replace(/\s+/g, ' ') || '—';
    const itemCode = String(fields.item_code || '').trim();
    const description = String(fields.description || '').replace(/\s+/g, ' ').trim();
    const cat = classifyWarehouseProduct({ item_code: itemCode, description });
    const docKey = fields.em_doc_id || fields.source_doc_key || 'MAT';
    const rowIdx = Number.isInteger(fields.row_idx) ? fields.row_idx : 0;
    const valuationKey = `${base.commessa_id}::${docKey}::${rowIdx}`;
    const isExcluded = Boolean(exclusions[valuationKey]?.excluded);
    if (isExcluded && !includeExcluded) {
      return;
    }
    const val = findWarehouseValuation(valuations, valuationKey, base.quote_code, fields.em_number, fields.qty, description);
    const unitPrice = val && val.unit_price !== null && val.unit_price !== undefined && !Number.isNaN(Number(val.unit_price))
      ? Number(val.unit_price)
      : null;
    const unitPriceList = val && val.unit_price_list !== null && val.unit_price_list !== undefined && !Number.isNaN(Number(val.unit_price_list))
      ? Number(val.unit_price_list)
      : null;
    const discountPct = val && val.discount_pct !== null && val.discount_pct !== undefined && !Number.isNaN(Number(val.discount_pct))
      ? Number(val.discount_pct)
      : null;
    const totalPrice = val && val.total_price !== null && val.total_price !== undefined && !Number.isNaN(Number(val.total_price))
      ? Math.round(Number(val.total_price) * 100) / 100
      : (unitPrice !== null && fields.qty !== null && !Number.isNaN(Number(fields.qty))
          ? Math.round(Number(fields.qty) * unitPrice * 100) / 100
          : null);

    items.push({
      ...base,
      valuation_key: valuationKey,
      em_doc_id: fields.em_doc_id || '',
      em_number: String(fields.em_number || ''),
      em_date: fields.em_date || '',
      supplier: rawSupplier,
      supplier_key: rawSupplier.toUpperCase(),
      item_code: itemCode,
      description,
      product_key: (itemCode ? `${itemCode} — ${description}` : description).toUpperCase(),
      category_key: cat.key,
      category_label: cat.label,
      qty: fields.qty,
      uom: String(fields.uom || '').trim(),
      unit_price: unitPrice,
      unit_price_list: unitPriceList,
      discount_pct: discountPct,
      total_price: totalPrice,
      invoice_number: val?.invoice_number || '',
      invoice_date: val?.invoice_date || '',
      valuation_source: val?.source || '',
      is_excluded: isExcluded
    });
  };

  for (const c of commesseList || []) {
    if (!isCommessaInMagazzino(c, docLookup, { asOfDate, fromDate })) continue;

    const allEmDocs = resolveCommessaDocs(c, docLookup, 'EM').map(x => x.doc);
    const lastExitDate = getLastExitDateForMagazzino(c, docLookup, asOfDate);
    let emDocs = asOfDate
      ? allEmDocs.filter(d => !d.doc_date || d.doc_date <= asOfDate)
      : allEmDocs;
    // Se la commessa aveva già avuto un DDT/FTV saldo, mostra in giacenza solo le EM arrivate dopo tale uscita (integrazioni)
    if (lastExitDate && emDocs.some(d => d.doc_date && d.doc_date > lastExitDate)) {
      emDocs = emDocs.filter(d => d.doc_date && d.doc_date > lastExitDate);
    }
    const ofDocs = resolveCommessaDocs(c, docLookup, 'OF').map(x => x.doc);
    const ocDocs = resolveCommessaDocs(c, docLookup, 'OC').map(x => x.doc);
    const allDdts = resolveCommessaDocs(c, docLookup, 'DDT').map(x => x.doc);
    const exitingDdts = fromDate
      ? allDdts.filter(d => !d.doc_date || d.doc_date >= fromDate)
      : (asOfDate ? allDdts.filter(d => d.doc_date && d.doc_date > asOfDate) : []);
    const laterDdts = exitingDdts
      .map(d => ({ doc_id: d.id, doc_number: d.doc_number, doc_date: d.doc_date }))
      .sort((a, b) => (a.doc_date || '').localeCompare(b.doc_date || ''));

    const ofRefs = ofDocs.map(o => o.doc_number).filter(Boolean).join(', ');
    const ocRefs = ocDocs.map(o => o.doc_number).filter(Boolean).join(', ');
    const base = {
      commessa_id: c.id,
      quote_code: c.quote_code || '',
      sede_code: c.sede_code || '',
      client_name: c.client_name || '',
      agent_name: c.agent_name || '',
      deadline_date: c.deadline_date || '',
      of_refs: ofRefs,
      oc_refs: ocRefs,
      later_ddts: laterDdts,
      notes: (c.operational_notes || '').replace(/\s+/g, ' ').trim()
    };

    let addedForCommessa = 0;

    // Priorita 1: righe reali dai documenti EM associati (fino alla data asOfDate)
    for (const emDoc of emDocs) {
      const validRows = (emDoc.rows || []).filter(r => !isReferenceRow(r));
      validRows.forEach((r, rowIdx) => {
        // Se la riga appartiene a un altro cliente/commessa (bolla cumulativa), escludila da questa commessa
        if (isRowForeignToCommessa(r, c, commesseList)) {
          return;
        }
        const rawQty = r.qty !== null && r.qty !== undefined && r.qty !== '' ? Number(r.qty) : null;
        pushItem(base, {
          em_doc_id: emDoc.id,
          row_idx: rowIdx,
          em_number: emDoc.doc_number || '',
          em_date: emDoc.doc_date || emDoc.actual_receipt_date || '',
          supplier: emDoc.contact_name || '—',
          item_code: r.code || r.item_code || '',
          description: r.description || '',
          qty: rawQty !== null && !Number.isNaN(rawQty) ? rawQty : null,
          uom: r.um || r.uom || ''
        });
        addedForCommessa++;
      });
    }

    // Priorita 2: fallback su righe OF ricevuti se nessuna EM ha righe popolate
    if (addedForCommessa === 0) {
      const receivedOfs = ofDocs.filter(o => {
        const rec = o.doc_status === 'GOOD_RECEIVED' || Boolean(o.actual_receipt_date);
        if (!rec) return false;
        if (!asOfDate) return true;
        const recDate = o.actual_receipt_date || o.doc_date;
        return !recDate || recDate <= asOfDate;
      });
      const fallbackEmNum = emDocs.map(e => e.doc_number).filter(Boolean).join(', ');
      const fallbackEmDate = emDocs[0]?.doc_date || emDocs[0]?.actual_receipt_date || '';
      for (const ofDoc of receivedOfs) {
        const validRows = (ofDoc.rows || []).filter(r => !isReferenceRow(r));
        validRows.forEach((r, rowIdx) => {
          if (isRowForeignToCommessa(r, c, commesseList)) {
            return;
          }
          const rawQty = r.qty !== null && r.qty !== undefined && r.qty !== '' ? Number(r.qty) : null;
          pushItem(base, {
            em_doc_id: emDocs[0]?.id || ofDoc.id,
            source_doc_key: ofDoc.id,
            row_idx: rowIdx,
            em_number: fallbackEmNum || `OF ${ofDoc.doc_number}`,
            em_date: fallbackEmDate || ofDoc.actual_receipt_date || ofDoc.doc_date || '',
            supplier: ofDoc.contact_name || emDocs[0]?.contact_name || '—',
            item_code: r.code || r.item_code || '',
            description: r.description || '',
            qty: rawQty !== null && !Number.isNaN(rawQty) ? rawQty : null,
            uom: r.um || r.uom || ''
          });
          addedForCommessa++;
        });
      }
    }

    // Priorita 3: fallback sui materiali della commessa (es. dati demo o documenti privi di righe)
    if (addedForCommessa === 0) {
      const matCandidates = (c.materials || []).filter(
        m =>
          !m.is_excluded &&
          (Boolean(m.linked_em_id) ||
            m.receipt_status === 'ricevuto_doc' ||
            (m.source_type !== 'warehouse' && m.receipt_status === 'pronto' && m.qty_em && Number(m.qty_em) > 0))
      );
      matCandidates.forEach((m, rowIdx) => {
        const emDoc = (m.linked_em_id ? docLookup.get(m.linked_em_id) : null) || emDocs[0] || null;
        const ofDoc = (m.linked_of_id ? docLookup.get(m.linked_of_id) : null) || ofDocs[0] || null;
        const rawQty = m.qty_em !== null && m.qty_em !== undefined && m.qty_em !== ''
          ? Number(m.qty_em)
          : (m.qty_of ?? m.qty_oc ?? null);
        pushItem(base, {
          em_doc_id: emDoc?.id || ofDoc?.id || '',
          source_doc_key: m.id || 'MAT',
          row_idx: rowIdx,
          em_number: emDoc?.doc_number || (ofDoc ? `OF ${ofDoc.doc_number}` : 'EM'),
          em_date: emDoc?.doc_date || ofDoc?.actual_receipt_date || '',
          supplier: emDoc?.contact_name || ofDoc?.contact_name || '—',
          item_code: m.item_code || '',
          description: m.description || '',
          qty: rawQty !== null && !Number.isNaN(Number(rawQty)) ? Number(rawQty) : null,
          uom: m.uom || ''
        });
        addedForCommessa++;
      });
    }
  }

  return items;
}

export function generatePrintHtml(mode, commesseList, ctx) {
  const { giobbyDocs, todayStr, selectedSede, currentUser, getEffectiveMaterialStatus, getMaterialDiscrepancies, isSupplierDelayed, materialStatusMeta } = ctx;
  const docLookup = buildDocLookup(giobbyDocs);
  const getDoc = id => docLookup.get(id) || docLookup.get(String(id)) || null;
  const getDocs = (c, type = null) => resolveCommessaDocs(c, docLookup, type);

  const showSede = selectedSede === 'ALL';
  const sedeLabel = selectedSede === 'ALL'
    ? 'Tutte le sedi autorizzate'
    : (SEDI_CONFIG.find(s => s.sede_code === selectedSede)?.label || selectedSede);

  const modeTitles = {
    sintetica: 'A. Stampa Sintetica Commesse',
    spunta: 'B. Stampa Operativa / Spunta Materiali',
    completa: 'C. Stampa Completa Commesse',
    note_promemoria: 'D. Stampa Note Operative e Promemoria',
    magazzino_em: 'E. Giacenza Magazzino (Articoli con EM · Senza DDT Uscita)'
  };

  const asOfDate = ctx.asOfDate || null;
  const fromDate = ctx.fromDate || null;
  const preFilteredMagItems = mode === 'magazzino_em' && Array.isArray(ctx.warehouseItems) ? ctx.warehouseItems : null;
  const targetListForHeader = mode === 'magazzino_em'
    ? (preFilteredMagItems
        ? Array.from(new Set(preFilteredMagItems.map(i => i.commessa_id)))
        : commesseList.filter(c => isCommessaInMagazzino(c, docLookup, { asOfDate, fromDate })))
    : commesseList;

  const dateLabel = mode === 'magazzino_em'
    ? (fromDate
        ? `Periodo giacenza: Dal ${fmtDate(fromDate)} al ${fmtDate(asOfDate || todayStr)}`
        : (asOfDate ? `Giacenza al: ${fmtDate(asOfDate)}` : `Data stampa: ${fmtDate(todayStr)}`))
    : `Data stampa: ${fmtDate(todayStr)}`;

  const headerHtml = `
    <div class="print-doc-header">
      <div>
        <div class="print-kicker">NUOVO CRUSCOTTO COMMESSE · REPORT OPERATIVO</div>
        <h1>${esc(modeTitles[mode] || 'Stampa')}</h1>
      </div>
      <div class="print-meta">
        <div><strong>Sede:</strong> ${esc(sedeLabel)}</div>
        <div><strong>Utente:</strong> ${esc(currentUser)}</div>
        <div><strong>${dateLabel}</strong> · <strong>Commesse:</strong> ${targetListForHeader.length}</div>
      </div>
    </div>
  `;

  if (mode !== 'magazzino_em' && targetListForHeader.length === 0) {
    return `${headerHtml}<p class="print-empty">Nessuna commessa selezionata o corrispondente ai filtri attuali.</p>`;
  }

  // A. STAMPA SINTETICA
  if (mode === 'sintetica') {
    const rowsHtml = commesseList
      .map(c => {
        const ofDocs = getDocs(c, 'OF');
        const pct = computeCompletionPct(c);
        const fornTxt = ofDocs.length
          ? ofDocs
              .map(({ doc }) => {
                const emDocs = getDocs(c, 'EM');
                const hasEm = (c.materials || []).some(m => m.linked_of_id === doc.id && (m.linked_em_id || m.is_ready)) ||
                  emDocs.some(e => (e.doc.contact_name || '').toLowerCase() === (doc.contact_name || '').toLowerCase() || emDocs.length === 1);
                const rec = Boolean(doc.actual_receipt_date || doc.doc_status === 'GOOD_RECEIVED' || hasEm);
                const delayed = !rec && isSupplierDelayed(doc, c);
                const tag = rec ? (doc.actual_receipt_date ? `EM ${fmtDate(doc.actual_receipt_date)}` : 'EM Ricevuta') : delayed ? 'IN RITARDO' : 'In attesa';
                return `<div><strong>${esc(doc.contact_name)}</strong> (Prev: ${fmtDate(doc.expected_date)} · ${tag})</div>`;
              })
              .join('')
          : c.no_of_needed
            ? 'Senza OF (Non richiesto)'
            : c.purchase_type === 'warehouse'
            ? 'Solo da magazzino'
            : 'Nessun OF';

        const lavTxt = (c.workings || [])
          .filter(w => w.is_required)
          .map(w => {
            const cat = WORKINGS_CATALOG.find(x => x.code === w.code);
            const label = (cat && cat.is_custom && w.custom_text) ? w.custom_text : (cat ? cat.label : w.code);
            return `${label} [${w.status}]`;
          })
          .join(', ') || '—';

        return `<tr>
          <td><strong>${esc(c.quote_code)}</strong></td>
          ${showSede ? `<td>${esc(c.sede_code.toUpperCase())}</td>` : ''}
          <td><strong>${esc((c.client_name || '').toUpperCase())}</strong><div class="p-sub">${esc(c.agent_name)}</div></td>
          <td>${fmtDate(c.deadline_date)}</td>
          <td>${fornTxt}</td>
          <td>${esc(lavTxt)}</td>
          <td><strong>${pct}%</strong><div class="p-sub">${esc(c.operational_status)}</div></td>
        </tr>`;
      })
      .join('');

    return `${headerHtml}
      <table class="print-table">
        <thead>
          <tr>
            <th>Commessa</th>
            ${showSede ? '<th>Sede</th>' : ''}
            <th>Cliente / Agente</th>
            <th>Pronta entro</th>
            <th>Fornitori &amp; Ritardi</th>
            <th>Lavorazioni</th>
            <th>Avanz.</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>`;
  }

  // B. STAMPA OPERATIVA / SPUNTA
  if (mode === 'spunta') {
    const blocks = commesseList
      .map(c => {
        const mats = (c.materials || []).filter(m => !m.is_excluded);
        const matRows = mats.length
          ? mats
              .map(m => {
                const ofDoc = m.linked_of_id ? getDoc(m.linked_of_id) : null;
                const emDoc = m.linked_em_id ? getDoc(m.linked_em_id) : null;
                const stKey = getEffectiveMaterialStatus(m);
                const stLabel = materialStatusMeta[stKey]?.label || stKey;
                const disc = getMaterialDiscrepancies(m);
                const src = m.source_type === 'warehouse' ? 'Magazzino' : m.source_type === 'purchase' ? 'Acquistato' : 'Da ordinare';
                return `<tr>
                  <td><code>${esc(m.item_code || '—')}</code><br/><strong>${esc(m.description)}</strong>${disc.length ? `<div class="p-warn">⚠ ${esc(disc.join(' · '))}</div>` : ''}</td>
                  <td>${esc(src)}</td>
                  <td>OC: ${m.qty_oc ?? '—'} ${esc(m.uom || '')}<br/>OF: ${m.qty_of ?? '—'} · EM: ${m.qty_em ?? '—'}</td>
                  <td>${ofDoc ? esc(ofDoc.doc_number) : '—'}<br/>${emDoc ? esc(emDoc.doc_number) : '—'}</td>
                  <td>${esc(stLabel)}</td>
                  <td class="p-center">${m.is_ready ? '☑ Sì' : '☐ ___'}</td>
                </tr>`;
              })
              .join('')
          : '<tr><td colspan="6">Nessun materiale attivo.</td></tr>';

        return `<div class="print-block">
          <div class="print-block-head">
            <div><strong>${esc(c.quote_code)}</strong> — ${esc(c.client_name)} (${esc(c.agent_name)})</div>
            <div>Pronta entro: <strong>${fmtDate(c.deadline_date)}</strong> · Avanz.: <strong>${computeCompletionPct(c)}%</strong></div>
          </div>
          <table class="print-table">
            <thead>
              <tr>
                <th>Codice &amp; Materiale</th>
                <th>Origine</th>
                <th>Q.tà OC / OF / EM</th>
                <th>Doc OF / EM</th>
                <th>Stato doc.</th>
                <th>Pronto</th>
              </tr>
            </thead>
            <tbody>${matRows}</tbody>
          </table>
        </div>`;
      })
      .join('');

    return `${headerHtml}<p class="p-note-top">Nota: le caselle stampate (☐) servono esclusivamente per la spunta manuale su carta e non modificano i dati digitali.</p>${blocks}`;
  }

  // C. STAMPA COMPLETA
  if (mode === 'completa') {
    const blocks = commesseList
      .map(c => {
        const docs = getDocs(c);
        const ofDocs = getDocs(c, 'OF');
        const pct = computeCompletionPct(c);
        const docsStr = docs.map(({ doc, link_source }) => `${doc.doc_type} ${doc.doc_number} (${link_source})`).join(' · ') || 'Nessuno';
        const fornStr = ofDocs.map(({ doc }) => `${doc.contact_name} [${doc.doc_number} · Prev: ${fmtDate(doc.expected_date)} · EM: ${fmtDate(doc.actual_receipt_date)}]`).join('<br/>') || (c.no_of_needed ? 'Senza OF (Non richiesto)' : 'Solo magazzino / Nessun OF');

        const matRows = (c.materials || [])
          .map(m => {
            const stKey = getEffectiveMaterialStatus(m);
            const disc = getMaterialDiscrepancies(m);
            return `<tr class="${m.is_excluded ? 'p-muted' : ''}">
              <td>${esc(m.item_code || '—')} · ${esc(m.description)} ${m.is_excluded ? '(ESCLUSO)' : ''}</td>
              <td>${esc(m.source_type)}</td>
              <td>OC ${m.qty_oc ?? '—'} / OF ${m.qty_of ?? '—'} / EM ${m.qty_em ?? '—'} ${esc(m.uom || '')}</td>
              <td>${esc(materialStatusMeta[stKey]?.label || stKey)}${disc.length ? ` · ⚠ ${esc(disc.join(', '))}` : ''}</td>
              <td>Pronto: <strong>${m.is_ready ? 'Sì' : 'No'}</strong></td>
            </tr>`;
          })
          .join('');

        const workStr = (c.workings || [])
          .filter(w => w.is_required)
          .map(w => {
            const cat = WORKINGS_CATALOG.find(x => x.code === w.code);
            const label = (cat && cat.is_custom && w.custom_text) ? w.custom_text : (cat ? cat.label : w.code);
            const catName = cat?.category === 'to_define' ? 'Da definire' : cat?.category === 'external' ? 'Esterna' : 'Interna';
            return `${label} (${catName}): <strong>${esc(w.status)}</strong>`;
          })
          .join(' · ') || 'Nessuna lavorazione richiesta';

        const openRems = (c.reminders || []).filter(r => !r.done);
        const doneRems = (c.reminders || []).filter(r => r.done);

        return `<div class="print-block">
          <div class="print-block-head">
            <div><strong>${esc(c.quote_code)}</strong> — ${esc(c.client_name)} · Rif. Genesy: ${esc(c.genesy_quote_id)}</div>
            <div>Sede: <strong>${esc(c.sede_code.toUpperCase())}</strong> · Pronta entro: <strong>${fmtDate(c.deadline_date)}</strong> · Stato: <strong>${esc(c.operational_status)} (${pct}%)</strong></div>
          </div>
          <div class="print-kv">
            <div><strong>Agente:</strong> ${esc(c.agent_name)}</div>
            <div><strong>Documenti Giobby:</strong> ${esc(docsStr)}</div>
            <div><strong>Fornitori:</strong> ${fornStr}</div>
            <div><strong>Lavorazioni:</strong> ${workStr}</div>
          </div>
          <table class="print-table" style="margin-top:6px;">
            <thead><tr><th>Materiale</th><th>Origine</th><th>Quantità</th><th>Stato &amp; Discrepanze</th><th>Verifiche</th></tr></thead>
            <tbody>${matRows || '<tr><td colspan="5">Nessun materiale.</td></tr>'}</tbody>
          </table>
          <div class="print-kv" style="margin-top:6px;">
            <div><strong>Note operative:</strong> ${esc(c.operational_notes || '—')}</div>
            <div><strong>Note Genesy (sola lettura):</strong> ${esc(c.genesy_notes || '—')}</div>
            <div><strong>Promemoria aperti (${openRems.length}):</strong> ${openRems.length ? openRems.map(r => `${esc(r.text)} [Scad: ${fmtDate(r.due_date)}${r.assignee ? ', ' + esc(r.assignee) : ''}]`).join(' | ') : 'Nessuno'}</div>
            <div><strong>Promemoria completati (${doneRems.length}):</strong> ${doneRems.length ? doneRems.map(r => esc(r.text)).join(' | ') : 'Nessuno'}</div>
          </div>
        </div>`;
      })
      .join('');

    return `${headerHtml}${blocks}`;
  }

  // D. STAMPA NOTE E PROMEMORIA
  if (mode === 'note_promemoria') {
    const withNotesOrRems = commesseList.filter(
      c => (c.operational_notes && c.operational_notes.trim().length > 0) || (c.reminders && c.reminders.length > 0)
    );
    if (withNotesOrRems.length === 0) {
      return `${headerHtml}<p class="print-empty">Nessuna commessa con note operative o promemoria tra quelle selezionate/filtrate.</p>`;
    }

    const blocks = withNotesOrRems
      .map(c => {
        const rems = c.reminders || [];
        const remRows = rems.length
          ? rems
              .map(r => {
                const overdue = !r.done && r.due_date && r.due_date < todayStr;
                const statusTxt = r.done ? 'Completato' : overdue ? 'SCADUTO' : 'Aperto';
                return `<tr class="${overdue ? 'p-row-overdue' : ''}">
                  <td>${esc(r.text)}</td>
                  <td>${esc(r.assignee || '—')}</td>
                  <td>${fmtDate(r.due_date)}</td>
                  <td><strong>${statusTxt}</strong></td>
                </tr>`;
              })
              .join('')
          : '<tr><td colspan="4">Nessun promemoria inserito.</td></tr>';

        return `<div class="print-block">
          <div class="print-block-head">
            <div><strong>${esc(c.quote_code)}</strong> — ${esc(c.client_name)} (${esc(c.agent_name)})</div>
            <div>Pronta entro: ${fmtDate(c.deadline_date)}</div>
          </div>
          ${c.operational_notes && c.operational_notes.trim() ? `<div class="print-op-note"><strong>Nota operativa:</strong> ${esc(c.operational_notes)}</div>` : ''}
          <table class="print-table">
            <thead><tr><th>Attività / Promemoria</th><th>Responsabile</th><th>Scadenza</th><th>Stato</th></tr></thead>
            <tbody>${remRows}</tbody>
          </table>
        </div>`;
      })
      .join('');

    return `${headerHtml}${blocks}`;
  }

  // E. STAMPA GIACENZA MAGAZZINO (EM SENZA DDT)
  if (mode === 'magazzino_em') {
    const items = preFilteredMagItems || extractWarehouseArticles(targetListForHeader, docLookup, { asOfDate, warehouseValuations: ctx.warehouseValuations });
    if (items.length === 0) {
      return `${headerHtml}<p class="print-empty">Nessun articolo con Entrata Merce (EM) e senza DDT di uscita trovato per i filtri o la data selezionata.</p>`;
    }

    const uniqueCommesseCount = new Set(items.map(i => i.commessa_id)).size;
    const totalsByUom = summarizeWarehouseTotalsByUom(items);
    const totalsText = totalsByUom.length
      ? totalsByUom.map(t => `${t.total.toLocaleString('it-IT', { maximumFractionDigits: 3 })} ${t.uom}`).join('  ·  ')
      : '—';

    const rowsHtml = items
      .map(item => {
        const qtyTxt = item.qty !== null ? `${item.qty.toLocaleString('it-IT', { maximumFractionDigits: 3 })}${item.uom ? ' ' + item.uom : ''}` : '—';
        const rifParts = [];
        if (item.of_refs) rifParts.push(`OF ${item.of_refs}`);
        if (item.oc_refs) rifParts.push(`OC ${item.oc_refs}`);
        const laterNote = item.later_ddts && item.later_ddts.length
          ? `<div class="p-sub">Uscita successiva: ${item.later_ddts.map(d => `DDT ${esc(d.doc_number)} (${fmtDate(d.doc_date)})`).join(', ')}</div>`
          : '';
        return `<tr>
          <td><strong>${esc(item.quote_code)}</strong>${item.oc_refs ? `<div class="p-sub">OC ${esc(item.oc_refs)}</div>` : ''}</td>
          <td><strong>${esc((item.client_name || '').toUpperCase())}</strong><div class="p-sub">${esc(item.agent_name)}</div></td>
          <td><strong>EM ${esc(item.em_number)}</strong><div class="p-sub">${fmtDate(item.em_date)}</div></td>
          <td>${esc(item.supplier)}${rifParts.length ? `<div class="p-sub">${esc(rifParts.join(' · '))}</div>` : ''}</td>
          <td><code>${esc(item.item_code || '—')}</code></td>
          <td><strong>${esc(item.description || '—')}</strong>${item.notes ? `<div class="p-sub">📝 ${esc(item.notes)}</div>` : ''}${laterNote}</td>
          <td class="p-center"><strong>${esc(qtyTxt)}</strong></td>
          <td class="p-center">${fmtDate(item.deadline_date)}</td>
          <td class="p-center">☐ ___</td>
        </tr>`;
      })
      .join('');

    const filterNote = ctx.warehouseFilterSummary ? `<div style="margin-top:2px;"><strong>Filtri attivi:</strong> ${esc(ctx.warehouseFilterSummary)}</div>` : '';

    return `${headerHtml}
      <div class="p-note-top">
        Riepilogo articoli presenti in magazzino (con Entrata Merce registrata e senza DDT di uscita${asOfDate ? ` alla data <strong>${fmtDate(asOfDate)}</strong>` : ''}): <strong>${uniqueCommesseCount} commesse</strong> · <strong>${items.length} righe articolo</strong>.
        ${filterNote}
      </div>
      <table class="print-table print-table-magazzino">
        <colgroup>
          <col style="width:9%">
          <col style="width:13%">
          <col style="width:10%">
          <col style="width:12%">
          <col style="width:10%">
          <col style="width:23%">
          <col style="width:8.5%">
          <col style="width:8.5%">
          <col style="width:6%">
        </colgroup>
        <thead>
          <tr>
            <th>Commessa</th>
            <th>Cliente / Agente</th>
            <th>Documento EM</th>
            <th>Fornitore / Rif. OF</th>
            <th>Codice Articolo</th>
            <th>Descrizione Articolo in Magazzino</th>
            <th class="p-center">Q.tà EM</th>
            <th class="p-center">Pronta entro</th>
            <th class="p-center">Spunta</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
        <tfoot>
          <tr>
            <td colspan="9" style="background:#f0fdfa;font-weight:700;color:#0f766e;padding:5px 6px;">
              Totali in giacenza per U.M.: ${esc(totalsText)}
            </td>
          </tr>
        </tfoot>
      </table>`;
  }

  return `${headerHtml}<p class="print-empty">Modalità di stampa non riconosciuta.</p>`;
}

// ---------------- Generatore Excel (.xlsx OpenXML nativo stampabile) ----------------
function xmlEsc(str) {
  return String(str ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colLetter(idx) {
  let n = idx + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipStore(entries) {
  const enc = new TextEncoder();
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((Math.max(now.getFullYear(), 1980) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const dataBytes = typeof entry.data === 'string' ? enc.encode(entry.data) : entry.data;
    const crc = crc32(dataBytes);
    const size = dataBytes.length;

    // Local File Header (30 bytes + name)
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8
    lv.setUint16(8, 0, true); // Store
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);
    localChunks.push(lh, dataBytes);

    // Central Directory Header (46 bytes + name)
    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centralChunks.push(ch);

    offset += lh.length + dataBytes.length;
  }

  let centralSize = 0;
  for (const c of centralChunks) centralSize += c.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalSize = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalSize);
  let pos = 0;
  for (const chunk of localChunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  for (const chunk of centralChunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  out.set(eocd, pos);
  return out;
}

export function generateWarehouseXlsxBytes(commesseList, ctx) {
  const { giobbyDocs, todayStr, selectedSede, currentUser } = ctx;
  const asOfDate = ctx.asOfDate || null;
  const fromDate = ctx.fromDate || null;
  const docLookup = buildDocLookup(giobbyDocs);
  const preFilteredItems = Array.isArray(ctx.warehouseItems) ? ctx.warehouseItems : null;
  const targetCommesse = preFilteredItems
    ? null
    : (commesseList || []).filter(c => isCommessaInMagazzino(c, docLookup, { asOfDate, fromDate }));
  const items = preFilteredItems || extractWarehouseArticles(targetCommesse, docLookup, { asOfDate, fromDate, warehouseValuations: ctx.warehouseValuations });
  const uniqueCommesseCount = preFilteredItems
    ? new Set(items.map(i => i.commessa_id)).size
    : targetCommesse.length;
  const totalsByUom = summarizeWarehouseTotalsByUom(items);
  const valSummary = summarizeWarehouseValuation(items);

  const sedeLabel = selectedSede === 'ALL'
    ? 'Tutte le sedi autorizzate'
    : (SEDI_CONFIG.find(s => s.sede_code === selectedSede)?.label || selectedSede || 'Parquet Romagna');

  const sheetName = 'Giacenza Magazzino';
  const headers = [
    'Commessa',
    'Cliente',
    'Agente',
    'N° EM',
    'Data EM',
    'Fornitore',
    'Rif. OF / OC',
    'Codice Articolo',
    'Descrizione Articolo',
    'Q.tà EM',
    'U.M.',
    'Prezzo Unit. Netto (€)',
    'Valore Totale (€)',
    'Rif. Fattura Fornitore',
    'Pronta entro',
    'Spunta / Note'
  ];
  const colWidths = [11, 26, 18, 12, 12, 24, 16, 20, 44, 11, 8, 14, 15, 22, 13, 24];
  const lastColLetter = colLetter(headers.length - 1); // P

  const inlineStrCell = (ref, styleIdx, text) =>
    `<c r="${ref}" t="inlineStr" s="${styleIdx}"><is><t xml:space="preserve">${xmlEsc(text)}</t></is></c>`;

  const numberCell = (ref, styleIdx, num) =>
    `<c r="${ref}" s="${styleIdx}"><v>${Number(num)}</v></c>`;

  const rowsXml = [];

  // Riga 1: Titolo
  const titleSuffix = fromDate
    ? ` (DAL ${fmtDate(fromDate)} AL ${fmtDate(asOfDate || todayStr)})`
    : (asOfDate ? ` (AL ${fmtDate(asOfDate)})` : '');
  const r1Cells = [
    inlineStrCell('A1', 1, `GIACENZA MAGAZZINO — ARTICOLI CON ENTRATA MERCE (EM) E SENZA DDT DI USCITA${titleSuffix}`),
    ...Array.from({ length: headers.length - 1 }, (_, idx) => `<c r="${colLetter(idx + 1)}1" s="1"/>`)
  ].join('');
  rowsXml.push(`<row r="1" ht="26" customHeight="1">${r1Cells}</row>`);

  // Riga 2: Metadati + filtri applicati + Valore Totale
  const valMeta = `   |   Valore Totale: € ${valSummary.totalValueEur.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${valSummary.valuedCount}/${valSummary.totalCount} valorizzati)`;
  const filterPart = ctx.warehouseFilterSummary ? `   |   Filtri: ${ctx.warehouseFilterSummary}` : '';
  const dateMeta = fromDate
    ? `Periodo: Dal ${fmtDate(fromDate)} al ${fmtDate(asOfDate || todayStr)}`
    : `Giacenza al: ${fmtDate(asOfDate || todayStr)}`;
  const metaText = `Sede: ${sedeLabel}   |   ${dateMeta}   |   Operatore: ${currentUser || 'ADMIN'}   |   Commesse: ${uniqueCommesseCount}   |   Articoli: ${items.length}${valMeta}${filterPart}`;
  const r2Cells = [
    inlineStrCell('A2', 2, metaText),
    ...Array.from({ length: headers.length - 1 }, (_, idx) => `<c r="${colLetter(idx + 1)}2" s="2"/>`)
  ].join('');
  rowsXml.push(`<row r="2" ht="22" customHeight="1">${r2Cells}</row>`);

  // Riga 3: Separatore
  rowsXml.push(`<row r="3" ht="8" customHeight="1"/>`);

  // Riga 4: Intestazione tabella
  const r4Cells = headers.map((h, i) => inlineStrCell(`${colLetter(i)}4`, 3, h)).join('');
  rowsXml.push(`<row r="4" ht="24" customHeight="1">${r4Cells}</row>`);

  // Righe 5..N: Articoli
  let currentRow = 5;
  if (items.length === 0) {
    const emptyCells = [
      inlineStrCell(`A${currentRow}`, 4, 'Nessun articolo presente in magazzino (con EM e senza DDT di uscita) per i filtri selezionati.'),
      ...Array.from({ length: headers.length - 1 }, (_, idx) => `<c r="${colLetter(idx + 1)}${currentRow}" s="4"/>`)
    ].join('');
    rowsXml.push(`<row r="${currentRow}" ht="22" customHeight="1">${emptyCells}</row>`);
    currentRow++;
  } else {
    items.forEach((item, idx) => {
      const isZebra = idx % 2 === 1;
      const sText = isZebra ? 8 : 4;
      const sBold = isZebra ? 9 : 5;
      const sCenter = isZebra ? 10 : 6;
      const sNum = isZebra ? 11 : 7;
      const sEur = isZebra ? 14 : 13;

      const rifParts = [];
      if (item.of_refs) rifParts.push(`OF ${item.of_refs}`);
      if (item.oc_refs) rifParts.push(`OC ${item.oc_refs}`);
      const rifText = rifParts.length ? rifParts.join(' · ') : '—';
      const invRefText = item.invoice_number
        ? `Fatt. ${item.invoice_number}${item.invoice_date ? ` (${fmtDate(item.invoice_date)})` : ''}`
        : '—';
      const laterDdtTxt = item.later_ddts && item.later_ddts.length
        ? `Uscito dopo il ${fmtDate(asOfDate)}: ${item.later_ddts.map(d => `DDT ${d.doc_number} del ${fmtDate(d.doc_date)}`).join(', ')}`
        : '';
      const noteParts = ['[  ]'];
      if (item.notes) noteParts.push(item.notes);
      if (laterDdtTxt) noteParts.push(laterDdtTxt);
      const noteText = noteParts.join(' ');

      const descLines = Math.max(1, Math.ceil((item.description || '').length / 40));
      const suppLines = Math.max(1, Math.ceil((item.supplier || '').length / 22));
      const noteLines = Math.max(1, Math.ceil(noteText.length / 22));
      const maxLines = Math.max(descLines, suppLines, noteLines);
      const rowHeight = Math.max(20, Math.min(90, Math.round(maxLines * 14.5)));

      const rowCells = [
        inlineStrCell(`A${currentRow}`, sBold, item.quote_code),
        inlineStrCell(`B${currentRow}`, sBold, (item.client_name || '').toUpperCase()),
        inlineStrCell(`C${currentRow}`, sText, item.agent_name),
        inlineStrCell(`D${currentRow}`, sCenter, item.em_number || '—'),
        inlineStrCell(`E${currentRow}`, sCenter, fmtDate(item.em_date)),
        inlineStrCell(`F${currentRow}`, sText, item.supplier),
        inlineStrCell(`G${currentRow}`, sText, rifText),
        inlineStrCell(`H${currentRow}`, sText, item.item_code || '—'),
        inlineStrCell(`I${currentRow}`, sText, item.description || '—'),
        item.qty !== null && !Number.isNaN(item.qty)
          ? numberCell(`J${currentRow}`, sNum, item.qty)
          : inlineStrCell(`J${currentRow}`, sCenter, '—'),
        inlineStrCell(`K${currentRow}`, sCenter, item.uom || '—'),
        item.unit_price !== null && item.unit_price !== undefined && !Number.isNaN(Number(item.unit_price))
          ? numberCell(`L${currentRow}`, sEur, item.unit_price)
          : inlineStrCell(`L${currentRow}`, sCenter, '—'),
        item.total_price !== null && item.total_price !== undefined && !Number.isNaN(Number(item.total_price))
          ? numberCell(`M${currentRow}`, sEur, item.total_price)
          : inlineStrCell(`M${currentRow}`, sCenter, '—'),
        inlineStrCell(`N${currentRow}`, sText, invRefText),
        inlineStrCell(`O${currentRow}`, sCenter, fmtDate(item.deadline_date)),
        inlineStrCell(`P${currentRow}`, sText, noteText)
      ].join('');

      rowsXml.push(`<row r="${currentRow}" ht="${rowHeight}" customHeight="1">${rowCells}</row>`);
      currentRow++;
    });
  }

  const lastItemRow = Math.max(4, currentRow - 1);
  const autoFilterEndRow = Math.max(4, items.length > 0 ? lastItemRow : 5);
  const merges = [`<mergeCell ref="A1:${lastColLetter}1"/>`, `<mergeCell ref="A2:${lastColLetter}2"/>`];
  if (items.length === 0) {
    merges.push(`<mergeCell ref="A5:${lastColLetter}5"/>`);
  }

  let lastDataRow = lastItemRow;
  if (items.length > 0) {
    const spacerRow = currentRow;
    const totalsRow = currentRow + 1;
    rowsXml.push(`<row r="${spacerRow}" ht="8" customHeight="1"/>`);
    const totalsSummary = totalsByUom.length
      ? totalsByUom.map(t => `${t.uom}: ${t.total.toLocaleString('it-IT', { maximumFractionDigits: 3 })}`).join('   |   ')
      : '—';
    const valTotalStr = `€ ${valSummary.totalValueEur.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const totalsCells = [
      inlineStrCell(`A${totalsRow}`, 12, `TOTALI IN GIACENZA:   ${totalsSummary}   |   VALORE TOTALE NETTO: ${valTotalStr} (${valSummary.valuedCount}/${valSummary.totalCount} articoli valorizzati su ${uniqueCommesseCount} commesse)`),
      ...Array.from({ length: headers.length - 1 }, (_, idx) => `<c r="${colLetter(idx + 1)}${totalsRow}" s="12"/>`)
    ].join('');
    rowsXml.push(`<row r="${totalsRow}" ht="22" customHeight="1">${totalsCells}</row>`);
    merges.push(`<mergeCell ref="A${totalsRow}:${lastColLetter}${totalsRow}"/>`);
    lastDataRow = totalsRow;
  }

  const colsXml = colWidths
    .map((w, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`)
    .join('');

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
  <dimension ref="A1:${lastColLetter}${lastDataRow}"/>
  <sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
  <sheetFormatPr defaultRowHeight="18"/>
  <cols>${colsXml}</cols>
  <sheetData>${rowsXml.join('')}</sheetData>
  <mergeCells count="${merges.length}">${merges.join('')}</mergeCells>
  <autoFilter ref="A4:${lastColLetter}${autoFilterEndRow}"/>
  <printOptions horizontalCentered="1" gridLines="1"/>
  <pageMargins left="0.25" right="0.25" top="0.45" bottom="0.45" header="0.2" footer="0.2"/>
  <pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/>
  <headerFooter>
    <oddHeader>&amp;L&amp;8Nuovo Cruscotto Commesse&amp;R&amp;8${xmlEsc(sedeLabel)} · ${xmlEsc(fmtDate(todayStr))}</oddHeader>
    <oddFooter>&amp;LGiacenza Magazzino (EM senza DDT)&amp;RPagina &amp;P di &amp;N</oddFooter>
  </headerFooter>
</worksheet>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2">
    <numFmt numFmtId="164" formatCode="#,##0.###"/>
    <numFmt numFmtId="165" formatCode="#,##0.00\ &quot;€&quot;"/>
  </numFmts>
  <fonts count="5">
    <font><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
    <font><b/><sz val="13"/><color rgb="FF0F766E"/><name val="Calibri"/></font>
    <font><i/><sz val="10"/><color rgb="FF334155"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
  </fonts>
  <fills count="5">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF0F766E"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF0FDFA"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/></patternFill></fill>
  </fills>
  <borders count="3">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
    <border>
      <left style="thin"><color rgb="FF0F766E"/></left>
      <right style="thin"><color rgb="FF0F766E"/></right>
      <top style="thin"><color rgb="FF0F766E"/></top>
      <bottom style="thin"><color rgb="FF0F766E"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="15">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="3" fillId="2" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="4" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="164" fontId="4" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="4" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top" wrapText="1"/></xf>
    <xf numFmtId="164" fontId="4" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="0" fontId="4" fillId="3" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="165" fontId="4" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
    <xf numFmtId="165" fontId="4" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top"/></xf>
  </cellXfs>
  <cellStyles count="1">
    <cellStyle name="Normal" xfId="0" builtinId="0"/>
  </cellStyles>
</styleSheet>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <fileVersion appName="xl"/>
  <bookViews><workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="14000"/></bookViews>
  <sheets><sheet name="${xmlEsc(sheetName)}" sheetId="1" r:id="rId1"/></sheets>
  <definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">&apos;${xmlEsc(sheetName)}&apos;!$1:$4</definedName></definedNames>
</workbook>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  return buildZipStore([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml }
  ]);
}

export function generateWarehouseXlsxBlob(commesseList, ctx) {
  const bytes = generateWarehouseXlsxBytes(commesseList, ctx);
  return new Blob([bytes], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  });
}

export function generateCsvContent(commesseList, ctx) {
  const { giobbyDocs, isSupplierDelayed } = ctx;
  const getDoc = id => giobbyDocs.find(d => d.id === id) || null;
  const csvEsc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;

  const headers = [
    'Codice Commessa',
    'Sede',
    'Cliente',
    'Agente',
    'Tipologia',
    'Pronta entro',
    'Fornitori',
    'Ritardi Fornitore',
    'DDT Uscita',
    'Stato',
    'Avanzamento %',
    'Promemoria Aperti',
    'Note Operative'
  ];

  const lines = [headers.map(csvEsc).join(';')];
  commesseList.forEach(c => {
    const docs = (c.docs || []).map(l => getDoc(l.doc_id)).filter(Boolean);
    const ofs = docs.filter(d => d.doc_type === 'OF');
    const ddts = docs.filter(d => d.doc_type === 'DDT');
    const delayed = ofs.some(d => isSupplierDelayed(d, c)) ? 'SI' : 'NO';
    const openRems = (c.reminders || []).filter(r => !r.done).length;

    lines.push(
      [
        c.quote_code,
        c.sede_code,
        c.client_name,
        c.agent_name,
        c.purchase_type,
        c.deadline_date || '',
        ofs.map(d => `${d.contact_name} (${d.doc_number})`).join(' | '),
        delayed,
        ddts.map(d => d.doc_number).join(' | '),
        c.operational_status,
        computeCompletionPct(c),
        openRems,
        c.operational_notes || ''
      ]
        .map(csvEsc)
        .join(';')
    );
  });

  return '\uFEFF' + lines.join('\r\n');
}
