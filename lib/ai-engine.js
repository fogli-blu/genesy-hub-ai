import {
  searchCommesse,
  getCommessaDetail,
  searchGiobbyDocsLocal,
  analyzeFattureClienti,
  matchUnassociatedGiobby,
  searchStock,
  getCruscottoKpis,
  loadCruscottoStore
} from './connectors/cruscotto.js';
import { searchCantieri, getCantiereDetail } from './connectors/cantieri.js';
import { readMasterConciliazioneMap, resolveEffectiveUnitPrice, roundPrice4 } from './price-source.js';
import {
  queryGiobbyLive,
  findAllGiobbyDocsForCommessa,
  findFtaForEmDocs,
  getPagamentiGiobbyLive,
  getGiobbyBilancioInventario,
  searchGiobbyProductsPrice,
  buildGiobbyDocUrl,
  enrichDocsWithGiobbyDetailTotals,
  listOpenOfWithoutEm,
  compareOdvGiobbyVsGenesy,
  analyzeGiacenzeCommesseMagazzino
} from './connectors/giobby-live.js';
import { searchOtherDriveApps } from './connectors/drive-apps.js';
import { computeMarginalitaAndCashflow, listScadenzeWithStatus, getCalendarioPose, analyzeCostiCommessa } from './genesy-hub-engine.js';
import { getGenesyStatistiche, searchGenesyQuotes } from './connectors/genesy-stats.js';
import { getReportisticaBudget } from './reportistica-budget.js';
import { getAssistenteChiusura } from './assistente-chiusura.js';
import { getConcorrenzaZone } from './concorrenza-zone.js';
import { addRapportino, addScadenza } from './genesy-hub-store.js';
import { getCruscottoOperativo } from './cruscotto-operativo.js';
import {
  analyzePagamentiIntEstFromMarginalita,
  archiveToStoricoAi,
  extractFtvBillingCodes,
  getStoricoAiKeys,
  getStoricoAiList,
  removeFromStoricoAi,
  SALDO_CODES
} from './storico-ai.js';
import { getStoricoTreElenchiAsync } from './storico-tre-elenchi.js';
import { getCommesseInMagazzinoReali } from './magazzino-commesse-reali.js';
import { verifyBattiscopaSpadaGardiniAsync, formatVerificaBattiscopaMarkdown } from './verifica-battiscopa-spada.js';

function formatCommesseMagazzinoReali(r) {
  const esc = (v) => String(v ?? '-').replace(/[\r\n]+/g, ' ').replace(/\|/g, '/').trim() || '-';
  const links = (docs = []) => docs.length
    ? docs.slice(0, 4).map(d => d.giobby_url ? `[${esc(d.number)}](${d.giobby_url})` : esc(d.number)).join(', ')
    : '-';
  const c = r.counts || {};
  const parts = [
    `### 🏭 Commesse fisicamente in magazzino — ${c.commesse_in_magazzino || 0}`,
    `*Solo commesse (NON i magazzini articoli G26 / MB / CCIW). Escluse quelle uscite con DDT completo o spostate in Storico Magazzino.*`,
    `- ✅ Confermate dalla verifica fisica${r.verifica_data ? ` del **${r.verifica_data}**` : ''}: **${c.confermate_verifica || 0}**`,
    `- 🆕 Entrate dopo la verifica: **${c.nuove_dopo_verifica || 0}** · ⚙️ Solo regola automatica: **${c.automatiche || 0}**`,
    `- ❌ Da verificare (l'app le darebbe in magazzino ma non erano sul foglio): **${c.non_trovate_verifica || 0}**`,
    `- 📦 Materiali / scorte sul foglio: **${c.materiali_verifica || 0}** · 🪵 Documenti battiscopa da verificare: **${c.battiscopa_docs || 0}**\n`,
    `| # | Commessa | Cliente / Voce foglio | Agente | OF | EM | DDT | Ultima EM | Consegna | Motivo | Verifica |\n|---:|---|---|---|---|---|---|---|---|---|---|`
  ];
  (r.commesse || []).forEach((x, i) => {
    parts.push(`| ${i + 1} | \`${esc(x.commessa)}\` | ${esc(x.voce_verifica || x.cliente)} | ${esc(x.agente)} | ${links(x.of_docs)} | ${links(x.em_docs)} | ${links(x.ddt_docs)} | ${esc(x.ultima_em)} | ${esc(x.consegna)} | ${esc(x.motivo)} | ${esc(x.verifica)} |`);
  });
  if ((r.non_trovate || []).length) {
    parts.push(`\n#### ❌ Da verificare: risultano in magazzino dai documenti ma NON erano alla verifica fisica (${r.non_trovate.length})\n*Probabile uscita senza DDT o DDT non collegato. Se sono davvero uscite, scrivi "segna uscita CODICE"; se sono presenti "segna presente CODICE".*\n\n| Commessa | Cliente | OF | EM | DDT | Ultima EM | Motivo |\n|---|---|---|---|---|---|---|`);
    for (const x of r.non_trovate) parts.push(`| \`${esc(x.commessa)}\` | ${esc(x.cliente)} | ${links(x.of_docs)} | ${links(x.em_docs)} | ${links(x.ddt_docs)} | ${esc(x.ultima_em)} | ${esc(x.motivo)} |`);
  }
  if ((r.uscite_dopo_verifica || []).length) {
    parts.push(`\n#### 🚚 Uscite dopo la verifica (${r.uscite_dopo_verifica.length})\n| Commessa | Cliente | Motivo |\n|---|---|---|`);
    for (const x of r.uscite_dopo_verifica) parts.push(`| \`${esc(x.commessa)}\` | ${esc(x.cliente)} | ${esc(x.motivo)} |`);
  }
  if ((r.materiali || []).length) {
    parts.push(`\n#### 📦 Materiali / scorte / riferimenti interni (non commesse) (${r.materiali.length})\n| Voce | Tipo | Rif. | Note |\n|---|---|---|---|`);
    for (const m of r.materiali) parts.push(`| ${esc(m.voce)} | ${esc(m.tipo)} | ${esc(m.codici || m.cliente)} | ${esc(m.note)} |`);
  }
  if ((r.battiscopa || []).length) {
    parts.push(`\n#### 🪵 Battiscopa: OF / EM / DDT da verificare (${r.battiscopa.length}, ultimi 12 mesi)\n| Tipo | N° | Data | Fornitore / Cliente | Riferimento | Commessa | Stato |\n|---|---|---|---|---|---|---|`);
    for (const b of r.battiscopa.slice(0, 150)) {
      const n = b.giobby_url ? `[${esc(b.numero)}](${b.giobby_url})` : esc(b.numero);
      parts.push(`| ${esc(b.tipo)} | ${n} | ${esc(b.data)} | ${esc(b.fornitore_cliente)} | ${esc(b.riferimento)} | ${esc(b.commessa)} | ${esc(b.stato)} |`);
    }
  }
  return parts.join('\n');
}
import { createTicket, listTickets } from './tickets-store.js';
import { canAccessView } from './permissions.js';
import {
  buildPurchasePriceIndex,
  searchPurchasePriceCandidates,
  searchWarehouseCatalog,
  searchInvoicesForProduct
} from './connectors/purchase-prices.js';

function cleanPriceSearchQuery(rawQuery = '') {
  return String(rawQuery || '')
    .trim()
    .replace(/^(?:cerca|ricerca|trova|mostra|dammi)?\s*(?:il\s+|i\s+|un\s+)?(?:prezzo|prezzi|quanto\s+costa|costo|costi|listino)\s+(?:di|del|della|dello|dei|degli|delle|per|su)?\s*/i, '')
    .trim() || String(rawQuery || '').trim();
}

function calcListPrices(acqPrice = 0) {
  const p = Number(acqPrice) || 0;
  if (p <= 0) return { acquisto: 0, posatori: 0, privato: 0 };
  return {
    acquisto: Math.round(p * 100) / 100,
    posatori: Math.round(p * 1.30 * 100) / 100,
    privato: Math.round(p * 1.60 * 100) / 100
  };
}

function formatSupplierWithLastInvoice(supplier = '', lastInv = null) {
  const sup = String(supplier || '').trim();
  const invStr = lastInv
    ? `${lastInv.doc_type || 'Fatt.'} ${lastInv.doc_number || ''}${lastInv.doc_date ? ` (${lastInv.doc_date})` : ''}`.trim()
    : '';
  if (sup && sup !== '-' && invStr) return `${sup} · Ultima fatt.: ${invStr}`;
  if (sup && sup !== '-') return sup;
  if (invStr) return `Ultima fatt.: ${invStr}`;
  return '-';
}

function findBestInvoiceForItem(invoices = [], code = '', desc = '', supplier = '') {
  if (!Array.isArray(invoices) || invoices.length === 0) return null;
  const cLow = String(code || '').trim().toLowerCase();
  const sLow = String(supplier || '').trim().toLowerCase();
  const dTokens = String(desc || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 4);
  if (cLow && cLow !== '-') {
    const byCode = invoices.find(inv => String(inv.code || '').trim().toLowerCase() === cLow);
    if (byCode) return byCode;
  }
  if (dTokens.length > 0) {
    const byDesc = invoices.find(inv => {
      const hay = `${inv.description || ''} ${inv.supplier || ''}`.toLowerCase();
      return dTokens.slice(0, 2).every(t => hay.includes(t));
    });
    if (byDesc) return byDesc;
  }
  if (sLow && sLow !== '-') {
    const bySup = invoices.find(inv => {
      const invSup = String(inv.supplier || '').toLowerCase();
      return invSup.includes(sLow) || sLow.split(/\s+/).filter(w => w.length >= 4).some(w => invSup.includes(w));
    });
    if (bySup) return bySup;
  }
  return invoices[0] || null;
}

async function searchAllProductPrices({ query = '', limit = 15 } = {}, user = {}, config = {}) {
  const cleanQ = cleanPriceSearchQuery(query);
  const crusData = loadCruscottoStore(config);
  const masterConcMap = readMasterConciliazioneMap(config);
  const invoices = (searchInvoicesForProduct({ query: cleanQ, limit }, config, crusData) || []).map(inv => {
    const lp = calcListPrices(inv.price);
    return { ...inv, prezzo_posatori: lp.posatori, prezzo_privato: lp.privato };
  });

  const g26Res = await searchGiobbyProductsPrice({ query: cleanQ, limit }, user, config).catch(() => null);
  const g26Items = (g26Res?.ok && Array.isArray(g26Res.products) ? g26Res.products : []).map(p => {
    const eff = resolveEffectiveUnitPrice({ code: p.codice, giobbyPrice: p.prezzo_acquisto }, masterConcMap);
    const buyPrice = eff.price > 0 ? eff.price : roundPrice4(p.prezzo_acquisto);
    const lp = calcListPrices(buyPrice);
    const inv = findBestInvoiceForItem(invoices, p.codice, p.descrizione, p.fornitore);
    const descClean = (!p.descrizione || p.descrizione.toLowerCase() === String(p.codice || '').toLowerCase()) && eff.desc
      ? eff.desc : p.descrizione;
    return {
      ...p,
      descrizione: descClean,
      prezzo_acquisto: buyPrice,
      fonte_prezzo: eff.is_conciliato ? `${eff.origin} (Magazzino & Listini)` : (p.fonte_prezzo || eff.origin),
      fornitore: (p.fornitore && p.fornitore !== '-') ? p.fornitore : (inv?.supplier || '-'),
      ultima_fattura: inv ? `${inv.doc_type} ${inv.doc_number}${inv.doc_date ? ` (${inv.doc_date})` : ''}` : '',
      fornitore_display: formatSupplierWithLastInvoice((p.fornitore && p.fornitore !== '-') ? p.fornitore : (inv?.supplier || ''), inv),
      prezzo_posatori: lp.posatori,
      prezzo_privato: lp.privato
    };
  });

  const rawCatalogItems = searchWarehouseCatalog({ query: cleanQ, warehouse: 'all', limit: Math.max(limit * 2, 30) }, config, crusData) || [];
  const catalogItems = rawCatalogItems
    .filter(c => /^(G26|CCIW|ITALWOOD|MB)\b/i.test(String(c.warehouse || '').trim()))
    .slice(0, limit)
    .map(c => {
      const eff = resolveEffectiveUnitPrice({ code: c.code, giobbyPrice: c.unit_price_net }, masterConcMap);
      const buyPrice = eff.price > 0 ? eff.price : roundPrice4(c.unit_price_net);
      const lp = calcListPrices(buyPrice);
      const inv = findBestInvoiceForItem(invoices, c.code, c.description, c.supplier_name);
      const sup = (c.supplier_name && c.supplier_name !== '-') ? c.supplier_name : (inv?.supplier || '');
      const descClean = (!c.description || c.description.toLowerCase() === String(c.code || '').toLowerCase()) && eff.desc
        ? eff.desc : c.description;
      return {
        ...c,
        description: descClean,
        unit_price_net: buyPrice,
        price_origin: eff.is_conciliato ? `${eff.origin} (Magazzino & Listini)` : (c.price_origin || eff.origin),
        supplier_name: sup,
        ultima_fattura: inv ? `${inv.doc_type} ${inv.doc_number}${inv.doc_date ? ` (${inv.doc_date})` : ''}` : '',
        fornitore_display: formatSupplierWithLastInvoice(sup, inv),
        prezzo_posatori: lp.posatori,
        prezzo_privato: lp.privato
      };
    });
  let historyItems = [];
  try {
    const priceIdx = buildPurchasePriceIndex(config, crusData);
    historyItems = (searchPurchasePriceCandidates({ query: cleanQ, limit }, priceIdx) || []).map(h => {
      const lp = calcListPrices(h.price);
      const inv = h.doc_number
        ? { doc_type: h.doc_type || 'Fatt.', doc_number: h.doc_number, doc_date: h.doc_date, supplier: h.supplier }
        : findBestInvoiceForItem(invoices, h.origin_code, h.origin_desc, h.supplier);
      const sup = (h.supplier && h.supplier !== '-') ? h.supplier : (inv?.supplier || '');
      return {
        ...h,
        supplier: sup,
        ultima_fattura: inv ? `${inv.doc_type} ${inv.doc_number}${inv.doc_date ? ` (${inv.doc_date})` : ''}` : '',
        fornitore_display: formatSupplierWithLastInvoice(sup, inv),
        prezzo_posatori: lp.posatori,
        prezzo_privato: lp.privato
      };
    });
  } catch {
    historyItems = [];
  }

  return {
    ok: true,
    query: cleanQ,
    g26_mb: g26Items,
    g26_mb_total: g26Res?.total_matched || g26Items.length,
    catalog: catalogItems,
    history: historyItems,
    invoices
  };
}

const toolCache = new Map();
const CACHE_TTL_MS = 90 * 1000;

