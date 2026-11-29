import fs from 'node:fs';
import path from 'node:path';
import { isCommessaVisibleToUser } from '../auth.js';
import { APP_ROOT } from '../env.js';

let cache = { mtimeMs: 0, filePath: '', data: null };

function resolveCruscottoPath(config) {
  const localPath = path.join(config.ANTIGRAVITY_ROOT, 'Nuovo Cruscotto', 'data', 'local_cruscotto.json');
  if (fs.existsSync(localPath)) return localPath;
  const snapPath = path.join(APP_ROOT, 'data', 'cloud_snapshot.json');
  return fs.existsSync(snapPath) ? snapPath : localPath;
}

function loadCruscottoStore(config) {
  const filePath = resolveCruscottoPath(config);
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (cache.data && cache.filePath === filePath && cache.mtimeMs === stat.mtimeMs) {
    return cache.data;
  }
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  cache = { mtimeMs: stat.mtimeMs, filePath, data };
  return data;
}

export function getCruscottoStatus(config) {
  const filePath = resolveCruscottoPath(config);
  if (!fs.existsSync(filePath)) {
    return { connected: false, reason: 'local_cruscotto.json non trovato' };
  }
  const data = loadCruscottoStore(config);
  return {
    connected: true,
    commesseCount: (data?.commesse || []).length,
    giobbyDocsCount: (data?.giobbyDocs || []).length,
    lastSyncAt: data?.lastSyncAt || null,
    lastGiobbySyncAt: data?.lastGiobbySyncAt || null
  };
}

function summarizeCommessa(c) {
  const mats = Array.isArray(c.materials) ? c.materials : [];
  const statusCounts = {};
  for (const m of mats) {
    const st = m.receipt_status || 'sconosciuto';
    statusCounts[st] = (statusCounts[st] || 0) + 1;
  }
  return {
    id: c.id,
    sede_code: c.sede_code,
    quote_code: c.quote_code,
    genesy_quote_number: c.genesy_quote_number,
    genesy_reference: c.genesy_reference,
    client_name: c.client_name,
    agent_name: c.agent_name,
    site_address: c.site_address,
    city: c.city,
    quote_date: c.quote_date,
    deadline_date: c.deadline_date,
    operational_status: c.operational_status,
    association_status: c.association_status,
    queue_reason: c.queue_reason,
    materials_count: mats.length,
    materials_by_status: statusCounts,
    docs_count: (c.docs || []).length,
    workings_count: (c.workings || []).length,
    reminders_count: (c.reminders || []).length,
    has_notes: Boolean(c.operational_notes || c.genesy_notes)
  };
}

