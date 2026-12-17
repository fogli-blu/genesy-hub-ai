import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './env.js';
import {
  searchCommesse,
  getCommessaDetail,
  searchGiobbyDocsLocal
} from './connectors/cruscotto.js';
import { searchCantieri } from './connectors/cantieri.js';
import { querySchedaPreventiviSupabase } from './connectors/drive-apps.js';
import { getCalendarioPose, computeMarginalitaAndCashflowAsync } from './genesy-hub-engine.js';
import { readPillarStore } from './genesy-hub-store.js';
import { buildGiobbyDocUrl, fetchGiobbyDocDetail } from './connectors/giobby-live.js';
import { readJsonCached } from './safe-json.js';
import { norm } from './utils.js';
import { fetchGenesyPagamentiMap, parsePagamentiToInvoiceCount, classifyFtvPaid } from './gestione-commesse.js';
import { matchGiobbyDocToDrive, findDriveClientFilesForClient } from './drive-matcher.js';

function loadFtaRefsList() {
  const refsPath = path.join(APP_ROOT, 'data', 'giobby_fta_refs_cache.json');
  if (!fs.existsSync(refsPath)) return [];
  try {
    return Object.values(readJsonCached(refsPath) || {}).filter(Boolean);
  } catch {
    return [];
  }
}

function findFtaDocsFromCache({ commessaCode = '', clientTokens = [], emNumbers = [], ofNumbers = [] } = {}) {
  const list = loadFtaRefsList();
  if (!list.length) return [];
  const codeLow = norm(commessaCode);
  const emLow = emNumbers.map(x => norm(x)).filter(x => x.length >= 3);
  const ofLow = ofNumbers.map(x => norm(x)).filter(x => x.length >= 2);
  const out = [];

  for (const det of list) {
    const rowText = [
      det.rowText || '',
      ...(det.rowDetails || []).map(r => `${r.d || r.description || ''} ${r.rif || ''}`)
    ].join(' ').toLowerCase();
    const hay = `${det.reference || ''} ${det.note || det.notes || ''} ${rowText}`.toLowerCase();
    let matched = false;
    if (codeLow.length >= 3 && hay.includes(codeLow)) matched = true;
    else if (emLow.some(n => hay.includes(n))) matched = true;
    else if (ofLow.some(n => new RegExp(`(?:of|oda|ordine)[^0-9]{0,6}${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[^0-9]|$)`, 'i').test(hay))) matched = true;
    else if (clientTokens.length >= 2 && clientTokens.every(t => hay.includes(t))) matched = true;

    if (!matched) continue;
    out.push({
      doc_type: 'FTA',
      giobby_id: det.id,
      id: det.id,
      doc_number: det.docNumber || det.id,
      doc_date: String(det.docDate || '').slice(0, 10),
      fornitore: det.supplier || '',
      contact_name: det.supplier || '',
      reference: det.reference || '',
      note: det.note || det.notes || '',
      row_text: rowText,
      total_amount: Number(det.total || 0),
      id_document_type: det.idDocumentType || null
    });
  }
  return out;
}

const NON_POSATORE_SUPPLIER_RX = /spada|gardini|italwood|cora|bartoletti|berti|bauwerk|boen|kahrs|garbelotto|listone|giordano|woodco|stauf|chimiver|mapei|tover|vermeister|bona|sika|mida|sangiorgi|bandini|trasport|corrier|brt|bartolini|gls|dhl|sda|fedex|spedizion|assicuraz|banca|eni\b|enel\b|telepass/i;
const POSA_FTA_KW_RX = /\b(posa|posator[ei]?|lamatura|levigatura|verniciatura|lavorazion[ei]|manodopera|montaggio|ripristino|posato)\b/i;

function isPosatoreFtaDoc(f, knownPosatori = []) {
  if (!f) return false;
  const supplier = String(f.fornitore || f.supplier_name || f.companyName || f.contact_name || '').trim();
  const supLow = norm(supplier);
  if (!supLow || NON_POSATORE_SUPPLIER_RX.test(supLow)) return false;

  if (knownPosatori.some(p => {
    const pLow = norm(p);
    return pLow.length >= 3 && (supLow.includes(pLow) || pLow.includes(supLow));
  })) {
    return true;
  }

  const rowTxt = String(f.row_text || (Array.isArray(f.rows) ? f.rows.map(r => r.description || r.d || '').join(' ') : '') || '');
  const fullTxt = `${f.reference || ''} ${f.note || ''} ${rowTxt}`;
  return POSA_FTA_KW_RX.test(fullTxt);
}