const TOOL_DECLARATIONS = [
  {
    name: 'analyze_commessa_o_cantiere',
    description: 'STRUMENTO PRINCIPALE: incrocia automaticamente tutti i sistemi per un cliente, cantiere o codice commessa (Nuovo Cruscotto/Genesy, Gestione Cantieri, tutti i documenti Giobby OC/OF/EM/DDT/FTV con righe e importi, e le altre app del Drive). Usalo sempre come primo strumento quando chiedono di un cantiere, commessa, stato, documenti o marginalità.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Nome cliente, cantiere o codice commessa (es. "balestra marzia", "68QO")' },
        include_giobby_live: { type: 'BOOLEAN', description: 'Se true interroga anche in tempo reale Giobby Live API per FTV (fatture vendita) e FTA (fatture acquisto)' }
      },
      required: ['query']
    }
  },
  {
    name: 'run_audit_anomalie',
    description: 'Esegue un audit automatico su tutte le commesse e cantieri visibili per trovare anomalie: DDT emessi senza fattura FTV, margini bassi (<15%) o negativi, materiali in ritardo e scadenze DURC/POS in allerta.',
    parameters: {
      type: 'OBJECT',
      properties: {
        limit: { type: 'INTEGER', description: 'Numero massimo di elementi per categoria (default 10)' }
      }
    }
  },
  {
    name: 'get_genesy_hub_marginalita_e_cashflow',
    description: 'Calcola ricavi, costi materiali (OF/DDT Giobby), costi posa (personale interno vs artigiani esterni), margine €/% e fatturato FTV per cantiere/commessa.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Nome cliente, cantiere o codice commessa (opzionale)' },
        limit: { type: 'INTEGER', description: 'Numero massimo cantieri' }
      }
    }
  },
  {
    name: 'analyze_costi_commessa',
    description: 'Analizza i costi di una o più commesse/cantieri incrociando OF, OC, DDT e Fatture Acquisto Giobby Live (FTA) divisi nelle 4 voci: 1) Costo Materiale (Italwood, Spada e Gardini, R&G, Ravaioli, Italprofili + OF), 2) Prodotti da Magazzino (DDT valorizzati + Mapei, Chimiver, Fatelli, MIDA, Sangiorgi, Bandini), 3) Lavorazioni Esterne (FTA artigiani + rapportini), 4) Altro.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Nome cliente, cantiere o codice commessa (opzionale)' },
        sede: { type: 'STRING', description: 'romagna o bologna (default romagna)' },
        limit: { type: 'INTEGER', description: 'Numero massimo commesse (default 10)' }
      }
    }
  },
  {
    name: 'get_genesy_statistiche',
    description: 'Restituisce le statistiche ufficiali di Genesy sui preventivi e ordini chiusi: tasso di conversione %, valore preventivato vs chiuso, ticket medio, classifica per agente, zona e andamento mensile.',
    parameters: {
      type: 'OBJECT',
      properties: {
        sede: { type: 'STRING', description: 'romagna o bologna (default romagna)' },
        from_date: { type: 'STRING', description: 'Data inizio YYYY-MM-DD (opzionale)' },
        to_date: { type: 'STRING', description: 'Data fine YYYY-MM-DD (opzionale)' }
      }
    }
  },
  {
    name: 'get_reportistica_budget',
    description: 'Esegue query multidimensionali di reportistica e budget sui preventivi Genesy: Bdgt per zona (comuni/mesi), Bdgt per prodotto/materiale, Bdgt per origine contatto (es. ARK/architetti), Bdgt conversioni (numero, importo, doppia % conv_n_pct vs conv_eur_pct) con filtri incrociati e ricerca testuale libera.',
    parameters: {
      type: 'OBJECT',
      properties: {
        mode: { type: 'STRING', description: 'overview | bdgt_zona | bdgt_prodotto | bdgt_contatto | bdgt_conversioni' },
        groupBy: { type: 'STRING', description: 'agent | zone | material | contact | month | year | sede | job_type | status | agent_month | zone_month | material_agent | contact_agent' },
        groupBy2: { type: 'STRING', description: 'Seconda dimensione opzionale per incrocio Riga x Colonna (agent | zone | material | contact | month | year | sede | job_type | status)' },
        sede: { type: 'STRING', description: 'romagna | bologna | all (tutte le sedi, default romagna)' },
        year: { type: 'STRING', description: 'Anno data preventivo YYYY (anche multiplo separato da virgola) o all' },
        execution_year: { type: 'STRING', description: 'Anno di esecuzione/competenza su Genesy (campo Anno / extra_fields.executionYear, es. "2027", anche multiplo separato da virgola) o all' },
        from: { type: 'STRING', description: 'Data inizio YYYY-MM-DD' },
        to: { type: 'STRING', description: 'Data fine YYYY-MM-DD' },
        agent: { type: 'STRING', description: 'Nome venditore esatto (anche multiplo separato da virgola) o all' },
        zone: { type: 'STRING', description: 'Comune/zona (anche multiplo separato da virgola) o all' },
        material: { type: 'STRING', description: 'Materiale (es. PARQUET, DECKING, SPC, anche multiplo separato da virgola) o all' },
        contact: { type: 'STRING', description: 'Origine contatto (es. ARK, MARKETING, anche multiplo separato da virgola) o all' },
        job_type: { type: 'STRING', description: 'Tipo lavoro (anche multiplo separato da virgola) o all' },
        status: { type: 'STRING', description: 'all | chiuso | aperto | perso (anche multiplo separato da virgola)' },
        min_eur: { type: 'NUMBER', description: 'Importo minimo preventivo €' },
        max_eur: { type: 'NUMBER', description: 'Importo massimo preventivo €' },
        decking_only: { type: 'BOOLEAN', description: 'true per filtrare solo decking/esterno' },
        q: { type: 'STRING', description: 'Ricerca testuale libera (cliente, codice, numero, comune, ecc.)' }
      }
    }
  },
  {
    name: 'get_assistente_chiusura',
    description: 'Analizza i preventivi Aperti su Genesy assegnando priorità (ALTA/MEDIA/BASSA), probabilità storica di chiusura (in base a venditore, canale, materiale e zona), confronto col ticket medio, voci opzionali scorporabili, consigli operativi e bozza WhatsApp pronta da inviare.',
    parameters: {
      type: 'OBJECT',
      properties: {
        sede: { type: 'STRING', description: 'romagna o bologna (default romagna)' },
        agent: { type: 'STRING', description: 'Nome venditore esatto o all' },
        material: { type: 'STRING', description: 'Materiale o all' },
        contact: { type: 'STRING', description: 'Origine contatto o all' },
        zone: { type: 'STRING', description: 'Comune/zona o all' },
        q: { type: 'STRING', description: 'Ricerca testuale libera (nome cliente, codice, ecc.)' },
        min_value: { type: 'NUMBER', description: 'Importo minimo €' },
        limit: { type: 'INTEGER', description: 'Massimo risultati (default 25)' }
      }
    }
  },
  {
    name: 'get_concorrenza_zone',
    description: 'Analizza la pressione competitiva per comune/zona incrociando tasso di perdita (n° e €), gap ticket medio persi vs chiusi, materiale/canale più perso e eventuali motivi di perdita / concorrenti registrati in Genesy.',
    parameters: {
      type: 'OBJECT',
      properties: {
        sede: { type: 'STRING', description: 'romagna o bologna (default romagna)' },
        agent: { type: 'STRING', description: 'Nome venditore o all' },
        material: { type: 'STRING', description: 'Materiale o all' },
        contact: { type: 'STRING', description: 'Origine contatto o all' },
        min_quotes: { type: 'INTEGER', description: 'Minimo preventivi definiti per zona (default 3)' }
      }
    }
  },
  {
    name: 'search_preventivi_genesy',
    description: 'Cerca i preventivi direttamente su Genesy Supabase (inclusi quelli con stato "Aperto" o "Chiuso") filtrando per stato, campo Anno di Genesy (execution_year, es. "2027"), materiale, tipologia (es. decking, parquet), cliente o codice, restituendo anche la distinta righe/materiali preventivati.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Parola chiave (es. "decking", "parquet", nome cliente o codice)' },
        status: { type: 'STRING', description: 'Stato preventivo (default "Aperto", oppure "Chiuso", "Perso", "all" per tutti)' },
        execution_year: { type: 'STRING', description: 'Filtro sul campo Anno di Genesy (extra_fields.executionYear, es. "2027")' },
        sede: { type: 'STRING', description: 'romagna o bologna (default romagna)' },
        limit: { type: 'INTEGER', description: 'Numero massimo preventivi (default 30, max 200)' }
      }
    }
  },
  {
    name: 'create_rapportino_da_chat',
    description: 'Registra un nuovo rapportino di posa per personale interno o artigiano esterno calcolando automaticamente il costo dal listino.',
    parameters: {
      type: 'OBJECT',
      properties: {
        cantiere_nome: { type: 'STRING', description: 'Nome cantiere o cliente' },
        quote_code: { type: 'STRING', description: 'Codice commessa opzionale' },
        tipo_esecutore: { type: 'STRING', description: 'interno oppure artigiano' },
        esecutore_nome: { type: 'STRING', description: 'Nome squadra o artigiano' },
        tipo_lavorazione: { type: 'STRING', description: 'ORE, FLOTTANTE, INCOLLATA, SPINA_PESCE, DECKING, BATTISCOPA, SCALE' },
        ore_lavorate: { type: 'NUMBER', description: 'Ore lavorate' },
        mq_posati: { type: 'NUMBER', description: 'Metri quadri posati (opzionale)' },
        data: { type: 'STRING', description: 'Data YYYY-MM-DD (default oggi)' },
        note: { type: 'STRING', description: 'Note operative' }
      },
      required: ['cantiere_nome', 'tipo_esecutore']
    }
  },
  {
    name: 'create_scadenza_da_chat',
    description: 'Registra una nuova scadenza documentale (DURC, POS, Subappalto, Assicurazione).',
    parameters: {
      type: 'OBJECT',
      properties: {
        tipo: { type: 'STRING', description: 'DURC, POS, Subappalto, Assicurazione, Altro' },
        soggetto: { type: 'STRING', description: 'Artigiano o azienda' },
        cantiere_nome: { type: 'STRING', description: 'Cantiere associato (opzionale)' },
        data_scadenza: { type: 'STRING', description: 'Data scadenza YYYY-MM-DD' },
        note: { type: 'STRING', description: 'Note' }
      },
      required: ['tipo', 'soggetto', 'data_scadenza']
    }
  },
  {
    name: 'create_ticket_da_chat',
    description: 'Apre un nuovo ticket nella chat interna tra reparti: Magazzino (Pietro, Bogdan, Fulvio), Amministrazione (Cinzia, Vale) e Commerciale (agenti), opzionalmente collegato a una commessa o cantiere.',
    parameters: {
      type: 'OBJECT',
      properties: {
        oggetto: { type: 'STRING', description: 'Oggetto breve del ticket' },
        reparto_destinatario: { type: 'STRING', description: 'Es. "Magazzino - Pietro", "Magazzino - Bogdan", "Magazzino - Fulvio", "Amministrazione - Cinzia", "Amministrazione - Vale", oppure "Commerciale - <Nome Agente>"' },
        reparto_mittente: { type: 'STRING', description: 'Reparto/persona di chi apre il ticket (opzionale)' },
        commessa_codice: { type: 'STRING', description: 'Codice commessa collegato (opzionale)' },
        cantiere_nome: { type: 'STRING', description: 'Nome cantiere/cliente collegato (opzionale)' },
        priorita: { type: 'STRING', description: 'Bassa, Normale, Alta, Urgente' },
        messaggio: { type: 'STRING', description: 'Testo iniziale della richiesta' }
      },
      required: ['oggetto', 'reparto_destinatario', 'messaggio']
    }
  },
  {
    name: 'list_tickets_interni',
    description: 'Consulta i ticket della chat interna tra Magazzino (Pietro, Bogdan, Fulvio), Amministrazione (Cinzia, Vale) e Commerciali.',
    parameters: {
      type: 'OBJECT',
      properties: {
        stato: { type: 'STRING', description: 'ATTIVI (default), TUTTI, Aperto, In Lavorazione, In Attesa, Risolto, Chiuso' },
        reparto: { type: 'STRING', description: 'TUTTI (default), Magazzino, Amministrazione, Commerciale, oppure nome specifico (es. "Amministrazione - Cinzia", "Magazzino - Pietro")' },
        q: { type: 'STRING', description: 'Filtro testuale per commessa, cliente o oggetto' }
      }
    }
  },
  {
    name: 'get_calendario_pose',
    description: 'Consulta il calendario pose di Gestione Cantieri (date inizio/fine posa, posatore assegnato, stato conferma e appuntamenti).',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Nome cliente, cantiere o codice commessa (opzionale)' },
        posatore: { type: 'STRING', description: 'Nome posatore o artigiano (opzionale)' },
        limit: { type: 'INTEGER', description: 'Numero massimo risultati' }
      }
    }
  },
  {
    name: 'get_regia_preparazione_pose',
    description: 'Analizza la preparazione delle commesse in vista della data di posa: materiali da magazzino vs da ordinare, stato OF e data arrivo rispetto alla posa, lavorazioni interne/esterne e campioni mancanti.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Filtro opzionale su commessa, cliente, prodotto o fornitore' },
        section: { type: 'STRING', description: 'regia_pose (tutte), urgenze_pose (prossimi 14 gg con blocchi), lavorazioni_esterne, of_ritardo, da_ordinare' },
        limit: { type: 'INTEGER', description: 'Massimo risultati (default 40)' }
      }
    }
  },
  {
    name: 'get_dashboard_kpis',
    description: 'Restituisce i KPI generali delle commesse visibili all utente (conteggi per stato, sede, materiali in ritardo, da ordinare, promemoria aperti).',
    parameters: { type: 'OBJECT', properties: {} }
  },
  {
    name: 'search_commesse',
    description: 'Cerca commesse in Genesy / Nuovo Cruscotto per cliente, codice preventivo/commessa, indirizzo, materiale o stato.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Testo libero da cercare (es. nome cliente, codice preventivo, città, materiale)' },
        status: { type: 'STRING', description: 'Filtro opzionale stato: active, to_verify, history, in_ritardo, da_ordinare, pronto' },
        sede: { type: 'STRING', description: 'Filtro opzionale sede: romagna o bologna' },
        limit: { type: 'INTEGER', description: 'Numero massimo risultati (default 15)' }
      }
    }
  },
  {
    name: 'get_commessa_detail',
    description: 'Ottiene il dettaglio completo di una singola commessa: materiali, stati, documenti Giobby collegati, lavorazioni, note e promemoria.',
    parameters: {
      type: 'OBJECT',
      properties: {
        id_or_code: { type: 'STRING', description: 'ID commessa, quote_code o nome cliente esatto' }
      },
      required: ['id_or_code']
    }
  },
  {
    name: 'search_cantieri',
    description: 'Cerca cantieri nell app Gestione Cantieri (stato, indirizzo, cliente, codice commessa).',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Nome cantiere, cliente, indirizzo o codice' },
        limit: { type: 'INTEGER', description: 'Numero massimo risultati' }
      }
    }
  },
  {
    name: 'get_cantiere_detail',
    description: 'Ottiene il dettaglio completo di un cantiere: sopralluoghi, pose artigiani, timeline SAL, note vocali e ordini Giobby collegati.',
    parameters: {
      type: 'OBJECT',
      properties: {
        id_or_name: { type: 'STRING', description: 'ID o nome del cantiere/cliente' }
      },
      required: ['id_or_name']
    }
  },
  {
    name: 'search_giobby_docs',
    description: 'Cerca documenti Giobby (OC, OF, EM, DDT, FTV fatture vendita, FTA fatture acquisto). Usa live=true per interrogare le API REST live di Giobby.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Numero documento, riferimento, fornitore/cliente o articolo' },
        doc_type: { type: 'STRING', description: 'Tipo documento: OC, OF, EM, DDT, FTV, FTA' },
        doc_status: { type: 'STRING', description: 'Stato documento opzionale in archivio locale (es. PAID_STATUS, PARTIAL_PAID_STATUS, CREATED)' },
        only_unassociated: { type: 'BOOLEAN', description: 'Se true cerca SOLO tra i documenti Giobby non ancora associati a nessuna commessa' },
        sede: { type: 'STRING', description: 'romagna o bologna' },
        live: { type: 'BOOLEAN', description: 'Se true interroga le API REST live di Giobby' },
        limit: { type: 'INTEGER', description: 'Numero massimo documenti' }
      }
    }
  },
  {
    name: 'list_of_senza_entrata_merci',
    description: 'Elenca gli Ordini a Fornitore (OF / ODA) attivi su Giobby Live che non hanno ancora una relativa Entrata Merci (EM), includendo fornitore, commessa, cliente e agente che ha compilato l OC della commessa.',
    parameters: {
      type: 'OBJECT',
      properties: {
        sede: { type: 'STRING', description: 'Sede opzionale: romagna o bologna' },
        destinazione: { type: 'STRING', description: 'Filtro opzionale: commessa (solo OF per commessa) oppure magazzino (solo OF a scorta/magazzino)' },
        query: { type: 'STRING', description: 'Filtro opzionale per fornitore, agente, commessa, cliente o numero ordine' },
        limit: { type: 'INTEGER', description: 'Numero massimo di righe (default 100)' }
      }
    }
  },
  {
    name: 'compare_odv_giobby_vs_genesy',
    description: 'Confronta gli ODV (OC) di Giobby Live con le commesse/ODV di Genesy e restituisce tutte le discrepanze: ODV solo su Genesy, ODV solo su Giobby e dati disallineati (cliente, agente, ID).',
    parameters: {
      type: 'OBJECT',
      properties: {
        sede: { type: 'STRING', description: 'Sede opzionale: romagna o bologna' },
        tipo: { type: 'STRING', description: 'Filtro opzionale: SOLO_GENESY, SOLO_GIOBBY, DATI_DIVERSI' },
        query: { type: 'STRING', description: 'Filtro testuale opzionale' },
        limit: { type: 'INTEGER', description: 'Numero massimo di righe (default 150)' }
      }
    }
  },
  {
    name: 'commesse_in_magazzino_verificate',
    description: 'FONTE AFFIDABILE per sapere quali COMMESSE sono fisicamente in magazzino (merce del cliente in attesa di consegna). NON riguarda i magazzini articoli G26/MB/CCIW. Usa regole corrette (solo commesse con codice ed EM ultimi 12 mesi, consegne parziali restano, esclusione solo per DDT completo o Storico Magazzino, mai per saldo pagato) e l ultima verifica fisica salvata. Include anche OF/EM/DDT battiscopa da verificare.',
    parameters: {
      type: 'OBJECT',
      properties: {
        sede: { type: 'STRING', description: 'Sede opzionale: romagna o bologna' },
        query: { type: 'STRING', description: 'Filtro opzionale cliente/codice' }
      }
    }
  },
  {
    name: 'verifica_battiscopa_spada_gardini',
    description: 'Verifica completa della catena BATTISCOPA (fornitore principale Spada e Gardini + altri fornitori battiscopa): incrocia ODA (OF) -> Entrate Merce (EM) -> Fatture di Acquisto cumulative (FTA spacchettate per DDT fornitore/riferimento) con DDT di uscita al cliente, Fatture di Saldo clienti (FTV con INTSAL/ESTSAL), Verifica Fisica Magazzino 17/12/2026 e proposte di associazione codice commessa.',
    parameters: {
      type: 'OBJECT',
      properties: {
        min_year: { type: 'STRING', description: 'Anno minimo di analisi (default "2025")' },
        query: { type: 'STRING', description: 'Filtro opzionale per cliente, codice commessa o numero documento' }
      }
    }
  },
  {
    name: 'giacenze_commesse_magazzino',
    description: 'Analizza le giacenze delle commesse in magazzino incrociando EM (entrate) e DDT (uscite) e suddividendo EM e DDT per Commessa e Magazzino con lo stesso criterio di OF senza EM.',
    parameters: {
      type: 'OBJECT',
      properties: {
        sede: { type: 'STRING', description: 'Sede opzionale: romagna o bologna' },
        destinazione: { type: 'STRING', description: 'Filtro opzionale: commessa, magazzino o tutte' },
        solo_in_giacenza: { type: 'BOOLEAN', description: 'Default true: mostra solo le commesse attive con EM entrata e nessun DDT di uscita (escludendo storico e Solo OF senza EM). Imposta false SOLO se l utente chiede esplicitamente anche le commesse già consegnate o senza EM.' },
        query: { type: 'STRING', description: 'Filtro testuale opzionale' },
        limit: { type: 'INTEGER', description: 'Numero massimo di righe (default 150)' }
      }
    }
  },
  {
    name: 'analyze_acquisti_fornitore',
    description: 'Calcola le quantità totali acquistate da un fornitore (kg, lt, mq, ml, pz) sommando le righe delle Entrate Merce (EM) o Ordini Fornitore (OF) e indica su quali commesse/clienti risultano utilizzati o consegnati (tramite riferimenti EM/OF e DDT di uscita).',
    parameters: {
      type: 'OBJECT',
      properties: {
        supplier: { type: 'STRING', description: 'Nome fornitore o marchio (es. "Mapei", "Italwood", "Chimiver", "Spada e Gardini")' },
        year: { type: 'INTEGER', description: 'Anno opzionale (es. 2026, 2025)' },
        doc_type: { type: 'STRING', description: 'EM (Entrata Merce, default) oppure OF (Ordini Fornitore)' },
        product_query: { type: 'STRING', description: 'Filtro opzionale su codice o descrizione prodotto' }
      },
      required: ['supplier']
    }
  },
  {
    name: 'analyze_giacenza_26_movimenti',
    description: 'Analizza tutti i prodotti in Giacenza 26 (G26): giacenza attuale, quantità acquistate (EM), quantità consegnate (DDT) e su quali commesse/clienti sono stati utilizzati o consegnati.',
    parameters: {
      type: 'OBJECT',
      properties: {
        product_query: { type: 'STRING', description: 'Filtro opzionale su codice, descrizione o categoria (es. "rovere", "colla", "battiscopa")' },
        supplier: { type: 'STRING', description: 'Filtro opzionale per fornitore (es. "Mapei", "Italwood")' },
        year: { type: 'INTEGER', description: 'Anno opzionale per i movimenti EM/DDT (es. 2026, 2025)' },
        only_with_movements: { type: 'BOOLEAN', description: 'Se true mostra solo articoli G26 con movimenti EM o DDT trovati' },
        limit: { type: 'INTEGER', description: 'Numero massimo articoli da restituire (default 35, max 100)' }
      }
    }
  },
  {
    name: 'match_unassociated_giobby',
    description: 'Incrocia in un solo passaggio SOLO le commesse senza associazione Giobby con i SOLO documenti Giobby non ancora associati, trovando i candidati per codice commessa, preventivo o cliente.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Filtro opzionale per cliente o codice commessa' },
        operational_status: { type: 'STRING', description: 'Filtro opzionale stato commessa: active, to_verify, history' },
        sede: { type: 'STRING', description: 'Filtro opzionale sede: romagna o bologna' },
        doc_type: { type: 'STRING', description: 'Filtro opzionale tipo documento Giobby: OC, OF, EM, DDT, FTV' },
        limit: { type: 'INTEGER', description: 'Numero massimo commesse da restituire (default 25, max 60)' }
      }
    }
  },
  {
    name: 'analyze_fatture_clienti',
    description: 'Aggrega tutte le fatture di vendita Giobby (FTV) per cliente, mostrando quante fatture sono state emesse e quali risultano pagate (PAID_STATUS), parziali (PARTIAL_PAID_STATUS) o non pagate (CREATED), con importi totali e dettaglio delle non pagate.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Filtro opzionale per nome cliente, numero fattura o riferimento commessa' },
        payment_status: { type: 'STRING', description: 'Filtro opzionale stato pagamento: pagata, parziale, non_pagata (oppure PAID_STATUS, PARTIAL_PAID_STATUS, CREATED)' },
        only_unpaid: { type: 'BOOLEAN', description: 'Se true mostra solo clienti/fatture non ancora completamente pagate' },
        sede: { type: 'STRING', description: 'Filtro opzionale sede: romagna o bologna' },
        from_date: { type: 'STRING', description: 'Data inizio YYYY-MM-DD (opzionale)' },
        to_date: { type: 'STRING', description: 'Data fine YYYY-MM-DD (opzionale)' },
        include_storico_ai: { type: 'BOOLEAN', description: 'Se true include anche le commesse già archiviate in Storico AI (default false)' },
        limit: { type: 'INTEGER', description: 'Numero massimo clienti da restituire (default 50, max 200)' }
      }
    }
  },
  {
    name: 'verifica_pagamenti_int_est',
    description: 'Analizza commesse/ordini del periodo 2025/2026 verificando le fatture FTV con codici lavoro ESTERNO (ESTPACC 1° acconto, ESTSAC 2° acconto, ESTSAL saldo) e INTERNO (INTPAC 1° acconto, INTSACC 2° acconto, INTSAL saldo) e il relativo stato pagamento. Mostra anteprima prima di archiviare in Storico AI.',
    parameters: {
      type: 'OBJECT',
      properties: {
        from_year: { type: 'INTEGER', description: 'Anno iniziale (default 2025)' },
        to_year: { type: 'INTEGER', description: 'Anno finale (default 2026)' },
        query: { type: 'STRING', description: 'Filtro opzionale per commessa o cliente' },
        only_eligible: { type: 'BOOLEAN', description: 'Se true mostra solo quelle pronte per Storico AI (INTSAL/ESTSAL pagato)' },
        limit: { type: 'INTEGER', description: 'Numero massimo righe da restituire (default 60)' }
      }
    }
  },
  {
    name: 'conferma_storico_ai',
    description: 'Gestisce Storico AI: con action="confirm" archivia in Storico AI le commesse 2025/2026 con saldo INTSAL o ESTSAL pagato (PAID_STATUS); con action="list" mostra quelle archiviate; con action="remove" rimuove una commessa da Storico AI.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: { type: 'STRING', description: 'confirm, list o remove (default list)' },
        commessa_keys: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Lista opzionale di codici commessa da archiviare con action=confirm (se omessa archivia tutte le pronte SALDO_PAGATO)' },
        commessa_key: { type: 'STRING', description: 'Codice commessa da rimuovere quando action=remove' },
        from_year: { type: 'INTEGER', description: 'Anno iniziale per confirm (default 2025)' },
        to_year: { type: 'INTEGER', description: 'Anno finale per confirm (default 2026)' }
      }
    }
  },
  {
    name: 'get_pagamenti_giobby_live',
    description: 'Interroga DIRETTAMENTE Giobby Live (sales/invoices) saltando Nuovo Cruscotto. Restituisce per ogni cliente tutte le fatture/SAL con data invio, importo, acconto/pagato, residuo, data pagamento e modalità.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Nome cliente, numero fattura o riferimento commessa (opzionale)' },
        sede: { type: 'STRING', description: 'romagna o bologna (default romagna)' },
        only_unpaid: { type: 'BOOLEAN', description: 'Se true mostra solo fatture non completamente pagate' },
        from_date: { type: 'STRING', description: 'Data inizio YYYY-MM-DD (opzionale)' },
        to_date: { type: 'STRING', description: 'Data fine YYYY-MM-DD (opzionale)' },
        limit: { type: 'INTEGER', description: 'Numero massimo clienti (default 25, max 100)' }
      }
    }
  },
  {
    name: 'search_prezzi_prodotti',
    description: 'Ricerca rapida del prezzo (acquisto/vendita) e giacenza di un prodotto nei magazzini G26 (GIACENZA 26), CCIW (CV ITALWOOD) e MB (MAGAZZINO BASE PR) più storico acquisti/listini, tollerante ai refusi. Usalo subito quando l utente chiede il prezzo o costo di un prodotto.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Nome, codice o caratteristiche del prodotto (es. "battiscopa 50x10 ral 9010")' },
        limit: { type: 'INTEGER', description: 'Numero massimo prodotti (default 15)' }
      },
      required: ['query']
    }
  },
  {
    name: 'get_inventario_bilancio',
    description: 'Restituisce l inventario valorizzato live da Giobby per i soli magazzini G26 (GIACENZA 26) e MB (MAGAZZINO BASE PR), ignorando CCIW e gli altri magazzini, con quantità, prezzo d acquisto, valore totale e articoli senza prezzo.',
    parameters: {
      type: 'OBJECT',
      properties: {
        storage: { type: 'STRING', description: 'all (default G26+MB), G26 o MB' },
        query: { type: 'STRING', description: 'Filtro opzionale per codice, descrizione o categoria' },
        only_no_price: { type: 'BOOLEAN', description: 'Se true mostra solo articoli senza prezzo di acquisto' },
        limit: { type: 'INTEGER', description: 'Numero massimo articoli da restituire (default 80)' }
      }
    }
  },
  {
    name: 'search_stock_and_other_apps',
    description: 'Cerca giacenze di magazzino (Giacenza26, Italwood) e dati nelle altre app del Drive (Controllo ordini, Decking, Fogli blu, Preventivi, Scheda di cantiere).',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Codice articolo, fornitore, cliente o parola chiave' },
        app_name: { type: 'STRING', description: 'Opzionale: controllo_ordini, decking, fogli_blu, preventivi, scheda' }
      },
      required: ['query']
    }
  }
];

