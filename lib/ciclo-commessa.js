import {
  searchCommesse,
  getCommessaDetail,
  searchGiobbyDocsLocal
} from './connectors/cruscotto.js';
import { searchCantieri } from './connectors/cantieri.js';
import { querySchedaPreventiviSupabase } from './connectors/drive-apps.js';
import { getCalendarioPose, computeMarginalitaAndCashflow } from './genesy-hub-engine.js';
import { readPillarStore } from './genesy-hub-store.js';
import { buildGiobbyDocUrl } from './connectors/giobby-live.js';

function norm(s) {
  return String(s || '').toLowerCase().trim();
}

function formatDocLabel(d) {
  const head = `${d.doc_type || ''} ${d.doc_number || ''}`.trim();
  const ref = String(d.reference || d.riferimento || '').trim();
  const fornitore = String(d.fornitore || '').trim();
  const cliente = String(d.cliente || d.counterparty_name || '').trim();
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

function mapGiobbyStageItem(d, statusField = 'status') {
  return {
    label: formatDocLabel(d),
    date: d.doc_date || '',
    amount: Number(d.total_amount || 0),
    status: (statusField === 'pay_state' ? (d.pay_state || d.status) : d.status) || '',
    giobby_url: resolveGiobbyUrl(d)
  };
}

export async function getCicloCommessa({ query = '' } = {}, user = {}, config = {}) {
  const q = String(query || '').trim();
  if (!q) {
    // Ritorna la lista delle ultime commesse con riepilogo sintetico per selezione rapida
    const marg = computeMarginalitaAndCashflow({ limit: 30 }, user, config);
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
    Promise.resolve(computeMarginalitaAndCashflow({ query: primaryCommessa?.quote_code || primaryCommessa?.code || searchTarget, limit: 10, includeStoricoAi: true, includeDetailDocs: true }, user, config)),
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

  const ordiniDocs = giobbyDocsRaw.filter(d => ['OC', 'OF', 'EM'].includes(String(d.doc_type || '').toUpperCase()));
  const ddtDocs = giobbyDocsRaw.filter(d => String(d.doc_type || '').toUpperCase() === 'DDT');
  const ftvDocs = giobbyDocsRaw.filter(d => String(d.doc_type || '').toUpperCase() === 'FTV');

  const sf = primaryCommessa?.stato_fatturazione || margItem?.stato_fatturazione || {};
  const fatturato = Number(margItem?.fatturato_ftv || sf.totale_fatturato || 0);
  const incassato = Number(sf.totale_incassato || 0);
  const daIncassare = Math.max(0, fatturato - incassato);

  const stages = [
    {
      step: 1,
      key: 'commessa',
      title: 'Commessa & Ordine Cliente',
      source: 'Genesy / Nuovo Cruscotto',
      status: primaryCommessa ? 'ok' : 'empty',
      summary: primaryCommessa
        ? `${primaryCommessa.quote_code || primaryCommessa.code || primaryCommessa.id} · ${primaryCommessa.operational_status || primaryCommessa.stato || 'In corso'}`
        : 'Commessa non trovata in Cruscotto',
      items: commesse.slice(0, 4).map(c => ({
        label: `${c.quote_code || c.code || c.id} · ${c.client_name || c.cliente || '-'}`,
        date: c.quote_date || c.data_ordine || c.created_at || '',
        amount: Number(c.totale_vendita || c.importo || 0),
        status: c.operational_status || c.stato || ''
      }))
    },
    {
      step: 2,
      key: 'ordini_materiali',
      title: 'Ordini & Materiali',
      source: 'Giobby OC / OF / EM',
      status: ordiniDocs.length > 0 ? 'ok' : 'warn',
      summary: ordiniDocs.length > 0
        ? `${ordiniDocs.length} documenti (${ordiniDocs.filter(d => d.doc_type === 'OF').length} OF, ${ordiniDocs.filter(d => d.doc_type === 'EM').length} EM)`
        : 'Nessun ordine fornitore / entrata merce associato',
      items: ordiniDocs.slice(0, 8).map(d => mapGiobbyStageItem(d))
    },
    {
      step: 3,
      key: 'cantiere_posa',
      title: 'Cantiere & Posa',
      source: 'Gestione Cantieri + Rapportini',
      status: (cantieri.length > 0 || pose.length > 0 || rapportini.length > 0) ? 'ok' : 'warn',
      summary: `${cantieri.length} cantieri · ${pose.length} pose programmate · ${rapportini.length} rapportini`,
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
        }))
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
      items: ddtDocs.slice(0, 8).map(d => mapGiobbyStageItem(d))
    },
    {
      step: 5,
      key: 'fatturazione',
      title: 'Fatturazione (FTV)',
      source: 'Giobby FTV',
      status: ftvDocs.length > 0 ? 'ok' : 'empty',
      summary: ftvDocs.length > 0
        ? `${ftvDocs.length} Fattur${ftvDocs.length === 1 ? 'a' : 'e'} FTV emess${ftvDocs.length === 1 ? 'a' : 'e'}`
        : 'Nessuna fattura FTV emessa',
      items: ftvDocs.slice(0, 8).map(d => mapGiobbyStageItem(d, 'pay_state'))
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
