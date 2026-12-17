import { readPillarStore, writePillarStore } from './genesy-hub-store.js';
import { upsertStoricoAiToDb, deleteStoricoAiFromDb } from './supabase-hub-state.js';
import { buildGiobbyDocUrl } from './connectors/giobby-live.js';

export const BILLING_CODE_META = {
  ESTPACC: { scope: 'esterno', phase: 'acconto_1', label: '1° Acconto Esterno' },
  ESTSAC: { scope: 'esterno', phase: 'acconto_2', label: '2° Acconto Esterno' },
  ESTSAL: { scope: 'esterno', phase: 'saldo', label: 'Saldo Esterno' },
  INTPAC: { scope: 'interno', phase: 'acconto_1', label: '1° Acconto Interno' },
  INTSACC: { scope: 'interno', phase: 'acconto_2', label: '2° Acconto Interno' },
  INTSAL: { scope: 'interno', phase: 'saldo', label: 'Saldo Interno' }
};

export const SALDO_CODES = new Set(['INTSAL', 'ESTSAL']);

function normalizeKey(v) {
  return String(v || '').toLowerCase().trim();
}

export function normalizeFtvPaymentState(docStatus) {
  const s = String(docStatus || '').toUpperCase().trim();
  if (s === 'PAID_STATUS') return 'pagata';
  if (s === 'PARTIAL_PAID_STATUS') return 'parziale';
  return 'non_pagata';
}

export function extractFtvBillingCodes(ftvDoc) {
  const found = [];
  const seen = new Set();
  for (const r of (ftvDoc?.rows || [])) {
    const code = String(r?.item_code || r?.code || '').toUpperCase().trim();
    if (BILLING_CODE_META[code] && !seen.has(code)) {
      seen.add(code);
      found.push(code);
    }
  }
  return found;
}

export function getStoricoAiList(config = {}) {
  const store = readPillarStore(config);
  return Array.isArray(store.storico_ai) ? store.storico_ai : [];
}

export function isItemInStoricoScope(item, scope) {
  if (!scope) return true;
  const normScope = String(scope).toLowerCase().trim();
  const itemScope = String(item?.storico_scope || '').toLowerCase().trim();
  const docStatus = String(item?.doc_status || '').toUpperCase().trim();
  const saldoCode = String(item?.saldo_code || '').toUpperCase().trim();
  const closureSrc = String(item?.closure_source || '').toLowerCase().trim();
  const hasPaidSaldo = SALDO_CODES.has(saldoCode) && docStatus === 'PAID_STATUS';

  if (normScope === 'admin' || normScope === 'amministrazione') {
    if (hasPaidSaldo) return true;
    if (itemScope === 'magazzino' || itemScope === 'cantiere' || closureSrc === 'lavoro_finito' || closureSrc === 'manuale_gestione_commesse') {
      return false;
    }
    if (itemScope === 'admin' || itemScope === 'amministrazione' || itemScope === 'both' || itemScope === 'all') return true;
    if (docStatus === 'ARCHIVED_MANUAL' && !itemScope) return true;
    return false;
  }

  if (normScope === 'magazzino') {
    if (itemScope === 'magazzino' || itemScope === 'both' || itemScope === 'all') return true;
    if (hasPaidSaldo) return true;
    return false;
  }

  if (normScope === 'cantiere') {
    if (itemScope === 'cantiere' || itemScope === 'all' || closureSrc === 'lavoro_finito') return true;
    return false;
  }

  return true;
}

export function getStoricoAiKeys(config = {}, { closureSource, scope } = {}) {
  const list = getStoricoAiList(config);
  const keys = new Set();
  for (const item of list) {
    if (closureSource && item.closure_source !== closureSource) continue;
    if (scope && !isItemInStoricoScope(item, scope)) continue;
    const k = normalizeKey(item.commessa_key);
    const qc = normalizeKey(item.quote_code);
    if (k) keys.add(k);
    if (qc) keys.add(qc);
  }
  return keys;
}