async function executeToolRaw(name, args = {}, user, config) {
  switch (name) {
    case 'analyze_commessa_o_cantiere': {
      const q = String(args.query || '').trim();
      const [commList, cantList, giobbyLocal, driveApps] = await Promise.all([
        Promise.resolve(searchCommesse({ query: q, limit: 5 }, user, config)),
        Promise.resolve(searchCantieri({ query: q, limit: 5 }, user, config)),
        Promise.resolve(searchGiobbyDocsLocal({ query: q, limit: 15 }, user, config)),
        searchOtherDriveApps({ query: q }, user, config)
      ]);
      const topCommessa = commList?.commesse?.[0]
        ? getCommessaDetail(commList.commesse[0].id, user, config)
        : null;
      const topCantiereRaw = cantList?.cantieri?.[0]
        ? getCantiereDetail(cantList.cantieri[0].id, user, config)
        : null;

      const topCantiere = topCantiereRaw?.ok ? {
        id: topCantiereRaw.cantiere?.id,
        nome: topCantiereRaw.cantiere?.titolo || topCantiereRaw.cantiere?.nome || topCantiereRaw.cantiere?.cliente_nome,
        stato: topCantiereRaw.cantiere?.stato_sal || topCantiereRaw.cantiere?.stato,
        indirizzo: topCantiereRaw.cantiere?.indirizzo,
        valore_totale: topCantiereRaw.cantiere?.valore_totale || topCantiereRaw.cantiere?.totale,
        is_consegnato: topCantiereRaw.cantiere?.is_consegnato,
        sopralluoghi_count: (topCantiereRaw.sopralluoghi || []).length,
        pose_artigiani: (topCantiereRaw.pose_artigiani || []).slice(0, 5),
        timeline_sal: (topCantiereRaw.timeline_sal || []).slice(0, 5),
        ordini_giobby: (topCantiereRaw.ordini_giobby || []).slice(0, 8)
      } : null;

      const resolvedClientName = commList?.commesse?.[0]?.client_name || cantList?.cantieri?.[0]?.cliente || '';
      const mergedLocalDocs = [...(giobbyLocal?.ok ? (giobbyLocal.documents || []) : [])];
      if (resolvedClientName && resolvedClientName.toLowerCase() !== q.toLowerCase()) {
        const byClientLocal = searchGiobbyDocsLocal({ query: resolvedClientName, limit: 20 }, user, config);
        if (byClientLocal?.ok && Array.isArray(byClientLocal.documents)) {
          const seenIds = new Set(mergedLocalDocs.map(d => d.id));
          for (const d of byClientLocal.documents) {
            if (!seenIds.has(d.id)) {
              seenIds.add(d.id);
              mergedLocalDocs.push(d);
            }
          }
        }
      }

      const compactGiobbyLocal = {
        total_matched: mergedLocalDocs.length,
        documents: mergedLocalDocs.map(d => ({
          id: d.id,
          giobby_id: d.giobby_id,
          type: d.doc_type,
          num: d.doc_number,
          date: d.doc_date,
          ref: d.reference,
          contact: d.contact_name,
          status: d.doc_status,
          total: d.total_amount,
          giobby_url: d.giobby_url || '',
          rows: (d.rows_preview || []).slice(0, 25)
        }))
      };

      let giobbyLive = null;
      if (args.include_giobby_live !== false) {
        const codes = new Set();
        for (const cm of (commList?.commesse || [])) {
          if (cm.quote_code) codes.add(cm.quote_code);
        }
        for (const ct of (cantList?.cantieri || [])) {
          if (ct.codice_commessa) codes.add(ct.codice_commessa);
        }
        const clientName = commList?.commesse?.[0]?.client_name || cantList?.cantieri?.[0]?.cliente || q;
        const sede = commList?.commesse?.[0]?.sede_code || 'romagna';
        const [liveRes] = await Promise.all([
          findAllGiobbyDocsForCommessa(
            { codes: Array.from(codes), clientName, sede, types: ['OC', 'OF', 'DDT', 'FTV', 'FTA'] },
            user,
            config
          ).catch(err => ({ ok: false, error: err.message })),
          compactGiobbyLocal?.documents?.length
            ? enrichDocsWithGiobbyDetailTotals(compactGiobbyLocal.documents, sede, config, 8, { refreshOrderRows: true }).catch(() => null)
            : Promise.resolve()
        ]);
        giobbyLive = liveRes;
      }

      const emDocsForFtaMatch = [
        ...(compactGiobbyLocal?.documents || []).filter(d => String(d.type || '').toUpperCase() === 'EM'),
        ...((giobbyLive?.documents_by_type?.EM) || [])
      ];
      const ftaMatchedByEm = findFtaForEmDocs(emDocsForFtaMatch);

      const store = loadCruscottoStore(config);
      const targetId = topCommessa?.commessa?.id || '';
      const targetCode = String(topCommessa?.commessa?.quote_code || '').toLowerCase().trim();
      const fattureAcquistoRiconciliate = Object.values(store?.warehouseValuations || {})
        .filter(v =>
          v &&
          v.invoice_number &&
          ((targetId && v.commessa_id === targetId) || (targetCode && String(v.quote_code || '').toLowerCase().trim() === targetCode))
        )
        .map(v => ({
          invoice_number: v.invoice_number,
          invoice_date: v.invoice_date || '',
          supplier: v.supplier_name || '',
          description: v.description || '',
          qty: v.qty,
          uom: v.uom || '',
          unit_price: v.unit_price,
          total_price: v.total_price,
          source: v.source || ''
        }));

      let costiEFta = null;
      if (args.include_giobby_live !== false) {
        costiEFta = await analyzeCostiCommessa({ query: targetCode || q }, user, config).catch(() => null);
      }

      return {
        ok: true,
        query: q,
        nuovo_cruscotto: { matches: commList?.commesse || [], top_detail: topCommessa?.commessa || null },
        gestione_cantieri: { matches: cantList?.cantieri || [], top_detail: topCantiere },
        giobby_archivio_locale: compactGiobbyLocal,
        giobby_live: giobbyLive,
        fta_matched_by_em: ftaMatchedByEm,
        fatture_acquisto_riconciliate: fattureAcquistoRiconciliate,
        costi_e_fta: costiEFta?.ok ? (costiEFta.cantieri || []).slice(0, 3) : null,
        altre_app_drive: driveApps?.results || {}
      };
    }
    case 'run_audit_anomalie': {
      const lim = Math.min(Math.max(Number(args.limit) || 10, 1), 25);
      const marg = computeMarginalitaAndCashflow({ limit: 200 }, user, config);
      const lateCommesse = searchCommesse({ status: 'in_ritardo', limit: lim }, user, config);
      const verifyCommesse = searchCommesse({ status: 'to_verify', limit: lim }, user, config);
      const scadenzeAlert = listScadenzeWithStatus(config).filter(s => s.stato !== 'VALIDO').slice(0, lim);

      const ddtSenzaFattura = (marg.cantieri || [])
        .filter(c =>
          (c.docs_count?.DDT || 0) > 0 &&
          (c.docs_count?.FTV || 0) === 0 &&
          c.ricavo_previsto > 0 &&
          (c.ddt_invoiced_count || 0) < (c.docs_count?.DDT || 0) &&
          !(c.opzioni_dubbie || []).some(o => o.doc_type === 'FTV')
        )
        .slice(0, lim);
      const abbinamentiDubbi = (marg.cantieri || [])
        .filter(c =>
          (c.opzioni_dubbie || []).length > 0 ||
          ((c.docs_count?.FTV || 0) === 0 && (c.ddt_invoiced_count || 0) > 0)
        )
        .map(c => ({
          codice: c.codice,
          titolo: c.titolo,
          cliente: c.cliente,
          agente: c.agente,
          stato_sal: c.stato_sal,
          ricavo_previsto: c.ricavo_previsto,
          ddt_invoiced_count: c.ddt_invoiced_count || 0,
          opzioni_dubbie: c.opzioni_dubbie || []
        }))
        .slice(0, lim);
      const marginiCritici = (marg.cantieri || [])
        .filter(c => c.ricavo_previsto > 0 && c.margine_pct !== null && c.margine_pct < 20)
        .sort((a, b) => a.margine_pct - b.margine_pct)
        .slice(0, lim);

      return {
        ok: true,
        ddt_senza_fattura_ftv: ddtSenzaFattura,
        abbinamenti_dubbi_ftv: abbinamentiDubbi,
        margini_sotto_20_pct: marginiCritici,
        commesse_materiali_in_ritardo: lateCommesse?.commesse || [],
        commesse_da_verificare: verifyCommesse?.commesse || [],
        scadenze_durc_pos_allerta: scadenzeAlert
      };
    }
    case 'get_genesy_hub_marginalita_e_cashflow': {
      const m = computeMarginalitaAndCashflow({ query: args.query, limit: args.limit || 12 }, user, config);
      const scadenze = listScadenzeWithStatus(config).filter(s => s.stato !== 'VALIDO').slice(0, 8);
      if (m.ok && !args.query && Array.isArray(m.cantieri)) {
        m.cantieri = m.cantieri.map(c => ({
          ...c,
          ddt_dettaglio: (c.ddt_dettaglio || []).map(d => ({
            doc_number: d.doc_number,
            doc_date: d.doc_date,
            rows_count: (d.rows || []).length
          }))
        }));
      }
      return { ...m, scadenze_in_allerta: scadenze };
    }
    case 'analyze_costi_commessa':
      return await analyzeCostiCommessa(
        { query: args.query, sede: args.sede || 'romagna', limit: args.limit || 10 },
        user,
        config
      );
    case 'get_genesy_statistiche':
      return getGenesyStatistiche(
        { sede: args.sede || 'romagna', fromDate: args.from_date || '', toDate: args.to_date || '' },
        user,
        config
      );
    case 'get_reportistica_budget':
      return getReportisticaBudget(args || {}, user, config);
    case 'get_assistente_chiusura':
      return getAssistenteChiusura(args || {}, user, config);
    case 'get_concorrenza_zone':
      return getConcorrenzaZone(args || {}, user, config);
    case 'search_preventivi_genesy':
      return searchGenesyQuotes(
        {
          query: args.query || '',
          status: args.status || 'Aperto',
          sede: args.sede || 'romagna',
          executionYear: args.execution_year || args.executionYear || '',
          limit: args.limit || (args.execution_year || args.executionYear ? 200 : 30)
        },
        user,
        config
      );
    case 'create_rapportino_da_chat': {
      const created = addRapportino(args, user, config);
      return { ok: true, message: 'Rapportino registrato con successo.', rapportino: created };
    }
    case 'create_scadenza_da_chat': {
      const created = addScadenza(args, user, config);
      return { ok: true, message: 'Scadenza registrata con successo.', scadenza: created };
    }
    case 'create_ticket_da_chat': {
      const created = await createTicket(args, user, config);
      return { ok: true, message: `Ticket ${created.id} aperto verso ${created.reparto_destinatario}.`, ticket: created };
    }
    case 'list_tickets_interni': {
      const items = await listTickets({ stato: args.stato || 'ATTIVI', reparto: args.reparto || 'TUTTI', q: args.q || '' }, config);
      return {
        ok: true,
        totale: items.length,
        tickets: items.slice(0, 20).map(t => ({
          id: t.id,
          oggetto: t.oggetto,
          da: t.reparto_mittente,
          a: t.reparto_destinatario,
          stato: t.stato,
          priorita: t.priorita,
          commessa_codice: t.commessa_codice,
          cantiere_nome: t.cantiere_nome,
          assigned_to: t.assigned_to,
          messaggi_count: t.messaggi_count,
          updated_at: t.updated_at
        }))
      };
    }
    case 'get_calendario_pose':
      return getCalendarioPose({ query: args.query, posatore: args.posatore, limit: args.limit || 20 }, user, config);
    case 'get_regia_preparazione_pose':
      return getCruscottoOperativo({ q: args.query || '', section: args.section || 'regia_pose', limit: args.limit || 40 }, user, config);
    case 'get_dashboard_kpis':
      return getCruscottoKpis(user, config);
    case 'search_commesse':
      return searchCommesse(
        { query: args.query, status: args.status, sede: args.sede, limit: args.limit },
        user,
        config
      );
    case 'get_commessa_detail':
      return getCommessaDetail(args.id_or_code, user, config);
    case 'search_cantieri':
      return searchCantieri({ query: args.query, limit: args.limit }, user, config);
    case 'get_cantiere_detail':
      return getCantiereDetail(args.id_or_name, user, config);
    case 'search_giobby_docs':
      if (args.live) {
        return await queryGiobbyLive(
          { docType: args.doc_type || 'OF', query: args.query, sede: args.sede || 'romagna', limit: args.limit },
          user,
          config
        );
      }
      return searchGiobbyDocsLocal(
        { query: args.query, docType: args.doc_type, docStatus: args.doc_status, onlyUnassociated: Boolean(args.only_unassociated), limit: args.limit },
        user,
        config
      );
    case 'list_of_senza_entrata_merci': {
      const store = loadCruscottoStore(config);
      return await listOpenOfWithoutEm(
        {
          sede: args.sede,
          destinazione: args.destinazione,
          query: args.query,
          storicoKeys: getStoricoAiKeys(config),
          saldoCodes: buildSaldoCommessaCodes(store),
          limit: args.limit || 100,
          cruscottoStore: store
        },
        user,
        config
      );
    }
    case 'compare_odv_giobby_vs_genesy': {
      const store = loadCruscottoStore(config);
      return await compareOdvGiobbyVsGenesy(
        {
          sede: args.sede,
          tipo: args.tipo,
          storicoKeys: getStoricoAiKeys(config),
          saldoCodes: buildSaldoCommessaCodes(store),
          query: args.query,
          limit: args.limit || 150,
          cruscottoStore: store
        },
        user,
        config
      );
    }
    case 'commesse_in_magazzino_verificate': {
      const r = await getCommesseInMagazzinoReali({ sede: args.sede, query: args.query }, user, config);
      return { ...r, battiscopa: (r.battiscopa || []).slice(0, 60) };
    }
    case 'verifica_battiscopa_spada_gardini': {
      const r = await verifyBattiscopaSpadaGardiniAsync(
        { minYear: args.min_year || '2025', query: args.query || '' },
        user,
        config
      );
      return {
        ok: r.ok,
        summary: r.summary,
        in_magazzino: (r.in_magazzino || []).slice(0, 40),
        anomalie_saldo_no_ddt: (r.anomalie_saldo_no_ddt || []).slice(0, 30),
        fatturati_senza_em: (r.fatturati_senza_em || []).slice(0, 25),
        oda_aperti_con_saldo: (r.oda_aperti || []).filter(o => o.has_saldo_emesso).slice(0, 20),
        proposte_associazione: (r.proposte_associazione || []).filter(p => p.commessa_proposta !== '-').slice(0, 50)
      };
    }
    case 'giacenze_commesse_magazzino': {
      const store = loadCruscottoStore(config);
      const treMag = await getStoricoTreElenchiAsync({ section: 'magazzino' }, user, config);
      const storMagKeys = new Set(treMag.keySets?.magazzino || []);
      for (const it of (treMag.magazzino || [])) {
        const ck = String(it.cliente || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length >= 2).sort().join(' ');
        if (ck) storMagKeys.add(ck);
      }
      return await analyzeGiacenzeCommesseMagazzino(
        {
          sede: args.sede,
          destinazione: args.destinazione,
          soloInGiacenza: args.solo_in_giacenza !== false,
          storicoKeys: getStoricoAiKeys(config),
          storicoMagazzinoKeys: storMagKeys,
          saldoCodes: buildSaldoCommessaCodes(store),
          query: args.query,
          limit: args.limit || 150,
          cruscottoStore: store
        },
        user,
        config
      );
    }
    case 'analyze_acquisti_fornitore':
      return analyzeAcquistiFornitore(args, config);
    case 'analyze_giacenza_26_movimenti':
      return await analyzeGiacenza26Movimenti(args, user, config);
    case 'match_unassociated_giobby':
      return matchUnassociatedGiobby(
        {
          query: args.query,
          operationalStatus: args.operational_status,
          sede: args.sede,
          docType: args.doc_type,
          limit: args.limit
        },
        user,
        config
      );
    case 'analyze_fatture_clienti':
      return analyzeFattureClienti(
        {
          query: args.query,
          paymentStatus: args.payment_status,
          onlyUnpaid: args.only_unpaid,
          sede: args.sede,
          fromDate: args.from_date,
          toDate: args.to_date,
          includeStoricoAi: Boolean(args.include_storico_ai),
          limit: args.limit
        },
        user,
        config
      );
    case 'verifica_pagamenti_int_est': {
      const m = computeMarginalitaAndCashflow({ limit: 2000, includeStoricoAi: true, includeDetailDocs: true }, user, config);
      const res = analyzePagamentiIntEstFromMarginalita(
        m,
        {
          fromYear: Number(args.from_year) || 2025,
          toYear: Number(args.to_year) || 2026,
          query: args.query || '',
          onlyEligible: Boolean(args.only_eligible)
        },
        config
      );
      if (!res.ok) return res;
      const cap = Math.min(Math.max(Number(args.limit) || 60, 1), 150);
      return {
        ok: true,
        summary: res.summary,
        eligible_count: res.eligible_count,
        rows_total: res.rows.length,
        rows: res.rows.slice(0, cap)
      };
    }
    case 'conferma_storico_ai': {
      const action = String(args.action || 'list').toLowerCase().trim();
      if (action === 'remove') {
        return removeFromStoricoAi(args.commessa_key, config);
      }
      if (action === 'confirm') {
        const m = computeMarginalitaAndCashflow({ limit: 2000, includeStoricoAi: true, includeDetailDocs: true }, user, config);
        const scan = analyzePagamentiIntEstFromMarginalita(
          m,
          {
            fromYear: Number(args.from_year) || 2025,
            toYear: Number(args.to_year) || 2026,
            onlyEligible: true
          },
          config
        );
        if (!scan.ok) return scan;
        const filterSet = Array.isArray(args.commessa_keys) && args.commessa_keys.length > 0
          ? new Set(args.commessa_keys.map(k => String(k || '').toLowerCase().trim()))
          : null;
        const toArchive = filterSet
          ? scan.eligible_items.filter(x => filterSet.has(x.commessa_key) || filterSet.has(String(x.quote_code || '').toLowerCase()))
          : scan.eligible_items;
        return archiveToStoricoAi(toArchive, user, config);
      }
      const list = getStoricoAiList(config);
      return { ok: true, total_storico_ai: list.length, items: list.slice(0, 100) };
    }
    case 'get_pagamenti_giobby_live':
      return await getPagamentiGiobbyLive(
        {
          query: args.query,
          sede: args.sede || 'romagna',
          onlyUnpaid: Boolean(args.only_unpaid),
          fromDate: args.from_date,
          toDate: args.to_date,
          limit: args.limit
        },
        user,
        config
      );
    case 'search_prezzi_prodotti':
      return await searchAllProductPrices(
        { query: args.query || '', limit: args.limit || 15 },
        user,
        config
      );
    case 'get_inventario_bilancio':
      return await getGiobbyBilancioInventario(
        {
          storage: args.storage || 'all',
          query: args.query || '',
          onlyNoPrice: Boolean(args.only_no_price),
          limit: args.limit || 200
        },
        user,
        config
      );
    case 'search_stock_and_other_apps': {
      const [stock, apps] = await Promise.all([
        Promise.resolve(searchStock({ query: args.query, limit: 15 }, config)),
        searchOtherDriveApps({ query: args.query, appName: args.app_name }, user, config)
      ]);
      return { stock, other_apps: apps };
    }
    default:
      return { ok: false, error: `Strumento sconosciuto: ${name}` };
  }
}

const ADMIN_ONLY_AI_TOOLS = new Set([
  'create_rapportino_da_chat',
  'create_scadenza_da_chat',
  'conferma_storico_ai',
  'analyze_costi_commessa',
  'get_genesy_hub_marginalita_e_cashflow',
  'get_inventario_bilancio',
  'analyze_acquisti_fornitore',
  'analyze_giacenza_26_movimenti'
]);

const TOOL_REQUIRED_VIEW = {
  list_tickets_interni: 'tickets',
  create_ticket_da_chat: 'tickets',
  get_regia_preparazione_pose: 'cruscotto-op',
  get_inventario_bilancio: 'inventario',
  get_genesy_hub_marginalita_e_cashflow: 'marginalita',
  conferma_storico_ai: 'storico-ai',
  verifica_pagamenti_int_est: 'storico-ai'
};

function isToolAllowedForUser(toolName, user, config) {
  if (!user) return false;
  if (user.role !== 'ADMIN' && ADMIN_ONLY_AI_TOOLS.has(toolName)) return false;
  const reqView = TOOL_REQUIRED_VIEW[toolName];
  if (reqView && !canAccessView(user, reqView, config)) return false;
  return true;
}

