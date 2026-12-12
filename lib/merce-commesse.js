const OPERATIONAL_TYPES = ['OC', 'OF', 'EM', 'DDT'];
const EXCLUDED_STATES = /RETURN|WRITE_OFF|CANCEL|ANNULL|DELET|BOZZA|DRAFT/i;
const COMMON = new Set(['DI', 'DE', 'LA', 'LE', 'DA', 'SRL', 'SPA', 'SNC', 'SAS', 'SIG', 'IMPRESA', 'DITTA']);

const clean = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toUpperCase().trim();
const words = value => clean(value).replace(/[^A-Z0-9]+/g, ' ').trim();
const sede = obj => clean(obj?.sede_code) || 'ROMAGNA';
const date = obj => String(obj?.doc_date || obj?.quote_date || '').slice(0, 10);
const type = obj => {
  const name = clean(obj?.doc_type).replace(/[^A-Z]/g, '');
  return name === 'ODA' || name === 'ORDINEFORNITORE' ? 'OF' : name === 'DDTUSCITA' ? 'DDT' : name;
};
const ids = obj => [obj?.id, obj?.doc_id, obj?.giobby_id].filter(Boolean).map(String);
const idKey = (site, kind, id) => `${site}:${kind}:${id}`;
const priority = reason => ['Manuale', 'ID Giobby', 'Riferimento OC e nominativo', 'Riferimento OC', 'Dati incrociati'].indexOf(reason);

function addTo(index, key, value) {
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(value);
}

function tokens(value) {
  return words(value).split(' ').filter(Boolean);
}

function nameKey(value) {
  return tokens(value).filter(t => !COMMON.has(t)).sort().join(' ');
}

function addressKey(value) {
  const address = words(value).replace(/^(?:VIA|VIALE|VLE|PIAZZA|PZZA|CORSO) /, '');
  return /[0-9]/.test(address) && /[A-Z]{3}/.test(address) ? address : '';
}

function declaredAddress(obj) {
  return [obj.dest_address, obj.delivery_address, obj.shipping_address, obj.site_address].map(addressKey).find(Boolean) || '';
}

function hasName(names, value) {
  const text = new Set(tokens(value));
  return names.some(name => {
    const parts = name.split(' ');
    return parts.length >= 2 && parts.every(t => text.has(t));
  });
}

function unit(value) {
  const uom = words(value).replace(/ /g, '');
  if (['MQ', 'M2', 'M²', 'MTQ'].includes(uom) || clean(value) === 'M²') return 'MQ';
  if (['M', 'ML', 'MT'].includes(uom)) return 'ML';
  if (['PZ', 'PCE', 'NR', 'N', 'PEZZI'].includes(uom)) return 'PZ';
  return uom;
}

const PURE_DISCOUNT_RX = /\b(?:sconto\s+netto|sc\.?\s*netto|extra\s*sconto|arrotondamento)\b/i;

function quantities(rows, isNonMaterial) {
  const materials = new Map();
  for (const row of rows || []) {
    if (!row || row.is_excluded) continue;
    const desc = words(row.description);
    const code = clean(row.code || row.item_code);
    const qty = Number(String(row.qty_oc ?? row.qty ?? row.quantity ?? '').replace(',', '.'));
    if (!Number.isFinite(qty) || qty <= 0 || !desc || /^SRV-/.test(code) || PURE_DISCOUNT_RX.test(row.description || '') || isNonMaterial(row.description, code, qty)) continue;
    const uom = unit(row.um || row.uom);
    const key = `${code || desc}|${uom}`;
    const prev = materials.get(key);
    materials.set(key, { code, desc, uom, qty: qty + (prev?.qty || 0) });
  }
  return [...materials.values()];
}

const DESC_STOP = new Set(['PER', 'CON', 'DEL', 'DELLA', 'DELLO', 'DEGLI', 'DAL', 'NEL', 'SUL', 'TIPO', 'COD', 'PARQ', 'PARQUET', 'EFFETTO', 'LEGNO', 'MATERASSINO', 'PRESSOFUSO', 'CM', 'MM', 'MQ', 'ML', 'PZ', 'NR', 'CF']);
function distinctiveTokens(desc) {
  return new Set(words(desc).split(' ').filter(t => t.length >= 3 && !DESC_STOP.has(t)));
}