export function searchCommesse({ query = '', status = '', sede = '', limit = 15 } = {}, user, config) {
  const store = loadCruscottoStore(config);
  if (!store) return { ok: false, error: 'Archivio Nuovo Cruscotto non disponibile.' };

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const max = Math.min(Math.max(Number(limit) || 15, 1), 50);

  let results = (store.commesse || []).filter(c => isCommessaVisibleToUser(c, user));

  if (status) {
    const st = String(status).toLowerCase().trim();
    results = results.filter(c =>
      String(c.operational_status || '').toLowerCase() === st ||
      (c.materials || []).some(m => String(m.receipt_status || '').toLowerCase() === st)
    );
  }

  if (sede) {
    const sd = String(sede).toLowerCase().trim();
    results = results.filter(c => String(c.sede_code || '').toLowerCase() === sd);
  }

  if (terms.length > 0) {
    results = results.filter(c => {
      const matText = (c.materials || []).map(m => `${m.item_code || ''} ${m.description || ''}`).join(' ');
      const docText = (c.docs || []).map(d => `${d.doc_number || ''} ${d.reference || ''} ${d.doc_type || ''}`).join(' ');
      const haystack = [
        c.id,
        c.quote_code,
        c.genesy_quote_number,
        c.genesy_reference,
        c.client_name,
        ...(c.client_aliases || []),
        c.agent_name,
        c.site_address,
        c.client_address,
        c.city,
        c.operational_notes,
        c.genesy_notes,
        matText,
        docText
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

      return terms.every(t => haystack.includes(t));
    });
  }

  results.sort((a, b) => String(b.quote_date || '').localeCompare(String(a.quote_date || '')));
  return {
    ok: true,
    total_matched: results.length,
    returned: Math.min(results.length, max),
    commesse: results.slice(0, max).map(summarizeCommessa)
  };
}

export function getCommessaDetail(idOrCode, user, config) {
  const store = loadCruscottoStore(config);
  if (!store) return { ok: false, error: 'Archivio Nuovo Cruscotto non disponibile.' };

  const target = String(idOrCode || '').toLowerCase().trim();
  if (!target) return { ok: false, error: 'Codice o ID commessa mancante.' };

  const visible = (store.commesse || []).filter(c => isCommessaVisibleToUser(c, user));
  const found = visible.find(c =>
    String(c.id || '').toLowerCase() === target ||
    String(c.quote_code || '').toLowerCase() === target ||
    String(c.genesy_quote_number || '').toLowerCase() === target
  ) || visible.find(c =>
    String(c.quote_code || '').toLowerCase().includes(target) ||
    String(c.client_name || '').toLowerCase().includes(target)
  );

  if (!found) {
    return { ok: false, error: `Nessuna commessa visibile trovata per "${idOrCode}".` };
  }

  return {
    ok: true,
    commessa: {
      ...summarizeCommessa(found),
      client_address: found.client_address,
      zip: found.zip,
      purchase_type: found.purchase_type,
      genesy_notes: found.genesy_notes,
      operational_notes: found.operational_notes,
      reminders: found.reminders || [],
      workings: found.workings || [],
      docs: (found.docs || []).map(d => ({
        id: d.id,
        doc_type: d.doc_type,
        doc_number: d.doc_number,
        doc_date: d.doc_date,
        reference: d.reference,
        contact_name: d.contact_name,
        doc_status: d.doc_status,
        expected_date: d.expected_date
      })),
      materials: (found.materials || []).map(m => ({
        item_code: m.item_code,
        description: m.description,
        uom: m.uom,
        qty_required: m.qty_required,
        qty_ordered: m.qty_ordered,
        qty_received_doc: m.qty_received_doc,
        qty_shipped: m.qty_shipped,
        receipt_status: m.receipt_status,
        physical_verified: m.physical_verified,
        is_ready: m.is_ready
      }))
    }
  };
}

export function searchGiobbyDocsLocal({ query = '', docType = '', limit = 20 } = {}, user, config) {
  const store = loadCruscottoStore(config);
  if (!store) return { ok: false, error: 'Archivio Giobby locale non disponibile.' };

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const max = Math.min(Math.max(Number(limit) || 20, 1), 50);

  // Per gli agenti, filtra i documenti collegati alle proprie commesse visibili
  let allowedDocIds = null;
  if (user.role !== 'ADMIN') {
    allowedDocIds = new Set();
    for (const c of (store.commesse || [])) {
      if (isCommessaVisibleToUser(c, user)) {
        for (const d of (c.docs || [])) {
          if (d.id) allowedDocIds.add(d.id);
          if (d.giobby_id) allowedDocIds.add(String(d.giobby_id));
        }
      }
    }
  }

  let docs = store.giobbyDocs || [];
  if (allowedDocIds) {
    docs = docs.filter(d => allowedDocIds.has(d.id) || allowedDocIds.has(String(d.giobby_id)));
  }

  if (docType) {
    const dt = String(docType).toUpperCase().trim();
    docs = docs.filter(d => String(d.doc_type || '').toUpperCase() === dt);
  }

  if (terms.length > 0) {
    docs = docs.filter(d => {
      const rowText = (d.rows || []).map(r => `${r.item_code || ''} ${r.description || ''}`).join(' ');
      const haystack = [
        d.doc_number,
        d.doc_type,
        d.reference,
        d.contact_name,
        d.dest_company,
        d.dest_address,
        d.dest_city,
        rowText
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return terms.every(t => haystack.includes(t));
    });
  }

  docs.sort((a, b) => String(b.doc_date || '').localeCompare(String(a.doc_date || '')));
  return {
    ok: true,
    total_matched: docs.length,
    documents: docs.slice(0, max).map(d => ({
      id: d.id,
      sede_code: d.sede_code,
      doc_type: d.doc_type,
      doc_number: d.doc_number,
      doc_date: d.doc_date,
      reference: d.reference,
      contact_name: d.contact_name,
      dest_city: d.dest_city,
      doc_status: d.doc_status,
      expected_date: d.expected_date,
      total_amount: d.total_amount || d.total || null,
      rows_count: (d.rows || []).length,
      rows_preview: (d.rows || []).slice(0, 8).map(r => ({
        item_code: r.item_code,
        description: r.description,
        qty: r.qty,
        uom: r.uom,
        price: r.price ?? r.unit_price ?? null,
        total: r.total ?? r.net_amount ?? null
      }))
    }))
  };
}

export function searchStock({ query = '', limit = 20 } = {}, config) {
  const store = loadCruscottoStore(config);
  if (!store) return { ok: false, error: 'Archivio giacenze non disponibile.' };

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const max = Math.min(Math.max(Number(limit) || 20, 1), 50);

  const items = [];
  const collect = (sourceObj, sourceName) => {
    if (!sourceObj) return;
    const arr = Array.isArray(sourceObj) ? sourceObj : Object.entries(sourceObj).map(([k, v]) => ({ code: k, ...(typeof v === 'object' ? v : { qty: v }) }));
    for (const item of arr) {
      items.push({ source: sourceName, ...item });
    }
  };
  collect(store.giacenza26Stock, 'Giacenza26');
  collect(store.italwoodStock, 'Italwood');

  let filtered = items;
  if (terms.length > 0) {
    filtered = items.filter(it => JSON.stringify(it).toLowerCase().includes(terms[0]) && terms.every(t => JSON.stringify(it).toLowerCase().includes(t)));
  }

  return {
    ok: true,
    total_matched: filtered.length,
    items: filtered.slice(0, max)
  };
}

export function getCruscottoKpis(user, config) {
  const store = loadCruscottoStore(config);
  if (!store) return { ok: false, error: 'Archivio Nuovo Cruscotto non disponibile.' };

  const commesse = (store.commesse || []).filter(c => isCommessaVisibleToUser(c, user));
  const byStatus = {};
  const bySede = {};
  let lateMaterials = 0;
  let toOrderMaterials = 0;
  let openReminders = 0;

  for (const c of commesse) {
    const st = c.operational_status || 'active';
    byStatus[st] = (byStatus[st] || 0) + 1;
    const sd = c.sede_code || 'romagna';
    bySede[sd] = (bySede[sd] || 0) + 1;
    if (st === 'active') {
      for (const m of (c.materials || [])) {
        if (m.receipt_status === 'in_ritardo') lateMaterials++;
        if (m.receipt_status === 'da_ordinare') toOrderMaterials++;
      }
      openReminders += (c.reminders || []).filter(r => !r.done).length;
    }
  }

  return {
    ok: true,
    scope: user.role === 'ADMIN' ? 'Tutte le commesse' : `Solo agente ${user.user}`,
    total_commesse: commesse.length,
    by_operational_status: byStatus,
    by_sede: bySede,
    active_materials_in_ritardo: lateMaterials,
    active_materials_da_ordinare: toOrderMaterials,
    open_reminders: openReminders,
    last_sync_at: store.lastSyncAt || null,
    last_giobby_sync_at: store.lastGiobbySyncAt || null
  };
}