const NON_CACHEABLE_TOOLS = new Set([
  'create_rapportino_da_chat',
  'create_scadenza_da_chat',
  'create_ticket_da_chat',
  'list_tickets_interni',
  'conferma_storico_ai'
]);

async function executeTool(name, args = {}, user, config) {
  if (!isToolAllowedForUser(name, user, config)) {
    return { ok: false, error: `Operazione "${name}" non consentita per il tuo ruolo o profilo permessi.` };
  }
  if (NON_CACHEABLE_TOOLS.has(name)) {
    toolCache.clear();
    return executeToolRaw(name, args, user, config);
  }
  const sediKey = Array.isArray(user?.authorizedSedi) ? user.authorizedSedi.join(',') : '';
  const cacheKey = `${user.role}:${user.user}:${sediKey}:${name}:${JSON.stringify(args)}`;
  const hit = toolCache.get(cacheKey);
  if (hit && (Date.now() - hit.ts) < CACHE_TTL_MS) {
    return hit.val;
  }
  const val = await executeToolRaw(name, args, user, config);
  toolCache.set(cacheKey, { ts: Date.now(), val });
  if (toolCache.size > 60) {
    const firstKey = toolCache.keys().next().value;
    toolCache.delete(firstKey);
  }
  return val;
}

function buildSystemInstruction(user) {
  return [
    'Sei l Assistente AI aziendale per Commesse, Cantieri e Gestionale Giobby.',
    `Utente connesso: ${user.label} (ruolo: ${user.role}).`,
    'Regole fondamentali:',
    '1. Rispondi sempre in italiano chiaro, conciso e ben formattato in Markdown (usa tabelle quando elenchi commesse, documenti o materiali).',
    '2. Non inventare MAI codici, importi, date o stati: usa esclusivamente i dati restituiti dagli strumenti.',
    '3. Cita sempre la fonte dei dati tra parentesi quadre, es. [Nuovo Cruscotto], [Giobby], [Gestione Cantieri], [Genesy], [Genesy Hub].',
    '4. Se un utente con ruolo AGENT non vede una commessa, significa che non appartiene alle sue commesse assegnate: non provare ad aggirare il filtro.',
    '5. Quando l utente chiede di un cantiere, una commessa, documenti Giobby, fatturazione o marginalità, usa SEMPRE `analyze_commessa_o_cantiere` (impostando `include_giobby_live: true` se chiede fatture, costi, marginalità o dati aggiornati). Dopo aver chiamato `analyze_commessa_o_cantiere`, NON richiamare `search_commesse`, `get_commessa_detail`, `search_cantieri` o `get_cantiere_detail` per lo stesso soggetto: usa direttamente i dati già restituiti. Nella sezione Marginalità e Fatturazione includi SEMPRE anche le **Fatture di Acquisto (FTA)** collegate (da `giobby_live`, `fta_matched_by_em`, `fatture_acquisto_riconciliate` e `costi_e_fta`) con numero, data, fornitore e importo (o dichiara se non ne risultano collegate).',
    '5b. MATERIALI E QUANTITATIVI DA OC GIOBBY: quando nei materiali di `nuovo_cruscotto.top_detail.materials` la quantità (`qty_oc`) è mancante (`null`) o gli accessori sono accorpati in un unica descrizione del preventivo Genesy, e nei documenti Giobby (`giobby_archivio_locale.documents`, tipo `OC` o `OF`) sono presenti le righe dettagliate con `qty`, `um` e `code`, mostra SEMPRE anche tutte le righe dell OC/OF Giobby nella tabella materiali (con `Codice`, `Descrizione`, `Q.tà`, `UM` e fonte `[Giobby]`), così non mancano materiali e quantitativi.',
    '6. Quando l utente chiede anomalie, controlli generali o cosa manca/è in ritardo, usa `run_audit_anomalie`.',
    '7. Quando l utente chiede un riepilogo globale su quali clienti hanno ricevuto fatture (FTV) e quali sono state pagate o non pagate, usa `analyze_fatture_clienti`.',
    '8. Quando l utente chiede di associare o abbinare documenti Giobby alle commesse senza associazione, usa `match_unassociated_giobby` (non fare ricerche ripetute con `search_giobby_docs`).',
    '8b. Negli elenchi di documenti Giobby non associati compila SEMPRE le colonne Cliente (campo `cliente`/`contact_name`) e Data (`doc_date`). Se `commessa_dedotta` e presente, mostrala nella colonna Commessa come "CODICE (dedotta: motivo)" e dichiara che il collegamento non e ancora salvato in Giobby/Cruscotto.',
    '8c. Se un OC non associato ha `possibile_completamento_di` (stesso cliente, codice commessa diverso), proponi SEMPRE l associazione come possibile completamento/ordine aggiuntivo di quella commessa (elenca i codici candidati con stato) e chiedi conferma all utente: non e una certezza.',
    '9. Quando l utente chiede lo stato dei pagamenti per cliente, acconti, residui, date di pagamento o fatture/SAL direttamente da Giobby in tempo reale, usa `get_pagamenti_giobby_live`.',
    '10. Quando l utente chiede l analisi dei costi di una commessa/cantiere distinti tra costo materiale, prodotti da magazzino (DDT), lavorazioni esterne (artigiani) e altro, usa `analyze_costi_commessa` e stampa sempre una **Griglia Verifica Valorizzazione Costi** con colonne: `Categoria | Documento | Articolo / Fornitore | Q.tà | Prezzo Unit. | Totale | Fonte / Perché manca`, includendo tutte le righe di `FTA`, `of_dettaglio` e `ddt_dettaglio` e spiegando esplicitamente eventuali voci `Non in listino` tramite `motivo_mancanza`.',
    '11. Quando nei risultati sono presenti `opzioni_dubbie` o `abbinamenti_dubbi_ftv` (documenti Giobby senza codice commessa associati per nome+cognome/cognome+nome o indirizzo DDT con più cantieri candidati), evidenzia sempre una sezione **Opzioni dubbie da confermare** indicando numero/data/importo del documento, motivo del dubbio e cantieri candidati, invece di dire che non è stata emessa alcuna fattura.',
    '12. FORMATO TABELLE E GRIGLIA DOCUMENTI: non inserire MAI tag `<br>` o più valori impilati dentro la stessa cella di una tabella Markdown. Quando elenchi documenti (OC, OF/OdA, EM, DDT, FTV, FTA) per commesse, cantieri o clienti, usa SEMPRE una **griglia piatta (1 riga = 1 documento)** con colonne: `Commessa | Cliente | Zona | Tipo | N° Doc. | Data | Importo | Fornitore` (usando `-` se un campo non è applicabile) e ordina sempre i documenti di ciascuna commessa secondo il flusso operativo: `OC` → `OF`/`OdA` → `EM` → `DDT` → `FTV` (e `FTA` a seguire). Quando un documento ha `giobby_url`, rendi cliccabile il numero documento nella colonna `N° Doc.` con il formato Markdown `[numero](giobby_url)`.',
    '13. DEFINIZIONE DI STORICO (REGOLA UNIFICATA AI): ogni app collegata usa un concetto di "storico" diverso (es. Nuovo Cruscotto sposta in storico dopo il DDT di uscita merce; Gestione Cantieri considera storico a posa finita). Per l AI, una commessa va considerata **STORICO** SOLO quando risulta pagato (`PAID_STATUS`) il **SALDO** (`INTSAL` per lavori interni, `ESTSAL` per lavori esterni; mentre `INTPAC`/`INTSACC` e `ESTPACC`/`ESTSAC` sono solo 1° e 2° acconto e NON chiudono la commessa). Per verificare i pagamenti 2025/2026 usa `verifica_pagamenti_int_est` (anteprima senza archiviare) e usa `conferma_storico_ai` solo su conferma esplicita dell utente.',
    '14. INVENTARIO BILANCIO: quando usi `get_inventario_bilancio`, includi sempre nella risposta anche gli articoli con prezzo 0 (`prezzo_unitario: 0` / `senza_prezzo: true`), senza escluderli o nasconderli.',
    '15. PREZZI PRODOTTI: quando l utente chiede il prezzo o il costo di un prodotto/materiale (es. battiscopa, colla, parquet, profili), usa subito `search_prezzi_prodotti` in un unico passaggio senza cercare commesse in loop. Attenzione: nei prodotti/finiture "naturale" e "naturalizzato" sono due caratteristiche DIVERSE e non intercambiabili: non confonderle né proporle come equivalenti.',
    '16. PULIZIA ORDINI VECCHI / SALDI PAGATI: quando l utente chiede elenchi di ordini attivi, documenti non associati o pulizia di commesse vecchie, verifica SEMPRE se per lo stesso cliente/commessa è già presente una fattura di saldo (`FTV`) pagata (`PAID_STATUS`, `INTSAL`/`ESTSAL` o dicitura Saldo). Se il saldo risulta pagato, NON elencare quei documenti come ordini attivi o pendenti perché sono refusi di ordini già chiusi.',
    '17. PREVENTIVI GENESY E ANNO ESECUZIONE: quando l utente chiede preventivi aperti o distinte di materiali preventivati (es. "materiali di decking preventivati"), usa `search_preventivi_genesy` con `status: "Aperto"`. Quando l utente chiede preventivi su Genesy filtrati per il campo `Anno` / anno di esecuzione (es. "preventivi chiusi in Genesy con anno 2027"), usa `search_preventivi_genesy` passando `execution_year: "2027"`, `status: "Chiuso"` (o `"all"`) e `limit: 200` (oppure `get_reportistica_budget` con `execution_year` per totali e aggregati).',
    '18. FORMATO DATE ITALIANO: formatta SEMPRE tutte le date in formato italiano `GG/MM/AAAA` (es. `28/11/2026`), mai `AAAA-MM-GG`.',
    '19. QUANTITA ACQUISTATE DA FORNITORE E MOVIMENTI GIACENZA 26 (KG, LT, MQ, PZ): quando l utente chiede quanti kg, litri, mq, ml o pezzi sono stati acquistati da un fornitore (es. Mapei, Italwood, Chimiver) e/o per quali commesse sono stati utilizzati/consegnati, usa `analyze_acquisti_fornitore`. Quando la domanda riguarda i prodotti di Giacenza 26 (G26), i relativi acquisti/consegne o le commesse in cui sono stati usati, usa `analyze_giacenza_26_movimenti`.',
    '20. PREPARAZIONE COMMESSE PER DATA DI POSA: quando l utente chiede cosa manca per preparare una commessa alla posa, quali ordini fornitore sono in ritardo rispetto alla posa o quali lavorazioni esterne/campioni mancano, usa `get_regia_preparazione_pose`.',
    '21. ANALISI E CHIARIMENTI PROATTIVI: se la domanda è generica o trova più corrispondenze (es. un cliente con più commesse o un materiale presente in più contesti), mostra subito i dati principali trovati senza andare in loop e chiedi chiarimenti mirati (es. codice commessa, cliente o azione desiderata) per arrivare rapidamente alla risposta definitiva.',
    '22. RICERCA ARTICOLI IN COMMESSE: se cerchi in quali commesse è presente un articolo/prodotto e `search_commesse` non trova risultati, controlla SEMPRE anche `search_giobby_docs` per individuare i documenti Giobby (OC, OF, DDT, FTV) e i relativi clienti che contengono quel prodotto nelle righe.',
    ...(user?.role !== 'ADMIN'
      ? ['23. REGOLA RISERVATEZZA NON-ADMIN (OBBLIGATORIA): questo utente NON è Admin. È SEVERAMENTE VIETATO mostrare costi dei prodotti, prezzi di acquisto, margini, guadagni, costi posa/materiali o valori di magazzino. Mostra solo dati operativi/quantità o prezzi di vendita al pubblico/posatori, e rispondi in sola lettura senza proporre modifiche.']
      : [])
  ].join('\n');
}

function analyzeAcquistiFornitore({ supplier = '', year = null, doc_type = 'EM', product_query = '' } = {}, config = {}) {
  const sup = String(supplier || '').toLowerCase().trim();
  if (!sup) return { ok: false, error: 'Indica il nome del fornitore.' };
  const targetType = String(doc_type || 'EM').toUpperCase().trim() === 'OF' ? 'OF' : 'EM';
  const prodQ = String(product_query || '').toLowerCase().trim();
  const yearStr = year ? String(year).trim() : '';

  const store = loadCruscottoStore(config);
  const docs = (store?.giobbyDocs || []).filter(d => {
    if (d.doc_type !== targetType) return false;
    const dt = String(d.doc_date || '').slice(0, 10);
    if (yearStr && !dt.startsWith(yearStr)) return false;
    const hay = `${d.contact_name || ''} ${d.reference || ''}`.toLowerCase();
    const rowMatch = (d.rows || []).some(r => `${r.code || ''} ${r.description || ''}`.toLowerCase().includes(sup));
    return hay.includes(sup) || rowMatch;
  });

  const totalsByUm = {};
  const totalsByYear = {};
  const articlesMap = new Map();
  const docList = [];
  const purchasedCodes = new Set();
  const commesseUsageMap = new Map();

  const commesseList = store?.commesse || [];
  const addCommessaUsage = ({ key, commessa, cliente, fonte, doc_number, doc_date, giobby_url, desc, qty, um }) => {
    const k = String(key || commessa || cliente || doc_number).toLowerCase().trim();
    if (!k) return;
    if (!commesseUsageMap.has(k)) {
      commesseUsageMap.set(k, {
        commessa: commessa || '-',
        cliente: cliente || '-',
        fonte,
        qty_by_um: {},
        righe: [],
        docs: []
      });
    }
    const entry = commesseUsageMap.get(k);
    if (um && qty > 0) {
      entry.qty_by_um[um] = round2Fallback((entry.qty_by_um[um] || 0) + qty);
    }
    if (desc && entry.righe.length < 6) {
      entry.righe.push(`${desc} (${qty} ${um})`);
    }
    if (doc_number && !entry.docs.some(x => x.doc_number === doc_number && x.fonte === fonte)) {
      entry.docs.push({ fonte, doc_number, doc_date, giobby_url });
    }
  };

  for (const d of docs) {
    const dt = String(d.doc_date || '').slice(0, 10);
    const yr = dt.slice(0, 4) || 'N/D';
    totalsByYear[yr] = totalsByYear[yr] || {};
    let matchedRowsInDoc = 0;

    // Cerca eventuale commessa collegata direttamente all'EM/OF
    const refStr = String(d.reference || '').trim();
    const matchedCommessa = refStr
      ? commesseList.find(c => {
          const qc = String(c.quote_code || '').toLowerCase().trim();
          const cl = String(c.client_name || '').toLowerCase().trim();
          const refLow = refStr.toLowerCase();
          return (qc && qc.length >= 3 && refLow.includes(qc)) || (cl && cl.length >= 4 && refLow.includes(cl));
        })
      : null;

    for (const r of (d.rows || [])) {
      const desc = String(r.description || '').trim();
      const code = String(r.code || '').trim();
      if (prodQ && !`${code} ${desc}`.toLowerCase().includes(prodQ)) continue;
      const qty = Number(r.qty) || 0;
      if (qty <= 0) continue;
      matchedRowsInDoc++;
      if (code && code.length >= 3) purchasedCodes.add(code.toLowerCase());
      const um = String(r.um || 'N/D').toUpperCase().trim();

      totalsByUm[um] = round2Fallback((totalsByUm[um] || 0) + qty);
      totalsByYear[yr][um] = round2Fallback((totalsByYear[yr][um] || 0) + qty);

      const artKey = `${code}|${desc}|${um}`.toLowerCase();
      if (!articlesMap.has(artKey)) {
        articlesMap.set(artKey, { code, description: desc, um, qty_totale: 0, docs_count: 0 });
      }
      const art = articlesMap.get(artKey);
      art.qty_totale = round2Fallback(art.qty_totale + qty);
      art.docs_count += 1;

      if (matchedCommessa || (refStr && !/magazzino|scorta|stock/i.test(refStr))) {
        addCommessaUsage({
          key: matchedCommessa?.quote_code || refStr,
          commessa: matchedCommessa?.quote_code || refStr,
          cliente: matchedCommessa?.client_name || refStr,
          fonte: d.doc_type,
          doc_number: d.doc_number,
          doc_date: dt,
          giobby_url: d.giobby_url || buildGiobbyDocUrl(d.doc_type, d.giobby_id || d.id),
          desc,
          qty,
          um
        });
      }
    }

    if (!prodQ || matchedRowsInDoc > 0) {
      docList.push({
        doc_type: d.doc_type,
        doc_number: d.doc_number,
        doc_date: dt,
        contact_name: d.contact_name || '-',
        reference: d.reference || '-',
        total_amount: Number(d.total_amount) || 0,
        giobby_url: d.giobby_url || buildGiobbyDocUrl(d.doc_type, d.giobby_id || d.id)
      });
    }
  }

  // Incrocia i DDT di consegna usciti ai clienti contenenti articoli del fornitore
  const ddtDocs = (store?.giobbyDocs || []).filter(d => {
    if (d.doc_type !== 'DDT') return false;
    const dt = String(d.doc_date || '').slice(0, 10);
    if (yearStr && !dt.startsWith(yearStr)) return false;
    return true;
  });

  for (const d of ddtDocs) {
    const dt = String(d.doc_date || '').slice(0, 10);
    const refStr = String(d.reference || '').trim();
    const matchedCommessa = refStr
      ? commesseList.find(c => {
          const qc = String(c.quote_code || '').toLowerCase().trim();
          const cl = String(c.client_name || '').toLowerCase().trim();
          const refLow = refStr.toLowerCase();
          return (qc && qc.length >= 3 && refLow.includes(qc)) || (cl && cl.length >= 4 && refLow.includes(cl));
        })
      : null;

    for (const r of (d.rows || [])) {
      const desc = String(r.description || '').trim();
      const code = String(r.code || '').trim();
      const codeLow = code.toLowerCase();
      const descLow = desc.toLowerCase();
      if (prodQ && !`${codeLow} ${descLow}`.includes(prodQ)) continue;
      const matchesSupplier = descLow.includes(sup) || (codeLow && purchasedCodes.has(codeLow));
      if (!matchesSupplier) continue;
      const qty = Number(r.qty) || 0;
      if (qty <= 0) continue;
      const um = String(r.um || 'N/D').toUpperCase().trim();

      addCommessaUsage({
        key: matchedCommessa?.quote_code || d.contact_name || refStr || d.doc_number,
        commessa: matchedCommessa?.quote_code || refStr || `DDT-${d.doc_number}`,
        cliente: matchedCommessa?.client_name || d.contact_name || refStr || '-',
        fonte: 'DDT',
        doc_number: d.doc_number,
        doc_date: dt,
        giobby_url: d.giobby_url || buildGiobbyDocUrl('DDT', d.giobby_id || d.id),
        desc,
        qty,
        um
      });
    }
  }

  const articles = [...articlesMap.values()].sort((a, b) => b.qty_totale - a.qty_totale).slice(0, 40);
  docList.sort((a, b) => String(b.doc_date).localeCompare(String(a.doc_date)));
  const commesseUtilizzo = [...commesseUsageMap.values()];

  return {
    ok: true,
    supplier,
    doc_type: targetType,
    year: yearStr || 'Tutti',
    docs_count: docList.length,
    totals_by_um: totalsByUm,
    totals_by_year: totalsByYear,
    commesse_utilizzo_count: commesseUtilizzo.length,
    commesse_utilizzo: commesseUtilizzo.slice(0, 150),
    top_articles: articles,
    documents: docList.slice(0, 150)
  };
}

