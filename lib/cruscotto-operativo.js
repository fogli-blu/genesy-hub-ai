import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { APP_ROOT } from './env.js';
import { loadCruscottoStore, computeUnifiedCommessaLifecycle } from './connectors/cruscotto.js';
import { loadCantieriStore } from './connectors/cantieri.js';
import { buildGiobbyDocUrl } from './connectors/giobby-live.js';
import { isCommessaVisibleToUser } from './auth.js';
import { getStoricoAiKeys, isInStoricoAi, extractFtvBillingCodes, SALDO_CODES } from './storico-ai.js';
import { readPillarStore, writePillarStore } from './genesy-hub-store.js';
import { isPureServiceOrNoteLine } from './nc/giobby-sync.js';

function daysBetween(dateStrA, dateStrB) {
  const a = new Date(dateStrA);
  const b = new Date(dateStrB);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return null;
  return Math.floor((b.getTime() - a.getTime()) / (24 * 60 * 60 * 1000));
}

function normalizeKey(v) {
  return String(v || '').toLowerCase().trim();
}

function isOfClosedOrReceived(ofd) {
  if (!ofd) return false;
  const st = String(ofd.doc_status || '').toUpperCase().trim();
  return (
    st === 'GOOD_RECEIVED' ||
    st === 'CLOSED_STATUS' ||
    st === 'EVADED_STATUS' ||
    st === 'INVOICED' ||
    st === 'COMPLETED' ||
    Boolean(ofd.evasion_confirmed) ||
    Boolean(ofd.actual_receipt_date)
  );
}

function loadCantieriPoseMap(config = {}) {
  const byCode = new Map();
  const byClient = new Map();
  const data = loadCantieriStore(config);
  if (!data) return { byCode, byClient };

  const deletedIds = new Set((data.deleted_cantieri_ids || []).map(String));
  for (const c of (data.cantieri || [])) {
    if (!c || deletedIds.has(String(c.id))) continue;
    const dataPosa = String(
      c.data_posa_inizio ||
      c.data_posa_prevista ||
      c.posa_pianificata_calendario ||
      c.posa_calendario_date ||
      c.data_appuntamento ||
      ''
    ).slice(0, 10);
    const info = {
      cantiere_id: c.id,
      data_posa: dataPosa,
      posatore: c.posatore_assegnato || c.posatore || '',
      stato_sal: c.stato_sal || '',
      ddt_uscita: String(c.ddt_uscita || '').trim()
    };
    const qc = normalizeKey(c.quote_code);
    const cl = normalizeKey(c.cliente_nome || c.titolo);
    if (qc && (!byCode.has(qc) || dataPosa)) byCode.set(qc, info);
    if (cl && (!byClient.has(cl) || dataPosa)) byClient.set(cl, info);
  }
  return { byCode, byClient };
}

function isExternalWorking(codeOrName = '') {
  const s = String(codeOrName || '').toLowerCase();
  return /battiscopa|campion|color|toro|tori|fresat|intest|estern|vern|lacc/i.test(s);
}

function requiresSample(codeOrName = '') {
  return /campion|color/i.test(String(codeOrName || ''));
}

const RIPRISTINO_RX = /(?:ripristin|rilevigat|levigat|lamatur|carteggiat|riarrotat|restauro\s*parquet|trattamento\s*di\s*rigenerazion)/i;
const SUPPLY_DESC_RX = /(?:\bfornitura\b|\bparquet\b|\bbattiscopa\b|\bprimer\b|\bcolla\b|\badesiv|\bprofil[oi]\b|\btoro\b|\bscivolo\b|\bspc\b|\blaminat|\bprefinit|\bmassello\b|\bmaterassino\b|\bbarriera\s+vapore|\bzoccolino\b|\brealizzazione\s+lavoro\s+come\s+sopra)/i;
const CLIENT_SUPPLIED_RX = /fornit[oa]\s+da(?:l|\s+parte\s+del)?\s+committente|fornit[oa]\s+dal\s+cliente|esclus[oa]\s+fornitura/i;

function isRipristinoCommessa(c, mats = [], works = []) {
  const text = [
    c.quote_code,
    c.client_name,
    c.genesy_notes,
    c.operational_notes,
    c.queue_reason,
    ...mats.filter(m => !m.is_excluded).map(m => `${m.description || ''} ${m.item_code || ''}`),
    ...works.map(w => w.code || w.name || '')
  ].join(' ').toLowerCase();
  return RIPRISTINO_RX.test(text);
}

function hasMaterialSupplies(mats = [], ofList = [], emList = [], isRipristino = false) {
  if (ofList.length > 0 || emList.length > 0) return true;
  for (const m of mats) {
    if (m.is_excluded) continue;
    const st = String(m.receipt_status || '').toLowerCase();
    if (m.source_type === 'stock' || st === 'in_stock') return true;
    const code = String(m.item_code || '').trim();
    const desc = String(m.description || '').trim();
    const qty = m.qty_oc ?? m.qty_of ?? 1;
    if (isPureServiceOrNoteLine(desc, code, qty)) continue;
    if (CLIENT_SUPPLIED_RX.test(desc)) continue;
    const hasRealCode = Boolean(code && code !== '-' && !code.startsWith('00000000'));
    if (hasRealCode) return true;
    if (!isRipristino) return true;
    if (SUPPLY_DESC_RX.test(desc) && !RIPRISTINO_RX.test(desc)) return true;
  }
  return false;
}

