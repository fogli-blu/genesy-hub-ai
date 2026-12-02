import { loadCruscottoStore, searchGiobbyDocsLocal } from './connectors/cruscotto.js';
import { isCommessaVisibleToUser } from './auth.js';
import { getStoricoAiKeys, isInStoricoAi } from './storico-ai.js';

function daysBetween(dateStrA, dateStrB) {
  const a = new Date(dateStrA);
  const b = new Date(dateStrB);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return 0;
  return Math.floor((b.getTime() - a.getTime()) / (24 * 60 * 60 * 1000));
}

export function getCruscottoOperativo({ q = '', section = 'all', limit = 250 } = {}, user = {}, config = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const query = String(q || '').toLowerCase().trim();
  const terms = query ? query.split(/\s+/).filter(Boolean) : [];
  const storicoKeys = getStoricoAiKeys(config);

  const store = loadCruscottoStore(config) || {};
  const commesse = (store.commesse || [])
    .filter(c => isCommessaVisibleToUser(c, user))
    .filter(c => !isInStoricoAi(storicoKeys, c.quote_code, c.id))
    .filter(c => String(c.operational_status || 'active').toLowerCase() !== 'archived');

  const allOfDocs = (store.giobbyDocs || []).filter(d => String(d.doc_type || '').toUpperCase() === 'OF');

  const daOrdinare = [];
  const inRitardoMat = [];
  const lavorazioniPending = [];
  const commesseOp = [];

  for (const c of commesse) {
    const mats = Array.isArray(c.materials) ? c.materials : [];
    const works = Array.isArray(c.workings) ? c.workings : [];

    let cDaOrd = 0;
    let cRit = 0;
    let cAttesa = 0;
    let cPronti = 0;

    for (const m of mats) {
      if (m.is_excluded) continue;
      const st = String(m.receipt_status || '').toLowerCase();
      if (st === 'pronto' || st === 'in_stock') cPronti += 1;
      if (st === 'in_attesa') cAttesa += 1;

      if (st === 'da_ordinare' || st === 'da_verificare') {
        cDaOrd += 1;
        daOrdinare.push({
          commessa: c.quote_code || c.id,
          cliente: c.client_name || '-',
          agente: c.agent_name || '-',
          deadline: c.deadline_date || '',
          codice: m.item_code || '-',
          descrizione: m.description || '-',
          qty: Number(m.qty_oc) || 0,
          um: m.uom || '',
          fornitore: m.supplier_name || '-',
          stato: st
        });
      }
      if (st === 'in_ritardo') {
        cRit += 1;
        inRitardoMat.push({
          commessa: c.quote_code || c.id,
          cliente: c.client_name || '-',
          agente: c.agent_name || '-',
          deadline: c.deadline_date || '',
          codice: m.item_code || '-',
          descrizione: m.description || '-',
          qty: Number(m.qty_of || m.qty_oc) || 0,
          um: m.uom || '',
          fornitore: m.supplier_name || '-',
          linked_of_id: m.linked_of_id || ''
        });
      }
    }

    let cWorkPending = 0;
    for (const w of works) {
      const wst = String(w.status || 'pending').toLowerCase();
      if (wst !== 'done' && wst !== 'completed' && wst !== 'not_required') {
        cWorkPending += 1;
        lavorazioniPending.push({
          commessa: c.quote_code || c.id,
          cliente: c.client_name || '-',
          agente: c.agent_name || '-',
          deadline: c.deadline_date || '',
          lavorazione: w.code || w.name || '-',
          obbligatoria: Boolean(w.is_required),
          stato: wst
        });
      }
    }

    commesseOp.push({
      commessa: c.quote_code || c.id,
      cliente: c.client_name || '-',
      agente: c.agent_name || '-',
      citta: c.city || '',
      deadline: c.deadline_date || '',
      stato_op: c.operational_status || 'active',
      da_ordinare: cDaOrd,
      in_ritardo: cRit,
      in_attesa: cAttesa,
      pronti: cPronti,
      lavorazioni_pending: cWorkPending
    });
  }

  // OF in ritardo o in attesa consegna
  const ofRitardo = [];
  for (const d of allOfDocs) {
    const st = String(d.doc_status || '').toUpperCase();
    if (st === 'CLOSED_STATUS' || st === 'EVADED_STATUS' || d.evasion_confirmed || d.actual_receipt_date) continue;
    const exp = String(d.expected_date || '').slice(0, 10);
    if (!exp) continue;
    const delayDays = daysBetween(exp, today);
    if (delayDays > 0 || delayDays >= -7) {
      ofRitardo.push({
        doc_number: d.doc_number || '-',
        doc_date: d.doc_date || '',
        expected_date: exp,
        delay_days: delayDays,
        fornitore: d.contact_name || '-',
        riferimento: d.reference || '-',
        importo: Number(d.total_amount) || 0,
        stato: delayDays > 0 ? 'IN RITARDO' : 'IN ARRIVO',
        giobby_url: d.giobby_url || ''
      });
    }
  }
  ofRitardo.sort((a, b) => b.delay_days - a.delay_days);

  const filterList = (arr) => {
    const out = terms.length === 0
      ? arr
      : arr.filter(row => {
          const hay = JSON.stringify(row).toLowerCase();
          return terms.every(t => hay.includes(t));
        });
    return out.slice(0, limit);
  };

  return {
    ok: true,
    today,
    summary: {
      da_ordinare: daOrdinare.length,
      materiali_ritardo: inRitardoMat.length,
      of_ritardo: ofRitardo.filter(x => x.delay_days > 0).length,
      of_in_arrivo: ofRitardo.filter(x => x.delay_days <= 0).length,
      lavorazioni_pending: lavorazioniPending.length,
      commesse_operative: commesseOp.length
    },
    da_ordinare: filterList(daOrdinare),
    materiali_ritardo: filterList(inRitardoMat),
    of_ritardo: filterList(ofRitardo),
    lavorazioni_pending: filterList(lavorazioniPending),
    commesse_operative: filterList(commesseOp)
  };
}