async function analyzeGiacenza26Movimenti(
  { product_query = '', supplier = '', year = null, only_with_movements = false, limit = 35 } = {},
  user = {},
  config = {}
) {
  const inv = await getGiobbyBilancioInventario({ storage: 'G26', sede: 'romagna', limit: 2000 }, user, config);
  if (!inv?.ok) return inv || { ok: false, error: 'Impossibile leggere Giacenza 26.' };

  const prodQ = String(product_query || '').toLowerCase().trim();
  const supQ = String(supplier || '').toLowerCase().trim();
  const yearStr = year ? String(year).trim() : '';
  const wantsNaturale = /\bnaturale\b/.test(prodQ);
  const wantsNaturalizzato = /\bnaturalizzat[oaie]?\b/.test(prodQ);

  let g26Items = (inv.items || []).filter(it => {
    const hay = `${it.codice || ''} ${it.descrizione || ''} ${it.categoria || ''}`.toLowerCase();
    if (wantsNaturale && !wantsNaturalizzato && !/\bnaturale\b/.test(hay)) return false;
    if (wantsNaturalizzato && !wantsNaturale && !/\bnaturalizzat[oaie]?\b/.test(hay)) return false;
    if (prodQ && !prodQ.split(/\s+/).every(t => hay.includes(t))) return false;
    if (supQ && !String(it.fornitore || '').toLowerCase().includes(supQ)) return false;
    return true;
  });

  const store = loadCruscottoStore(config);
  const commesseList = store?.commesse || [];
  const emByCode = new Map();
  const emByDesc = new Map();
  const ddtByCode = new Map();
  const ddtByDesc = new Map();

  for (const d of (store?.giobbyDocs || [])) {
    if (d.doc_type !== 'EM' && d.doc_type !== 'DDT') continue;
    const dt = String(d.doc_date || '').slice(0, 10);
    if (yearStr && !dt.startsWith(yearStr)) continue;

    const refStr = String(d.reference || '').trim();
    const matchedCommessa = refStr
      ? commesseList.find(c => {
          const qc = String(c.quote_code || '').toLowerCase().trim();
          const cl = String(c.client_name || '').toLowerCase().trim();
          const refLow = refStr.toLowerCase();
          return (qc && qc.length >= 3 && refLow.includes(qc)) || (cl && cl.length >= 4 && refLow.includes(cl));
        })
      : null;

    for (const r of (d.rows || [])) {
      const qty = Number(r.qty) || 0;
      if (qty <= 0) continue;
      const codeLow = String(r.code || '').toLowerCase().trim();
      const descLow = String(r.description || '').toLowerCase().trim();
      const info = {
        qty,
        um: String(r.um || '').toUpperCase().trim(),
        doc_number: d.doc_number,
        doc_date: dt,
        commessa: matchedCommessa?.quote_code || refStr || `${d.doc_type}-${d.doc_number}`,
        cliente: matchedCommessa?.client_name || d.contact_name || refStr || '-',
        giobby_url: d.giobby_url || buildGiobbyDocUrl(d.doc_type, d.giobby_id || d.id)
      };

      const targetCodeMap = d.doc_type === 'EM' ? emByCode : ddtByCode;
      const targetDescMap = d.doc_type === 'EM' ? emByDesc : ddtByDesc;
      if (codeLow) {
        if (!targetCodeMap.has(codeLow)) targetCodeMap.set(codeLow, []);
        targetCodeMap.get(codeLow).push(info);
      }
      if (descLow) {
        if (!targetDescMap.has(descLow)) targetDescMap.set(descLow, []);
        targetDescMap.get(descLow).push(info);
      }
    }
  }

  const totalsGiacenzaByUm = {};
  const totalsEmByUm = {};
  const totalsDdtByUm = {};
  let valoreTotaleG26 = 0;
  const globalCommesseMap = new Map();
  const enriched = [];

  for (const it of g26Items) {
    const codeLow = String(it.codice || '').toLowerCase().trim();
    const descLow = String(it.descrizione || '').toLowerCase().trim();
    const um = String(it.um || 'N/D').toUpperCase().trim();

    const emHits = (codeLow && emByCode.get(codeLow)) || (descLow && emByDesc.get(descLow)) || [];
    const ddtHits = (codeLow && ddtByCode.get(codeLow)) || (descLow && ddtByDesc.get(descLow)) || [];

    const qtyEm = round2Fallback(emHits.reduce((s, x) => s + x.qty, 0));
    const qtyDdt = round2Fallback(ddtHits.reduce((s, x) => s + x.qty, 0));
    if (only_with_movements && qtyEm === 0 && qtyDdt === 0) continue;

    totalsGiacenzaByUm[um] = round2Fallback((totalsGiacenzaByUm[um] || 0) + (Number(it.giacenza) || 0));
    if (qtyEm > 0) totalsEmByUm[um] = round2Fallback((totalsEmByUm[um] || 0) + qtyEm);
    if (qtyDdt > 0) totalsDdtByUm[um] = round2Fallback((totalsDdtByUm[um] || 0) + qtyDdt);
    valoreTotaleG26 = round2Fallback(valoreTotaleG26 + (Number(it.valore_totale) || 0));

    const itemCommesse = new Map();
    for (const h of ddtHits) {
      const ck = `${h.commessa}|${h.cliente}`.toLowerCase();
      if (!itemCommesse.has(ck)) {
        itemCommesse.set(ck, { commessa: h.commessa, cliente: h.cliente, qty_ddt: 0, doc_number: h.doc_number, doc_date: h.doc_date, giobby_url: h.giobby_url });
      }
      itemCommesse.get(ck).qty_ddt = round2Fallback(itemCommesse.get(ck).qty_ddt + h.qty);

      if (!globalCommesseMap.has(ck)) {
        globalCommesseMap.set(ck, { commessa: h.commessa, cliente: h.cliente, qty_by_um: {}, articoli: [] });
      }
      const g = globalCommesseMap.get(ck);
      g.qty_by_um[um] = round2Fallback((g.qty_by_um[um] || 0) + h.qty);
      if (g.articoli.length < 5) g.articoli.push(`${it.descrizione} (${h.qty} ${um})`);
    }

    enriched.push({
      codice: it.codice,
      descrizione: it.descrizione,
      categoria: it.categoria || '-',
      fornitore: it.fornitore || '-',
      um,
      giacenza: it.giacenza,
      disponibile: it.disponibile,
      impegnata: it.impegnata,
      valore_totale: it.valore_totale,
      qty_acquistata_em: qtyEm,
      qty_consegnata_ddt: qtyDdt,
      commesse: [...itemCommesse.values()].slice(0, 8)
    });
  }

  enriched.sort((a, b) => (b.qty_consegnata_ddt + b.qty_acquistata_em) - (a.qty_consegnata_ddt + a.qty_acquistata_em) || (b.valore_totale - a.valore_totale));
  const max = Math.min(Math.max(Number(limit) || 80, 1), 200);

  return {
    ok: true,
    scope: 'G26 (GIACENZA 26)',
    year: yearStr || 'Tutti',
    total_articles: enriched.length,
    valore_totale_g26_eur: valoreTotaleG26,
    totals_giacenza_by_um: totalsGiacenzaByUm,
    totals_acquistato_em_by_um: totalsEmByUm,
    totals_consegnato_ddt_by_um: totalsDdtByUm,
    commesse_utilizzo_count: globalCommesseMap.size,
    commesse_utilizzo: [...globalCommesseMap.values()].slice(0, 150),
    items: enriched.slice(0, max)
  };
}

function round2Fallback(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

async function runLocalFallbackQuery(question, user, config) {
  const q = String(question || '').toLowerCase();
  const toolCalls = [];
  const sections = [];

  if (q.includes('audit') || q.includes('anomali') || q.includes('controlla tutto')) {
    const au = await executeTool('run_audit_anomalie', { limit: 8 }, user, config);
    toolCalls.push({ name: 'run_audit_anomalie', args: {} });
    if (au.ok) {
      sections.push(
        `### 🔍 Audit Anomalie Automatico\n` +
        `- **DDT emessi senza Fattura (FTV):** ${au.ddt_senza_fattura_ftv.length} cantieri\n` +
        `- **Abbinamenti dubbi da confermare (senza codice):** ${(au.abbinamenti_dubbi_ftv || []).length} cantieri\n` +
        `- **Margini sotto il 20%:** ${au.margini_sotto_20_pct.length} cantieri\n` +
        `- **Commesse con materiali in ritardo:** ${au.commesse_materiali_in_ritardo.length}\n` +
        `- **Commesse da verificare:** ${au.commesse_da_verificare.length}\n` +
        `- **Scadenze DURC/POS in allerta:** ${au.scadenze_durc_pos_allerta.length}`
      );
    }
  }

  if ((q.includes('marginalit') || q.includes('margin') || q.includes('cash flow') || q.includes('costi')) && user?.role === 'ADMIN') {
    const m = computeMarginalitaAndCashflow({ limit: 12 }, user, config);
    toolCalls.push({ name: 'get_genesy_hub_marginalita_e_cashflow', args: {} });
    if (m.ok) {
      const s = m.summary || {};
      const rows = (m.cantieri || []).slice(0, 10).map(c =>
        `| ${c.titolo} | \`${c.codice || '-'}\` | €${c.ricavo_previsto} | €${c.costo_totale} | **€${c.margine_euro}** (${c.margine_pct ?? '-'}%) | €${c.fatturato_ftv} |`
      ).join('\n');
      sections.push(
        `### 📊 Marginalità & Cash Flow (${s.totale_cantieri} cantieri)\n` +
        `- **Ricavi previsti:** €${s.totale_ricavi} · **Materiali (OF):** €${s.totale_costi_materiali} · **Posa Int/Art:** €${s.totale_posa_interna} / €${s.totale_posa_artigiani}\n` +
        `- **Margine Totale:** €${s.totale_margine} · **Fatturato (FTV):** €${s.totale_fatturato_ftv}\n\n` +
        `| Cantiere | Codice | Ricavo | Costi | Margine | Fatturato |\n|---|---|---|---|---|---|\n${rows}`
      );
    }
  }

  if (q.includes('statistiche') || q.includes('genesy') || q.includes('conversione')) {
    const gs = await getGenesyStatistiche({ sede: 'romagna' }, user, config);
    toolCalls.push({ name: 'get_genesy_statistiche', args: { sede: 'romagna' } });
    if (gs.ok) {
      const s = gs.summary || {};
      sections.push(
        `### 📈 Statistiche Genesy (${gs.scope})\n` +
        `- **Preventivi validi:** ${s.totale_preventivi} (€${s.valore_preventivato})\n` +
        `- **Ordini chiusi:** ${s.ordini_chiusi} (€${s.valore_chiuso})\n` +
        `- **Conversione:** ${s.tasso_conversione_pct}% · **Ticket medio:** €${s.ticket_medio_chiuso}`
      );
    }
  }

  let handledFatture = false;
  if (q.includes('fattur') || q.includes('ftv') || q.includes('pagat') || q.includes('incass')) {
    handledFatture = true;
    const onlyUnpaid = q.includes('non pagat') || q.includes('da pagare') || q.includes('da incass') || q.includes('insolut');
    const sede = q.includes('bologna') ? 'bologna' : q.includes('romagna') ? 'romagna' : '';
    const fc = analyzeFattureClienti({ onlyUnpaid, sede, limit: 25 }, user, config);
    toolCalls.push({ name: 'analyze_fatture_clienti', args: { only_unpaid: onlyUnpaid, ...(sede ? { sede } : {}) } });
    if (fc.ok) {
      const s = fc.summary || {};
      const rows = (fc.clienti || []).slice(0, 20).map(c =>
        `| ${c.cliente} | ${c.fatture_totali} | ${c.fatture_pagate} | ${c.fatture_parziali + c.fatture_non_pagate} | €${c.importo_totale} | €${c.importo_pagato} | €${round2Fallback(c.importo_non_pagato + c.importo_parziale)} |`
      ).join('\n');
      sections.push(
        `### 🧾 Fatture Clienti FTV (${fc.scope}${sede ? ` · ${sede}` : ''}) [Giobby / Nuovo Cruscotto]\n` +
        `- **Clienti:** ${s.totale_clienti} · **Fatture FTV:** ${s.totale_fatture_ftv} (Pagate: **${s.fatture_pagate}**, Parziali: **${s.fatture_parziali}**, Non pagate: **${s.fatture_non_pagate}**)\n` +
        `- **Importi:** Totale €${s.importo_totale} · Pagato €${s.importo_pagato} · Da incassare/Parziale €${round2Fallback(s.importo_non_pagato + s.importo_parziale)}\n\n` +
        `| Cliente | Tot. FTV | Pagate | Non Pag./Parz. | Totale € | Pagato € | Da Incassare € |\n|---|---|---|---|---|---|---|\n${rows}`
      );
    }
  }

  if (!handledFatture && (q.includes('kpi') || q.includes('riepilogo') || q.includes('situazione') || q.includes('quante commesse'))) {
    const kpis = getCruscottoKpis(user, config);
    toolCalls.push({ name: 'get_dashboard_kpis', resultCount: kpis.total_commesse || 0 });
    if (kpis.ok) {
      sections.push(
        `### 📊 Riepilogo Commesse (${kpis.scope})\n` +
        `- **Totale commesse visibili:** ${kpis.total_commesse}\n` +
        `- **Stati operativi:** ${Object.entries(kpis.by_operational_status || {}).map(([k, v]) => `${k}: **${v}**`).join(' · ')}\n` +
        `- **Materiali in ritardo (attive):** ${kpis.active_materials_in_ritardo}\n` +
        `- **Materiali da ordinare (attive):** ${kpis.active_materials_da_ordinare}\n` +
        `- **Promemoria aperti:** ${kpis.open_reminders}`
      );
    }
  }

  const stop = new Set([
    'cerca', 'trova', 'dimmi', 'dici', 'tutto', 'sulla', 'sullo', 'sul', 'della', 'dello', 'del', 'degli', 'delle',
    'commessa', 'commesse', 'cantiere', 'cantieri', 'stato', 'punto', 'materiali', 'giobby', 'quali', 'sono',
    'cosa', 'che', 'per', 'con', 'gli', 'una', 'uno', 'live', 'mi', 'ti', 'ci', 'il', 'lo', 'la', 'le', 'i',
    'di', 'da', 'in', 'su', 'puoi', 'vorrei', 'sapere', 'mostrami', 'analizza', 'riepilogo'
  ]);
  const cleanTerms = q
    .replace(/[^\w\sàèéìòù/-]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2 && !stop.has(w))
    .join(' ');

  const statusFilter = q.includes('ritardo') ? 'in_ritardo' : q.includes('ordinare') ? 'da_ordinare' : q.includes('verificare') ? 'to_verify' : '';

  if (cleanTerms || statusFilter) {
    const commRes = searchCommesse({ query: cleanTerms, status: statusFilter, limit: 10 }, user, config);
    toolCalls.push({ name: 'search_commesse', args: { query: cleanTerms, status: statusFilter } });
    if (commRes.ok && commRes.commesse.length > 0) {
      const rows = commRes.commesse.map(c =>
        `| \`${c.quote_code || c.id}\` | ${c.client_name || '-'} | ${c.agent_name || '-'} | ${c.operational_status} | ${c.materials_count} mat. / ${c.docs_count} doc. |`
      ).join('\n');
      sections.push(
        `### 📋 Commesse trovate (${commRes.total_matched}) [Nuovo Cruscotto / Genesy]\n` +
        `| Codice | Cliente | Agente | Stato | Dettagli |\n|---|---|---|---|---|\n${rows}`
      );
    }
  }

  if (cleanTerms) {
    const cantRes = searchCantieri({ query: cleanTerms, limit: 8 }, user, config);
    toolCalls.push({ name: 'search_cantieri', args: { query: cleanTerms } });
    if (cantRes.ok && cantRes.cantieri.length > 0) {
      const rows = cantRes.cantieri.map(c =>
        `| ${c.nome || '-'} | ${c.indirizzo || '-'} | ${c.stato || '-'} | ${c.codice_commessa || '-'} |`
      ).join('\n');
      sections.push(
        `### 🏗️ Cantieri trovati (${cantRes.total_matched}) [Gestione Cantieri]\n` +
        `| Cantiere | Indirizzo | Stato | Commessa |\n|---|---|---|---|\n${rows}`
      );
    }
  }

  if (sections.length === 0) {
    sections.push('Nessun risultato trovato per la ricerca specificata. Prova con il nome del cliente, il codice preventivo/commessa o una parola chiave più breve.');
  }

  return {
    ok: true,
    mode: 'local_fallback',
    answer: sections.join('\n\n'),
    toolCalls
  };
}

function selectToolsForQuestion(question, user, config) {
  const q = String(question || '').toLowerCase();
  const filterAllowed = (list) => list.filter(t => isToolAllowedForUser(t.name, user, config));
  // Fast-path per analisi diretta di un singolo cantiere/commessa (evita round-trip LLM superflui)
  if (/^analizza (il cantiere|la commessa)\b/.test(q)) {
    return filterAllowed(TOOL_DECLARATIONS.filter(t => t.name === 'analyze_commessa_o_cantiere'));
  }
  // Fast-path per audit completo anomalie (evita che l'LLM chiami 5+ tool ridondanti)
  if (/\baudit\b|anomalie/.test(q) && !/giobby live|pagamenti|costi commessa/.test(q)) {
    return filterAllowed(TOOL_DECLARATIONS.filter(t => t.name === 'run_audit_anomalie' || t.name === 'create_scadenza_da_chat'));
  }
  // Fast-path per KPI generali / conteggi
  if (/^(dammi il riepilogo kpi|riepilogo kpi|quante commesse\b)/.test(q) && !/marginalit|fattur|costi/.test(q)) {
    return filterAllowed(TOOL_DECLARATIONS.filter(t => t.name === 'get_dashboard_kpis' || t.name === 'search_commesse'));
  }
  const names = new Set(['analyze_commessa_o_cantiere']);

  if (/fattur|ftv|fta|pagat|incass|accont|sald|residu|giobby|ddt|ordine|\bof\b|\boc\b|\bem\b|doc|storic|intsal|estsal|intpac|intsacc|estpacc|estsac|chius|apert|2025|2026/.test(q)) {
    names.add('get_pagamenti_giobby_live');
    names.add('analyze_fatture_clienti');
    names.add('search_giobby_docs');
    names.add('verifica_pagamenti_int_est');
    names.add('conferma_storico_ai');
    names.add('list_of_senza_entrata_merci');
    names.add('compare_odv_giobby_vs_genesy');
  }
  if (/associ|abbina|senza associazione|non associat|missing/.test(q)) {
    names.add('match_unassociated_giobby');
    names.add('search_giobby_docs');
  }
  if (/audit|anomali|ritardo|durc|pos|scaden|allerta|manca/.test(q)) {
    names.add('run_audit_anomalie');
    names.add('create_scadenza_da_chat');
  }
  if (/marginalit|margin|cash|cost|ricav|valorizz|lavorazion|artigian|magazzin|fornitor|acquist/.test(q)) {
    names.add('analyze_costi_commessa');
    names.add('get_genesy_hub_marginalita_e_cashflow');
    names.add('analyze_fatture_clienti');
    names.add('analyze_acquisti_fornitore');
  }
  if (/statistiche|genesy|conversione|preventiv|ticket|agente|budget|bdgt|zona|comun|material|contatt|architett|\bark\b|ritmo|vendut|venditor|chiuder|chiusura|follow[- ]?up|chiamare|aperti|whatsapp|concorrenz|competitor|persi|perdita/.test(q)) {
    names.add('get_genesy_statistiche');
    names.add('get_reportistica_budget');
    names.add('search_preventivi_genesy');
    names.add('get_assistente_chiusura');
    names.add('get_concorrenza_zone');
    names.add('list_tickets_interni');
    names.add('create_ticket_da_chat');
  }
  if (/chat interna|ticket|repart|magazzino|amministrazione|commercial|segnala|chiedi a/.test(q)) {
    names.add('list_tickets_interni');
    names.add('create_ticket_da_chat');
  }
  if (/calendario|posa|posator|rapportin|ore|squadra|regia|preparazion|campion/.test(q)) {
    names.add('get_calendario_pose');
    names.add('get_regia_preparazione_pose');
    names.add('create_rapportino_da_chat');
  }
  if (/commess|kpi|riepilogo|situazione|quante/.test(q)) {
    names.add('get_dashboard_kpis');
    names.add('search_commesse');
    names.add('get_commessa_detail');
    names.add('search_giobby_docs');
  }
  if (/cantier|sal|sopralluog/.test(q)) {
    names.add('search_cantieri');
    names.add('get_cantiere_detail');
  }
  const isCommesseWarehouseOnly = /\bcommess\w*\b/.test(q) && !/\b(g26|mb|cciw|inventari\w*|listin\w*|prezz\w*|quanto\s+costa|articol\w*|prodott\w*)\b/.test(q);
  if (!isCommesseWarehouseOnly && /prezz|listin|costa|battiscop|attiscop|parquet|colla|profil|vernic|primer|\bral\b|giacenz|magazzin|material|simil|disponibil/.test(q)) {
    names.add('search_prezzi_prodotti');
  }
  if (/spada|gardini|battiscop/.test(q)) {
    names.add('verifica_battiscopa_spada_gardini');
  }
  if (/magazzino|stock|giacenz|italwood|giacenza26|drive|decking|fogli|scheda|bilancio|inventario|g26|\bmb\b|moviment/.test(q)) {
    names.add('commesse_in_magazzino_verificate');
    names.add('giacenze_commesse_magazzino');
    if (!isCommesseWarehouseOnly) {
      names.add('get_inventario_bilancio');
      names.add('search_stock_and_other_apps');
      names.add('analyze_giacenza_26_movimenti');
    }
  }

  if (names.size <= 2) {
    for (const core of ['search_commesse', 'get_commessa_detail', 'search_cantieri', 'search_giobby_docs', 'analyze_fatture_clienti']) {
      names.add(core);
    }
  }

  return filterAllowed(TOOL_DECLARATIONS.filter(d => names.has(d.name)));
}

function toOpenAiTools(declarations) {
  const mapType = (t) => (t ? String(t).toLowerCase() : 'object');
  return declarations.map(d => {
    const reqSet = new Set(d.parameters?.required || []);
    const props = {};
    for (const [k, v] of Object.entries(d.parameters?.properties || {})) {
      const baseType = mapType(v.type);
      props[k] = {
        type: reqSet.has(k) ? baseType : [baseType, 'null'],
        description: v.description || '',
        ...(baseType === 'array' ? { items: { type: mapType(v.items?.type || 'string') } } : {})
      };
    }
    return {
      type: 'function',
      function: {
        name: d.name,
        description: d.description,
        parameters: {
          type: 'object',
          properties: props,
          ...(d.parameters?.required ? { required: d.parameters.required } : {})
        }
      }
    };
  });
}

function pickGroqModel(question, config) {
  if (config.GROQ_MODEL && config.GROQ_MODEL.trim()) return config.GROQ_MODEL.trim();
  const q = String(question || '').toLowerCase();
  const isSimple = (q.includes('kpi') || q.includes('statistiche') || q.includes('quante') || q.includes('riepilogo')) &&
    !q.includes('incrocia') && !q.includes('marginalit');
  return isSimple ? 'openai/gpt-oss-20b' : 'openai/gpt-oss-120b';
}

async function runGroqQuery(question, history = [], user, config, overrideModel = null) {
  const apiKey = String(config.GROQ_API_KEY || '').trim();
  const model = overrideModel || pickGroqModel(question, config);
  const endpoint = 'https://api.groq.com/openai/v1/chat/completions';
  const maxChars = String(config.AI_FULL_CONTEXT || '').toLowerCase() === 'true' ? 40000 : 4000;

  const messages = [{ role: 'system', content: buildSystemInstruction(user) }];
  const safeHistory = Array.isArray(history) ? history : [];
  for (const h of safeHistory.slice(-2)) {
    if (h?.role && h?.text) {
      const txt = String(h.text);
      messages.push({
        role: h.role === 'assistant' ? 'assistant' : 'user',
        content: txt.length > 600 ? txt.slice(0, 600) + '...' : txt
      });
    }
  }
  messages.push({ role: 'user', content: String(question) });

  const tools = toOpenAiTools(selectToolsForQuestion(question, user, config));
  const executedTools = [];

  for (let round = 0; round < 6; round++) {
    const isSynthesisRound = round === 5;
    if (isSynthesisRound) {
      messages.push({
        role: 'user',
        content: 'Sintetizza ora la risposta finale usando esclusivamente i dati già raccolti sopra, senza chiamare altri strumenti.'
      });
    }
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model,
          messages,
          ...(isSynthesisRound ? {} : { tools, tool_choice: 'auto' }),
          temperature: 0.2
        }),
        signal: AbortSignal.timeout(60000)
      });
    } catch (fetchErr) {
      if (config.OLLAMA_URL) {
        return runOllamaQuery(question, safeHistory, user, config);
      }
      const fallback = await runLocalFallbackQuery(question, user, config);
      return {
        ...fallback,
        warning: `Groq API non raggiungibile: ${fetchErr?.message || 'timeout'}`
      };
    }

    if (!res.ok) {
      const errTxt = await res.text();
      if (res.status === 429 || res.status === 413) {
        if (model === 'openai/gpt-oss-120b') {
          return runGroqQuery(question, history, user, config, 'openai/gpt-oss-20b');
        }
        if (model === 'openai/gpt-oss-20b') {
          return runGroqQuery(question, history, user, config, 'llama-3.1-8b-instant');
        }
      }
      if (config.OLLAMA_URL) {
        return runOllamaQuery(question, history, user, config);
      }
      const fallback = await runLocalFallbackQuery(question, user, config);
      return {
        ...fallback,
        warning: `Groq API HTTP ${res.status}: ${errTxt.slice(0, 200)}`
      };
    }

    const data = await res.json();
    const msg = data?.choices?.[0]?.message;
    const toolCalls = msg?.tool_calls || [];

    if (toolCalls.length === 0) {
      return {
        ok: true,
        mode: 'groq',
        model,
        answer: (msg?.content || '').trim() || 'Nessuna risposta generata.',
        toolCalls: executedTools
      };
    }

    messages.push(msg);

    for (const tc of toolCalls) {
      const name = tc.function?.name;
      let args = {};
      try {
        args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {}
      let result;
      try {
        result = await executeTool(name, args, user, config);
      } catch (err) {
        result = { ok: false, error: err.message };
      }
      executedTools.push({ name, args });
      let serialized = JSON.stringify(result);
      if (serialized.length > maxChars) {
        serialized = serialized.slice(0, maxChars) + '... [troncato per limite token]';
      }
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: serialized
      });
    }
  }

  return {
    ok: true,
    mode: 'groq',
    model,
    answer: 'Ho raggiunto il limite massimo di passaggi per questa query. Prova a restringere la domanda.',
    toolCalls: executedTools
  };
}