function formatDocLabel(d) {
  const dt = String(d.doc_type || '').toUpperCase().trim();
  const head = `${d.doc_type || ''} ${d.doc_number || ''}`.trim();
  const ref = String(d.reference || d.riferimento || '').trim();
  const isSupplierDoc = ['OF', 'EM', 'FTA'].includes(dt);
  const fornitore = String(
    d.fornitore ||
    d.supplier_name ||
    d.companyName ||
    (isSupplierDoc ? (d.contact_name || d.counterparty_name || '') : '')
  ).trim();
  const cliente = String(d.cliente || d.counterparty_name || (!isSupplierDoc ? (d.contact_name || '') : '')).trim();
  const parts = [];
  if (fornitore && !ref.toLowerCase().includes(fornitore.toLowerCase())) {
    parts.push(fornitore);
  }
  if (ref) {
    parts.push(ref);
  } else if (!fornitore && cliente) {
    parts.push(cliente);
  }
  return parts.length > 0 ? `${head} · ${parts.join(' · ')}` : head;
}

function resolveGiobbyUrl(d) {
  if (!d) return '';
  if (d.giobby_url) return d.giobby_url;
  const rawId = d.giobby_id || d.doc_id || d.id || '';
  return buildGiobbyDocUrl(d.doc_type, rawId, d.id_document_type || d.idDocumentType || null);
}

function mapGiobbyStageItem(d, statusField = 'status', { includePreview = false, driveMatchCtx = null } = {}) {
  const item = {
    label: formatDocLabel(d),
    date: d.doc_date || '',
    amount: Number(d.total_amount || 0),
    status: (statusField === 'pay_state' ? (d.pay_state || d.status) : d.status) || '',
    giobby_url: resolveGiobbyUrl(d)
  };
  if (driveMatchCtx) {
    const matched = matchGiobbyDocToDrive(d, driveMatchCtx);
    if (matched) item.drive_file = { year: matched.year, folder: matched.folder, name: matched.name };
  }
  if (includePreview) {
    const rawRows = Array.isArray(d.rows) ? d.rows : [];
    item.doc_type = String(d.doc_type || '').toUpperCase();
    item.preview = {
      doc_type: item.doc_type,
      doc_number: d.doc_number || '',
      doc_date: d.doc_date || '',
      cliente: d.cliente || d.counterparty_name || '',
      reference: d.reference || d.riferimento || '',
      status: item.status,
      total_amount: item.amount,
      total_rows: rawRows.length,
      total_net: d.total_net ?? null,
      rows: rawRows.slice(0, 50).map(r => {
        const qty = r.qty ?? r.quantity ?? '';
        const price = Number(r.price ?? r.unitPrice ?? r.netPrice ?? 0);
        const tot = Number(r.total_amount || r.total || (Number(qty) > 0 && price > 0 ? Number(qty) * price : 0));
        return {
          code: r.item_code || r.code || '',
          desc: r.description || r.descrizione || '',
          qty,
          um: r.um || r.uom || r.unit || '',
          price,
          total: tot
        };
      })
    };
  }
  return item;
}