function sameMaterial(a, b) {
  return Boolean(a.uom && a.uom === b.uom && (
    a.code && b.code ? a.code === b.code : a.desc === b.desc
  ));
}

function fuzzyMaterialMatches(target, actual) {
  if (!target.uom || !actual.uom || target.uom !== actual.uom) return false;
  const qtyClose = Math.abs(target.qty - actual.qty) <= Math.max(0.01, Math.abs(target.qty) * 0.02);
  const tToks = distinctiveTokens(target.desc);
  const aToks = distinctiveTokens(actual.desc);
  let shared = 0;
  for (const t of tToks) if (aToks.has(t)) shared++;
  // Dentro la stessa commessa: stesso codice/desc, oppure stessa U.M. e (stessa q.tà o >=2 token distintivi in comune)
  return qtyClose && shared >= 1 || shared >= 2;
}

const tolerance = qty => Math.max(0.00001, Math.abs(qty) * 0.000001);

function evidence(expected, actual) {
  let sku = false;
  let quantity = false;
  for (const a of actual) {
    for (const e of expected) {
      if (!sameMaterial(e, a)) continue;
      const precise = (e.code && a.code) || (e.desc === a.desc && e.desc.length >= 12);
      sku ||= Boolean(precise);
      quantity ||= Boolean(precise && Math.abs(e.qty - a.qty) <= tolerance(e.qty));
    }
  }
  return { sku, quantity };
}

function coverage(expected, actual) {
  if (!expected.length) return 'unknown';
  const received = new Map();
  for (const item of actual) {
    let matches = expected.filter(target => sameMaterial(target, item));
    if (!matches.length) {
      // Fallback per codici generici in OC sostituiti in OF/EM/DDT (solo se abbinamento univoco)
      matches = expected.filter(target => fuzzyMaterialMatches(target, item));
    }
    if (matches.length !== 1) continue;
    const [target] = matches;
    received.set(target, (received.get(target) || 0) + item.qty);
  }
  if (expected.every(item => (received.get(item) || 0) >= item.qty - tolerance(item.qty))) return 'complete';
  return received.size ? 'partial' : 'unknown';
}

function referenceTokens(value) {
  return clean(value).match(/[A-Z0-9]+(?:[-/][A-Z0-9]+)*/g)?.flatMap(token => [token, ...token.split(/[-/]/)]) || [];
}

function fallbackScore(profile, doc, rows, expected = profile.materials) {
  const name = hasName(profile.names, doc.reference) ||
    hasName(profile.names, doc.dest_company) ||
    (['OC', 'DDT', 'FTV'].includes(type(doc)) && profile.names.includes(nameKey(doc.contact_name)));
  const destination = declaredAddress(doc);
  const city = words(doc.dest_city);
  const address = Boolean(destination && profile.addresses.has(destination) &&
    (!city || !profile.cities.size || profile.cities.has(city)));
  const { sku, quantity } = evidence(expected, rows);
  const exactReference = profile.refs.has(words(doc.reference)) &&
    hasName(profile.names, doc.reference) && referenceTokens(doc.reference).some(code => profile.codes.has(code));
  const kind = type(doc);
  const conflictingDestination = ['OC', 'DDT', 'FTV'].includes(kind) &&
    destination && profile.addresses.size > 0 && !address;
  const namedOtherCustomer = kind === 'FTV' && nameKey(doc.contact_name) && !name;
  const strong = !namedOtherCustomer && !conflictingDestination &&
    (exactReference || (name && (address || quantity)) || (address && quantity));
  const score = strong ? Number(name) + Number(address) + Number(quantity) + 2 * Number(exactReference) : 0;
  const signals = [name && 'intestazione o nominativo', address && 'indirizzo', quantity && 'articolo, quantità e U.M.'].filter(Boolean);
  return { score, plausible: name || address, sku, signals };
}

const isInWarehouseMaterial = m =>
  m?.source_type === 'warehouse' || m?.source_type === 'stock' ||
  m?.receipt_status === 'pronto' || m?.receipt_status === 'in_stock';