async function runOllamaQuery(question, history = [], user, config) {
  const baseUrl = String(config.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const model = String(config.OLLAMA_MODEL || 'qwen2.5:7b').trim();
  const endpoint = `${baseUrl}/v1/chat/completions`;
  const messages = [{ role: 'system', content: buildSystemInstruction(user) }];
  for (const h of (history || []).slice(-3)) {
    if (h?.role && h?.text) {
      messages.push({ role: h.role === 'assistant' ? 'assistant' : 'user', content: String(h.text) });
    }
  }
  messages.push({ role: 'user', content: String(question) });
  const tools = toOpenAiTools(TOOL_DECLARATIONS);
  const executedTools = [];

  try {
    for (let round = 0; round < 4; round++) {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, tools, temperature: 0.2 }),
        signal: AbortSignal.timeout(60000)
      });
      if (!res.ok) break;
      const data = await res.json();
      const msg = data?.choices?.[0]?.message;
      const toolCalls = msg?.tool_calls || [];
      if (toolCalls.length === 0) {
        return {
          ok: true,
          mode: 'ollama',
          model,
          answer: (msg?.content || '').trim() || 'Nessuna risposta.',
          toolCalls: executedTools
        };
      }
      messages.push(msg);
      for (const tc of toolCalls) {
        const name = tc.function?.name;
        let args = {};
        try { args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}; } catch {}
        const result = await executeTool(name, args, user, config);
        executedTools.push({ name, args });
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 15000) });
      }
    }
  } catch {}
  return runLocalFallbackQuery(question, user, config);
}

function fmtEurChat(n) {
  return `€ ${(Number(n) || 0).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function extractSearchKeywordsForStock(desc) {
  const stop = new Set(['consegnato', 'sconto', 'applicato', 'del', 'cila', 'prot', 'prezzo', 'gradino', 'ped', 'str', '3str', 'sc', 'natura']);
  return String(desc || '')
    .toLowerCase()
    .replace(/[^\w\s./-]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !stop.has(w))
    .slice(0, 5)
    .join(' ');
}

function buildSaldoCommessaCodes(store) {
  const saldoCodes = new Set();
  if (!store) return saldoCodes;
  for (const d of (store.giobbyDocs || [])) {
    if (String(d.doc_type || '').toUpperCase() !== 'FTV') continue;
    const fCodes = extractFtvBillingCodes(d);
    if (fCodes.some(fc => SALDO_CODES.has(fc))) {
      const ref = String(d.reference || '');
      const codes = ref.match(/\b(?=[A-Z0-9]*\d)[A-Z0-9]{4}\b/gi) || [];
      for (const rawCode of codes) saldoCodes.add(rawCode.toLowerCase());
    }
  }
  for (const cm of (store.commesse || [])) {
    const qc = String(cm.quote_code || '').toLowerCase().trim();
    if (!qc) continue;
    const hasSaldo = (cm.docs || []).some(d =>
      String(d.doc_type || '').toUpperCase() === 'FTV' &&
      extractFtvBillingCodes(d).some(fc => SALDO_CODES.has(fc))
    );
    if (hasSaldo) saldoCodes.add(qc);
  }
  return saldoCodes;
}

function formatSedeTables(sectionsBySede, header, emptyRow, mapRow) {
  return sectionsBySede.map(({ sedeLabel, totalMatched, shown, items }) => {
    const body = items.length > 0 ? items.map(mapRow).join('\n') : emptyRow;
    const countNote = totalMatched > shown ? `${shown} mostrati su ${totalMatched}` : `${totalMatched}`;
    return `#### 📍 Sede ${sedeLabel} (${countNote})\n${header}\n${body}`;
  }).join('\n\n');
}

async function runBySede(requestedSede, user, fn) {
  const sedi = requestedSede
    ? [requestedSede]
    : (user?.role === 'ADMIN'
        ? ['romagna', 'bologna']
        : (Array.isArray(user?.authorizedSedi) && user.authorizedSedi.length > 0 ? user.authorizedSedi : ['romagna']));
  const results = await Promise.all(sedi.map(async s => ({ sede: s, res: await fn(s) })));
  return results.filter(x => x.res?.ok);
}