export function getManualStoricoAiKeys(config = {}, { scope = 'admin' } = {}) {
  const list = getStoricoAiList(config);
  const keys = new Set();
  for (const item of list) {
    if (scope && !isItemInStoricoScope(item, scope)) continue;
    const isManual = String(item.doc_status || '').toUpperCase() === 'ARCHIVED_MANUAL'
      || String(item.closure_source || '').toLowerCase().startsWith('manuale');
    if (!isManual) continue;
    const k = normalizeKey(item.commessa_key);
    const qc = normalizeKey(item.quote_code);
    if (k) keys.add(k);
    if (qc) keys.add(qc);
  }
  return keys;
}

export function isInStoricoAi(keysSet, ...candidates) {
  if (!keysSet || keysSet.size === 0) return false;
  for (const c of candidates) {
    const k = normalizeKey(c);
    if (k && keysSet.has(k)) return true;
  }
  return false;
}

export function archiveToStoricoAi(items = [], user = {}, config = {}) {
  const store = readPillarStore(config);
  if (!Array.isArray(store.storico_ai)) store.storico_ai = [];

  const existingByKey = new Map();
  for (let i = 0; i < store.storico_ai.length; i++) {
    const k = normalizeKey(store.storico_ai[i]?.commessa_key);
    if (k) existingByKey.set(k, i);
  }
  const now = new Date().toISOString();
  const actor = user.label || user.user || 'admin';
  const added = [];
  const upgraded = [];

  for (const raw of (items || [])) {
    const key = normalizeKey(raw.commessa_key || raw.quote_code || raw.id);
    if (!key) continue;
    const incomingScope = String(raw.storico_scope || '').toLowerCase().trim();
    const incomingPaidSaldo = SALDO_CODES.has(String(raw.saldo_code || '').toUpperCase().trim())
      && String(raw.doc_status || '').toUpperCase().trim() === 'PAID_STATUS';

    if (existingByKey.has(key)) {
      const idx = existingByKey.get(key);
      const prev = store.storico_ai[idx];
      const prevIsAdmin = isItemInStoricoScope(prev, 'admin');
      const wantsAdminUpgrade = !prevIsAdmin && (incomingPaidSaldo || incomingScope === 'both' || incomingScope === 'admin' || !incomingScope);
      if (wantsAdminUpgrade) {
        const next = {
          ...prev,
          ...(incomingPaidSaldo ? {
            saldo_code: String(raw.saldo_code || prev.saldo_code || '').trim(),
            ftv_number: String(raw.ftv_number || prev.ftv_number || '').trim(),
            ftv_date: String(raw.ftv_date || prev.ftv_date || '').trim(),
            ftv_amount: Number(raw.ftv_amount) || prev.ftv_amount || 0,
            doc_status: 'PAID_STATUS',
            giobby_url: String(raw.giobby_url || prev.giobby_url || '').trim()
          } : {
            doc_status: String(raw.doc_status || prev.doc_status || 'ARCHIVED_MANUAL').trim()
          }),
          storico_scope: 'both',
          updated_at: now,
          updated_by: actor
        };
        store.storico_ai[idx] = next;
        upgraded.push(next);
      }
      continue;
    }

    const entry = {
      commessa_key: key,
      quote_code: String(raw.quote_code || raw.commessa || '').trim(),
      cliente: String(raw.cliente || '').trim(),
      zona: String(raw.zona || raw.sede || '').trim(),
      tipo_lavoro: String(raw.tipo_lavoro || '').trim(),
      saldo_code: String(raw.saldo_code || '').trim(),
      ftv_number: String(raw.ftv_number || '').trim(),
      ftv_date: String(raw.ftv_date || '').trim(),
      ftv_amount: Number(raw.ftv_amount) || 0,
      doc_status: String(raw.doc_status || 'PAID_STATUS').trim(),
      giobby_url: String(raw.giobby_url || '').trim(),
      ...(raw.storico_scope ? { storico_scope: String(raw.storico_scope).trim() } : {}),
      ...(raw.closure_source ? { closure_source: String(raw.closure_source) } : {}),
      ...(Array.isArray(raw.evidence) ? { evidence: raw.evidence } : {}),
      archived_at: now,
      archived_by: actor
    };
    existingByKey.set(key, store.storico_ai.length);
    store.storico_ai.push(entry);
    added.push(entry);
  }

  const changedItems = [...added, ...upgraded];
  if (changedItems.length > 0) {
    writePillarStore(store, config);
    upsertStoricoAiToDb(changedItems, config).catch(() => {});
  }

  return {
    ok: true,
    added_count: added.length,
    total_storico_ai: store.storico_ai.length,
    added
  };
}