function receiptBreakdown(profile, grouped, isNonMaterial) {
  const orders = grouped.OF.map(({ doc }) => doc);
  const receipts = grouped.EM.map(({ doc }) => doc);
  if (!orders.length) {
    const purchaseMaterials = (profile.commessa.materials || []).filter(m => !m.is_excluded && !isInWarehouseMaterial(m));
    const expected = quantities(purchaseMaterials, isNonMaterial);
    return {
      coverage: coverage(expected.length ? expected : profile.materials, quantities(receipts.flatMap(d => d.rows || []), isNonMaterial)),
      suppliers: []
    };
  }
  const bySupplier = new Map();
  for (const order of orders) addTo(bySupplier, nameKey(order.contact_name) || '__unknown__', order);
  const suppliers = [...bySupplier].map(([supplierKey, docs]) => {
    const docList = [...docs];
    const supplierLabel = docList.map(d => String(d.contact_name || '').trim()).find(Boolean) || 'Fornitore n.d.';
    const matchingReceipts = supplierKey === '__unknown__'
      ? []
      : receipts.filter(d => nameKey(d.contact_name) === supplierKey);
    const expected = quantities(docList.flatMap(d => d.rows || []), isNonMaterial);
    const actual = quantities(matchingReceipts.flatMap(d => d.rows || []), isNonMaterial);
    const status = supplierKey === '__unknown__'
      ? 'unknown'
      : matchingReceipts.length
        ? coverage(expected, actual)
        : 'ordered';
    return {
      supplier: supplierLabel,
      of_count: docList.length,
      em_count: matchingReceipts.length,
      of_numbers: docList.map(d => d.doc_number).filter(Boolean),
      em_numbers: matchingReceipts.map(d => d.doc_number).filter(Boolean),
      status
    };
  });
  const cov = suppliers.every(s => s.status === 'complete') ? 'complete'
    : suppliers.some(s => s.status === 'complete' || s.status === 'partial') ? 'partial' : 'unknown';
  return { coverage: cov, suppliers };
}