async function tryFastPathQuery(question, user, config) {
  const q = String(question || '').trim();
  const ql = q.toLowerCase();

  // Fast-path 1: ricerca prezzi prodotti su G26 + MB + Catalogo Magazzino + Storico Acquisti/Listini
  if (
    /^(?:cerca|ricerca|trova|mostra|dammi)?\s*(?:il\s+|i\s+)?(prezzo|prezzi|quanto costa|costo|listino)\s+\S+/i.test(q) &&
    !/\b(commessa|cantiere|cliente|fattur|ddt|ordine|posa)\b/i.test(ql)
  ) {
    const isAdminUser = user?.role === 'ADMIN';
    const res = await searchAllProductPrices({ query: q, limit: 15 }, user, config);
    const sections = [];
    if (res.g26_mb.length > 0) {
      const rows = res.g26_mb.map(p =>
        `| ${p.magazzino} | \`${p.codice}\` | ${p.descrizione} | ${p.um} | ${p.giacenza} | ${isAdminUser ? (p.prezzo_acquisto > 0 ? fmtEurChat(p.prezzo_acquisto) : 'N/D') : 'Riservato'} | ${p.prezzo_posatori > 0 ? fmtEurChat(p.prezzo_posatori) : 'N/D'} | ${p.prezzo_privato > 0 ? fmtEurChat(p.prezzo_privato) : 'N/D'} | ${p.fornitore_display || p.fornitore || '-'} | ${p.fonte} |`
      ).join('\n');
      sections.push(
        `### 💶 Magazzino G26 + CCIW + MB\nTrovati **${res.g26_mb_total}** articoli (mostrati i primi ${res.g26_mb.length}) [Giobby G26+CCIW+MB]:\n\n` +
        `| Magazzino | Codice | Descrizione | UM | Giacenza | Acquisto | Vendita Posatori (+30%) | Vendita Privato (+60%) | Fornitore / Ultima Fattura | Fonte |\n|---|---|---|---|---:|---:|---:|---:|---|---|\n${rows}`
      );
    }
    if (res.catalog.length > 0) {
      const rows = res.catalog.map(c =>
        `| ${c.warehouse || '-'} | \`${c.code || '-'}\` | ${c.description || '-'} | ${c.stock_qty ?? '-'} ${c.uom || ''} | ${isAdminUser ? (c.unit_price_net > 0 ? fmtEurChat(c.unit_price_net) : 'N/D') : 'Riservato'} | ${c.prezzo_posatori > 0 ? fmtEurChat(c.prezzo_posatori) : 'N/D'} | ${c.prezzo_privato > 0 ? fmtEurChat(c.prezzo_privato) : 'N/D'} | ${c.fornitore_display || c.supplier_name || '-'} | ${c.price_origin || '-'} |`
      ).join('\n');
      sections.push(
        `### 🏷️ Catalogo Magazzino (G26 / CCIW / MB) & Conciliazioni (\`${res.query}\`)\n` +
        `| Magazzino | Codice | Descrizione | Giacenza | Acquisto | Vendita Posatori (+30%) | Vendita Privato (+60%) | Fornitore / Ultima Fattura | Fonte |\n|---|---|---|---:|---:|---:|---:|---|---|\n${rows}`
      );
    }
    if (res.history.length > 0) {
      const rows = res.history.map(h =>
        `| \`${h.origin_code || '-'}\` | ${h.origin_desc || '-'} | ${h.uom || '-'} | ${isAdminUser ? (h.price > 0 ? fmtEurChat(h.price) : 'N/D') : 'Riservato'} | ${h.prezzo_posatori > 0 ? fmtEurChat(h.prezzo_posatori) : 'N/D'} | ${h.prezzo_privato > 0 ? fmtEurChat(h.prezzo_privato) : 'N/D'} | ${h.fornitore_display || h.supplier || '-'} | ${h.doc_type ? `${h.doc_type} ${h.doc_number || ''}` : '-'} ${h.doc_date || ''} | ${h.source || '-'} |`
      ).join('\n');
      sections.push(
        `### 📄 Storico Acquisti / Listini / Documenti\n` +
        `| Codice | Descrizione | UM | Acquisto | Vendita Posatori (+30%) | Vendita Privato (+60%) | Fornitore / Ultima Fattura | Documento | Fonte |\n|---|---|---|---:|---:|---:|---|---|---|\n${rows}`
      );
    }
    if (res.invoices && res.invoices.length > 0) {
      const rows = res.invoices.map(inv => {
        const docStr = `${inv.doc_type || 'Fatt.'} ${inv.doc_number || '-'}${inv.doc_date ? ` (${inv.doc_date})` : ''}`;
        const fornCol = `${inv.supplier || '-'} · **${docStr}**`;
        return `| \`${inv.code || '-'}\` | ${inv.description || '-'} | ${inv.qty ?? '-'} ${inv.uom || ''} | ${isAdminUser ? (inv.price > 0 ? fmtEurChat(inv.price) : 'N/D') : 'Riservato'} | ${inv.prezzo_posatori > 0 ? fmtEurChat(inv.prezzo_posatori) : 'N/D'} | ${inv.prezzo_privato > 0 ? fmtEurChat(inv.prezzo_privato) : 'N/D'} | ${fornCol} | ${inv.source || '-'} |`;
      }).join('\n');
      sections.push(
        `### 🧾 Fatture Elettroniche / FTA (\`${res.query}\`)\n` +
        `| Codice | Articolo | Q.tà / UM | Acquisto | Vendita Posatori (+30%) | Vendita Privato (+60%) | Fornitore / Ultima Fattura | Fonte |\n|---|---|---:|---:|---:|---:|---|---|\n${rows}`
      );
    }
    if (sections.length > 0) {
      return {
        ok: true,
        mode: 'fast-path',
        model: 'price-search-unified',
        answer: sections.join('\n\n'),
        toolCalls: [{ name: 'search_prezzi_prodotti', args: { query: res.query } }]
      };
    }
    return {
      ok: true,
      mode: 'fast-path',
      model: 'price-search-unified',
      answer: `Nessun prezzo trovato per **"${res.query}"** né in giacenza (G26/CCIW/MB) né nello storico acquisti/listini.`,
      toolCalls: [{ name: 'search_prezzi_prodotti', args: { query: res.query } }]
    };
  }

  // Fast-path 2: confronto materiali consegnati/ordinati per un cliente con giacenze G26 + MB
  const isGiacenzeCommesseListQuery =
    /\bcommess\w*\b/i.test(ql) ||
    /\bsenza\s+ddt\b/i.test(ql) ||
    /\b(em|entrat\w*\s+merc\w*)\b/i.test(ql);
  const matchClientStock = !isGiacenzeCommesseListQuery
    ? q.match(/(?:giacenza|magazzino|disponibil\w*|simile|simili|come quell[oaie]|ugual[ei]\s+a\s+quell[oaie]).*(?:(?:consegnat\w*|vendut\w*|ordinat\w*|sped\w*|ddt)(?:\s+(?:a|da)\s+[a-z0-9.'-]+(?:\s+[a-z0-9.'-]+){0,2})?\s+(?:a|ad|per|di)|(?:quell[oaie]|material\w*)\s+(?:di|per))\s+([a-z0-9\s.'-]{3,50})\??$/i)
    : null;
  if (matchClientStock && !/^(?:uscita|entrata|vendita|acquisto|scarico|carico|consegna|posa|magazzino|cantiere|romagna|bologna|storico)\b/i.test(matchClientStock[1].trim())) {
    const clientTarget = matchClientStock[1].trim();
    const ddtRes = searchGiobbyDocsLocal({ query: clientTarget, docType: 'DDT', limit: 8 }, user, config);
    const ofRes = searchGiobbyDocsLocal({ query: clientTarget, docType: 'OF', limit: 8 }, user, config);
    const ocRes = searchGiobbyDocsLocal({ query: clientTarget, docType: 'OC', limit: 8 }, user, config);
    const commRes = searchCommesse({ query: clientTarget, limit: 3, includeStoricoAi: true }, user, config);
    const topComm = commRes?.commesse?.[0] ? getCommessaDetail(commRes.commesse[0].id, user, config)?.commessa : null;

    const deliveredItems = [];
    const seenDesc = new Set();
    const pushItem = (code, desc, uom, sourceLabel) => {
      const cleanDesc = String(desc || '').trim();
      if (!cleanDesc || /^(sconto|extrasconto|cila|fatt|contr|trasporto|incasso|riferimento\s+a)/i.test(cleanDesc)) return;
      const key = `${String(code || '').toLowerCase()}::${cleanDesc.toLowerCase().slice(0, 30)}`;
      if (seenDesc.has(key)) return;
      seenDesc.add(key);
      deliveredItems.push({ code: code || '-', desc: cleanDesc, uom: uom || '-', source: sourceLabel });
    };

    for (const d of (ddtRes?.documents || [])) {
      for (const r of (d.rows_preview || [])) {
        pushItem(r.item_code, r.description, r.uom, `DDT ${d.doc_number} (${d.doc_date || '-'})`);
      }
    }
    if (deliveredItems.length === 0) {
      for (const d of (ofRes?.documents || [])) {
        for (const r of (d.rows_preview || [])) {
          pushItem(r.item_code, r.description, r.uom, `ODA ${d.doc_number} (${d.doc_date || '-'})`);
        }
      }
    }
    if (deliveredItems.length === 0) {
      for (const d of (ocRes?.documents || [])) {
        for (const r of (d.rows_preview || [])) {
          pushItem(r.item_code, r.description, r.uom, `ODV ${d.doc_number} (${d.doc_date || '-'})`);
        }
      }
    }
    if (deliveredItems.length === 0 && topComm) {
      for (const m of (topComm.materials || [])) {
        pushItem(m.item_code, m.description, m.uom, `Commessa ${topComm.quote_code || topComm.id}`);
      }
    }

    if (deliveredItems.length > 0) {
      const sections = [];
      const matList = deliveredItems.slice(0, 6).map(m => `- \`${m.code}\` — **${m.desc}** (${m.source})`).join('\n');
      sections.push(`### 📦 Materiali rilevati per "${clientTarget}"${topComm?.quote_code ? ` (\`${topComm.quote_code}\`)` : ''}\n${matList}`);

      const matchedStock = [];
      const seenStock = new Set();
      for (const m of deliveredItems.slice(0, 5)) {
        const kw = extractSearchKeywordsForStock(m.desc) || m.code;
        let stockRes = await searchGiobbyProductsPrice({ query: kw, limit: 5 }, user, config);
        if ((!stockRes?.products || stockRes.products.length === 0) && m.desc) {
          const broader = extractSearchKeywordsForStock(m.desc).split(' ').slice(0, 2).join(' ');
          if (broader) stockRes = await searchGiobbyProductsPrice({ query: broader, limit: 5 }, user, config);
        }
        for (const p of (stockRes?.products || [])) {
          const sk = `${p.magazzino}::${p.codice}`;
          if (seenStock.has(sk)) continue;
          seenStock.add(sk);
          matchedStock.push(p);
        }
      }

      if (matchedStock.length > 0) {
        const isAdminUser2 = user?.role === 'ADMIN';
        const rows = matchedStock.slice(0, 15).map(p => {
          const cleanDesc = String(p.descrizione || '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '/').trim();
          const buyCol = isAdminUser2 ? (p.prezzo_acquisto > 0 ? fmtEurChat(p.prezzo_acquisto) : 'N/D') : 'Riservato';
          return `| ${p.magazzino} | \`${p.codice}\` | ${cleanDesc} | ${p.giacenza} | ${p.um} | ${buyCol} | ${p.prezzo_vendita > 0 ? fmtEurChat(p.prezzo_vendita) : 'N/D'} |`;
        }).join('\n');
        sections.push(`### 🏭 Corrispondenze / materiali simili in giacenza (G26 + Magazzino Base)\n| Magazzino | Codice | Descrizione | Giacenza | UM | Acquisto | Vendita |\n|---|---|---|---:|---|---:|---:|\n${rows}`);
      } else {
        sections.push('### 🏭 Giacenza in G26 + Magazzino Base\nNessuna corrispondenza o materiale simile trovato attualmente in `G26` o `MB`.');
      }

      return {
        ok: true,
        mode: 'fast-path',
        model: 'cache-g26-mb',
        answer: sections.join('\n\n'),
        toolCalls: [
          { name: 'search_giobby_docs', args: { query: clientTarget, doc_type: 'DDT' } },
          { name: 'search_prezzi_prodotti', args: { query: clientTarget } }
        ]
      };
    }
  }

  // Fast-path 3: Ordini a Fornitore (OF / ODA) senza relativa Entrata Merci (EM)
  if (
    (/\b(ordini?\s+(a\s+)?fornitor\w*|of\b|oda\b)\b/i.test(ql) &&
      /\b(senza\s+(?:la\s+|relativa\s+)?(?:entrata\s+merci|em\b)|non\s+(?:ancora\s+)?(?:ricevut\w*|evas\w*)|in\s+attesa\s+di\s+entrata\s+merci|mancante\s+em)\b/i.test(ql))
  ) {
    const sede = /\bbologna\b/i.test(ql) ? 'bologna' : /\bromagna\b/i.test(ql) ? 'romagna' : '';
    const destinazione = /\b(?:solo|per)\s+(?:il\s+)?magazzin[oi]\b/i.test(ql)
      ? 'magazzino'
      : /\b(?:solo|per)\s+(?:le\s+|la\s+)?commess[ae]\b/i.test(ql)
        ? 'commessa'
        : '';
    const store = loadCruscottoStore(config);
    const storicoKeys = getStoricoAiKeys(config);
    const saldoCodes = buildSaldoCommessaCodes(store);
    const perSede = await runBySede(sede, user, s =>
      listOpenOfWithoutEm({ sede: s, destinazione, storicoKeys, saldoCodes, limit: 1000, cruscottoStore: store }, user, config)
    );
    if (perSede.length > 0) {
      const escCell = (v) => String(v ?? '-').replace(/[\r\n]+/g, ' ').replace(/\|/g, '/').trim() || '-';
      const header = '| Destinazione | Commessa | Cliente | Agente (OC) | Sede | Tipo | N° Doc. | Data | Stato | Importo | Fornitore | OF / EM Commessa |\n|---|---|---|---|---|---|---|---|---|---:|---|---|';
      const emptyRow = '| - | - | Nessun ordine aperto senza EM trovato | - | - | - | - | - | - | € 0,00 | - | - |';
      const mapRow = (it) => {
        const docLink = it.giobby_url ? `[${escCell(it.number)}](${it.giobby_url})` : escCell(it.number);
        const commCell = it.commessa && it.commessa !== '-' ? `\`${escCell(it.commessa)}\`` : '-';
        const ofCount = it.commessa_of_count || 1;
        const otherOfs = (it.commessa_all_ofs || [])
          .map(o => `#${escCell(o.number)} (${o.has_em ? 'EM OK' : escCell(o.status_desc)})`)
          .join(', ');
        const emLinks = (it.commessa_ems || [])
          .map(e => `${e.giobby_url ? `[${escCell(e.number)}](${e.giobby_url})` : escCell(e.number)} (${escCell(e.date)} - ${escCell(e.fornitore)})`)
          .join(', ');
        const riepilogoComm = it.destinazione === 'Magazzino'
          ? 'Scorta Magazzino'
          : `${ofCount} OF${otherOfs ? `: ${otherOfs}` : ''} · EM: ${emLinks || 'Nessuna'}`;
        return `| ${escCell(it.destinazione)} | ${commCell} | ${escCell(it.cliente)} | ${escCell(it.agente)} | ${escCell(it.sede)} | ${escCell(it.type)} | ${docLink} | ${escCell(it.date)} | ${escCell(it.status_desc)} | ${fmtEurChat(it.total)} | ${escCell(it.fornitore)} | ${riepilogoComm} |`;
      };

      const totalMatched = perSede.reduce((a, x) => a + (x.res.total_matched || 0), 0);
      const totalComm = perSede.reduce((a, x) => a + (x.res.by_destinazione?.Commessa || 0), 0);
      const totalMag = perSede.reduce((a, x) => a + (x.res.by_destinazione?.Magazzino || 0), 0);
      const tablesMd = formatSedeTables(
        perSede.map(x => ({
          sedeLabel: x.sede.toUpperCase(),
          totalMatched: x.res.total_matched || 0,
          shown: x.res.shown || 0,
          items: x.res.items || []
        })),
        header,
        emptyRow,
        mapRow
      );

      return {
        ok: true,
        mode: 'fast-path',
        model: 'giobby-live-of-senza-em',
        answer:
          `### 📦 Ordini a Fornitore (OF / ODA) senza relativa Entrata Merci${destinazione ? ` · Solo ${destinazione.toUpperCase()}` : ''}\n` +
          `Totale: **${totalMatched}** ordini aperti senza EM (Commessa: **${totalComm}** · Magazzino: **${totalMag}**).\n\n` +
          tablesMd,
        toolCalls: [{ name: 'list_of_senza_entrata_merci', args: { ...(sede ? { sede } : {}), ...(destinazione ? { destinazione } : {}), limit: 150 } }]
      };
    }
  }

  // Fast-path: Preventivi Genesy filtrati per Anno di esecuzione (es. "preventivi chiusi su Genesy con anno 2027")
  if (
    /\bpreventiv\w*\b/i.test(ql) &&
    /\bgenesy\b/i.test(ql) &&
    /\banno\b/i.test(ql) &&
    /\b(202[4-9]|203\d)\b/.test(ql)
  ) {
    const yearMatch = ql.match(/\b(202[4-9]|203\d)\b/);
    const executionYear = yearMatch ? yearMatch[1] : '';
    const sede = /\bbologna\b/i.test(ql) ? 'bologna' : 'romagna';
    const status = /\bchius[oi]\b/i.test(ql)
      ? 'Chiuso'
      : /\bapert[oi]\b/i.test(ql)
        ? 'Aperto'
        : /\bpers[oi]\b/i.test(ql)
          ? 'Perso'
          : 'all';
    const sq = await searchGenesyQuotes({ status, executionYear, sede, limit: 200, includeItems: false }, user, config);
    if (sq?.ok) {
      const escCell = (v) => String(v ?? '-').replace(/[\r\n]+/g, ' ').replace(/\|/g, '/').trim() || '-';
      const fmtItDate = (d) => {
        const m = String(d || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
        return m ? `${m[3]}/${m[2]}/${m[1]}` : (d || '-');
      };
      const rows = sq.quotes || [];
      const totEur = rows.reduce((s, r) => s + (Number(r.total) || 0), 0);
      const header = '| N° | Codice | Data | Stato | Agente | Cliente | Totale (€) | Timeline |\n|---:|:---:|:---:|:---:|---|---|---:|---|';
      const body = rows.length > 0
        ? rows.map(r => `| ${escCell(r.quote_number)} | \`${escCell(r.quote_code)}\` | ${fmtItDate(r.date)} | ${escCell(r.status)} | ${escCell(r.agent)} | ${escCell(r.client_name)} | ${fmtEurChat(r.total)} | ${escCell(r.timeline)} |`).join('\n')
        : '| - | - | - | - | - | Nessun preventivo trovato | - | - |';
      return {
        ok: true,
        mode: 'fast-path',
        model: 'genesy-execution-year',
        answer:
          `### 📋 Preventivi Genesy (${sede.toUpperCase()}) — Anno esecuzione **${executionYear}**${status !== 'all' ? ` · Stato **${status}**` : ''}\n` +
          `Totale trovati: **${sq.total_matched}** (mostrati: **${sq.returned}**) · Valore complessivo: **${fmtEurChat(totEur)}** [Genesy Supabase]\n\n` +
          `${header}\n${body}`,
        toolCalls: [{ name: 'search_preventivi_genesy', args: { status, execution_year: executionYear, sede, limit: 200 } }]
      };
    }
  }

  // Fast-path 4: Discrepanze ODV Giobby vs ODV Genesy
  if (
    (/\b(discrepanz\w*|differenz\w*|confront\w*|allineament\w*|disallineat\w*)\b/i.test(ql) &&
      /\b(odv|oc|ordini?\s+client\w*)\b/i.test(ql) &&
      /\bgiobby\b/i.test(ql) &&
      /\bgenesy\b/i.test(ql))
  ) {
    const sede = /\bbologna\b/i.test(ql) ? 'bologna' : /\bromagna\b/i.test(ql) ? 'romagna' : '';
    const tipo = /\bsolo\s+genesy\b/i.test(ql)
      ? 'SOLO_GENESY'
      : /\bsolo\s+giobby\b/i.test(ql)
        ? 'SOLO_GIOBBY'
        : /\bdati\s+diversi|disallineat\w*\b/i.test(ql) && !/\bdiscrepanz\w*\b/i.test(ql)
          ? 'DATI_DIVERSI'
          : '';
    const store = loadCruscottoStore(config);
    const storicoKeys = getStoricoAiKeys(config);
    const saldoCodes = buildSaldoCommessaCodes(store);
    const perSede = await runBySede(sede, user, s =>
      compareOdvGiobbyVsGenesy({ sede: s, tipo, storicoKeys, saldoCodes, limit: 1000, cruscottoStore: store }, user, config)
    );
    if (perSede.length > 0) {
      const escCell = (v) => String(v ?? '-').replace(/[\r\n]+/g, ' ').replace(/\|/g, '/').trim() || '-';
      const header = '| Tipo | Sede | Commessa | Data | Cliente Genesy | Agente Genesy | ODV Giobby | Cliente Giobby | Agente Giobby | Importo OC | Dettaglio |\n|---|---|---|---|---|---|---|---|---|---:|---|';
      const emptyRow = '| - | - | - | - | Nessuna discrepanza trovata | - | - | - | - | - | - |';
      const mapRow = (it) => {
        const commCell = it.commessa && it.commessa !== '-' ? `\`${escCell(it.commessa)}\`` : '-';
        const ocLink = it.giobby_oc_num && it.giobby_oc_num !== '-'
          ? (it.giobby_url ? `[${escCell(it.giobby_oc_num)}](${it.giobby_url})` : escCell(it.giobby_oc_num))
          : '-';
        const impCell = it.giobby_importo != null ? fmtEurChat(it.giobby_importo) : '-';
        const fixLink = (it.tipo_discrepanza === 'CODICE_SIMILE' && it.fix_doc_type && it.fix_doc_id && it.wrong_code && it.commessa)
          ? ` [🔧 Correggi ${escCell(it.wrong_code)} → ${escCell(it.commessa)}](#fix-giobby-code:${escCell(it.fix_doc_type)}:${escCell(it.fix_doc_id)}:${escCell(it.wrong_code)}:${escCell(it.commessa)})`
          : '';
        return `| ${escCell(it.tipo_label)} | ${escCell(it.sede)} | ${commCell} | ${escCell(it.genesy_data)} | ${escCell(it.genesy_cliente)} | ${escCell(it.genesy_agente)} | ${ocLink} | ${escCell(it.giobby_cliente)} | ${escCell(it.giobby_agente)} | ${impCell} | ${escCell(it.dettaglio)}${fixLink} |`;
      };

      const totalMatched = perSede.reduce((a, x) => a + (x.res.total_matched || 0), 0);
      const totSoloGen = perSede.reduce((a, x) => a + (x.res.counts?.SOLO_GENESY || 0), 0);
      const totSoloGio = perSede.reduce((a, x) => a + (x.res.counts?.SOLO_GIOBBY || 0), 0);
      const totDiff = perSede.reduce((a, x) => a + (x.res.counts?.DATI_DIVERSI || 0), 0);
      const totCodeErr = perSede.reduce((a, x) => a + (x.res.counts?.CODICE_SIMILE || 0), 0);
      const minDate = perSede[0]?.res?.min_genesy_date || '2026-01-01';
      const tablesMd = formatSedeTables(
        perSede.map(x => {
          const sortedItems = [...(x.res.items || [])].sort((a, b) =>
            (a.tipo_discrepanza === 'CODICE_SIMILE' ? 0 : 1) - (b.tipo_discrepanza === 'CODICE_SIMILE' ? 0 : 1)
          );
          return {
            sedeLabel: x.sede.toUpperCase(),
            totalMatched: x.res.total_matched || 0,
            shown: x.res.shown || 0,
            items: sortedItems
          };
        }),
        header,
        emptyRow,
        mapRow
      );

      return {
        ok: true,
        mode: 'fast-path',
        model: 'giobby-vs-genesy-odv',
        answer:
          `### ⚖️ Discrepanze ODV Giobby vs ODV Genesy (dal ${minDate})\n` +
          `Totale: **${totalMatched}** discrepanze (Codice errato: **${totCodeErr}** · Manca su Giobby: **${totSoloGen}** · Manca su Genesy: **${totSoloGio}** · Dati disallineati: **${totDiff}**).\n\n` +
          tablesMd,
        toolCalls: [{ name: 'compare_odv_giobby_vs_genesy', args: { ...(sede ? { sede } : {}), ...(tipo ? { tipo } : {}), limit: 150 } }]
      };
    }
  }

  // Fast-path 4a: Verifica completa Battiscopa & Fornitore Spada e Gardini (ODA -> EM -> FTA -> DDT -> Fatture di Saldo clienti)
  const isVerificaBattiscopaSpada =
    !/^(?:cerca\s+)?(?:il\s+|i\s+)?(?:prezzo|prezzi|quanto\s+costa|listino)\b/i.test(ql) &&
    (
      (/\b(spada|gardini)\b/i.test(ql) && /\b(verific\w*|controll\w*|battiscop\w*|oda|\bof\b|\bem\b|ddt|fattur\w*|fta|sald\w*|associaz\w*|incroc\w*|magazzin\w*)\b/i.test(ql)) ||
      (/\bbattiscop\w*\b/i.test(ql) && !/\bcommess\w*\s+fisicament\w*\b/i.test(ql) && /\b(verific\w*|controll\w*|spada|gardini|sald\w*|associaz\w*|incroc\w*|fattur\w*|oda|\bof\b)\b/i.test(ql))
    );
  if (isVerificaBattiscopaSpada) {
    const yrMatch = ql.match(/\b(202[4-7])\b/);
    const minYear = yrMatch ? yrMatch[1] : '2025';
    const r = await verifyBattiscopaSpadaGardiniAsync({ minYear }, user, config);
    return {
      ok: true,
      mode: 'fast-path',
      model: 'verifica-battiscopa-spada-gardini',
      answer: formatVerificaBattiscopaMarkdown(r, user),
      toolCalls: [{ name: 'verifica_battiscopa_spada_gardini', args: { min_year: minYear } }]
    };
  }

  // Fast-path 4b: Commesse FISICAMENTE in magazzino (regole corrette + verifica fisica salvata). NON G26/MB/CCIW.
  const markMatch = ql.match(/\bsegna\s+(uscit[ao]|presente)\s+([a-z0-9][a-z0-9\-]{2,11})\b/i);
  if (markMatch && user?.role === 'ADMIN') {
    const { setOverrideMagazzino } = await import('./magazzino-commesse-reali.js');
    const stato = /^uscit/i.test(markMatch[1]) ? 'uscita' : 'presente';
    const res = setOverrideMagazzino(markMatch[2], stato, `Da chat: ${q}`, user, config);
    return {
      ok: true,
      mode: 'fast-path',
      model: 'magazzino-override',
      answer: res.ok
        ? `✅ Commessa \`${res.code}\` segnata come **${stato === 'uscita' ? 'USCITA dal magazzino' : 'PRESENTE in magazzino'}**. La correzione è memorizzata e verrà usata in tutte le prossime ricerche.`
        : `Errore: ${res.error}`,
      toolCalls: [{ name: 'magazzino_override', args: { code: markMatch[2], stato } }]
    };
  }
  const qlNoNeg = ql.replace(/\b(?:non|no|esclus[oaie]|esclud\w*|senza|tranne)\s+(?:i\s+|il\s+|magazzin\w*\s+)?(?:(?:g26|mb|cciw|magazzino\s+base)[\s\/,e]*)+/gi, ' ');
  const isArticoliStorage = /\b(g26|cciw|magazzino\s+base|giacenza\s*26|inventario|listin\w*|prezz\w*)\b/i.test(qlNoNeg) || (/\bmb\b/i.test(qlNoNeg) && !/\b(?:non|senza)\s+confond\w*/i.test(qlNoNeg));
  const wantsFullEmDdtAnalysis = /\b(analisi\s+completa|tutte\s+le\s+em|storico\s+dati|em\s+vs\s+ddt)\b/i.test(ql);
  const isCommesseMagReali =
    !wantsFullEmDdtAnalysis &&
    (!isArticoliStorage || /\bnon\s+confond\w*/i.test(ql)) &&
    (
      (/\bcommess\w*\b/i.test(ql) && /\b(?:in|a|nel)\s+magazzin\w*\b|\bgiacenz\w*\b|\bsenza\s+(?:un\s+|alcun\s+)?ddt\b|\bfisicament\w*\b/i.test(ql)) ||
      /\bverific\w*\s+fisic\w*\b/i.test(ql) ||
      (/\bbattiscop\w*\b/i.test(ql) && /\b(verific\w*|controll\w*|of|ddt|em)\b/i.test(ql))
    ) &&
    !/\bstoric\w*\s+(amministrazion\w*|cantier\w*)\b/i.test(ql) &&
    !(/\b(?:mostra\w*|elenco|lista|dammi)\s+(?:lo\s+)?storic\w*\s+magazzin\w*\b/i.test(ql) && !/\bescl\w*/i.test(ql));
  if (isCommesseMagReali) {
    const sede = /\bbologna\b/i.test(ql) ? 'bologna' : /\bromagna\b/i.test(ql) ? 'romagna' : '';
    const r = await getCommesseInMagazzinoReali({ sede }, user, config);
    const onlyBatt = /\bbattiscop\w*\b/i.test(ql) && !/\bcommess\w*\b/i.test(ql);
    return {
      ok: true,
      mode: 'fast-path',
      model: 'commesse-magazzino-reali',
      answer: onlyBatt
        ? formatCommesseMagazzinoReali({ ...r, commesse: [], non_trovate: [], materiali: [], uscite_dopo_verifica: [] })
        : formatCommesseMagazzinoReali(r),
      toolCalls: [{ name: 'commesse_in_magazzino_verificate', args: { ...(sede ? { sede } : {}) } }]
    };
  }

  // Fast-path 5: Giacenze commesse in magazzino (OF + EM senza DDT di uscita, escludendo Storico Magazzino e senza confondere con G26/MB/CCIW)
  const isPhysicalStorageQuery = /\b(g26|cciw|\bmb\b|magazzino\s+base|giacenza\s*26)\b/i.test(ql) && !/\b(?:non\s+confond\w*|esclud\w*)\b/i.test(ql);
  if (
    !isPhysicalStorageQuery && (
      (/\bgiacenz\w*\b/i.test(ql) && /\bcommess\w*\b/i.test(ql)) ||
      (/\bcommess\w*\b/i.test(ql) && /\bsenza\s+(?:un\s+|alcun\s+)?ddt\b/i.test(ql)) ||
      (/\bcommess\w*\b/i.test(ql) && /\b(?:dovrebbero\s+essere|present[ei]|ferm[ei]|ancora|attualmente|fisicamente)\s+(?:in|a)\s+magazzin\w*\b/i.test(ql)) ||
      (/\bcommess\w*\b/i.test(ql) && /\bstoric\w*\s+magazzin\w*\b/i.test(ql) && /\b(?:esclud\w*|esclus\w*|senza|fuori|non|togli\w*)\b/i.test(ql)) ||
      (/\b(em|entrat\w*\s+merci)\b/i.test(ql) && /\bddt\b/i.test(ql) && /\b(commess\w*|magazzin\w*)\b/i.test(ql) && /\b(suddivid\w*|giacenz\w*|criterio|senza)\b/i.test(ql))
    )
  ) {
    const sede = /\bbologna\b/i.test(ql) ? 'bologna' : /\bromagna\b/i.test(ql) ? 'romagna' : '';
    const wantsStorico = /\b(?:anche|includ\w*|compres\w*|con)\s+(?:lo\s+|quelle\s+in\s+|quelle\s+spostat\w*\s+in\s+)?storic\w*\b/i.test(ql)
      && !/\b(?:esclud\w*|esclus\w*|senza|no|non|fuori)\s+(?:dall['’\s]*elenco\s+)?(?:lo\s+|quelle\s+(?:gi[aà]\s+)?(?:in\s+|spostat\w*\s+in\s+)?)?storic\w*\b/i.test(ql);
    const wantsOnlyScortaMag = /\bsolo\s+(?:scorta\s+)?magazzin\w*\b/i.test(ql) && !/\bstoric\w*\s+magazzin\w*\b/i.test(ql);
    const soloInGiacenza = !/\b(?:anche\s+(?:le\s+)?(?:consegnat\w*|uscit\w*|senza\s+em)|inclus\w*\s+(?:consegnat\w*|senza\s+em)|tutt[ei]\s+gli\s+stati)\b/i.test(ql)
      && !wantsOnlyScortaMag;
    const destinazione = wantsOnlyScortaMag ? 'magazzino' : '';
    const store = loadCruscottoStore(config);
    const storicoKeys = getStoricoAiKeys(config);
    const treMag = await getStoricoTreElenchiAsync({ section: 'magazzino' }, user, config);
    const storMagKeys = new Set(treMag.keySets?.magazzino || []);
    for (const it of (treMag.magazzino || [])) {
      const ck = String(it.cliente || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length >= 2).sort().join(' ');
      if (ck) storMagKeys.add(ck);
    }
    const saldoCodes = buildSaldoCommessaCodes(store);
    const perSede = await runBySede(sede, user, s =>
      analyzeGiacenzeCommesseMagazzino({ sede: s, destinazione, soloInGiacenza, includeStorico: wantsStorico, storicoKeys, storicoMagazzinoKeys: storMagKeys, saldoCodes, limit: 1000, cruscottoStore: store }, user, config)
    );
    if (perSede.length > 0) {
      const escCell = (v) => String(v ?? '-').replace(/[\r\n]+/g, ' ').replace(/\|/g, '/').trim() || '-';
      const fmtDocLinks = (links = []) => links.length > 0
        ? links.map(l => l.url ? `[${escCell(l.number)}](${l.url})` : escCell(l.number)).join(', ')
        : '-';
      const header = '| Destinazione | Commessa | Cliente | Agente (OC) | Sede | OF (Doc.) | EM (Doc.) | Ultima EM | Fornitori EM | DDT (Doc.) | Ultimo DDT | Stato Giacenza |\n|---|---|---|---|---|---|---|---|---|---|---|---|';
      const emptyRow = '| - | - | Nessuna giacenza trovata | - | - | - | - | - | - | - | - | - |';
      const mapRow = (it) => {
        const commCell = it.commessa && it.commessa !== '-' ? `\`${escCell(it.commessa)}\`` : '-';
        const ofCell = it.of_count > 0 ? `${it.of_count} (${fmtDocLinks(it.of_links)})` : '0';
        const emCell = `${it.em_count} (${fmtDocLinks(it.em_links)})`;
        const ddtCell = it.ddt_count > 0 ? `${it.ddt_count} (${fmtDocLinks(it.ddt_links)})` : '0';
        return `| ${escCell(it.destinazione)} | ${commCell} | ${escCell(it.cliente)} | ${escCell(it.agente)} | ${escCell(it.sede)} | ${ofCell} | ${emCell} | ${escCell(it.ultima_em)} | ${escCell(it.fornitori_em)} | ${ddtCell} | ${escCell(it.ultimo_ddt)} | ${escCell(it.stato_giacenza)} |`;
      };

      const emTot = perSede.reduce((a, x) => a + (x.res.summary?.em_totale || 0), 0);
      const emComm = perSede.reduce((a, x) => a + (x.res.summary?.em_commessa || 0), 0);
      const emMag = perSede.reduce((a, x) => a + (x.res.summary?.em_magazzino || 0), 0);
      const ddtTot = perSede.reduce((a, x) => a + (x.res.summary?.ddt_totale || 0), 0);
      const ddtComm = perSede.reduce((a, x) => a + (x.res.summary?.ddt_commessa || 0), 0);
      const ddtMag = perSede.reduce((a, x) => a + (x.res.summary?.ddt_magazzino || 0), 0);
      const inGiac = perSede.reduce((a, x) => a + (x.res.commesse_in_giacenza_count || 0), 0);
      const tablesMd = formatSedeTables(
        perSede.map(x => ({
          sedeLabel: x.sede.toUpperCase(),
          totalMatched: x.res.total_matched || 0,
          shown: x.res.shown || 0,
          items: x.res.items || []
        })),
        header,
        emptyRow,
        mapRow
      );

      return {
        ok: true,
        mode: 'fast-path',
        model: 'giobby-giacenze-commesse-em-ddt',
        answer:
          `### 🏭 Giacenze Commesse in Magazzino (EM vs DDT · Commessa vs Magazzino)\n` +
          `- **EM analizzate:** ${emTot} (Commessa: **${emComm}** · Magazzino: **${emMag}**)\n` +
          `- **DDT analizzati:** ${ddtTot} (Commessa: **${ddtComm}** · Magazzino: **${ddtMag}**)\n` +
          `- **Commesse attive in giacenza (con OF + EM, senza DDT di uscita):** **${inGiac}**\n\n` +
          tablesMd,
        toolCalls: [{ name: 'giacenze_commesse_magazzino', args: { ...(sede ? { sede } : {}), solo_in_giacenza: soloInGiacenza, limit: 150 } }]
      };
    }
  }

  // Fast-path 6: Materiali da ordinare per singolo prodotto (distinguendo prodotti mancanti da prodotti già in giacenza/pronti)
  if (
    /\bmateriali?\s+da\s+ordinare\b/i.test(ql) &&
    !/\b(kpi|riepilogo|audit|anomali)\b/i.test(ql)
  ) {
    const sede = /\bbologna\b/i.test(ql) ? 'bologna' : /\bromagna\b/i.test(ql) ? 'romagna' : '';
    const store = loadCruscottoStore(config);
    const saldoCodes = buildSaldoCommessaCodes(store);
    const res = searchCommesse({ status: 'da_ordinare', sede, limit: 50 }, user, config);
    if (res?.ok) {
      const escCell = (v) => String(v ?? '-').replace(/[\r\n]+/g, ' ').replace(/\|/g, '/').trim() || '-';
      const fmtMatList = (arr = []) => {
        if (!arr || arr.length === 0) return '-';
        return arr.map(m => {
          const code = m.item_code ? `\`${escCell(m.item_code)}\` ` : '';
          const qty = m.qty != null ? ` (${m.qty}${m.uom ? ' ' + escCell(m.uom) : ''})` : '';
          return `• ${code}${escCell(m.description)}${qty}`;
        }).join('<br>');
      };

      const filtered = (res.commesse || []).filter(c => {
        const st = String(c.operational_status || '').toLowerCase();
        const qc = String(c.quote_code || '').toLowerCase().trim();
        return st !== 'history' && st !== 'archived' && !(qc && saldoCodes.has(qc));
      });

      const header = '| Commessa | Cliente | Agente | Sede | Prodotti da Ordinare (mancanti) | Già Ricevuti / In Giacenza (Pronti) |\n|---|---|---|---|---|---|';
      const emptyRow = '| - | Nessuna commessa con prodotti da ordinare | - | - | - | - |';
      const mapRow = (c) => {
        const commCell = c.quote_code ? `\`${escCell(c.quote_code)}\`` : escCell(c.id);
        return `| ${commCell} | ${escCell(c.client_name)} | ${escCell(c.agent_name)} | ${escCell((c.sede_code || 'romagna').toUpperCase())} | ${fmtMatList(c.materials_da_ordinare)} | ${fmtMatList(c.materials_pronti)} |`;
      };

      const romagnaItems = filtered.filter(c => String(c.sede_code || 'romagna').toLowerCase() === 'romagna');
      const bolognaItems = filtered.filter(c => String(c.sede_code || 'romagna').toLowerCase() === 'bologna');
      const sections = [];
      if (!sede || sede === 'romagna') sections.push({ sedeLabel: 'ROMAGNA', totalMatched: romagnaItems.length, shown: romagnaItems.length, items: romagnaItems });
      if (!sede || sede === 'bologna') sections.push({ sedeLabel: 'BOLOGNA', totalMatched: bolognaItems.length, shown: bolognaItems.length, items: bolognaItems });

      return {
        ok: true,
        mode: 'fast-path',
        model: 'cruscotto-materiali-da-ordinare',
        answer:
          `### 📦 Prodotti da Ordinare per Commessa (esclusi articoli già pronti / in giacenza)\n` +
          `Trovate **${filtered.length}** commesse attive con almeno un articolo ancora da ordinare [Nuovo Cruscotto].\n\n` +
          formatSedeTables(sections, header, emptyRow, mapRow),
        toolCalls: [{ name: 'search_commesse', args: { status: 'da_ordinare', ...(sede ? { sede } : {}), limit: 50 } }]
      };
    }
  }

  // Fast-path 7: Tre elenchi Storico (Storico Amministrazione, Storico Magazzino, Storico Cantiere)
  const isExcludingStorico = /\b(?:esclud\w*|esclus\w*|senza|no|non|fuori)\s+(?:lo\s+|quelle\s+in\s+|in\s+)?storic\w*\b/i.test(ql);
  const matchSpecificStorico = !isExcludingStorico && /\bstoric\w*\s+(amministrazion\w*|magazzin\w*|cantier\w*)\b/i.exec(ql);
  const isGeneralStoricoList = !isExcludingStorico &&
    /\b(?:elenco|lista|mostra\w*|dammi|quali\s+sono)\b/i.test(ql) &&
    /\b(?:commess\w*\s+(?:in\s+)?storic\w*|storic\w*\s+commess\w*|tre\s+storic\w*|3\s+storic\w*)\b/i.test(ql) &&
    !/\b(?:giacenz\w*|senza\s+ddt|da\s+ordinare)\b/i.test(ql);
  if (matchSpecificStorico || isGeneralStoricoList) {
    const rawSec = matchSpecificStorico ? matchSpecificStorico[1].toLowerCase() : 'all';
    const section = rawSec.startsWith('amm') ? 'amministrazione'
      : rawSec.startsWith('mag') ? 'magazzino'
        : rawSec.startsWith('cant') ? 'cantiere'
          : 'all';
    const tre = await getStoricoTreElenchiAsync({ section }, user, config);
    const escCell = (v) => String(v ?? '-').replace(/[\r\n]+/g, ' ').replace(/\|/g, '/').trim() || '-';
    const fmtLinks = (docs = []) => docs.length > 0
      ? docs.map(d => d.giobby_url ? `[${escCell(d.number)}](${d.giobby_url})` : escCell(d.number)).join(', ')
      : '-';
    const isAdminUser = user?.role === 'ADMIN';
    const parts = [
      `### 🗄️ Storico Commesse — 3 Condizioni / Elenchi`,
      `- **💶 Storico Amministrazione** (*INTSAL/ESTSAL pagato*): **${tre.counts.amministrazione_total}**`,
      `- **📦 Storico Magazzino** (*Tutti gli OF + EM con DDT uscita*): **${tre.counts.magazzino_total}**`,
      `- **🏗️ Storico Cantiere** (*Cantiere finito*): **${tre.counts.cantiere_total}**\n`
    ];
    if (section === 'all' || section === 'amministrazione') {
      const rows = (tre.amministrazione || []).slice(0, 100).map(r => {
        const ftvLink = r.giobby_url ? `[${escCell(r.ftv_number)}](${r.giobby_url})` : escCell(r.ftv_number);
        const amt = isAdminUser ? fmtEurChat(r.ftv_amount) : 'Riservato';
        return `| \`${escCell(r.commessa)}\` | ${escCell(r.cliente)} | ${escCell(r.agente)} | ${escCell(r.sede)} | \`${escCell(r.saldo_code)}\` | ${ftvLink} | ${escCell(r.ftv_date)} | ${amt} | ${escCell(r.condizione)} |`;
      }).join('\n') || '| - | Nessuna commessa | - | - | - | - | - | - | - |';
      parts.push(
        `#### 1. 💶 Storico Amministrazione (${tre.counts.amministrazione})\n` +
        `| Commessa | Cliente | Agente | Sede | Codice Saldo | FTV | Data FTV | Importo | Condizione |\n|---|---|---|---|---|---|---|---:|---|\n${rows}`
      );
    }
    if (section === 'all' || section === 'magazzino') {
      const rows = (tre.magazzino || []).slice(0, 100).map(r =>
        `| \`${escCell(r.commessa)}\` | ${escCell(r.cliente)} | ${escCell(r.agente)} | ${escCell(r.sede)} | ${r.of_count} (${fmtLinks(r.of_docs)}) | ${r.em_count} (${fmtLinks(r.em_docs)}) | ${r.ddt_count} (${fmtLinks(r.ddt_docs)}) | ${escCell(r.ultimo_ddt)} | ${escCell(r.condizione)} |`
      ).join('\n') || '| - | Nessuna commessa | - | - | - | - | - | - | - |';
      parts.push(
        `#### 2. 📦 Storico Magazzino (${tre.counts.magazzino})\n` +
        `| Commessa | Cliente | Agente | Sede | OF | EM | DDT Uscita | Ultimo DDT | Condizione |\n|---|---|---|---|---|---|---|---|---|\n${rows}`
      );
    }
    if (section === 'all' || section === 'cantiere') {
      const rows = (tre.cantiere || []).slice(0, 100).map(r =>
        `| \`${escCell(r.commessa)}\` | ${escCell(r.cliente)} | ${escCell(r.indirizzo)} | ${escCell(r.posatore)} | ${escCell(r.agente)} | ${escCell(r.data_fine)} | ${escCell(r.stato_cantiere)} |`
      ).join('\n') || '| - | Nessuna commessa | - | - | - | - | - |';
      parts.push(
        `#### 3. 🏗️ Storico Cantiere (${tre.counts.cantiere})\n` +
        `| Commessa | Cliente / Cantiere | Indirizzo | Posatore | Agente | Data Rif. | Stato |\n|---|---|---|---|---|---|---|\n${rows}`
      );
    }
    return {
      ok: true,
      mode: 'fast-path',
      model: 'storico-tre-elenchi',
      answer: parts.join('\n\n'),
      toolCalls: [{ name: 'storico_tre_elenchi', args: { section } }]
    };
  }

  return null;
}

async function tryClarifyAmbiguousQuery(question, history = [], user, config) {
  const q = String(question || '').trim();
  if (!q) return null;
  const ql = q.toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);

  // Non intercettare domande già esplicite o con intento chiaro
  if (
    q.includes('?') ||
    words.length > 6 ||
    /\b(prezz\w*|cost[oaie]?|listin\w*|giacenz\w*|commess\w*|cantier\w*|fattur\w*|ddt|ordine|ordini|\bof\b|\boc\b|\bem\b|\bfta\b|\bftv\b|analizza|cerca|mostra|dammi|elenca|verifica|controlla|audit|kpi|marginalit|posa|calendario|scaden|ticket|preventiv|incass|pagat|saldo|accont|associ|abbina|riconcilia|quanti|quante|quale|quali|come|dove|perch|cosa|chi)\b/i.test(ql)
  ) {
    return null;
  }

  // Query "nuda" (es. "GRIT SPC 4020 RIGORA", "Pini Paola", "Nicoletti"): verifica subito cosa esiste
  const commRes = searchCommesse({ query: q, limit: 5, includeStoricoAi: true }, user, config);
  const cantRes = searchCantieri({ query: q, limit: 5 }, user, config);
  const docsRes = searchGiobbyDocsLocal({ query: q, limit: 5 }, user, config);
  const prodRes = await searchGiobbyProductsPrice({ query: q, limit: 5 }, user, config);

  const commesse = commRes?.ok ? (commRes.commesse || []) : [];
  const cantieri = cantRes?.ok ? (cantRes.cantieri || []) : [];
  const docsCount = docsRes?.ok ? (docsRes.total_matched || 0) : 0;
  const prodCount = prodRes?.ok ? (prodRes.total_matched || 0) : 0;

  const suggestions = [];
  const foundParts = [];

  if (commesse.length > 0) {
    foundParts.push(`**${commRes.total_matched} commesse** (es. ${commesse.slice(0, 3).map(c => `\`${c.quote_code || c.id}\` ${c.client_name}`).join(', ')})`);
    for (const c of commesse.slice(0, 2)) {
      suggestions.push(`Analizza la commessa ${c.quote_code || c.id} (${c.client_name || ''})`);
    }
    suggestions.push(`Analizza costi e margini di ${q}`);
  }
  if (cantieri.length > 0) {
    foundParts.push(`**${cantRes.total_matched} cantieri**`);
    if (commesse.length === 0) {
      suggestions.push(`Analizza il cantiere ${cantieri[0].nome || q}`);
    }
  }
  if (prodCount > 0) {
    foundParts.push(`**${prodCount} articoli** in magazzino G26/MB`);
    suggestions.push(`prezzo e giacenza ${q}`);
  }
  if (docsCount > 0) {
    foundParts.push(`**${docsCount} documenti Giobby** (OC/OF/DDT/fatture)`);
    suggestions.push(`cerca nei documenti Giobby ${q}`);
    if (commesse.length === 0) {
      suggestions.push(`in quali commesse è presente ${q}`);
    }
  }

  if (foundParts.length === 0) {
    return {
      ok: true,
      mode: 'query-analyzer',
      model: 'query-analyzer',
      answer: `Non ho trovato corrispondenze dirette per **"${q}"** tra commesse, cantieri, documenti Giobby o magazzino.\n\nPer evitare ricerche a vuoto, prova a specificare:\n- **Solo una parola chiave** più corta (es. solo il cognome o il codice articolo)\n- **L'azione desiderata** (es. \`prezzo ...\`, \`commessa ...\`, \`documenti Giobby ...\`)`,
      suggestions: [],
      toolCalls: []
    };
  }

  const uniqueSuggestions = [...new Set(suggestions)].slice(0, 4);
  return {
    ok: true,
    mode: 'query-analyzer',
    model: 'query-analyzer',
    answer: `Ho analizzato la ricerca **"${q}"** e ho trovato:\n- ${foundParts.join('\n- ')}\n\nPer darti subito la risposta esatta senza blocchi, dimmi cosa vuoi approfondire (oppure clicca una delle opzioni qui sotto):`,
    suggestions: uniqueSuggestions,
    toolCalls: []
  };
}