export function removeFromStoricoAi(commessaKey, config = {}) {
  const target = normalizeKey(commessaKey);
  if (!target) return { ok: false, error: 'Chiave commessa mancante.' };

  const store = readPillarStore(config);
  const before = Array.isArray(store.storico_ai) ? store.storico_ai : [];
  const after = before.filter(
    x => normalizeKey(x.commessa_key) !== target && normalizeKey(x.quote_code) !== target
  );

  if (after.length === before.length) {
    return { ok: false, error: `Commessa "${commessaKey}" non trovata in Storico AI.` };
  }

  store.storico_ai = after;
  writePillarStore(store, config);
  deleteStoricoAiFromDb(target, config).catch(() => {});
  return {
    ok: true,
    removed_key: target,
    total_storico_ai: after.length
  };
}

function extractYearFromCantiere(c, ftvs) {
  const dates = [
    c.data_creazione,
    ...(ftvs || []).map(f => f.doc_date),
    ...((c._detail_docs?.oc) || []).map(o => o.doc_date)
  ]
    .map(d => String(d || '').slice(0, 4))
    .filter(y => /^\d{4}$/.test(y));
  if (dates.length === 0) return null;
  // Usa l'anno più recente tra creazione/documenti
  dates.sort();
  return Number(dates[dates.length - 1]);
}

function formatFtvSummaryList(list) {
  if (!list || list.length === 0) return '-';
  return list
    .map(x => `FTV ${x.doc_number || '?'} (${x.doc_date || '-'}) €${Number(x.amount || 0).toFixed(2)} [${x.pay_label}]`)
    .join('; ');
}