export function buildMerceAssociations(commesse, giobbyDocs, pillar = {}, isNonMaterial = () => false, { includeInvoices = false, manualMerceLinks = {} } = {}) {
  const types = new Set(includeInvoices ? [...OPERATIONAL_TYPES, 'FTV'] : OPERATIONAL_TYPES);
  const profiles = commesse.filter(Boolean).map(commessa => {
    const sourceCodes = [commessa.quote_code].filter(Boolean).map(clean);
    const names = [commessa.client_name, ...(Array.isArray(commessa.client_aliases) ? commessa.client_aliases.filter(n => typeof n === 'string') : [])];
    return {
      commessa, site: sede(commessa), codes: new Set(sourceCodes), names: names.map(nameKey).filter(Boolean),
      addresses: new Set([commessa.site_address, commessa.client_address].map(addressKey).filter(Boolean)),
      cities: new Set([words(commessa.city)].filter(Boolean)), refs: new Set(),
      materials: quantities(commessa.materials, isNonMaterial),
      grouped: { OC: [], OF: [], EM: [], DDT: [], FTV: [] }, pending: new Set(), blocked: new Set()
    };
  });

  const pool = new Map();
  const byId = new Map();
  const excludedOfs = new Set((pillar.regia_excluded_ofs || []).map(clean));
  for (const doc of giobbyDocs) {
    const kind = type(doc);
    if (!types.has(kind) || EXCLUDED_STATES.test(doc.doc_status || '')) continue;
    if (kind === 'DDT' && /INBOUND|ENTRATA|INGRESSO/i.test(doc.direction || doc.movement_type || '')) continue;
    if (kind === 'OF' && [doc.id, doc.doc_number].some(v => excludedOfs.has(clean(v)))) continue;
    const [id] = [doc.giobby_id, ...ids(doc)].filter(Boolean);
    if (!id) continue;
    const key = idKey(sede(doc), kind, id);
    const previous = pool.get(key);
    if (!previous || (doc.rows?.length || 0) > (previous.rows?.length || 0)) pool.set(key, doc);
    for (const alias of ids(doc)) byId.set(idKey(sede(doc), kind, alias), key);
  }

  const manual = new Map();
  const explicit = new Map();
  const resolve = (site, kind, values) => [...new Set(values.flatMap(id =>
    (kind ? [kind] : [...types]).map(t => byId.get(idKey(site, t, id))).filter(Boolean)))];

  for (const p of profiles) {
    const c = p.commessa;
    const blockedIds = [
      ...(c.rejected_doc_ids || []), ...(c.dismissed_suggested_doc_ids || []),
      ...(pillar.excluded_docs?.[c.id] || [])
    ].map(String);
    resolve(p.site, '', blockedIds).forEach(key => p.blocked.add(key));
    for (const link of c.docs || []) {
      const keys = resolve(p.site, type(link), ids(link));
      if (keys.length !== 1) continue;
      const [key] = keys;
      if (link.link_status === 'rejected') p.blocked.add(key);
      if (link.link_status !== 'rejected' && link.link_source === 'manual') addTo(manual, key, p);
    }
    for (const id of resolve(p.site, 'OC', [String(c.genesy_giobby_doc_id || '')])) addTo(explicit, id, p);
    for (const m of c.materials || []) {
      if (!m.is_excluded && m.manual_linked_of_id) {
        for (const key of resolve(p.site, 'OF', [String(m.manual_linked_of_id)])) addTo(manual, key, p);
      }
    }
    const commessaIds = [c.id, c.quote_code].filter(Boolean).map(String);
    for (const link of pillar.hub_doc_associations || []) {
      if (!commessaIds.includes(String(link.cantiere_id)) || sede(link) !== p.site) continue;
      const keys = resolve(p.site, type(link), [link.doc_id, link.giobby_id].filter(Boolean).map(String));
      if (keys.length !== 1) continue;
      const [key] = keys;
      if (link.status === 'active') addTo(manual, key, p);
      if (link.status === 'rejected' || link.status === 'revoked') p.blocked.add(key);
    }
    for (const cid of commessaIds) {
      const mLinks = manualMerceLinks?.[cid];
      if (!Array.isArray(mLinks)) continue;
      for (const link of mLinks) {
        const keys = resolve(p.site, type(link), [link.doc_id, link.giobby_id].filter(Boolean).map(String));
        if (keys.length !== 1) continue;
        const [key] = keys;
        if (link.status === 'active') addTo(manual, key, p);
        if (link.status === 'rejected') p.blocked.add(key);
      }
    }
  }

  const profilesBySite = new Map();
  const codesBySite = new Map();
  for (const p of profiles) {
    addTo(profilesBySite, p.site, p);
    for (const code of p.codes) addTo(codesBySite, idKey(p.site, 'OC', code), p);
  }

  const codeOwners = (doc, kind) => {
    const site = sede(doc);
    const allRefs = [doc.reference, ...(doc.rows || []).filter(r => /^(?:RIFERIMENTO|CANTIERE|COMMESSA)\b/i.test(words(r.description))).map(r => r.description)];
    if (kind === 'OC') allRefs.length = 1;
    const owners = new Set();
    const codes = new Set();
    for (const ref of allRefs) {
      for (const code of referenceTokens(ref)) {
        const matches = codesBySite.get(idKey(site, 'OC', code));
        if (!matches) continue;
        // I codici solo numerici sono affidabili come prefisso del riferimento o con etichetta esplicita.
        if (/^\d+$/.test(code) && !new RegExp(`^(?:${code}\\b|.*\\b(?:RIF|COMMESSA|CODICE)\\W+${code}\\b)`).test(clean(ref))) continue;
        codes.add(code);
        for (const p of matches) owners.add(p);
      }
    }
    return { owners: [...owners], codes };
  };

  const intrinsicallyPending = (key, candidates) => {
    for (const p of candidates) if (!p.blocked.has(key)) p.pending.add(key);
  };

  function assign(kind) {
    for (const [key, doc] of pool) {
      if (type(doc) !== kind) continue;
      const rows = quantities(doc.rows, isNonMaterial);
      const siteProfiles = [...(profilesBySite.get(sede(doc)) || [])];
      const { owners: byCode, codes: matchedCodes } = codeOwners(doc, kind);
      const dateEligible = p => {
        const ocDates = p.grouped.OC.map(x => date(x.doc)).filter(Boolean).sort();
        const from = kind !== 'OC' && ocDates[0] ? ocDates[0] : date(p.commessa);
        const delta = Date.parse(date(doc)) - Date.parse(from);
        return Number.isFinite(delta) && delta >= (kind === 'OC' ? -7 : kind === 'DDT' ? 0 : -14) * 86400000 &&
          delta <= (kind === 'OC' ? 120 : 540) * 86400000;
      };
      const allowed = p => !p.blocked.has(key);
      const coherentWithProfile = p => {
        const refText = clean(doc.reference);
        const refMatchesOwnCode = [...p.codes].some(code => code && referenceTokens(refText).includes(code));
        if (refMatchesOwnCode) return true;
        // Se il riferimento dell'OC cita esplicitamente un altro codice commessa, l'ID Genesy è disallineato/errato.
        const refHasOtherCode = byCode.some(owner => owner !== p);
        if (refHasOtherCode) return false;
        const otherExplicitCode = /\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{4}\b/.test(refText);
        if (otherExplicitCode) return false;
        return hasName(p.names, doc.reference) ||
          hasName(p.names, doc.dest_company) ||
          p.names.includes(nameKey(doc.contact_name));
      };
      const direct = [...(manual.get(key) || [])].filter(allowed);
      const imported = [...(explicit.get(key) || [])].filter(p => allowed(p) && coherentWithProfile(p));
      const validCode = byCode.filter(allowed);
      const sameName = validCode.filter(p => dateEligible(p) && (
        hasName(p.names, doc.reference) || (['OC', 'DDT', 'FTV'].includes(kind) && p.names.includes(nameKey(doc.contact_name)))
      ));
      let candidates = direct.length ? direct : imported;
      let reason = direct.length ? 'Manuale' : 'ID Giobby';
      let invoiceSignals = [];

      if (!candidates.length && byCode.length) {
        const severalCommesse = byCode.length > 1 && matchedCodes.size > 1;
        const eligibleByCode = validCode.filter(p => {
          if (!dateEligible(p) || (kind !== 'OC' && !p.grouped.OC.length)) return false;
          if (kind !== 'FTV' || !nameKey(doc.contact_name)) return true;
          return fallbackScore(p, doc, rows).score >= 2;
        });
        candidates = severalCommesse ? [] : sameName.length ? sameName : eligibleByCode;
        reason = sameName.length ? 'Riferimento OC e nominativo' : 'Riferimento OC';
        if (!candidates.length) intrinsicallyPending(key, validCode);
      }

      if (!candidates.length && !byCode.length && !direct.length && !imported.length) {
        const plausible = [];
        let bestScore = 0;
        for (const p of siteProfiles) {
          if (!allowed(p) || !dateEligible(p)) continue;
          const matchPre = !p.grouped.OC.length && kind !== 'OC' ? fallbackScore(p, doc, rows, p.materials) : null;
          if (kind !== 'OC' && !p.grouped.OC.length) {
            if (matchPre?.plausible) plausible.push(p);
            continue;
          }
          const supplier = nameKey(doc.contact_name);
          const supplierOrders = kind === 'EM' && supplier
            ? p.grouped.OF.filter(of => nameKey(of.doc.contact_name) === supplier && date(of.doc) <= date(doc)) : [];
          const reference = clean(doc.reference);
          const ofNumber = reference.match(/\b(?:O\.?F\.?|O\.?D\.?A\.?|ORDINE\s+(?:FORNITORE|ACQUISTO))\s*(?:N[.°]\s*)?([A-Z0-9]+(?:[/-][A-Z0-9]+)*)\b/)?.[1];
          const origin = ofNumber && supplierOrders.some(({ doc: of }) => clean(of.doc_number) === ofNumber);
          const expected = supplierOrders.length ? quantities(supplierOrders.flatMap(of => of.doc.rows || []), isNonMaterial) : p.materials;
          const match = fallbackScore(p, doc, rows, expected);
          const customerOrder = kind === 'FTV' && p.names.includes(nameKey(doc.contact_name)) &&
            p.grouped.OC.some(({ doc: oc }) => oc.doc_number &&
              (doc.customer_order_numbers || []).includes(clean(oc.doc_number)));
          const score = origin || customerOrder ? 6 : match.score;
          if (score > bestScore) {
            bestScore = score;
            candidates = [p];
            invoiceSignals = customerOrder ? ['numero OC e intestazione'] : match.signals;
          } else if (score > 0 && score === bestScore) {
            candidates.push(p);
          }
          if (match.plausible || (supplierOrders.length && match.sku)) plausible.push(p);
        }
        if (!candidates.length) intrinsicallyPending(key, plausible);
        reason = kind === 'FTV' && invoiceSignals.length ? invoiceSignals.join(' + ') : 'Dati incrociati';
      }

      if (candidates.length === 1) {
        candidates[0].grouped[kind].push({ key, doc, reason });
      } else if (candidates.length > 1) {
        intrinsicallyPending(key, candidates);
      }
    }
  }

  assign('OC');
  for (const p of profiles) {
    const orders = p.grouped.OC;
    if (!orders.length) continue;
    const best = Math.min(...orders.map(x => priority(x.reason)));
    p.grouped.OC = orders.filter(x => priority(x.reason) === best);
    if (p.grouped.OC.length > 1 && best >= priority('Riferimento OC e nominativo')) {
      for (const { key } of p.grouped.OC) p.pending.add(key);
      p.grouped.OC = [];
      continue;
    }
    for (const { doc } of p.grouped.OC) {
      const name = nameKey(doc.contact_name);
      if (name && !p.names.includes(name)) p.names.push(name);
      const address = declaredAddress(doc);
      if (address) p.addresses.add(address);
      if (doc.dest_city) p.cities.add(words(doc.dest_city));
      if (words(doc.reference)) p.refs.add(words(doc.reference));
      const referenceCode = clean(doc.reference).match(/^(?=[A-Z0-9-]*[A-Z])(?=[A-Z0-9-]*\d)([A-Z0-9]{4,12}(?:-[A-Z0-9]{2,6})?)\b/)?.[1];
      if (referenceCode && (hasName(p.names, doc.reference) || best <= priority('ID Giobby'))) {
        p.codes.add(referenceCode);
        addTo(codesBySite, idKey(p.site, 'OC', referenceCode), p);
      }
    }
    const orderMaterials = quantities(p.grouped.OC.flatMap(x => x.doc.rows || []), isNonMaterial);
    if (orderMaterials.length) p.materials = orderMaterials;
  }

  for (const kind of includeInvoices ? ['FTV'] : ['OF', 'EM', 'DDT']) assign(kind);

  const DOC_ORDER = { OC: 0, OF: 1, EM: 2, DDT: 3, FTV: 4 };
  function describe(doc, reason) {
    return {
      type: type(doc),
      number: doc.doc_number || '',
      date: date(doc),
      reference: doc.reference || '',
      supplier: String(doc.contact_name || '').trim(),
      doc_status: String(doc.doc_status || '').trim(),
      id: doc.giobby_id || '',
      sede: sede(doc),
      reason
    };
  }
  const sortDocs = docs => [...docs].sort((a, b) =>
    (DOC_ORDER[a.type] ?? 9) - (DOC_ORDER[b.type] ?? 9) ||
    String(a.date || '').localeCompare(String(b.date || '')) ||
    String(a.number || '').localeCompare(String(b.number || ''))
  );

  return new Map(profiles.map(p => {
    const g = p.grouped;
    const delivery = coverage(p.materials, quantities(g.DDT.flatMap(x => x.doc.rows || []), isNonMaterial));
    const breakdown = receiptBreakdown(p, g, isNonMaterial);
    const receipt = g.EM.length ? breakdown.coverage : 'unknown';
    const activeMaterials = (p.commessa.materials || []).filter(m =>
      m && !m.is_excluded && !isNonMaterial(m.description, m.code || m.item_code, m.qty_oc ?? m.qty)
    );
    const allInWarehouse = p.commessa.purchase_type === 'warehouse' ||
      (activeMaterials.length > 0 && activeMaterials.every(isInWarehouseMaterial));
    return [p.commessa, {
      ...(includeInvoices ? {
        invoiceMatches: g.FTV,
        invoiceCandidates: [...p.pending].map(key => pool.get(key)).filter(doc => type(doc) === 'FTV')
      } : {}),
      hasDdt: g.DDT.length > 0,
      ddtCoversCommessa: g.DDT.length > 0 && delivery === 'complete',
      allInWarehouse,
      delivery, receipt,
      suppliers: breakdown.suppliers,
      pending: p.pending.size,
      documents: sortDocs(Object.values(g).flatMap(docs => docs.map(({ doc, reason }) => describe(doc, reason)))),
      candidates: sortDocs([...p.pending].map(key => describe(pool.get(key), 'Abbinamento da verificare')))
    }];
  }));
}
