import fs from 'node:fs';
import path from 'node:path';
import { readJsonCached, invalidateJsonCache } from '../safe-json.js';
import { isCantiereVisibleToUser } from '../auth.js';
import { APP_ROOT } from '../env.js';
import { getCantiereFtvDocs } from '../genesy-hub-engine.js';
import { getStoricoAiKeys, isInStoricoAi, summarizeBillingStatus } from '../storico-ai.js';

let _cantieriSliceCache = { filePath: '', mtimeMs: -1, data: null };

export function resolveCantieriPath(config) {
  const localPath = path.join(config.ANTIGRAVITY_ROOT, 'Gestione cantieri', 'backend', 'cantieritech_data.json');
  if (fs.existsSync(localPath)) return localPath;
  const snapPath = path.join(APP_ROOT, 'data', 'cloud_snapshot.json');
  return fs.existsSync(snapPath) ? snapPath : localPath;
}

export function loadCantieriSliceCached(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return { data: null, mtimeMs: 0 };
  const mtimeMs = fs.statSync(filePath).mtimeMs;
  if (_cantieriSliceCache.filePath === filePath && _cantieriSliceCache.mtimeMs === mtimeMs && _cantieriSliceCache.data) {
    return { data: _cantieriSliceCache.data, mtimeMs };
  }
  const full = readJsonCached(filePath);
  const isSnap = path.basename(filePath).toLowerCase() === 'cloud_snapshot.json';
  const slice = isSnap && full
    ? {
        cantieri: full.cantieri || [],
        deleted_cantieri_ids: full.deleted_cantieri_ids || [],
        sopralluoghi: full.sopralluoghi || [],
        pose_artigiani: full.pose_artigiani || [],
        timeline_sal: full.timeline_sal || [],
        ordini_giobby: full.ordini_giobby || [],
        note_vocali: full.note_vocali || [],
        artigiani: full.artigiani || []
      }
    : full;
  if (isSnap) {
    invalidateJsonCache(filePath);
  }
  _cantieriSliceCache = { filePath, mtimeMs, data: slice };
  return { data: slice, mtimeMs };
}

export function loadCantieriStore(config) {
  const filePath = resolveCantieriPath(config);
  return loadCantieriSliceCached(filePath).data;
}

export function getCantieriStatus(config) {
  const filePath = resolveCantieriPath(config);
  if (!fs.existsSync(filePath)) {
    return { connected: false, reason: 'cantieritech_data.json non trovato' };
  }
  const data = loadCantieriStore(config);
  return {
    connected: true,
    cantieriCount: (data?.cantieri || []).length,
    sopralluoghiCount: (data?.sopralluoghi || []).length,
    artigianiCount: (data?.artigiani || []).length
  };
}

export function searchCantieri({ query = '', limit = 15 } = {}, user, config) {
  const store = loadCantieriStore(config);
  if (!store) return { ok: false, error: 'Archivio Gestione Cantieri non disponibile.' };

  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const max = Math.min(Math.max(Number(limit) || 15, 1), 50);

  const deletedIds = new Set((store.deleted_cantieri_ids || []).map(String));
  let cantieri = (store.cantieri || []).filter(c => !deletedIds.has(String(c.id)));
  cantieri = cantieri.filter(c => isCantiereVisibleToUser(c, user));

  if (terms.length > 0) {
    cantieri = cantieri.filter(c => {
      const text = [
        c.id,
        c.titolo,
        c.nome,
        c.cliente_nome,
        c.cliente,
        c.client_name,
        c.indirizzo,
        c.citta,
        c.quote_code,
        c.codice,
        c.ordine_cliente,
        c.commerciale_responsabile,
        c.agente,
        c.agent_name,
        c.posatore_assegnato,
        c.posatore,
        c.note_cantiere,
        c.note_tecniche,
        c.note
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return terms.every(t => text.includes(t));
    });
  }

  const isAdmin = user?.role === 'ADMIN';
  const storicoKeys = isAdmin ? getStoricoAiKeys(config) : null;

  return {
    ok: true,
    total_matched: cantieri.length,
    cantieri: cantieri.slice(0, max).map(c => ({
      id: c.id,
      nome: c.titolo || c.nome || c.cliente_nome || c.cliente,
      cliente: c.cliente_nome || c.cliente || c.client_name,
      indirizzo: [c.indirizzo, c.citta].filter(Boolean).join(', '),
      stato: c.stato_sal || c.stato || c.status,
      agente: c.commerciale_responsabile || c.agente || c.agent_name || null,
      codice_commessa: c.quote_code || c.codice || c.ordine_cliente || null,
      valore_totale: Number(c.valore_totale) || 0,
      posatore: c.posatore_assegnato || c.posatore || null,
      data_inizio: c.data_posa_inizio || c.data_creazione || null,
      data_fine: c.data_posa_fine || c.data_posa_prevista || null,
      note: c.note_cantiere || c.note_tecniche || c.note || '',
      ...(isAdmin ? {
        stato_fatturazione: summarizeBillingStatus(getCantiereFtvDocs(c.id, user, config), {
          isArchived: isInStoricoAi(storicoKeys, c.quote_code, c.codice, c.id)
        })
      } : {})
    }))
  };
}

export function getCantiereDetail(idOrName, user, config) {
  const store = loadCantieriStore(config);
  if (!store) return { ok: false, error: 'Archivio Gestione Cantieri non disponibile.' };

  const target = String(idOrName || '').toLowerCase().trim();
  if (!target) return { ok: false, error: 'Nome o ID cantiere mancante.' };

  const deletedIds = new Set((store.deleted_cantieri_ids || []).map(String));
  const visible = (store.cantieri || [])
    .filter(c => !deletedIds.has(String(c.id)))
    .filter(c => isCantiereVisibleToUser(c, user));

  const found = visible.find(c => String(c.id) === target) ||
    visible.find(c => JSON.stringify(c).toLowerCase().includes(target));

  if (!found) {
    return { ok: false, error: `Nessun cantiere visibile trovato per "${idOrName}".` };
  }

  const cid = String(found.id);
  const sopralluoghi = (store.sopralluoghi || []).filter(s => String(s.cantiere_id) === cid);
  const pose = (store.pose_artigiani || []).filter(p => String(p.cantiere_id) === cid);
  const sal = (store.timeline_sal || []).filter(s => String(s.cantiere_id) === cid);
  const ordini = (store.ordini_giobby || []).filter(o => String(o.cantiere_id) === cid);
  const noteVocali = (store.note_vocali || []).filter(n => String(n.cantiere_id) === cid);

  const isAdmin = user?.role === 'ADMIN';
  const storicoKeys = isAdmin ? getStoricoAiKeys(config) : null;

  return {
    ok: true,
    cantiere: found,
    ...(isAdmin ? {
      stato_fatturazione: summarizeBillingStatus(getCantiereFtvDocs(found.id, user, config), {
        isArchived: isInStoricoAi(storicoKeys, found.quote_code, found.codice, found.id)
      })
    } : {}),
    sopralluoghi,
    pose_artigiani: pose,
    timeline_sal: sal,
    ordini_giobby: ordini,
    note_vocali: noteVocali
  };
}
