import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readPillarStore, writePillarStore } from './genesy-hub-store.js';
import { loadCruscottoStore } from './connectors/cruscotto.js';
import { isCommessaVisibleToUser } from './auth.js';
import { readJsonCached } from './safe-json.js';
import { APP_ROOT } from './env.js';

export const CATEGORIE_VALID = new Set(['rimanenza', 'reso']);
export const STATI_VALID = new Set(['disponibile', 'impegnato', 'riallocato', 'smaltito']);

function norm(v) {
  return String(v || '').trim();
}

function normLower(v) {
  return norm(v).toLowerCase();
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function actorName(user = {}) {
  return user?.label || user?.user || 'admin';
}

function calcValoreTotale(qty, unitPrice, explicitTotal) {
  if (explicitTotal !== undefined && explicitTotal !== null && explicitTotal !== '' && Number.isFinite(Number(explicitTotal))) {
    return Math.round(Number(explicitTotal) * 100) / 100;
  }
  return Math.round(num(qty, 0) * num(unitPrice, 0) * 100) / 100;
}

export function listRimanenzeResi({ q = '', categoria = 'all', stato = 'all', magazzino = 'all' } = {}, config = {}) {
  const store = readPillarStore(config);
  const all = Array.isArray(store.rimanenze_resi_archivio) ? store.rimanenze_resi_archivio : [];
  const importedIds = new Set(all.map(x => norm(x.commessa_origine_id)).filter(Boolean));
  const rim3112 = Array.isArray(store.rimanenze_commesse_ai) ? store.rimanenze_commesse_ai : [];
  const unimportedRimCount = rim3112.filter(r => r?.id && !importedIds.has(norm(r.id))).length;

  const query = normLower(q);
  const terms = query ? query.split(/\s+/).filter(Boolean) : [];
  const catFilter = normLower(categoria);
  const statoFilter = normLower(stato);
  const magFilter = normLower(magazzino);

  const summary = {
    totale_lotti: all.length,
    rimanenze_count: 0,
    rimanenze_qty: 0,
    rimanenze_valore: 0,
    resi_count: 0,
    resi_qty: 0,
    resi_valore: 0,
    disponibili_count: 0,
    impegnati_count: 0,
    riallocati_count: 0,
    smaltiti_count: 0,
    unimported_rimanenze_31_12_count: unimportedRimCount
  };

  for (const it of all) {
    const qty = num(it.quantita, 0);
    const val = num(it.valore_totale, 0);
    if (it.categoria === 'reso') {
      summary.resi_count += 1;
      summary.resi_qty += qty;
      summary.resi_valore += val;
    } else {
      summary.rimanenze_count += 1;
      summary.rimanenze_qty += qty;
      summary.rimanenze_valore += val;
    }
    if (it.stato === 'impegnato') summary.impegnati_count += 1;
    else if (it.stato === 'riallocato') summary.riallocati_count += 1;
    else if (it.stato === 'smaltito') summary.smaltiti_count += 1;
    else summary.disponibili_count += 1;
  }

  summary.rimanenze_qty = Math.round(summary.rimanenze_qty * 100) / 100;
  summary.rimanenze_valore = Math.round(summary.rimanenze_valore * 100) / 100;
  summary.resi_qty = Math.round(summary.resi_qty * 100) / 100;
  summary.resi_valore = Math.round(summary.resi_valore * 100) / 100;

  const filtered = all.filter(it => {
    if (catFilter && catFilter !== 'all' && normLower(it.categoria) !== catFilter) return false;
    if (statoFilter && statoFilter !== 'all' && normLower(it.stato) !== statoFilter) return false;
    if (magFilter && magFilter !== 'all' && normLower(it.magazzino) !== magFilter) return false;
    if (terms.length > 0) {
      const hay = [
        it.codice_lotto,
        it.partita,
        it.descrizione,
        it.cliente_origine,
        it.commessa_origine,
        it.commessa_destinazione,
        it.magazzino,
        it.ubicazione,
        it.fornitore,
        it.motivo_reso,
        it.note
      ].filter(Boolean).join(' ').toLowerCase();
      if (!terms.every(t => hay.includes(t))) return false;
    }
    return true;
  }).sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')));

  return {
    ok: true,
    summary,
    total: filtered.length,
    items: filtered
  };
}

export function createRimanenzaReso(payload = {}, user = {}, config = {}) {
  const descrizione = norm(payload.descrizione);
  const codice_lotto = norm(payload.codice_lotto);
  if (!descrizione && !codice_lotto) {
    return { ok: false, error: 'Inserisci almeno un codice lotto/partita o una descrizione.' };
  }

  const categoria = CATEGORIE_VALID.has(normLower(payload.categoria)) ? normLower(payload.categoria) : 'rimanenza';
  const stato = STATI_VALID.has(normLower(payload.stato)) ? normLower(payload.stato) : 'disponibile';
  const quantita = num(payload.quantita, 1);
  const valore_unitario = num(payload.valore_unitario, 0);
  const valore_totale = calcValoreTotale(quantita, valore_unitario, payload.valore_totale);
  const now = new Date().toISOString();
  const actor = actorName(user);

  const entry = {
    id: `RR-${crypto.randomUUID().slice(0, 8)}`,
    categoria,
    stato,
    codice_lotto: codice_lotto || `LOT-${Date.now().toString().slice(-6)}`,
    partita: norm(payload.partita),
    descrizione: descrizione || codice_lotto,
    cliente_origine: norm(payload.cliente_origine),
    commessa_origine: norm(payload.commessa_origine),
    commessa_origine_id: norm(payload.commessa_origine_id),
    commessa_destinazione: norm(payload.commessa_destinazione),
    magazzino: norm(payload.magazzino) || (categoria === 'reso' ? 'Area Resi' : 'G26'),
    ubicazione: norm(payload.ubicazione),
    quantita,
    um: norm(payload.um) || 'mq',
    valore_unitario,
    valore_totale,
    fornitore: norm(payload.fornitore),
    motivo_reso: norm(payload.motivo_reso),
    note: norm(payload.note),
    source_type: norm(payload.source_type) || 'manual',
    created_at: now,
    created_by: actor,
    updated_at: now,
    updated_by: actor,
    movimenti: [
      {
        id: `MV-${crypto.randomUUID().slice(0, 8)}`,
        data: now,
        azione: 'CARICO',
        da: norm(payload.commessa_origine) || norm(payload.source_type) || 'Inserimento manuale',
        a: `${categoria.toUpperCase()} · ${norm(payload.magazzino) || (categoria === 'reso' ? 'Area Resi' : 'G26')}${norm(payload.ubicazione) ? ' / ' + norm(payload.ubicazione) : ''}`,
        quantita,
        um: norm(payload.um) || 'mq',
        commessa_destinazione: norm(payload.commessa_destinazione),
        nota: norm(payload.note) || 'Caricato in Archivio Rimanenze & Resi',
        autore: actor
      }
    ]
  };

  const store = readPillarStore(config);
  if (!Array.isArray(store.rimanenze_resi_archivio)) store.rimanenze_resi_archivio = [];
  store.rimanenze_resi_archivio.unshift(entry);
  writePillarStore(store);

  return { ok: true, item: entry };
}

export function updateRimanenzaReso(id, patch = {}, user = {}, config = {}) {
  const store = readPillarStore(config);
  const list = Array.isArray(store.rimanenze_resi_archivio) ? store.rimanenze_resi_archivio : [];
  const idx = list.findIndex(x => x.id === id);
  if (idx === -1) return { ok: false, error: 'Lotto / partita non trovato.' };

  const curr = list[idx];
  const now = new Date().toISOString();
  const actor = actorName(user);

  const nextQty = patch.quantita !== undefined ? num(patch.quantita, curr.quantita) : curr.quantita;
  const nextUnit = patch.valore_unitario !== undefined ? num(patch.valore_unitario, curr.valore_unitario) : curr.valore_unitario;
  const nextTotal = patch.valore_totale !== undefined
    ? calcValoreTotale(nextQty, nextUnit, patch.valore_totale)
    : (patch.quantita !== undefined || patch.valore_unitario !== undefined)
      ? calcValoreTotale(nextQty, nextUnit)
      : curr.valore_totale;

  const updated = {
    ...curr,
    categoria: patch.categoria && CATEGORIE_VALID.has(normLower(patch.categoria)) ? normLower(patch.categoria) : curr.categoria,
    stato: patch.stato && STATI_VALID.has(normLower(patch.stato)) ? normLower(patch.stato) : curr.stato,
    codice_lotto: patch.codice_lotto !== undefined ? norm(patch.codice_lotto) : curr.codice_lotto,
    partita: patch.partita !== undefined ? norm(patch.partita) : curr.partita,
    descrizione: patch.descrizione !== undefined ? norm(patch.descrizione) : curr.descrizione,
    cliente_origine: patch.cliente_origine !== undefined ? norm(patch.cliente_origine) : curr.cliente_origine,
    commessa_origine: patch.commessa_origine !== undefined ? norm(patch.commessa_origine) : curr.commessa_origine,
    commessa_destinazione: patch.commessa_destinazione !== undefined ? norm(patch.commessa_destinazione) : curr.commessa_destinazione,
    magazzino: patch.magazzino !== undefined ? norm(patch.magazzino) : curr.magazzino,
    ubicazione: patch.ubicazione !== undefined ? norm(patch.ubicazione) : curr.ubicazione,
    quantita: nextQty,
    um: patch.um !== undefined ? norm(patch.um) : curr.um,
    valore_unitario: nextUnit,
    valore_totale: nextTotal,
    fornitore: patch.fornitore !== undefined ? norm(patch.fornitore) : curr.fornitore,
    motivo_reso: patch.motivo_reso !== undefined ? norm(patch.motivo_reso) : curr.motivo_reso,
    note: patch.note !== undefined ? norm(patch.note) : curr.note,
    updated_at: now,
    updated_by: actor
  };

  list[idx] = updated;
  store.rimanenze_resi_archivio = list;
  writePillarStore(store);

  return { ok: true, item: updated };
}

export function moveLottoPartita(id, payload = {}, user = {}, config = {}) {
  const store = readPillarStore(config);
  const list = Array.isArray(store.rimanenze_resi_archivio) ? store.rimanenze_resi_archivio : [];
  const idx = list.findIndex(x => x.id === id);
  if (idx === -1) return { ok: false, error: 'Lotto / partita non trovato.' };

  const curr = list[idx];
  const now = new Date().toISOString();
  const actor = actorName(user);

  const destCategoria = payload.categoria_dest && CATEGORIE_VALID.has(normLower(payload.categoria_dest))
    ? normLower(payload.categoria_dest)
    : curr.categoria;
  const destStato = payload.stato_dest && STATI_VALID.has(normLower(payload.stato_dest))
    ? normLower(payload.stato_dest)
    : curr.stato;
  const destMag = payload.magazzino_dest !== undefined ? norm(payload.magazzino_dest) : curr.magazzino;
  const destUbi = payload.ubicazione_dest !== undefined ? norm(payload.ubicazione_dest) : curr.ubicazione;
  const destCommessa = payload.commessa_destinazione !== undefined ? norm(payload.commessa_destinazione) : curr.commessa_destinazione;
  const destPartita = payload.partita_dest !== undefined && norm(payload.partita_dest) ? norm(payload.partita_dest) : curr.partita;
  const motivoReso = payload.motivo_reso !== undefined ? norm(payload.motivo_reso) : curr.motivo_reso;
  const nota = norm(payload.nota);

  const currQty = num(curr.quantita, 0);
  const reqQty = payload.quantita_spostata !== undefined && payload.quantita_spostata !== '' && payload.quantita_spostata !== null
    ? num(payload.quantita_spostata, currQty)
    : currQty;

  if (reqQty <= 0) {
    return { ok: false, error: 'La quantità da spostare deve essere maggiore di zero.' };
  }

  const fromLabel = `${curr.categoria.toUpperCase()} · ${curr.magazzino || '-'}${curr.ubicazione ? ' / ' + curr.ubicazione : ''} (${curr.stato})`;
  const toLabel = `${destCategoria.toUpperCase()} · ${destMag || '-'}${destUbi ? ' / ' + destUbi : ''} (${destStato})${destCommessa ? ' → Comm. ' + destCommessa : ''}`;

  // Spostamento parziale: riduce il lotto sorgente e crea un nuovo lotto/partita con la quota spostata
  if (currQty > 0 && reqQty < currQty) {
    const remainingQty = Math.round((currQty - reqQty) * 1000) / 1000;
    const unitPrice = num(curr.valore_unitario, 0);
    const ratioMoved = reqQty / currQty;
    const movedTotal = unitPrice > 0
      ? calcValoreTotale(reqQty, unitPrice)
      : Math.round(num(curr.valore_totale, 0) * ratioMoved * 100) / 100;
    const remainingTotal = unitPrice > 0
      ? calcValoreTotale(remainingQty, unitPrice)
      : Math.max(0, Math.round((num(curr.valore_totale, 0) - movedTotal) * 100) / 100);

    const sourceMovs = Array.isArray(curr.movimenti) ? [...curr.movimenti] : [];
    sourceMovs.unshift({
      id: `MV-${crypto.randomUUID().slice(0, 8)}`,
      data: now,
      azione: 'SPOSTAMENTO PARZIALE',
      da: fromLabel,
      a: toLabel,
      quantita: reqQty,
      um: curr.um,
      commessa_destinazione: destCommessa,
      nota: nota || `Spostati ${reqQty} ${curr.um} su ${toLabel}`,
      autore: actor
    });

    const updatedSource = {
      ...curr,
      quantita: remainingQty,
      valore_totale: remainingTotal,
      updated_at: now,
      updated_by: actor,
      movimenti: sourceMovs
    };
    list[idx] = updatedSource;

    const splitItem = {
      ...curr,
      id: `RR-${crypto.randomUUID().slice(0, 8)}`,
      parent_id: curr.id,
      categoria: destCategoria,
      stato: destStato,
      partita: destPartita,
      magazzino: destMag,
      ubicazione: destUbi,
      commessa_destinazione: destCommessa,
      motivo_reso: motivoReso,
      quantita: reqQty,
      valore_totale: movedTotal,
      note: nota ? `${curr.note ? curr.note + ' | ' : ''}${nota}` : curr.note,
      created_at: now,
      created_by: actor,
      updated_at: now,
      updated_by: actor,
      movimenti: [
        {
          id: `MV-${crypto.randomUUID().slice(0, 8)}`,
          data: now,
          azione: 'SPOSTAMENTO (SPLIT)',
          da: fromLabel,
          a: toLabel,
          quantita: reqQty,
          um: curr.um,
          commessa_destinazione: destCommessa,
          nota: nota || `Quota spostata da ${curr.codice_lotto || curr.id}`,
          autore: actor
        }
      ]
    };

    list.unshift(splitItem);
    store.rimanenze_resi_archivio = list;
    writePillarStore(store);
    return { ok: true, split: true, source: updatedSource, item: splitItem };
  }

  // Spostamento totale
  const movs = Array.isArray(curr.movimenti) ? [...curr.movimenti] : [];
  movs.unshift({
    id: `MV-${crypto.randomUUID().slice(0, 8)}`,
    data: now,
    azione: 'SPOSTAMENTO',
    da: fromLabel,
    a: toLabel,
    quantita: currQty,
    um: curr.um,
    commessa_destinazione: destCommessa,
    nota: nota || `Spostato da ${fromLabel} a ${toLabel}`,
    autore: actor
  });

  const updated = {
    ...curr,
    categoria: destCategoria,
    stato: destStato,
    partita: destPartita,
    magazzino: destMag,
    ubicazione: destUbi,
    commessa_destinazione: destCommessa,
    motivo_reso: motivoReso,
    note: nota ? `${curr.note ? curr.note + ' | ' : ''}${nota}` : curr.note,
    updated_at: now,
    updated_by: actor,
    movimenti: movs
  };

  list[idx] = updated;
  store.rimanenze_resi_archivio = list;
  writePillarStore(store);
  return { ok: true, split: false, item: updated };
}

export function deleteRimanenzaReso(id, config = {}) {
  const store = readPillarStore(config);
  const list = Array.isArray(store.rimanenze_resi_archivio) ? store.rimanenze_resi_archivio : [];
  const next = list.filter(x => x.id !== id);
  if (next.length === list.length) return { ok: false, error: 'Lotto / partita non trovato.' };
  store.rimanenze_resi_archivio = next;
  writePillarStore(store);
  return { ok: true, removed_id: id };
}

export function importRimanenze3112(user = {}, config = {}) {
  const store = readPillarStore(config);
  if (!Array.isArray(store.rimanenze_resi_archivio)) store.rimanenze_resi_archivio = [];
  const rimList = Array.isArray(store.rimanenze_commesse_ai) ? store.rimanenze_commesse_ai : [];
  const existingOrigIds = new Set(store.rimanenze_resi_archivio.map(x => norm(x.commessa_origine_id)).filter(Boolean));
  const now = new Date().toISOString();
  const actor = actorName(user);

  let imported = 0;
  let skipped = 0;

  for (const rc of rimList) {
    if (!rc?.id || existingOrigIds.has(norm(rc.id))) {
      skipped += 1;
      continue;
    }
    const docs = Array.isArray(rc.docs) ? rc.docs : [];
    const firstSupplier = docs.find(d => d?.contact_name)?.contact_name || '';
    const sumAmount = Math.round(docs.reduce((s, d) => s + num(d?.total_amount, 0), 0) * 100) / 100;

    store.rimanenze_resi_archivio.push({
      id: `RR-${crypto.randomUUID().slice(0, 8)}`,
      categoria: 'rimanenza',
      stato: 'disponibile',
      codice_lotto: norm(rc.quote_code) || norm(rc.id),
      partita: norm(rc.quote_date) || '31/12',
      descrizione: norm(rc.client_name || rc.genesy_reference || rc.quote_code),
      cliente_origine: norm(rc.client_name),
      commessa_origine: norm(rc.quote_code),
      commessa_origine_id: norm(rc.id),
      commessa_destinazione: '',
      magazzino: 'G26',
      ubicazione: 'Rimanenze 31/12',
      quantita: 1,
      um: 'lotto',
      valore_unitario: sumAmount,
      valore_totale: sumAmount,
      fornitore: norm(firstSupplier),
      motivo_reso: '',
      note: norm(rc.genesy_notes) || 'Importato da Rimanenze 31/12',
      source_type: 'rimanenze_31_12',
      created_at: now,
      created_by: actor,
      updated_at: now,
      updated_by: actor,
      movimenti: [
        {
          id: `MV-${crypto.randomUUID().slice(0, 8)}`,
          data: now,
          azione: 'IMPORTAZIONE',
          da: 'Rimanenze 31/12 (Cruscotto)',
          a: 'RIMANENZA · G26 / Rimanenze 31/12',
          quantita: 1,
          um: 'lotto',
          commessa_destinazione: '',
          nota: norm(rc.genesy_notes) || 'Importato da Rimanenze 31/12',
          autore: actor
        }
      ]
    });
    existingOrigIds.add(norm(rc.id));
    imported += 1;
  }

  if (imported > 0) {
    writePillarStore(store);
  }

  return {
    ok: true,
    imported,
    skipped,
    total: store.rimanenze_resi_archivio.length
  };
}

export function searchSourcesForArchivio({ q = '', limit = 30 } = {}, user = {}, config = {}) {
  const query = normLower(q);
  const terms = query ? query.split(/\s+/).filter(Boolean) : [];
  const maxItems = Math.min(Math.max(Number(limit) || 30, 5), 80);
  const results = [];

  const store = readPillarStore(config);
  const alreadyImportedIds = new Set((store.rimanenze_resi_archivio || []).map(x => norm(x.commessa_origine_id)).filter(Boolean));

  // 1. Rimanenze 31/12
  for (const rc of (store.rimanenze_commesse_ai || [])) {
    const hay = [rc.quote_code, rc.client_name, rc.genesy_reference, rc.genesy_notes].filter(Boolean).join(' ').toLowerCase();
    if (terms.length > 0 && !terms.every(t => hay.includes(t))) continue;
    results.push({
      source_type: 'rimanenze_31_12',
      source_id: rc.id,
      already_in_archivio: alreadyImportedIds.has(norm(rc.id)),
      codice_lotto: norm(rc.quote_code || rc.id),
      partita: norm(rc.quote_date || '31/12'),
      descrizione: norm(rc.client_name || rc.genesy_reference || rc.quote_code),
      cliente_origine: norm(rc.client_name),
      commessa_origine: norm(rc.quote_code),
      magazzino: 'G26',
      quantita: 1,
      um: 'lotto',
      valore_unitario: 0,
      fornitore: '',
      note: norm(rc.genesy_notes || 'Rimanenza 31/12')
    });
  }

  // 2. Commesse Nuovo Cruscotto
  try {
    const crus = loadCruscottoStore(config) || {};
    for (const c of (crus.commesse || [])) {
      if (!isCommessaVisibleToUser(c, user)) continue;
      const hay = [c.quote_code, c.client_name, c.genesy_reference, c.agent_name, c.city].filter(Boolean).join(' ').toLowerCase();
      if (terms.length > 0 && !terms.every(t => hay.includes(t))) continue;
      results.push({
        source_type: 'commessa',
        source_id: c.id || c.quote_code,
        already_in_archivio: alreadyImportedIds.has(norm(c.id || c.quote_code)),
        codice_lotto: norm(c.quote_code),
        partita: norm(c.quote_date || ''),
        descrizione: `${norm(c.client_name || c.quote_code)}${c.genesy_reference ? ' — ' + norm(c.genesy_reference) : ''}`,
        cliente_origine: norm(c.client_name),
        commessa_origine: norm(c.quote_code),
        magazzino: 'G26',
        quantita: 1,
        um: 'lotto',
        valore_unitario: 0,
        fornitore: '',
        note: `Commessa ${norm(c.quote_code)} (${norm(c.operational_status || 'active')})`
      });
      if (results.length >= maxItems) break;
    }
  } catch {}

  // 3. Articoli inventario G26 / MB (da giobby_live_cache.json)
  if (results.length < maxItems) {
    try {
      const dataDir = config.dataDir || path.join(APP_ROOT, 'data');
      const cachePath = path.join(dataDir, 'giobby_live_cache.json');
      if (fs.existsSync(cachePath)) {
        const live = readJsonCached(cachePath);
        const inv = live?.inventory || {};
        for (const [k, v] of Object.entries(inv)) {
          const storage = k.split(':')[1] || 'G26';
          for (const it of (v?.items || [])) {
            const qty = num(it.quantity ?? it.stock ?? it.giacenza, 0);
            if (qty <= 0) continue;
            const code = norm(it.code || it.item_code);
            const desc = norm(it.description || it.name || code);
            const hay = `${code} ${desc} ${storage} ${norm(it.category)} ${norm(it.supplier)}`.toLowerCase();
            if (terms.length > 0 && !terms.every(t => hay.includes(t))) continue;
            results.push({
              source_type: 'inventario',
              source_id: `${storage}:${code}`,
              already_in_archivio: false,
              codice_lotto: code,
              partita: storage,
              descrizione: desc,
              cliente_origine: '',
              commessa_origine: '',
              magazzino: storage,
              quantita: qty,
              um: norm(it.um || it.unit || 'mq'),
              valore_unitario: num(it.price ?? it.unit_price, 0),
              fornitore: norm(it.supplier || ''),
              note: `Da Inventario ${storage}`
            });
            if (results.length >= maxItems) break;
          }
          if (results.length >= maxItems) break;
        }
      }
    } catch {}
  }

  return { ok: true, total: results.length, items: results.slice(0, maxItems) };
}

export function findCommessaPresences({ quote_code = '', commessa_id = '', client_name = '' } = {}, config = {}) {
  const qcTarget = normLower(quote_code);
  const idTarget = normLower(commessa_id);
  const clTarget = normLower(client_name);
  const presences = [];

  // 1. Gestione Cantieri
  try {
    const localCant = path.join(config.ANTIGRAVITY_ROOT || path.resolve(APP_ROOT, '..'), 'Gestione cantieri', 'backend', 'cantieritech_data.json');
    const snapPath = path.join(APP_ROOT, 'data', 'cloud_snapshot.json');
    const cantPath = fs.existsSync(localCant) ? localCant : (fs.existsSync(snapPath) ? snapPath : '');
    if (cantPath) {
      const cantData = readJsonCached(cantPath);
      const deletedSet = new Set((cantData?.deleted_cantieri_ids || []).map(String));
      const matched = [];
      for (const c of (cantData?.cantieri || [])) {
        if (!c || deletedSet.has(String(c.id))) continue;
        const cId = normLower(c.id);
        const cQc = normLower(c.quote_code || c.codice || c.ordine_cliente);
        const cTitle = normLower(c.titolo || c.cliente_nome || c.cliente);
        const matchCode = qcTarget && cQc && cQc === qcTarget;
        const matchId = idTarget && cId && cId === idTarget;
        const matchClient = clTarget && cTitle && (cTitle === clTarget || cTitle.includes(clTarget));
        if (matchCode || matchId || matchClient) {
          matched.push(`${c.titolo || c.cliente_nome || c.id}${c.quote_code ? ' [' + c.quote_code + ']' : ''} (${c.stato_sal || c.stato || 'attivo'})`);
        }
      }
      if (matched.length > 0) {
        presences.push({
          app: 'Gestione Cantieri',
          dettaglio: matched.slice(0, 3).join('; ') + (matched.length > 3 ? ` (+${matched.length - 3})` : '')
        });
      }
    }
  } catch {}

  // 2. Nuovo Cruscotto
  try {
    const crus = loadCruscottoStore(config) || {};
    const matchedCrus = [];
    for (const c of (crus.commesse || [])) {
      const cId = normLower(c.id);
      const cQc = normLower(c.quote_code);
      if ((qcTarget && cQc === qcTarget) || (idTarget && cId === idTarget)) {
        matchedCrus.push(`${c.quote_code || c.id} (stato: ${c.operational_status || 'active'})`);
      }
    }
    if (matchedCrus.length > 0) {
      presences.push({
        app: 'Nuovo Cruscotto',
        dettaglio: matchedCrus.join('; ')
      });
    }
  } catch {}

  // 3. Regia Pose / Cruscotto Operativo & Bilancio & Rimanenze 31/12
  try {
    const pillar = readPillarStore(config);
    const key = qcTarget || idTarget;
    const regiaIncl = (pillar.regia_included_commesse || []).some(k => normLower(k) === key);
    const hasRegiaOv = key && Boolean(pillar.regia_pose_overrides?.[key]);
    if (regiaIncl || hasRegiaOv) {
      presences.push({
        app: 'Cruscotto Operativo / Regia Pose',
        dettaglio: regiaIncl ? 'Inclusa manualmente in Regia' : 'Presente override posa'
      });
    }
    if (key && pillar.bilancio_overrides?.[key]) {
      presences.push({
        app: 'Bilancio & Competenza',
        dettaglio: `Voce manuale: ${pillar.bilancio_overrides[key].voce || 'presente'}`
      });
    }
    const inRim3112 = (pillar.rimanenze_commesse_ai || []).some(r =>
      (idTarget && normLower(r.id) === idTarget) || (qcTarget && normLower(r.quote_code) === qcTarget)
    );
    if (inRim3112) {
      presences.push({
        app: 'Archivio Rimanenze 31/12 (importazione)',
        dettaglio: 'Presente nella lista rimanenze_commesse_ai'
      });
    }
  } catch {}

  return presences;
}
