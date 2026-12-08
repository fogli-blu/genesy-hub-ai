import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from '../env.js';
import { readJsonCached } from '../safe-json.js';
import { readPillarStore, buildDdtAliasKey } from '../genesy-hub-store.js';

let priceIndexCache = { ts: 0, index: null };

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
      if (b) out.add(`${a}x${b}`);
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
        entries.push({ desc: normText(desc), tokens, price: p, source, supplier: originMeta.supplier, uom: normUom, ...originMeta });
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
        for (const r of (f?.rowDetails || [])) {
          const p = Number(r?.p);
          const q = Number(r?.q);
          if (!Number.isFinite(p) || p <= 0) continue;
          if (q === 1 && p >= 120) continue;
          register(r?.c || '', r?.d || '', p, docLabel, sup, r?.u || '', {
            origin_type: 'Fattura Acquisto Giobby (Stima storica)',
            doc_number: docNum,
            doc_date: String(f?.docDate || '').slice(0, 10),
            giobby_url: f?.id ? `https://app.giobby.com/document/edit?id=${f.id}` : ''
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
          doc_number: docNum,
          doc_date: String(d?.doc_date || '').slice(0, 10),
          giobby_url: d?.giobby_id ? `https://app.giobby.com/document/edit?id=${d.giobby_id}` : ''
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
        register(code, desc, p, 'Conciliazione Prodotti');
      }
    } catch {}
  }

  // 2. Prezzi prodotti/cache_products.json
  const prodPath = path.join(config.ANTIGRAVITY_ROOT, 'Prezzi prodotti', 'cache_products.json');
  if (fs.existsSync(prodPath)) {
    try {
      const arr = JSON.parse(fs.readFileSync(prodPath, 'utf8'));
      const list = Array.isArray(arr) ? arr : Object.values(arr);
      for (const it of list) {
        register(it['Codice Prodotto'], it['Descrizione Prodotto'], it['Prezzo di Acquisto'], 'Listino Acquisti');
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

  const idx = { byCode, byQuoteCode, byCommessaId, byOfNumber, byAlias, entries };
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
    for (const e of priceIndex.entries) {
      if (!uomCompatible(rowUom, e.uom)) continue;
      if (!dimsCompatible(descStr, e.origin_desc || e.desc)) continue;
      let overlap = 0;
      for (const t of rowTokens) {
        if (e.tokens.includes(t)) overlap++;
      }
      let score = overlap / Math.max(rowTokens.length, e.tokens.length);
      if (supFilter && e.supplier && normText(e.supplier).includes(supFilter)) {
        score += 0.12;
      }
      if (overlap >= 2 && score > bestScore) {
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
    if (normUom && !uomCompatible(normUom, e.uom)) continue;
    const hay = normText(`${e.origin_code || ''} ${e.origin_desc || e.desc || ''} ${e.supplier || ''} ${e.doc_number || ''}`);
    if (supFilter && !normText(e.supplier || '').includes(supFilter)) continue;
    let hits = 0;
    for (const t of rawTerms) {
      if (hay.includes(t)) hits++;
    }
    if (rawTerms.length > 0 && hits === 0) continue;
    const score = (hits / Math.max(1, rawTerms.length)) + (qTerms.filter(t => e.tokens?.includes(t)).length * 0.15) + (e.doc_number ? 0.1 : 0);
    const key = `${e.origin_code}|${e.origin_desc || e.desc}|${e.price}|${e.doc_number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      score: Math.round(score * 100) / 100,
      price: e.price,
      source: e.source,
      origin_type: e.origin_type || e.source,
      supplier: e.supplier || '',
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