export function getCruscottoOperativo({ q = '', section = 'regia_pose', year = '2026', limit = 250 } = {}, user = {}, config = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const query = String(q || '').toLowerCase().trim();
  const terms = query ? query.split(/\s+/).filter(Boolean) : [];
  const yearFilter = String(year ?? '2026').trim();
  const storicoKeys = getStoricoAiKeys(config, { scope: 'magazzino' });

  const store = loadCruscottoStore(config) || {};
  const pillar = readPillarStore(config);
  const regiaOverrides = pillar.regia_pose_overrides || {};
  const customLavorazioni = Array.isArray(pillar.regia_lavorazioni) ? pillar.regia_lavorazioni : [];
  const includedOtherYears = new Set((pillar.regia_included_commesse || []).map(x => normalizeKey(x)));
  const excludedOfs = new Set((pillar.regia_excluded_ofs || []).map(x => normalizeKey(x)));
  const { byCode: cantieriByCode, byClient: cantieriByClient } = loadCantieriPoseMap(config);

  // Comprende anche ordini chiusi/storico/archived, ma filtra per anno (default 2026) + eventuali aggiunte manuali di altri anni
  const commesse = (store.commesse || [])
    .filter(c => isCommessaVisibleToUser(c, user));

  const allOfDocs = (store.giobbyDocs || []).filter(d => String(d.doc_type || '').toUpperCase() === 'OF');
  const ofById = new Map();
  const ofByNumber = new Map();
  for (const d of allOfDocs) {
    if (d.id) ofById.set(String(d.id), d);
    if (d.giobby_id) ofById.set(String(d.giobby_id), d);
    const numKey = normalizeKey(d.doc_number);
    if (numKey && (!ofByNumber.has(numKey) || !isOfClosedOrReceived(d))) {
      ofByNumber.set(numKey, d);
    }
  }

  // Indicizza tutti i documenti Giobby (OF, EM, DDT, FTV) per codice commessa e DDT per cliente
  const giobbyByCode = new Map();
  const ddtByClientTokens = [];
  const saldoByCode = new Set();
  for (const d of (store.giobbyDocs || [])) {
    const dt = String(d.doc_type || '').toUpperCase();
    const ref = String(d.reference || '');
    const codes = ref.match(/\b(?=[A-Z0-9]*\d)[A-Z0-9]{4}\b/gi) || [];
    if (dt === 'FTV') {
      const fCodes = extractFtvBillingCodes(d);
      if (fCodes.some(fc => SALDO_CODES.has(fc))) {
        for (const rawCode of codes) saldoByCode.add(rawCode.toLowerCase());
      }
      continue;
    }
    if (dt === 'DDT') {
      ddtByClientTokens.push({
        date: String(d.doc_date || '').slice(0, 10),
        hay: `${ref} ${d.contact_name || ''}`.toLowerCase()
      });
    }
    if (dt !== 'OF' && dt !== 'EM' && dt !== 'DDT' && dt !== 'OC') continue;
    for (const rawCode of codes) {
      const k = rawCode.toLowerCase();
      if (!giobbyByCode.has(k)) giobbyByCode.set(k, []);
      giobbyByCode.get(k).push(d);
    }
  }

  const daOrdinare = [];
  const inRitardoMat = [];
  const lavorazioniPending = [];
  const commesseOp = [];
  const regiaPose = [];
  const lavorazioniRegia = [];

  for (const c of commesse) {
    const code = c.quote_code || c.id;
    const commessaKey = normalizeKey(code);
    const ov = regiaOverrides[commessaKey] || {};
    const cantInfo = cantieriByCode.get(commessaKey) || cantieriByClient.get(normalizeKey(c.client_name)) || {};

    const dataPosa = String(ov.data_posa || cantInfo.data_posa || c.deadline_date || '').slice(0, 10);
    const daysToPosa = dataPosa ? daysBetween(today, dataPosa) : null;
    const posatore = ov.posatore || cantInfo.posatore || '-';

    const mats = Array.isArray(c.materials) ? c.materials : [];
    const works = Array.isArray(c.workings) ? c.workings : [];
    const docs = Array.isArray(c.docs) ? c.docs.filter(d => d.link_status !== 'rejected') : [];
    const matchedGiobbyDocs = giobbyByCode.get(commessaKey) || [];
    const opStatus = String(c.operational_status || 'active').toLowerCase();
    const isManuallyIncluded = includedOtherYears.has(commessaKey);

    // Regola Nuovo Cruscotto: 'history' = DDT uscita completo; esclude anche 'archived' e Storico AI (salvo aggiunte manuali)
    if (!isManuallyIncluded) {
      if (opStatus === 'history' || opStatus === 'archived') continue;
      if (isInStoricoAi(storicoKeys, c.quote_code, c.id)) continue;
    }

    // Esclude commesse con fattura di saldo (INTSAL / ESTSAL)
    const hasFtvSaldo = saldoByCode.has(commessaKey) ||
      docs.some(d => String(d.doc_type || '').toUpperCase() === 'FTV' && extractFtvBillingCodes(d).some(fc => SALDO_CODES.has(fc)));
    if (hasFtvSaldo && !isManuallyIncluded) continue;

    // Esclude commesse con DDT di uscita (da c.docs, cantieri, giobbyDocs per codice o nome cliente)
    const clientTokens = String(c.client_name || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length >= 4);
    const quoteDt = String(c.quote_date || '').slice(0, 10);
    const hasDdtByName = clientTokens.length >= 2 && ddtByClientTokens.some(dtObj =>
      (!quoteDt || !dtObj.date || dtObj.date >= quoteDt) &&
      clientTokens.every(t => dtObj.hay.includes(t))
    );
    const hasDdtUscita = docs.some(d => String(d.doc_type || '').toUpperCase() === 'DDT') ||
      matchedGiobbyDocs.some(d => String(d.doc_type || '').toUpperCase() === 'DDT') ||
      Boolean(cantInfo.ddt_uscita) ||
      hasDdtByName;
    if (hasDdtUscita && !isManuallyIncluded) continue;

    // Filtro anno (default 2026), mantenendo comunque eventuali commesse di altri anni aggiunte manualmente
    if (yearFilter && yearFilter !== 'all' && !includedOtherYears.has(commessaKey)) {
      const candidateDates = [
        dataPosa,
        String(c.quote_date || '').slice(0, 10),
        String(c.deadline_date || '').slice(0, 10),
        ...docs.map(d => String(d.doc_date || '').slice(0, 10)),
        ...matchedGiobbyDocs.map(d => String(d.doc_date || '').slice(0, 10))
      ].filter(Boolean);
      const matchesYear = candidateDates.some(dt => dt.startsWith(yearFilter));
      if (!matchesYear) continue;
    }

    // Esclude commesse solo su Genesy senza alcuna presenza su Giobby (verranno inserite automaticamente al primo sync Giobby)
    const hasAnyGiobbyPresence = docs.length > 0 || matchedGiobbyDocs.length > 0 || Boolean(c.genesy_giobby_doc_id);
    if (!hasAnyGiobbyPresence && !isManuallyIncluded) continue;

    let cDaOrd = 0;
    let cRit = 0;
    let cAttesa = 0;
    let cPronti = 0;
    let cMagazzino = 0;

    const matDetails = [];
    const linkedOfsMap = new Map();
    const emDocs = [];
    const emById = new Map();
    for (const d of [...docs, ...matchedGiobbyDocs]) {
      if (String(d.doc_type || '').toUpperCase() !== 'EM') continue;
      const k = String(d.doc_number || d.id || '');
      if (k && !emById.has(k)) {
        emById.set(k, d);
        emDocs.push(d);
      }
    }

    // Raccogli anche eventuali OF direttamente collegati in c.docs o in giobbyDocs (escludendo OF eliminati manualmente)
    for (const doc of [...(c.docs || []), ...matchedGiobbyDocs]) {
      if (String(doc.doc_type || '').toUpperCase() === 'OF' && doc.link_status !== 'rejected') {
        const fullOf = ofById.get(String(doc.doc_id || doc.id)) || doc;
        const k = String(fullOf.doc_number || fullOf.id);
        if (excludedOfs.has(normalizeKey(fullOf.doc_number)) || excludedOfs.has(normalizeKey(fullOf.id))) continue;
        if (!linkedOfsMap.has(k)) linkedOfsMap.set(k, fullOf);
      }
    }

    for (const m of mats) {
      if (m.is_excluded) continue;
      let st = String(m.receipt_status || '').toLowerCase();
      const isStock = m.source_type === 'stock' || st === 'in_stock';
      const matIdKey = `${commessaKey}::${normalizeKey(m.id || `${m.item_code || ''}::${m.description || ''}`)}`;
      const matOv = pillar.regia_mat_overrides?.[matIdKey] || null;
      const mCodeRaw = String(m.item_code || '').trim();
      const mDescRaw = String(m.description || '').trim();
      const isServiceOrDiscount = /^SRV-/i.test(mCodeRaw) || /^(?:sc\.?\s*netto|sconto|extra\s*sconto|arrotondamento|trasporto|consegna al piano|graffiatura)/i.test(mDescRaw);

      // Regola EM di Nuovo Cruscotto: se esiste un'EM per questo articolo o collegata, lo stato diventa 'pronto'
      const mCodeLow = normalizeKey(m.item_code);
      const mDescLow = normalizeKey(m.description);
      const matchedEm = (m.linked_em_id && emDocs.find(e => String(e.id) === String(m.linked_em_id) || String(e.doc_id) === String(m.linked_em_id))) ||
        emDocs.find(e => (e.rows || []).some(r =>
          (mCodeLow && mCodeLow.length >= 3 && normalizeKey(r.code) === mCodeLow) ||
          (mDescLow && mDescLow.length >= 6 && normalizeKey(r.description).includes(mDescLow.slice(0, 18)))
        )) ||
        (Number(m.qty_em) > 0 ? emDocs[0] : null);

      if (matchedEm || Number(m.qty_em) > 0 || m.is_ready) {
        st = isStock ? 'in_stock' : 'pronto';
      }

      const ofId = m.manual_linked_of_id || m.linked_of_id;
      const manualOfNum = String(matOv?.of_num || '').trim();
      const manualOfDoc = (matOv?.of_id && ofById.get(String(matOv.of_id))) ||
        (manualOfNum && ofByNumber.get(normalizeKey(manualOfNum))) || null;
      let ofDoc = manualOfDoc || (ofId ? ofById.get(String(ofId)) : null);
      // Fallback: se in OC/preventivo c'era un codice generico (es. "SPC 1") e in OF è stato cambiato (es. "FRANCESCO TESEI PARQ"),
      // abbina la riga all'OF già collegato alla commessa tramite stessa U.M. + (stessa q.tà e >=1 parola chiave, oppure >=2 parole chiave).
      if (!ofDoc && !manualOfNum && !isServiceOrDiscount && linkedOfsMap.size > 0) {
        const normUom = u => {
          const s = String(u || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
          if (['MQ', 'M2', 'MTQ'].includes(s)) return 'MQ';
          if (['M', 'ML', 'MT'].includes(s)) return 'ML';
          if (['PZ', 'PCE', 'NR', 'N', 'PEZZI'].includes(s)) return 'PZ';
          return s;
        };
        const stopW = new Set(['PER', 'CON', 'DEL', 'DELLA', 'DELLO', 'DAL', 'NEL', 'SUL', 'TIPO', 'COD', 'PARQ', 'PARQUET', 'EFFETTO', 'LEGNO', 'MATERASSINO', 'PRESSOFUSO', 'CM', 'MM', 'MQ', 'ML', 'PZ', 'NR', 'CF']);
        const tokSet = txt => new Set(String(txt || '').normalize('NFD').replace(/\p{M}/gu, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').split(' ').filter(t => t.length >= 3 && !stopW.has(t)));
        const mUom = normUom(m.uom || m.um);
        const mQty = Number(m.qty_oc ?? m.qty_of) || 0;
        const mToks = tokSet(mDescRaw);
        const fuzzyHits = [];
        for (const candOf of linkedOfsMap.values()) {
          if (excludedOfs.has(normalizeKey(candOf.doc_number)) || excludedOfs.has(normalizeKey(candOf.id))) continue;
          const rowHit = (candOf.rows || []).some(r => {
            const rQty = Number(r.qty ?? r.quantity ?? r.qty_of ?? 0);
            const rUom = normUom(r.um || r.uom);
            if (!rQty || (mUom && rUom && mUom !== rUom)) return false;
            const rToks = tokSet(r.description);
            let shared = 0;
            for (const t of mToks) if (rToks.has(t)) shared++;
            const qtyClose = mQty > 0 && Math.abs(mQty - rQty) <= Math.max(0.01, mQty * 0.02);
            return (qtyClose && shared >= 1) || shared >= 2;
          });
          if (rowHit) fuzzyHits.push(candOf);
        }
        if (fuzzyHits.length === 1) ofDoc = fuzzyHits[0];
      }
      const isOfExcluded = ofDoc && (excludedOfs.has(normalizeKey(ofDoc.doc_number)) || excludedOfs.has(normalizeKey(ofDoc.id)));
      if (ofDoc && !isOfExcluded) {
        const k = String(ofDoc.doc_number || ofDoc.id);
        if (!linkedOfsMap.has(k)) linkedOfsMap.set(k, ofDoc);
      }
      if (isOfExcluded && st === 'in_ritardo') {
        st = 'pronto';
      }

      // Selezione manuale 'Da ordinare' + fornitore + ODA Giobby + etichetta ('servizio' | 'lavorazione_interna' | 'escluso')
      const etichetta = String(matOv?.etichetta || '').trim();
      if (etichetta === 'escluso') continue;
      const isTaggedPronto = etichetta === 'servizio' || etichetta === 'lavorazione_interna';
      const hasActiveOf = Boolean((ofDoc && !isOfExcluded && !isOfClosedOrReceived(ofDoc)) || manualOfNum);
      const defaultDaOrd = !isServiceOrDiscount && !hasActiveOf && (st === 'da_ordinare' || st === 'da_verificare');
      const isDaOrd = (isTaggedPronto || hasActiveOf)
        ? false
        : (matOv?.da_ordinare !== undefined ? Boolean(matOv.da_ordinare) : defaultDaOrd);

      if (isTaggedPronto) {
        st = 'pronto';
      } else if (hasActiveOf && !matchedEm && !isStock && st !== 'pronto' && st !== 'in_stock') {
        const expDt = String(ofDoc?.expected_date || '').slice(0, 10);
        st = (expDt && expDt < today) ? 'in_ritardo' : 'in_attesa';
      } else if (!isDaOrd && (st === 'da_ordinare' || st === 'da_verificare')) {
        st = 'non_da_ordinare';
      } else if (isDaOrd && !matchedEm && !isStock && st !== 'in_ritardo' && st !== 'in_attesa') {
        st = 'da_ordinare';
      }

      const effFornitore = (matOv?.fornitore && matOv.fornitore.trim()) || m.supplier_name || ofDoc?.contact_name || '-';

      if (isStock) cMagazzino += 1;
      if (st === 'pronto' || st === 'in_stock' || m.is_ready) cPronti += 1;
      if (st === 'in_attesa') cAttesa += 1;

      if (st === 'da_ordinare' || st === 'da_verificare') {
        cDaOrd += 1;
        daOrdinare.push({
          commessa: code,
          cliente: c.client_name || '-',
          agente: c.agent_name || '-',
          deadline: dataPosa,
          codice: m.item_code || '-',
          descrizione: m.description || '-',
          qty: Number(m.qty_oc) || 0,
          um: m.uom || '',
          fornitore: effFornitore,
          stato: st
        });
      }
      if (st === 'in_ritardo') {
        cRit += 1;
        inRitardoMat.push({
          commessa: code,
          cliente: c.client_name || '-',
          agente: c.agent_name || '-',
          deadline: dataPosa,
          codice: m.item_code || '-',
          descrizione: m.description || '-',
          qty: Number(m.qty_of || m.qty_oc) || 0,
          um: m.uom || '',
          fornitore: effFornitore,
          linked_of_id: m.linked_of_id || ''
        });
      }

      const effOfNum = ofDoc?.doc_number || manualOfNum || '';
      const effOfRawId = ofDoc?.giobby_id || ofDoc?.doc_id || ofDoc?.id || '';
      const effOfUrl = ofDoc?.giobby_url || (effOfRawId ? buildGiobbyDocUrl('OF', effOfRawId) : '');

      matDetails.push({
        mat_key: matIdKey,
        codice: m.item_code || '-',
        descrizione: m.description || '-',
        qty: Number(m.qty_oc ?? m.qty_of) || 0,
        um: m.uom || '',
        origine: isStock ? 'Magazzino' : 'Fornitore',
        stato: st || '-',
        etichetta,
        da_ordinare_flag: isDaOrd,
        fornitore: effFornitore === '-' ? '' : effFornitore,
        of_num: effOfNum,
        of_url: effOfUrl,
        arrivo_previsto: String(ofDoc?.expected_date || '').slice(0, 10),
        em_num: matchedEm?.doc_number || '',
        em_date: String(matchedEm?.doc_date || '').slice(0, 10)
      });
    }

    // Analisi OF rispetto alla data di posa (tenendo conto di eventuali EM arrivate)
    const ofList = [];
    let hasBlockingOf = false;
    let hasWarningOf = false;
    for (const ofd of linkedOfsMap.values()) {
      const ofDate = String(ofd.doc_date || '').slice(0, 10);
      const matchingEmForOf = emDocs.find(e => {
        const eDate = String(e.doc_date || '').slice(0, 10);
        return (!ofDate || !eDate || eDate >= ofDate);
      });
      const isClosed = isOfClosedOrReceived(ofd) || Boolean(matchingEmForOf);
      const exp = String(ofd.expected_date || '').slice(0, 10);
      const delayToday = exp && !isClosed ? (daysBetween(exp, today) || 0) : 0;
      const marginToPosa = (exp && dataPosa && !isClosed) ? daysBetween(exp, dataPosa) : null;

      let alert = isClosed ? 'EVASO' : 'IN_ATTESA';
      if (!isClosed && (delayToday > 0 || (marginToPosa !== null && marginToPosa < 0))) {
        alert = 'BLOCCANTE';
        hasBlockingOf = true;
      } else if (!isClosed && ((marginToPosa !== null && marginToPosa < 3) || !exp)) {
        alert = 'A_RISCHIO';
        hasWarningOf = true;
      }

      ofList.push({
        doc_number: ofd.doc_number || '-',
        doc_date: String(ofd.doc_date || '').slice(0, 10),
        expected_date: exp,
        delay_days: delayToday,
        fornitore: ofd.contact_name || '-',
        is_closed: isClosed,
        margin_to_posa: marginToPosa,
        alert,
        giobby_url: ofd.giobby_url || (ofd.giobby_id ? buildGiobbyDocUrl('OF', ofd.giobby_id) : '')
      });
    }

    // Lavorazioni (cruscotto + personalizzate Hub AI)
    let cWorkPending = 0;
    let cLavEsterneOpen = 0;
    let cMancaCampione = 0;
    let hasBlockingWork = false;

    const commessaWorks = [];
    const seenWorkCodes = new Set();
    for (const w of works) {
      const wCodeNorm = normalizeKey(w.code || w.name);
      if (wCodeNorm) seenWorkCodes.add(wCodeNorm);
      const wKey = `${commessaKey}::${wCodeNorm}`;
      const wOv = pillar.regia_work_overrides?.[wKey] || null;
      // Ignora le voci di template non spuntate in Nuovo Cruscotto (is_required=false e detected_auto=false), salvo override manuale
      if (!w.is_required && !w.detected_auto && !wOv) continue;

      const wst = String(w.status || 'pending').toLowerCase();
      const isDone = wst === 'done' || wst === 'completed' || wst === 'not_required';
      const effStato = wOv?.stato || (isDone ? 'RIENTRATO' : 'DA_AVVIARE');
      const effDone = effStato === 'RIENTRATO' || isDone;
      const esterna = wOv?.origine ? wOv.origine === 'ESTERNA' : isExternalWorking(w.code || w.name);
      const reqCamp = wOv?.richiede_campione != null ? Boolean(wOv.richiede_campione) : requiresSample(w.code || w.name);
      const campInviato = Boolean(wOv?.campione_inviato);
      const dataRientro = String(wOv?.data_rientro_prevista || '').slice(0, 10);

      if (!effDone) {
        cWorkPending += 1;
        if (esterna) cLavEsterneOpen += 1;
        if (reqCamp && !campInviato) cMancaCampione += 1;
        if (dataRientro && dataPosa && dataRientro > dataPosa) hasBlockingWork = true;
        if (reqCamp && !campInviato && daysToPosa !== null && daysToPosa <= 14) hasBlockingWork = true;

        lavorazioniPending.push({
          commessa: code,
          cliente: c.client_name || '-',
          agente: c.agent_name || '-',
          deadline: dataPosa,
          lavorazione: w.code || w.name || '-',
          obbligatoria: Boolean(w.is_required),
          stato: effStato
        });
      }

      const wEntry = {
        id: wKey,
        is_custom: false,
        auto_detected: Boolean(w.detected_auto),
        commessa: code,
        commessa_key: commessaKey,
        cliente: c.client_name || '-',
        data_posa: dataPosa,
        days_to_posa: daysToPosa,
        descrizione: w.code || w.name || '-',
        origine: esterna ? 'ESTERNA' : 'INTERNA',
        fornitore_lavorante: wOv?.fornitore_lavorante || '-',
        richiede_campione: reqCamp,
        campione_inviato: campInviato,
        data_campione: wOv?.data_campione || '',
        data_rientro_prevista: dataRientro,
        stato: effStato,
        nota: wOv?.nota || ''
      };
      commessaWorks.push(wEntry);
      if (!effDone || esterna) lavorazioniRegia.push(wEntry);
    }

    // Rilevamento automatico da righe ordine/materiali per graffiatura e primer (lavorazioni interne)
    const matAllText = mats.filter(m => !m.is_excluded).map(m => `${m.item_code || ''} ${m.description || ''}`).join(' ').toLowerCase();
    for (const autoItem of [
      { code: 'graffiatura', re: /\bgraffiat/i },
      { code: 'primer', re: /\bprimer\b/i }
    ]) {
      if (!autoItem.re.test(matAllText)) continue;
      const existingIdx = commessaWorks.findIndex(x => normalizeKey(x.descrizione) === autoItem.code);
      if (existingIdx >= 0) {
        commessaWorks[existingIdx].auto_detected = true;
        commessaWorks[existingIdx].origine = 'INTERNA';
      } else {
        const wKey = `${commessaKey}::${autoItem.code}`;
        const wOv = pillar.regia_work_overrides?.[wKey] || {};
        const effStato = wOv.stato || 'DA_AVVIARE';
        if (effStato !== 'RIENTRATO') cWorkPending += 1;
        const wEntry = {
          id: wKey,
          is_custom: false,
          auto_detected: true,
          commessa: code,
          commessa_key: commessaKey,
          cliente: c.client_name || '-',
          data_posa: dataPosa,
          days_to_posa: daysToPosa,
          descrizione: autoItem.code,
          origine: 'INTERNA',
          fornitore_lavorante: '-',
          richiede_campione: false,
          campione_inviato: false,
          data_campione: '',
          data_rientro_prevista: String(wOv.data_rientro_prevista || '').slice(0, 10),
          stato: effStato,
          nota: wOv.nota || ''
        };
        commessaWorks.push(wEntry);
        lavorazioniRegia.push(wEntry);
      }
    }

    for (const cw of customLavorazioni) {
      if (normalizeKey(cw.commessa_key) !== commessaKey) continue;
      const effDone = cw.stato === 'RIENTRATO';
      if (!effDone) {
        cWorkPending += 1;
        if (cw.origine === 'ESTERNA') cLavEsterneOpen += 1;
        if (cw.richiede_campione && !cw.campione_inviato) cMancaCampione += 1;
        if (cw.data_rientro_prevista && dataPosa && cw.data_rientro_prevista > dataPosa) hasBlockingWork = true;
      }
      const wEntry = { ...cw, commessa: code, cliente: c.client_name || '-', data_posa: dataPosa, days_to_posa: daysToPosa, is_custom: true };
      commessaWorks.push(wEntry);
      lavorazioniRegia.push(wEntry);
    }

    // Calcolo Semaforo Regia Posa
    let semaforo = 'VERDE';
    const blocchi = [];
    if (cRit > 0) blocchi.push(`${cRit} mat. in ritardo`);
    if (hasBlockingOf) blocchi.push('OF arriva dopo posa / in ritardo');
    if (cDaOrd > 0 && daysToPosa !== null && daysToPosa <= 14) blocchi.push(`${cDaOrd} mat. da ordinare (<14gg alla posa)`);
    if (hasBlockingWork) blocchi.push('Lavorazione/campione in ritardo');
    if (cMancaCampione > 0) blocchi.push(`Manca campione (${cMancaCampione})`);

    if (ov.pronto_posa) {
      semaforo = 'VERDE';
    } else if (cRit > 0 || hasBlockingOf || hasBlockingWork || (cDaOrd > 0 && daysToPosa !== null && daysToPosa <= 14)) {
      semaforo = 'ROSSO';
    } else if (cDaOrd > 0 || cAttesa > 0 || hasWarningOf || cWorkPending > 0) {
      semaforo = 'GIALLO';
    }

    if (cDaOrd > 0 && !(daysToPosa !== null && daysToPosa <= 14)) blocchi.push(`${cDaOrd} da ordinare`);
    if (cAttesa > 0) blocchi.push(`${cAttesa} in attesa arrivo`);
    if (hasWarningOf) blocchi.push('OF margine <3gg o senza data');
    if (cLavEsterneOpen > 0) blocchi.push(`${cLavEsterneOpen} lav. esterne aperte`);

    const ocDoc = [...docs, ...matchedGiobbyDocs].find(d => String(d.doc_type || '').toUpperCase() === 'OC');
    const ocRawId = ocDoc?.giobby_id || ocDoc?.doc_id || ocDoc?.id || c.genesy_giobby_doc_id || '';
    const ocUrl = ocDoc?.giobby_url || (ocRawId ? buildGiobbyDocUrl('OC', ocRawId) : '');
    const ocNumber = ocDoc?.doc_number || '';

    const emList = emDocs.map(e => ({
      doc_number: e.doc_number || e.id,
      doc_date: String(e.doc_date || '').slice(0, 10),
      fornitore: e.contact_name || '',
      giobby_url: e.giobby_url || (e.giobby_id ? buildGiobbyDocUrl('EM', e.giobby_id) : '')
    }));

    const hasOfRitardo = cRit > 0 || ofList.some(o => !o.is_closed && o.delay_days > 0);
    const hasOpenOf = ofList.some(o => !o.is_closed);
    const totMatActive = mats.filter(m => !m.is_excluded).length;
    const isRipristinoSenzaForniture = isRipristinoCommessa(c, mats, works) && !hasMaterialSupplies(mats, ofList, emList, true);
    const allMatsReady = (totMatActive > 0 && cDaOrd === 0 && cAttesa === 0 && cRit === 0) ||
      (totMatActive === 0 && (c.no_of_required || emList.length > 0));
    const hasPartiallyReady = cDaOrd > 0 && (cPronti > 0 || cMagazzino > 0 || cAttesa > 0 || emList.length > 0 || ofList.length > 0);
    let pipelineStage = 'da_verificare';
    if (isRipristinoSenzaForniture) {
      pipelineStage = 'ripristini_senza_forniture';
    } else if (hasOfRitardo) {
      pipelineStage = 'of_ritardo';
    } else if (allMatsReady) {
      pipelineStage = 'in_magazzino_em';
    } else if (hasPartiallyReady) {
      pipelineStage = 'da_completare';
    } else if (cAttesa > 0 || (cDaOrd === 0 && hasOpenOf)) {
      pipelineStage = 'of_in_arrivo';
    } else if (cDaOrd > 0) {
      pipelineStage = 'da_ordinare';
    }

    regiaPose.push({
      commessa: String(code || '').toUpperCase(),
      commessa_key: commessaKey,
      oc_number: ocNumber,
      oc_url: ocUrl,
      no_of_required: Boolean(c.no_of_required),
      is_new: Boolean(c.is_new),
      is_ripristino_senza_forniture: isRipristinoSenzaForniture,
      pipeline_stage: pipelineStage,
      cliente: String(c.client_name || '-').toUpperCase(),
      agente: c.agent_name || '-',
      citta: c.city || '',
      data_posa: dataPosa,
      days_to_posa: daysToPosa,
      posatore,
      semaforo,
      pronto_posa: Boolean(ov.pronto_posa),
      nota_regia: ov.nota_regia || '',
      blocchi,
      magazzino_count: cMagazzino,
      pronti_count: cPronti,
      tot_materiali: totMatActive,
      da_ordinare: cDaOrd,
      in_attesa: cAttesa,
      in_ritardo: cRit,
      lavorazioni_pending: cWorkPending,
      lavorazioni_esterne_open: cLavEsterneOpen,
      manca_campione: cMancaCampione,
      of_list: ofList,
      em_list: emList,
      materiali: matDetails,
      lavorazioni: commessaWorks,
      lifecycle: computeUnifiedCommessaLifecycle(c, {
        cantiereInfo: cantInfo,
        isStoricoAi: isInStoricoAi(storicoKeys, c.quote_code, c.id),
        hasSaldoFtv: hasFtvSaldo
      })
    });

    commesseOp.push({
      commessa: String(code || '').toUpperCase(),
      cliente: String(c.client_name || '-').toUpperCase(),
      agente: c.agent_name || '-',
      citta: c.city || '',
      deadline: dataPosa,
      stato_op: c.operational_status || 'active',
      da_ordinare: cDaOrd,
      in_ritardo: cRit,
      in_attesa: cAttesa,
      pronti: cPronti,
      lavorazioni_pending: cWorkPending
    });
  }

  // Ordina regiaPose: prima ROSSO -> GIALLO -> VERDE, e a parità per data posa più vicina
  const semOrder = { ROSSO: 0, GIALLO: 1, VERDE: 2 };
  regiaPose.sort((a, b) => {
    const sa = semOrder[a.semaforo] ?? 9;
    const sb = semOrder[b.semaforo] ?? 9;
    if (sa !== sb) return sa - sb;
    const da = a.data_posa || '9999-12-31';
    const db = b.data_posa || '9999-12-31';
    return da.localeCompare(db);
  });

  const urgenzePose = regiaPose.filter(r =>
    r.semaforo !== 'VERDE' && (r.days_to_posa === null ? r.semaforo === 'ROSSO' : r.days_to_posa <= 14)
  );

  // OF in ritardo o in attesa consegna (solo commesse non in history/storico, applicando regola Nuovo Cruscotto GOOD_RECEIVED, EM per riferimento/ODA e filtro anno)
  const closedCommessaCodes = new Set();
  const closedClientNames = [];
  for (const cm of (store.commesse || [])) {
    const st = String(cm.operational_status || '').toLowerCase();
    const qc = normalizeKey(cm.quote_code);
    const isClosed = st === 'history' || st === 'archived' || isInStoricoAi(storicoKeys, cm.quote_code, cm.id) || (qc && saldoByCode.has(qc));
    if (qc && !includedOtherYears.has(qc) && isClosed) {
      closedCommessaCodes.add(qc);
      const tks = String(cm.client_name || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length >= 4);
      if (tks.length >= 2) closedClientNames.push({ tokens: tks, quoteDate: String(cm.quote_date || '').slice(0, 10) });
    }
  }

  // Indicizza tutte le EM per numero ODA citato nelle righe e per reference testuale
  const emEvadedOfNums = new Set();
  const emByRef = new Map();
  for (const d of (store.giobbyDocs || [])) {
    if (String(d.doc_type || '').toUpperCase() !== 'EM') continue;
    const eDate = String(d.doc_date || '').slice(0, 10);
    const eRef = String(d.reference || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (eRef && eRef.length >= 5) {
      if (!emByRef.has(eRef)) emByRef.set(eRef, []);
      emByRef.get(eRef).push(eDate);
    }
    for (const r of (d.rows || [])) {
      const desc = String(r.description || '');
      const m = desc.match(/(?:oda|of)\s*(?:n\.|nr\.?|#)?\s*(\d+)/i);
      if (m) emEvadedOfNums.add(m[1]);
    }
  }

  const ofRitardo = [];
  for (const d of allOfDocs) {
    if (excludedOfs.has(normalizeKey(d.doc_number)) || excludedOfs.has(normalizeKey(d.id))) continue;
    if (isOfClosedOrReceived(d)) continue;
    if (emEvadedOfNums.has(String(d.doc_number || '').trim())) continue;
    const docDt = String(d.doc_date || '').slice(0, 10);
    const exp = String(d.expected_date || '').slice(0, 10);
    if (!exp) continue;
    if (yearFilter && yearFilter !== 'all' && !docDt.startsWith(yearFilter) && !exp.startsWith(yearFilter)) continue;

    const refLow = String(d.reference || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (refLow && emByRef.has(refLow)) {
      const emDates = emByRef.get(refLow);
      if (emDates.some(ed => !docDt || !ed || ed >= docDt)) continue;
    }

    const refCodes = String(d.reference || '').match(/\b(?=[A-Z0-9]*\d)[A-Z0-9]{4}\b/gi) || [];
    if (refCodes.some(rc => closedCommessaCodes.has(rc.toLowerCase()))) continue;
    if (refLow && closedClientNames.some(cn => (!cn.quoteDate || !docDt || docDt >= cn.quoteDate) && cn.tokens.every(t => refLow.includes(t)))) continue;

    const delayDays = daysBetween(exp, today) || 0;
    if (delayDays > 0 || delayDays >= -14) {
      ofRitardo.push({
        doc_number: d.doc_number || '-',
        doc_date: docDt,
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
    year: yearFilter || '2026',
    included_other_years: [...includedOtherYears],
    summary: {
      urgenze_pose: urgenzePose.length,
      bloccanti_rossi: regiaPose.filter(x => x.semaforo === 'ROSSO').length,
      a_rischio_gialli: regiaPose.filter(x => x.semaforo === 'GIALLO').length,
      pronte_verdi: regiaPose.filter(x => x.semaforo === 'VERDE').length,
      da_ordinare: daOrdinare.length,
      materiali_ritardo: inRitardoMat.length,
      of_ritardo: ofRitardo.filter(x => x.delay_days > 0).length,
      of_in_arrivo: ofRitardo.filter(x => x.delay_days <= 0).length,
      lavorazioni_pending: lavorazioniPending.length,
      lavorazioni_esterne_aperte: lavorazioniRegia.filter(x => x.origine === 'ESTERNA' && x.stato !== 'RIENTRATO').length,
      manca_campione: lavorazioniRegia.filter(x => x.richiede_campione && !x.campione_inviato && x.stato !== 'RIENTRATO').length,
      commesse_operative: commesseOp.length,
      pipeline_da_verificare: regiaPose.filter(x => x.pipeline_stage === 'da_verificare').length,
      pipeline_da_ordinare: regiaPose.filter(x => x.pipeline_stage === 'da_ordinare').length,
      pipeline_da_completare: regiaPose.filter(x => x.pipeline_stage === 'da_completare').length,
      pipeline_of_ritardo: regiaPose.filter(x => x.pipeline_stage === 'of_ritardo').length,
      pipeline_of_in_arrivo: regiaPose.filter(x => x.pipeline_stage === 'of_in_arrivo').length,
      pipeline_in_magazzino_em: regiaPose.filter(x => x.pipeline_stage === 'in_magazzino_em').length,
      pipeline_ripristini_senza_forniture: regiaPose.filter(x => x.pipeline_stage === 'ripristini_senza_forniture').length
    },
    available_ofs: allOfDocs
      .filter(d => !excludedOfs.has(normalizeKey(d.doc_number)) && !excludedOfs.has(normalizeKey(d.id)))
      .sort((a, b) => String(b.doc_date || '').localeCompare(String(a.doc_date || '')))
      .slice(0, 250)
      .map(d => ({
        id: d.id || d.giobby_id || '',
        doc_number: d.doc_number || '',
        doc_date: String(d.doc_date || '').slice(0, 10),
        expected_date: String(d.expected_date || '').slice(0, 10),
        fornitore: d.contact_name || '',
        reference: d.reference || ''
      })),
    regia_pose: filterList(regiaPose),
    urgenze_pose: filterList(urgenzePose),
    lavorazioni_esterne: filterList(lavorazioniRegia.filter(x => x.origine === 'ESTERNA')),
    lavorazioni_interne: filterList(lavorazioniRegia.filter(x => x.origine === 'INTERNA')),
    da_ordinare: filterList(daOrdinare),
    materiali_ritardo: filterList(inRitardoMat),
    of_ritardo: filterList(ofRitardo),
    lavorazioni_pending: filterList(lavorazioniPending),
    commesse_operative: filterList(commesseOp)
  };
}

export function saveRegiaPosaOverride(commessaKey, payload = {}, user = {}, config = {}) {
  const key = normalizeKey(commessaKey);
  if (!key) return { ok: false, error: 'commessa_key obbligatoria' };
  const store = readPillarStore(config);
  if (!store.regia_pose_overrides || typeof store.regia_pose_overrides !== 'object') {
    store.regia_pose_overrides = {};
  }
  const prev = store.regia_pose_overrides[key] || {};
  store.regia_pose_overrides[key] = {
    data_posa: payload.data_posa !== undefined ? String(payload.data_posa || '').slice(0, 10) : (prev.data_posa || ''),
    posatore: payload.posatore !== undefined ? String(payload.posatore || '').trim() : (prev.posatore || ''),
    pronto_posa: payload.pronto_posa !== undefined ? Boolean(payload.pronto_posa) : Boolean(prev.pronto_posa),
    nota_regia: payload.nota_regia !== undefined ? String(payload.nota_regia || '').trim() : (prev.nota_regia || ''),
    updated_by: user?.user || user?.role || 'ADMIN',
    updated_at: new Date().toISOString()
  };
  writePillarStore(store, config);
  return { ok: true, override: store.regia_pose_overrides[key] };
}

export function upsertRegiaLavorazione(payload = {}, user = {}, config = {}) {
  const store = readPillarStore(config);
  if (!store.regia_work_overrides || typeof store.regia_work_overrides !== 'object') {
    store.regia_work_overrides = {};
  }
  if (!Array.isArray(store.regia_lavorazioni)) {
    store.regia_lavorazioni = [];
  }

  const id = String(payload.id || '').trim();
  if (id && !payload.is_custom) {
    const prev = store.regia_work_overrides[id] || {};
    store.regia_work_overrides[id] = {
      origine: payload.origine || prev.origine || 'ESTERNA',
      fornitore_lavorante: payload.fornitore_lavorante !== undefined ? String(payload.fornitore_lavorante || '').trim() : (prev.fornitore_lavorante || ''),
      richiede_campione: payload.richiede_campione !== undefined ? Boolean(payload.richiede_campione) : Boolean(prev.richiede_campione),
      campione_inviato: payload.campione_inviato !== undefined ? Boolean(payload.campione_inviato) : Boolean(prev.campione_inviato),
      data_campione: payload.data_campione !== undefined ? String(payload.data_campione || '').slice(0, 10) : (prev.data_campione || ''),
      data_rientro_prevista: payload.data_rientro_prevista !== undefined ? String(payload.data_rientro_prevista || '').slice(0, 10) : (prev.data_rientro_prevista || ''),
      stato: payload.stato || prev.stato || 'DA_AVVIARE',
      nota: payload.nota !== undefined ? String(payload.nota || '').trim() : (prev.nota || ''),
      updated_by: user?.user || user?.role || 'ADMIN',
      updated_at: new Date().toISOString()
    };
    writePillarStore(store, config);
    return { ok: true, item: store.regia_work_overrides[id] };
  }

  if (id && payload.is_custom) {
    const idx = store.regia_lavorazioni.findIndex(x => x.id === id);
    if (idx >= 0) {
      store.regia_lavorazioni[idx] = {
        ...store.regia_lavorazioni[idx],
        ...payload,
        updated_by: user?.user || user?.role || 'ADMIN',
        updated_at: new Date().toISOString()
      };
      writePillarStore(store, config);
      return { ok: true, item: store.regia_lavorazioni[idx] };
    }
  }

  const commessaKey = normalizeKey(payload.commessa_key || payload.commessa);
  const descrizione = String(payload.descrizione || '').trim();
  if (!commessaKey || !descrizione) {
    return { ok: false, error: 'Commessa e descrizione lavorazione sono obbligatorie' };
  }
  const item = {
    id: `lav-${crypto.randomUUID().slice(0, 8)}`,
    commessa_key: commessaKey,
    descrizione,
    origine: payload.origine === 'INTERNA' ? 'INTERNA' : 'ESTERNA',
    fornitore_lavorante: String(payload.fornitore_lavorante || '').trim(),
    richiede_campione: Boolean(payload.richiede_campione),
    campione_inviato: Boolean(payload.campione_inviato),
    data_campione: String(payload.data_campione || '').slice(0, 10),
    data_rientro_prevista: String(payload.data_rientro_prevista || '').slice(0, 10),
    stato: payload.stato || 'DA_AVVIARE',
    nota: String(payload.nota || '').trim(),
    created_by: user?.user || user?.role || 'ADMIN',
    created_at: new Date().toISOString()
  };
  store.regia_lavorazioni.push(item);
  writePillarStore(store, config);
  return { ok: true, item };
}

export function deleteRegiaLavorazione(id, config = {}) {
  const store = readPillarStore(config);
  const before = (store.regia_lavorazioni || []).length;
  store.regia_lavorazioni = (store.regia_lavorazioni || []).filter(x => x.id !== id);
  if (store.regia_lavorazioni.length === before) {
    return { ok: false, error: 'Lavorazione personalizzata non trovata' };
  }
  writePillarStore(store, config);
  return { ok: true };
}

export function includeCommessaInRegia(queryOrCode = '', config = {}) {
  const q = normalizeKey(queryOrCode);
  if (!q) return { ok: false, error: 'Inserisci codice commessa o nome cliente.' };
  const crus = loadCruscottoStore(config) || {};
  const matches = (crus.commesse || []).filter(c => {
    const qc = normalizeKey(c.quote_code);
    const id = normalizeKey(c.id);
    const cl = normalizeKey(c.client_name);
    return qc === q || id === q || cl.includes(q);
  });
  if (matches.length === 0) {
    return { ok: false, error: `Nessuna commessa trovata per "${queryOrCode}".` };
  }
  const store = readPillarStore(config);
  if (!Array.isArray(store.regia_included_commesse)) store.regia_included_commesse = [];
  const set = new Set(store.regia_included_commesse.map(normalizeKey));
  const added = [];
  for (const m of matches.slice(0, 5)) {
    const k = normalizeKey(m.quote_code || m.id);
    if (k && !set.has(k)) {
      set.add(k);
      added.push(`${m.quote_code || m.id} (${m.client_name || '-'})`);
    }
  }
  store.regia_included_commesse = [...set];
  writePillarStore(store, config);
  return { ok: true, added, total_included: store.regia_included_commesse.length };
}

export function excludeOfFromCruscotto({ doc_number = '', id = '' } = {}, config = {}) {
  const num = normalizeKey(doc_number);
  const idK = normalizeKey(id);
  if (!num && !idK) return { ok: false, error: 'Numero o ID OF obbligatorio.' };
  const store = readPillarStore(config);
  if (!Array.isArray(store.regia_excluded_ofs)) store.regia_excluded_ofs = [];
  const set = new Set(store.regia_excluded_ofs.map(normalizeKey));
  if (num) set.add(num);
  if (idK) set.add(idK);
  store.regia_excluded_ofs = [...set];
  writePillarStore(store, config);
  return { ok: true, excluded: doc_number || id, total_excluded: store.regia_excluded_ofs.length };
}

export function saveRegiaMaterialOverride(payload = {}, user = {}, config = {}) {
  const matKey = normalizeKey(payload.mat_key);
  if (!matKey) return { ok: false, error: 'mat_key obbligatoria' };
  const store = readPillarStore(config);
  if (!store.regia_mat_overrides || typeof store.regia_mat_overrides !== 'object') {
    store.regia_mat_overrides = {};
  }
  const prev = store.regia_mat_overrides[matKey] || {};
  let nextEtichetta = prev.etichetta || '';
  if (payload.etichetta !== undefined) {
    const rawEt = String(payload.etichetta || '').trim().toLowerCase();
    nextEtichetta = (rawEt === 'servizio' || rawEt === 'lavorazione_interna' || rawEt === 'escluso') ? rawEt : '';
  }
  const nextOfNum = payload.of_num !== undefined ? String(payload.of_num || '').trim() : (prev.of_num || '');
  const nextOfId = payload.of_id !== undefined ? String(payload.of_id || '').trim() : (prev.of_id || '');
  let nextDaOrd = payload.da_ordinare !== undefined ? Boolean(payload.da_ordinare) : prev.da_ordinare;
  if (nextEtichetta === 'servizio' || nextEtichetta === 'lavorazione_interna' || nextEtichetta === 'escluso') {
    nextDaOrd = false;
  } else if (nextOfNum || nextOfId) {
    nextDaOrd = false;
    nextEtichetta = '';
  } else if (payload.da_ordinare === true && payload.etichetta === undefined) {
    nextEtichetta = '';
  }
  store.regia_mat_overrides[matKey] = {
    da_ordinare: nextDaOrd,
    fornitore: payload.fornitore !== undefined ? String(payload.fornitore || '').trim() : (prev.fornitore || ''),
    etichetta: nextEtichetta,
    of_num: nextOfNum,
    of_id: nextOfId,
    updated_by: user?.user || user?.role || 'ADMIN',
    updated_at: new Date().toISOString()
  };
  writePillarStore(store, config);
  return { ok: true, mat_key: matKey, override: store.regia_mat_overrides[matKey] };
}