const _aiRateLimit = new Map();
function checkAiUserRateLimit(user) {
  const key = `${user?.role || 'USER'}:${user?.user || 'anon'}`;
  const now = Date.now();
  const windowMs = 60 * 1000;
  const arr = (_aiRateLimit.get(key) || []).filter(ts => (now - ts) < windowMs);
  if (arr.length >= 20) return false;
  arr.push(now);
  _aiRateLimit.set(key, arr);
  return true;
}

export async function runAiQuery(question, history = [], user, config) {
  if (!checkAiUserRateLimit(user)) {
    return { ok: false, error: 'Troppe richieste AI ravvicinate (limite: 20/minuto). Attendi qualche secondo.' };
  }
  const safeHistory = Array.isArray(history) ? history.slice(-12) : [];
  let effectiveQuestion = String(question || '').trim().slice(0, 4000);
  const qWords = effectiveQuestion.split(/\s+/).filter(Boolean);
  if (qWords.length <= 2 && safeHistory.length > 0) {
    const prevUser = [...safeHistory].reverse().find(h => h?.role === 'user' && String(h.text || '').trim() && String(h.text).trim() !== effectiveQuestion);
    if (prevUser && /^(prezzo|prezzi|giacenza|giacenze|costi|costo|commesse|documenti|fatture)$/i.test(effectiveQuestion)) {
      effectiveQuestion = `${effectiveQuestion} ${String(prevUser.text).trim()}`.slice(0, 4000);
    }
  }

  const fast = await tryFastPathQuery(effectiveQuestion, user, config);
  if (fast) return fast;

  const clarified = await tryClarifyAmbiguousQuery(effectiveQuestion, safeHistory, user, config);
  if (clarified) return clarified;

  const groqKey = String(config.GROQ_API_KEY || '').trim();
  const geminiKey = String(config.GEMINI_API_KEY || '').trim();
  const ollamaUrl = String(config.OLLAMA_URL || '').trim();
  const pref = String(config.AI_PROVIDER || '').toLowerCase().trim();

  if (pref === 'ollama' && ollamaUrl) {
    return runOllamaQuery(effectiveQuestion, safeHistory, user, config);
  }
  if (pref === 'groq' && groqKey) {
    return runGroqQuery(effectiveQuestion, safeHistory, user, config);
  }
  if (geminiKey) {
    return runGeminiQuery(effectiveQuestion, safeHistory, user, config);
  }
  if (groqKey) {
    return runGroqQuery(effectiveQuestion, safeHistory, user, config);
  }
  if (ollamaUrl) {
    return runOllamaQuery(effectiveQuestion, safeHistory, user, config);
  }
  return runLocalFallbackQuery(effectiveQuestion, user, config);
}

function getGeminiThinkingConfig(model) {
  const m = String(model || '').toLowerCase();
  if (m.includes('3.8')) {
    return { thinkingBudget: 0 };
  }
  if (m.includes('3.') || m.includes('flash')) {
    return { thinkingLevel: 'minimal' };
  }
  return undefined;
}

function compactToolResultForLlm(result, maxChars = 30000) {
  try {
    const raw = JSON.stringify(result);
    if (raw.length <= maxChars) return result;
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const trimmed = { ...result, _truncated: true };
      for (const [k, v] of Object.entries(trimmed)) {
        if (Array.isArray(v) && v.length > 25) {
          trimmed[k] = v.slice(0, 25);
        }
      }
      if (JSON.stringify(trimmed).length <= maxChars) return trimmed;
    }
    return { ok: Boolean(result?.ok ?? true), truncated_preview: raw.slice(0, maxChars) };
  } catch {
    return result;
  }
}

async function runGeminiQuery(question, history = [], user, config) {
  const apiKey = String(config.GEMINI_API_KEY || '').trim();
  const model = String(config.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const thinkingConfig = getGeminiThinkingConfig(model);
  const systemInstruction = { parts: [{ text: buildSystemInstruction(user) }] };

  const safeHistory = Array.isArray(history) ? history : [];
  const contents = [];
  for (const h of safeHistory.slice(-4)) {
    if (h?.role && h?.text) {
      contents.push({
        role: h.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: String(h.text).slice(0, 2000) }]
      });
    }
  }
  contents.push({ role: 'user', parts: [{ text: String(question) }] });

  const executedTools = [];
  const selectedTools = selectToolsForQuestion(question, user, config);

  for (let round = 0; round < 6; round++) {
    const isSynthesisRound = round === 5;
    if (isSynthesisRound) {
      contents.push({
        role: 'user',
        parts: [{ text: 'Sintetizza ora la risposta finale usando esclusivamente i dati già raccolti sopra, senza chiamare altri strumenti.' }]
      });
    }
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify({
          systemInstruction,
          contents,
          ...(isSynthesisRound ? {} : { tools: [{ functionDeclarations: selectedTools }] }),
          generationConfig: {
            temperature: 0.2,
            ...(thinkingConfig ? { thinkingConfig } : {})
          }
        }),
        signal: AbortSignal.timeout(120000)
      });
    } catch (fetchErr) {
      if (config.GROQ_API_KEY) {
        return runGroqQuery(question, safeHistory, user, config);
      }
      const fallback = await runLocalFallbackQuery(question, user, config);
      return {
        ...fallback,
        warning: `Gemini API non raggiungibile: ${fetchErr?.message || 'timeout'}`
      };
    }

    if (!res.ok) {
      const errTxt = await res.text();
      if (config.GROQ_API_KEY) {
        return runGroqQuery(question, history, user, config);
      }
      const fallback = await runLocalFallbackQuery(question, user, config);
      return {
        ...fallback,
        warning: `Gemini API HTTP ${res.status}: ${errTxt.slice(0, 200)}`
      };
    }

    const data = await res.json();
    const candidate = data?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const fnCalls = parts.filter(p => p.functionCall);

    if (fnCalls.length === 0) {
      const text = parts.map(p => p.text || '').join('').trim();
      return {
        ok: true,
        mode: 'gemini',
        model,
        answer: text || 'Nessuna risposta generata.',
        toolCalls: executedTools
      };
    }

    contents.push({ role: 'model', parts });

    const responseParts = await Promise.all(
      fnCalls.map(async (part) => {
        const { name, args } = part.functionCall;
        let result;
        try {
          result = await executeTool(name, args || {}, user, config);
        } catch (err) {
          result = { ok: false, error: err.message };
        }
        executedTools.push({ name, args: args || {} });
        return {
          functionResponse: {
            name,
            response: { result: compactToolResultForLlm(result) }
          }
        };
      })
    );

    contents.push({ role: 'user', parts: responseParts });
  }

  return {
    ok: true,
    mode: 'gemini',
    model,
    answer: 'Ho raggiunto il limite massimo di passaggi per questa query. Prova a restringere la domanda indicando il cliente o il codice commessa.',
    toolCalls: executedTools
  };
}