export async function getCicloCommessa({ query = '' } = {}, user = {}, config = {}) {
  const rawQ = String(query || '').trim();
  const formattedMatch = rawQ.match(/^([A-Za-z0-9_-]{3,16})\s+[-·—]\s+.+$/);
  const q = formattedMatch ? formattedMatch[1].trim() : rawQ;
  if (!q) {
    // Ritorna la lista delle ultime commesse con riepilogo sintetico per selezione rapida
    const marg = await computeMarginalitaAndCashflowAsync({ limit: 30 }, user, config);
    return {
      ok: true,
      mode: 'list',
      suggestions: (marg.cantieri || []).map(c => ({
        code: c.codice || c.id,
        cliente: c.cliente,
        stato: c.stato_sal || '',
        totale_vendita: Number(c.ricavo_previsto) || 0,
        fatturato_ftv: Number(c.fatturato_ftv) || 0,
        margine_eur: Number(c.margine_euro) || 0
      }))
    };
  }

  const commRes = searchCommesse({ query: q, limit: 10, includeStoricoAi: true }, user, config);
  const commesse = commRes.commesse || [];
  const primaryCommessa = commesse[0] || null;
  const detail = primaryCommessa
    ? getCommessaDetail(primaryCommessa.code || primaryCommessa.id, user, config)
    : null;

  const searchTarget = primaryCommessa?.cliente || q;
  const clientTokens = norm(searchTarget).split(/\s+/).filter(t => t.length >= 3);

  const [quotesRaw, cantRes, margRes, poseRes] = await Promise.all([
    querySchedaPreventiviSupabase(searchTarget, user).catch(() => []),
    Promise.resolve(searchCantieri({ query: searchTarget, limit: 8 }, user, config)),
    computeMarginalitaAndCashflowAsync({ query: primaryCommessa?.quote_code || primaryCommessa?.code || searchTarget, limit: 10, includeStoricoAi: true, includeDetailDocs: true }, user, config),
    Promise.resolve(getCalendarioPose({ query: searchTarget, limit: 20 }, user, config))
  ]);

  const quotes = Array.isArray(quotesRaw) ? quotesRaw : [];
  const cantieri = cantRes.cantieri || [];
  const margItem = (margRes.cantieri || [])[0] || null;
  const pose = poseRes.pose || [];

  // Rapportini locali / Supabase
  const store = readPillarStore(config);
  const rapportini = (store.rapportini || []).filter(r => {
    const hay = norm(`${r.cantiere} ${r.cliente} ${r.commessa} ${r.note}`);
    return clientTokens.length > 0 && clientTokens.every(t => hay.includes(t));
  });

  // Documenti Giobby collegati alla commessa o cliente (unisci sempre detail + margItem + ricerca locale per evitare card vuote)
  const localSearchDocs = searchGiobbyDocsLocal({ query: primaryCommessa?.quote_code || primaryCommessa?.code || searchTarget, limit: 40 }, user, config).documents || [];
  const clientSearchDocs = primaryCommessa?.client_name
    ? (searchGiobbyDocsLocal({ query: primaryCommessa.client_name, limit: 40 }, user, config).documents || [])
    : [];
  const margFtvDocs = Array.isArray(margItem?.dettagli?.ftv_docs)
    ? margItem.dettagli.ftv_docs
    : (Array.isArray(margItem?.ftv_docs) ? margItem.ftv_docs : []);
  const giobbyByKey = new Map();
  for (const d of [...(detail?.giobby_docs || []), ...margFtvDocs, ...localSearchDocs, ...clientSearchDocs]) {
    if (!d) continue;
    const dt = String(d.doc_type || '').toUpperCase();
    const k = `${dt}:${d.giobby_id || d.doc_number || d.id || Math.random()}`;
    if (!giobbyByKey.has(k)) giobbyByKey.set(k, d);
  }
  const giobbyDocsRaw = Array.from(giobbyByKey.values());

  const ocDocsRaw = giobbyDocsRaw.filter(d => String(d.doc_type || '').toUpperCase() === 'OC');
  const ocDocs = await Promise.all(
    ocDocsRaw.slice(0, 4).map(async (d) => {
      const hasRows = Array.isArray(d.rows) && d.rows.length > 0;
      const hasTotal = Number(d.total_amount || 0) > 0;
      if (hasRows && hasTotal) return d;
      const gid = d.giobby_id || d.doc_id || d.id;
      if (!gid) return d;
      const liveDet = await fetchGiobbyDocDetail('OC', gid, d.sede || 'romagna', config).catch(() => null);
      if (!liveDet) return d;
      return {
        ...d,
        total_amount: Number(d.total_amount || 0) > 0 ? d.total_amount : (liveDet.total || 0),
        total_net: liveDet.total_net ?? d.total_net ?? null,
        rows: hasRows ? d.rows : (liveDet.rows || [])
      };
    })
  );
  const ordiniDocs = giobbyDocsRaw.filter(d => ['OF', 'EM'].includes(String(d.doc_type || '').toUpperCase()));
  const emNums = ordiniDocs.filter(d => String(d.doc_type).toUpperCase() === 'EM').map(d => d.doc_number).filter(Boolean);
  const ofNums = ordiniDocs.filter(d => String(d.doc_type).toUpperCase() === 'OF').map(d => d.doc_number).filter(Boolean);
  const ftaFromRaw = giobbyDocsRaw.filter(d => String(d.doc_type || '').toUpperCase() === 'FTA');
  const ftaFromCache = findFtaDocsFromCache({
    commessaCode: primaryCommessa?.quote_code || primaryCommessa?.code || q || '',
    clientTokens,
    emNumbers: emNums,
    ofNumbers: ofNums
  });
  const ftaByNum = new Map();
  for (const f of [...ftaFromRaw, ...ftaFromCache]) {
    const fk = `${f.giobby_id || f.doc_number || ''}`;
    if (fk && !ftaByNum.has(fk)) ftaByNum.set(fk, f);
  }
  const ftaDocs = Array.from(ftaByNum.values());
  const knownPosatori = [
    ...(Array.isArray(poseRes?.posatori) ? poseRes.posatori : []),
    ...cantieri.map(c => c.posatore || c.posatore_assegnato).filter(Boolean),
    ...pose.map(p => p.posatore).filter(Boolean),
    ...rapportini.map(r => r.posatore).filter(Boolean)
  ];
  const posatoriFtaDocs = ftaDocs.filter(f => isPosatoreFtaDoc(f, knownPosatori));
  const ddtDocs = giobbyDocsRaw.filter(d => String(d.doc_type || '').toUpperCase() === 'DDT');
  const ftvDocs = giobbyDocsRaw
    .filter(d => String(d.doc_type || '').toUpperCase() === 'FTV')
    .sort((a, b) => String(a.doc_date || '').localeCompare(String(b.doc_date || '')));

  // Condizioni di pagamento da Genesy per elencare tutte le fatture attese (pagate / da pagare / da emettere)
  const sedeKey = String(primaryCommessa?.sede_code || '').toLowerCase() === 'bologna' ? 'bologna' : 'romagna';
  const pagMap = await fetchGenesyPagamentiMap(sedeKey, config).catch(() => new Map());
  const codeNorm = String(primaryCommessa?.quote_code || primaryCommessa?.code || q || '').toUpperCase().trim();
  const rawPagamenti =
    pagMap.get(String(primaryCommessa?.genesy_quote_id || '')) ||
    pagMap.get(codeNorm) ||
    primaryCommessa?.genesy_pagamenti ||
    '';
  const parsedPag = parsePagamentiToInvoiceCount(rawPagamenti);
  const expectedCount = Number(parsedPag.count || 0);
  const totalFtvSlots = Math.max(expectedCount, ftvDocs.length);
  const driveMatchCtx = {
    commessaCode: primaryCommessa?.quote_code || primaryCommessa?.code || q || '',
    clientName: primaryCommessa?.client_name || primaryCommessa?.cliente || margItem?.cliente || searchTarget || ''
  };
  const allDriveClientFiles = findDriveClientFilesForClient(driveMatchCtx.clientName);
  const contractDriveFiles = allDriveClientFiles.filter(f =>
    /contratt|conferm.*ordin|modul.*firmat|accettazion/i.test(f.name)
  );
  const matchedFtvNames = new Set(
    ftvDocs.map(d => matchGiobbyDocToDrive(d, driveMatchCtx)?.name).filter(Boolean)
  );
  const matchedFtaNames = new Set(
    ftaDocs.map(d => matchGiobbyDocToDrive(d, driveMatchCtx)?.name).filter(Boolean)
  );
  const contractNameSet = new Set(contractDriveFiles.map(f => f.name));
  const driveExtraFtaFiles = allDriveClientFiles.filter(f => {
    if (matchedFtvNames.has(f.name) || matchedFtaNames.has(f.name) || contractNameSet.has(f.name)) return false;
    return /^(?:it|de|at|es|fr|nl|be)\d{7,}/i.test(f.name) || /\b(?:fta|fatt\.?\s*acq|fattura\s*fornitore)\b/i.test(f.name);
  });
  const ftvTrancheItems = [];
  for (let i = 0; i < totalFtvSlots; i++) {
    const doc = ftvDocs[i] || null;
    const trancheLabel = parsedPag.tranches[i] || (i < expectedCount ? `Rata ${i + 1}/${expectedCount}` : 'Fattura aggiuntiva');
    if (doc) {
      const paid = classifyFtvPaid(doc);
      const matched = matchGiobbyDocToDrive(doc, driveMatchCtx);
      ftvTrancheItems.push({
        label: `${trancheLabel} → ${formatDocLabel(doc)}`,
        date: doc.doc_date || '',
        amount: Number(doc.total_amount || 0),
        status: paid ? '✅ Pagata' : '⏳ Da pagare',
        giobby_url: resolveGiobbyUrl(doc),
        ...(matched ? { drive_file: { year: matched.year, folder: matched.folder, name: matched.name } } : {})
      });
    } else {
      ftvTrancheItems.push({
        label: `${trancheLabel}`,
        date: '',
        amount: 0,
        status: '📝 Da emettere',
        giobby_url: ''
      });
    }
  }
  const ftvEmesseCount = ftvDocs.length;
  const ftvPagateCount = ftvDocs.filter(d => classifyFtvPaid(d)).length;
  const ftvDaPagareCount = Math.max(0, ftvEmesseCount - ftvPagateCount);
  const ftvDaEmettereCount = Math.max(0, expectedCount - ftvEmesseCount);

  const sf = primaryCommessa?.stato_fatturazione || margItem?.stato_fatturazione || {};
  const fatturato = Number(margItem?.fatturato_ftv || sf.totale_fatturato || 0);
  const incassato = Number(sf.totale_incassato || 0);
  const daIncassare = Math.max(0, fatturato - incassato);

  const stages = [
    {
      step: 1,
      key: 'commessa',
      title: 'Commessa & Ordine Cliente',
      source: 'Genesy / Nuovo Cruscotto + Giobby OC',
      status: (primaryCommessa || ocDocs.length > 0) ? 'ok' : 'empty',
      summary: primaryCommessa
        ? `${primaryCommessa.quote_code || primaryCommessa.code || primaryCommessa.id} · ${primaryCommessa.operational_status || primaryCommessa.stato || 'In corso'}${ocDocs.length > 0 ? ` · ${ocDocs.length} OC` : ''}`
        : (ocDocs.length > 0 ? `${ocDocs.length} Ordine Cliente Giobby` : 'Commessa non trovata in Cruscotto'),
      items: [
        ...commesse.slice(0, 4).map(c => ({
          label: `${c.quote_code || c.code || c.id} · ${c.client_name || c.cliente || '-'}`,
          date: c.quote_date || c.data_ordine || c.created_at || '',
          amount: Number(c.totale_vendita || c.importo || 0),
          status: c.operational_status || c.stato || ''
        })),
        ...ocDocs.slice(0, 4).map(d => mapGiobbyStageItem(d, 'status', { includePreview: true, driveMatchCtx })),
        ...contractDriveFiles.slice(0, 4).map(f => ({
          label: `📝 Contratto / Conferma (Drive): ${f.name}`,
          date: f.year,
          amount: 0,
          status: 'Drive',
          giobby_url: '',
          drive_file: { year: f.year, folder: f.folder, name: f.name }
        }))
      ]
    },
    {
      step: 2,
      key: 'ordini_materiali',
      title: 'Ordini, Acquisti & Materiali',
      source: 'Giobby OF / EM / FTA + Drive',
      status: (ordiniDocs.length > 0 || ftaDocs.length > 0 || driveExtraFtaFiles.length > 0) ? 'ok' : 'warn',
      summary: (ordiniDocs.length > 0 || ftaDocs.length > 0 || driveExtraFtaFiles.length > 0)
        ? `${ordiniDocs.length + ftaDocs.length + driveExtraFtaFiles.length} documenti (${ordiniDocs.filter(d => d.doc_type === 'OF').length} OF, ${ordiniDocs.filter(d => d.doc_type === 'EM').length} EM, ${ftaDocs.length + driveExtraFtaFiles.length} FTA)`
        : 'Nessun ordine fornitore / fattura acquisto / entrata merce associato',
      items: [
        ...ordiniDocs.slice(0, 8).map(d => mapGiobbyStageItem(d, 'status', { driveMatchCtx })),
        ...ftaDocs.slice(0, 6).map(d => mapGiobbyStageItem(d, 'pay_state', { driveMatchCtx })),
        ...driveExtraFtaFiles.slice(0, 4).map(f => ({
          label: `🧾 Fattura Acquisto SDI (Drive): ${f.name}`,
          date: f.year,
          amount: 0,
          status: 'Drive',
          giobby_url: '',
          drive_file: { year: f.year, folder: f.folder, name: f.name }
        }))
      ]
    },
    {
      step: 3,
      key: 'cantiere_posa',
      title: 'Cantiere & Posa',
      source: 'Gestione Cantieri + Rapportini + FTA Posatori',
      status: (cantieri.length > 0 || pose.length > 0 || rapportini.length > 0 || posatoriFtaDocs.length > 0) ? 'ok' : 'warn',
      summary: `${cantieri.length} cantieri · ${pose.length} pose programmate · ${rapportini.length} rapportini${posatoriFtaDocs.length > 0 ? ` · ${posatoriFtaDocs.length} fatture posa` : ''}`,
      items: [
        ...cantieri.slice(0, 4).map(c => ({
          label: `🏗️ ${c.nome || c.cliente || c.indirizzo || 'Cantiere'}`,
          date: c.data_inizio || '',
          amount: 0,
          status: c.stato || ''
        })),
        ...pose.slice(0, 4).map(p => ({
          label: `📅 ${p.posatore || 'Posatore'} · ${p.cantiere || ''}`,
          date: p.data_posa || '',
          amount: 0,
          status: p.stato || ''
        })),
        ...rapportini.slice(0, 4).map(r => ({
          label: `🛠️ ${r.posatore || 'Squadra'} · ${r.mq || 0} mq`,
          date: r.data || '',
          amount: Number(r.costo_totale || 0),
          status: 'Rapportino'
        })),
        ...posatoriFtaDocs.slice(0, 6).map(d => mapGiobbyStageItem(d, 'pay_state', { driveMatchCtx }))
      ]
    },
    {
      step: 4,
      key: 'ddt',
      title: 'DDT Uscita',
      source: 'Giobby DDT',
      status: ddtDocs.length > 0 ? 'ok' : 'empty',
      summary: ddtDocs.length > 0
        ? `${ddtDocs.length} DDT emess${ddtDocs.length === 1 ? 'o' : 'i'}`
        : 'Nessun DDT di uscita emesso',
      items: ddtDocs.slice(0, 8).map(d => mapGiobbyStageItem(d, 'status', { driveMatchCtx }))
    },
    {
      step: 5,
      key: 'fatturazione',
      title: 'Fatturazione (FTV)',
      source: 'Giobby FTV + Condizioni Genesy',
      status: totalFtvSlots > 0 && ftvDaEmettereCount === 0 && ftvDaPagareCount === 0 && ftvEmesseCount > 0
        ? 'ok'
        : (ftvEmesseCount > 0 || ftvDaEmettereCount > 0 ? 'warn' : 'empty'),
      summary: totalFtvSlots > 0
        ? `${ftvEmesseCount}/${totalFtvSlots} emesse (${ftvPagateCount} pagate · ${ftvDaPagareCount} da pagare · ${ftvDaEmettereCount} da emettere)`
        : 'Nessuna fattura FTV emessa',
      items: ftvTrancheItems
    },
    {
      step: 6,
      key: 'pagamenti',
      title: 'Pagamenti & Marginalità',
      source: 'Giobby Pagamenti + Cruscotto',
      status: fatturato > 0 && daIncassare <= 0.01 ? 'ok' : (fatturato > 0 ? 'warn' : 'empty'),
      summary: fatturato > 0
        ? `Incassato ${incassato.toFixed(0)} € su ${fatturato.toFixed(0)} €`
        : 'In attesa di fatturazione',
      items: [
        { label: 'Fatturato FTV', date: '', amount: fatturato, status: '' },
        { label: 'Incassato', date: '', amount: incassato, status: daIncassare <= 0.01 && fatturato > 0 ? 'Saldato' : '' },
        { label: 'Da incassare', date: '', amount: daIncassare, status: daIncassare > 0 ? 'Aperto' : '' },
        ...(margItem ? [{ label: `Margine (${margItem.margine_pct || 0}%)`, date: '', amount: Number(margItem.margine_euro || 0), status: '' }] : [])
      ]
    }
  ];

  return {
    ok: true,
    mode: 'detail',
    query: q,
    header: {
      commessa: primaryCommessa?.quote_code || primaryCommessa?.code || primaryCommessa?.id || margItem?.codice || '-',
      cliente: primaryCommessa?.client_name || primaryCommessa?.cliente || margItem?.cliente || quotes[0]?.client_name || cantieri[0]?.cliente || q,
      agente: primaryCommessa?.agent_name || primaryCommessa?.agente || margItem?.agente || quotes[0]?.agent_name || '-',
      stato: primaryCommessa?.operational_status || primaryCommessa?.stato || margItem?.stato_sal || cantieri[0]?.stato || '-',
      totale_vendita: Number(margItem?.ricavo_previsto || primaryCommessa?.totale_vendita || quotes[0]?.total || 0),
      fatturato_ftv: fatturato,
      incassato,
      da_incassare: daIncassare,
      margine_eur: Number(margItem?.margine_euro || 0),
      margine_pct: Number(margItem?.margine_pct || 0)
    },
    stages
  };
}