/**
 * Analizza i pagamenti 2025/2026 per codici acconto/saldo interno (INT*) ed esterno (EST*).
 * Restituisce un'anteprima pronta per la conferma in Storico AI (Opzione 2).
 */
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function summarizeBillingStatus(ftvs = [], { isArchived = false } = {}) {
  let totaleFatturato = 0;
  let totaleIncassato = 0;
  let hasAcconto = false;
  let hasAccontoUnpaid = false;
  let hasSaldo = false;
  let hasPaidSaldo = false;
  let hasAltreFtv = false;
  let allAltrePaid = true;

  for (const f of (ftvs || [])) {
    const codes = extractFtvBillingCodes(f);
    const payState = normalizeFtvPaymentState(f.doc_status);
    const amount = Number(f.total_amount ?? f.amount) || 0;
    totaleFatturato += amount;
    if (payState === 'pagata') totaleIncassato += amount;

    if (codes.length === 0) {
      hasAltreFtv = true;
      if (payState !== 'pagata') allAltrePaid = false;
      continue;
    }

    for (const code of codes) {
      const meta = BILLING_CODE_META[code];
      if (!meta) continue;
      if (meta.phase === 'acconto_1' || meta.phase === 'acconto_2') {
        hasAcconto = true;
        if (payState !== 'pagata') hasAccontoUnpaid = true;
      } else if (meta.phase === 'saldo') {
        hasSaldo = true;
        if (payState === 'pagata') hasPaidSaldo = true;
      }
    }
  }

  totaleFatturato = round2(totaleFatturato);
  totaleIncassato = round2(totaleIncassato);
  const totaleDaIncassare = Math.max(0, round2(totaleFatturato - totaleIncassato));

  let statoCodice = 'NESSUNA_FTV';
  let label = 'Nessuna FTV';
  let tone = 'muted';

  if (isArchived && hasPaidSaldo) {
    statoCodice = 'GIA_IN_STORICO_AI';
    label = 'In Storico AI';
    tone = 'ok';
  } else if (hasPaidSaldo) {
    statoCodice = 'SALDO_PAGATO';
    label = 'Saldo pagato';
    tone = 'ok';
  } else if (hasSaldo) {
    statoCodice = 'SALDO_DA_INCASSARE';
    label = 'Saldo da incassare';
    tone = 'warn';
  } else if (hasAcconto) {
    statoCodice = 'SOLO_ACCONTO';
    label = hasAccontoUnpaid ? 'Acconto da incassare' : 'Solo acconto (pagato)';
    tone = hasAccontoUnpaid ? 'err' : 'warn';
  } else if (hasAltreFtv) {
    statoCodice = 'FTV_SENZA_CODICE';
    label = totaleDaIncassare > 0 ? 'FTV da incassare' : 'FTV emessa';
    tone = totaleDaIncassare > 0 ? 'warn' : 'ok';
  }

  return {
    stato_codice: statoCodice,
    label,
    tone,
    ftv_count: (ftvs || []).length,
    totale_fatturato: totaleFatturato,
    totale_incassato: totaleIncassato,
    totale_da_incassare: totaleDaIncassare
  };
}

