import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_ROOT } from '../env.js';
import { readJsonCached } from '../safe-json.js';
import { readPillarStore, buildDdtAliasKey } from '../genesy-hub-store.js';
import { parseFatturaPaXml } from '../nc/invoice-pdf-parser.js';
import { buildGiobbyDocUrl } from './giobby-live.js';

let priceIndexCache = { ts: 0, index: null };
const xmlInvoiceCache = new Map();

export function resetPurchasePriceCache() {
  priceIndexCache = { ts: 0, index: null };
}

function normText(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOP = new Set(['di', 'da', 'per', 'con', 'del', 'della', 'in', 'su', 'mm', 'cm', 'mq', 'ml', 'kg', 'lt', 'conf', 'riferimento', 'odv', 'ddt', 'parquet', 'pavimento']);

const NON_MATERIAL_RX = /sconto|differenza|trasporto|spediz|consegna\s+presso|imball|preavviso|ns\.?\s*doc|riferimento|rif\.|^posa\b|^sola\s+posa\b|manodopera|acconto|saldo\b|smontaggio|smaltimento|contributo\s+cliente|realizzazione\s+lavoro\s+come\s+sopra|graffiatura|predisposizione|sottofondo|levigatura|verniciatura|lamatura|ripristino|trattamento\b/i;

export function isNonMaterialRow(desc = '') {
  return NON_MATERIAL_RX.test(String(desc || '').trim());
}

function extractTokens(str) {
  return normText(str)
    .split(' ')
    .filter(w => w.length >= 2 && !STOP.has(w) && !/^\d+$/.test(w));
}

function extractDimensions(str) {
  const out = new Set();
  const matches = String(str || '').toLowerCase().match(/\b\d{1,3}(?:[.,]\d+)?\s*[x×]\s*\d{1,4}(?:[.,]\d+)?(?:\s*\/\s*\d{1,4}(?:[.,]\d+)?)?/g) || [];
  for (const raw of matches) {
    const clean = raw.replace(/\s+/g, '').replace('×', 'x');
    const [a, bPart] = clean.split('x');
    if (!a || !bPart) continue;
    for (const b of bPart.split('/')) {
      if (!b) continue;
      const na = Number(a.replace(',', '.'));
      const nb = Number(b.replace(',', '.'));
      if (Number.isFinite(na) && Number.isFinite(nb)) {
        const lo = Math.min(na, nb);
        const hi = Math.max(na, nb);
        out.add(`${lo}x${hi}`);
      } else {
        out.add(`${a}x${b}`);
      }
    }
  }
  return [...out];
}

function dimsCompatible(aStr, bStr) {
  const da = extractDimensions(aStr);
  const db = extractDimensions(bStr);
  if (da.length === 0 || db.length === 0) return true;
  return da.some(x => db.includes(x));
}

export function buildPurchasePriceIndex(config, crusData = null) {
  if (priceIndexCache.index && (Date.now() - priceIndexCache.ts) < 5 * 60 * 1000) {
    return priceIndexCache.index;
  }

  const byCode = new Map();
  const byQuoteCode = new Map();
  const byCommessaId = new Map();
  const byOfNumber = new Map();
  const byToken = new Map();
  const entries = [];
  const seenEntries = new Set();

  const register = (code, desc, price, source, supplier = '', uom = '', meta = {}) => {
    const p = Number(price);
    if (!Number.isFinite(p) || p <= 0 || p > 350) return;
    if (isNonMaterialRow(desc)) return;
    const normUom = String(uom || '').trim().toUpperCase();
    if (normUom === 'MC' || normUom === 'M3' || normUom === 'CORPO') return;
    const c = normText(code);
    const originMeta = {
      origin_type: meta.origin_type || source,
      supplier: supplier || meta.supplier || '',
      doc_id: meta.doc_id || '',
      doc_type: meta.doc_type || '',
      doc_number: meta.doc_number || '',
      doc_date: meta.doc_date || '',
      ddt_ref: meta.ddt_ref || '',
      origin_code: String(code || '').trim(),
      origin_desc: String(desc || '').trim(),
      uom: normUom,
      giobby_url: meta.giobby_url || ''
    };
    if (c && !byCode.has(c)) {
      byCode.set(c, { price: p, source, desc, supplier: originMeta.supplier, uom: normUom, ...originMeta });
    }
    const tokens = extractTokens(desc);
    if (tokens.length >= 2) {
      const dedupKey = `${normText(desc)}|${p}|${originMeta.doc_number}|${originMeta.supplier}`;
      if (!seenEntries.has(dedupKey)) {
        seenEntries.add(dedupKey);
        const entry = {
          desc: normText(desc),
          tokens,
          dims: extractDimensions(originMeta.origin_desc || desc),
          supNorm: normText(originMeta.supplier),
          price: p,
          source,
          supplier: originMeta.supplier,
          uom: normUom,
          ...originMeta
        };
        entries.push(entry);
        for (const tok of new Set(tokens)) {
          let list = byToken.get(tok);
          if (!list) {
            list = [];
            byToken.set(tok, list);
          }
          list.push(entry);
        }
      }
    }
  };

  // 1. warehouseValuations da Nuovo Cruscotto (prezzi reali da fatture PDF/Giobby riconciliate)
  const valuations = crusData?.warehouseValuations || {};
  for (const val of Object.values(valuations)) {
    if (!val) continue;
    const qc = String(val.quote_code || '').toLowerCase().trim();
    const cid = String(val.commessa_id || '').replace(/^GEN-/i, '').toLowerCase().trim();
    const ofRef = String(val.of_ref || '').toLowerCase().trim();
    const tot = Number(val.total_price) || 0;
    if (qc && tot > 0) {
      byQuoteCode.set(qc, (byQuoteCode.get(qc) || 0) + tot);
    }
    if (cid && tot > 0) {
      byCommessaId.set(cid, (byCommessaId.get(cid) || 0) + tot);
    }
    if (ofRef && tot > 0) {
      byOfNumber.set(ofRef, (byOfNumber.get(ofRef) || 0) + tot);
    }
    if (val.unit_price > 0) {
      const invNum = String(val.invoice_number || '').trim();
      const sup = String(val.supplier_name || '').trim();
      const srcLabel = invNum
        ? `Fatt. ${invNum}${sup ? ` (${sup})` : ''}`
        : (sup ? `Storico (${sup})` : 'Storico Cruscotto (fattura non indicata)');
      register('', val.description, val.unit_price, srcLabel, sup, val.uom || '', {
        origin_type: val.source === 'pdf_invoice' ? 'Fattura PDF riconciliata' : (val.source === 'giobby_invoice' ? 'Fattura Giobby riconciliata' : 'Storico Cruscotto'),
        doc_number: invNum,
        doc_date: String(val.invoice_date || '').slice(0, 10),
        ddt_ref: String(val.ddt_ref || val.em_number || '').trim()
      });
    }
  }

  // 1a. Prezzi unitari netti storici da Fatture Acquisto Giobby (giobby_fta_refs_cache.json)
  const ftaCachePath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
  if (fs.existsSync(ftaCachePath)) {
    try {
      const ftaCache = readJsonCached(ftaCachePath) || {};
      const sortedFtas = Object.values(ftaCache).sort((a, b) => String(b?.docDate || '').localeCompare(String(a?.docDate || '')));
      for (const f of sortedFtas) {
        const sup = String(f?.supplier || '').trim();
        const docNum = String(f?.docNumber || '').trim();
        const docLabel = `Storico FTA ${docNum}${sup && sup !== '-' ? ` (${sup})` : ''}`.trim();
        const details = Array.isArray(f?.rowDetails) ? f.rowDetails : [];
        for (let ri = 0; ri < details.length; ri++) {
          const r = details[ri];
          const desc = String(r?.d || '').trim();
          if (/^(sconto\/maggiorazione|trasporto|rimb|contributo|magg\.)/i.test(desc)) continue;
          const p = Number(r?.p);
          const q = Number(r?.q);
          if (!Number.isFinite(p) || p <= 0) continue;
          let unitNet = p;
          const t = Number(r?.t);
          if (r?.t != null && Number.isFinite(t) && t > 0 && Number.isFinite(q) && q > 0 && t < p * q * 0.999) {
            unitNet = Math.round((t / q) * 10000) / 10000;
          } else {
            const nextRow = details[ri + 1];
            const nextDesc = String(nextRow?.d || '').trim();
            const nextP = Number(nextRow?.p);
            if (nextRow && /^sconto\/maggiorazione/i.test(nextDesc) && Number.isFinite(nextP) && nextP < 0) {
              const adj = Math.round((p + nextP) * 10000) / 10000;
              if (adj > 0) unitNet = adj;
            }
          }
          if (!Number.isFinite(unitNet) || unitNet <= 0) continue;
          if (q === 1 && unitNet >= 120) continue;
          register(r?.c || '', desc, unitNet, docLabel, sup, r?.u || '', {
            origin_type: 'Fattura Acquisto Giobby (Stima storica)',
            doc_id: f?.id ? String(f.id) : '',
            doc_type: 'FTA',
            doc_number: docNum,
            doc_date: String(f?.docDate || '').slice(0, 10),
            giobby_url: f?.id ? buildGiobbyDocUrl('FTA', f.id) : ''
          });
        }
      }
    } catch {}
  }

  // 1a-bis. Prezzi unitari netti da OF ed EM valorizzati in cruscotto_store (esclude FTV/OC di vendita)
  for (const d of (crusData?.giobbyDocs || [])) {
    const dt = String(d?.doc_type || '').toUpperCase();
    if (dt !== 'OF' && dt !== 'EM') continue;
    const sup = String(d?.contact_name || '').trim();
    const docNum = String(d?.doc_number || '').trim();
    const docLabel = `${dt} ${docNum}${sup ? ` (${sup})` : ''}`.trim();
    for (const r of (d?.rows || [])) {
      const p = Number(r?.unit_price ?? r?.price ?? 0);
      if (p > 0) {
        register(r?.code || '', r?.description || '', p, docLabel, sup, r?.um || r?.uom || '', {
          origin_type: dt === 'OF' ? 'Ordine Fornitore (OF)' : 'Entrata Merce (EM)',
          doc_id: d?.giobby_id || d?.id ? String(d.giobby_id || d.id) : '',
          doc_type: dt,
          doc_number: docNum,
          doc_date: String(d?.doc_date || '').slice(0, 10),
          giobby_url: d?.giobby_id ? buildGiobbyDocUrl(d?.doc_type || 'OF', d.giobby_id) : ''
        });
      }
    }
  }

  // 1b. Conciliazione prodotti/conciliazione_stato.json (giobbySync con purchasePrice)
  const concPath = path.join(config.ANTIGRAVITY_ROOT, 'Conciliazione prodotti', 'conciliazione_stato.json');
  if (fs.existsSync(concPath)) {
    try {
      const conc = JSON.parse(fs.readFileSync(concPath, 'utf8'));
      const gSync = conc?.giobbySync || {};
      for (const [key, val] of Object.entries(gSync)) {
        if (!val || typeof val !== 'object') continue;
        const p = Number(val.purchasePrice);
        if (!Number.isFinite(p) || p <= 0) continue;
        const sepIdx = key.indexOf('|');
        const code = sepIdx >= 0 ? key.slice(0, sepIdx) : '';
        const desc = sepIdx >= 0 ? key.slice(sepIdx + 1) : key;
        const sup = String(val.basicCode || '').replace(/^[A-Z]+-/, '').replace(/-/g, ' ').trim();
        register(code, desc, p, 'Conciliazione Prodotti', sup);
      }
    } catch {}
  }

  // 2. Prezzi prodotti/cache_products.json
  const prodPath = path.join(config.ANTIGRAVITY_ROOT, 'Prezzi prodotti', 'cache_products.json');
  if (fs.existsSync(prodPath)) {
    try {
      const arr = JSON.parse(fs.readFileSync(prodPath, 'utf8'));
      const list = Array.isArray(arr)
        ? arr
        : (Array.isArray(arr?.dataRaw) ? arr.dataRaw : Object.values(arr || {}));
      const codeKey = arr?.mapping?.code || 'Codice Prodotto';
      const descKey = arr?.mapping?.desc || 'Descrizione Prodotto';
      const priceKey = arr?.mapping?.price || 'Prezzo di Acquisto';
      for (const it of list) {
        if (!it || typeof it !== 'object') continue;
        register(
          it[codeKey] ?? it['Codice Prodotto'],
          it[descKey] ?? it['Descrizione Prodotto'],
          it[priceKey] ?? it['Prezzo di Acquisto'],
          'Listino Acquisti'
        );
      }
    } catch {}
  }

  // 3. Prezzi prodotti/cache_invoices.json
  const invPath = path.join(config.ANTIGRAVITY_ROOT, 'Prezzi prodotti', 'cache_invoices.json');
  if (fs.existsSync(invPath)) {
    try {
      const obj = JSON.parse(fs.readFileSync(invPath, 'utf8'));
      const list = Array.isArray(obj) ? obj : Object.values(obj);
      for (const it of list) {
        if (!it || typeof it !== 'object') continue;
        const d = String(it['Descrizione Articolo'] || '');
        if (/sconto|differenza|trasporto|preavviso|ns\. doc|rif\./i.test(d)) continue;
        register(it['Codice Articolo Fornitore'], d, it['Prezzo Unitario di Acquisto'], 'Storico Fatture');
      }
    } catch {}
  }

  // 4. Integrazione da cloud_snapshot.json (Conciliazione Prodotti / Listini)
  const snapPath = path.join(APP_ROOT, 'data', 'cloud_snapshot.json');
  if (fs.existsSync(snapPath)) {
    try {
      const snap = readJsonCached(snapPath);
      for (const e of (snap.price_entries || [])) {
        if (!e || !e.desc || !(Number(e.price) > 0)) continue;
        // Evita di sovrascrivere voci dettagliate di warehouseValuations con etichetta generica
        if (e.source === 'Valutazione Cruscotto' && entries.some(x => x.desc === e.desc && Number(x.price) === Number(e.price))) continue;
        register('', e.desc, e.price, e.source || 'Listino / Snapshot', e.supplier || '', e.uom || '', {
          origin_type: e.source || 'Listino / Conciliazione Prodotti'
        });
      }
    } catch {}
  }

  // 0. Alias permanenti per prodotti DDT / corrispondenze confermate (da genesy_hub_store.json)
  const byAlias = new Map();
  try {
    const pillar = readPillarStore(config);
    for (const [k, a] of Object.entries(pillar.ddt_product_aliases || {})) {
      if (a && typeof a === 'object') byAlias.set(k, a);
    }
  } catch {}

  const idx = { byCode, byQuoteCode, byCommessaId, byOfNumber, byAlias, byToken, entries };
  priceIndexCache = { ts: Date.now(), index: idx };
  return idx;
}

const uomCompatible = (a, b) => {
  if (!a || !b) return true;
  const area = new Set(['MQ', 'M2']);
  const lin = new Set(['ML', 'MT', 'M']);
  const pcs = new Set(['NR', 'PZ', 'CF', 'CONF', 'SC']);
  if (area.has(a) && area.has(b)) return true;
  if (lin.has(a) && lin.has(b)) return true;
  if (pcs.has(a) && pcs.has(b)) return true;
  return a === b;
};

export function estimateRowPurchaseCost(row, priceIndex) {
  const qty = Number(row.qty ?? row.quantity) || 0;
  if (qty <= 0) return null;
  if (isNonMaterialRow(row.description)) return null;

  const aliasKey = buildDdtAliasKey(row.code || row.item_code, row.description);
  const alias = aliasKey && priceIndex.byAlias?.get(aliasKey);
  const rowSupNorm = normText(row.supplier_name || '');
  const aliasSupNorm = normText(alias?.supplier_name || '');
  const aliasSupOk = !rowSupNorm || !aliasSupNorm || aliasSupNorm.includes(rowSupNorm) || rowSupNorm.includes(aliasSupNorm);
  if (alias && aliasSupOk) {
    let unitPrice = Number(alias.unit_price);
    let targetHit = null;
    if (alias.target_code) {
      targetHit = priceIndex.byCode.get(normText(alias.target_code));
      if ((!Number.isFinite(unitPrice) || unitPrice <= 0) && targetHit) unitPrice = targetHit.price;
    }
    if (Number.isFinite(unitPrice) && unitPrice >= 0) {
      return {
        total: Math.round(qty * unitPrice * 100) / 100,
        unitPrice,
        source: alias.origin_doc || (alias.target_code ? `Corrispondenza → ${alias.target_code}` : 'Corrispondenza manuale'),
        supplier: alias.supplier_name || targetHit?.supplier || '',
        match_method: 'Corrispondenza confermata',
        origin_type: alias.origin_type || 'Corrispondenza confermata',
        doc_number: alias.origin_doc || targetHit?.doc_number || '',
        doc_date: targetHit?.doc_date || '',
        origin_code: alias.supplier_code || alias.target_code || '',
        origin_desc: alias.supplier_desc || alias.target_description || targetHit?.origin_desc || '',
        uom: alias.uom || targetHit?.uom || row.uom || '',
        giobby_url: targetHit?.giobby_url || '',
        author: alias.updated_by || '',
        updated_at: alias.updated_at || '',
        reason: alias.reason || ''
      };
    }
  }

  const code = normText(row.code || row.item_code);
  if (code && priceIndex.byCode.has(code)) {
    const hit = priceIndex.byCode.get(code);
    return {
      total: Math.round(qty * hit.price * 100) / 100,
      unitPrice: hit.price,
      source: hit.source,
      supplier: hit.supplier || '',
      match_method: 'Codice articolo esatto',
      origin_type: hit.origin_type || hit.source,
      doc_number: hit.doc_number || '',
      doc_date: hit.doc_date || '',
      ddt_ref: hit.ddt_ref || '',
      origin_code: hit.origin_code || row.code || row.item_code || '',
      origin_desc: hit.origin_desc || hit.desc || '',
      uom: hit.uom || row.uom || '',
      giobby_url: hit.giobby_url || ''
    };
  }

  const rowUom = String(row.uom || row.um || '').trim().toUpperCase();
  const supFilter = normText(row.supplier_name || '');
  const descCandidates = [row.description, row.oc_description].filter(Boolean);

  let bestScore = 0;
  let bestEntry = null;
  let bestMethod = 'Descrizione compatibile';
  for (const descStr of descCandidates) {
    const rowTokens = extractTokens(descStr);
    if (rowTokens.length < 2) continue;
    const rowDims = extractDimensions(descStr);
    let candidates;
    if (priceIndex.byToken) {
      const counts = new Map();
      for (const t of rowTokens) {
        const list = priceIndex.byToken.get(t);
        if (!list) continue;
        for (const e of list) {
          counts.set(e, (counts.get(e) || 0) + 1);
        }
      }
      candidates = counts.entries();
    } else {
      candidates = priceIndex.entries.map(e => {
        let overlap = 0;
        for (const t of rowTokens) {
          if (e.tokens.includes(t)) overlap++;
        }
        return [e, overlap];
      });
    }
    for (const [e, overlap] of candidates) {
      if (overlap < 2) continue;
      if (!uomCompatible(rowUom, e.uom)) continue;
      if (e.dims ? (rowDims.length > 0 && e.dims.length > 0 && !rowDims.some(x => e.dims.includes(x))) : !dimsCompatible(descStr, e.origin_desc || e.desc)) continue;
      let score = overlap / Math.max(rowTokens.length, e.tokens.length);
      const eSupNorm = e.supNorm !== undefined ? e.supNorm : normText(e.supplier);
      if (supFilter && eSupNorm && eSupNorm.includes(supFilter)) {
        score += 0.12;
      }
      if (score > bestScore) {
        bestScore = score;
        bestEntry = e;
        bestMethod = descStr === row.oc_description ? 'Descrizione OC Giobby compatibile' : 'Descrizione / caratteristiche compatibili';
      }
    }
  }

  if (bestEntry && bestScore >= 0.4) {
    return {
      total: Math.round(qty * bestEntry.price * 100) / 100,
      unitPrice: bestEntry.price,
      source: bestEntry.source,
      supplier: bestEntry.supplier || '',
      match_method: bestMethod,
      origin_type: bestEntry.origin_type || bestEntry.source,
      doc_number: bestEntry.doc_number || '',
      doc_date: bestEntry.doc_date || '',
      ddt_ref: bestEntry.ddt_ref || '',
      origin_code: bestEntry.origin_code || '',
      origin_desc: bestEntry.origin_desc || bestEntry.desc || '',
      uom: bestEntry.uom || rowUom,
      giobby_url: bestEntry.giobby_url || ''
    };
  }
  return null;
}

export function searchPurchasePriceCandidates({ query = '', supplier = '', uom = '', limit = 25 } = {}, priceIndex) {
  const qTerms = extractTokens(query);
  const rawTerms = normText(query).split(' ').filter(w => w.length >= 2);
  const supFilter = normText(supplier);
  const normUom = String(uom || '').trim().toUpperCase();
  const out = [];
  const seen = new Set();

  const all = [...priceIndex.byCode.values(), ...priceIndex.entries];
  for (const e of all) {
    const hay = normText(`${e.origin_code || ''} ${e.origin_desc || e.desc || ''} ${e.supplier || ''} ${e.doc_number || ''}`);
    if (supFilter && !normText(e.supplier || '').includes(supFilter)) continue;
    let hits = 0;
    for (const t of rawTerms) {
      if (hay.includes(t)) hits++;
    }
    if (rawTerms.length > 0 && hits === 0) continue;
    const isPurchaseDoc = e.doc_type === 'FTA' || e.doc_type === 'OF' || e.doc_type === 'EM';
    const uomBonus = normUom ? (uomCompatible(normUom, e.uom) ? 0.2 : -0.1) : 0;
    const score = (hits / Math.max(1, rawTerms.length))
      + (qTerms.filter(t => e.tokens?.includes(t)).length * 0.15)
      + (e.doc_number ? 0.25 : 0)
      + (isPurchaseDoc ? 0.25 : 0)
      + uomBonus;
    const key = `${e.origin_code}|${e.origin_desc || e.desc}|${e.price}|${e.doc_number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      score: Math.round(score * 100) / 100,
      price: e.price,
      source: e.source,
      origin_type: e.origin_type || e.source,
      supplier: e.supplier || '',
      doc_id: e.doc_id || '',
      doc_type: e.doc_type || '',
      doc_number: e.doc_number || '',
      doc_date: e.doc_date || '',
      ddt_ref: e.ddt_ref || '',
      origin_code: e.origin_code || '',
      origin_desc: e.origin_desc || e.desc || '',
      uom: e.uom || '',
      giobby_url: e.giobby_url || ''
    });
  }
  out.sort((a, b) => b.score - a.score || String(b.doc_date || '').localeCompare(String(a.doc_date || '')));
  return out.slice(0, Math.min(Math.max(Number(limit) || 25, 1), 60));
}

export function searchWarehouseCatalog({ query = '', warehouse = 'all', limit = 30 } = {}, config = {}, crusData = null) {
  const priceIndex = buildPurchasePriceIndex(config, crusData);
  const itemsByKey = new Map();
  const normStorage = (s = '') => {
    const up = String(s || '').toUpperCase().trim();
    if (!up) return 'MAGAZZINO';
    if (up === 'G26' || up.includes('GIACENZA 26') || up === 'GIAC26') return 'G26 (Giacenza 26)';
    if (up === 'CCIW' || up.includes('ITALWOOD')) return 'ITALWOOD';
    if (up.includes('MPR')) return 'MPR';
    if (up.includes('MB')) return 'MB';
    return up;
  };
  const upsert = (raw) => {
    const code = String(raw.code || '').trim();
    const desc = String(raw.description || '').trim();
    if (!code && !desc) return;
    const wh = normStorage(raw.warehouse);
    const key = `${code.toUpperCase() || desc.toUpperCase().slice(0, 40)}|${wh}`;
    const existing = itemsByKey.get(key);
    const p = raw.unit_price_net != null && Number(raw.unit_price_net) > 0 ? Number(raw.unit_price_net) : null;
    if (!existing) {
      itemsByKey.set(key, {
        code,
        description: desc,
        warehouse: wh,
        stock_qty: raw.stock_qty != null ? Number(raw.stock_qty) : null,
        uom: String(raw.uom || '').trim(),
        unit_price_net: p,
        price_origin: p != null ? (raw.price_origin || '') : '',
        price_date: raw.price_date || '',
        supplier_name: String(raw.supplier_name || '').trim()
      });
    } else {
      if (!existing.description && desc) existing.description = desc;
      if (existing.stock_qty == null && raw.stock_qty != null) existing.stock_qty = Number(raw.stock_qty);
      if (!existing.uom && raw.uom) existing.uom = String(raw.uom).trim();
      if (!existing.supplier_name && raw.supplier_name) existing.supplier_name = String(raw.supplier_name).trim();
      if (existing.unit_price_net == null && p != null) {
        existing.unit_price_net = p;
        existing.price_origin = raw.price_origin || '';
        existing.price_date = raw.price_date || '';
      }
    }
  };

  // 1. giacenza26Stock e italwoodStock da cruscotto_store
  for (const s of (crusData?.giacenza26Stock || [])) {
    upsert({ code: s.code, description: s.description, warehouse: s.storage || 'G26', stock_qty: s.stock, uom: s.uom });
  }
  for (const s of (crusData?.italwoodStock || [])) {
    upsert({ code: s.code, description: s.description, warehouse: s.storage || 'ITALWOOD', stock_qty: s.stock, uom: s.uom });
  }

  // 2. fogli_blu_giacenze da cloud_snapshot.json
  const snapPath = path.join(APP_ROOT, 'data', 'cloud_snapshot.json');
  if (fs.existsSync(snapPath)) {
    try {
      const snap = readJsonCached(snapPath);
      const parseNum = (v) => {
        if (typeof v === 'number') return v;
        const n = Number(String(v || '').replace(/\./g, '').replace(',', '.'));
        return Number.isFinite(n) ? n : null;
      };
      for (const fg of (snap.fogli_blu_giacenze || [])) {
        const gTot = parseNum(fg['Giacenza Totale']);
        const gMpr = parseNum(fg['Giacenza MPR (Corretta)']);
        const gMb = parseNum(fg['Giacenza MB']);
        upsert({
          code: fg['Codice Articolo'],
          description: fg['Descrizione Prodotto'],
          warehouse: (gMpr || 0) > 0 ? 'MPR' : ((gMb || 0) > 0 ? 'MB' : 'MPR'),
          stock_qty: gTot,
          uom: fg.UM || 'PZ'
        });
      }
    } catch {}
  }

  // 3. Prezzi prodotti/cache_products.json
  const prodPath = path.join(config.ANTIGRAVITY_ROOT || '', 'Prezzi prodotti', 'cache_products.json');
  if (fs.existsSync(prodPath)) {
    try {
      const arr = JSON.parse(fs.readFileSync(prodPath, 'utf8'));
      for (const it of (Array.isArray(arr) ? arr : Object.values(arr))) {
        const p = Number(it['Prezzo di Acquisto']);
        upsert({
          code: it['Codice Prodotto'],
          description: it['Descrizione Prodotto'],
          warehouse: it.defaultStorage || 'MPR',
          uom: '',
          unit_price_net: p > 0 ? p : null,
          price_origin: p > 0 ? 'Listino Acquisti (cache_products)' : '',
          supplier_name: it.manufacturer || ''
        });
      }
    } catch {}
  }

  // 4. Conciliazione prodotti/conciliazione_stato.json (solo purchasePrice, MAI salesPrice)
  const concPath = path.join(config.ANTIGRAVITY_ROOT || '', 'Conciliazione prodotti', 'conciliazione_stato.json');
  if (fs.existsSync(concPath)) {
    try {
      const conc = JSON.parse(fs.readFileSync(concPath, 'utf8'));
      for (const [k, val] of Object.entries(conc?.giobbySync || {})) {
        if (!val || typeof val !== 'object') continue;
        const sep = k.indexOf('|');
        const code = sep >= 0 ? k.slice(0, sep) : '';
        const desc = sep >= 0 ? k.slice(sep + 1) : k;
        const p = Number(val.purchasePrice);
        upsert({
          code,
          description: desc,
          warehouse: val.defaultStorage || 'G26',
          unit_price_net: p > 0 ? p : null,
          price_origin: p > 0 ? 'Conciliazione Prodotti' : '',
          price_date: String(val.syncedAt || '').slice(0, 10),
          supplier_name: String(val.basicCode || '').replace(/^[A-Z]+-/, '').replace(/-/g, ' ')
        });
      }
    } catch {}
  }

  // 5. Fallback stima prezzo netto acquisto da indice storico (FTA/OF/EM/Listino) per voci senza prezzo
  const rawTerms = normText(query).split(' ').filter(w => w.length >= 2);
  const whFilter = String(warehouse || 'all').toUpperCase().trim();
  const results = [];
  for (const it of itemsByKey.values()) {
    if (whFilter !== 'ALL' && !it.warehouse.toUpperCase().includes(whFilter)) continue;
    const hay = normText(`${it.code} ${it.description} ${it.supplier_name} ${it.warehouse}`);
    let hits = 0;
    for (const t of rawTerms) {
      if (hay.includes(t)) hits++;
    }
    if (rawTerms.length > 0 && hits === 0) continue;

    if (it.unit_price_net == null) {
      const est = estimateRowPurchaseCost({ code: it.code, description: it.description, qty: 1, uom: it.uom }, priceIndex);
      if (est && est.unitPrice > 0) {
        it.unit_price_net = est.unitPrice;
        it.price_origin = est.source || est.origin_type || 'Storico Acquisti';
        it.price_date = est.doc_date || '';
        if (!it.supplier_name && est.supplier) it.supplier_name = est.supplier;
      }
    }
    const score = (rawTerms.length > 0 ? hits / rawTerms.length : 0.5)
      + (it.unit_price_net != null ? 0.15 : 0)
      + ((it.stock_qty || 0) > 0 ? 0.05 : 0);
    results.push({
      ...it,
      missing_price: !(it.unit_price_net > 0),
      score: Math.round(score * 100) / 100
    });
  }
  results.sort((a, b) => b.score - a.score || (b.unit_price_net || 0) - (a.unit_price_net || 0));
  return results.slice(0, Math.min(Math.max(Number(limit) || 30, 1), 80));
}

function collectXmlInvoiceDirs(config = {}) {
  const dirs = [];
  const dlDir = String(process.env.CRUSCOTTO_DOWNLOADS_DIR || path.join(os.homedir(), 'Downloads')).trim();
  if (dlDir && fs.existsSync(dlDir)) dirs.push(dlDir);
  if (config?.ANTIGRAVITY_ROOT) {
    for (const sub of ['Fatture', 'Fatture Elettroniche', 'Fatture XML']) {
      const p = path.join(config.ANTIGRAVITY_ROOT, sub);
      if (fs.existsSync(p)) dirs.push(p);
    }
  }
  return [...new Set(dirs)];
}

/**
 * Cerca un prodotto nelle Fatture di Acquisto Giobby (FTA), nelle fatture riconciliate
 * (warehouseValuations) e nelle Fatture Elettroniche XML (FatturaPA) locali.
 * Ordina per data fattura decrescente così il primo risultato è sempre l'ultima fattura.
 */
export function searchInvoicesForProduct({ query = '', code = '', supplier = '', limit = 20 } = {}, config = {}, crusData = null) {
  const rawTerms = normText(query).split(' ').filter(w => w.length >= 2);
  const codeNorm = normText(code);
  const supFilter = normText(supplier);
  if (rawTerms.length === 0 && !codeNorm) return [];

  const matchesText = (hayRaw, rowCodeRaw = '') => {
    const hay = normText(hayRaw);
    const rc = normText(rowCodeRaw);
    if (codeNorm && codeNorm.length >= 2 && rc && (rc === codeNorm || rc.includes(codeNorm))) return true;
    if (rawTerms.length === 0) return false;
    return rawTerms.every(t => hay.includes(t));
  };

  const out = [];
  const seen = new Set();
  const pushMatch = (item) => {
    const k = `${item.doc_type}|${item.doc_number}|${item.doc_date}|${normText(item.supplier)}|${normText(item.description).slice(0, 40)}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(item);
  };

  // 1. Fatture Acquisto Giobby (giobby_fta_refs_cache.json)
  const ftaCachePath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
  if (fs.existsSync(ftaCachePath)) {
    try {
      const ftaCache = readJsonCached(ftaCachePath) || {};
      for (const f of Object.values(ftaCache)) {
        if (!f) continue;
        const sup = String(f.supplier || '').trim();
        if (supFilter && !normText(sup).includes(supFilter)) continue;
        const docNum = String(f.docNumber || '').trim();
        const docDate = String(f.docDate || '').slice(0, 10);
        const giobbyUrl = f.id ? buildGiobbyDocUrl('FTA', f.id) : '';
        const details = Array.isArray(f.rowDetails) ? f.rowDetails : [];
        let matchedInDetails = false;
        for (const r of details) {
          const desc = String(r?.d || '').trim();
          const rCode = String(r?.c || '').trim();
          if (!desc && !rCode) continue;
          if (!matchesText(`${rCode} ${desc} ${sup}`, rCode)) continue;
          matchedInDetails = true;
          pushMatch({
            supplier: sup || '-',
            doc_type: 'FTA',
            doc_number: docNum,
            doc_date: docDate,
            code: rCode || '-',
            description: desc || '-',
            qty: Number(r?.q) || null,
            uom: String(r?.u || '').trim(),
            price: Number(r?.p) > 0 ? Number(r.p) : 0,
            source: 'Fattura Acquisto Giobby (FTA)',
            giobby_url: giobbyUrl
          });
        }
        if (!matchedInDetails && f.rowText && matchesText(`${f.rowText} ${sup}`)) {
          const snippets = String(f.rowText).split('|').map(s => s.trim()).filter(s => s && matchesText(s));
          pushMatch({
            supplier: sup || '-',
            doc_type: 'FTA',
            doc_number: docNum,
            doc_date: docDate,
            code: '-',
            description: snippets[0] || String(f.rowText).slice(0, 120),
            qty: null,
            uom: '',
            price: 0,
            source: 'Fattura Acquisto Giobby (FTA)',
            giobby_url: giobbyUrl
          });
        }
      }
    } catch {}
  }

  // 2. Fatture riconciliate (warehouseValuations)
  const valuations = crusData?.warehouseValuations || {};
  for (const val of Object.values(valuations)) {
    if (!val) continue;
    const sup = String(val.supplier_name || '').trim();
    if (supFilter && !normText(sup).includes(supFilter)) continue;
    const desc = String(val.description || '').trim();
    const rCode = String(val.supplier_item_code || val.item_code || '').trim();
    if (!matchesText(`${rCode} ${desc} ${sup}`, rCode)) continue;
    pushMatch({
      supplier: sup || '-',
      doc_type: val.source === 'pdf_invoice' ? 'Fatt. XML/PDF' : 'Fatt. Giobby',
      doc_number: String(val.invoice_number || '').trim(),
      doc_date: String(val.invoice_date || '').slice(0, 10),
      code: rCode || '-',
      description: desc || '-',
      qty: Number(val.qty) || null,
      uom: String(val.uom || '').trim(),
      price: Number(val.unit_price) > 0 ? Number(val.unit_price) : 0,
      source: val.source === 'pdf_invoice' ? 'Fattura Elettronica/PDF riconciliata' : 'Fattura Giobby riconciliata',
      giobby_url: ''
    });
  }

  // 3. Fatture Elettroniche XML (FatturaPA) locali
  for (const dir of collectXmlInvoiceDirs(config)) {
    let files = [];
    try {
      files = fs.readdirSync(dir).filter(n => /\.xml$/i.test(n)).slice(0, 200);
    } catch {
      continue;
    }
    for (const name of files) {
      try {
        const fullPath = path.join(dir, name);
        const stat = fs.statSync(fullPath);
        if (!stat.isFile() || stat.size < 200 || stat.size > 5 * 1024 * 1024) continue;
        const fileKey = `${fullPath}::${stat.size}::${Math.floor(stat.mtimeMs)}`;
        let parsed = xmlInvoiceCache.get(fileKey);
        if (parsed === undefined) {
          const xmlText = fs.readFileSync(fullPath, 'utf8');
          parsed = /FatturaElettronica|DettaglioLinee/i.test(xmlText) ? parseFatturaPaXml(xmlText, name) : null;
          xmlInvoiceCache.set(fileKey, parsed);
        }
        if (!parsed || !Array.isArray(parsed.items)) continue;
        const sup = String(parsed.supplierName || '').trim();
        if (supFilter && !normText(sup).includes(supFilter)) continue;
        for (const it of parsed.items) {
          const desc = String(it.description || '').trim();
          const rCode = String(it.supplier_item_code || '').trim();
          if (!matchesText(`${rCode} ${desc} ${sup}`, rCode)) continue;
          pushMatch({
            supplier: sup || '-',
            doc_type: 'Fatt. Elettronica XML',
            doc_number: String(parsed.invoiceNumber || name).trim(),
            doc_date: String(parsed.invoiceDate || '').slice(0, 10),
            code: rCode || '-',
            description: desc || '-',
            qty: Number(it.qty) || null,
            uom: String(it.uom || '').trim(),
            price: Number(it.net_price ?? it.list_price) > 0 ? Number(it.net_price ?? it.list_price) : 0,
            source: `FatturaPA XML (${name})`,
            giobby_url: ''
          });
        }
      } catch {}
    }
  }

  out.sort((a, b) => String(b.doc_date || '').localeCompare(String(a.doc_date || '')) || (b.price - a.price));
  return out.slice(0, Math.min(Math.max(Number(limit) || 20, 1), 60));
}
