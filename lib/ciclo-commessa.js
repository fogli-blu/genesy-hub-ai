import {
  searchCommesse,
  getCommessaDetail,
  searchGiobbyDocsLocal
} from './connectors/cruscotto.js';
import { searchCantieri } from './connectors/cantieri.js';
import { querySchedaPreventiviSupabase } from './connectors/drive-apps.js';
import { getCalendarioPose, computeMarginalitaAndCashflow } from './genesy-hub-engine.js';
import { readPillarStore } from './genesy-hub-store.js';

function norm(s) {
  return String(s || '').toLowerCase().trim();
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

  const commRes = searchCommesse({ query: q, limit: 10 }, user, config);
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
    Promise.resolve(computeMarginalitaAndCashflow({ query: primaryCommessa?.code || searchTarget, limit: 10, includeStoricoAi: true }, user, config)),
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

  // Documenti Giobby collegati alla commessa o cliente
  const giobbyDocsRaw = detail?.giobby_docs?.length
    ? detail.giobby_docs
    : (searchGiobbyDocsLocal({ query: primaryCommessa?.code || searchTarget, limit: 40 }, user, config).documents || []);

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
      key: 'preventivo',
      title: 'Preventivo',
      source: 'Scheda di cantiere',
      status: quotes.length > 0 ? 'ok' : 'empty',
      summary: quotes.length > 0
        ? `${quotes.length} preventiv${quotes.length === 1 ? 'o' : 'i'} (${quotes[0].status || 'attivo'})`
        : 'Nessun preventivo trovato in Scheda di cantiere',
      items: quotes.slice(0, 6).map(qt => ({
        label: `${qt.quote_number || qt.code || 'Prev.'} · ${qt.client_name || ''}`,
        date: qt.date || '',
        amount: Number(qt.total) || 0,
        status: qt.status || ''
      }))
    },
    {
      step: 2,
      key: 'commessa',
      title: 'Commessa & Ordine Cliente',
      source: 'Genesy / Nuovo Cruscotto',
      status: primaryCommessa ? 'ok' : 'empty',
      summary: primaryCommessa
        ? `${primaryCommessa.code || primaryCommessa.id} · ${primaryCommessa.stato || 'In corso'}`
        : 'Commessa non trovata in Cruscotto',
      items: commesse.slice(0, 4).map(c => ({
        label: `${c.code || c.id} · ${c.cliente}`,
        date: c.data_ordine || c.created_at || '',
        amount: Number(c.totale_vendita || c.importo || 0),
        status: c.stato || ''
      }))
    },
    {
      step: 3,
      key: 'ordini_materiali',
      title: 'Ordini & Materiali',
      source: 'Giobby OC / OF / EM',
      status: ordiniDocs.length > 0 ? 'ok' : 'warn',
      summary: ordiniDocs.length > 0
        ? `${ordiniDocs.length} documenti (${ordiniDocs.filter(d => d.doc_type === 'OF').length} OF, ${ordiniDocs.filter(d => d.doc_type === 'EM').length} EM)`
        : 'Nessun ordine fornitore / entrata merce associato',
      items: ordiniDocs.slice(0, 8).map(d => ({
        label: `${d.doc_type} ${d.doc_number || ''} · ${d.fornitore || d.cliente || ''}`,
        date: d.doc_date || '',
        amount: Number(d.total_amount || 0),
        status: d.status || ''
      }))
    },
    {
      step: 4,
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
      step: 5,
      key: 'ddt_fatture',
      title: 'DDT & Fatturazione',
      source: 'Giobby DDT / FTV',
      status: ftvDocs.length > 0 ? 'ok' : (ddtDocs.length > 0 ? 'warn' : 'empty'),
      summary: `${ddtDocs.length} DDT · ${ftvDocs.length} Fatture FTV`,
      items: [...ftvDocs, ...ddtDocs].slice(0, 8).map(d => ({
        label: `${d.doc_type} ${d.doc_number || ''} · ${d.cliente || ''}`,
        date: d.doc_date || '',
        amount: Number(d.total_amount || 0),
        status: d.pay_state || d.status || ''
      }))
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
      commessa: primaryCommessa?.code || primaryCommessa?.id || margItem?.codice || '-',
      cliente: primaryCommessa?.cliente || margItem?.cliente || quotes[0]?.client_name || cantieri[0]?.cliente || q,
      agente: primaryCommessa?.agente || margItem?.agente || quotes[0]?.agent_name || '-',
      stato: primaryCommessa?.stato || margItem?.stato_sal || cantieri[0]?.stato || '-',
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