export function analyzePagamentiIntEstFromMarginalita(
  marginalitaRes,
  { fromYear = 2025, toYear = 2026, query = '', onlyEligible = false, billingFilter = '' } = {},
  config = {}
) {
  if (!marginalitaRes?.ok) {
    return { ok: false, error: marginalitaRes?.error || 'Impossibile caricare i dati commesse/cantieri.' };
  }

  const storicoKeys = getStoricoAiKeys(config, { scope: 'admin' });
  const manualStoricoKeys = getManualStoricoAiKeys(config, { scope: 'admin' });
  const q = String(query || '').toLowerCase().trim();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const filterMode = onlyEligible ? 'saldi_pagati' : String(billingFilter || '').toLowerCase().trim();

  const rows = [];
  const eligibleItems = [];
  const summary = {
    periodo: `${fromYear}-${toYear}`,
    totale_analizzate: 0,
    gia_in_storico_ai: 0,
    pronte_per_storico_ai: 0,
    saldo_da_incassare: 0,
    solo_acconto: 0,
    acconti_da_incassare: 0,
    acconti_pagati_no_saldo: 0,
    ftv_senza_codice: 0,
    nessuna_ftv: 0,
    totale_fatturato_eur: 0,
    totale_incassato_eur: 0,
    acconti_da_incassare_eur: 0,
    saldi_da_incassare_eur: 0
  };

  for (const c of (marginalitaRes.cantieri || [])) {
    // Includi solo preventivi chiusi (OC): commesse con almeno un documento OC collegato (o codice OC-*)
    const hasDetailDocs = Boolean(c._detail_docs && typeof c._detail_docs === 'object');
    const hasOc = (c._detail_docs?.oc?.length || 0) > 0 || /^OC-/i.test(String(c.codice || '').trim());
    if (hasDetailDocs && !hasOc) continue;

    const ftvs = c._detail_docs?.ftv || [];
    const year = extractYearFromCantiere(c, ftvs);
    if (year != null && (year < fromYear || year > toYear)) continue;

    if (terms.length > 0) {
      const hay = [c.codice, c.titolo, c.cliente, c.agente, c.stato_sal].filter(Boolean).join(' ').toLowerCase();
      if (!terms.every(t => hay.includes(t))) continue;
    }

    const commessaKey = normalizeKey(c.codice || c.id);
    const alreadyArchived = isInStoricoAi(storicoKeys, c.codice, c.id);

    const acconti1 = [];
    const acconti2 = [];
    const saldi = [];
    const altreFtv = [];
    const scopes = new Set();

    let rowFatturato = 0;
    let rowIncassato = 0;

    for (const f of ftvs) {
      const codes = extractFtvBillingCodes(f);
      const payState = normalizeFtvPaymentState(f.doc_status);
      const payLabel = payState === 'pagata' ? 'Pagata' : payState === 'parziale' ? 'Parziale' : 'Non pagata';
      const amount = Number(f.total_amount) || 0;
      rowFatturato += amount;
      if (payState === 'pagata') rowIncassato += amount;

      const entry = {
        doc_number: f.doc_number || '',
        doc_date: String(f.doc_date || '').slice(0, 10),
        amount,
        doc_status: f.doc_status || '',
        pay_state: payState,
        pay_label: payLabel,
        giobby_url: f.giobby_url || buildGiobbyDocUrl('FTV', f.giobby_id || f.id),
        codes
      };

      if (codes.length === 0) {
        altreFtv.push(entry);
        continue;
      }

      for (const code of codes) {
        const meta = BILLING_CODE_META[code];
        if (!meta) continue;
        scopes.add(meta.scope);
        if (meta.phase === 'acconto_1') acconti1.push({ ...entry, code });
        else if (meta.phase === 'acconto_2') acconti2.push({ ...entry, code });
        else if (meta.phase === 'saldo') saldi.push({ ...entry, code });
      }
    }

    const rowDaIncassare = Math.max(0, round2(rowFatturato - rowIncassato));
    const hasAccontoUnpaid = [...acconti1, ...acconti2].some(a => a.pay_state !== 'pagata');
    const hasAccontoPaidOnly = (acconti1.length > 0 || acconti2.length > 0) && !hasAccontoUnpaid && saldi.length === 0;

    const paidSaldo = saldi.find(s => s.pay_state === 'pagata') || null;
    const isManualArchived = alreadyArchived && isInStoricoAi(manualStoricoKeys, c.codice, c.id);
    const isArchivedPaid = alreadyArchived && (Boolean(paidSaldo) || isManualArchived);

    let statoChiusura = 'NESSUNA_FTV';
    if (isArchivedPaid) {
      statoChiusura = 'GIA_IN_STORICO_AI';
    } else if (paidSaldo) {
      statoChiusura = 'SALDO_PAGATO';
    } else if (saldi.length > 0) {
      statoChiusura = 'SALDO_DA_INCASSARE';
    } else if (acconti1.length > 0 || acconti2.length > 0) {
      statoChiusura = 'SOLO_ACCONTO';
    } else if (altreFtv.length > 0) {
      statoChiusura = 'FTV_SENZA_CODICE';
    }

    const tipoLavoro = scopes.size === 0
      ? '-'
      : scopes.size === 2
        ? 'misto'
        : [...scopes][0];

    const isEligible = !alreadyArchived && Boolean(paidSaldo);

    if (filterMode === 'saldi_pagati' && !isEligible) continue;
    if (filterMode === 'saldi_da_incassare' && statoChiusura !== 'SALDO_DA_INCASSARE') continue;
    if (filterMode === 'acconti_da_incassare' && (!hasAccontoUnpaid || isArchivedPaid)) continue;
    if (filterMode === 'acconti_pagati_no_saldo' && (!hasAccontoPaidOnly || isArchivedPaid)) continue;
    if (filterMode === 'nessuna_ftv' && statoChiusura !== 'NESSUNA_FTV') continue;

    if (statoChiusura === 'GIA_IN_STORICO_AI') summary.gia_in_storico_ai += 1;
    else if (statoChiusura === 'SALDO_PAGATO') summary.pronte_per_storico_ai += 1;
    else if (statoChiusura === 'SALDO_DA_INCASSARE') summary.saldo_da_incassare += 1;
    else if (statoChiusura === 'SOLO_ACCONTO') summary.solo_acconto += 1;
    else if (statoChiusura === 'FTV_SENZA_CODICE') summary.ftv_senza_codice += 1;
    else summary.nessuna_ftv += 1;

    if (!isArchivedPaid) {
      if (hasAccontoUnpaid) {
        summary.acconti_da_incassare += 1;
        for (const a of [...acconti1, ...acconti2]) {
          if (a.pay_state !== 'pagata') summary.acconti_da_incassare_eur += a.amount;
        }
      }
      if (hasAccontoPaidOnly) summary.acconti_pagati_no_saldo += 1;
      for (const sDoc of saldi) {
        if (sDoc.pay_state !== 'pagata') summary.saldi_da_incassare_eur += sDoc.amount;
      }
    }

    summary.totale_analizzate += 1;
    summary.totale_fatturato_eur += rowFatturato;
    summary.totale_incassato_eur += rowIncassato;

    if (isEligible) {
      eligibleItems.push({
        commessa_key: commessaKey,
        quote_code: c.codice || '',
        cliente: c.cliente || c.titolo || '-',
        zona: c.sede || '',
        tipo_lavoro: tipoLavoro !== '-' ? tipoLavoro : 'diretta',
        saldo_code: paidSaldo.code || '',
        ftv_number: paidSaldo.doc_number || '',
        ftv_date: paidSaldo.doc_date || '',
        ftv_amount: paidSaldo.amount || 0,
        doc_status: paidSaldo.doc_status || 'PAID_STATUS',
        giobby_url: paidSaldo.giobby_url || ''
      });
    }

    rows.push({
      commessa_key: commessaKey,
      commessa: c.codice || c.id,
      cliente: c.cliente || c.titolo || '-',
      anno: year || '-',
      data_preventivo: c.data_creazione ? String(c.data_creazione).slice(0, 10) : '',
      tipo_lavoro: tipoLavoro,
      acconto_1: formatFtvSummaryList(acconti1),
      acconto_2: formatFtvSummaryList(acconti2),
      saldo: formatFtvSummaryList(saldi),
      acconti_1_items: acconti1,
      acconti_2_items: acconti2,
      saldo_items: saldi,
      altre_ftv_items: altreFtv,
      altre_ftv: altreFtv.length,
      totale_fatturato: round2(rowFatturato),
      totale_incassato: round2(rowIncassato),
      totale_da_incassare: rowDaIncassare,
      stato_chiusura: statoChiusura,
      eligible_for_storico: isEligible,
      saldo_code: paidSaldo?.code || saldi[0]?.code || '',
      ftv_number: paidSaldo?.doc_number || saldi[0]?.doc_number || '',
      ftv_date: paidSaldo?.doc_date || saldi[0]?.doc_date || '',
      ftv_amount: paidSaldo?.amount || saldi[0]?.amount || 0,
      doc_status: paidSaldo?.doc_status || saldi[0]?.doc_status || ''
    });
  }

  summary.totale_fatturato_eur = round2(summary.totale_fatturato_eur);
  summary.totale_incassato_eur = round2(summary.totale_incassato_eur);
  summary.acconti_da_incassare_eur = round2(summary.acconti_da_incassare_eur);
  summary.saldi_da_incassare_eur = round2(summary.saldi_da_incassare_eur);

  const orderRank = {
    SALDO_PAGATO: 1,
    FTV_DIRETTA_PAGATA: 1,
    SALDO_DA_INCASSARE: 2,
    SOLO_ACCONTO: 3,
    FTV_SENZA_CODICE: 4,
    NESSUNA_FTV: 5,
    GIA_IN_STORICO_AI: 6
  };
  rows.sort((a, b) => (orderRank[a.stato_chiusura] || 99) - (orderRank[b.stato_chiusura] || 99));

  return {
    ok: true,
    summary,
    eligible_count: eligibleItems.length,
    eligible_items: eligibleItems,
    rows
  };
}
